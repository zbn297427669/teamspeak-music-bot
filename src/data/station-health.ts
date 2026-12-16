/**
 * 死台自动标记（dead-station memory）— ported from kook-music-bot's
 * `backend/services/station_health.py`.
 *
 * 背景：owner 反复选中实际已死的电台，bot 每次都要走完整失败流程（解析 →
 * 起播 → 秒断 → 5 次重连耗尽 → 推进队列），且没有跨次记忆，下次还会再踩。
 * 本模块提供「死台」记忆：
 *
 * 失败计数（两类，均以 station_id 为键）：
 * 1. 解析失败/超时：电台流地址解析耗尽重试预算（含硬超时）；
 * 2. 起播后「秒断」：单段实际出声时长 < DEAD_MIN_AUDIBLE_SEC 且耗尽重连预算
 *    （判据 A），或一次起播内连续多段出声都低于阈值（判据 B）——判定逻辑在
 *    BotInstance 侧，本模块只记账。
 *
 * 防误伤：单次偶发失败不标记；连续 DEAD_FAIL_STREAK 次失败、或
 * DEAD_WINDOW_SEC 时间窗内累计 DEAD_WINDOW_FAILS 次才判死。一次健康播放
 * （稳定播满一段，调用方 noteHealthy）重置连续失败计数；已标记的台被明确
 * 点开且稳定播放时提前解除（复活）。
 *
 * 持久化：与 local-radio.json 同风格的 JSON 文件（数据目录，原子写），重启
 * 不丢、可手读。时间单位为 epoch 秒（与 kook 的 time.time() 及常量一致）。
 *
 * 过期恢复：DEAD_COOLDOWN_SEC 冷却，读取时惰性解除（连计数一起清零，台可
 * 复活）；也支持手动解除 clearMark（WebUI 徽标 / POST /api/radio/dead/<id>/clear）。
 *
 * 所有公开方法都不抛异常（文件故障时降级为「无标记」并打 WARNING），绝不
 * 拖垮播放/接口主链路。
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { Logger } from "../logger.js";

/** 「秒断」阈值：单段实际出声低于该秒数视为秒断段（事故案例每段仅 2~7s）。 */
export const DEAD_MIN_AUDIBLE_SEC = 10;
/** 一次起播内连续这么多段都是秒断段 → 记一次失败（尚不等重连预算耗尽）。 */
export const SHORT_SEGMENT_STREAK = 3;
/** 连续失败达到该次数 → 判死（单次偶发失败不标记）。 */
export const DEAD_FAIL_STREAK = 2;
/** 时间窗（秒）内累计失败达到该次数 → 判死（捕捉「偶尔好一下又死」的不稳台）。 */
export const DEAD_WINDOW_SEC = 24 * 3600;
export const DEAD_WINDOW_FAILS = 3;
/** 死台标记冷却期：到期惰性自动解除，台复活后能回来。 */
export const DEAD_COOLDOWN_SEC = 24 * 3600;
/** 失败时间戳列表的条数上限（防异常数据撑爆行）。 */
export const FAIL_LOG_MAX = 64;

/** Web API / 前端用的死台标记条目。markedAt 为 epoch 秒。 */
export interface DeadMark {
  stationId: string;
  markedAt: number;
  reason: string;
  failStreak: number;
}

/** 当前健康状态（测试 / 排障用）。 */
export interface StationHealthState {
  stationId: string;
  failStreak: number;
  failLog: number[];
  markedAt: number;
  markReason: string;
  dead: boolean;
}

/**
 * BotInstance 用到的结构化子集：测试可传假件，真实 StationHealthStore 直接
 * 可用；缺席 = 不做死台检测（行为与引入前完全一致）。
 */
export interface StationHealthSink {
  noteFailure(stationId: string, reason: string): boolean;
  noteHealthy(stationId: string): boolean;
  isDead(stationId: string): boolean;
}

interface HealthRow {
  failStreak: number;
  failLog: number[];
  /** 0 = 未标记；> 0 = 判死时刻（epoch 秒），冷却期从此刻起算。 */
  markedAt: number;
  markReason: string;
}

interface HealthFile {
  version: number;
  stations: Record<string, HealthRow>;
}

const FILE_VERSION = 1;

function normId(stationId: unknown): string {
  return String(stationId ?? "").trim();
}

