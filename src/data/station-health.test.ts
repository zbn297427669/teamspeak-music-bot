import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import {
  DEAD_COOLDOWN_SEC,
  DEAD_FAIL_STREAK,
  DEAD_MIN_AUDIBLE_SEC,
  DEAD_WINDOW_FAILS,
  FAIL_LOG_MAX,
  SHORT_SEGMENT_STREAK,
  StationHealthStore,
} from "./station-health.js";

/**
 * 死台自动标记的记账语义（ported from kook station_health.py）：
 *  - 连续 DEAD_FAIL_STREAK 次失败、或 DEAD_WINDOW_SEC 窗口内累计
 *    DEAD_WINDOW_FAILS 次 → 判死；
 *  - 健康播放重置连续计数；已标记的台稳定播放 → 复活（提前解除）；
 *  - 冷却 DEAD_COOLDOWN_SEC 到期惰性自动解除；手动 clearMark 同样整行删除；
 *  - 一切公开方法不抛异常：文件损坏/不可写时降级为「无标记」。
 */
describe("StationHealthStore", () => {
  let dir: string;
  let path: string;
  let now: number;
  let store: StationHealthStore;
  const logger = pino({ level: "silent" });

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "station-health-"));
    path = join(dir, "station-health.json");
    now = 1_765_000_000;
    store = new StationHealthStore(path, logger, () => now);
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("exports the kook thresholds", () => {
    expect(DEAD_MIN_AUDIBLE_SEC).toBe(10);
    expect(SHORT_SEGMENT_STREAK).toBe(3);
    expect(DEAD_FAIL_STREAK).toBe(2);
    expect(DEAD_WINDOW_FAILS).toBe(3);
    expect(DEAD_COOLDOWN_SEC).toBe(24 * 3600);
    expect(FAIL_LOG_MAX).toBe(64);
  });

  describe("noteFailure", () => {
    it("does not mark a single sporadic failure", () => {
      expect(store.noteFailure("st-1", "流 URL 解析失败/超时")).toBe(false);
      const state = store.getState("st-1");
      expect(state.failStreak).toBe(1);
      expect(state.markedAt).toBe(0);
      expect(state.dead).toBe(false);
    });

    it("marks on the 2nd consecutive failure and keeps the reason", () => {
      store.noteFailure("st-1", "秒断：重连预算耗尽，本段仅出声 3.0s");
      now += 60;
      expect(store.noteFailure("st-1", "秒断：重连预算耗尽，本段仅出声 2.5s")).toBe(true);
      const state = store.getState("st-1");
      expect(state.failStreak).toBe(2);
      expect(state.markedAt).toBe(now);
      expect(state.markReason).toBe("秒断：重连预算耗尽，本段仅出声 2.5s");
      expect(state.dead).toBe(true);
    });

    it("marks by window count when healthy playbacks keep resetting the streak", () => {
      // 偶尔好一下又死的不稳台：连续计数每次被 noteHealthy 清零，但窗口内
      // 累计到 DEAD_WINDOW_FAILS 次仍要判死。
      for (let i = 0; i < DEAD_WINDOW_FAILS - 1; i++) {
        expect(store.noteFailure("st-1", `失败 ${i}`)).toBe(false);
        now += 120;
        expect(store.noteHealthy("st-1")).toBe(true);
        now += 3600;
      }
      // 第 3 次窗口内失败触发判死（尽管 streak 已被健康播放清零）。
      expect(store.noteFailure("st-1", "窗口内最后一次")).toBe(true);
      const state = store.getState("st-1");
      expect(state.failStreak).toBe(1);
      expect(state.failLog).toHaveLength(DEAD_WINDOW_FAILS);
      expect(state.dead).toBe(true);
    });

    it("prunes failures older than the window out of the log", () => {
      store.noteFailure("st-1", "旧失败");
      now += 25 * 3600; // 超过 24h 窗口
      store.noteFailure("st-1", "新失败");
      const state = store.getState("st-1");
      expect(state.failLog).toEqual([now]);
    });

    it("does not refresh markedAt on later failures of a marked station", () => {
      store.noteFailure("st-1", "a");
      now += 10;
      store.noteFailure("st-1", "b"); // 判死于 now
      const markedAt = store.getState("st-1").markedAt;
      now += 3600;
      store.noteFailure("st-1", "c"); // 已标记：继续计数，不刷新标记时间
      const state = store.getState("st-1");
      expect(state.markedAt).toBe(markedAt);
      expect(state.failStreak).toBe(3);
    });

    it("caps the fail log at FAIL_LOG_MAX entries", () => {
      for (let i = 0; i < FAIL_LOG_MAX + 6; i++) {
        now += 1;
        store.noteFailure("st-1", "失败");
      }
      expect(store.getState("st-1").failLog).toHaveLength(FAIL_LOG_MAX);
    });

    it("ignores empty station ids without touching the file", () => {
      expect(store.noteFailure("", "x")).toBe(false);
      expect(store.noteFailure("   ", "x")).toBe(false);
      expect(() => readFileSync(path, "utf8")).toThrow();
    });
  });

  describe("noteHealthy", () => {
    it("returns false for an unknown station and writes nothing", () => {
      expect(store.noteHealthy("st-none")).toBe(false);
      expect(() => readFileSync(path, "utf8")).toThrow();
    });

    it("resurrects a marked station by deleting its row", () => {
      store.noteFailure("st-1", "a");
      store.noteFailure("st-1", "b");
      expect(store.isDead("st-1")).toBe(true);
      now += 30;
      expect(store.noteHealthy("st-1")).toBe(true);
      expect(store.isDead("st-1")).toBe(false);
      const state = store.getState("st-1");
      expect(state.failStreak).toBe(0);
      expect(state.failLog).toEqual([]);
      expect(state.markedAt).toBe(0);
    });

    it("resets the streak of an unmarked station with failures", () => {
      store.noteFailure("st-1", "a");
      now += 30;
      expect(store.noteHealthy("st-1")).toBe(true);
      const state = store.getState("st-1");
      expect(state.failStreak).toBe(0);
      // 窗口内的失败时间戳保留（判据 B 的窗口计数不受健康播放影响）。
      expect(state.failLog).toHaveLength(1);
    });

    it("is a no-op for a station that never failed", () => {
      store.noteFailure("st-1", "a");
      store.noteHealthy("st-1"); // streak 0
      now += 30;
      expect(store.noteHealthy("st-1")).toBe(false);
    });
  });

  describe("isDead", () => {
    it("is false for unknown stations", () => {
      expect(store.isDead("st-none")).toBe(false);
    });

    it("lazy-clears an expired mark and revives the station", () => {
      store.noteFailure("st-1", "a");
      store.noteFailure("st-1", "b");
      expect(store.isDead("st-1")).toBe(true);
      now += DEAD_COOLDOWN_SEC; // 冷却刚好到期
      expect(store.isDead("st-1")).toBe(false);
      // 惰性解除连计数一起清零：台完全复活。
      expect(store.getState("st-1")).toEqual({
        stationId: "st-1",
        failStreak: 0,
        failLog: [],
        markedAt: 0,
        markReason: "",
        dead: false,
      });
      // 复活后再失败一次不应立即判死（计数已清零）。
      expect(store.noteFailure("st-1", "c")).toBe(false);
    });

    it("stays dead just inside the cooldown", () => {
      store.noteFailure("st-1", "a");
      store.noteFailure("st-1", "b");
      now += DEAD_COOLDOWN_SEC - 1;
      expect(store.isDead("st-1")).toBe(true);
    });
  });

  describe("clearMark", () => {
    it("deletes the mark and the counts", () => {
      store.noteFailure("st-1", "a");
      store.noteFailure("st-1", "b");
      expect(store.clearMark("st-1")).toBe(true);
      expect(store.isDead("st-1")).toBe(false);
      expect(store.getState("st-1").failStreak).toBe(0);
    });

    it("returns false when there is no mark to clear", () => {
      store.noteFailure("st-1", "a"); // 计数但未判死
      expect(store.clearMark("st-1")).toBe(false);
      expect(store.clearMark("st-none")).toBe(false);
      expect(store.clearMark("")).toBe(false);
    });
  });

  describe("listMarks / deadIdSet", () => {
    it("lists only active marks, lazily dropping expired ones", () => {
      store.noteFailure("st-1", "解析失败");
      store.noteFailure("st-1", "解析失败");
      store.noteFailure("st-2", "秒断"); // 只计数，未判死
      store.noteFailure("st-3", "a");
      store.noteFailure("st-3", "b");
      const marks = store.listMarks();
      expect(marks.map((m) => m.stationId).sort()).toEqual(["st-1", "st-3"]);
      expect(marks.find((m) => m.stationId === "st-1")).toMatchObject({
        markedAt: now,
        reason: "解析失败",
        failStreak: 2,
      });

      now += DEAD_COOLDOWN_SEC + 1;
      const after = store.listMarks();
      expect(after).toEqual([]);
      // 过期标记已从盘上清除。
      const onDisk = JSON.parse(readFileSync(path, "utf8")) as { stations: Record<string, unknown> };
      expect(Object.keys(onDisk.stations)).not.toContain("st-1");
      expect(Object.keys(onDisk.stations)).not.toContain("st-3");
      expect(store.deadIdSet()).toEqual(new Set());
    });

    it("deadIdSet returns the ids of active marks", () => {
      store.noteFailure("st-1", "a");
      store.noteFailure("st-1", "b");
      store.noteFailure("st-2", "a");
      store.noteFailure("st-2", "b");
      expect(store.deadIdSet()).toEqual(new Set(["st-1", "st-2"]));
    });
  });

  describe("persistence", () => {
    it("survives a restart: a fresh instance on the same path sees the marks", () => {
      store.noteFailure("st-1", "a");
      store.noteFailure("st-1", "b");
      const reopened = new StationHealthStore(path, logger, () => now);
      expect(reopened.isDead("st-1")).toBe(true);
      expect(reopened.getState("st-1").markReason).toBe("b");
    });

    it("writes the file atomically as valid JSON with a version", () => {
      store.noteFailure("st-1", "a");
      const raw = JSON.parse(readFileSync(path, "utf8")) as { version: number; stations: object };
      expect(raw.version).toBe(1);
      expect(raw.stations).toBeDefined();
    });
  });

  describe("degradation — never throws", () => {
    it("treats a corrupt file as empty and recovers on the next write", () => {
      writeFileSync(path, "{ not json !!", "utf8");
      expect(store.isDead("st-1")).toBe(false);
      expect(store.listMarks()).toEqual([]);
      expect(store.noteFailure("st-1", "a")).toBe(false);
      expect(store.noteFailure("st-1", "b")).toBe(true);
      expect(store.isDead("st-1")).toBe(true);
    });

    it("drops malformed rows on read instead of crashing", () => {
      writeFileSync(
        path,
        JSON.stringify({
          version: 1,
          stations: {
            "st-bad": "not-an-object",
            "st-null": null,
            "st-1": { failStreak: "x", failLog: "y", markedAt: null, markReason: 5 },
          },
        }),
        "utf8",
      );
      const state = store.getState("st-1");
      expect(state.failStreak).toBe(0);
      expect(state.failLog).toEqual([]);
      expect(state.markedAt).toBe(0);
      expect(state.markReason).toBe("");
    });

    it("degrades to no-mark when the file cannot be written", () => {
      // A regular file where a directory is needed → every write throws.
      writeFileSync(join(dir, "blocker"), "x", "utf8");
      const hostile = new StationHealthStore(join(dir, "blocker", "health.json"), logger, () => now);
      expect(hostile.noteFailure("st-1", "a")).toBe(false);
      expect(hostile.noteFailure("st-1", "b")).toBe(false);
      expect(hostile.isDead("st-1")).toBe(false);
      expect(hostile.noteHealthy("st-1")).toBe(false);
      expect(hostile.clearMark("st-1")).toBe(false);
      expect(hostile.listMarks()).toEqual([]);
      expect(hostile.getState("st-1")).toMatchObject({ dead: false, failStreak: 0 });
    });
  });
});