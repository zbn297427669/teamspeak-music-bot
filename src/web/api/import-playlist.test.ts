import express from "express";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import { createPlayerRouter } from "./player.js";
import {
  resolveImportPlaylist,
  isYtmNativePlaylistId,
  isMusicYoutubeHost,
  IMPORT_PREVIEW_LIMIT,
  UNRECOGNIZED_LINK_MESSAGE,
  YTM_NATIVE_PLAYLIST_MESSAGE,
  EMPTY_PLAYLIST_MESSAGE,
  EXPANSION_FAILED_MESSAGE,
  type ResolveImportPlaylistDeps,
} from "./import-playlist.js";
import { PlayQueue } from "../../audio/queue.js";
import type { Song } from "../../music/provider.js";

/** Owner 实测过的部署链接形态：music.youtube.com 域名含 youtube.com 子串。 */
const YTM_DOMAIN_PL_LINK =
  "https://music.youtube.com/playlist?list=PLwUNvBOxUWrGmsycbYT7PmpAKV6EhvdXj";

function song(id: string, platform: Song["platform"] = "youtube"): Song {
  return {
    id,
    name: `song-${id}`,
    artist: "Adele",
    album: "25",
    duration: 200,
    coverUrl: `cover-${id}`,
    platform,
  };
}

function songs(count: number, platform: Song["platform"] = "youtube"): Song[] {
  return Array.from({ length: count }, (_, i) => song(String(i + 1), platform));
}

function depsFor(
  provider: Record<string, unknown>,
  enabled: string[] = ["netease", "qq", "youtube", "bilibili", "ytmusic"],
): ResolveImportPlaylistDeps & { onExpansionError: ReturnType<typeof vi.fn> } {
  const onExpansionError = vi.fn();
  return {
    // 桩 provider 只实现 resolve 用到的两个方法，类型上按 MusicProvider 的
    // 结构窄化使用（与 play-daily 夹具的 `as any` 同一思路）。
    providerFor: (() => provider) as unknown as ResolveImportPlaylistDeps["providerFor"],
    isPlatformEnabled: (platform: string) => enabled.includes(platform),
    onExpansionError,
  };
}

