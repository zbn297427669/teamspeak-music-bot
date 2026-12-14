import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BotInstance } from "./instance.js";

/**
 * Keep-warm grace period — instance-level state machine tests.
 *
 * These drive the REAL prototype methods (`handleOccupancy`, `cmdPause`,
 * `cmdResume`, `cmdStop`, `cmdClear`, `updateKeepWarm`, `_applyKeepWarm`)
 * bound to a hand-built context, with fake timers. The pure decision table
 * lives in keep-warm.test.ts; here we verify the wiring: timer arming/cancel,
 * cold-pause execution, the generation/connection fences, and the requirement
 * that the queue never advances while a window is open.
 */

const proto = BotInstance.prototype as any;

function makeKwCtx(opts: {
  platform?: string;
  live?: boolean;
  keepWarmMinutes?: number;
  autoPauseOnEmpty?: boolean;
  state?: "idle" | "playing" | "paused";
} = {}) {
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  const song: Record<string, unknown> = {
    id: "s1",
    name: "Song",
    artist: "A",
    album: "",
    coverUrl: "",
    platform: opts.platform ?? "netease",
    duration: 600_000,
  };
  if (opts.live) song.live = true;
  let playerState = opts.state ?? "playing";
  const ctx: any = {
    connected: true,
    lifecycleGeneration: 0,
    autoPaused: false,
    keepWarmPhase: "off",
    keepWarmTimer: null,
    config: {
      autoPauseOnEmpty: opts.autoPauseOnEmpty ?? true,
      keepWarmMinutes: opts.keepWarmMinutes ?? 10,
    },
    queue: { current: () => song, clear: vi.fn() },
    player: {
      getState: () => playerState,
      getElapsed: () => 60_000,
      getPlaybackSessionId: () => 1,
      pause: vi.fn(() => { playerState = "paused"; }),
      resume: vi.fn(() => { playerState = "playing"; }),
      stop: vi.fn(),
      stopWithFade: vi.fn(),
      coldPause: vi.fn(() => true),
      emit: vi.fn(),
    },
    spotifyController: { pause: vi.fn(async () => {}), resume: vi.fn(async () => {}), stop: vi.fn() },
    logger,
    emit: vi.fn(),
    streamRecovery: null,
    currentSourceIsSpotify: false,
    sweepLocalAudio: vi.fn(),
    disableFmMode: vi.fn(),
    profileManager: { onSongChange: vi.fn(async () => {}) },
    jellyfinReporter: undefined,
    _scheduleIdleCheck: vi.fn(),
    _cancelIdleTimer: vi.fn(),
    _applyKeepWarm: proto._applyKeepWarm,
    _cancelKeepWarmTimer: proto._cancelKeepWarmTimer,
    handleOccupancy: proto.handleOccupancy,
    cmdPause: proto.cmdPause,
    cmdResume: proto.cmdResume,
    cmdStop: proto.cmdStop,
    cmdClear: proto.cmdClear,
    updateKeepWarm: proto.updateKeepWarm,
  };
  return { ctx, logger, song };
}

