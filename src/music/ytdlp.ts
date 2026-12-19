/**
 * 【本地新增】yt-dlp 共享底座：YouTube 与 YouTube Music 两个音源共用。
 *
 * 从 youtube.ts 抽出来的原因：YTM 曲目与 YouTube 共用视频 ID，搜索走
 * music.youtube.com 的 search URL、播放解析直接复用 YouTube 的 watch URL
 * （同一套 -f bestaudio 格式串），代理 / cookie 注入也必须走同一份配置
 * （config.youtubeProxy / config.youtubeCookies）——格式串与注入逻辑只许
 * 存在一份。youtube.ts 保留全部原有导出（re-export），行为不变。
 *
 * 只影响本模块起的 yt-dlp 子进程——网易云 / QQ / 酷狗 / B站 的路径一个字节
 * 都不碰（systemd unit 故意不设全局 HTTP_PROXY，国内平台对境外出口做地区
 * 判断，挂代理反而放不出歌）。
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { normalizeProxyUrl } from "../net/proxy.js";
import type { Song, PlaylistDetail } from "./provider.js";

const execFileAsync = promisify(execFile);

const __dirname = dirname(fileURLToPath(import.meta.url));

/** Resolve the yt-dlp binary path. Checks the project bin/ dir first, then PATH.
 *  Exported: the B站直播兜底通道（bilibili-live.ts）复用同一套 bin/ → PATH 约定。 */
export function findYtDlp(): string {
  const exe = process.platform === "win32" ? "yt-dlp.exe" : "yt-dlp";
  const candidates = [
    join(__dirname, "..", "..", "bin", exe),
    join(__dirname, "..", "..", "bin", "yt-dlp"),
    exe,
  ];
  for (const c of candidates) {
    // Absolute/relative paths: only return if the file exists.
    // Bare names: return and let execFile resolve via PATH.
    const isBinPath = c.includes(join("bin", "yt-dlp"));
    if (!isBinPath || existsSync(c)) return c;
  }
  return exe;
}

/**
 * Availability check for yt-dlp. Runs `yt-dlp --version` and caches only
 * the positive result — if the binary is missing, subsequent calls retry
 * so the user can install yt-dlp while the server is running and pick it
 * up without a restart. Used by getAuthStatus() so the UI can reflect
 * whether YouTube / YouTube Music is actually usable.
 */
let cachedAvailable = false;
let pendingCheck: Promise<boolean> | null = null;
export async function checkYtDlpAvailable(): Promise<boolean> {
  if (cachedAvailable) return true;
  if (pendingCheck) return pendingCheck;
  pendingCheck = (async () => {
    try {
      await execFileAsync(findYtDlp(), ["--version"], {
        timeout: 5_000,
        maxBuffer: 1024,
      });
      cachedAvailable = true;
      return true;
    } catch {
      return false;
    } finally {
      pendingCheck = null;
    }
  })();
  return pendingCheck;
}

/** Force re-detection on the next call (for tests). */
export function resetYtDlpAvailabilityCache(): void {
  cachedAvailable = false;
  pendingCheck = null;
}

// ---------------------------------------------------------------------------
// 源配置：yt-dlp 子进程专用代理 + cookie 文件（非上游）。
//
// 为什么是模块级而不是构造参数：YouTube / Ytmusic provider 在 BotManager 里
// 无参构造，而代理 / cookie 来自启动时的 config.json（index.ts loadConfig
// 之后注入）。配置键沿用 youtubeProxy / youtubeCookies——YTM 与 YouTube 共用
// 同一出口，不另起一套。
// ---------------------------------------------------------------------------

/** 已校验的 YouTube 出站代理（normalizeProxyUrl 口径：http(s):// URL 或空）。 */
let ytProxy = "";
/** Netscape 格式 cookie 文件路径（只存路径；内容绝不进日志 / 错误信息）。 */
let ytCookiesPath = "";

/** 启动时注入（index.ts 在 loadConfig 后调用）。空/非法值 = 没配 = 行为不变。 */
export function configureYouTubeSource(opts: { proxy?: unknown; cookiesPath?: unknown }): void {
  if (opts.proxy !== undefined) ytProxy = normalizeProxyUrl(opts.proxy);
  if (opts.cookiesPath !== undefined) {
    ytCookiesPath = typeof opts.cookiesPath === "string" ? opts.cookiesPath.trim() : "";
  }
}

