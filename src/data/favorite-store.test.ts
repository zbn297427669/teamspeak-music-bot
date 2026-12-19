import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, expect, afterEach } from "vitest";
import { createDatabase, type BotDatabase } from "./database.js";

/**
 * favorite_playlists 的 imported / healedAt 两列（收藏修复包）：
 *  - 新库直接带列；
 *  - 旧库（线上已存在、无这两列）经 migrateSchema 补列 + 回填 imported；
 *  - 自愈认领 / 元数据回写两个新方法。
 */

const dirs: string[] = [];

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function tempDb(): { db: BotDatabase; path: string } {
  const dir = mkdtempSync(join(tmpdir(), "tsmb-fav-"));
  dirs.push(dir);
  const path = join(dir, "test.db");
  return { db: createDatabase(path), path };
}

/** favorite_playlists.userId 有外键 → 先造用户（与 ensureGuestUser 同形）。 */
function seedUser(db: BotDatabase, id: string): void {
  const now = Date.now();
  db.db
    .prepare(
      "INSERT INTO users (id, username, passwordHash, createdAt, updatedAt, role) VALUES (?, ?, '!', ?, ?, 'admin')",
    )
    .run(id, id, now, now);
}

describe("favorite_playlists.imported（新库）", () => {
  it("addFavorite 默认 imported=false，弹窗收藏传 true 落库", () => {
    const { db } = tempDb();
    seedUser(db, "u1");
    db.addFavorite("u1", { platform: "ytmusic", playlistId: "PLa", name: "A", coverUrl: "", songCount: 1 });
    db.addFavorite("u1", {
      platform: "ytmusic",
      playlistId: "PLb",
      name: "导入歌单",
      coverUrl: "",
      songCount: 2,
      imported: true,
    });
    const rows = db.getFavorites("u1");
    const a = rows.find((r) => r.playlistId === "PLa")!;
    const b = rows.find((r) => r.playlistId === "PLb")!;
    expect(a.imported).toBe(false);
    expect(b.imported).toBe(true);
    expect(a.healedAt).toBe("");
    db.close();
  });
});

describe("favorite_playlists 迁移（旧库 → 新列 + 回填）", () => {
  /** 造一个「旧 schema」库：删掉新列、按旧列插入遗留行，重开触发迁移。 */
  function legacyDb(): { db: BotDatabase; path: string } {
    const { db, path } = tempDb();
    seedUser(db, "u1");
    db.db.exec("ALTER TABLE favorite_playlists DROP COLUMN imported");
    db.db.exec("ALTER TABLE favorite_playlists DROP COLUMN healedAt");
    const insert = db.db.prepare(
      "INSERT INTO favorite_playlists (userId, platform, playlistId, name, coverUrl, songCount, createdAt) VALUES (?, ?, ?, ?, ?, ?, ?)",
    );
    // owner 实测的两条现场 + 对照行。
    insert.run("u1", "youtube", "PLwUNvBOxUWrGmsycbYT7PmpAKV6EhvdXj", "导入歌单", "", 202, "2026-12-18 10:14:00");
    insert.run("u1", "ytmusic", "PLBaXFnAx4_5M", "电音史上最伟大的250首EDM音乐作品", "https://x/c.jpg", 241, "2026-12-18 12:04:00");
    insert.run("u1", "netease", "PLnative1", "我的网易云歌单", "https://x/n.jpg", 30, "2026-12-18 09:00:00");
    insert.run("u1", "qq", "PLqq1", "未知歌单", "", 5, "2026-12-18 08:00:00");
    db.close();
    return { db: createDatabase(path), path };
  }

  it("重开库后 imported/healedAt 列回来了，遗留行按签名回填 imported", () => {
    const { db } = legacyDb();
    const rows = db.getFavorites("u1");
    const byId = Object.fromEntries(rows.map((r) => [r.playlistId, r]));

    // 兜底名「导入歌单」→ 一定是导入弹窗产物。
    expect(byId["PLwUNvBOxUWrGmsycbYT7PmpAKV6EhvdXj"].imported).toBe(true);
    // 旧版 youtube/ytmusic 行只可能来自导入弹窗（无原生 YT 歌单入口）。
    expect(byId["PLBaXFnAx4_5M"].imported).toBe(true);
    // 平台原生收藏不回填。
    expect(byId["PLnative1"].imported).toBe(false);
    expect(byId["PLqq1"].imported).toBe(false);
    // 所有行 healedAt 从 '' 开始（自愈尚未尝试）。
    for (const r of rows) expect(r.healedAt).toBe("");
    db.close();
  });

  it("迁移幂等：再次重开不报错、行数与回填保持", () => {
    const { path } = legacyDb();
    let db = createDatabase(path);
    db.addFavorite("u1", { platform: "netease", playlistId: "PLnew", name: "新收藏", coverUrl: "", songCount: 1 });
    db.close();
    db = createDatabase(path);
    const rows = db.getFavorites("u1");
    expect(rows).toHaveLength(5); // 4 条遗留 + 1 条新收藏
    expect(rows.find((r) => r.playlistId === "PLnew")!.imported).toBe(false);
    expect(rows.find((r) => r.playlistId === "PLnative1")!.imported).toBe(false);
    db.close();
  });
});

