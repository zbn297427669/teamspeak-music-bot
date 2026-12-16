/**
 * B站直播台名节流：导入时存名 + 起播低频刷新（owner 决策，2026-12）。
 *
 * 背景：70a14a4 起每次起播 B站台都实时拉「标题 · UP名」写 now_playing 并刷新
 * 台名。owner 反馈 UP主名只需要在「B站直播的电台卡片展示」上有就行，不要每次
 * 都拉。改为低频模型：
 *
 *  1. **导入时存名**（web/api/radio.ts 导入成功后调用 `saveNamesAtImport`）：
 *     每个 B站直播间拉一次名称（bilibili-live 的 fetchRoomInfo），显示名
 *     「标题 · UP名」持久化进台记录（local-radio.json 的 name 字段），并记录
 *     「名称上次拉取时间」（biliNameFetchedAt，epoch 毫秒）。单边失败退化用
 *     另一半，都失败保持导入行名（默认台名）且**不设时间戳**——下次起播补拉。
 *  2. **低频刷新**（起播路径调用 `refreshAtPlayback`）：距上次成功拉取 ≥ 间隔
 *     （默认 24h，环境变量 `BILI_NAME_REFRESH_INTERVAL_S` 可调，单位秒）才发起
 *     一次**后台**刷新——更新持久化台名 + 时间戳。owner 决策（2026-12 二次）：
 *     本次刷新**实际拉取成功**时，返回的 Promise 以新显示名「标题 · UP名」
 *     resolve，起播路径（BotInstance）据此把**当前正在播放条目**的显示名同步
 *     过去并广播 stateChange（身份校验：已切歌则不动；其余队列条目保持入队时
 *     名字）。本模块不碰队列——只管节流、拉取、持久化与结果通知。未满间隔
 *     直接跳过，零接口调用（resolve null）。刷新失败不更新成功时间戳（下次
 *     起播再试），只记日志（resolve null）。Promise 永不 reject。
 *  3. **向后兼容**：无 biliNameFetchedAt 字段的旧台记录视为「从未拉过」，下次
 *     起播补拉；时间戳是 epoch 毫秒数字，JSON 跨平台稳定（部署含 Windows）。
 *
 * 所有公开方法永不抛异常：名称同步是附属功能，绝不拖垮导入 / 播放主链路。
 * 同一台的刷新有在飞去重（in-flight），避免连续起播 / 导入并发时重复打接口。
 */

import type { Logger } from "../logger.js";
import { biliDisplayName } from "./bilibili-live.js";

/** 默认名称刷新间隔（秒）：24 小时。 */
export const DEFAULT_BILI_NAME_REFRESH_INTERVAL_S = 86_400;

/** 刷新间隔环境变量名（单位：秒）。缺省 / 非法值 → 默认 24h。 */
export const BILI_NAME_REFRESH_INTERVAL_ENV = "BILI_NAME_REFRESH_INTERVAL_S";

/** 导入路径单批并发上限：B站接口虽无风控，也不能一次甩几百个请求过去。 */
export const BILI_IMPORT_NAME_CONCURRENCY = 8;

/**
 * 读环境变量得出刷新间隔（毫秒）。只接受正有限数字（秒）；缺省 / 空 / 非法
 * （0、负数、NaN、非数字）一律回落默认 24h——配错不能让台名永远不刷新或每
 * 次起播都刷新。启动时读一次即可（改环境变量需重启）。
 */
export function biliNameRefreshIntervalMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = (env[BILI_NAME_REFRESH_INTERVAL_ENV] ?? "").trim();
  if (!raw) return DEFAULT_BILI_NAME_REFRESH_INTERVAL_S * 1000;
  const sec = Number(raw);
  if (!Number.isFinite(sec) || sec <= 0) return DEFAULT_BILI_NAME_REFRESH_INTERVAL_S * 1000;
  return sec * 1000;
}

/** 名称拉取器：BiliLiveResolver.fetchRoomInfo 的结构化子集（测试可传假件）。 */
export interface BiliNameFetcher {
  fetchRoomInfo(roomId: string): Promise<{ title: string; anchorName: string } | null>;
}

