/**
 * B站直播间流解析（双通道：仅音频 API 主 + yt-dlp 兜底）。
 *
 * B站直播间不是静态流地址，与 Radio Browser 目录台 / 本地 M3U 直链台有几点
 * 本质差异（这也是它没能直接复用 `stationStreamUrl` 的原因）：
 *
 *  1. 流 URL 带签名 / 有效期（实测约 1 小时），长播 / 断线重连必须重新解析
 *     取新 URL——所以解析挂在直播重连路径上（`reconnectLiveStream`），而不是
 *     缓存一次了之；
 *  2. ffmpeg 拉流必须带请求头（Referer / UA / buvid3 Cookie），否则 CDN 403；
 *  3. B站是国内源：解析与拉流都强制直连，即使配了出站代理也不走（代理是给
 *     境外电台用的，B站走代理反而失败 / 变慢）。
 *
 * 解析双通道：
 *
 *  - **主通道（B）**：裸 `getRoomPlayInfo` API 带 `only_audio=1`，返回纯音频
 *    FLV（~192kbps AAC，约为 muxed 流的 1/6 带宽，播放端无需解视频）。要求
 *    浏览器 UA + Referer + `buvid3` cookie（裸请求会被风控 -352）；buvid3 首次
 *    随机生成并持久化到数据目录（绝不写真实账号信息），遇 -352 重新生成一次再试。
 *    响应里 `codec_name` 元数据不可信（仅音频请求仍标 avc/hevc），不用它过滤；
 *    流 URL = `url_info[].host + codec.base_url + url_info[].extra`（拼接式，非 urljoin）。
 *  - **兜底通道（A）**：yt-dlp `BiliLive` 提取器解析 muxed 流。主通道风控 / 无音频
 *    候选 / 请求失败时自动落回（日志记明原因）；主通道判「未开播」时落兜底通道
 *    二次确认（API 数据可能缓存滞后）。
 *
 * 房间未开播：API 侧 `live_status != 1`（`data` 顶层直接就是 live_status，也可能
 * 嵌在 `data.room_info` 里——两种形态都兼容，顶层优先）；yt-dlp 提取器抛
 * `Streamer is not live`。两通道一致才判 not_live——**不算失败、不计死台标记**
 * （房间随时会复活）。
 *
 * 台名同步（fetchRoomInfo 是拉取原语，节流编排在 music/bili-name-sync.ts）：
 * 导入成功后存名一次 + 起播时距上次成功拉取 ≥ 24h（环境变量
 * BILI_NAME_REFRESH_INTERVAL_S 可调）才后台刷新一次，显示名「标题 · UP名」
 * 持久化进台记录（local-radio.json），不再每次起播实时拉；刷新实际拉取成功时，
 * 起播路径会把正在播放条目的显示名也同步过去并广播（已切歌则不动）；
 * 任何失败只记日志，退化用另一半 / 原台名，绝不阻塞播放 / 导入。
 *
 * 所有 HTTP 都强制直连（B站国内源）：主通道用注入的 fetch（默认 globalThis.fetch，
 * 不走代理）；兜底通道 yt-dlp 子进程剔除代理环境变量。模块导入永不失败——yt-dlp
 * 未安装只影响兜底通道，主通道照常工作。
 */

import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { promisify } from "node:util";
import type { Logger } from "../logger.js";
import type { LiveStationResolver, LiveStreamResolution } from "./provider.js";
import { findYtDlp } from "./youtube.js";

const execFileAsync = promisify(execFile);

/** B站直播台在电台目录里的分组名。 */
export const BILIBILI_LIVE_GROUP = "B站直播";

/** 兜底通道 yt-dlp 子进程硬超时（毫秒）。实测国内直连解析 ~1s，留足慢网络余量。 */
export const YTDLP_TIMEOUT_MS = 30_000;

/** 主通道（裸 API）单次请求超时（毫秒）。实测 <1s，留 8 倍余量；超时即落兜底通道。 */
export const API_TIMEOUT_MS = 8_000;

/** 台名拉取（标题 + UP主名）单接口超时（毫秒）。失败只记日志退化原台名。 */
export const NAME_TIMEOUT_MS = 5_000;

/** acc/info 限流 code（-799「请求过于频繁」）：间歇性出现，短暂等待后重试一次。 */
const ACC_RATE_LIMIT_CODE = -799;
const ACC_RATE_LIMIT_RETRY_DELAY_MS = 2_000;