describe("resolveImportPlaylist (纯逻辑：解析 + 展开 + 门控)", () => {
  it("解析 YouTube PL 歌单链接（www 域名）并展开预览，platform 维持 youtube", async () => {
    const getPlaylistSongs = vi.fn(async () => songs(3));
    const result = await resolveImportPlaylist("https://www.youtube.com/playlist?list=PLwUNvBOxUWrGmsycbYT7PmpAKV6EhvdXj", depsFor({ platform: "youtube", getPlaylistSongs }));

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result).toMatchObject({
      platform: "youtube",
      playlistId: "PLwUNvBOxUWrGmsycbYT7PmpAKV6EhvdXj",
      totalCount: 3,
    });
    expect(getPlaylistSongs).toHaveBeenCalledWith("PLwUNvBOxUWrGmsycbYT7PmpAKV6EhvdXj");
    // youtube 没有 getPlaylistDetail：name 缺席，coverUrl 回退第一首的封面。
    expect(result.name).toBeUndefined();
    expect(result.coverUrl).toBe("cover-1");
    expect(result.previewSongs).toHaveLength(3);
    expect(result.previewSongs[0]).toMatchObject({ id: "1", name: "song-1", artist: "Adele", duration: 200, platform: "youtube" });
  });

  it("【体验修复 C】music.youtube.com 链接归 ytmusic：provider / 徽标 / 预览全走 YouTube Music", async () => {
    const getPlaylistSongs = vi.fn(async () => songs(2, "ytmusic"));
    const providerFor = vi.fn(() => ({ platform: "ytmusic", getPlaylistSongs }));
    const result = await resolveImportPlaylist(YTM_DOMAIN_PL_LINK, {
      providerFor: providerFor as unknown as ResolveImportPlaylistDeps["providerFor"],
      isPlatformEnabled: (platform) => platform === "ytmusic",
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result).toMatchObject({
      platform: "ytmusic",
      playlistId: "PLwUNvBOxUWrGmsycbYT7PmpAKV6EhvdXj",
      totalCount: 2,
    });
    // 门控与 provider 都按 ytmusic 走（不是 youtube）。
    expect(providerFor).toHaveBeenCalledWith("ytmusic");
    expect(getPlaylistSongs).toHaveBeenCalledWith("PLwUNvBOxUWrGmsycbYT7PmpAKV6EhvdXj");
    expect(result.previewSongs[0].platform).toBe("ytmusic");
  });

  it("【体验修复 C】music.youtube.com 链接由 ytmusic 门控：未启用 → 明确提示且不触碰 provider", async () => {
    const providerFor = vi.fn(() => { throw new Error("must not be called"); });
    const result = await resolveImportPlaylist(YTM_DOMAIN_PL_LINK, {
      providerFor: providerFor as unknown as ResolveImportPlaylistDeps["providerFor"],
      // enabled 列表里没有 ytmusic（youtube 开着也没用——归类已经是 ytmusic）。
      isPlatformEnabled: (platform) => platform !== "ytmusic",
    });
    expect(result).toMatchObject({ ok: false, message: "音源未启用：ytmusic" });
    expect(providerFor).not.toHaveBeenCalled();
  });

  it("【体验修复 C】isMusicYoutubeHost 只认 music.youtube.com 主机（含 BBCode 剥离）", () => {
    expect(isMusicYoutubeHost("https://music.youtube.com/playlist?list=PLx")).toBe(true);
    expect(isMusicYoutubeHost("https://MUSIC.YouTube.com/playlist?list=PLx")).toBe(true);
    // TeamSpeak 客户端粘贴链接时包的 BBCode（[url=目标]显示文本[/url]，
    // 显示文本通常也是同一条链接；剥离属性后 URL 仍在）。
    expect(
      isMusicYoutubeHost("[url=https://music.youtube.com/playlist?list=PLx]https://music.youtube.com/playlist?list=PLx[/url]"),
    ).toBe(true);
    expect(isMusicYoutubeHost("https://www.youtube.com/playlist?list=PLx")).toBe(false);
    expect(isMusicYoutubeHost("https://youtu.be/xyz")).toBe(false);
    // 主机后缀伪装不算：域名必须恰好是 music.youtube.com。
    expect(isMusicYoutubeHost("https://music.youtube.com.evil.example/playlist?list=PLx")).toBe(false);
    expect(isMusicYoutubeHost("随便一句话")).toBe(false);
  });

  it("解析网易云 / QQ 歌单链接，并带上 getPlaylistDetail 的名称与封面", async () => {
    const deps = depsFor({
      platform: "netease",
      getPlaylistSongs: async () => songs(2, "netease"),
      getPlaylistDetail: async () => ({ name: "我的宝藏歌单", coverUrl: "pl-cover", songCount: 2, id: "123", description: "", platform: "netease" as const }),
    });
    const ne = await resolveImportPlaylist("https://music.163.com/#/playlist?id=123", deps);
    expect(ne.ok && ne).toMatchObject({ ok: true, platform: "netease", playlistId: "123", name: "我的宝藏歌单", coverUrl: "pl-cover", totalCount: 2 });

    const qqDeps = depsFor({
      platform: "qq",
      getPlaylistSongs: async () => songs(1, "qq"),
      getPlaylistDetail: async () => { throw new Error("detail down"); },
    });
    const qq = await resolveImportPlaylist("https://y.qq.com/n/ryqq/playlist/999", qqDeps);
    // 元数据 best-effort：detail 抛错不拖垮预览，封面回退第一首。
    expect(qq.ok && qq).toMatchObject({ ok: true, platform: "qq", playlistId: "999", coverUrl: "cover-1" });
    expect(qq.ok && qq.name).toBeUndefined();
  });

  it("预览最多 50 首，totalCount 仍是全量", async () => {
    const result = await resolveImportPlaylist(
      "https://www.youtube.com/playlist?list=PLbig",
      depsFor({ platform: "youtube", getPlaylistSongs: async () => songs(120) }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.totalCount).toBe(120);
    expect(result.previewSongs).toHaveLength(IMPORT_PREVIEW_LIMIT);
  });

  it("YTM 原生歌单（LM…/L… 前缀）给友好提示，且绝不去展开", async () => {
    expect(isYtmNativePlaylistId("LMabc123")).toBe(true);
    expect(isYtmNativePlaylistId("Lxyz")).toBe(true);
    expect(isYtmNativePlaylistId("PLwUNvBOx")).toBe(false);
    expect(isYtmNativePlaylistId("lowercase-id")).toBe(false);

    const getPlaylistSongs = vi.fn(async () => songs(1));
    const result = await resolveImportPlaylist(
      "https://music.youtube.com/playlist?list=LMabcdef123",
      depsFor({ platform: "youtube", getPlaylistSongs }),
    );
    expect(result).toMatchObject({ ok: false, message: YTM_NATIVE_PLAYLIST_MESSAGE });
    expect(getPlaylistSongs).not.toHaveBeenCalled();
  });

  it("未启用平台被门控：给出明确信息，且不触碰 provider", async () => {
    const getPlaylistSongs = vi.fn(async () => songs(1));
    const result = await resolveImportPlaylist(
      "https://www.youtube.com/playlist?list=PLx",
      depsFor({ platform: "youtube", getPlaylistSongs }, ["netease", "qq"]),
    );
    expect(result).toMatchObject({ ok: false, message: "音源未启用：youtube" });
    expect(getPlaylistSongs).not.toHaveBeenCalled();
  });

  it("展开为空给明确信息", async () => {
    const result = await resolveImportPlaylist(
      "https://www.youtube.com/playlist?list=PLEmpty",
      depsFor({ platform: "youtube", getPlaylistSongs: async () => [] }),
    );
    expect(result).toMatchObject({ ok: false, message: EMPTY_PLAYLIST_MESSAGE });
  });

  it("上游展开异常：只给通用文案 + 写日志，细节不回显（安全红线）", async () => {
    const onExpansionError = vi.fn();
    const result = await resolveImportPlaylist(
      "https://music.163.com/playlist?id=555",
      {
        providerFor: (() => ({
          platform: "netease",
          getPlaylistSongs: async () => { throw new Error("upstream secret detail https://internal/leak"); },
        })) as unknown as ResolveImportPlaylistDeps["providerFor"],
        isPlatformEnabled: () => true,
        onExpansionError,
      },
    );
    expect(result).toMatchObject({ ok: false, message: EXPANSION_FAILED_MESSAGE });
    expect(JSON.stringify(result)).not.toContain("internal/leak");
    expect(onExpansionError).toHaveBeenCalledOnce();
  });

  it("不识别的链接（白名单外平台 / 任意 URL）绝不抓取，只给固定文案", async () => {
    const providerFor = vi.fn(() => { throw new Error("must not be called"); });
    for (const bad of [
      "https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M",
      "https://www.bilibili.com/playlist/av12345",
      "https://example.com/anything",
      "随便一句话",
    ]) {
      const result = await resolveImportPlaylist(bad, { providerFor, isPlatformEnabled: () => true });
      expect(result.ok).toBe(false);
      if (result.ok) continue;
      // 固定文案，不回显用户输入之外的内容。
      expect(result.message).toBe(UNRECOGNIZED_LINK_MESSAGE);
    }
    // 缺失 / 非字符串 → 「请粘贴歌单链接」。
    for (const bad of ["", "   ", undefined, null, 42, {}]) {
      const result = await resolveImportPlaylist(bad, { providerFor, isPlatformEnabled: () => true });
      expect(result).toMatchObject({ ok: false, message: "请粘贴歌单链接" });
    }
    expect(providerFor).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// 路由级：鉴权与 play-playlist 同口径（player.control + guest playCollection）
// ---------------------------------------------------------------------------

function routerFixture(
  provider: Record<string, unknown>,
  user: Record<string, unknown> = { role: "admin", username: "owner" },
  options: { enabled?: string[]; idle?: boolean } = {},
) {
  const queue = new PlayQueue();
  const player = {
    stop: vi.fn(),
    resetFailures: vi.fn(),
    getState: () => (options.idle ? "idle" : "playing"),
  };
  const bot = {
    getProviderFor: () => provider,
    getQueueManager: () => queue,
    getPlayer: () => player,
    runExclusive: (work: () => Promise<unknown>) => work(),
    resolveAndPlay: vi.fn(async () => true),
    emit: vi.fn(),
    assertProviderEnabled: (platform: string) => {
      if (!(options.enabled ?? ["netease", "qq", "youtube", "bilibili", "ytmusic"]).includes(platform)) {
        throw new Error(`音源未启用：${platform}`);
      }
    },
  };
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as any).user = user;
    next();
  });
  app.use("/api/player", createPlayerRouter({ getBot: () => bot } as any, { error: vi.fn() } as any));
  return { app, queue, player, bot };
}

describe("POST /api/player/:botId/import-playlist/resolve (路由)", () => {
  it("鉴权与 play-playlist 同口径：guest 无 playCollection → 403，有 → 放行", async () => {
    const provider = { platform: "youtube", getPlaylistSongs: async () => songs(1) };
    const deny = routerFixture(provider, { id: "__guest__", role: "guest", bots: "all", guest: { playCollection: false } });
    expect((await request(deny.app).post("/api/player/b/import-playlist/resolve").send({ url: YTM_DOMAIN_PL_LINK })).status).toBe(403);

    const allow = routerFixture(provider, { id: "__guest__", role: "guest", bots: "all", guest: { playCollection: true } });
    const res = await request(allow.app).post("/api/player/b/import-playlist/resolve").send({ url: YTM_DOMAIN_PL_LINK }).expect(200);
    // 【体验修复 C】music.youtube.com 域名的链接归 ytmusic（徽标全链路一致）。
    expect(res.body).toMatchObject({ ok: true, platform: "ytmusic", playlistId: "PLwUNvBOxUWrGmsycbYT7PmpAKV6EhvdXj" });
  });

  it("member 无 player.control → 403（bots 全开，确保 403 来自能力门而非机器人访问门）", async () => {
    const { app } = routerFixture(
      { platform: "youtube", getPlaylistSongs: async () => songs(1) },
      { id: "u1", role: "member", username: "m", bots: "all", capabilities: new Set(["bot.manage"]) },
    );
    expect((await request(app).post("/api/player/b/import-playlist/resolve").send({ url: YTM_DOMAIN_PL_LINK })).status).toBe(403);
  });

  it("未启用平台在路由层同样被门控（music.youtube.com 链接按 ytmusic 门控）", async () => {
    const { app } = routerFixture(
      { platform: "youtube", getPlaylistSongs: async () => songs(1) },
      { role: "admin", username: "owner" },
      { enabled: ["netease"] },
    );
    const res = await request(app).post("/api/player/b/import-playlist/resolve").send({ url: YTM_DOMAIN_PL_LINK }).expect(200);
    expect(res.body).toMatchObject({ ok: false, message: "音源未启用：ytmusic" });
  });

  it("缺 url → 200 ok:false（弹窗只有一条失败展示路径，与空歌单同契约）", async () => {
    const { app } = routerFixture({ platform: "youtube", getPlaylistSongs: async () => songs(1) });
    const res = await request(app).post("/api/player/b/import-playlist/resolve").send({}).expect(200);
    expect(res.body).toMatchObject({ ok: false, message: "请粘贴歌单链接" });
  });
});

describe("POST /api/player/:botId/add-playlist (追加到队列)", () => {
  it("追加到队列末尾，不动当前播放，请求人记在每首歌上", async () => {
    const provider = { platform: "netease", getPlaylistSongs: async () => songs(3, "netease") };
    const { app, queue, player } = routerFixture(provider);
    queue.add(song("current", "netease"));
    queue.play();

    const res = await request(app).post("/api/player/b/add-playlist").send({ playlistId: "pl-1", platform: "netease" }).expect(200);

    expect(res.body).toMatchObject({ ok: true, message: "已追加 3 首到队列末尾" });
    expect(queue.list().map((s) => s.id)).toEqual(["current", "1", "2", "3"]);
    expect(queue.current()?.id).toBe("current");
    expect(player.stop).not.toHaveBeenCalled();
    expect(queue.list()[1].requestedBy).toBe("owner");
  });

  it("队列空闲时起播第一首新追加的歌（add-song 同口径）", async () => {
    const provider = { platform: "netease", getPlaylistSongs: async () => songs(2, "netease") };
    const { app, queue } = routerFixture(provider, { role: "admin", username: "owner" }, { idle: true });

    const res = await request(app).post("/api/player/b/add-playlist").send({ playlistId: "pl-1", platform: "netease" }).expect(200);

    expect(res.body).toMatchObject({ ok: true, message: expect.stringContaining("正在播放：song-1") });
    expect(queue.current()?.id).toBe("1");
  });

  it("歌单为空 / 全部无法播放 → ok:false，队列不动", async () => {
    const empty = routerFixture({ platform: "netease", getPlaylistSongs: async () => [] });
    const resEmpty = await request(empty.app).post("/api/player/b/add-playlist").send({ playlistId: "pl", platform: "netease" }).expect(200);
    expect(resEmpty.body).toMatchObject({ ok: false, message: "Playlist is empty" });
    expect(empty.queue.size()).toBe(0);

    const qq = routerFixture({
      platform: "qq",
      getPlaylistSongs: async () => songs(2, "qq"),
      getPlayableSongIds: async () => new Set<string>(),
    });
    const resQq = await request(qq.app).post("/api/player/b/add-playlist").send({ playlistId: "pl", platform: "qq" }).expect(200);
    expect(resQq.body).toMatchObject({ ok: false, message: "歌单 2 首歌曲均无法播放" });
    expect(qq.queue.size()).toBe(0);
  });

  it("QQ 房间过滤：只追加共享账号播得动的歌", async () => {
    const provider = {
      platform: "qq",
      getPlaylistSongs: async () => songs(2, "qq"),
      getPlayableSongIds: async () => new Set(["2"]),
    };
    const { app, queue } = routerFixture(provider);
    const res = await request(app).post("/api/player/b/add-playlist").send({ playlistId: "pl", platform: "qq" }).expect(200);
    expect(res.body).toMatchObject({ ok: true, message: "已追加 1/2 首到队列末尾" });
    expect(queue.list().map((s) => s.id)).toEqual(["2"]);
  });

  it("guest 无 playCollection → 403；有 → 放行", async () => {
    const provider = { platform: "netease", getPlaylistSongs: async () => songs(1, "netease") };
    const deny = routerFixture(provider, { id: "__guest__", role: "guest", bots: "all", guest: { playCollection: false } });
    expect((await request(deny.app).post("/api/player/b/add-playlist").send({ playlistId: "pl", platform: "netease" })).status).toBe(403);

    const allow = routerFixture(provider, { id: "__guest__", role: "guest", bots: "all", guest: { playCollection: true } });
    expect((await request(allow.app).post("/api/player/b/add-playlist").send({ playlistId: "pl", platform: "netease" })).status).not.toBe(403);
  });
});