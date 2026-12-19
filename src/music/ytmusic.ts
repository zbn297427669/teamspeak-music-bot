/**
 * 【本地新增】YouTube Music 音源（搜索入口 + 播放复用 YouTube 解析 + 歌单展开）。
 *
 * 与 YouTube 源的关系（实测核实过的事实）：
 *  - `ytsearch` 前缀在本机 yt-dlp 构建不可用（Unsupported url scheme），
 *    YTM 搜索必须走 URL 形式：`https://music.youtube.com/search?q=<urlencoded>`
 *    加 `--flat-playlist --dump-json`，带 cookie+代理实测可通。
 *  - YTM 曲目与 YouTube **共用视频 ID**：播放解析（getSongUrl / getSongDetail）
 *    直接复用 YouTube 的 watch URL（ytdlp.ts 的共享 helper，格式串只有一份）。
 *  - 代理 / cookie 复用 youtube.ts 时代的模块级注入（ytdlp.ts 的
 *    configureYouTubeSource / runYtDlp）——config.youtubeProxy /
 *    config.youtubeCookies 对两个源同时生效，不另起配置。
 *  - 歌单（v1 红线「不做 YTM 歌单」已在体验修复包解除）：YTM 歌单链接与
 *    YouTube 共用 list id / 视频 ID，展开委托 ytdlp.ts 的共享 helper
 *    （expandYtPlaylistSongs / fetchYtPlaylistDetail，格式串只留一份）。
 *    yt-dlp 仍不能展开 YTM **原生**歌单（LM/L 前缀 browseId，上游 issue
 *    #14591）——那类 id 在 resolve 层（import-playlist.ts）提前友好报错，
 *    不到达 provider；getRecommendPlaylists 维持恒空。
 *  - 搜索结果只保留真视频条目；mix（RD 前缀电台单）、playlist / album /
 *    artist 等 browse 条目一律丢弃（playlists / albums 恒空数组）。
 */
import type {
  MusicProvider,
  Song,
  SongUrlResult,
  Playlist,
  PlaylistDetail,
  SearchResult,
  LyricLine,
  QrCodeResult,
  AuthStatus,
} from "./provider.js";
import {
  runYtDlp,
  checkYtDlpAvailable,
  ytEntryToSong,
  resolveYtAudioUrl,
  fetchYtVideoEntry,
  expandYtPlaylistSongs,
  fetchYtPlaylistDetail,
  type YtDlpEntry,
} from "./ytdlp.js";

/** YouTube 视频 ID 形态（11 位 [A-Za-z0-9_-]）。 */
const YT_VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;

/**
 * 搜索结果条目 → 是否真视频。
 *
 * YTM 搜索页混着 playlist / album / artist 卡片和 RD 前缀的 mix 电台单，
 * 这些 browse 条目喂给播放器必然解析失败——在搜索层就丢掉。
 *
 * 真实条目形态（部署实测 2026-12-18，yt-dlp --flat-playlist --dump-json）：
 * 真视频条目 `_type` 是 **"url"**（不是 "video"！），形如
 * `{"title":…,"ie_key":"Youtube","id":"vpBYwcf1p9I","_type":"url","url":"https://music.youtube.com/watch?v=vpBYwcf1p9I"}`；
 * 上一版按 `_type !== "video"` 一票否决把所有真视频全丢了（搜索恒空）。
 *
 * 规则（id 形态优先——YTM 的 browse 条目 id 都长于 11 位：VL 前缀歌单、
 * OLAK5uy_ 前缀专辑、MPEm 前缀歌手等，11 位形态测试足以排除）：
 *  1. id 必须匹配 11 位视频 ID 形态 ^[A-Za-z0-9_-]{11}$，否则丢弃；
 *  2. RD 前缀（mix 电台单）一律丢弃——真实视频 ID 恰好以 RD 开头的概率
 *     极低，且丢了也只是少一首候选；
 *  3. `_type` 显式为 playlist/album/artist/channel 等非视频类型 → 丢弃；
 *     undefined / "url" / "video" 放行。
 */
export function isYtmusicVideoEntry(entry: YtDlpEntry): boolean {
  const id = typeof entry.id === "string" ? entry.id : "";
  if (!YT_VIDEO_ID_RE.test(id)) return false;
  if (id.startsWith("RD")) return false;
  if (entry._type !== undefined && entry._type !== "url" && entry._type !== "video") {
    return false;
  }
  return true;
}