/** 清空配置（测试隔离用）。 */
export function resetYouTubeSourceConfig(): void {
  ytProxy = "";
  ytCookiesPath = "";
}

/**
 * --cookies 参数：youtubeCookies 非空且文件存在时追加到每条 yt-dlp 命令。
 * 文件缺失（还没放 cookie / 路径写错）时静默不加——yt-dlp 不带 cookie 照跑，
 * 由 YouTube 风控决定放不放行。绝不打印 cookie 内容，只可能出现路径。
 */
export function ytCookieArgs(): string[] {
  if (!ytCookiesPath || !existsSync(ytCookiesPath)) return [];
  return ["--cookies", ytCookiesPath];
}

/** 给 env 副本注入代理变量（yt-dlp 原生认这四个；只改副本，不动 process.env）。 */
function applyYtProxyEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (ytProxy) {
    env.HTTP_PROXY = ytProxy;
    env.HTTPS_PROXY = ytProxy;
    env.http_proxy = ytProxy;
    env.https_proxy = ytProxy;
  }
  return env;
}

/** yt-dlp 子进程运行器：自动挂代理 env 与 --cookies。YouTube / YTM 共用。 */
export async function runYtDlp(args: string[], timeoutMs = 30_000): Promise<string> {
  const binary = findYtDlp();
  const env = applyYtProxyEnv({ ...process.env });
  const { stdout } = await execFileAsync(binary, [...args, ...ytCookieArgs()], {
    timeout: timeoutMs,
    env,
    maxBuffer: 10 * 1024 * 1024,
  });
  return stdout;
}

/** --flat-playlist --dump-json 条目里的缩略图档（i.ytimg.com 签名 URL）。 */
export interface YtThumbnail {
  url?: string;
  width?: number;
  height?: number;
  id?: string;
  resolution?: string;
}

export interface YtDlpEntry {
  id: string;
  title: string;
  uploader?: string;
  channel?: string;
  duration?: number;
  duration_string?: string;
  /** 旧单数字段（部分元数据路径仍用）；平铺数据走 thumbnails 数组。 */
  thumbnail?: string;
  /**
   * 【本地修复 A】平铺展开（--flat-playlist --dump-json）的真实封面字段：
   * 数组、按尺寸升序，最后一张通常最大（实测 336x188，i.ytimg.com 签名 URL）。
   * 上一版只读单数 thumbnail —— 字段对不上，YouTube / YTM 源封面全空。
   */
  thumbnails?: YtThumbnail[];
  webpage_url?: string;
  url?: string;
  entries?: YtDlpEntry[];
  _type?: string;
  /** 平铺歌单条目携带的歌单元数据（所有条目同值）。 */
  playlist_title?: string;
  playlist_count?: number;
  playlist_id?: string;
}

/** YouTube 视频 ID 形态（11 位 [A-Za-z0-9_-]）——拼封面 URL 前的形态把关。 */
const YT_VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;

/**
 * 条目的封面 URL，三级回落：
 *  1. thumbnails 数组存在时取尺寸最大那张（width*height 打分，平铺数据里
 *     通常就是最后一张）——歌单展开的实测形态；
 *  2. 旧单数字段 thumbnail（部分元数据路径仍用）；
 *  3. 都没有但 id 是 11 位视频 ID 形态 → 拼 i.ytimg.com hqdefault 静态图。
 *     实测（2026-12-19）：YTM / YouTube **搜索**的平铺条目根本不带任何
 *     thumbnail 字段（keys 里没有 thumbnails / thumbnail），只有歌单展开
 *     的条目带——第 3 级就是给搜索条目补封面。hqdefault 无需签名、
 *     国内直连可达（http 200 实测），前端 <img> 直接用。
 * 全部落空 → ""。
 */
