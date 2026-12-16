import { afterEach, beforeEach, describe, expect, it } from "vitest";
import express from "express";
import request from "supertest";
import pino from "pino";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getDefaultConfig } from "../../data/config.js";
import { LocalRadioStore } from "../../music/radio-local.js";
import { RadioProvider } from "../../music/radio.js";
import { BILIBILI_LIVE_GROUP } from "../../music/bilibili-live.js";
import { createRadioRouter } from "./radio.js";

/**
 * 【本地新增】B站直播间导入归一化。
 *
 * 直播间页 URL 不是静态流地址——导入时把它规范成 `https://live.bilibili.com/<房间号>`
 * （blanc/ 前缀、query 都去掉，stationuuid 因此跨次稳定），默认分组归入「B站直播」，
 * 缺省名用「B站直播间 <房间号>」。用户自定义的名字 / 分组必须保留。
 *
 * 断言直接读 LocalRadioStore（导入落盘的最终形态）；GET /api/radio/local 的响应
 * 是 mapStationToSong 的投影，不含 url 字段。
 */
describe("radio import — B站直播间 normalization", () => {
  let dir: string;
  let store: LocalRadioStore;
  let app: express.Express;

  const config = { ...getDefaultConfig(), enabledProviders: ["radio" as const] };
  const logger = pino({ level: "silent" });

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "radio-bili-import-"));
    store = new LocalRadioStore(join(dir, "local-radio.json"), logger);
    app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      (req as any).user = { id: "u1", username: "admin", role: "admin" };
      next();
    });
    app.use("/api/radio", createRadioRouter(
      new RadioProvider({ logger }),
      logger,
      config,
      { localStore: store },
    ));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function imported() {
    return store.imports();
  }

  it("normalizes a single-URL import: canonical URL, B站直播 group, default name", async () => {
    const res = await request(app)
      .post("/api/radio/local/import")
      .send({ url: "https://live.bilibili.com/27519423" });
    expect(res.status).toBe(200);
    expect(res.body.added).toBe(1);

    const [s] = imported();
    expect(s.url).toBe("https://live.bilibili.com/27519423");
    expect(s.group).toBe(BILIBILI_LIVE_GROUP);
    expect(s.name).toBe("B站直播间 27519423");
  });

  it("strips the blanc/ prefix and query to a stable canonical URL", async () => {
    await request(app)
      .post("/api/radio/local/import")
      .send({ url: "https://live.bilibili.com/blanc/27519423?spm_id_from=333.999" });
    const [s] = imported();
    expect(s.url).toBe("https://live.bilibili.com/27519423");
    expect(s.name).toBe("B站直播间 27519423");
  });

  it("keeps a user-supplied name and group, still normalizing the URL", async () => {
    await request(app)
      .post("/api/radio/local/import")
      .send({ url: "https://m.live.bilibili.com/27519423", name: "我的直播间", group: "收藏台" });
    const [s] = imported();
    expect(s.url).toBe("https://live.bilibili.com/27519423");
    expect(s.name).toBe("我的直播间");
    expect(s.group).toBe("收藏台");
  });

  it("normalizes B站 rows inside a playlist and leaves other stations untouched", async () => {
    const playlist = [
      "#EXTM3U",
      '#EXTINF:-1 group-title="电台",ChillHop',
      "http://stream.example/chill.mp3",
      "#EXTINF:-1,B站房间",
      "https://live.bilibili.com/27519423",
    ].join("\n");
    const res = await request(app).post("/api/radio/local/import").send({ playlist });
    expect(res.status).toBe(200);
    expect(res.body.added).toBe(2);

    const stations = imported();
    const normal = stations.find((s) => s.url === "http://stream.example/chill.mp3");
    const bili = stations.find((s) => s.url.includes("live.bilibili.com"));
    expect(normal).toBeDefined();
    expect(normal!.group).toBe("电台");
    expect(bili).toBeDefined();
    expect(bili!.url).toBe("https://live.bilibili.com/27519423");
    expect(bili!.group).toBe(BILIBILI_LIVE_GROUP);
    // M3U 标题是用户给的名字 → 保留（只有空名 / 主机名才换默认名）。
    expect(bili!.name).toBe("B站房间");
  });

  it("keeps a playlist group-title when the user set one on a B站 row", async () => {
    const playlist = [
      "#EXTM3U",
      '#EXTINF:-1 group-title="我的分组",B站房间',
      "https://live.bilibili.com/27519423",
    ].join("\n");
    await request(app).post("/api/radio/local/import").send({ playlist });
    const [s] = imported();
    expect(s.group).toBe("我的分组");
    expect(s.url).toBe("https://live.bilibili.com/27519423");
  });

  it("dryRun preview reports the normalized data without writing", async () => {
    const res = await request(app)
      .post("/api/radio/local/import")
      .send({ url: "https://live.bilibili.com/blanc/27519423", dryRun: true });
    expect(res.status).toBe(200);
    // Nothing persisted...
    expect(imported().length).toBe(0);
    // ...but the preview already shows the canonical form.
    const preview = JSON.stringify(res.body);
    expect(preview).toContain("https://live.bilibili.com/27519423");
    expect(preview).not.toContain("blanc");
  });

  it("leaves non-B站 imports exactly as they were", async () => {
    await request(app)
      .post("/api/radio/local/import")
      .send({ url: "http://stream.example/normal.mp3", name: "普通台" });
    const [s] = imported();
    expect(s.url).toBe("http://stream.example/normal.mp3");
    expect(s.name).toBe("普通台");
    expect(s.group).not.toBe(BILIBILI_LIVE_GROUP);
  });
});