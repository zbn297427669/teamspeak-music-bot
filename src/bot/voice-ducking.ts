import opusModule from "@discordjs/opus";
import {
  DEFAULT_VOICE_DUCKING,
  VOICE_DUCKING_RANGES,
} from "../data/config.js";
import { CODEC_OPUS_MUSIC, CODEC_OPUS_VOICE } from "../ts-protocol/voice.js";

const { OpusEncoder } = opusModule;

export interface VoiceDuckingSettings {
  enabled: boolean;
  volumePercent: number;
  /**
   * Minimum speech energy (dBFS, negative) for a voice frame to count as
   * "someone is talking". Optional so configs and harnesses written before
   * the threshold existed keep working; missing values normalize to
   * DEFAULT_VOICE_DUCKING.thresholdDbfs.
   */
  thresholdDbfs?: number;
  /**
   * How long above-threshold audio must persist (ms) before ducking starts,
   * so momentary noises (bumped mic, keyboard click) do not duck the music.
   * Optional; missing values normalize to DEFAULT_VOICE_DUCKING.confirmMs.
   * 0 restores the legacy instant attack.
   */
  confirmMs?: number;
}

/** One incoming voice packet as seen by the ducking controller. `data` is the
 * encoded frame — an empty payload is the speaker's end-of-speech marker, not
 * a frame to decode. `codec` is the Codec-table id of the frame's encoding
 * (4/5 = Opus; anything else cannot be decoded for level measurement). */
export interface VoicePacketInfo {
  data: Uint8Array;
  codec: number;
}

export interface VoiceDuckingGainTarget {
  setDuckingGain(gain: number, rampMs?: number): void;
}

export interface VoiceDuckingTiming {
  attackMs: number;
  holdMs: number;
  releaseMs: number;
}

export const DEFAULT_VOICE_DUCKING_TIMING: Readonly<VoiceDuckingTiming> = {
  attackMs: 50,
  holdMs: 700,
  releaseMs: 500,
};

interface VoiceDuckingControllerOptions {
  timing?: Partial<VoiceDuckingTiming>;
  now?: () => number;
  /** @internal Test seam building the per-client opus decoder. Returns null
   * for codecs it cannot decode (the legacy speex/celt fallback). Defaults to
   * a real @discordjs/opus decoder at 48 kHz mono. */
  decoderFactory?: (codec: number) => OpusFrameDecoder | null;
}

/** Minimal decoder surface used for level measurement. @discordjs/opus's
 * OpusEncoder satisfies it structurally. */
export interface OpusFrameDecoder {
  decode(frame: Uint8Array): Buffer;
}

/** Full-scale amplitude of the 16-bit PCM the decoder produces. */
const PCM_FULL_SCALE = 32_768;

/** Opus frames are decoded at 48 kHz mono: Opus is 48 kHz native (no extra
 * resampling), mono halves the CPU, and RMS level does not need stereo
 * separation. */
const LEVEL_DECODE_SAMPLE_RATE = 48_000;
const LEVEL_DECODE_CHANNELS = 1;

function createLevelDecoder(codec: number): OpusFrameDecoder | null {
  // Speex / CELT / unknown codec ids cannot be decoded here. Returning null
  // makes the caller fall back to "count the packet as speech" — the packet
  // is never dropped and never raises an error.
  if (codec !== CODEC_OPUS_VOICE && codec !== CODEC_OPUS_MUSIC) return null;
  return new OpusEncoder(LEVEL_DECODE_SAMPLE_RATE, LEVEL_DECODE_CHANNELS);
}

/**
 * RMS level of 16-bit little-endian PCM in dBFS relative to full scale.
 * Pure silence reads -Infinity, which never meets a finite threshold —
 * exactly what a voice-activity gate wants.
 */
export function pcmLevelDbfs(pcm: Buffer): number {
  const samples = pcm.length >> 1;
  if (samples === 0) return Number.NEGATIVE_INFINITY;
  let sumSquares = 0;
  for (let i = 0; i + 1 < pcm.length; i += 2) {
    const sample = pcm.readInt16LE(i);
    sumSquares += sample * sample;
  }
  const rms = Math.sqrt(sumSquares / samples);
  if (rms === 0) return Number.NEGATIVE_INFINITY;
  return 20 * Math.log10(rms / PCM_FULL_SCALE);
}

function nonNegativeFinite(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.max(0, value)
    : fallback;
}

function clampToRange(value: number | undefined, min: number, max: number, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.max(min, Math.min(max, value))
    : fallback;
}

/** Settings after normalizeSettings(): every field present and in range. */
type NormalizedVoiceDuckingSettings = Required<VoiceDuckingSettings>;