// ---- 台名拉取接口（均无风控、无需登录 cookie） ----
const ROOM_INFO_API_URL = "https://api.live.bilibili.com/room/v1/Room/get_info";
const USER_ACC_INFO_API_URL = "https://api.bilibili.com/x/space/acc/info";

const ROOM_ID_RE = /^\d{1,20}$/;
const LIVE_HOSTS = new Set([
  "live.bilibili.com",
  "www.live.bilibili.com",
  "m.live.bilibili.com",
]);

// ---- 主通道：裸 getRoomPlayInfo API 参数 ----
// 浏览器 UA + Referer：API 与 CDN 都校验，裸请求会被风控（-352）。
const BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";
const LIVE_REFERER = "https://live.bilibili.com/";
const PLAYINFO_API_URL =
  "https://api.live.bilibili.com/xlive/web-room/v2/index/getRoomPlayInfo";

/** 风控 JSON code：重新生成 buvid3 重试一次，仍失败落兜底通道。 */
const RISK_CODES = new Set([-352]);

/** buvid3 持久化文件名（数据目录，.gitignore 已排除 /data/）。 */
const BUVID3_FILENAME = "bilibili-buvid3.txt";
const BUVID3_RE = /^[0-9a-fA-F]{8,64}$/;

// yt-dlp BiliLive 提取器未开播报错标记（英文硬编码；中文标记兜底旧版本/上游改动）。
const NOT_LIVE_MARKERS = [
  "streamer is not live",
  "未开播",
  "未开始直播",
  "主播未开播",
];

// B站国内源：兜底通道 yt-dlp 子进程必须剔除这些代理变量，强制直连。
const PROXY_ENV_KEYS = [
  "http_proxy",
  "https_proxy",
  "all_proxy",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
];

/** 一次 B站直播间解析的结果。 */
export interface BiliLiveResolution extends LiveStreamResolution {
  roomId: string;
  ok: boolean;
  /** 源是否本身就是纯音频流（主通道 true；兜底通道 muxed 源 false）。 */
  audioOnly?: boolean;
  formatId?: string;
}

// ---------------------------------------------------------------------------
// 房间号 / URL 归一化
// ---------------------------------------------------------------------------

/**
 * 把 B站直播输入规范化为纯房间号；不是 B站直播间返回 ''。
 *
 * 接受：纯房间号（`27519423`）、直播间页 URL（`https://live.bilibili.com/27519423`，
 * 可带 `blanc/` 前缀、query/fragment、任意端口）。拒绝：其它站点、非数字路径
 * （h5/video 等）、空输入。
 */
export function bilibiliRoomId(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const text = raw.trim();
  if (!text) return "";
  if (ROOM_ID_RE.test(text)) return text;
  if (!/^https?:\/\//i.test(text)) return "";
  let parsed: URL;
  try {
    parsed = new URL(text);
  } catch {
    return "";
  }
  const host = (parsed.hostname || "").toLowerCase();
  if (!LIVE_HOSTS.has(host)) return "";
  const segments = (parsed.pathname || "").split("/").filter(Boolean);
  if (segments[0]?.toLowerCase() === "blanc") segments.shift();
  if (segments.length === 1 && ROOM_ID_RE.test(segments[0])) return segments[0];
  return "";
}

/** 房间号 → 规范直播间页 URL（本地台 url 用，stationuuid 因此跨次稳定）。 */
export function bilibiliStationUrl(roomId: string): string {
  return `https://live.bilibili.com/${String(roomId).trim()}`;
}

/** 是否 B站直播间地址（房间号或直播间页 URL）。 */
export function isBilibiliLiveUrl(url: unknown): boolean {
  return bilibiliRoomId(url) !== "";
}

/** 过滤成可安全传给 ffmpeg `-headers` 的 {名: 值}（去 CR/LF 注入、空值、名字里带冒号）。 */
export function cleanHeaders(headers: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!headers || typeof headers !== "object") return out;
  for (const [key, value] of Object.entries(headers as Record<string, unknown>)) {
    if (typeof key !== "string" || typeof value !== "string") continue;
    const name = key.trim();
    if (!name || name.includes(":") || name.includes("\r") || name.includes("\n")) continue;
    // ffmpeg -headers 以 CRLF 分隔字段：值里的换行必须压掉，防注入。
    const safe = value.replace(/\r/g, " ").replace(/\n/g, " ").trim();
    if (!safe) continue;
    out[name] = safe;
  }
  return out;
}

