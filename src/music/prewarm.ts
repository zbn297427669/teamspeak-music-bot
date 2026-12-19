/**
 * 【本地新增】队列预热：当前曲成功开播后，后台预取队列里下一首的流地址。
 *
 * 为什么需要：YouTube / YTM 每首歌第一次解析流地址实测 ~12s（5 次串行境外
 * 请求 + 2 次 deno 解题，固有成本）。ytdlp.ts 的进程内取流缓存（TTL 30 分钟）
 * 命中是 0ms——预热就是在当前曲开播后提前把下一首灌进这份缓存，下一首开播
 * 即命中秒开。复用 resolveYtAudioUrl 同一份缓存与同一套代理 / cookie 注入
 * （runYtDlp 的 ytProxy env），不另建一套、不动 requireProxy 语义。
 *
 * 硬约束（owner 口径）：
 *  - 仅 youtube / ytmusic 平台且缓存未命中才预热；其他平台零触碰。
 *  - 并发上限 1（模块级 inFlight）：上一轮预热未完成不叠加、不排队积压——
 *    预热是尽力而为的优化，积压只会挤占代理 / yt-dlp 资源。
 *  - 失败静默：resolveYtAudioUrl 自身失败返回 null（不缓存），这里最多
 *    一条 warn；绝不 throw、绝不重试、绝不影响播放路径。
 *  - 写成模块函数而不是 BotInstance 私有方法：与 applyStreamProxy 同理——
 *    本仓库不少测试是按字段拼的假 BotInstance，私有方法在那些对象上不存在；
 *    入口对 queue / logger 缺席也全部容忍（可选调用 + 兜底 try/catch）。
 */
import type { QueuedSong } from "../audio/queue.js";
import type { Logger } from "../logger.js";
import { resolveYtAudioUrl, hasCachedYtAudioUrl } from "./ytdlp.js";

/** 会走 yt-dlp 取流缓存的平台（YTM 与 YouTube 共用视频 ID / 解析底座）。 */
const PREWARM_PLATFORMS: ReadonlySet<string> = new Set(["youtube", "ytmusic"]);

/** 全局并发闸：同一时刻至多一个预热在跑（上一轮未完成 → 本轮直接放弃）。 */
let inFlight = false;

/** 当前是否有预热在跑（测试断言用）。 */
export function isPrewarmInFlight(): boolean {
  return inFlight;
}

/** 清空并发闸（测试隔离用）。 */
export function resetPrewarmState(): void {
  inFlight = false;
}

/**
 * fire-and-forget 预热 `queue.peekNext()` 返回的下一首。
 *
 * 返回是否真的发起了预热（false = 跳过：队尾 / 非 YT 平台 / 缓存已命中 /
 * 并发闸关着 / 队列假件）。任何异常都吞掉——预热的最差结果就是没预热，
 * 播放路径完全不受影响。
 */
export function prewarmNextQueueAudio(
  queue: { peekNext?: () => QueuedSong | null } | null | undefined,
  logger: Logger | undefined,
): boolean {
  try {
    const next = queue?.peekNext?.() ?? null;
    if (!next || !next.id) return false;
    if (!PREWARM_PLATFORMS.has(next.platform)) return false;
    // 缓存已命中：开播时 resolveYtAudioUrl 本来就 0ms，无需预热。
    if (hasCachedYtAudioUrl(next.id)) return false;
    // 并发上限 1：上一轮还没落地就放弃本轮，不排队。
    if (inFlight) return false;
    inFlight = true;
    void resolveYtAudioUrl(next.id)
      .then((url) => {
        logger?.debug?.(
          { songId: next.id, resolved: Boolean(url) },
          "队列预热完成（下一首取流地址）",
        );
      })
      .catch((err) => {
        // 静默：一条 warn 封顶，不重试、不弹错。
        logger?.warn?.({ err, songId: next.id }, "队列预热失败 — 忽略");
      })
      .finally(() => {
        inFlight = false;
      });
    return true;
  } catch (err) {
    // 兜底：连 peek / 缓存检查都不该炸，炸了也只影响预热自己。
    try {
      logger?.debug?.({ err }, "队列预热异常 — 忽略");
    } catch {
      /* logger 都不可用就彻底安静 */
    }
    return false;
  }
}