function normalizeSettings(settings: VoiceDuckingSettings): NormalizedVoiceDuckingSettings {
  return {
    enabled: settings.enabled === true,
    volumePercent:
      typeof settings.volumePercent === "number" && Number.isFinite(settings.volumePercent)
        ? Math.max(0, Math.min(100, settings.volumePercent))
        : 30,
    thresholdDbfs: clampToRange(
      settings.thresholdDbfs,
      VOICE_DUCKING_RANGES.thresholdDbfs.min,
      VOICE_DUCKING_RANGES.thresholdDbfs.max,
      DEFAULT_VOICE_DUCKING.thresholdDbfs,
    ),
    confirmMs: clampToRange(
      settings.confirmMs,
      VOICE_DUCKING_RANGES.confirmMs.min,
      VOICE_DUCKING_RANGES.confirmMs.max,
      DEFAULT_VOICE_DUCKING.confirmMs,
    ),
  };
}

/** Per-client cached opus decoder. `decoder` stays null for codecs the
 * factory cannot decode, so repeated packets do not re-invoke the factory. */
interface CachedDecoder {
  codec: number;
  decoder: OpusFrameDecoder | null;
}

/**
 * Converts the stream of incoming TeamSpeak voice packets into a stable
 * ducking envelope. TeamSpeak's full-client protocol exposes voice packets,
 * but not an explicit "stopped talking" event, so a speaker remains active
 * for a short hold period after their most recent packet.
 *
 * Only one timeout is live at a time. Repeated ~20 ms voice packets update a
 * deadline in the map instead of constantly destroying/recreating timers.
 *
 * Since the trigger-threshold change, packets are classified before they can
 * duck anything:
 *  - an empty payload is the speaker's end-of-speech marker; it removes the
 *    speaker immediately instead of refreshing the hold (release arrives with
 *    the normal releaseMs ramp; a missed marker still falls back to holdMs);
 *  - an Opus frame is decoded and measured (RMS → dBFS). Frames below
 *    `thresholdDbfs` are background noise: they neither duck nor extend the
 *    hold, and they break any pending confirmation streak;
 *  - loud frames must persist for `confirmMs` (consecutive above-threshold
 *    packets) before the attack fires, so a single transient noise does not
 *    duck the music. The confirmation window only delays the attack — the
 *    hold/release sweep below is untouched;
 *  - frames on codecs that cannot be decoded (speex/celt) or that fail to
 *    decode fall back to the historical behaviour: counted as speech.
 *
 * A call without a packet (`handleVoiceActivity(clientId)`) keeps the
 * historical unconditional behaviour — every packet ducks at once. It exists
 * for callers and tests that have no payload to classify.
 */
export class VoiceDuckingController {
  private settings: NormalizedVoiceDuckingSettings;
  private readonly timing: VoiceDuckingTiming;
  private readonly now: () => number;
  private readonly decoderFactory: (codec: number) => OpusFrameDecoder | null;
  private readonly activeUntil = new Map<number, number>();
  /** Start of each speaker's current consecutive above-threshold streak. */
  private readonly loudSince = new Map<number, number>();
  private readonly decoders = new Map<number, CachedDecoder>();
  private expiryTimer: ReturnType<typeof setTimeout> | null = null;
  private timerDueAt = Number.POSITIVE_INFINITY;
  private timerGeneration = 0;
  private ducking = false;

  constructor(
    private readonly target: VoiceDuckingGainTarget,
    initialSettings: VoiceDuckingSettings,
    options: VoiceDuckingControllerOptions = {},
  ) {
    this.settings = normalizeSettings(initialSettings);
    this.timing = {
      attackMs: nonNegativeFinite(options.timing?.attackMs, DEFAULT_VOICE_DUCKING_TIMING.attackMs),
      holdMs: nonNegativeFinite(options.timing?.holdMs, DEFAULT_VOICE_DUCKING_TIMING.holdMs),
      releaseMs: nonNegativeFinite(options.timing?.releaseMs, DEFAULT_VOICE_DUCKING_TIMING.releaseMs),
    };
    this.now = options.now ?? (() => performance.now());
    this.decoderFactory = options.decoderFactory ?? createLevelDecoder;
  }

  handleVoiceActivity(clientId: number, packet?: VoicePacketInfo): void {
    if (!this.settings.enabled || !Number.isInteger(clientId) || clientId <= 0) return;

    const now = this.now();

    if (!packet) {
      // Historical behaviour: unconditional activity, immediate attack.
      this.activeUntil.set(clientId, now + this.timing.holdMs);
      if (!this.ducking) {
        this.ducking = true;
        this.target.setDuckingGain(this.settings.volumePercent / 100, this.timing.attackMs);
      }
      this.scheduleNextSweep(now);
      return;
    }

    if (packet.data.length === 0) {
      // End-of-speech marker. The speaker says they stopped, so drop their
      // pending activity now instead of holding for holdMs after the last
      // audible packet; a marker lost on the wire still expires via the
      // holdMs sweep.
      this.removeSpeaker(clientId);
      return;
    }

    const levelDbfs = this.measureLevel(clientId, packet);
    if (levelDbfs !== null && levelDbfs < this.settings.thresholdDbfs) {
      // Below the threshold: background noise, not speech. It must not duck,
      // must not extend the hold, and breaks the confirmation streak so a
      // later burst has to prove itself again.
      this.loudSince.delete(clientId);
      return;
    }

    // Loud frame — or one that could not be decoded (fail open to the
    // historical "count it as speech" behaviour rather than blinding the
    // detector on a corrupt frame).
    this.activeUntil.set(clientId, now + this.timing.holdMs);
    const streakStart = this.loudSince.get(clientId);
    let confirmed: boolean;
    if (streakStart === undefined) {
      this.loudSince.set(clientId, now);
      confirmed = this.settings.confirmMs <= 0;
    } else {
      confirmed = now - streakStart >= this.settings.confirmMs;
    }
    if (confirmed && !this.ducking) {
      this.ducking = true;
      this.target.setDuckingGain(this.settings.volumePercent / 100, this.timing.attackMs);
    }
    this.scheduleNextSweep(now);
  }