/** {名: 值} → ffmpeg `-headers` 参数串（`K: V\r\n` 连接，结尾 CRLF）。 */
export function headersToFFmpegString(headers: Record<string, string> | null | undefined): string {
  const lines = Object.entries(headers ?? {})
    .filter(([name, value]) => name && value)
    .map(([name, value]) => `${name}: ${value}`);
  if (lines.length === 0) return "";
  return `${lines.join("\r\n")}\r\n`;
}

/** 从 yt-dlp `-J` 输出里选播放格式（兜底通道用）。
 *
 * 优先级：m3u8_native（HLS，长播易断点重连）> FLV；同容器内先 avc 后 hevc
 * （解码兼容性最好），再取高画质档（muxed 源的音频档随画质档走，音乐场景优先保音质）。
 */
export function selectBiliFormat(info: unknown): Record<string, unknown> | null {
  if (!info || typeof info !== "object") return null;
  const root = info as Record<string, unknown>;
  const rawFormats = Array.isArray(root.formats) ? (root.formats as unknown[]) : [];
  const formats = rawFormats.filter(
    (f): f is Record<string, unknown> =>
      !!f && typeof f === "object" && String((f as any).url ?? "").trim() !== "",
  );
  if (formats.length === 0) {
    // 个别版本 / 异常输出只给顶层 url：兜底用之。
    const topUrl = String(root.url ?? "").trim();
    if (!topUrl) return null;
    return {
      url: topUrl,
      protocol: String(root.protocol ?? ""),
      format_id: String(root.format_id ?? ""),
      vcodec: String(root.vcodec ?? ""),
      quality: root.quality,
      http_headers: root.http_headers ?? {},
    };
  }
  const hls = formats.filter((f) => String(f.protocol ?? "") === "m3u8_native");
  const pool = hls.length > 0 ? hls : formats;
  const score = (f: Record<string, unknown>): [number, number] => {
    const q = f.quality;
    const quality =
      (typeof q === "number" || (typeof q === "string" && q.trim() !== "" && Number.isFinite(Number(q))))
        ? Number(q)
        : 0;
    const avcPenalty = String(f.vcodec ?? "").toLowerCase() === "avc" ? 0 : 1;
    return [avcPenalty, -quality];
  };
  return pool.reduce((best, f) => {
    const [fPenalty, fNegQuality] = score(f);
    const [bPenalty, bNegQuality] = score(best);
    // 最小化 (avc penalty, -quality)：先比 codec 兼容惩罚，再比画质。
    if (fPenalty !== bPenalty) return fPenalty < bPenalty ? f : best;
    return fNegQuality < bNegQuality ? f : best;
  }, pool[0]);
}

function errorTail(text: string | null | undefined, limit = 300): string {
  const t = (text ?? "").trim();
  if (t.length <= limit) return t;
  return `…${t.slice(-limit)}`;
}

// ---------------------------------------------------------------------------
// 依赖注入接口（测试可替换）
// ---------------------------------------------------------------------------

/** yt-dlp 子进程运行器：返回 stdout/stderr/退出码；never throw（失败看 error 字段）。 */
export interface YtDlpRunner {
  (args: string[], opts: { env: NodeJS.ProcessEnv; timeoutMs: number }): Promise<{
    stdout: string;
    stderr: string;
    code: number | null;
    /** spawn 失败 / 超时等无法拿到 stdout 的情况。 */
    spawnError?: string;
  }>;
}

export interface BiliLiveResolverOptions {
  logger: Logger;
  /**
   * buvid3 持久化路径。默认放在数据目录（与 local-radio.json 同处）；测试用
   * 临时目录覆盖。绝不写真实账号信息——只存随机生成的匿名 buvid3。
   */
  buvid3Path?: string;
  /** 数据目录（buvid3Path 缺省时用它拼路径）。 */
  dataDir?: string;
  /** 主通道 fetch 注入（测试永不触网）。默认 globalThis.fetch——直连，不走代理。 */
  fetchImpl?: typeof fetch;
  /** 兜底通道 yt-dlp 运行器注入（测试不起子进程）。 */
  ytDlpRunner?: YtDlpRunner;
  /** 时钟注入（冷却 / 超时测试用）。 */
  now?: () => number;
  /** 名称同步 -799 重试前的等待（测试注入 0 免等待）。 */
  sleep?: (ms: number) => Promise<void>;
}

