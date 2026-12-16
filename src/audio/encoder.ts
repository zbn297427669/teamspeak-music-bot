import opusModule from "@discordjs/opus";
const { OpusEncoder } = opusModule;

const SAMPLE_RATE = 48000;
const CHANNELS = 2;
const FRAME_DURATION_MS = 20;
export const FRAME_SIZE = (SAMPLE_RATE * FRAME_DURATION_MS) / 1000; // 960 samples
export const PCM_FRAME_BYTES = FRAME_SIZE * CHANNELS * 2; // 3840 bytes (16-bit stereo)

/**
 * Default Opus encoder bitrate in bps (stereo). @discordjs/opus defaults to
 * 120kbps for stereo, which double-encodes lossy sources (e.g. the ~192kbps
 * AAC feed from Bilibili live rooms) and becomes the audible quality ceiling.
 * 192kbps Opus is essentially transparent for music at stereo and matches
 * those sources. Override per-deployment with the TSMB_OPUS_BITRATE env var.
 */
export const DEFAULT_OPUS_BITRATE = 192000;

/**
 * Default encoder complexity. libopus accepts 0–15; higher costs CPU but
 * improves quality at a given bitrate. 10 is the sweet spot for music.
 * Override with the TSMB_OPUS_COMPLEXITY env var.
 */
export const DEFAULT_OPUS_COMPLEXITY = 10;

/**
 * OPUS_SET_COMPLEXITY CTL id, taken from the libopus header bundled with
 * @discordjs/opus (node_modules/@discordjs/opus/deps/opus/include/opus_defines.h:
 * `#define OPUS_SET_COMPLEXITY_REQUEST 4010`) — not from memory.
 * The binding's applyEncoderCTL() is set-only (void), so the value cannot be
 * read back; a wrong id would throw, which createOpusEncoder() guards against.
 */
const OPUS_SET_COMPLEXITY_CTL = 4010;

// The libopus bundled with @discordjs/opus rejects complexity > 10
// (deps/opus/src/opus_encoder.c: `if(value<0 || value>10) goto bad_arg`,
// confirmed by runtime probe), so clamp into 0–10 rather than libopus's
// nominal 0–15 — 11..15 would throw "Invalid ctl / value".
const OPUS_COMPLEXITY_MIN = 0;
const OPUS_COMPLEXITY_MAX = 10;

/**
 * Read an optional non-negative integer from the environment, falling back to
 * `fallback` when unset/invalid — same process.env pattern as the rest of the
 * project (e.g. TSMB_VERSION in version.ts, QQ_MUSIC_MANAGED_SESSION in
 * index.ts). Invalid values never crash playback; they use the default.
 */
function readEnvInt(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  return Number.isInteger(value) && value >= 0 ? value : fallback;
}

export interface Encoder {
  encode(pcm: Buffer): Buffer;
  decode(opus: Buffer): Buffer;
  /** Effective encoder bitrate in bps (set at construction). */
  getBitrate(): number;
}

export function createOpusEncoder(): Encoder {
  const opus = new OpusEncoder(SAMPLE_RATE, CHANNELS);

  const bitrate = readEnvInt("TSMB_OPUS_BITRATE", DEFAULT_OPUS_BITRATE);
  opus.setBitrate(bitrate > 0 ? bitrate : DEFAULT_OPUS_BITRATE);

  // libopus accepts complexity 0–15; clamp an out-of-range env value instead
  // of letting the CTL call throw and kill playback.
  const complexity = Math.min(
    Math.max(readEnvInt("TSMB_OPUS_COMPLEXITY", DEFAULT_OPUS_COMPLEXITY), OPUS_COMPLEXITY_MIN),
    OPUS_COMPLEXITY_MAX,
  );
  opus.applyEncoderCTL(OPUS_SET_COMPLEXITY_CTL, complexity);

  return {
    encode(pcm: Buffer): Buffer {
      return opus.encode(pcm);
    },
    decode(opusData: Buffer): Buffer {
      return opus.decode(opusData);
    },
    getBitrate(): number {
      return opus.getBitrate();
    },
  };
}