export class YtmusicProvider implements MusicProvider {
  readonly platform = "ytmusic" as const;
  private quality = "bestaudio";

  async search(query: string, limit = 5, offset = 0): Promise<SearchResult> {
    try {
      // 与 YouTubeProvider.search 同一套 best-effort 分页：yt-dlp 没有
      // offset 游标，拉 offset+limit 条再本地切片。切片发生在过滤之前——
      // 各页在原始结果流上首尾相接，不重不漏（过滤只让单页可能变短）。
      const total = offset + limit;
      const url = `https://music.youtube.com/search?q=${encodeURIComponent(query)}`;
      const raw = await runYtDlp([
        url,
        "--flat-playlist",
        "--dump-json",
        "--no-warnings",
        "--quiet",
      ]);
      const lines = raw.trim().split("\n").filter(Boolean);
      const songs: Song[] = lines
        .slice(offset, offset + limit)
        .map((line) => JSON.parse(line) as YtDlpEntry)
        .filter(isYtmusicVideoEntry)
        .map((entry) => ytEntryToSong(entry, "ytmusic"));
      return { songs, playlists: [], albums: [] };
    } catch {
      return { songs: [], playlists: [], albums: [] };
    }
  }

  async getSongUrl(songId: string): Promise<SongUrlResult | null> {
    // 复用 YouTube 的 watch URL 解析（共享 helper，格式串只有一份）。
    // requireProxy：googlevideo.com 境内直连不可达，拉流子进程必须走代理
    // （applyStreamProxy 挂 config.youtubeProxy，未配置回退 radioProxy，
    // 两者都空 = 直连）。
    const audioUrl = await resolveYtAudioUrl(songId);
    return audioUrl ? { url: audioUrl, requireProxy: true } : null;
  }

  setQuality(quality: string): void {
    this.quality = quality;
  }

  getQuality(): string {
    return this.quality;
  }

  async getSongDetail(songId: string): Promise<Song | null> {
    const entry = await fetchYtVideoEntry(songId);
    return entry ? ytEntryToSong(entry, "ytmusic") : null;
  }

  /**
   * 【体验修复 C】歌单展开：YTM 歌单与 YouTube 共用 list id / 视频 ID，
   * 委托 ytdlp.ts 的共享展开 helper（格式串只留一份）。失败 / 空列表 → []。
   * YTM 原生歌单（L/LM 前缀）yt-dlp 展开不了，但这类 id 在 resolve 层
   * （import-playlist.ts）已提前友好报错，正常不会到达这里；真到了也只是 []。
   */
  async getPlaylistSongs(playlistId: string): Promise<Song[]> {
    return expandYtPlaylistSongs(playlistId, "ytmusic");
  }

  /**
   * 【体验修复 B】歌单元数据（名称 / 封面）：与 YouTube 源同一共享 helper。
   */
  async getPlaylistDetail(playlistId: string): Promise<PlaylistDetail | null> {
    return fetchYtPlaylistDetail(playlistId);
  }

  async getRecommendPlaylists(): Promise<Playlist[]> {
    return [];
  }

  async getAlbumSongs(_albumId: string): Promise<Song[]> {
    return [];
  }

  async getLyrics(_songId: string): Promise<LyricLine[]> {
    return [];
  }

  async getQrCode(): Promise<QrCodeResult> {
    return { qrUrl: "", key: "" };
  }

  async checkQrCodeStatus(
    _key: string
  ): Promise<"waiting" | "scanned" | "confirmed" | "expired"> {
    return "expired";
  }

  // Cookie 走 config.youtubeCookies（Netscape 文件，runYtDlp 统一追加
  // --cookies），没有「手动粘贴 cookie」的概念——与 YouTubeProvider 同款空实现。
  setCookie(_cookie: string): void {}
  getCookie(): string { return ""; }

  async getAuthStatus(): Promise<AuthStatus> {
    // 与 YouTube 同款语义：无登录概念，loggedIn = yt-dlp 二进制可用
    // （共享 checkYtDlpAvailable，缓存同一份）。
    const available = await checkYtDlpAvailable();
    if (available) {
      return { loggedIn: true, nickname: "YouTube Music (yt-dlp)" };
    }
    return {
      loggedIn: false,
      nickname: "YouTube Music (yt-dlp not installed)",
    };
  }
}