describe("claimFavoriteHeal / updateFavorite（自愈落库）", () => {
  it("claim 只成功一次（原子认领，失败不重试的依据）", () => {
    const { db } = tempDb();
    seedUser(db, "u1");
    db.addFavorite("u1", { platform: "youtube", playlistId: "PLc", name: "导入歌单", coverUrl: "", songCount: 1 });
    const id = db.getFavorites("u1")[0].id;

    expect(db.claimFavoriteHeal(id, "2026-12-19T00:00:00.000Z")).toBe(true);
    expect(db.claimFavoriteHeal(id, "2026-12-19T00:01:00.000Z")).toBe(false);
    expect(db.getFavorites("u1")[0].healedAt).toBe("2026-12-19T00:00:00.000Z");
    // 不存在的行：认领失败。
    expect(db.claimFavoriteHeal(999999, "2026-12-19T00:00:00.000Z")).toBe(false);
    db.close();
  });

  it("updateFavorite 回写平台纠正 + 真名 + 封面", () => {
    const { db } = tempDb();
    seedUser(db, "u1");
    db.addFavorite("u1", { platform: "youtube", playlistId: "PLu", name: "导入歌单", coverUrl: "", songCount: 202 });
    const id = db.getFavorites("u1")[0].id;

    db.updateFavorite(id, {
      platform: "ytmusic",
      name: "真实歌单名",
      coverUrl: "https://i.ytimg.com/vi/x/hqdefault.jpg",
    });

    const row = db.getFavorites("u1")[0];
    expect(row.platform).toBe("ytmusic");
    expect(row.name).toBe("真实歌单名");
    expect(row.coverUrl).toBe("https://i.ytimg.com/vi/x/hqdefault.jpg");
    expect(row.songCount).toBe(202); // 未涉及的字段不动
    db.close();
  });

  it("updateFavorite 只影响目标行（按 id，不串号）", () => {
    const { db } = tempDb();
    seedUser(db, "u1");
    db.addFavorite("u1", { platform: "youtube", playlistId: "PLa", name: "导入歌单", coverUrl: "", songCount: 1 });
    db.addFavorite("u1", { platform: "youtube", playlistId: "PLb", name: "导入歌单", coverUrl: "", songCount: 2 });
    const rows = db.getFavorites("u1");
    const target = rows.find((r) => r.playlistId === "PLa")!;
    const other = rows.find((r) => r.playlistId === "PLb")!;

    db.updateFavorite(target.id, { platform: "ytmusic", name: "A 真名", coverUrl: "https://x/a.jpg" });

    const after = db.getFavorites("u1");
    expect(after.find((r) => r.id === target.id)!.platform).toBe("ytmusic");
    expect(after.find((r) => r.id === other.id)!.platform).toBe("youtube");
    db.close();
  });
});