// ---------------------------------------------------------------------------
// buvid3 管理（主通道 cookie）：随机生成、持久化复用、风控后轮换
// ---------------------------------------------------------------------------

export class BiliLiveResolver implements LiveStationResolver {
  private readonly logger: Logger;
  private readonly fetchImpl: typeof fetch;
  private readonly ytDlpRunner: YtDlpRunner;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly buvid3Path: string;
  private buvid3Cache: string | null = null;

  constructor(options: BiliLiveResolverOptions) {
    this.logger = options.logger;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.ytDlpRunner = options.ytDlpRunner ?? defaultYtDlpRunner;
    this.now = options.now ?? (() => Date.now());
    this.sleep = options.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.buvid3Path =
      options.buvid3Path ??
      (options.dataDir
        ? `${options.dataDir.replace(/[/\\]+$/, "")}/${BUVID3_FILENAME}`
        : `${process.cwd()}/data/${BUVID3_FILENAME}`);
  }

  matches(url: string): boolean {
    return isBilibiliLiveUrl(url);
  }

  // ---- buvid3 ----

  private loadBuvid3(): string {
    if (this.buvid3Cache && BUVID3_RE.test(this.buvid3Cache)) return this.buvid3Cache;
    let val = "";
    try {
      if (existsSync(this.buvid3Path)) val = readFileSync(this.buvid3Path, "utf8").trim();
    } catch {
      val = "";
    }
    if (BUVID3_RE.test(val)) {
      this.buvid3Cache = val;
      return val;
    }
    val = this.generateBuvid3();
    this.writeBuvid3(val);
    return val;
  }

  private rotateBuvid3(): string {
    const val = this.generateBuvid3();
    this.writeBuvid3(val);
    this.logger.info("B站 buvid3 风控后轮换");
    return val;
  }

  private generateBuvid3(): string {
    // 32 hex chars（uuid4 去连字符的形态）；匿名设备标识，绝不含账号信息。
    return randomBytes(16).toString("hex");
  }

  private writeBuvid3(value: string): void {
    this.buvid3Cache = value;
    try {
      mkdirSync(dirname(this.buvid3Path), { recursive: true });
      const tmp = `${this.buvid3Path}.tmp`;
      writeFileSync(tmp, `${value}\n`, "utf8");
      renameSync(tmp, this.buvid3Path);
    } catch (err) {
      // 写盘失败不影响本次解析（用内存值即可），只是下次启动会重新生成。
      this.logger.warn({ err, path: this.buvid3Path }, "buvid3 持久化失败，本次仅用内存值");
    }
  }

  // ---- 主通道请求 ----

  private apiHeaders(buvid3: string): Record<string, string> {
    return {
      "User-Agent": BROWSER_UA,
      Referer: LIVE_REFERER,
      Accept: "application/json, text/plain, */*",
      Cookie: `buvid3=${buvid3}`,
    };
  }

  private playinfoUrl(rid: string): string {
    return (
      `${PLAYINFO_API_URL}?room_id=${rid}` +
      "&protocol=0,1&format=0,1,2&codec=0,1&qn=10000" +
      "&platform=web&only_audio=1&only_video=0"
    );
  }

