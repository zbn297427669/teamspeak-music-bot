import { describe, it, expect, vi } from "vitest";
import pino from "pino";
import { createDatabase, type BotDatabase } from "../../data/database.js";
import {
  createFavoriteHealer,
  favoriteNeedsHeal,
  HEALABLE_PLATFORMS,
} from "./favorite-heal.js";
import type { PlaylistDetail } from "../../music/provider.js";

const logger = pino({ level: "silent" });

/** favorite_playlists.userId 有外键 → 先造用户（与 ensureGuestUser 同形）。 */
function seedUser(db: BotDatabase, id: string): void {
  const now = Date.now();
  db.db
    .prepare(
      "INSERT INTO users (id, username, passwordHash, createdAt, updatedAt, role) VALUES (?, ?, '!', ?, ?, 'admin')",
    )
    .run(id, id, now, now);
}

/** Owner 实测过的旧收藏行：music.youtube.com 链接被旧代码标成 youtube，
 *  兜底名 + 空封面（item 280 封面修复上线前的产物）。 */
function legacyRow(db: BotDatabase, userId = "u1", over: Record<string, unknown> = {}) {
  seedUser(db, userId);
  db.addFavorite(userId, {
    platform: "youtube",
    playlistId: "PLwUNvBOxUWrGmsycbYT7PmpAKV6EhvdXj",
    name: "导入歌单",
    coverUrl: "",
    songCount: 202,
    ...over,
  });
  return db.getFavorites(userId)[0];
}

function detail(over: Partial<PlaylistDetail> = {}): PlaylistDetail {
  return {
    id: "PLwUNvBOxUWrGmsycbYT7PmpAKV6EhvdXj",
    name: "真实歌单名",
    description: "",
    coverUrl: "https://i.ytimg.com/vi/x/hqdefault.jpg",
    songCount: 202,
    ...over,
  };
}

/** 等待 fire-and-forget 的 healRow 微任务链落定。 */
async function flush() {
  for (let i = 0; i < 8; i++) await Promise.resolve();
  await new Promise((r) => setTimeout(r, 0));
}

describe("favoriteNeedsHeal（触发条件）", () => {
  it("空封面 → 需要自愈", () => {
    expect(favoriteNeedsHeal({ coverUrl: "", name: "电音精选" })).toBe(true);
  });

  it("兜底名「导入歌单」 → 需要自愈（即使有封面）", () => {
    expect(favoriteNeedsHeal({ coverUrl: "https://x/c.jpg", name: "导入歌单" })).toBe(true);
  });

  it("数据完整 → 不触发（新版流程产物，平台也不动）", () => {
    expect(favoriteNeedsHeal({ coverUrl: "https://x/c.jpg", name: "电音精选" })).toBe(false);
  });

  it("HEALABLE_PLATFORMS 覆盖有 getPlaylistDetail 来源的平台", () => {
    for (const p of ["youtube", "ytmusic", "netease", "qq", "kugou", "jellyfin"]) {
      expect(HEALABLE_PLATFORMS.has(p)).toBe(true);
    }
    expect(HEALABLE_PLATFORMS.has("bilibili")).toBe(false);
    expect(HEALABLE_PLATFORMS.has("spotify")).toBe(false);
  });
});

