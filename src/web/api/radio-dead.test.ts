import { afterEach, beforeEach, describe, expect, it } from "vitest";
import express from "express";
import request from "supertest";
import pino from "pino";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getDefaultConfig } from "../../data/config.js";
import { StationHealthStore } from "../../data/station-health.js";
import { RadioProvider } from "../../music/radio.js";
import { createRadioRouter } from "./radio.js";

/**
 * 死台标记的 Web API（对应 kook radio_api 的 GET /dead 与 POST /dead/<id>/clear）。
 *
 * 播放侧的记账在 BotInstance/StationHealthStore 层已测；这里只钉接口形状：
 *  - 列表对所有登录角色开放（徽标/置灰是只读展示）；
 *  - 解除是管理操作（bot.manage），与导入/删除同级；
 *  - 没有标记可解 → 404（与 kook「该电台没有死台标记」一致）；
 *  - 健康层缺席 → 空列表 / 503，路由本身不炸。
 */
describe("radio dead-station API", () => {
  let dir: string;
  let now: number;
  let store: StationHealthStore;
  const logger = pino({ level: "silent" });
  const config = { ...getDefaultConfig(), enabledProviders: ["radio" as const] };

  const admin = { id: "a1", username: "admin", role: "admin" };
  const member = {
    id: "m1",
    username: "bob",
    role: "member",
    capabilities: new Set(["player.control", "player.queue"]),
  };
  const memberWithManage = {
    id: "m2",
    username: "carol",
    role: "member",
    capabilities: new Set(["bot.manage"]),
  };
  const guest = { id: "g1", username: "guest", role: "guest", guest: {} };

  function appFor(user: unknown, withHealth: StationHealthStore | null = store) {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      (req as any).user = user;
      next();
    });
    app.use(
      "/api/radio",
      createRadioRouter(new RadioProvider({ logger }), logger, config, {
        stationHealth: withHealth ?? undefined,
      }),
    );
    return app;
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "radio-dead-"));
    now = 1_765_000_000;
    store = new StationHealthStore(join(dir, "station-health.json"), logger, () => now);
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  /** 连续两次失败 → 判死（DEAD_FAIL_STREAK = 2）。 */
  function markDead(id: string, reason = "秒断：重连预算耗尽"): void {
    store.noteFailure(id, reason);
    now += 30;
    store.noteFailure(id, reason);
  }

  it("lists no marks on a healthy system", async () => {
    const res = await request(appFor(admin)).get("/api/radio/dead");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ dead: [] });
  });

  it("lists marked stations with reason and streak", async () => {
    markDead("st-1");
    const res = await request(appFor(admin)).get("/api/radio/dead");
    expect(res.status).toBe(200);
    expect(res.body.dead).toHaveLength(1);
    expect(res.body.dead[0]).toMatchObject({
      stationId: "st-1",
      markedAt: now,
      reason: "秒断：重连预算耗尽",
      failStreak: 2,
    });
  });

  it("lets every signed-in role read the dead list", async () => {
    markDead("st-1");
    for (const user of [admin, member, guest]) {
      const res = await request(appFor(user)).get("/api/radio/dead");
      expect(res.status).toBe(200);
      expect(res.body.dead).toHaveLength(1);
    }
  });

  it("clears a mark for an admin and returns the remaining list", async () => {
    markDead("st-1");
    markDead("st-2", "直播已结束");
    const res = await request(appFor(admin)).post("/api/radio/dead/st-1/clear");
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.dead.map((m: { stationId: string }) => m.stationId)).toEqual(["st-2"]);
    // 计数一并清零：台完全复活。
    expect(store.getState("st-1").failStreak).toBe(0);
    expect(store.isDead("st-1")).toBe(false);
  });

  it("lets a member with bot.manage clear a mark", async () => {
    markDead("st-1");
    const res = await request(appFor(memberWithManage)).post("/api/radio/dead/st-1/clear");
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
  });

  it("404s a clear for a station that has no mark", async () => {
    const res = await request(appFor(admin)).post("/api/radio/dead/st-none/clear");
    expect(res.status).toBe(404);
    expect(res.body.error).toBe("该电台没有死台标记");
  });

  it("denies the clear to a member without bot.manage and to a guest", async () => {
    markDead("st-1");
    expect((await request(appFor(member)).post("/api/radio/dead/st-1/clear")).status).toBe(403);
    expect((await request(appFor(guest)).post("/api/radio/dead/st-1/clear")).status).toBe(403);
    // 尝试没有改动任何标记。
    expect(store.isDead("st-1")).toBe(true);
  });

  it("lazily drops expired marks from the list", async () => {
    markDead("st-1");
    now += 24 * 3600 + 1; // 冷却到期
    const res = await request(appFor(admin)).get("/api/radio/dead");
    expect(res.body.dead).toEqual([]);
  });

  it("serves an empty list and a 503 when the health layer is absent", async () => {
    const app = appFor(admin, null);
    const list = await request(app).get("/api/radio/dead");
    expect(list.status).toBe(200);
    expect(list.body).toEqual({ dead: [] });
    const clear = await request(app).post("/api/radio/dead/st-1/clear");
    expect(clear.status).toBe(503);
  });
});