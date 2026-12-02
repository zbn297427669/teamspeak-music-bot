import express from "express";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import { createPlayerRouter } from "./player.js";
import { PlayQueue } from "../../audio/queue.js";
import type { Song } from "../../music/provider.js";

function song(id: string, platform: Song["platform"] = "netease"): Song {
  return {
    id,
    name: `song-${id}`,
    artist: "Adele",
    album: "25",
    duration: 200,
    coverUrl: "c",
    platform,
  };
}

/**
 * 【本地】/play-daily：整份「每日推荐」当一张虚拟歌单开播。
 * 每日推荐没有 ID，是 provider 现取的，所以路由单独一条；这里的桩与
 * play-artist 的 collection 用例保持一致（延迟提交队列 + 房间过滤）。
 */
function fixture(
  provider: Record<string, unknown>,
  current = "playing",
) {
  const queue = new PlayQueue();
  queue.add(song(current));
  queue.play();
  const player = { stop: vi.fn(), resetFailures: vi.fn() };
  const bot = {
    getProviderFor: () => provider,
    getQueueManager: () => queue,
    getPlayer: () => player,
    runExclusive: (work: () => Promise<unknown>) => work(),
    resolveAndPlay: vi.fn(async () => true),
    emit: vi.fn(),
  };
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as any).user = { role: "admin", username: "owner" };
    next();
  });
  app.use("/api/player", createPlayerRouter({ getBot: () => bot } as any, { error: vi.fn() } as any));
  return { app, queue, player, bot };
}

describe("play-daily (整份每日推荐开播)", () => {
  it("queues the whole daily list and starts playback", async () => {
    const getDailyRecommendSongs = vi.fn(async () => [song("1"), song("2"), song("3")]);
    const { app, queue } = fixture({ platform: "netease", getDailyRecommendSongs });

    const response = await request(app).post("/api/player/b/play-daily").send({ platform: "netease" }).expect(200);

    expect(getDailyRecommendSongs).toHaveBeenCalledOnce();
    expect(response.body).toMatchObject({ ok: true, message: expect.stringContaining("已加载 3 首") });
    expect(queue.size()).toBe(3);
    expect(queue.current()?.id).toBe("1");
    // 请求人记在每首歌上，和 play-playlist 一致。
    expect(queue.current()?.requestedBy).toBe("owner");
  });

  it("reports which share of the list the room can actually play", async () => {
    // qq 走房间可播过滤：元数据来自个人账号，排队只留共享账号播得动的。
    const provider = {
      platform: "qq",
      getDailyRecommendSongs: async () => [song("a", "qq"), song("b", "qq")],
      getPlayableSongIds: async () => new Set(["b"]),
    };
    const { app, queue } = fixture(provider);

    const response = await request(app).post("/api/player/b/play-daily").send({ platform: "qq" }).expect(200);

    expect(response.body).toMatchObject({ ok: true, message: expect.stringContaining("已加载 1/2 首") });
    expect(queue.list().map((s) => s.id)).toEqual(["b"]);
  });

  it("keeps current playback when the source has no daily recommendation", async () => {
    const { app, queue, player } = fixture({ platform: "netease" });

    const response = await request(app).post("/api/player/b/play-daily").send({ platform: "netease" }).expect(200);

    expect(response.body).toMatchObject({ ok: false, message: expect.stringContaining("没有每日推荐") });
    expect(player.stop).not.toHaveBeenCalled();
    expect(queue.current()?.id).toBe("playing");
  });

  it("keeps current playback when the daily list is empty", async () => {
    const { app, queue, player } = fixture({ platform: "netease", getDailyRecommendSongs: async () => [] });

    const response = await request(app).post("/api/player/b/play-daily").send({ platform: "netease" }).expect(200);

    expect(response.body).toMatchObject({ ok: false });
    expect(player.stop).not.toHaveBeenCalled();
    expect(queue.current()?.id).toBe("playing");
  });

  it("keeps current playback when nothing in the list is playable", async () => {
    const provider = {
      platform: "qq",
      getDailyRecommendSongs: async () => [song("a", "qq"), song("b", "qq")],
      getPlayableSongIds: async () => new Set<string>(),
    };
    const { app, queue, player } = fixture(provider);

    const response = await request(app).post("/api/player/b/play-daily").send({ platform: "qq" }).expect(200);

    expect(response.body).toMatchObject({ ok: false, message: expect.stringContaining("均无法播放") });
    expect(player.stop).not.toHaveBeenCalled();
    expect(queue.current()?.id).toBe("playing");
  });

  it("answers 500 and keeps current playback when the upstream call fails", async () => {
    const { app, queue, player } = fixture({
      platform: "netease",
      getDailyRecommendSongs: async () => {
        throw new Error("Upstream failed");
      },
    });

    const response = await request(app).post("/api/player/b/play-daily").send({ platform: "netease" }).expect(500);

    expect(response.body).toMatchObject({ error: "Upstream failed" });
    expect(player.stop).not.toHaveBeenCalled();
    expect(queue.current()?.id).toBe("playing");
  });
});