/** 节流层读到的台记录（LocalRadioStation 的结构化子集）。 */
export interface BiliNameStationRecord {
  name: string;
  biliNameFetchedAt?: number;
}

/** 台存储的结构化子集：LocalRadioStore 直接可用，测试可传内存假件。 */
export interface BiliNameStationStore {
  find(stationuuid: string): BiliNameStationRecord | null;
  setBiliName(stationuuid: string, name: string, fetchedAtMs: number): boolean;
}

/** 导入路径要存名的一个 B站直播间条目。 */
export interface BiliNameImportEntry {
  /** 台记录 id（localStationId(规范直播间 URL)）。 */
  stationuuid: string;
  /** B站房间号。 */
  roomId: string;
  /** 本次导入行里的台名（默认「B站直播间 <房间号>」或 M3U 名）——拉取失败的退化底。 */
  fallbackName: string;
}

/** web 层（电台导入路由）用到的子集：导入成功后存名。 */
export interface BiliNameImportSync {
  saveNamesAtImport(entries: BiliNameImportEntry[]): Promise<void>;
}

export interface BiliStationNameSyncOptions {
  logger: Logger;
  /** 名称拉取（BiliLiveResolver）。 */
  fetcher: BiliNameFetcher;
  /** 台记录读写（LocalRadioStore）。 */
  store: BiliNameStationStore;
  /** 刷新间隔（毫秒）。缺省 24h；生产由 biliNameRefreshIntervalMs() 从环境变量读。 */
  intervalMs?: number;
  /** 时钟注入（测试冻结 / 推进时间用）。缺省 Date.now。 */
  now?: () => number;
}

export class BiliStationNameSync {
  private readonly logger: Logger;
  private readonly fetcher: BiliNameFetcher;
  private readonly store: BiliNameStationStore;
  private readonly intervalMs: number;
  private readonly now: () => number;
  /** 在飞刷新（按 stationuuid）：同台的并发触发直接跳过，防重复打接口。 */
  private readonly inFlight = new Set<string>();

  constructor(options: BiliStationNameSyncOptions) {
    this.logger = options.logger;
    this.fetcher = options.fetcher;
    this.store = options.store;
    this.intervalMs = options.intervalMs ?? DEFAULT_BILI_NAME_REFRESH_INTERVAL_S * 1000;
    this.now = options.now ?? (() => Date.now());
  }

  /** 生效的刷新间隔（毫秒）。 */
  get refreshIntervalMs(): number {
    return this.intervalMs;
  }

  /**
   * 台名是否仍然新鲜：有合法时间戳且距现在 < 间隔。
   * 旧记录无字段 / 非法值（≤0、NaN、非数字）= 从未拉过 → 不新鲜。
   */
  private isFresh(rec: BiliNameStationRecord | null | undefined): boolean {
    const at = rec?.biliNameFetchedAt;
    if (typeof at !== "number" || !Number.isFinite(at) || at <= 0) return false;
    return this.now() - at < this.intervalMs;
  }

  // ---- 起播路径：24h 节流后台刷新 ----

  /**
   * 起播成功后调用：距上次成功拉取 ≥ 间隔才在后台刷新一次台名 + 时间戳。
   * 同步返回、永不 throw、绝不阻塞播放。
   *
   * 返回 Promise<string | null>（**永不 reject**）：
   *  - resolve 新显示名「标题 · UP名」——本次刷新实际拉取成功并持久化
   *    （setBiliName 为 true）；起播路径据此同步正在播放条目的显示名。
   *  - resolve null——被跳过（未满间隔 / 台记录缺失 / 在飞去重 / 空 id）、
   *    拉取失败（含返回 null）、名称为空、落盘时台已不存在：台名 / 时间戳 /
   *    正在播放三不动，只记日志（失败不设成功时间戳，下次起播再试）。
   */
  refreshAtPlayback(stationuuid: string, roomId: string): Promise<string | null> {
    try {
      if (!stationuuid || !roomId) return Promise.resolve(null);
      const rec = this.store.find(stationuuid);
      // 无台记录（已删除等）：没有可节流 / 可持久化的对象，跳过。
      if (!rec) return Promise.resolve(null);
      if (this.isFresh(rec)) return Promise.resolve(null);
      if (this.inFlight.has(stationuuid)) return Promise.resolve(null);
      this.inFlight.add(stationuuid);
      // doRefresh 内部兜住一切异常，Promise 只会 resolve（display 或 null）。
      return this.doRefresh(stationuuid, roomId).finally(() => {
        this.inFlight.delete(stationuuid);
      });
    } catch (err) {
      this.logger.warn({ err, stationuuid, roomId }, "B站台名节流刷新触发失败 — 忽略");
      return Promise.resolve(null);
    }
  }

