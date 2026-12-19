import type { BotDatabase, FavoritePlaylist } from "../../data/database.js";
import { FAVORITE_FALLBACK_NAME } from "../../data/database.js";
import type { Logger } from "../../logger.js";
import type { PlaylistDetail } from "../../music/provider.js";

/**
 * 【收藏自愈】旧版收藏的后台补全——fire-and-forget，绝不阻塞请求。
 *
 * 背景（owner 实测）：导入歌单的平台归类修复（music.youtube.com → ytmusic）
 * 上线前收藏的歌单被标成 youtube，且当时不拉歌单元数据，落库的是兜底名
 * 「导入歌单」+ 空封面。同一歌单新旧两次收藏还会分裂成两条不同平台的行。
 *
 * 机制：
 *  - 触发（读到收藏时）：coverUrl 为空 || name 是兜底名「导入歌单」。
 *    「platform 与 playlistId 实际平台不符」没有独立信号可查——库里不存原始
 *    链接，youtube 与 ytmusic 共用同一套 list id；但旧流误标 music.youtube.com
 *    的行必然带着兜底名签名（旧 resolve 不拉元数据），平台纠正就搭在这次
 *    补全的车上（见 healRow）。数据完整的行（新版流程产物）不触发、不动平台。
 *  - 落库：补全结果 UPDATE 回 favorite_playlists（名称 / 封面 / 平台），
 *    下次加载直接读到好数据，不再解析。
 *  - 不狂刷：每行有 healedAt 认领标记（claimFavoriteHeal 原子写），成功或
 *    失败都只尝试一次、不重试；同一 (platform, playlistId) 的并发解析共享
 *    同一个 in-flight Promise。
 *  - 平台纠正安全性：YouTube 与 YouTube Music 共用 list id / 同一 yt-dlp
 *    底座（expandYtPlaylistSongs / fetchYtPlaylistDetail / resolveYtAudioUrl），
 *    youtube→ytmusic 只改归类标签，播放与展开路径不变。纠正时若同用户已有
 *    ytmusic 同 id 行（分裂残留），直接删掉旧的 youtube 行去重，避免撞
 *    UNIQUE(userId, platform, playlistId)。
 */

/** 能取到真实元数据（名称/封面）的平台——其余平台无从补全，不触发解析。 */
export const HEALABLE_PLATFORMS: ReadonlySet<string> = new Set([
  "youtube",
  "ytmusic",
  "netease",
  "qq",
  "kugou",
  "jellyfin",
]);

/** 触发条件：封面缺失或名称是导入弹窗兜底值（旧版导入流产物的签名）。 */
export function favoriteNeedsHeal(fav: Pick<FavoritePlaylist, "coverUrl" | "name">): boolean {
  return fav.coverUrl === "" || fav.name === FAVORITE_FALLBACK_NAME;
}

export interface FavoriteHealerOptions {
  database: BotDatabase;
  logger: Logger;
  /**
   * 取歌单真实元数据（注入：YouTube/YTM 走 yt-dlp 共享底座，其余走对应
   * provider 的 getPlaylistDetail）。失败 / 无元数据返回 null——不 throw。
   */
  getDetail: (platform: string, playlistId: string) => Promise<PlaylistDetail | null>;
}

export interface FavoriteHealer {
  /** GET /api/favorites 返回后调用：认领并后台补全需要自愈的收藏。同步返回。 */
  schedule(favorites: FavoritePlaylist[]): void;
}

export function createFavoriteHealer(options: FavoriteHealerOptions): FavoriteHealer {
  const { database, logger, getDetail } = options;

  /** 同一 (platform, playlistId) 并发解析共享一个请求（认领是每行的，解析是每歌单的）。 */
  const inFlight = new Map<string, Promise<PlaylistDetail | null>>();

  function fetchDetailOnce(platform: string, playlistId: string): Promise<PlaylistDetail | null> {
    const key = `${platform}:${playlistId}`;
    let pending = inFlight.get(key);
    if (!pending) {
      pending = getDetail(platform, playlistId).finally(() => inFlight.delete(key));
      inFlight.set(key, pending);
    }
    return pending;
  }

  async function healRow(fav: FavoritePlaylist): Promise<void> {
    let detail: PlaylistDetail | null;
    try {
      detail = await fetchDetailOnce(fav.platform, fav.playlistId);
    } catch (err) {
      logger.warn({ err, platform: fav.platform, playlistId: fav.playlistId }, "favorite heal: detail fetch threw");
      return;
    }
    if (!detail?.name) {
      // 拉不到真实元数据：healedAt 已认领过，不再重试（失败不反复重试）。
      logger.info({ platform: fav.platform, playlistId: fav.playlistId }, "favorite heal: no detail, giving up");
      return;
    }

    let platform = fav.platform;
    if (platform === "youtube" && fav.name === FAVORITE_FALLBACK_NAME) {
      // 旧导入流把 music.youtube.com 误标成 youtube 的签名特征（兜底名 +
      // 无封面）→ 纠正为 ytmusic。YT 两平台同 list id、同解析底座，纠正安全。
      platform = "ytmusic";
      if (database.isFavorited(fav.userId, fav.playlistId, "ytmusic")) {
        // 同用户已有 ytmusic 同 id 行：这条 youtube 行是分裂残留，删掉去重
        // （也避免撞 UNIQUE(userId, platform, playlistId)）。
        database.removeFavorite(fav.userId, fav.playlistId, fav.platform);
        logger.info(
          { userId: fav.userId, playlistId: fav.playlistId },
          "favorite heal: dropped legacy youtube row (ytmusic duplicate exists)",
        );
        return;
      }
    }

    database.updateFavorite(fav.id, {
      platform,
      name: detail.name,
      coverUrl: detail.coverUrl || fav.coverUrl,
    });
    logger.info(
      { userId: fav.userId, playlistId: fav.playlistId, platform, name: detail.name },
      "favorite heal: updated",
    );
  }

  return {
    schedule(favorites) {
      for (const fav of favorites) {
        if (fav.healedAt !== "") continue; // 尝试过（成功或失败）——不再碰。
        if (!HEALABLE_PLATFORMS.has(fav.platform)) continue; // 无从补全的平台。
        if (!favoriteNeedsHeal(fav)) continue;
        // 先认领再解析：认领失败（并发 / 已认领）就跳过，保证每行至多一次解析。
        if (!database.claimFavoriteHeal(fav.id, new Date().toISOString())) continue;
        void healRow(fav).catch((err) => {
          // healRow 自身全捕获；这里是兜底，绝不让异常漏进请求路径。
          logger.warn({ err, platform: fav.platform, playlistId: fav.playlistId }, "favorite heal failed");
        });
      }
    },
  };
}