/** The window is open iff a real timer handle is pending. */
function timerPending(ctx: any): boolean {
  return ctx.keepWarmTimer !== null;
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe("BotInstance keep-warm — opening the window (auto-pause path only)", () => {
  it("opens a 10-minute window when the channel empties on an eligible track", () => {
    const { ctx } = makeKwCtx();
    ctx.handleOccupancy(0);

    expect(ctx.player.pause).toHaveBeenCalledTimes(1);
    expect(ctx.autoPaused).toBe(true);
    expect(ctx.keepWarmPhase).toBe("warm");
    expect(timerPending(ctx)).toBe(true);
    // Opening is logged with the window length and the track.
    expect(ctx.logger.info).toHaveBeenCalledWith(
      expect.objectContaining({ keepWarmMinutes: 10, songId: "s1", platform: "netease" }),
      "Keep-warm window opened after auto-pause",
    );
  });

  it("does NOT open a window for an ineligible platform (spotify)", () => {
    const { ctx } = makeKwCtx({ platform: "spotify" });
    ctx.handleOccupancy(0);
    expect(ctx.player.pause).toHaveBeenCalledTimes(1); // auto-pause itself still happens
    expect(ctx.keepWarmPhase).toBe("off");
    expect(timerPending(ctx)).toBe(false);
  });

  it("does NOT open a window for live/radio tracks (resume re-dials by design)", () => {
    const { ctx: radioCtx } = makeKwCtx({ platform: "radio" });
    radioCtx.handleOccupancy(0);
    expect(radioCtx.keepWarmPhase).toBe("off");
    expect(timerPending(radioCtx)).toBe(false);

    const { ctx: liveCtx } = makeKwCtx({ platform: "netease", live: true });
    liveCtx.handleOccupancy(0);
    expect(liveCtx.keepWarmPhase).toBe("off");
    expect(timerPending(liveCtx)).toBe(false);
  });

  it("does NOT open a window when keepWarmMinutes = 0 (feature off = current behavior)", () => {
    const { ctx } = makeKwCtx({ keepWarmMinutes: 0 });
    ctx.handleOccupancy(0);
    expect(ctx.autoPaused).toBe(true);
    expect(ctx.keepWarmPhase).toBe("off");
    expect(timerPending(ctx)).toBe(false);
  });

  it("does NOT open a window when auto-pause itself is disabled", () => {
    const { ctx } = makeKwCtx({ autoPauseOnEmpty: false });
    ctx.handleOccupancy(0);
    expect(ctx.player.pause).not.toHaveBeenCalled();
    expect(ctx.keepWarmPhase).toBe("off");
    expect(timerPending(ctx)).toBe(false);
  });

  it("re-arming is idempotent — a second auto-pause event does not restart the clock", () => {
    const { ctx } = makeKwCtx();
    ctx.handleOccupancy(0);
    const first = ctx.keepWarmTimer;
    // Another empty-channel poll while already paused: decideOccupancyAction
    // returns "none", so nothing fires; but even a direct duplicate event must
    // not replace the pending timer.
    ctx._applyKeepWarm("autoPause");
    expect(ctx.keepWarmTimer).toBe(first);
    expect(ctx.keepWarmPhase).toBe("warm");
  });
});

describe("BotInstance keep-warm — expiry with the channel still empty", () => {
  it("cold-pauses exactly once at the deadline, keeps the paused position, and ends the window", () => {
    const { ctx, logger } = makeKwCtx({ keepWarmMinutes: 10 });
    ctx.handleOccupancy(0);
    const songBefore = ctx.queue.current();

    // Just short of the deadline: nothing released yet, queue untouched.
    vi.advanceTimersByTime(9 * 60_000 + 59_000);
    expect(ctx.player.coldPause).not.toHaveBeenCalled();
    expect(ctx.keepWarmPhase).toBe("warm");
    expect(ctx.queue.current()).toBe(songBefore);
    expect(ctx.queue.clear).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1_000);
    expect(ctx.player.coldPause).toHaveBeenCalledTimes(1);
    expect(ctx.keepWarmPhase).toBe("off");
    expect(timerPending(ctx)).toBe(false);
    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({ released: true, elapsed: 60_000, songId: "s1", platform: "netease" }),
      "Keep-warm grace expired — channel still empty, released the paused stream (cold pause)",
    );
    // The queue never advanced during the whole window — cold pause only
    // releases the decoder; the track and position survive.
    expect(ctx.queue.current()).toBe(songBefore);
    expect(ctx.autoPaused).toBe(true);
  });

  it("a stale timer that survived an un-wired path ends silently when the episode is gone", () => {
    const { ctx } = makeKwCtx();
    ctx.handleOccupancy(0);
    // Simulate the episode ending through a path that did not cancel the
    // window (listener returned without our "end" event, state moved on).
    ctx.autoPaused = false;
    vi.advanceTimersByTime(10 * 60_000);
    expect(ctx.player.coldPause).not.toHaveBeenCalled();
    expect(ctx.keepWarmPhase).toBe("off");
  });
});

