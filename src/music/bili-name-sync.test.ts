import { describe, expect, it, vi } from "vitest";
import {
  BILI_NAME_REFRESH_INTERVAL_ENV,
  DEFAULT_BILI_NAME_REFRESH_INTERVAL_S,
  BiliStationNameSync,
  biliNameRefreshIntervalMs,
  type BiliNameFetcher,
  type BiliNameImportEntry,
  type BiliNameStationRecord,
  type BiliNameStationStore,
} from "./bili-name-sync.js";
import type { Logger } from "../logger.js";

/**
 * 【本地新增】B站直播台名节流：导入时存名 + 起播 24h 低频刷新。
 *
 * 覆盖 owner 决策的全部行为面：
 *  - 起播路径：未满间隔跳过（零接口调用）/ 超间隔（含恰等于间隔）后台刷新 /
 *    失败不更新成功时间戳（下次起播再试）/ 旧记录无字段视为从未拉过（补拉）/
 *    单边失败退化用另一半 / 在飞去重 / 永不 throw；
 *  - 导入路径：成功存名「标题 · UP名」+ 时间戳 / 都失败保持行名不设时间戳 /
 *    单房间失败不影响其它房间 / 永不 throw；
 *  - 间隔配置：环境变量 BILI_NAME_REFRESH_INTERVAL_S（秒），非法回落默认 24h。
 *
 * 存储用内存假件（结构化子集），时钟注入冻结在 T0——不触网、不起进程。
 */

const logger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  child: () => logger,
} as unknown as Logger;

const T0 = 1_765_000_000_000; // 冻结时钟基准
const DAY_MS = 24 * 3600 * 1000;

function makeStore(initial: Record<string, BiliNameStationRecord> = {}) {
  const rows = new Map<string, BiliNameStationRecord>(Object.entries(initial));
  return {
    rows,
    find: vi.fn((id: string) => rows.get(id) ?? null),
    setBiliName: vi.fn((id: string, name: string, at: number): boolean => {
      const rec = rows.get(id);
      if (!rec) return false;
      rows.set(id, { ...rec, name, biliNameFetchedAt: at });
      return true;
    }),
  };
}

function makeFetcher(info: { title: string; anchorName: string } | null) {
  return { fetchRoomInfo: vi.fn(async () => info) };
}

function makeSync(
  store: BiliNameStationStore,
  fetcher: BiliNameFetcher,
  intervalMs = DAY_MS,
) {
  return new BiliStationNameSync({ logger, fetcher, store, intervalMs, now: () => T0 });
}

/** fire-and-forget 的后台刷新需要让微任务/宏任务跑完再断言。 */
const flush = () => new Promise((r) => setTimeout(r, 0));

const STATION = {
  stationuuid: "11111111-2222-4333-a444-555555555555",
  roomId: "27519423",
};

describe("biliNameRefreshIntervalMs — 间隔配置", () => {
  it("defaults to 24h when the env var is absent or blank", () => {
    expect(biliNameRefreshIntervalMs({})).toBe(DEFAULT_BILI_NAME_REFRESH_INTERVAL_S * 1000);
    expect(biliNameRefreshIntervalMs({ [BILI_NAME_REFRESH_INTERVAL_ENV]: "  " })).toBe(
      DEFAULT_BILI_NAME_REFRESH_INTERVAL_S * 1000,
    );
  });

  it("reads a positive number of seconds", () => {
    expect(biliNameRefreshIntervalMs({ [BILI_NAME_REFRESH_INTERVAL_ENV]: "3600" })).toBe(3_600_000);
    expect(biliNameRefreshIntervalMs({ [BILI_NAME_REFRESH_INTERVAL_ENV]: " 7200 " })).toBe(7_200_000);
  });

  it("falls back to the default on invalid values (0 / negative / NaN / junk)", () => {
    const def = DEFAULT_BILI_NAME_REFRESH_INTERVAL_S * 1000;
    for (const raw of ["0", "-5", "abc", "1e999", "24h"]) {
      expect(biliNameRefreshIntervalMs({ [BILI_NAME_REFRESH_INTERVAL_ENV]: raw })).toBe(def);
    }
  });
});

