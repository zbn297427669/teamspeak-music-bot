/**
 * Keep-warm grace period (保温宽限期) decision layer.
 *
 * Background: when the channel empties, `autoPauseOnEmpty` pauses playback but
 * keeps the whole upstream pipeline intact — the ffmpeg decoder stays alive
 * with its stdout backpressured at the buffer high-water mark, so the paused
 * position survives in `pcmBuffer` and a returning listener resumes on the
 * fast path (~72ms measured on a healthy connection; see
 * scripts/repro-resume-latency.ts scenario "baseline"). The catch: a stalled
 * connection is exactly what CDNs reap — once the upstream severs, the resume
 * degrades to the stream-recovery path (fresh URL + re-position, seconds).
 *
 * The keep-warm window makes that trade-off explicit and time-boxed:
 *  - While a window is open (phase "warm") the auto-paused stream is left
 *    completely intact — nothing may tear it down, and the queue must not
 *    advance (the player stays "paused", which is what gates every end-of-
 *    stream detection in AudioPlayer).
 *  - When the window expires with the channel still empty, the stream is
 *    COLD-PAUSED: `AudioPlayer.coldPause()` releases the decoder process and
 *    its upstream connection, keeping only the paused position. A later
 *    resume then goes through the documented recovery path — the same cost as
 *    today's "CDN reaped the connection" case, but paid deliberately at a
 *    known time instead of by a zombie process lingering indefinitely.
 *
 * Scope limits (all deliberate):
 *  - Only the AUTO-pause path opens a window (`autoPaused`). A manual pause
 *    never keeps warm — the user asked to stop, and the legacy behavior stands.
 *  - Only tracks with a stream-recovery path are eligible: the window's
 *    promise ("resume is fast, or the stream is cleanly released at expiry")
 *    is only meaningful when resumeInterruptedStream() can re-acquire the
 *    track. That is exactly BotInstance.RESUMABLE_PLATFORMS — keep the two
 *    lists in sync. Live radio is excluded on purpose: its resume RE-DIALS by
 *    design (buffered audio is stale by definition), so keeping a radio
 *    connection warm buys nothing and would burn bandwidth for 10 minutes;
 *    Spotify/Jellyfin/local/YouTube are excluded because they have no recovery
 *    path (a cold pause could not be resumed in place).
 */

/** The two states of the keep-warm state machine. */
export type KeepWarmPhase = "off" | "warm";

/**
 * Platforms whose interrupted stream can be re-fetched and re-positioned by
 * `BotInstance.resumeInterruptedStream()`. Mirrors RESUMABLE_PLATFORMS there.
 */
export const KEEP_WARM_PLATFORMS: readonly string[] = ["netease", "qq", "bilibili", "kugou"];

/** Events the keep-warm state machine reacts to. */
export type KeepWarmEvent =
  /** The channel emptied and auto-pause just fired on the current track. */
  | "autoPause"
  /** The auto-paused episode ended without a cold pause: a listener returned
   *  and playback resumed, or the user took over (resume / new track /
   *  skip / stop / clear), or the lifecycle ended (disconnect, connect,
   *  auto-pause disabled, keep-warm setting turned off). */
  | "end"
  /** The user paused BY HAND while a window was open: the episode ends
   *  immediately as a cold pause (requirement: 立即按冷暂停处理并结束保温). */
  | "manualPause"
  /** The grace timer fired. */
  | "graceExpiry";

export interface KeepWarmContext {
  /** Current phase. Hand-built test contexts may leave it undefined; anything
   *  other than "warm" is treated as "off". */
  phase: KeepWarmPhase | undefined;
  /** The keepWarmMinutes setting is active (> 0, finite). */
  enabled: boolean;
  /** The current track has a stream-recovery path (see KEEP_WARM_PLATFORMS). */
  eligible: boolean;
  /** Only consulted for "graceExpiry": is the auto-paused episode still the
   *  live world state (connected, still autoPaused, player still paused)?
   *  Defaults to true. */
  episodeStillActive?: boolean;
}

export interface KeepWarmTransition {
  /** Phase after the transition. */
  phase: KeepWarmPhase;
  /** Release the decoder + upstream connection right now (cold pause). */
  coldPause: boolean;
  /** (Re-)arm the grace timer — always disarms any pending timer first, so
   *  windows can never stack. */
  armTimer: boolean;
  /** Disarm a pending grace timer. */
  cancelTimer: boolean;
}

/** Whether the keep-warm feature is active for the given setting value. */
export function isKeepWarmEnabled(minutes: number | undefined | null): boolean {
  return typeof minutes === "number" && Number.isFinite(minutes) && minutes > 0;
}

/**
 * Whether an auto-paused track may keep warm: a VOD track (not live) from a
 * platform with a stream-recovery path. `live` is the song-level check
 * (`song.live === true || song.platform === "radio"`); "radio" is not in
 * KEEP_WARM_PLATFORMS anyway, so the flag only matters for exotic rows.
 */
export function isKeepWarmEligible(platform: string | undefined | null, live: boolean): boolean {
  if (live) return false;
  return typeof platform === "string" && KEEP_WARM_PLATFORMS.includes(platform);
}

/**
 * The keep-warm state machine. Pure: the caller executes the transition's
 * effects (arm/cancel the timer, cold-pause the player, log).
 *
 *  - autoPause:     open a window (phase "warm" + arm) when the feature is
 *                   enabled and the track is eligible; otherwise no change.
 *                   Re-arming is idempotent — a stale timer is always replaced.
 *  - end:           force phase "off" and cancel the timer; never cold-pauses
 *                   (the stream is resumed, replaced or stopped by the caller).
 *  - manualPause:   a user pause while warm cold-pauses immediately and ends
 *                   the window; while off it is a no-op (manual pauses never
 *                   release the stream — requirement 2).
 *  - graceExpiry:   while warm AND the episode is still live, cold-pause and
 *                   end the window; a stale episode just ends it silently.
 */
export function nextKeepWarm(event: KeepWarmEvent, ctx: KeepWarmContext): KeepWarmTransition {
  const warm = ctx.phase === "warm";
  switch (event) {
    case "autoPause": {
      if (!ctx.enabled || !ctx.eligible || warm) {
        // Disabled / ineligible / already warm: leave everything as-is.
        return { phase: ctx.phase ?? "off", coldPause: false, armTimer: false, cancelTimer: false };
      }
      return { phase: "warm", coldPause: false, armTimer: true, cancelTimer: true };
    }
    case "end": {
      if (!warm) return { phase: "off", coldPause: false, armTimer: false, cancelTimer: false };
      return { phase: "off", coldPause: false, armTimer: false, cancelTimer: true };
    }
    case "manualPause": {
      if (!warm) return { phase: ctx.phase ?? "off", coldPause: false, armTimer: false, cancelTimer: false };
      return { phase: "off", coldPause: true, armTimer: false, cancelTimer: true };
    }
    case "graceExpiry": {
      if (!warm) return { phase: ctx.phase ?? "off", coldPause: false, armTimer: false, cancelTimer: false };
      if (ctx.episodeStillActive === false) {
        // The episode ended through a path that did not cancel the window
        // (defensive): end it without releasing anything.
        return { phase: "off", coldPause: false, armTimer: false, cancelTimer: false };
      }
      return { phase: "off", coldPause: true, armTimer: false, cancelTimer: false };
    }
  }
}