describe("createFavoriteHealer.schedule（后台补全）", () => {
  it("旧收藏行：补全真名+封面，并把误标的 youtube 纠正为 ytmusic", async () => {
    const db = createDatabase(":memory:");
    const row = legacyRow(db);
    const getDetail = vi.fn(async () => detail());
    const healer = createFavoriteHealer({ database: db, logger, getDetail });

    healer.schedule(db.getFavorites("u1"));
    await flush();

    expect(getDetail).toHaveBeenCalledWith("youtube", row.playlistId);
    const healed = db.getFavorites("u1")[0];
    expect(healed.name).toBe("真实歌单名");
    expect(healed.coverUrl).toBe("https://i.ytimg.com/vi/x/hqdefault.jpg");
    expect(healed.platform).toBe("ytmusic");
    expect(healed.healedAt).not.toBe("");
    db.close();
  });

  it("youtube 行但名称是真实名（新版归类）：只补封面，平台保持 youtube", async () => {
    const db = createDatabase(":memory:");
    seedUser(db, "u1");
    db.addFavorite("u1", {
      platform: "youtube",
      playlistId: "PLreal1",
      name: "My YouTube Playlist",
      coverUrl: "",
      songCount: 5,
    });
    const getDetail = vi.fn(async () => detail({ id: "PLreal1", name: "My YouTube Playlist" }));
    const healer = createFavoriteHealer({ database: db, logger, getDetail });

    healer.schedule(db.getFavorites("u1"));
    await flush();

    const healed = db.getFavorites("u1")[0];
    expect(healed.name).toBe("My YouTube Playlist");
    expect(healed.coverUrl).toBe("https://i.ytimg.com/vi/x/hqdefault.jpg");
    expect(healed.platform).toBe("youtube");
    db.close();
  });

  it("数据完整的行不触发解析", async () => {
    const db = createDatabase(":memory:");
    seedUser(db, "u1");
    db.addFavorite("u1", {
      platform: "ytmusic",
      playlistId: "PLgood1",
      name: "电音精选",
      coverUrl: "https://x/c.jpg",
      songCount: 9,
    });
    const getDetail = vi.fn(async () => detail());
    const healer = createFavoriteHealer({ database: db, logger, getDetail });

    healer.schedule(db.getFavorites("u1"));
    await flush();

    expect(getDetail).not.toHaveBeenCalled();
    db.close();
  });

  it("无从补全的平台（bilibili）不触发", async () => {
    const db = createDatabase(":memory:");
    seedUser(db, "u1");
    db.addFavorite("u1", {
      platform: "bilibili",
      playlistId: "PLbili1",
      name: "导入歌单",
      coverUrl: "",
      songCount: 3,
    });
    const getDetail = vi.fn(async () => detail());
    const healer = createFavoriteHealer({ database: db, logger, getDetail });

    healer.schedule(db.getFavorites("u1"));
    await flush();

    expect(getDetail).not.toHaveBeenCalled();
    db.close();
  });

  it("解析失败（null）：不落库、且同一行不再重试（不狂刷 yt-dlp）", async () => {
    const db = createDatabase(":memory:");
    const row = legacyRow(db);
    const getDetail = vi.fn(async () => null);
    const healer = createFavoriteHealer({ database: db, logger, getDetail });

    healer.schedule(db.getFavorites("u1"));
    await flush();
    expect(getDetail).toHaveBeenCalledTimes(1);
    expect(db.getFavorites("u1")[0].name).toBe("导入歌单"); // 原样未动

    // 再次加载（模拟每次页面加载都会触发的 schedule）：healedAt 已认领 → 不再解析。
    healer.schedule(db.getFavorites("u1"));
    healer.schedule(db.getFavorites("u1"));
    await flush();
    expect(getDetail).toHaveBeenCalledTimes(1);
    expect(db.getFavorites("u1")[0].id).toBe(row.id);
    db.close();
  });

  it("成功补全后再次 schedule 不重复解析（数据已完整 + healedAt 已认领）", async () => {
    const db = createDatabase(":memory:");
    legacyRow(db);
    const getDetail = vi.fn(async () => detail());
    const healer = createFavoriteHealer({ database: db, logger, getDetail });

    healer.schedule(db.getFavorites("u1"));
    await flush();
    healer.schedule(db.getFavorites("u1"));
    await flush();

    expect(getDetail).toHaveBeenCalledTimes(1);
    db.close();
  });

  it("youtube→ytmusic 纠正撞上同用户已有 ytmusic 行：删掉旧 youtube 行去重", async () => {
    const db = createDatabase(":memory:");
    seedUser(db, "u1");
    // 分裂现场：同一歌单新旧两次收藏各一行。
    db.addFavorite("u1", {
      platform: "ytmusic",
      playlistId: "PLdup1",
      name: "电音精选",
      coverUrl: "https://x/new.jpg",
      songCount: 7,
    });
    db.addFavorite("u1", {
      platform: "youtube",
      playlistId: "PLdup1",
      name: "导入歌单",
      coverUrl: "",
      songCount: 7,
    });
    const getDetail = vi.fn(async () => detail({ id: "PLdup1", name: "电音精选" }));
    const healer = createFavoriteHealer({ database: db, logger, getDetail });

    healer.schedule(db.getFavorites("u1"));
    await flush();

    const rows = db.getFavorites("u1");
    expect(rows).toHaveLength(1);
    expect(rows[0].platform).toBe("ytmusic");
    expect(rows[0].name).toBe("电音精选");
    db.close();
  });

  it("不同用户的同一歌单行：各自认领，解析请求按 playlistId 去重共享", async () => {
    const db = createDatabase(":memory:");
    seedUser(db, "u1");
    seedUser(db, "u2");
    db.addFavorite("u1", { platform: "youtube", playlistId: "PLmulti", name: "导入歌单", coverUrl: "", songCount: 1 });
    db.addFavorite("u2", { platform: "youtube", playlistId: "PLmulti", name: "导入歌单", coverUrl: "", songCount: 1 });

    let resolveDetail!: (v: PlaylistDetail) => void;
    const gate = new Promise<PlaylistDetail>((res) => {
      resolveDetail = res;
    });
    const getDetail = vi.fn(() => gate);
    const healer = createFavoriteHealer({ database: db, logger, getDetail });

    // 两个用户的收藏先后到达（同一歌单）。
    healer.schedule(db.getFavorites("u1"));
    healer.schedule(db.getFavorites("u2"));
    // 同一 (platform, playlistId) 只发一次上游解析。
    expect(getDetail).toHaveBeenCalledTimes(1);

    resolveDetail(detail({ id: "PLmulti", name: "共享歌单" }));
    await flush();

    expect(db.getFavorites("u1")[0].name).toBe("共享歌单");
    expect(db.getFavorites("u2")[0].name).toBe("共享歌单");
    expect(db.getFavorites("u1")[0].platform).toBe("ytmusic");
    db.close();
  });

  it("schedule 同步返回、绝不抛出（getDetail 直接 throw 也只进日志）", async () => {
    const db = createDatabase(":memory:");
    legacyRow(db);
    const healer = createFavoriteHealer({
      database: db,
      logger,
      getDetail: async () => {
        throw new Error("upstream down");
      },
    });

    expect(() => healer.schedule(db.getFavorites("u1"))).not.toThrow();
    await flush(); // 不抛未处理拒绝即通过
    // 失败已认领：行保持原样，不再重试。
    expect(db.getFavorites("u1")[0].name).toBe("导入歌单");
    db.close();
  });
});