import { describe, it, expect, afterEach } from "vitest";
import {
  createOpusEncoder,
  DEFAULT_OPUS_BITRATE,
  DEFAULT_OPUS_COMPLEXITY,
  MAX_TS_VOICE_BITRATE,
  PCM_FRAME_BYTES,
} from "./encoder.js";

/**
 * TeamSpeak voice packet payload cap (@honeybbq/teamspeak MAX_VOICE_FRAME_SIZE).
 * The SDK throws on larger frames — a dropped 20ms frame is audible stutter.
 */
const TS_VOICE_FRAME_LIMIT = 484;

/** Deterministic loud, spectrally dense stereo PCM (the VBR worst case shape). */
function denseTestPcm(frames: number): Buffer {
  const buf = Buffer.alloc(frames * PCM_FRAME_BYTES);
  const sampleRate = 48000;
  let i = 0;
  for (let f = 0; f < frames; f++) {
    for (let s = 0; s < PCM_FRAME_BYTES / 4; s++, i++) {
      const t = i / sampleRate;
      // Dense chord + harmonics, full scale — maximally hard to compress.
      const v =
        0.5 *
        (Math.sin(2 * Math.PI * 220 * t) +
          Math.sin(2 * Math.PI * 277 * t) +
          Math.sin(2 * Math.PI * 330 * t) +
          0.5 * Math.sin(2 * Math.PI * 440 * t) +
          0.5 * Math.sin(2 * Math.PI * 554 * t));
      const sample = Math.max(-32768, Math.min(32767, Math.round(v * 32767)));
      buf.writeInt16LE(sample, f * PCM_FRAME_BYTES + s * 4);
      buf.writeInt16LE(sample, f * PCM_FRAME_BYTES + s * 4 + 2);
    }
  }
  return buf;
}

describe("OpusEncoder", () => {
  const savedEnv = { ...process.env };
  afterEach(() => {
    process.env.TSMB_OPUS_BITRATE = savedEnv.TSMB_OPUS_BITRATE;
    process.env.TSMB_OPUS_COMPLEXITY = savedEnv.TSMB_OPUS_COMPLEXITY;
  });

  it("encodes PCM buffer to Opus frame", () => {
    const encoder = createOpusEncoder();
    // 20ms of silence at 48kHz stereo = 960 frames * 2 channels * 2 bytes = 3840 bytes
    const silence = Buffer.alloc(3840, 0);
    const opus = encoder.encode(silence);
    expect(opus).toBeInstanceOf(Buffer);
    expect(opus.length).toBeGreaterThan(0);
    expect(opus.length).toBeLessThan(3840);
  });

  it("decodes Opus frame back to PCM", () => {
    const encoder = createOpusEncoder();
    const silence = Buffer.alloc(3840, 0);
    const opus = encoder.encode(silence);
    const pcm = encoder.decode(opus);
    expect(pcm).toBeInstanceOf(Buffer);
    expect(pcm.length).toBe(3840);
  });

  it("defaults to 192kbps instead of the library's 120kbps stereo default", () => {
    delete process.env.TSMB_OPUS_BITRATE;
    const encoder = createOpusEncoder();
    expect(DEFAULT_OPUS_BITRATE).toBe(192000);
    expect(encoder.getBitrate()).toBe(DEFAULT_OPUS_BITRATE);
  });

  it("honors TSMB_OPUS_BITRATE override", () => {
    process.env.TSMB_OPUS_BITRATE = "160000";
    expect(createOpusEncoder().getBitrate()).toBe(160000);
  });

  it("falls back to the default bitrate on invalid TSMB_OPUS_BITRATE", () => {
    process.env.TSMB_OPUS_BITRATE = "not-a-number";
    expect(createOpusEncoder().getBitrate()).toBe(DEFAULT_OPUS_BITRATE);
    process.env.TSMB_OPUS_BITRATE = "-5";
    expect(createOpusEncoder().getBitrate()).toBe(DEFAULT_OPUS_BITRATE);
  });

  it("applies complexity 10 without throwing (set-only CTL, no readback in the binding)", () => {
    delete process.env.TSMB_OPUS_COMPLEXITY;
    expect(DEFAULT_OPUS_COMPLEXITY).toBe(10);
    // The @discordjs/opus binding exposes only applyEncoderCTL(ctl, value):void —
    // there is no OPUS_GET_COMPLEXITY (4011) reader — so construction itself is
    // the assertion: a wrong CTL id or invalid value would throw here.
    expect(() => createOpusEncoder()).not.toThrow();
  });

  it("clamps out-of-range TSMB_OPUS_COMPLEXITY instead of throwing", () => {
    process.env.TSMB_OPUS_COMPLEXITY = "99";
    expect(() => createOpusEncoder()).not.toThrow();
    process.env.TSMB_OPUS_COMPLEXITY = "-3";
    expect(() => createOpusEncoder()).not.toThrow();
  });

  // Regression guard for the 2026-12-17 B站直播卡顿 incident: VBR 192kbps
  // produced frames up to ~956 bytes on dense music, and every frame over the
  // SDK's 484-byte cap threw in sendVoice and was dropped (~200 drops/min).
  // The encoder is now CBR, which pads every 20ms frame to a fixed size.
  it("keeps every frame of dense audio within the TeamSpeak 484-byte cap (CBR)", () => {
    delete process.env.TSMB_OPUS_BITRATE;
    const encoder = createOpusEncoder();
    const pcm = denseTestPcm(200); // 4 seconds of adversarial dense content
    for (let off = 0; off + PCM_FRAME_BYTES <= pcm.length; off += PCM_FRAME_BYTES) {
      const frame = encoder.encode(pcm.subarray(off, off + PCM_FRAME_BYTES));
      expect(frame.length).toBeLessThanOrEqual(TS_VOICE_FRAME_LIMIT);
    }
  });

  it("CBR frames are exactly the bitrate-proportional size (no VBR overshoot)", () => {
    delete process.env.TSMB_OPUS_BITRATE;
    const encoder = createOpusEncoder();
    // 192kbps CBR at 20ms = exactly 480 bytes per frame, silence or dense alike.
    const silence = Buffer.alloc(PCM_FRAME_BYTES, 0);
    const dense = denseTestPcm(1).subarray(0, PCM_FRAME_BYTES);
    expect(encoder.encode(silence).length).toBe(480);
    expect(encoder.encode(dense).length).toBe(480);
  });

  it("clamps TSMB_OPUS_BITRATE above the TeamSpeak cap instead of throwing", () => {
    process.env.TSMB_OPUS_BITRATE = "256000";
    const encoder = createOpusEncoder();
    expect(encoder.getBitrate()).toBe(MAX_TS_VOICE_BITRATE);
    // At the clamp boundary CBR frames are exactly 484 bytes — still deliverable.
    const frame = encoder.encode(denseTestPcm(1).subarray(0, PCM_FRAME_BYTES));
    expect(frame.length).toBeLessThanOrEqual(TS_VOICE_FRAME_LIMIT);
  });
});