  private async doRefresh(stationuuid: string, roomId: string): Promise<string | null> {
    try {
      const info = await this.fetcher.fetchRoomInfo(roomId);
      if (!info) {
        // 两级接口都没拿到任何名称：保持原台名，不设时间戳（下次起播再试）。
        this.logger.info({ stationuuid, roomId }, "B站台名刷新未取到名称 — 保持原台名");
        return null;
      }
      const rec = this.store.find(stationuuid);
      const display = biliDisplayName(info, rec?.name ?? "");
      if (!display) return null;
      const ok = this.store.setBiliName(stationuuid, display, this.now());
      if (ok) {
        this.logger.info({ stationuuid, roomId, display }, "B站台名后台刷新已持久化");
        return display;
      }
      this.logger.debug({ stationuuid }, "B站台名刷新落盘时台已不存在 — 忽略");
      return null;
    } catch (err) {
      // 失败不更新成功时间戳：下次起播再试。
      this.logger.warn({ err, stationuuid, roomId }, "B站台名后台刷新失败 — 保持原台名");
      return null;
    }
  }

  // ---- 导入路径：导入成功后存名一次 ----

  /**
   * B站直播间导入成功后调用：每个房间拉一次名称并持久化「标题 · UP名」+
   * 拉取时间戳。多房间并行（并发上限 BILI_IMPORT_NAME_CONCURRENCY），单房间
   * 失败只记日志（保持导入行名、不设时间戳——起播路径会补拉），永不 throw。
   *
   * 导入路由在响应前端前 await 本方法：前端导入完立刻重拉列表，卡片上直接
   * 就是真台名（owner 要的「电台卡片展示」）。
   */
  async saveNamesAtImport(entries: BiliNameImportEntry[]): Promise<void> {
    const queue = [...entries];
    const workers = Array.from(
      { length: Math.min(Math.max(queue.length, 0), BILI_IMPORT_NAME_CONCURRENCY) },
      async () => {
        for (;;) {
          const entry = queue.shift();
          if (!entry) return;
          await this.saveOneNameAtImport(entry);
        }
      },
    );
    try {
      await Promise.all(workers);
    } catch (err) {
      // saveOneNameAtImport 自身不抛；这里只兜底 worker 调度异常。
      this.logger.warn({ err }, "B站导入存名批处理异常 — 已存部分生效");
    }
  }

  private async saveOneNameAtImport(entry: BiliNameImportEntry): Promise<void> {
    const { stationuuid, roomId, fallbackName } = entry;
    if (!stationuuid || !roomId) return;
    this.inFlight.add(stationuuid);
    try {
      const info = await this.fetcher.fetchRoomInfo(roomId);
      if (!info) {
        // 都失败：保持导入行名（默认台名），不设时间戳——下次起播补拉。
        this.logger.info({ stationuuid, roomId }, "B站导入存名未取到名称 — 保持默认台名");
        return;
      }
      const display = biliDisplayName(info, fallbackName);
      if (!display) return;
      const ok = this.store.setBiliName(stationuuid, display, this.now());
      if (ok) {
        this.logger.info({ stationuuid, roomId, display }, "B站导入存名已持久化");
      } else {
        this.logger.debug({ stationuuid }, "B站导入存名落盘时台已不存在 — 忽略");
      }
    } catch (err) {
      this.logger.warn({ err, stationuuid, roomId }, "B站导入存名失败 — 保持默认台名");
    } finally {
      this.inFlight.delete(stationuuid);
    }
  }
}