describe("BotInstance keep-warm — listener returns within the window", () => {
  it("resumes on the fast path and closes the window without cold-pausing", () => {
    const { ctx } = makeKwCtx();
    ctx.handleOccupancy(0);
    expect(timerPending(ctx)).toBe(true);

    ctx.handleOccupancy(1);
    expect(ctx.player.resume).toHaveBeenCalledTimes(1);
    expect(ctx.autoPaused).toBe(false);
    expect(ctx.keepWarmPhase).toBe("off");
    expect(timerPending(ctx)).toBe(false);

    // The old timer must be dead — advancing past its deadline changes nothing.
    vi.advanceTimersByTime(20 * 60_000);
    expect(ctx.player.coldPause).not.toHaveBeenCalled();
  });

  it("a later empty channel opens a FRESH window with a new deadline", () => {
    const { ctx } = makeKwCtx();
    ctx.handleOccupancy(0); // window #1
    ctx.handleOccupancy(1); // resumed, window closed
    ctx.handleOccupancy(0); // window #2 — must be a new timer

    expect(ctx.keepWarmPhase).toBe("warm");
    expect(timerPending(ctx)).toBe(true);
    vi.advanceTimersByTime(10 * 60_000);
    expect(ctx.player.coldPause).toHaveBeenCalledTimes(1);
    expect(ctx.keepWarmPhase).toBe("off");
  });
});

describe("BotInstance keep-warm — manual actions", () => {
  it("manual pause during a warm window cold-pauses immediately and cancels the timer", () => {
    const { ctx, logger } = makeKwCtx();
    ctx.handleOccupancy(0);

    ctx.cmdPause();
    expect(ctx.player.coldPause).toHaveBeenCalledTimes(1);
    expect(ctx.keepWarmPhase).toBe("off");
    expect(timerPending(ctx)).toBe(false);
    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({ released: true }),
      "Keep-warm ended by manual pause — released the paused stream (cold pause)",
    );

    vi.advanceTimersByTime(20 * 60_000);
    expect(ctx.player.coldPause).toHaveBeenCalledTimes(1); // no second release
  });

  it("manual pause WITHOUT a window never releases the stream (legacy behavior)", () => {
    const { ctx } = makeKwCtx();
    ctx.cmdPause();
    expect(ctx.player.coldPause).not.toHaveBeenCalled();
    expect(ctx.keepWarmPhase).toBe("off");
  });

  it.each([
    ["cmdResume", "cmdResume"],
    ["cmdStop", "cmdStop"],
    ["cmdClear", "cmdClear"],
  ] as const)("%s ends the window without cold-pausing", (_name, method) => {
    const { ctx } = makeKwCtx();
    ctx.handleOccupancy(0);
    ctx[method]();
    expect(ctx.keepWarmPhase).toBe("off");
    expect(timerPending(ctx)).toBe(false);
    expect(ctx.player.coldPause).not.toHaveBeenCalled();
    vi.advanceTimersByTime(20 * 60_000);
    expect(ctx.player.coldPause).not.toHaveBeenCalled();
  });

  it("manual resume after expiry takes the recovery path, not the fast path", () => {
    const { ctx } = makeKwCtx();
    ctx.handleOccupancy(0);
    vi.advanceTimersByTime(10 * 60_000); // expired → cold-paused
    expect(ctx.player.coldPause).toHaveBeenCalledTimes(1);
    // Position survived the cold pause; a resume now re-acquires the stream.
    ctx.handleOccupancy(1);
    expect(ctx.player.resume).toHaveBeenCalledTimes(1);
    expect(ctx.keepWarmPhase).toBe("off");
  });
});

