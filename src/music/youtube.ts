import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { normalizeProxyUrl } from "../net/proxy.js";
import type { Logger } from "../logger.js";
import type {
  MusicProvider,
  Song,
  SongWithUrl,
  SongUrlResult,
  Playlist,
  Album,
  SearchResult,
  LyricLine,
  QrCodeResult,
  AuthStatus,
  LiveStationResolver,
  LiveStreamResolution,
} from "./provider.js";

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
 * whether YouTube is actually usable.
 */
let cachedAvailable = false;
let pendingCheck: Promise<boolean> | null = null;
async function checkYtDlpAvailable(): Promise<boolean> {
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
// 【本地新增】YouTube 源配置：yt-dlp 子进程专用代理 + cookie 文件（非上游）。
//
// 为什么是模块级而不是构造参数：YouTubeProvider 在 BotManager 里无参构造，
// 而代理 / cookie 来自启动时的 config.json（index.ts loadConfig 之后注入）。
// 只影响本模块起的 yt-dlp 子进程——网易云 / QQ / 酷狗 / B站 的路径一个字节
// 都不碰（systemd unit 故意不设全局 HTTP_PROXY，国内平台对境外出口做地区
// 判断，挂代理反而放不出歌）。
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
function ytCookieArgs(): string[] {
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

async function runYtDlp(args: string[], timeoutMs = 30_000): Promise<string> {
  const binary = findYtDlp();
  const env = applyYtProxyEnv({ ...process.env });
  const { stdout } = await execFileAsync(binary, [...args, ...ytCookieArgs()], {
    timeout: timeoutMs,
    env,
    maxBuffer: 10 * 1024 * 1024,
  });
  return stdout;
}

interface YtDlpEntry {
  id: string;
  title: string;
  uploader?: string;
  channel?: string;
  duration?: number;
  thumbnail?: string;
  webpage_url?: string;
  url?: string;
  entries?: YtDlpEntry[];
  _type?: string;
}

function entryToSong(entry: YtDlpEntry): Song {
  return {
    id: entry.id ?? "",
    name: entry.title ?? "Unknown",
    artist: entry.uploader ?? entry.channel ?? "YouTube",
    album: "YouTube",
    duration: Math.round(entry.duration ?? 0),
    coverUrl: entry.thumbnail ?? "",
    platform: "youtube",
  };
}

export class YouTubeProvider implements MusicProvider {
  readonly platform = "youtube" as const;
  private quality = "bestaudio";

  async search(query: string, limit = 5, offset = 0): Promise<SearchResult> {
    try {
      // yt-dlp's `ytsearchN` has no offset cursor — it always returns the first
      // N results. Best-effort paginate by fetching offset+limit and slicing
      // locally. (offset 0 → identical to before.)
      const total = offset + limit;
      const raw = await runYtDlp([
        `ytsearch${total}:${query}`,
        "--dump-json",
        "--flat-playlist",
        "--no-warnings",
        "--quiet",
      ]);
      const lines = raw.trim().split("\n").filter(Boolean);
      const songs: Song[] = lines
        .slice(offset, offset + limit)
        .map((line) => {
          const entry = JSON.parse(line) as YtDlpEntry;
          return entryToSong(entry);
        });
      return { songs, playlists: [], albums: [] };
    } catch {
      return { songs: [], playlists: [], albums: [] };
    }
  }

  async getSongUrl(songId: string): Promise<SongUrlResult | null> {
    try {
      const url = `https://www.youtube.com/watch?v=${songId}`;
      const raw = await runYtDlp([
        url,
        "--get-url",
        "-f",
        "bestaudio[ext=webm]/bestaudio[ext=m4a]/bestaudio",
        "--no-warnings",
        "--quiet",
      ], 45_000);
      const audioUrl = raw.trim().split("\n")[0];
      // requireProxy：googlevideo.com 境内直连不可达，拉流子进程必须走代理
      // （applyStreamProxy 挂 config.youtubeProxy，未配置回退 radioProxy，
      // 两者都空 = 直连，与历史行为一致）。
      return audioUrl ? { url: audioUrl, requireProxy: true } : null;
    } catch {
      return null;
    }
  }

  setQuality(quality: string): void {
    this.quality = quality;
  }

  getQuality(): string {
    return this.quality;
  }

  async getSongDetail(songId: string): Promise<Song | null> {
    try {
      const url = `https://www.youtube.com/watch?v=${songId}`;
      const raw = await runYtDlp([url, "--dump-json", "--no-warnings", "--quiet"]);
      const entry = JSON.parse(raw.trim()) as YtDlpEntry;
      return entryToSong(entry);
    } catch {
      return null;
    }
  }

  async getPlaylistSongs(playlistId: string): Promise<Song[]> {
    try {
      const url = playlistId.startsWith("http")
        ? playlistId
        : `https://www.youtube.com/playlist?list=${playlistId}`;
      const raw = await runYtDlp([
        url,
        "--dump-json",
        "--flat-playlist",
        "--no-warnings",
        "--quiet",
      ], 60_000);
      const lines = raw.trim().split("\n").filter(Boolean);
      return lines.map((line) => entryToSong(JSON.parse(line) as YtDlpEntry));
    } catch {
      return [];
    }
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

  setCookie(_cookie: string): void {}
  getCookie(): string { return ""; }

  async getAuthStatus(): Promise<AuthStatus> {
    // YouTube has no login concept via yt-dlp, so "loggedIn" here means
    // "yt-dlp binary is reachable and responds to --version". The UI can
    // use this flag to grey out YouTube when the optional dependency is
    // missing, instead of silently returning empty search results.
    const available = await checkYtDlpAvailable();
    if (available) {
      return { loggedIn: true, nickname: "YouTube (yt-dlp)" };
    }
    return {
      loggedIn: false,
      nickname: "YouTube (yt-dlp not installed)",
    };
  }
}

// ---------------------------------------------------------------------------
// YouTube 直播解析（【本地新增】）
// ---------------------------------------------------------------------------

/**
 * YouTube 直播间作为直播源接入。
 *
 * 与 B站直播同一套「本地电台台」建模：台地址是直播间页 URL（platform=radio、
 * live=true），真正的流在 RadioProvider.getSongUrl 里经 liveResolvers 现场解析。
 *
 * 与 B站的关键差异：
 *  - **必须走代理**：YouTube 在本地网络直连不可达。解析（yt-dlp 子进程）用
 *    HTTP(S)_PROXY 环境变量（yt-dlp 原生支持）；代理来源优先级由构造方
 *    （index.ts）决定：config.youtubeProxy（YouTube 专用）> config.radioProxy
 *    （电台复用，保持旧行为可用）。拉流侧解析结果带 requireProxy，
 *    applyStreamProxy 按同一优先级挂 ffmpeg 子进程代理，两路同一来源。
 *  - **单通道**：只有 yt-dlp 一条解析路。瞬时失败（代理抖动/超时）有界重试一次
 *    （YT_LIVE_RETRY_DELAY_MS 后），仍失败按 noRetry 终态交还——重连路径上
 *    reconnectLiveStream 还有自己的有界重拨（MAX_LIVE_RECONNECTS）。
 *  - **「直播已结束」是普通失败**（计入死台标记），与 B站「未开播不算失败」相反：
 *    直播结束是持久状态，房间未开播只是暂时状态。
 *
 * 直播状态判定（yt-dlp -J 实测 2026-12-16，房间 rFZHOHl-L8A）：
 *  - 在播：`is_live: true` / `live_status: "is_live"`，全部格式为 HLS
 *    （m3u8_native），含纯音频档（vcodec "none"，~129kbps AAC——音乐场景首选，
 *    约为 muxed 流的 1/10 带宽）；
 *  - 未开始：`live_status: "is_upcoming"` → notLive（不计失败，开播后自然可播）；
 *  - 已结束：`live_status: "was_live"/"post_live"`，或纯直播无回放时 yt-dlp 报错
 *    "This live stream recording is not available." → 失败「直播已结束」（计数）；
 *  - 普通视频（无直播状态字段）：失败「不是一场直播」（计数——它永远不会播）。
 */
export const YOUTUBE_LIVE_GROUP = "YouTube直播";

/** yt-dlp 子进程硬超时（毫秒）：-J 只拉元数据，实测经代理 ~2s，留足慢网络余量。 */
export const YT_LIVE_TIMEOUT_MS = 30_000;

/** 瞬时失败（代理抖动/超时/网络）后的有界重试等待（毫秒）。只重试一次。 */
export const YT_LIVE_RETRY_DELAY_MS = 1_500;

const YOUTUBE_HOSTS = new Set([
  "youtube.com",
  "www.youtube.com",
  "m.youtube.com",
  "music.youtube.com",
  "youtu.be",
  "www.youtu.be",
]);

/** 确定性「未开播」标记（yt-dlp stderr，小写比较）→ notLive，不计失败。 */
const YT_NOT_LIVE_MARKERS = ["is not live", "not currently live", "未开播", "尚未开播"];

/** 确定性「直播已结束」标记 → 普通失败（计入死台标记）。
 *  实测纯直播无回放：`ERROR: [youtube] <id>: This live stream recording is not available.` */
const YT_ENDED_MARKERS = [
  "recording is not available",
  "live stream has ended",
  "stream has ended",
  "直播已结束",
  "已结束",
];

/** yt-dlp 子进程运行器（与 bilibili-live 的 YtDlpRunner 同形）：never throw。 */
export interface YtLiveRunner {
  (args: string[], opts: { env: NodeJS.ProcessEnv; timeoutMs: number }): Promise<{
    stdout: string;
    stderr: string;
    code: number | null;
    /** spawn 失败 / 超时等无法拿到 stdout 的情况。 */
    spawnError?: string;
  }>;
}

export interface YouTubeLiveResolverOptions {
  logger: Logger;
  /**
   * 出站代理（index.ts 按优先级传入：config.youtubeProxy > config.radioProxy，
   * config 已 normalizeProxyUrl 校验）。YouTube 境内直连不可达：为空时
   * yt-dlp 只能直连（多半失败，错误里会提示）。
   */
  proxy?: string | null;
  /** yt-dlp 运行器注入（测试不起子进程）。 */
  runner?: YtLiveRunner;
  /** 重试等待注入（测试免真等）。 */
  sleep?: (ms: number) => Promise<void>;
}

/** 是否 YouTube 视频/直播页地址（直播状态由解析现场判定，这里只做主机名过滤）。 */
export function isYouTubeLiveUrl(raw: unknown): boolean {
  if (typeof raw !== "string") return false;
  const text = raw.trim();
  if (!/^https?:\/\//i.test(text)) return false;
  try {
    const parsed = new URL(text);
    return YOUTUBE_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

/**
 * 从 yt-dlp -J 输出选直播播放格式。
 *
 * 优先级（实测 YouTube 直播全部格式为 m3u8_native HLS）：
 *  1. 纯音频档（vcodec "none"/""）——音乐场景首选，~129kbps AAC 约为 muxed 1/10；
 *  2. HLS（m3u8）优先于单文件（长播断点重连更稳）；
 *  3. format_note 带 "high" 的档优先；
 *  4. muxed 兜底内 avc 先于 hevc（解码兼容性），再取高码率。
 */
export function selectYtLiveFormat(info: unknown): Record<string, unknown> | null {
  if (!info || typeof info !== "object") return null;
  const root = info as Record<string, unknown>;
  const rawFormats = Array.isArray(root.formats) ? (root.formats as unknown[]) : [];
  const formats = rawFormats.filter(
    (f): f is Record<string, unknown> =>
      !!f && typeof f === "object" && String((f as any).url ?? "").trim() !== "",
  );
  if (formats.length === 0) {
    const topUrl = String(root.url ?? "").trim();
    if (!topUrl) return null;
    return {
      url: topUrl,
      protocol: String(root.protocol ?? ""),
      format_id: String(root.format_id ?? ""),
      http_headers: root.http_headers ?? {},
    };
  }
  const score = (f: Record<string, unknown>): number[] => {
    const vcodec = String(f.vcodec ?? "").toLowerCase();
    const audioOnly = vcodec === "" || vcodec === "none";
    const hls = String(f.protocol ?? "").includes("m3u8");
    const highNote = String(f.format_note ?? "").toLowerCase().includes("high") ? 0 : 1;
    const avcPenalty = audioOnly || vcodec.startsWith("avc") ? 0 : 1;
    const bw = Number(f.tbr ?? f.abr ?? 0);
    return [audioOnly ? 0 : 1, hls ? 0 : 1, highNote, avcPenalty, Number.isFinite(bw) ? -bw : 0];
  };
  const less = (a: number[], b: number[]): boolean => {
    for (let i = 0; i < Math.min(a.length, b.length); i++) {
      if (a[i] !== b[i]) return a[i] < b[i];
    }
    return false;
  };
  return formats.reduce((best, f) => (less(score(f), score(best)) ? f : best), formats[0]);
}

/** yt-dlp 给的 http_headers → 可安全传给 ffmpeg -headers 的干净字典（压掉 CR/LF）。 */
function cleanYtHeaders(headers: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!headers || typeof headers !== "object") return out;
  for (const [key, value] of Object.entries(headers as Record<string, unknown>)) {
    if (typeof key !== "string" || typeof value !== "string") continue;
    const name = key.trim();
    if (!name || name.includes(":") || name.includes("\r") || name.includes("\n")) continue;
    const safe = value.replace(/\r/g, " ").replace(/\n/g, " ").trim();
    if (!safe) continue;
    out[name] = safe;
  }
  return out;
}

function errorTail(text: string | null | undefined, limit = 300): string {
  const t = (text ?? "").trim();
  if (t.length <= limit) return t;
  return `…${t.slice(-limit)}`;
}

/** 单次解析的结局判别。 */
type YtLiveOutcome =
  | { kind: "live"; url: string; headers: Record<string, string>; formatId: string }
  | { kind: "notLive" }
  | { kind: "failed"; error: string }
  | { kind: "transient"; error: string };

export class YouTubeLiveResolver implements LiveStationResolver {
  private readonly logger: Logger;
  private readonly runner: YtLiveRunner;
  private readonly proxy: string;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(options: YouTubeLiveResolverOptions) {
    this.logger = options.logger;
    this.runner = options.runner ?? defaultYtLiveRunner;
    this.proxy = (options.proxy ?? "").trim();
    this.sleep = options.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  matches(url: string): boolean {
    return isYouTubeLiveUrl(url);
  }

  /** yt-dlp 子进程环境：配了代理就显式注入（yt-dlp 原生认这四个变量）。 */
  private env(): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...process.env };
    if (this.proxy) {
      env.HTTP_PROXY = this.proxy;
      env.HTTPS_PROXY = this.proxy;
      env.http_proxy = this.proxy;
      env.https_proxy = this.proxy;
    }
    return env;
  }

  /**
   * 解析 YouTube 直播页 → 流 URL（+ yt-dlp 给的请求头）。永不 throw。
   *
   * 实现 LiveStationResolver：入参是直播间页 URL。瞬时失败有界重试一次
   * （YT_LIVE_RETRY_DELAY_MS 后）；确定性结局（在播/未开播/已结束/非直播）立即返回。
   */
  async resolve(url: string): Promise<LiveStreamResolution> {
    if (!isYouTubeLiveUrl(url)) {
      return { error: "不是有效的 YouTube 地址" };
    }
    let lastError = "";
    for (let attempt = 1; attempt <= 2; attempt++) {
      const outcome = await this.resolveOnce(url);
      switch (outcome.kind) {
        case "live":
          return {
            url: outcome.url,
            ...(Object.keys(outcome.headers).length > 0 ? { headers: outcome.headers } : {}),
            // YouTube 直播流同样必须经代理拉取：RadioProvider 透传到
            // SongUrlResult.requireProxy，applyStreamProxy 挂 youtubeProxy
            // （未配置回退 radioProxy——即本构造方传入的同一优先级）。
            requireProxy: true,
          };
        case "notLive":
          return { notLive: true };
        case "failed":
          // 确定性失败（已结束 / 非直播 / yt-dlp 缺失）：重试无意义。
          return { error: outcome.error };
        case "transient":
          lastError = outcome.error;
          break;
      }
      if (attempt === 1) {
        this.logger.info({ url, err: lastError }, "YouTube 直播解析瞬时失败，有界重试一次");
        await this.sleep(YT_LIVE_RETRY_DELAY_MS);
      }
    }
    const hint = this.proxy ? "" : "（未配置 YouTube/电台代理，直连 YouTube 通常不可达）";
    return { error: `${lastError || "yt-dlp 解析失败"}${hint}` };
  }

  private async resolveOnce(url: string): Promise<YtLiveOutcome> {
    let result: Awaited<ReturnType<YtLiveRunner>>;
    try {
      // cookie 支持覆盖所有 yt-dlp 调用（含直播解析）：配置非空且文件存在
      // 才追加 --cookies；未配置时参数与历史完全一致。
      result = await this.runner([url, "-J", "--no-warnings", "--quiet", ...ytCookieArgs()], {
        env: this.env(),
        timeoutMs: YT_LIVE_TIMEOUT_MS,
      });
    } catch (err) {
      return { kind: "transient", error: `yt-dlp 调用失败: ${(err as Error).message}` };
    }
    if (result.spawnError) {
      if (/未安装|ENOENT/i.test(result.spawnError)) {
        return { kind: "failed", error: result.spawnError };
      }
      return { kind: "transient", error: result.spawnError };
    }
    const stderr = result.stderr ?? "";
    if (result.code !== 0) {
      const low = stderr.toLowerCase();
      if (YT_NOT_LIVE_MARKERS.some((m) => low.includes(m))) return { kind: "notLive" };
      if (YT_ENDED_MARKERS.some((m) => low.includes(m))) {
        return { kind: "failed", error: "直播已结束" };
      }
      return { kind: "transient", error: errorTail(stderr) || `yt-dlp 退出码 ${result.code}` };
    }
    let info: unknown;
    try {
      info = JSON.parse(result.stdout || "");
    } catch {
      return { kind: "transient", error: "yt-dlp 输出不是有效 JSON" };
    }
    const liveStatus = String((info as any).live_status ?? "").toLowerCase();
    const isLive = (info as any).is_live === true || liveStatus === "is_live";
    if (liveStatus === "is_upcoming") return { kind: "notLive" };
    if (!isLive) {
      if (liveStatus === "was_live" || liveStatus === "post_live") {
        return { kind: "failed", error: "直播已结束" };
      }
      // 无直播状态的普通视频：作为直播台永远不会播——按失败处理（计入死台标记）。
      return { kind: "failed", error: "不是一场直播（普通视频）" };
    }
    const fmt = selectYtLiveFormat(info);
    const streamUrl = String(fmt?.url ?? "").trim();
    if (!streamUrl) return { kind: "transient", error: "未找到可播的直播流地址" };
    // 优先格式级 http_headers，缺了退到 info 级（实测 YouTube 直播的头在 info 级）。
    const fmtHeaders = cleanYtHeaders(fmt?.http_headers);
    const headers = Object.keys(fmtHeaders).length > 0 ? fmtHeaders : cleanYtHeaders((info as any).http_headers);
    return {
      kind: "live",
      url: streamUrl,
      headers,
      formatId: String(fmt?.format_id ?? ""),
    };
  }
}

/** 默认 yt-dlp 运行器：execFile 起子进程，超时 / spawn 失败转成 spawnError。 */
async function defaultYtLiveRunner(
  args: string[],
  opts: { env: NodeJS.ProcessEnv; timeoutMs: number },
): Promise<{ stdout: string; stderr: string; code: number | null; spawnError?: string }> {
  try {
    const { stdout, stderr } = await execFileAsync(findYtDlp(), args, {
      timeout: opts.timeoutMs,
      env: opts.env,
      maxBuffer: 10 * 1024 * 1024,
    });
    return { stdout, stderr, code: 0 };
  } catch (err) {
    const e = err as NodeJS.ErrnoException & {
      stdout?: string;
      stderr?: string;
      code?: number | string;
      killed?: boolean;
      signal?: string;
    };
    if (typeof e.code === "number") {
      return { stdout: e.stdout ?? "", stderr: e.stderr ?? "", code: e.code };
    }
    if (e.killed || e.signal) {
      return { stdout: "", stderr: "", code: null, spawnError: `yt-dlp 解析超时（${opts.timeoutMs / 1000}s）` };
    }
    if (e.code === "ENOENT") {
      return { stdout: "", stderr: "", code: null, spawnError: "yt-dlp 未安装（bin/ 或 PATH 中找不到）" };
    }
    return { stdout: "", stderr: "", code: null, spawnError: `yt-dlp 调用失败: ${e.message}` };
  }
}
