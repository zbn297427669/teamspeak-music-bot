import { describe, it, expect, afterEach } from "vitest";
import {
  createOpusEncoder,
  DEFAULT_OPUS_BITRATE,
  DEFAULT_OPUS_COMPLEXITY,
} from "./encoder.js";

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
});