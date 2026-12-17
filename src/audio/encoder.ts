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
 * those sources. Override per-deployment with the TSMB_OPUS_BITRATE env var
 * (clamped to MAX_TS_VOICE_BITRATE — see below).
 */
export const DEFAULT_OPUS_BITRATE = 192000;

/**
 * Highest bitrate that keeps every 20ms CBR frame within the TeamSpeak voice
 * packet payload cap: 484 bytes (@honeybbq/teamspeak MAX_VOICE_FRAME_SIZE; the
 * SDK throws on larger frames and the server drops them anyway). 484 B / 20ms
 * = 193,600 bps. The 192k default sits just under it; an env override above
 * the cap is clamped instead of producing undeliverable frames.
 */
export const MAX_TS_VOICE_BITRATE = 193600;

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

/**
 * OPUS_SET_VBR CTL id (same bundled header: `#define OPUS_SET_VBR_REQUEST
 * 4006`). Value 0 = constant bitrate.
 *
 * Why CBR is mandatory here, not a quality preference: the TeamSpeak voice
 * packet payload cap is 484 bytes, and the SDK throws (frame dropped → audible
 * stutter) on anything larger. VBR at 192kbps overshoots the cap badly on dense
 * passages — measured on a real B站 live feed: up to 831–956 bytes per 20ms
 * frame, ~7–18% of frames over the limit (2026-12-17 production incident:
 * ~200 dropped frames/min of continuous "Voice send failed"). CBR pads every
 * 20ms frame to exactly bitrate×20ms/8 = 480 bytes at 192kbps — verified over
 * real stream audio plus adversarial content (white noise, dense chords,
 * square waves, frequency sweeps): every frame exactly 480 bytes, none over.
 * The bundled libopus is too old for the OPUS_SET_MAX_DATA_BYTES CTL (a newer
 * libopus feature the SDK docs also suggest), so CBR is the available guarantee.
 */
const OPUS_SET_VBR_CTL = 4006;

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

  // CBR before the bitrate: every 20ms frame is then exactly bitrate×20ms/8
  // bytes, which stays within the 484-byte TeamSpeak cap (see OPUS_SET_VBR_CTL).
  opus.applyEncoderCTL(OPUS_SET_VBR_CTL, 0);

  const requested = readEnvInt("TSMB_OPUS_BITRATE", DEFAULT_OPUS_BITRATE);
  const bitrate = Math.min(
    requested > 0 ? requested : DEFAULT_OPUS_BITRATE,
    MAX_TS_VOICE_BITRATE,
  );
  opus.setBitrate(bitrate);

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