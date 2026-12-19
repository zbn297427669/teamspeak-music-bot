import { parsePlaylistRef, stripUrlBBCode, type PlaylistRef } from "../../bot/song-ref.js";
import type { MusicProvider, Song } from "../../music/provider.js";

/**
 * 【本地新增】导入歌单——把用户粘贴的歌单链接解析展开成预览列表。
 *
 * 安全红线（owner 拍板）：
 *  - 只认 parsePlaylistRef 的白名单平台（netease / qq / youtube）链接，
 *    绝不向用户给的原始 URL 发任何请求（无 SSRF 面）；
 *  - 错误信息不回显原始 URL 之外的内容——上游异常细节只经 onExpansionError
 *    写日志，前端只拿到通用文案。
 *
 * 【体验修复 C】平台归类：粘贴链接的主机是 music.youtube.com 时归 ytmusic
 * （徽标 / provider / 收藏都走 YouTube Music 源）；youtube.com / youtu.be
 * 维持 youtube。parsePlaylistRef 本身不动——聊天命令 !playlist 的既有行为
 * （music.youtube.com 也归 youtube）保持原样。
 */

/** 导入结果的平台：parsePlaylistRef 的白名单 + music.youtube.com 归到的 ytmusic。 */
export type ImportPlatform = PlaylistRef["platform"] | "ytmusic";

/** 预览最多返回的歌曲条数——UI 列这么多行，另标注「共 N 首」。 */
export const IMPORT_PREVIEW_LIMIT = 50;

export interface ImportPreviewSong {
  id: string;
  name: string;
  artist: string;
  duration: number;
  coverUrl: string;
  platform: string;
}

export interface ImportPlaylistResolved {
  ok: true;
  platform: ImportPlatform;
  playlistId: string;
  totalCount: number;
  previewSongs: ImportPreviewSong[];
  /** 歌单名——只有能提供 getPlaylistDetail 的音源有（netease/qq/kugou/jellyfin/youtube/ytmusic）。 */
  name?: string;
  coverUrl?: string;
}

export interface ImportPlaylistFailed {
  ok: false;
  message: string;
}

export type ResolveImportPlaylistResult = ImportPlaylistResolved | ImportPlaylistFailed;

export interface ResolveImportPlaylistDeps {
  /** 按链接解析出的平台取 provider（路由注入作用域账号视图）。 */
  providerFor: (platform: ImportPlatform) => MusicProvider;
  /** 音源门控（enabledProviders），与 bot.assertProviderEnabled 同口径。 */
  isPlatformEnabled: (platform: string) => boolean;
  /** 上游展开异常只写日志（红线：细节不回前端）。 */
  onExpansionError?: (err: unknown, platform: ImportPlatform, playlistId: string) => void;
}

export const UNRECOGNIZED_LINK_MESSAGE = "无法识别该链接：目前仅支持 网易云音乐 / QQ音乐 / YouTube 的歌单链接";
export const YTM_NATIVE_PLAYLIST_MESSAGE = "暂不支持 YouTube Music 原生歌单（上游 yt-dlp 限制）";
export const EMPTY_PLAYLIST_MESSAGE = "歌单展开为空：没有读取到任何歌曲（可能为空、需要登录或已失效）";
export const EXPANSION_FAILED_MESSAGE = "歌单展开失败，请稍后重试";

/**
 * YTM 原生歌单 id 以 L 开头（LM… 等），yt-dlp 展开不了（只会得到空列表）。
 * 按前缀识别、给出明确提示，别让它走到「Playlist is empty」。
 * 大小写敏感：普通 YouTube 歌单 id（PL… 等）不会以小写 l 开头，保守不误伤。
 */
export function isYtmNativePlaylistId(id: string): boolean {
  return /^L/.test(id);
}

/**
 * 【体验修复 C】粘贴链接的主机是否为 music.youtube.com（YouTube Music 域）。
 * 只做主机解析、绝不发请求（安全红线不变）；BBCode 剥离与聊天命令同一把刀。
 */
export function isMusicYoutubeHost(raw: string): boolean {
  try {
    const parsed = new URL(stripUrlBBCode(raw).trim());
    return parsed.hostname.toLowerCase() === "music.youtube.com";
  } catch {
    return false;
  }
}

/**
 * 解析用户粘贴的歌单链接并展开成预览。永不 throw：
 * 一切失败（缺链接 / 不识别 / YTM 原生 / 未启用 / 展开为空 / 上游异常）
 * 都以 { ok:false, message } 返回，message 可直接展示给用户。
 */
export async function resolveImportPlaylist(
  url: unknown,
  deps: ResolveImportPlaylistDeps,
): Promise<ResolveImportPlaylistResult> {
  if (typeof url !== "string" || !url.trim()) {
    return { ok: false, message: "请粘贴歌单链接" };
  }

  const ref = parsePlaylistRef(url);
  if (!ref) {
    return { ok: false, message: UNRECOGNIZED_LINK_MESSAGE };
  }

  // music.youtube.com 域名含 youtube.com 子串，parsePlaylistRef 已能命中
  // （实测 https://music.youtube.com/playlist?list=PLwUN… → youtube）。
  // 这里只拦 YTM 原生歌单（L/LM 前缀），普通 PL 歌单照常展开。
  if (ref.platform === "youtube" && isYtmNativePlaylistId(ref.id)) {
    return { ok: false, message: YTM_NATIVE_PLAYLIST_MESSAGE };
  }

  // 【体验修复 C】music.youtube.com 主机 → ytmusic（徽标 / provider / 收藏
  // 全链路挂 YouTube Music 牌）；youtube.com / youtu.be 维持 youtube。
  // parsePlaylistRef 不动——聊天命令 !playlist 的既有归类保持原样。
  const platform: ImportPlatform =
    ref.platform === "youtube" && isMusicYoutubeHost(url) ? "ytmusic" : ref.platform;

  if (!deps.isPlatformEnabled(platform)) {
    return { ok: false, message: `音源未启用：${platform}` };
  }

  const provider = deps.providerFor(platform);

  let songs: Song[];
  try {
    songs = await provider.getPlaylistSongs(ref.id);
  } catch (err) {
    deps.onExpansionError?.(err, platform, ref.id);
    return { ok: false, message: EXPANSION_FAILED_MESSAGE };
  }

  if (songs.length === 0) {
    return { ok: false, message: EMPTY_PLAYLIST_MESSAGE };
  }

  const previewSongs: ImportPreviewSong[] = songs.slice(0, IMPORT_PREVIEW_LIMIT).map((song) => ({
    id: song.id,
    name: song.name,
    artist: song.artist,
    duration: song.duration,
    coverUrl: song.coverUrl,
    platform: song.platform ?? platform,
  }));

  // 歌单元数据（名称/封面）best-effort：没有 getPlaylistDetail 的音源
  // （如 youtube）就是没有名称；元数据失败不拖垮整个预览。
  let name: string | undefined;
  let coverUrl: string | undefined;
  try {
    const detail = await provider.getPlaylistDetail?.(ref.id);
    if (detail) {
      if (detail.name) name = detail.name;
      if (detail.coverUrl) coverUrl = detail.coverUrl;
    }
  } catch {
    // 忽略：预览不需要元数据也能用。
  }
  if (!coverUrl) coverUrl = songs[0].coverUrl || undefined;

  return {
    ok: true,
    platform,
    playlistId: ref.id,
    totalCount: songs.length,
    previewSongs,
    ...(name ? { name } : {}),
    ...(coverUrl ? { coverUrl } : {}),
  };
}