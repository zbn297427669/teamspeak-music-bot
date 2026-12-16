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
import { YOUTUBE_LIVE_GROUP } from "../../music/youtube.js";
import { createRadioRouter } from "./radio.js";

/**
 * 【本地新增】YouTube 直播导入归一化。
 *
 * 视频 ID 形态的 YouTube 地址归一到 `https://www.youtube.com/watch?v=<id>`，
 * 让 youtu.be 短链与长链、带 ?t= 的分享链落同一个 stationuuid（重复导入只更新
 * 不重复添加）；分组缺省归入「YouTube直播」；缺省名用「YouTube直播 <id>」。
 * 频道页（无视频 ID）保留原地址。用户自定义名 / 分组保留。
 */
describe("radio import — YouTube直播 normalization", () => {
  let dir: string;
  let store: LocalRadioStore;
  let app: express.Express;

  const config = { ...getDefaultConfig(), enabledProviders: ["radio" as const] };
  const logger = pino({ level: "silent" });

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "radio-yt-import-"));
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

  async function importUrl(url: string, extra: Record<string, unknown> = {}) {
    const res = await request(app).post("/api/radio/local/import").send({ url, ...extra });
    expect(res.status).toBe(200);
    return res.body;
  }

  it("normalizes a watch?v= URL: YouTube直播 group, default name", async () => {
    await importUrl("https://www.youtube.com/watch?v=rFZHOHl-L8A");
    const [s] = imported();
    expect(s.url).toBe("https://www.youtube.com/watch?v=rFZHOHl-L8A");
    expect(s.group).toBe(YOUTUBE_LIVE_GROUP);
    expect(s.name).toBe("YouTube直播 rFZHOHl-L8A");
  });

  it("canonicalizes a youtu.be short link to the same station as the long form", async () => {
    await importUrl("https://youtu.be/rFZHOHl-L8A");
    const [s] = imported();
    expect(s.url).toBe("https://www.youtube.com/watch?v=rFZHOHl-L8A");
    expect(s.name).toBe("YouTube直播 rFZHOHl-L8A");
    // Re-importing the long form updates, never duplicates.
    const body = await importUrl("https://www.youtube.com/watch?v=rFZHOHl-L8A");
    expect(body.added).toBe(0);
    expect(body.updated).toBe(1);
    expect(imported().length).toBe(1);
  });

  it("drops share-tracking query params (?t=, &list=) for a stable station id", async () => {
    await importUrl("https://www.youtube.com/watch?v=rFZHOHl-L8A&t=42s");
    const [s] = imported();
    expect(s.url).toBe("https://www.youtube.com/watch?v=rFZHOHl-L8A");
  });

  it("keeps a user-supplied name and group, still canonicalizing the URL", async () => {
    await importUrl("https://m.youtube.com/watch?v=rFZHOHl-L8A", { name: "我的直播", group: "常听" });
    const [s] = imported();
    expect(s.url).toBe("https://www.youtube.com/watch?v=rFZHOHl-L8A");
    expect(s.name).toBe("我的直播");
    expect(s.group).toBe("常听");
  });

  it("keeps a channel /live page URL as-is but still assigns the group", async () => {
    await importUrl("https://www.youtube.com/@lofigirl/live");
    const [s] = imported();
    expect(s.url).toBe("https://www.youtube.com/@lofigirl/live");
    expect(s.group).toBe(YOUTUBE_LIVE_GROUP);
    expect(s.name).toBe("YouTube直播 @lofigirl");
  });

  it("does not touch a plain (non-YouTube) import", async () => {
    await importUrl("http://stream.example/normal.mp3", { name: "普通台" });
    const [s] = imported();
    expect(s.url).toBe("http://stream.example/normal.mp3");
    expect(s.group).not.toBe(YOUTUBE_LIVE_GROUP);
    expect(s.name).toBe("普通台");
  });

  it("leaves a B站 room in its own group (YouTube normalization does not bleed)", async () => {
    await importUrl("https://live.bilibili.com/27519423");
    const [s] = imported();
    expect(s.group).toBe("B站直播");
    expect(s.group).not.toBe(YOUTUBE_LIVE_GROUP);
  });
});