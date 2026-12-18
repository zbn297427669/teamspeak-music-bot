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
import type { Song } from "./provider.js";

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

export interface YtDlpEntry {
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

/** yt-dlp 条目 → Song。platform 决定标签（youtube / ytmusic 各自的显示名）。 */
export function ytEntryToSong(entry: YtDlpEntry, platform: "youtube" | "ytmusic"): Song {
  const label = platform === "ytmusic" ? "YouTube Music" : "YouTube";
  return {
    id: entry.id ?? "",
    name: entry.title ?? "Unknown",
    artist: entry.uploader ?? entry.channel ?? label,
    album: label,
    duration: Math.round(entry.duration ?? 0),
    coverUrl: entry.thumbnail ?? "",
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
 */
export async function resolveYtAudioUrl(videoId: string): Promise<string | null> {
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
    return audioUrl || null;
  } catch {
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