  /** Decoded RMS level of the packet in dBFS, or null when the frame cannot
   * be measured (non-opus codec, decoder failure, corrupt frame). */
  private measureLevel(clientId: number, packet: VoicePacketInfo): number | null {
    const decoder = this.decoderFor(clientId, packet.codec);
    if (!decoder) return null;
    try {
      return pcmLevelDbfs(decoder.decode(Buffer.from(packet.data)));
    } catch {
      return null;
    }
  }

  /** One decoder per client, reused across packets and rebuilt only when the
   * codec changes or the client leaves. */
  private decoderFor(clientId: number, codec: number): OpusFrameDecoder | null {
    const cached = this.decoders.get(clientId);
    if (cached && cached.codec === codec) return cached.decoder;
    let decoder: OpusFrameDecoder | null = null;
    try {
      decoder = this.decoderFactory(codec);
    } catch {
      decoder = null;
    }
    this.decoders.set(clientId, { codec, decoder });
    return decoder;
  }

  private dropDecoder(clientId: number): void {
    this.decoders.delete(clientId);
  }

  removeSpeaker(clientId: number): void {
    this.loudSince.delete(clientId);
    this.dropDecoder(clientId);
    if (!this.activeUntil.delete(clientId)) return;
    if (this.activeUntil.size === 0) {
      this.cancelTimer();
      this.release();
    }
  }

  updateSettings(settings: VoiceDuckingSettings): void {
    const previous = this.settings;
    this.settings = normalizeSettings(settings);

    if (!this.settings.enabled) {
      this.activeUntil.clear();
      this.loudSince.clear();
      this.decoders.clear();
      this.cancelTimer();
      this.release();
      return;
    }

    if (
      previous.volumePercent !== this.settings.volumePercent &&
      this.ducking
    ) {
      this.target.setDuckingGain(this.settings.volumePercent / 100, this.timing.attackMs);
    }
  }

  /** Clear all activity. Disconnects use an immediate reset; disabling the
   * feature uses updateSettings(), which returns smoothly over releaseMs. */
  reset(immediate = true): void {
    this.activeUntil.clear();
    this.loudSince.clear();
    this.decoders.clear();
    this.cancelTimer();
    this.ducking = false;
    this.target.setDuckingGain(1, immediate ? 0 : this.timing.releaseMs);
  }

  isDucking(): boolean {
    return this.ducking;
  }

  activeSpeakerCount(): number {
    return this.activeUntil.size;
  }

  private scheduleNextSweep(now = this.now()): void {
    if (this.activeUntil.size === 0) return;

    let nextDueAt = Number.POSITIVE_INFINITY;
    for (const deadline of this.activeUntil.values()) {
      if (deadline < nextDueAt) nextDueAt = deadline;
    }

    // Keeping an earlier timer is intentional. When it fires it will observe
    // the refreshed deadline and schedule the remaining delay, avoiding timer
    // churn on every incoming packet.
    if (this.expiryTimer && this.timerDueAt <= nextDueAt) return;

    this.cancelTimer();
    const generation = ++this.timerGeneration;
    this.timerDueAt = nextDueAt;
    this.expiryTimer = setTimeout(() => {
      if (generation !== this.timerGeneration) return;
      this.expiryTimer = null;
      this.timerDueAt = Number.POSITIVE_INFINITY;
      this.sweepExpiredSpeakers();
    }, Math.max(0, nextDueAt - now));
  }

  private sweepExpiredSpeakers(): void {
    const now = this.now();
    for (const [clientId, deadline] of this.activeUntil) {
      if (deadline <= now) {
        this.activeUntil.delete(clientId);
        // An expired speaker's streak must not survive: otherwise their next
        // burst would be confirmed instantly by the stale streak start.
        this.loudSince.delete(clientId);
      }
    }

    if (this.activeUntil.size > 0) {
      this.scheduleNextSweep(now);
    } else {
      this.release();
    }
  }

  private release(): void {
    if (!this.ducking) return;
    this.ducking = false;
    this.target.setDuckingGain(1, this.timing.releaseMs);
  }

  private cancelTimer(): void {
    this.timerGeneration++;
    if (this.expiryTimer) clearTimeout(this.expiryTimer);
    this.expiryTimer = null;
    this.timerDueAt = Number.POSITIVE_INFINITY;
  }
}