export function ytEntryThumbnailUrl(entry: YtDlpEntry): string {
  const thumbs = Array.isArray(entry.thumbnails) ? entry.thumbnails : [];
  let best = "";
  let bestScore = -1;
  for (const t of thumbs) {
    const url = typeof t?.url === "string" ? t.url.trim() : "";
    if (!url) continue;
    const score = (Number(t.width) || 0) * (Number(t.height) || 0);
    if (score > bestScore) {
      best = url;
      bestScore = score;
    }
  }
  if (best) return best;
  const legacy = typeof entry.thumbnail === "string" ? entry.thumbnail : "";
  if (legacy) return legacy;
  const id = typeof entry.id === "string" ? entry.id : "";
  if (YT_VIDEO_ID_RE.test(id)) return `https://i.ytimg.com/vi/${id}/hqdefault.jpg`;
  return "";
}

/** yt-dlp 条目 → Song。platform 决定标签（youtube / ytmusic 各自的显示名）。 */
export function ytEntryToSong(entry: YtDlpEntry, platform: "youtube" | "ytmusic"): Song {
  const label = platform === "ytmusic" ? "YouTube Music" : "YouTube";
  return {
    id: entry.id ?? "",
    name: entry.title ?? "Unknown",
    artist: entry.uploader ?? entry.channel ?? label,
    album: label,
    duration: Math.round(entry.duration ?? 0),
    coverUrl: ytEntryThumbnailUrl(entry),
    platform,
  };
}

/**
 * YouTube / YTM 共用的视频页地址。YTM 曲目与 YouTube 共用视频 ID，
 * 播放解析（取流 / 元数据）一律走 www.youtube.com/watch URL——实测两条路
 * 都通，统一走 YouTube 侧可以少维护一份格式串。
 */
export function ytWatchUrl(videoId: string): string {
  return `https://www.youtube.com/watch?v=${videoId}`;
}

/**
 * 共享音频流解析：watch URL + `-f bestaudio[ext=webm]/bestaudio[ext=m4a]/bestaudio`
 * `--get-url`。成功返回 googlevideo 流地址，失败（含 yt-dlp 缺失 / 风控）返回 null。
 * 调用方（两个 provider 的 getSongUrl）负责补 requireProxy: true。
 *
 * 【本地新增 D】进程内 URL 缓存（id → {url, cachedAt}，TTL 30 分钟）：
 * 单首 YTM/YouTube 歌曲取流实测 ~12s（yt-dlp 经代理+cookie），重播 / 切歌 /
 * 同曲再点走缓存秒开。失败不缓存（下次重试）；命中直接返回、跳过 yt-dlp
 * 子进程。googlevideo 签名 URL 本身有有效期，30 分钟 TTL 内实测仍可播。
 */
export const YT_AUDIO_URL_CACHE_TTL_MS = 30 * 60 * 1000;

const ytAudioUrlCache = new Map<string, { url: string; cachedAt: number }>();

/** 清空取流缓存（测试隔离用）。 */
export function resetYtAudioUrlCache(): void {
  ytAudioUrlCache.clear();
}

/**
 * 取流缓存里是否已有该视频 ID 的**有效**（未过期）条目。与 resolveYtAudioUrl
 * 的命中判定同一口径（TTL 内 = 命中；过期条目顺手清掉）。队列预热侧用它
 * 在发起任何异步调用之前就跳过已命中的曲目——复用同一份缓存，不另建一套。
 */
export function hasCachedYtAudioUrl(videoId: string): boolean {
  const hit = ytAudioUrlCache.get(videoId);
  if (!hit) return false;
  if (Date.now() - hit.cachedAt < YT_AUDIO_URL_CACHE_TTL_MS) return true;
  ytAudioUrlCache.delete(videoId);
  return false;
}

export async function resolveYtAudioUrl(videoId: string): Promise<string | null> {
  const hit = ytAudioUrlCache.get(videoId);
  if (hit) {
    if (Date.now() - hit.cachedAt < YT_AUDIO_URL_CACHE_TTL_MS) return hit.url;
    // 过期条目顺手清掉（命中即续用，未命中不主动全表扫）。
    ytAudioUrlCache.delete(videoId);
  }
  try {
    const raw = await runYtDlp([
      ytWatchUrl(videoId),
      "--get-url",
      "-f",
      "bestaudio[ext=webm]/bestaudio[ext=m4a]/bestaudio",
      "--no-warnings",
      "--quiet",
    ], 45_000);
    const audioUrl = raw.trim().split("\n")[0];
    if (!audioUrl) return null;
    ytAudioUrlCache.set(videoId, { url: audioUrl, cachedAt: Date.now() });
    return audioUrl;
  } catch {
    // 失败不缓存：下一次点同一首仍会真解析（风控 / 代理抖动是暂时状态）。
    return null;
  }
}