  private async apiGetJson(url: string, headers: Record<string, string>, timeoutMs: number): Promise<unknown> {
    const res = await this.fetchImpl(url, {
      headers,
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return (await res.json()) as unknown;
  }

  /**
   * 主通道：从 getRoomPlayInfo 响应挑可播纯音频流 → `(URL, 容器名)`。
   *
   * 响应结构：`data.playurl_info.playurl.stream[].format[].codec[]`，流 URL =
   * `url_info[].host + codec.base_url + url_info[].extra`（拼接式）。`codec_name`
   * 不可信（only_audio 请求下仍标 avc/hevc），不用它过滤。优先 flv（纯音频 FLV
   * 实测最稳），无 flv 时退其它容器（hls 等）。
   */
  private pickAudioStream(payload: unknown): { url: string; formatName: string } | null {
    if (!payload || typeof payload !== "object") return null;
    const data = (payload as any).data;
    if (!data || typeof data !== "object") return null;
    const streams = data.playurl_info?.playurl?.stream;
    if (!Array.isArray(streams)) return null;
    let fallback: { url: string; formatName: string } | null = null;
    for (const st of streams) {
      if (!st || typeof st !== "object") continue;
      for (const fmt of Array.isArray(st.format) ? st.format : []) {
        if (!fmt || typeof fmt !== "object") continue;
        const formatName = String(fmt.format_name ?? "");
        for (const codec of Array.isArray(fmt.codec) ? fmt.codec : []) {
          if (!codec || typeof codec !== "object") continue;
          const base = String(codec.base_url ?? "");
          if (!base) continue;
          for (const ui of Array.isArray(codec.url_info) ? codec.url_info : []) {
            if (!ui || typeof ui !== "object") continue;
            const host = String(ui.host ?? "");
            if (!host) continue;
            const url = `${host}${base}${String(ui.extra ?? "")}`;
            if (formatName === "flv") return { url, formatName };
            if (!fallback) fallback = { url, formatName };
          }
        }
      }
    }
    return fallback;
  }

  /**
   * 主通道：裸 getRoomPlayInfo（only_audio=1）解析纯音频流。
   *
   * 返回 `LiveStreamResolution`，用 `ok` / `notLive` / `error` 表达三种结局：
   *  - 解析成功：`ok:true`，带 url + headers（audioOnly:true）；
   *  - 未开播 / 回放（live_status != 1）：`notLive:true` → 调用方落兜底通道二次确认；
   *  - 风控 / 无候选 / 请求失败：`ok:false` + `error` → 调用方落兜底通道。
   *
   * 风控（-352）：重新生成 buvid3 重试一次，仍失败按失败处理。任何分支都不 throw。
   */
  private async resolveViaApi(rid: string): Promise<BiliLiveResolution> {
    const base = { roomId: rid, ok: false };
    let buvid3 = this.loadBuvid3();
    let payload: unknown;
    try {
      payload = await this.apiGetJson(this.playinfoUrl(rid), this.apiHeaders(buvid3), API_TIMEOUT_MS);
    } catch (err) {
      return { ...base, error: `API 请求失败（${(err as Error).name}: ${(err as Error).message}）` };
    }
    if (!payload || typeof payload !== "object") {
      return { ...base, error: "API 返回非法 JSON" };
    }

    let code = (payload as any).code;
    let message = String((payload as any).message ?? "");
    const isRisk = () => code !== 0 && (RISK_CODES.has(code) || message.includes("风控"));
    if (isRisk()) {
      buvid3 = this.rotateBuvid3();
      this.logger.info({ code, message: errorTail(message, 60) }, "B站 API 风控，重新生成 buvid3 重试");
      try {
        payload = await this.apiGetJson(this.playinfoUrl(rid), this.apiHeaders(buvid3), API_TIMEOUT_MS);
      } catch (err) {
        return { ...base, error: `API 重试请求失败（${(err as Error).name}: ${(err as Error).message}）` };
      }
      if (!payload || typeof payload !== "object") {
        return { ...base, error: "API 重试返回非法 JSON" };
      }
      code = (payload as any).code;
      message = String((payload as any).message ?? "");
      if (isRisk()) {
        return { ...base, error: `API 风控（code=${code}），重新生成 buvid3 后仍被拦` };
      }
    }
    if (code !== 0) {
      return { ...base, error: `API code=${code}: ${message || "未知错误"}` };
    }

    const data = (payload as any).data;
    const dataObj = data && typeof data === "object" ? data : {};
    // 未开播判断：实测 data 顶层直接就是 live_status，没有嵌套 room_info；
    // 两种形态都兼容，顶层优先。
    let liveStatus = dataObj.live_status;
    if (liveStatus === undefined || liveStatus === null) {
      const roomInfo = dataObj.room_info;
      if (roomInfo && typeof roomInfo === "object") liveStatus = roomInfo.live_status;
    }
    const liveState =
      liveStatus === undefined || liveStatus === null ? null : Number.parseInt(String(liveStatus), 10);
    if (liveState !== null && Number.isFinite(liveState) && liveState !== 1) {
      // 未开播（0）/ 回放（2）等：落兜底通道二次确认（API 数据可能缓存滞后）。
      return { ...base, notLive: true };
    }

    const picked = this.pickAudioStream(payload);
    if (!picked) {
      return { ...base, error: "API 未返回纯音频流候选" };
    }
    return {
      roomId: rid,
      ok: true,
      url: picked.url,
      headers: cleanHeaders(this.apiHeaders(buvid3)),
      bypassProxy: true,
      audioOnly: true,
      formatId: `api_audio_${picked.formatName || "flv"}`,
      biliLiveRoomId: rid,
    };
  }

  // ---- 兜底通道：yt-dlp 子进程（muxed 流） ----

  /** 剔除代理环境变量：B站国内源强制 yt-dlp 直连。 */
  private cleanEnv(): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...process.env };
    for (const key of PROXY_ENV_KEYS) delete env[key];
    return env;
  }