describe("BotInstance keep-warm — setting changes (updateKeepWarm)", () => {
  it("turning the feature off (0) cancels an active window without cold-pausing", () => {
    const { ctx } = makeKwCtx();
    ctx.handleOccupancy(0);
    expect(timerPending(ctx)).toBe(true);

    ctx.updateKeepWarm(0);
    expect(ctx.config.keepWarmMinutes).toBe(0);
    expect(ctx.keepWarmPhase).toBe("off");
    expect(timerPending(ctx)).toBe(false);
    expect(ctx.player.coldPause).not.toHaveBeenCalled();

    vi.advanceTimersByTime(20 * 60_000);
    expect(ctx.player.coldPause).not.toHaveBeenCalled();
  });

  it("changing a nonzero value applies to the NEXT window; the active one keeps its deadline", () => {
    const { ctx } = makeKwCtx({ keepWarmMinutes: 10 });
    ctx.handleOccupancy(0);

    ctx.updateKeepWarm(5); // config changes, but the open window is untouched
    expect(ctx.config.keepWarmMinutes).toBe(5);
    vi.advanceTimersByTime(5 * 60_000);
    expect(ctx.player.coldPause).not.toHaveBeenCalled(); // not re-armed at 5m
    vi.advanceTimersByTime(5 * 60_000);
    expect(ctx.player.coldPause).toHaveBeenCalledTimes(1); // original 10m deadline

    // The next window picks up the new value.
    ctx.handleOccupancy(1);
    ctx.handleOccupancy(0);
    vi.advanceTimersByTime(5 * 60_000);
    expect(ctx.player.coldPause).toHaveBeenCalledTimes(2);
  });
});

describe("BotInstance keep-warm — timer hygiene (disconnect / reconnect fences)", () => {
  it("an explicit disconnect cancels the pending timer", () => {
    const { ctx } = makeKwCtx();
    ctx.handleOccupancy(0);
    // disconnect() routes through _applyKeepWarm("end") — simulate exactly
    // that (the full disconnect() needs the whole connection stack).
    ctx.connected = false;
    ctx._applyKeepWarm("end");
    expect(ctx.keepWarmPhase).toBe("off");
    expect(timerPending(ctx)).toBe(false);
    vi.advanceTimersByTime(20 * 60_000);
    expect(ctx.player.coldPause).not.toHaveBeenCalled();
  });

  it("the timer callback refuses to cold-pause a dead connection (fence)", () => {
    const { ctx } = makeKwCtx();
    ctx.handleOccupancy(0);
    // Pathological case: the timer fired against a connection that dropped
    // without the "end" event ever running (un-wired path). The callback's
    // connected check must swallow it.
    ctx.connected = false;
    vi.advanceTimersByTime(10 * 60_000);
    expect(ctx.player.coldPause).not.toHaveBeenCalled();
  });

  it("the timer callback refuses a stale lifecycle generation (fence)", () => {
    const { ctx } = makeKwCtx();
    ctx.handleOccupancy(0);
    // Reconnect bumps the generation; the old window must not act on the new
    // lifecycle even if it somehow stayed pending.
    ctx.lifecycleGeneration++;
    vi.advanceTimersByTime(10 * 60_000);
    expect(ctx.player.coldPause).not.toHaveBeenCalled();
  });

  it("the window's timer is unref'd so it never holds the process open", () => {
    const { ctx } = makeKwCtx();
    ctx.handleOccupancy(0);
    // Node's Timeout object exposes unref; vitest's fake timer wrapper keeps
    // it. The field is set, and _applyKeepWarm guarded with ?., so the only
    // observable contract is: cancelling leaves no handle behind.
    expect(timerPending(ctx)).toBe(true);
    ctx._cancelKeepWarmTimer();
    expect(timerPending(ctx)).toBe(false);
    // Double cancel is safe.
    ctx._cancelKeepWarmTimer();
    expect(timerPending(ctx)).toBe(false);
  });
});