function num(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

/**
 * Reads and writes `data/station-health.json`.
 *
 * Every operation reads the file fresh and mutators write atomically (temp
 * file + rename), mirroring LocalRadioStore: the file is small, hand-editable
 * operator data, and a crash mid-write must never lose the whole health
 * history. A malformed file is reported and treated as empty rather than
 * crashing — losing dead-station memory must never take playback down.
 */
export class StationHealthStore implements StationHealthSink {
  private readonly path: string;
  private readonly logger: Logger;
  /** Epoch seconds. Injectable for tests; defaults to the wall clock. */
  private readonly now: () => number;

  constructor(path: string, logger: Logger, now?: () => number) {
    this.path = path;
    this.logger = logger;
    this.now = now ?? (() => Date.now() / 1000);
  }

  get filePath(): string {
    return this.path;
  }

  // ─── Internal: file I/O ─────────────────────────────────────────────────

  private read(): HealthFile {
    if (!existsSync(this.path)) return { version: FILE_VERSION, stations: {} };
    try {
      const parsed = JSON.parse(readFileSync(this.path, "utf8")) as Partial<HealthFile>;
      const stations =
        parsed?.stations && typeof parsed.stations === "object" ? parsed.stations : {};
      const clean: Record<string, HealthRow> = {};
      for (const [id, raw] of Object.entries(stations)) {
        const sid = normId(id);
        if (!sid || !raw || typeof raw !== "object") continue;
        const row = raw as Partial<HealthRow>;
        clean[sid] = {
          failStreak: Math.max(0, Math.trunc(num(row.failStreak))),
          failLog: Array.isArray(row.failLog)
            ? row.failLog.filter((t): t is number => Number.isFinite(t))
            : [],
          markedAt: num(row.markedAt),
          markReason: typeof row.markReason === "string" ? row.markReason : "",
        };
      }
      return { version: FILE_VERSION, stations: clean };
    } catch (err) {
      this.logger.warn(
        { err, path: this.path },
        "station-health.json is unreadable; treating as empty",
      );
      return { version: FILE_VERSION, stations: {} };
    }
  }

  private write(data: HealthFile): void {
    mkdirSync(dirname(this.path), { recursive: true });
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, "utf8");
    renameSync(tmp, this.path);
  }

  /** Drop timestamps outside the failure window, then cap the log length. */
  private pruneLog(log: number[], now: number): number[] {
    const cutoff = now - DEAD_WINDOW_SEC;
    return log.filter((t) => t >= cutoff).slice(-FAIL_LOG_MAX);
  }

  // ─── Public API (never throws) ──────────────────────────────────────────

  /**
   * 记一次失败（解析失败/超时，或秒断）。返回本次是否因此判死。
   *
   * 连续失败达 DEAD_FAIL_STREAK、或时间窗内累计达 DEAD_WINDOW_FAILS → 落盘
   * 死台标记（INFO 日志带 station、原因、计数）。已标记的台继续累计计数，
   * 但不刷新标记时间（冷却期从首次判死起算）。
   */
  noteFailure(stationId: string, reason: string): boolean {
    const sid = normId(stationId);
    if (!sid) return false;
    try {
      const now = this.now();
      const data = this.read();
      const row = data.stations[sid];
      const streak = (row?.failStreak ?? 0) + 1;
      const log = this.pruneLog([...(row?.failLog ?? []), now], now);
      const markedAt = row?.markedAt ?? 0;
      const oldReason = row?.markReason ?? "";
      const markNow =
        markedAt <= 0 && (streak >= DEAD_FAIL_STREAK || log.length >= DEAD_WINDOW_FAILS);
      data.stations[sid] = {
        failStreak: streak,
        failLog: log,
        markedAt: markNow ? now : markedAt,
        markReason: markNow ? reason : oldReason,
      };
      this.write(data);
      if (markNow) {
        this.logger.info(
          {
            stationId: sid,
            reason,
            failStreak: streak,
            windowFails: log.length,
            cooldownHours: DEAD_COOLDOWN_SEC / 3600,
          },
          "死台标记：连续失败或窗口内失败达到阈值，24h 冷却后自动解除",
        );
      } else {
        this.logger.info(
          { stationId: sid, reason, failStreak: streak, windowFails: log.length },
          "死台失败计数",
        );
      }
      return markNow;
    } catch (err) {
      this.logger.warn(
        { err, stationId: sid },
        "死台失败计数异常（已降级，不影响播放）",
      );
      return false;
    }
  }

  /**
   * 一次健康播放（稳定播满一段）：防误伤，重置连续失败计数。
   *
   * 已标记死台的台被明确点开且稳定播放 → 视为复活，提前解除标记。
   * 返回是否发生了重置/解除。
   */
  noteHealthy(stationId: string): boolean {
    const sid = normId(stationId);
    if (!sid) return false;
    try {
      const now = this.now();
      const data = this.read();
      const row = data.stations[sid];
      if (!row) return false;
      if (row.markedAt > 0) {
        delete data.stations[sid];
        this.write(data);
        this.logger.info(
          { stationId: sid, markedAt: row.markedAt },
          "死台标记提前解除：稳定播放视为复活",
        );
        return true;
      }
      if (row.failStreak <= 0) return false;
      data.stations[sid] = {
        failStreak: 0,
        failLog: this.pruneLog(row.failLog, now),
        markedAt: 0,
        markReason: "",
      };
      this.write(data);
      this.logger.info(
        { stationId: sid, prevStreak: row.failStreak },
        "电台健康播放，重置死台连续失败计数",
      );
      return true;
    } catch (err) {
      this.logger.warn({ err, stationId: sid }, "死台计数重置异常（已忽略）");
      return false;
    }
  }

  /** 当前是否处于死台标记中。冷却到期的标记惰性解除（连计数清零，台可复活）。 */
  isDead(stationId: string): boolean {
    const sid = normId(stationId);
    if (!sid) return false;
    try {
      const now = this.now();
      const data = this.read();
      const row = data.stations[sid];
      if (!row || row.markedAt <= 0) return false;
      if (now - row.markedAt < DEAD_COOLDOWN_SEC) return true;
      // 冷却到期：惰性解除（删行，计数清零，台复活）。
      delete data.stations[sid];
      this.write(data);
      this.logger.info({ stationId: sid }, "死台标记过期（冷却结束），自动解除");
      return false;
    } catch (err) {
      this.logger.warn({ err, stationId: sid }, "死台检查异常（按存活处理）");
      return false;
    }
  }

  /** 解除死台标记（手动或过期）：删除该行（含失败计数），台完全复活。 */
  clearMark(stationId: string, reason = "手动解除"): boolean {
    const sid = normId(stationId);
    if (!sid) return false;
    try {
      const data = this.read();
      const row = data.stations[sid];
      if (!row || row.markedAt <= 0) return false;
      delete data.stations[sid];
      this.write(data);
      this.logger.info({ stationId: sid, reason }, "死台标记解除");
      return true;
    } catch (err) {
      this.logger.warn({ err, stationId: sid }, "死台标记解除异常（已忽略）");
      return false;
    }
  }

  /** 当前有效的死台标记（顺带惰性解除已过期的）。供 API / 前端列表。 */
  listMarks(): DeadMark[] {
    try {
      const now = this.now();
      const data = this.read();
      const out: DeadMark[] = [];
      let mutated = false;
      for (const [sid, row] of Object.entries(data.stations)) {
        if (row.markedAt <= 0) continue;
        if (now - row.markedAt >= DEAD_COOLDOWN_SEC) {
          delete data.stations[sid];
          mutated = true;
          this.logger.info({ stationId: sid }, "死台标记过期（冷却结束），自动解除");
          continue;
        }
        out.push({
          stationId: sid,
          markedAt: row.markedAt,
          reason: row.markReason,
          failStreak: row.failStreak,
        });
      }
      if (mutated) this.write(data);
      return out;
    } catch (err) {
      this.logger.warn({ err }, "死台标记列表查询异常（返回空）");
      return [];
    }
  }

  /** 当前死台 station_id 集合（列表页排序/置灰用）。 */
  deadIdSet(): Set<string> {
    const out = new Set<string>();
    for (const m of this.listMarks()) {
      if (m.stationId) out.add(m.stationId);
    }
    return out;
  }

  /** 当前健康状态（测试 / 排障用）：计数、失败时间戳、标记与是否判死。 */
  getState(stationId: string): StationHealthState {
    const sid = normId(stationId);
    try {
      const row = this.read().stations[sid];
      return {
        stationId: sid,
        failStreak: row?.failStreak ?? 0,
        failLog: row?.failLog ?? [],
        markedAt: row?.markedAt ?? 0,
        markReason: row?.markReason ?? "",
        dead: this.isDead(sid),
      };
    } catch (err) {
      this.logger.warn({ err, stationId: sid }, "死台状态查询异常");
      return { stationId: sid, failStreak: 0, failLog: [], markedAt: 0, markReason: "", dead: false };
    }
  }
}