  private async resolveViaYtDlp(rid: string, timeoutMs = YTDLP_TIMEOUT_MS): Promise<BiliLiveResolution> {
    const base = { roomId: rid, ok: false };
    const url = bilibiliStationUrl(rid);
    let result: Awaited<ReturnType<YtDlpRunner>>;
    try {
      result = await this.ytDlpRunner(["-J", "--no-warnings", url], {
        env: this.cleanEnv(),
        timeoutMs,
      });
    } catch (err) {
      return { ...base, error: `yt-dlp 调用失败: ${(err as Error).message}` };
    }
    if (result.spawnError) {
      // yt-dlp 未安装 / 超时 / 无法执行。
      return { ...base, error: result.spawnError };
    }
    const stderr = result.stderr ?? "";
    if (result.code !== 0) {
      const low = stderr.toLowerCase();
      if (NOT_LIVE_MARKERS.some((m) => low.includes(m.toLowerCase()))) {
        return { ...base, notLive: true, error: errorTail(stderr) || "房间未开播" };
      }
      return { ...base, error: errorTail(stderr) || `yt-dlp 退出码 ${result.code}` };
    }
    let info: unknown;
    try {
      info = JSON.parse(result.stdout || "");
    } catch {
      return { ...base, error: "yt-dlp 输出不是有效 JSON" };
    }
    const fmt = selectBiliFormat(info);
    if (!fmt) return { ...base, error: "yt-dlp 未返回可播流地址" };
    const streamUrl = String(fmt.url ?? "").trim();
    if (!streamUrl) return { ...base, error: "yt-dlp 选中格式缺少流地址" };
    // yt-dlp 给的 http_headers 优先；缺了就用主通道那套 UA/Referer/buvid3 兜底
    // （muxed CDN 同样校验这些头）。
    const fmtHeaders = cleanHeaders(fmt.http_headers);
    const infoHeaders = cleanHeaders((info as any)?.http_headers);
    const headers =
      Object.keys(fmtHeaders).length > 0
        ? fmtHeaders
        : Object.keys(infoHeaders).length > 0
          ? infoHeaders
          : cleanHeaders(this.apiHeaders(this.loadBuvid3()));
    return {
      roomId: rid,
      ok: true,
      url: streamUrl,
      headers,
      bypassProxy: true,
      audioOnly: false,
      formatId: String(fmt.format_id ?? ""),
      biliLiveRoomId: rid,
    };
  }

  // ---- 统一入口 ----

  /**
   * 解析 B站直播间 → 流 URL + 请求头。永不 throw。
   *
   * 双通道：主通道纯音频 API 为主，兜底通道 yt-dlp 兜底。主通道风控 / 无音频候选 /
   * 请求失败 → 自动落兜底通道（日志记明原因）；主通道判未开播 → 兜底通道二次确认
   * （两通道一致才 not_live）。
   *
   * 实现 `LiveStationResolver`：入参可以是房间号或直播间页 URL。
   */
  async resolve(urlOrRoomId: string): Promise<BiliLiveResolution> {
    const rid = bilibiliRoomId(urlOrRoomId) || String(urlOrRoomId ?? "").trim();
    if (!bilibiliRoomId(urlOrRoomId)) {
      return {
        roomId: rid,
        ok: false,
        error: "不是有效的 B站直播间（房间号或 live.bilibili.com/<房间号>）",
      };
    }
    const api = await this.resolveViaApi(rid);
    if (api.ok) return api;
    if (api.notLive) {
      this.logger.info({ roomId: rid }, "B站直播间 API 判定未开播，落 yt-dlp 二次确认");
    } else {
      this.logger.info({ roomId: rid, reason: api.error }, "B站直播间纯音频 API 不可用，落回 yt-dlp 兜底");
    }
    const ytdlp = await this.resolveViaYtDlp(rid);
    if (api.notLive && ytdlp.ok) {
      // API 数据缓存滞后 / 边界情况：yt-dlp 实际解析出了流，用兜底通道结果。
      this.logger.info({ roomId: rid }, "B站直播间 API 判未开播但 yt-dlp 解析成功，采用 yt-dlp 结果");
    }
    if (!ytdlp.ok && !ytdlp.notLive) {
      // 两通道都失败：合并原因，标记 noRetry（解析已耗尽双通道，重试无意义）。
      return {
        ...ytdlp,
        error: [api.error, ytdlp.error].filter(Boolean).join("；"),
      };
    }
    return ytdlp;
  }