describe("BiliStationNameSync.refreshAtPlayback — 起播 24h 节流", () => {
  it("skips with zero API calls when the last fetch is within the interval", async () => {
    const store = makeStore({
      [STATION.stationuuid]: { name: "深夜电台 · 阿婆主", biliNameFetchedAt: T0 - 23 * 3600 * 1000 },
    });
    const fetcher = makeFetcher({ title: "新标题", anchorName: "新UP" });
    const sync = makeSync(store, fetcher);

    sync.refreshAtPlayback(STATION.stationuuid, STATION.roomId);
    await flush();

    expect(fetcher.fetchRoomInfo).not.toHaveBeenCalled();
    expect(store.setBiliName).not.toHaveBeenCalled();
  });

  it("refreshes in the background when the last fetch is older than the interval", async () => {
    const store = makeStore({
      [STATION.stationuuid]: { name: "旧台名", biliNameFetchedAt: T0 - DAY_MS - 1000 },
    });
    const fetcher = makeFetcher({ title: "深夜电台", anchorName: "阿婆主" });
    const sync = makeSync(store, fetcher);

    sync.refreshAtPlayback(STATION.stationuuid, STATION.roomId);
    await flush();

    expect(fetcher.fetchRoomInfo).toHaveBeenCalledWith(STATION.roomId);
    // 持久化「标题 · UP名」+ 成功时间戳（冻结时钟 T0）。
    expect(store.setBiliName).toHaveBeenCalledWith(
      STATION.stationuuid,
      "深夜电台 · 阿婆主",
      T0,
    );
    expect(store.rows.get(STATION.stationuuid)).toEqual({
      name: "深夜电台 · 阿婆主",
      biliNameFetchedAt: T0,
    });
  });

  it("refreshes at exactly the interval boundary (≥ interval counts as stale)", async () => {
    const store = makeStore({
      [STATION.stationuuid]: { name: "旧台名", biliNameFetchedAt: T0 - DAY_MS },
    });
    const fetcher = makeFetcher({ title: "深夜电台", anchorName: "阿婆主" });
    const sync = makeSync(store, fetcher);

    sync.refreshAtPlayback(STATION.stationuuid, STATION.roomId);
    await flush();

    expect(fetcher.fetchRoomInfo).toHaveBeenCalledTimes(1);
    expect(store.setBiliName).toHaveBeenCalledTimes(1);
  });

  it("treats legacy records without the timestamp field as never fetched (补拉)", async () => {
    const store = makeStore({ [STATION.stationuuid]: { name: "B站直播间 27519423" } });
    const fetcher = makeFetcher({ title: "深夜电台", anchorName: "阿婆主" });
    const sync = makeSync(store, fetcher);

    sync.refreshAtPlayback(STATION.stationuuid, STATION.roomId);
    await flush();

    expect(fetcher.fetchRoomInfo).toHaveBeenCalledTimes(1);
    expect(store.rows.get(STATION.stationuuid)?.biliNameFetchedAt).toBe(T0);
  });

  it("treats invalid timestamps (0 / negative / NaN / non-number) as never fetched", async () => {
    for (const bad of [0, -1, Number.NaN, "123" as unknown as number, null as unknown as number]) {
      const store = makeStore({
        [STATION.stationuuid]: { name: "旧台名", biliNameFetchedAt: bad },
      });
      const fetcher = makeFetcher({ title: "t", anchorName: "a" });
      makeSync(store, fetcher).refreshAtPlayback(STATION.stationuuid, STATION.roomId);
      await flush();
      expect(fetcher.fetchRoomInfo, `timestamp ${String(bad)}`).toHaveBeenCalledTimes(1);
    }
  });

  it("does not update the success timestamp when the fetch returns null (retry next play)", async () => {
    const stale = T0 - DAY_MS - 1000;
    const store = makeStore({
      [STATION.stationuuid]: { name: "旧台名", biliNameFetchedAt: stale },
    });
    const fetcher = makeFetcher(null);
    const sync = makeSync(store, fetcher);

    sync.refreshAtPlayback(STATION.stationuuid, STATION.roomId);
    await flush();

    expect(fetcher.fetchRoomInfo).toHaveBeenCalledTimes(1);
    expect(store.setBiliName).not.toHaveBeenCalled();
    // 时间戳保持旧值：下次起播（仍超间隔）会再试。
    expect(store.rows.get(STATION.stationuuid)?.biliNameFetchedAt).toBe(stale);
  });

  it("swallows a throwing fetch and keeps the old timestamp", async () => {
    const store = makeStore({
      [STATION.stationuuid]: { name: "旧台名", biliNameFetchedAt: T0 - DAY_MS },
    });
    const fetcher = {
      fetchRoomInfo: vi.fn(async () => {
        throw new Error("network down");
      }),
    };
    const sync = makeSync(store, fetcher);

    expect(() => sync.refreshAtPlayback(STATION.stationuuid, STATION.roomId)).not.toThrow();
    await flush();

    expect(store.setBiliName).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalled();
  });

  it("degrades to whichever half succeeded on a one-sided failure", async () => {
    // 标题成功、UP名失败 → 只用标题。
    const storeA = makeStore({ [STATION.stationuuid]: { name: "旧台名" } });
    makeSync(storeA, makeFetcher({ title: "深夜电台", anchorName: "" }))
      .refreshAtPlayback(STATION.stationuuid, STATION.roomId);
    await flush();
    expect(storeA.rows.get(STATION.stationuuid)?.name).toBe("深夜电台");

    // UP名成功、标题失败 → 只用 UP名。
    const storeB = makeStore({ [STATION.stationuuid]: { name: "旧台名" } });
    makeSync(storeB, makeFetcher({ title: "", anchorName: "阿婆主" }))
      .refreshAtPlayback(STATION.stationuuid, STATION.roomId);
    await flush();
    expect(storeB.rows.get(STATION.stationuuid)?.name).toBe("阿婆主");
  });

  it("dedupes concurrent refreshes for the same station (one in-flight fetch)", async () => {
    const store = makeStore({ [STATION.stationuuid]: { name: "旧台名" } });
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const fetcher = {
      fetchRoomInfo: vi.fn(async () => {
        await gate;
        return { title: "深夜电台", anchorName: "阿婆主" };
      }),
    };
    const sync = makeSync(store, fetcher);

    sync.refreshAtPlayback(STATION.stationuuid, STATION.roomId);
    sync.refreshAtPlayback(STATION.stationuuid, STATION.roomId); // 在飞期间再触发
    await flush();
    expect(fetcher.fetchRoomInfo).toHaveBeenCalledTimes(1);

    release();
    await flush();
    expect(store.setBiliName).toHaveBeenCalledTimes(1);

    // 完成后在飞标记清除：间隔内仍靠时间戳跳过，但不再有在飞去重残留。
    sync.refreshAtPlayback(STATION.stationuuid, STATION.roomId);
    await flush();
    expect(fetcher.fetchRoomInfo).toHaveBeenCalledTimes(1);
  });

  it("skips silently when the station record is gone (deleted mid-flight)", async () => {
    const store = makeStore({});
    const fetcher = makeFetcher({ title: "t", anchorName: "a" });
    const sync = makeSync(store, fetcher);

    sync.refreshAtPlayback(STATION.stationuuid, STATION.roomId);
    await flush();

    expect(fetcher.fetchRoomInfo).not.toHaveBeenCalled();
    expect(store.setBiliName).not.toHaveBeenCalled();
  });

  it("never throws even when the store blows up", () => {
    const store = {
      find: vi.fn(() => {
        throw new Error("disk on fire");
      }),
      setBiliName: vi.fn(() => false),
    };
    const sync = makeSync(store, makeFetcher(null));
    expect(() => sync.refreshAtPlayback(STATION.stationuuid, STATION.roomId)).not.toThrow();
  });

  it("ignores empty ids", () => {
    const store = makeStore({});
    const fetcher = makeFetcher({ title: "t", anchorName: "a" });
    const sync = makeSync(store, fetcher);
    sync.refreshAtPlayback("", STATION.roomId);
    sync.refreshAtPlayback(STATION.stationuuid, "");
    expect(store.find).not.toHaveBeenCalled();
    expect(fetcher.fetchRoomInfo).not.toHaveBeenCalled();
  });
});

