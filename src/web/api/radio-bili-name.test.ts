import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import pino from "pino";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getDefaultConfig } from "../../data/config.js";
import { LocalRadioStore, localStationId } from "../../music/radio-local.js";
import { RadioProvider } from "../../music/radio.js";
import { BiliStationNameSync } from "../../music/bili-name-sync.js";
import { createRadioRouter } from "./radio.js";

/**
 * 【本地新增】B站直播台名「导入时存名」（owner 决策）：导入成功后每个直播间
 * 拉一次「标题 · UP名」持久化进台记录（含拉取时间戳，起播路径据此做 24h
 * 节流刷新）。这里覆盖路由接线：
 *  - 触发面：只有 B站直播间行触发存名；非 B站导入 / dryRun 不触发；
 *  - 条目面：stationuuid = localStationId(规范 URL)、roomId、行名（退化底）；
 *  - 端到端：真实 BiliStationNameSync + 真实 LocalRadioStore（临时目录）+
 *    假拉取器——成功存名落盘、失败保持默认台名且不设时间戳（下次起播补拉）；
 *  - 存名异常绝不把已成功的导入变成失败（响应仍 200）。
 */

const logger = pino({ level: "silent" });
const BILI_URL = "https://live.bilibili.com/27519423";

describe("radio import — B站直播台名存名", () => {
  let dir: string;
  let store: LocalRadioStore;

  function makeApp(biliNameSync?: {
    saveNamesAtImport(entries: Array<{ stationuuid: string; roomId: string; fallbackName: string }>): Promise<void>;
  }) {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      (req as any).user = { id: "u1", username: "admin", role: "admin" };
      next();
    });
    app.use("/api/radio", createRadioRouter(
      new RadioProvider({ logger }),
      logger,
      { ...getDefaultConfig(), enabledProviders: ["radio" as const] },
      { localStore: store, biliNameSync },
    ));
    return app;
  }

  function makeSync(fetchRoomInfo: (roomId: string) => Promise<{ title: string; anchorName: string } | null>) {
    return new BiliStationNameSync({
      logger,
      fetcher: { fetchRoomInfo },
      store,
      intervalMs: 24 * 3600 * 1000,
      now: () => 1_765_000_000_000,
    });
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "radio-bili-name-"));
    store = new LocalRadioStore(join(dir, "local-radio.json"), logger);
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("triggers name saving with the right entries for a B站 import", async () => {
    const saveNamesAtImport = vi.fn(async () => {});
    const app = makeApp({ saveNamesAtImport });

    const res = await request(app).post("/api/radio/local/import").send({ url: BILI_URL });
    expect(res.status).toBe(200);

    expect(saveNamesAtImport).toHaveBeenCalledTimes(1);
    expect(saveNamesAtImport).toHaveBeenCalledWith([
      {
        stationuuid: localStationId(BILI_URL),
        roomId: "27519423",
        fallbackName: "B站直播间 27519423",
      },
    ]);
  });

  it("passes the M3U row name as the degrade fallback, B站 rows only", async () => {
    const saveNamesAtImport = vi.fn(async () => {});
    const app = makeApp({ saveNamesAtImport });
    const playlist = [
      "#EXTM3U",
      '#EXTINF:-1 group-title="电台",ChillHop',
      "http://stream.example/chill.mp3",
      "#EXTINF:-1,B站房间",
      "https://live.bilibili.com/27519423",
    ].join("\n");

    const res = await request(app).post("/api/radio/local/import").send({ playlist });
    expect(res.status).toBe(200);
    expect(saveNamesAtImport).toHaveBeenCalledWith([
      {
        stationuuid: localStationId(BILI_URL),
        roomId: "27519423",
        fallbackName: "B站房间",
      },
    ]);
  });

  it("does not trigger name saving for non-B站 imports or dryRun", async () => {
    const saveNamesAtImport = vi.fn(async () => {});
    const app = makeApp({ saveNamesAtImport });

    await request(app)
      .post("/api/radio/local/import")
      .send({ url: "http://stream.example/normal.mp3", name: "普通台" });
    expect(saveNamesAtImport).not.toHaveBeenCalled();

    await request(app)
      .post("/api/radio/local/import")
      .send({ url: BILI_URL, dryRun: true });
    expect(saveNamesAtImport).not.toHaveBeenCalled();
  });

  it("persists 「标题 · UP名」 + timestamp into the station record on success", async () => {
    const app = makeApp(makeSync(async () => ({ title: "深夜电台", anchorName: "阿婆主" })));

    const res = await request(app).post("/api/radio/local/import").send({ url: BILI_URL });
    expect(res.status).toBe(200);

    const [s] = store.imports();
    expect(s.name).toBe("深夜电台 · 阿婆主");
    expect(typeof s.biliNameFetchedAt).toBe("number");
    expect(s.biliNameFetchedAt).toBe(1_765_000_000_000);
    // 台记录其余属性不动。
    expect(s.url).toBe(BILI_URL);
    expect(s.group).toBe("B站直播");
  });

  it("keeps the default station name and sets no timestamp when the fetch fails (补拉 at play)", async () => {
    const app = makeApp(makeSync(async () => null));

    const res = await request(app).post("/api/radio/local/import").send({ url: BILI_URL });
    expect(res.status).toBe(200);

    const [s] = store.imports();
    expect(s.name).toBe("B站直播间 27519423");
    expect(s.biliNameFetchedAt).toBeUndefined();
  });

  it("degrades to the surviving half when one name lookup fails", async () => {
    const app = makeApp(makeSync(async () => ({ title: "", anchorName: "阿婆主" })));

    await request(app).post("/api/radio/local/import").send({ url: BILI_URL });
    expect(store.imports()[0].name).toBe("阿婆主");
  });

  it("one room's throwing fetch does not fail the import or the other rooms", async () => {
    const app = makeApp(makeSync(async (roomId: string) => {
      if (roomId === "27519423") throw new Error("boom");
      return { title: "上午好", anchorName: "UP主" };
    }));
    const playlist = [
      "#EXTM3U",
      "#EXTINF:-1,房间一",
      "https://live.bilibili.com/27519423",
      "#EXTINF:-1,房间二",
      "https://live.bilibili.com/10086",
    ].join("\n");

    const res = await request(app).post("/api/radio/local/import").send({ playlist });
    // 导入已成功落盘，存名异常不得把它变成失败。
    expect(res.status).toBe(200);
    expect(res.body.added).toBe(2);

    const byUrl = new Map(store.imports().map((s) => [s.url, s]));
    expect(byUrl.get(BILI_URL)?.name).toBe("房间一"); // 失败的台保持导入行名
    expect(byUrl.get(BILI_URL)?.biliNameFetchedAt).toBeUndefined();
    expect(byUrl.get("https://live.bilibili.com/10086")?.name).toBe("上午好 · UP主");
    expect(byUrl.get("https://live.bilibili.com/10086")?.biliNameFetchedAt).toBe(1_765_000_000_000);
  });

  it("a rejecting name-sync implementation cannot break the import response", async () => {
    const app = makeApp({
      saveNamesAtImport: async () => {
        throw new Error("sync layer blew up");
      },
    });

    const res = await request(app).post("/api/radio/local/import").send({ url: BILI_URL });
    expect(res.status).toBe(200);
    expect(res.body.added).toBe(1);
    // 台记录仍在（只是没存名）。
    expect(store.imports()[0].name).toBe("B站直播间 27519423");
  });

  it("without biliNameSync wired, import behaves exactly as before", async () => {
    const app = makeApp(undefined);
    const res = await request(app).post("/api/radio/local/import").send({ url: BILI_URL });
    expect(res.status).toBe(200);
    const [s] = store.imports();
    expect(s.name).toBe("B站直播间 27519423");
    expect(s.biliNameFetchedAt).toBeUndefined();
  });
});