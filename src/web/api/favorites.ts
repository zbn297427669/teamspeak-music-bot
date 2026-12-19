import { Router } from "express";
import type { BotDatabase } from "../../data/database.js";
import type { Logger } from "../../logger.js";
import type { FavoriteHealer } from "./favorite-heal.js";

export function createFavoritesRouter(
  database: BotDatabase,
  logger: Logger,
  /** 【收藏自愈】可选：缺席（如纯路由测试）时 GET 不触发后台补全。 */
  healer?: FavoriteHealer,
): Router {
  const router = Router();

  // GET /api/favorites — 获取当前用户的所有收藏
  router.get("/", (req, res) => {
    const userId = req.user!.id;
    const favorites = database.getFavorites(userId);
    res.json({ favorites });
    // 【收藏自愈】响应发出后再认领后台补全（fire-and-forget）：旧版收藏
    // （空封面 / 兜底名）异步解析真实名称+封面并纠正平台，结果落库，
    // 绝不阻塞本次响应；每行只尝试一次（healedAt 认领）。
    healer?.schedule(favorites);
  });

  // POST /api/favorites — 添加收藏
  router.post("/", (req, res) => {
    const userId = req.user!.id;
    const { platform, playlistId, name, coverUrl, songCount, imported } = req.body ?? {};
    if (!platform || !playlistId || !name) {
      res.status(400).json({ error: "platform, playlistId, name are required" });
      return;
    }
    try {
      database.addFavorite(userId, {
        platform,
        playlistId,
        name,
        coverUrl: coverUrl ?? "",
        songCount: songCount ?? 0,
        // 「导入」角标标记：只有导入弹窗（ImportPlaylistModal）传 true；
        // 详情页 / 搜索页的心形收藏不传 → 0（平台原生收藏）。
        imported: imported === true,
      });
      logger.info({ userId, platform, playlistId, name }, "Playlist favorited");
      res.json({ success: true });
    } catch (err: unknown) {
      const e = err as { code?: string };
      if (e?.code === "SQLITE_CONSTRAINT_UNIQUE") {
        res.status(409).json({ error: "already favorited" });
        return;
      }
      logger.error({ err }, "Failed to add favorite");
      res.status(500).json({ error: "internal error" });
    }
  });

  // DELETE /api/favorites/:id — 取消收藏（只允许删除自己的）
  router.delete("/:id", (req, res) => {
    const userId = req.user!.id;
    const favId = parseInt(req.params.id, 10);
    if (isNaN(favId)) {
      res.status(400).json({ error: "invalid id" });
      return;
    }
    const favorites = database.getFavorites(userId);
    const fav = favorites.find((f) => f.id === favId);
    if (!fav) {
      res.status(404).json({ error: "favorite not found" });
      return;
    }
    database.removeFavorite(userId, fav.playlistId, fav.platform);
    logger.info({ userId, playlistId: fav.playlistId, platform: fav.platform }, "Playlist unfavorited");
    res.json({ success: true });
  });

  // GET /api/favorites/check?platform=netease&playlistId=xxx — 检查是否已收藏
  router.get("/check", (req, res) => {
    const userId = req.user!.id;
    const { platform, playlistId } = req.query;
    if (typeof platform !== "string" || typeof playlistId !== "string") {
      res.status(400).json({ error: "platform and playlistId required" });
      return;
    }
    const favorited = database.isFavorited(userId, playlistId, platform);
    res.json({ favorited });
  });

  return router;
}