// owner 决策（2026-12 二次）：节流刷新**实际拉取成功**时，起播路径要把正在播放
// 条目的显示名同步为「标题 · UP名」。刷新层用 Promise 把成功结果（新显示名）
// 通知给调用方——本组用例锁住通知契约：成功给名、跳过/失败给 null、永不 reject。
describe("BiliStationNameSync.refreshAtPlayback — 正在播放通知契约（Promise）", () => {
  it("resolves with 「标题 · UP名」 when the throttled refresh succeeds", async () => {
    const store = makeStore({
      [STATION.stationuuid]: { name: "旧台名", biliNameFetchedAt: T0 - DAY_MS - 1000 },
    });
    const fetcher = makeFetcher({ title: "深夜电台", anchorName: "阿婆主" });
    const sync = makeSync(store, fetcher);

    // 台名 + 时间戳照常持久化，且把新显示名交给调用方去同步正在播放。
    await expect(sync.refreshAtPlayback(STATION.stationuuid, STATION.roomId)).resolves.toBe(
      "深夜电台 · 阿婆主",
    );
    expect(store.setBiliName).toHaveBeenCalledWith(STATION.stationuuid, "深夜电台 · 阿婆主", T0);
    expect(store.rows.get(STATION.stationuuid)).toEqual({
      name: "深夜电台 · 阿婆主",
      biliNameFetchedAt: T0,
    });
  });

  it("resolves null with zero API calls when the last fetch is within the interval", async () => {
    const store = makeStore({
      [STATION.stationuuid]: { name: "深夜电台 · 阿婆主", biliNameFetchedAt: T0 - 60_000 },
    });
    const fetcher = makeFetcher({ title: "新标题", anchorName: "新UP" });
    const sync = makeSync(store, fetcher);

    // 未到期：零接口调用、不持久化，正在播放也没有可同步的新名。
    await expect(sync.refreshAtPlayback(STATION.stationuuid, STATION.roomId)).resolves.toBeNull();
    expect(fetcher.fetchRoomInfo).not.toHaveBeenCalled();
    expect(store.setBiliName).not.toHaveBeenCalled();
  });

  it("resolves null when the fetch returns null — 台名/时间戳/正在播放三不动", async () => {
    const stale = T0 - DAY_MS - 1000;
    const store = makeStore({ [STATION.stationuuid]: { name: "旧台名", biliNameFetchedAt: stale } });
    const fetcher = makeFetcher(null);
    const sync = makeSync(store, fetcher);

    await expect(sync.refreshAtPlayback(STATION.stationuuid, STATION.roomId)).resolves.toBeNull();
    expect(store.setBiliName).not.toHaveBeenCalled();
    expect(store.rows.get(STATION.stationuuid)).toEqual({ name: "旧台名", biliNameFetchedAt: stale });
  });

  it("never rejects — a throwing fetch resolves null and only logs", async () => {
    const store = makeStore({ [STATION.stationuuid]: { name: "旧台名", biliNameFetchedAt: T0 - DAY_MS } });
    const fetcher = {
      fetchRoomInfo: vi.fn(async () => {
        throw new Error("network down");
      }),
    };
    const sync = makeSync(store, fetcher);

    await expect(sync.refreshAtPlayback(STATION.stationuuid, STATION.roomId)).resolves.toBeNull();
    expect(store.setBiliName).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalled();
  });

  it("resolves null when the station is deleted at persist time (setBiliName false)", async () => {
    const store = makeStore({ [STATION.stationuuid]: { name: "旧台名" } });
    const fetcher = {
      fetchRoomInfo: vi.fn(async () => {
        store.rows.delete(STATION.stationuuid); // 拉取期间台被删除
        return { title: "深夜电台", anchorName: "阿婆主" };
      }),
    };
    const sync = makeSync(store, fetcher);

    // 拉取成功但落盘时台已不存在：不持久化、也不同步正在播放。
    await expect(sync.refreshAtPlayback(STATION.stationuuid, STATION.roomId)).resolves.toBeNull();
    expect(store.rows.has(STATION.stationuuid)).toBe(false);
  });

  it("resolves null for empty ids and a missing station record, zero API calls", async () => {
    const store = makeStore({});
    const fetcher = makeFetcher({ title: "t", anchorName: "a" });
    const sync = makeSync(store, fetcher);

    await expect(sync.refreshAtPlayback("", STATION.roomId)).resolves.toBeNull();
    await expect(sync.refreshAtPlayback(STATION.stationuuid, "")).resolves.toBeNull();
    await expect(sync.refreshAtPlayback("missing-id", STATION.roomId)).resolves.toBeNull();
    expect(fetcher.fetchRoomInfo).not.toHaveBeenCalled();
  });

  it("in-flight dedupe: a concurrent second trigger resolves null, one fetch total", async () => {
    const store = makeStore({ [STATION.stationuuid]: { name: "旧台名" } });
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const fetcher = {
      fetchRoomInfo: vi.fn(async () => {
        await gate;
        return { title: "深夜电台", anchorName: "阿婆主" };
      }),
    };
    const sync = makeSync(store, fetcher);

    const first = sync.refreshAtPlayback(STATION.stationuuid, STATION.roomId);
    // 在飞期间的第二次触发：零额外接口调用，resolve null（不通知正在播放）。
    await expect(sync.refreshAtPlayback(STATION.stationuuid, STATION.roomId)).resolves.toBeNull();
    expect(fetcher.fetchRoomInfo).toHaveBeenCalledTimes(1);

    release();
    await expect(first).resolves.toBe("深夜电台 · 阿婆主");
  });
});