/** 共享视频元数据解析：watch URL `--dump-json`。失败返回 null（不 throw）。 */
export async function fetchYtVideoEntry(videoId: string): Promise<YtDlpEntry | null> {
  try {
    const raw = await runYtDlp([ytWatchUrl(videoId), "--dump-json", "--no-warnings", "--quiet"]);
    return JSON.parse(raw.trim()) as YtDlpEntry;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// 歌单展开 / 歌单元数据（【本地新增 B/C】）：YouTube 与 YTM 共用。
//
// YTM 歌单与 YouTube 共用 list id 与视频 ID（导入的 music.youtube.com/playlist
// 链接展开走同一条 yt-dlp 路），所以展开逻辑抽到这里、格式串只留一份；
// 两个 provider 的 getPlaylistSongs / getPlaylistDetail 都委托过来。
// ---------------------------------------------------------------------------

/** 平铺歌单展开的共享参数（YouTube / YTM 同一条命令形态）。 */
const YT_FLAT_PLAYLIST_ARGS = ["--flat-playlist", "--dump-json", "--no-warnings", "--quiet"];

/** 歌单 ID 或完整链接 → 展开用的歌单页 URL（裸 id 补成 www.youtube.com 形态）。 */
export function ytPlaylistUrl(playlistIdOrUrl: string): string {
  return playlistIdOrUrl.startsWith("http")
    ? playlistIdOrUrl
    : `https://www.youtube.com/playlist?list=${playlistIdOrUrl}`;
}

/** 从裸 id 或完整链接里提取 list id（detail 返回的 id 字段用）。 */
export function ytPlaylistIdFrom(playlistIdOrUrl: string): string {
  if (!playlistIdOrUrl.startsWith("http")) return playlistIdOrUrl;
  try {
    return new URL(playlistIdOrUrl).searchParams.get("list") ?? playlistIdOrUrl;
  } catch {
    return playlistIdOrUrl;
  }
}

/**
 * 共享歌单展开：平铺拉全列表 → Song[]。失败 / 空列表一律 []，永不 throw
 * （调用方按「歌单为空」处理）。platform 只影响 Song.platform / album 标签。
 */
export async function expandYtPlaylistSongs(
  playlistIdOrUrl: string,
  platform: "youtube" | "ytmusic",
  timeoutMs = 60_000,
): Promise<Song[]> {
  try {
    const raw = await runYtDlp([ytPlaylistUrl(playlistIdOrUrl), ...YT_FLAT_PLAYLIST_ARGS], timeoutMs);
    const lines = raw.trim().split("\n").filter(Boolean);
    return lines.map((line) => ytEntryToSong(JSON.parse(line) as YtDlpEntry, platform));
  } catch {
    return [];
  }
}

/**
 * 共享歌单元数据（名称 / 封面）：`--playlist-items 1` 只取第一条，轻量。
 * name = 条目的 playlist_title（平铺数据里每个条目都带、同值），coverUrl =
 * 首曲封面（歌单级封面 yt-dlp 平铺数据里没有独立来源），songCount =
 * playlist_count。失败 / 无 playlist_title 返回 null（不 throw）。
 */
export async function fetchYtPlaylistDetail(playlistIdOrUrl: string): Promise<PlaylistDetail | null> {
  try {
    const raw = await runYtDlp(
      [ytPlaylistUrl(playlistIdOrUrl), "--playlist-items", "1", ...YT_FLAT_PLAYLIST_ARGS],
      45_000,
    );
    const firstLine = raw.trim().split("\n").find(Boolean);
    if (!firstLine) return null;
    const entry = JSON.parse(firstLine) as YtDlpEntry;
    const name = typeof entry.playlist_title === "string" ? entry.playlist_title.trim() : "";
    if (!name) return null;
    return {
      id: ytPlaylistIdFrom(playlistIdOrUrl),
      name,
      description: "",
      coverUrl: ytEntryThumbnailUrl(entry),
      songCount: typeof entry.playlist_count === "number" ? entry.playlist_count : 0,
    };
  } catch {
    return null;
  }
}