  // ---- 台名拉取 ----

  /**
   * 拉直播间当前标题 + UP主名 → `{ title, anchorName }`。永不 throw。
   *
   * 名称拉取原语：调用方是台名节流层（music/bili-name-sync.ts）——导入成功后
   * 存名一次 + 起播时 ≥24h 才后台刷新，本方法自身不做任何节流。
   *
   * 两级接口（均无风控、无需登录 cookie，强制直连）：
   *  1. `Room/get_info?room_id=` → `data.title` + `data.uid`；
   *  2. `x/space/acc/info?mid=<uid>` → `data.name`（UP名接口间歇性 -799 限流，
   *     命中时等待后重试一次，仍失败则 anchorName 为空，显示名退化只用标题）。
   *
   * title / anchorName 允许为空串（单边失败）；房间号非法或两级都没拿到任何名称
   * 时返回 null（调用方保持原台名）。
   */
  async fetchRoomInfo(roomId: unknown): Promise<{ title: string; anchorName: string } | null> {
    const rid = bilibiliRoomId(roomId);
    if (!rid) return null;
    const headers: Record<string, string> = {
      "User-Agent": BROWSER_UA,
      Referer: LIVE_REFERER,
      Accept: "application/json, text/plain, */*",
    };

    let title = "";
    let uid = "";
    try {
      const payload = (await this.apiGetJson(
        `${ROOM_INFO_API_URL}?room_id=${rid}`,
        headers,
        NAME_TIMEOUT_MS,
      )) as any;
      if (payload && payload.code === 0 && payload.data && typeof payload.data === "object") {
        title = String(payload.data.title ?? "").trim();
        uid = String(payload.data.uid ?? "").trim();
      } else {
        this.logger.info({ roomId: rid, code: payload?.code }, "B站直播间标题接口未成功");
      }
    } catch (err) {
      this.logger.info({ roomId: rid, err }, "B站直播间标题接口失败");
    }

    let anchorName = "";
    if (uid) {
      for (let attempt = 1; attempt <= 2; attempt++) {
        let acc: any;
        try {
          acc = await this.apiGetJson(`${USER_ACC_INFO_API_URL}?mid=${uid}`, headers, NAME_TIMEOUT_MS);
        } catch (err) {
          this.logger.info({ roomId: rid, err }, "B站直播间 UP名接口失败");
          break;
        }
        if (acc && acc.code === 0 && acc.data && typeof acc.data === "object") {
          anchorName = String(acc.data.name ?? "").trim();
          break;
        }
        if (acc?.code === ACC_RATE_LIMIT_CODE && attempt === 1) {
          // -799 限流：短暂等待后重试一次（仍失败则退化只用标题）。
          await this.sleep(ACC_RATE_LIMIT_RETRY_DELAY_MS);
          continue;
        }
        this.logger.info({ roomId: rid, code: acc?.code }, "B站直播间 UP名接口未成功");
        break;
      }
    }

    if (!title && !anchorName) return null;
    return { title, anchorName };
  }
}

/** 默认 yt-dlp 运行器：execFile 起子进程，超时 / spawn 失败转成 spawnError。 */
async function defaultYtDlpRunner(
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
    // execFile 失败时 err 上仍挂着已产出的 stdout/stderr（非零退出码）。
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

/**
 * 房间名称信息 → 显示名：`标题 · UP名`；标题缺 → UP名；都缺 → fallback（原台名）。
 */
export function biliDisplayName(
  info: { title?: string; anchorName?: string } | null | undefined,
  fallback = "",
): string {
  if (!info) return fallback;
  const title = String(info.title ?? "").trim();
  const anchor = String(info.anchorName ?? "").trim();
  if (title && anchor) return `${title} · ${anchor}`;
  return title || anchor || fallback;
}