describe("BiliStationNameSync.saveNamesAtImport — 导入时存名", () => {
  const entry = (over: Partial<BiliNameImportEntry> = {}): BiliNameImportEntry => ({
    stationuuid: STATION.stationuuid,
    roomId: STATION.roomId,
    fallbackName: "B站直播间 27519423",
    ...over,
  });

  it("persists 「标题 · UP名」 + fetch timestamp for each imported room", async () => {
    const store = makeStore({
      [STATION.stationuuid]: { name: "B站直播间 27519423" },
      "other-id": { name: "B站直播间 100" },
    });
    const fetcher = {
      fetchRoomInfo: vi.fn(async (roomId: string) =>
        roomId === STATION.roomId
          ? { title: "深夜电台", anchorName: "阿婆主" }
          : { title: "上午好", anchorName: "" },
      ),
    };
    const sync = makeSync(store, fetcher);

    await sync.saveNamesAtImport([
      entry(),
      entry({ stationuuid: "other-id", roomId: "100", fallbackName: "B站直播间 100" }),
    ]);

    expect(fetcher.fetchRoomInfo).toHaveBeenCalledTimes(2);
    expect(store.rows.get(STATION.stationuuid)).toEqual({
      name: "深夜电台 · 阿婆主",
      biliNameFetchedAt: T0,
    });
    // 单边失败退化：只用标题。
    expect(store.rows.get("other-id")?.name).toBe("上午好");
    expect(store.rows.get("other-id")?.biliNameFetchedAt).toBe(T0);
  });

  it("keeps the imported row name and sets no timestamp when both halves fail", async () => {
    const store = makeStore({ [STATION.stationuuid]: { name: "B站直播间 27519423" } });
    const fetcher = makeFetcher(null);
    const sync = makeSync(store, fetcher);

    await sync.saveNamesAtImport([entry()]);

    expect(store.setBiliName).not.toHaveBeenCalled();
    expect(store.rows.get(STATION.stationuuid)).toEqual({ name: "B站直播间 27519423" });
  });

  it("one room's failure does not affect the others", async () => {
    const store = makeStore({
      [STATION.stationuuid]: { name: "A" },
      "other-id": { name: "B" },
    });
    const fetcher = {
      fetchRoomInfo: vi.fn(async (roomId: string) => {
        if (roomId === STATION.roomId) throw new Error("boom");
        return { title: "好节目", anchorName: "UP主" };
      }),
    };
    const sync = makeSync(store, fetcher);

    await expect(
      sync.saveNamesAtImport([
        entry(),
        entry({ stationuuid: "other-id", roomId: "100" }),
      ]),
    ).resolves.toBeUndefined();

    expect(store.rows.get(STATION.stationuuid)?.name).toBe("A"); // 失败的台保持原样
    expect(store.rows.get(STATION.stationuuid)?.biliNameFetchedAt).toBeUndefined();
    expect(store.rows.get("other-id")?.name).toBe("好节目 · UP主");
  });

  it("never throws, even when every fetch rejects", async () => {
    const store = makeStore({ [STATION.stationuuid]: { name: "A" } });
    const fetcher = {
      fetchRoomInfo: vi.fn(async () => {
        throw new Error("total outage");
      }),
    };
    const sync = makeSync(store, fetcher);

    await expect(sync.saveNamesAtImport([entry(), entry({ stationuuid: "x", roomId: "1" })]))
      .resolves.toBeUndefined();
    expect(store.setBiliName).not.toHaveBeenCalled();
  });

  it("a successful import fetch makes the playback path skip (fresh timestamp)", async () => {
    const store = makeStore({ [STATION.stationuuid]: { name: "B站直播间 27519423" } });
    const fetcher = makeFetcher({ title: "深夜电台", anchorName: "阿婆主" });
    const sync = makeSync(store, fetcher);

    await sync.saveNamesAtImport([entry()]);
    expect(store.rows.get(STATION.stationuuid)?.biliNameFetchedAt).toBe(T0);

    // 紧接着起播：未满 24h → 零接口调用。
    fetcher.fetchRoomInfo.mockClear();
    sync.refreshAtPlayback(STATION.stationuuid, STATION.roomId);
    await flush();
    expect(fetcher.fetchRoomInfo).not.toHaveBeenCalled();
  });

  it("processes more entries than the concurrency cap (all rooms get saved)", async () => {
    const n = 20;
    const rows: Record<string, BiliNameStationRecord> = {};
    const entries: BiliNameImportEntry[] = [];
    for (let i = 0; i < n; i++) {
      const id = `id-${i}`;
      rows[id] = { name: `台${i}` };
      entries.push({ stationuuid: id, roomId: String(1000 + i), fallbackName: `台${i}` });
    }
    const store = makeStore(rows);
    const fetcher = {
      fetchRoomInfo: vi.fn(async (roomId: string) => ({ title: `标题${roomId}`, anchorName: "" })),
    };
    const sync = makeSync(store, fetcher);

    await sync.saveNamesAtImport(entries);

    expect(fetcher.fetchRoomInfo).toHaveBeenCalledTimes(n);
    expect(store.rows.get("id-19")?.name).toBe("标题1019");
    expect(store.rows.get("id-19")?.biliNameFetchedAt).toBe(T0);
  });
});