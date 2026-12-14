import { describe, expect, it } from "vitest";
import {
  isKeepWarmEligible,
  isKeepWarmEnabled,
  KEEP_WARM_PLATFORMS,
  nextKeepWarm,
  type KeepWarmContext,
  type KeepWarmEvent,
  type KeepWarmPhase,
} from "./keep-warm.js";

// ---------------------------------------------------------------------------
// isKeepWarmEnabled — the setting is active only for a positive finite number.
// ---------------------------------------------------------------------------
describe("isKeepWarmEnabled", () => {
  it.each([1, 0.5, 10, 60, 1440])("treats %s minutes as enabled", (m) => {
    expect(isKeepWarmEnabled(m)).toBe(true);
  });

  it("treats 0 as off (feature disabled, current behavior)", () => {
    expect(isKeepWarmEnabled(0)).toBe(false);
  });

  it.each([undefined, null, NaN, Infinity, -Infinity, -1, -0.5])("treats %s as off", (m) => {
    expect(isKeepWarmEnabled(m as number)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// isKeepWarmEligible — only VOD tracks with a stream-recovery path.
// ---------------------------------------------------------------------------
describe("isKeepWarmEligible", () => {
  it.each(KEEP_WARM_PLATFORMS)("allows %s when not live", (platform) => {
    expect(isKeepWarmEligible(platform, false)).toBe(true);
  });

  it("rejects every live track, even on an eligible platform (radio re-dials by design)", () => {
    for (const platform of KEEP_WARM_PLATFORMS) {
      expect(isKeepWarmEligible(platform, true)).toBe(false);
    }
  });

  it.each(["spotify", "jellyfin", "local", "youtube", "radio"])("rejects %s (no recovery path)", (platform) => {
    expect(isKeepWarmEligible(platform, false)).toBe(false);
  });

  it.each([undefined, null, ""])("rejects missing platform (%s)", (platform) => {
    expect(isKeepWarmEligible(platform as string, false)).toBe(false);
  });

  it("matches BotInstance.RESUMABLE_PLATFORMS exactly", async () => {
    const { BotInstance } = await import("./instance.js");
    const resumable = (BotInstance as unknown as { RESUMABLE_PLATFORMS: readonly string[] })
      .RESUMABLE_PLATFORMS;
    expect([...KEEP_WARM_PLATFORMS].sort()).toEqual([...resumable].sort());
  });
});

// ---------------------------------------------------------------------------
// nextKeepWarm — the state machine: open / expire / cancel / manualPause.
// ---------------------------------------------------------------------------
describe("nextKeepWarm", () => {
  function ctx(overrides: Partial<KeepWarmContext> = {}): KeepWarmContext {
    return { phase: "off", enabled: true, eligible: true, ...overrides };
  }

  describe("autoPause (open)", () => {
    it("opens a window and arms the timer when enabled + eligible", () => {
      expect(nextKeepWarm("autoPause", ctx())).toEqual({
        phase: "warm",
        coldPause: false,
        armTimer: true,
        cancelTimer: true, // a stale timer is always replaced — windows never stack
      });
    });

    it("stays off when the feature is disabled (keepWarmMinutes = 0)", () => {
      expect(nextKeepWarm("autoPause", ctx({ enabled: false }))).toEqual({
        phase: "off",
        coldPause: false,
        armTimer: false,
        cancelTimer: false,
      });
    });

    it("stays off for an ineligible track (live / spotify / jellyfin / unknown)", () => {
      expect(nextKeepWarm("autoPause", ctx({ eligible: false }))).toEqual({
        phase: "off",
        coldPause: false,
        armTimer: false,
        cancelTimer: false,
      });
    });

    it("is idempotent while already warm — re-opening does not restart the clock", () => {
      const t = nextKeepWarm("autoPause", ctx({ phase: "warm" }));
      expect(t.phase).toBe("warm");
      expect(t.armTimer).toBe(false);
      expect(t.cancelTimer).toBe(false);
      expect(t.coldPause).toBe(false);
    });

    it("tolerates an undefined phase (hand-built contexts)", () => {
      expect(nextKeepWarm("autoPause", ctx({ phase: undefined })).phase).toBe("warm");
      expect(nextKeepWarm("end", ctx({ phase: undefined })).phase).toBe("off");
    });
  });

  describe("end (cancel)", () => {
    it("closes a warm window and cancels the timer without cold-pausing", () => {
      expect(nextKeepWarm("end", ctx({ phase: "warm" }))).toEqual({
        phase: "off",
        coldPause: false,
        armTimer: false,
        cancelTimer: true,
      });
    });

    it("is a no-op while already off", () => {
      expect(nextKeepWarm("end", ctx())).toEqual({
        phase: "off",
        coldPause: false,
        armTimer: false,
        cancelTimer: false,
      });
    });
  });

  describe("manualPause", () => {
    it("cold-pauses immediately and ends the window when warm", () => {
      expect(nextKeepWarm("manualPause", ctx({ phase: "warm" }))).toEqual({
        phase: "off",
        coldPause: true,
        armTimer: false,
        cancelTimer: true,
      });
    });

    it("never releases the stream for a manual pause while off (requirement: manual pause unchanged)", () => {
      expect(nextKeepWarm("manualPause", ctx())).toEqual({
        phase: "off",
        coldPause: false,
        armTimer: false,
        cancelTimer: false,
      });
    });
  });

  describe("graceExpiry (expire)", () => {
    it("cold-pauses and ends the window when the episode is still live", () => {
      expect(nextKeepWarm("graceExpiry", ctx({ phase: "warm" }))).toEqual({
        phase: "off",
        coldPause: true,
        armTimer: false,
        cancelTimer: false, // the timer already fired; nothing to disarm
      });
      expect(
        nextKeepWarm("graceExpiry", ctx({ phase: "warm", episodeStillActive: true })),
      ).toMatchObject({ phase: "off", coldPause: true });
    });

    it("ends a stale window silently when the episode is gone (defensive)", () => {
      expect(
        nextKeepWarm("graceExpiry", ctx({ phase: "warm", episodeStillActive: false })),
      ).toEqual({ phase: "off", coldPause: false, armTimer: false, cancelTimer: false });
    });

    it("is a no-op while off (a stale timer must not release a newer episode)", () => {
      expect(nextKeepWarm("graceExpiry", ctx())).toEqual({
        phase: "off",
        coldPause: false,
        armTimer: false,
        cancelTimer: false,
      });
    });
  });

  // Full lifecycle walk: open → (listener returns → end) is the happy path;
  // open → expire is the release path; open → manualPause is the takeover path.
  it("supports the full open/expire/cancel lifecycles", () => {
    const phases: KeepWarmPhase[] = [];
    let phase: KeepWarmPhase | undefined = "off";
    const run = (event: KeepWarmEvent, extra: Partial<KeepWarmContext> = {}) => {
      const t = nextKeepWarm(event, ctx({ phase, ...extra }));
      phase = t.phase;
      phases.push(t.phase);
      return t;
    };

    // Happy path: auto-pause opens, listener returns, window closes warm.
    expect(run("autoPause")).toMatchObject({ phase: "warm", armTimer: true });
    expect(run("end")).toMatchObject({ phase: "off", cancelTimer: true });

    // Release path: auto-pause opens, nobody returns, expiry cold-pauses once.
    expect(run("autoPause")).toMatchObject({ phase: "warm", armTimer: true });
    expect(run("graceExpiry")).toMatchObject({ phase: "off", coldPause: true });
    // A second expiry (duplicate/stale timer) changes nothing.
    expect(run("graceExpiry")).toMatchObject({ phase: "off", coldPause: false });

    // Takeover path: auto-pause opens, user pauses by hand → immediate cold pause.
    expect(run("autoPause")).toMatchObject({ phase: "warm", armTimer: true });
    expect(run("manualPause")).toMatchObject({ phase: "off", coldPause: true, cancelTimer: true });

    expect(phases).toEqual(["warm", "off", "warm", "off", "off", "warm", "off"]);
  });
});