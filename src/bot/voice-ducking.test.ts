import { afterEach, describe, expect, it, vi } from "vitest";
import opusModule from "@discordjs/opus";
import {
  pcmLevelDbfs,
  VoiceDuckingController,
  type OpusFrameDecoder,
  type VoiceDuckingSettings,
  type VoiceDuckingTiming,
} from "./voice-ducking.js";

const { OpusEncoder } = opusModule;

function makeHarness(
  enabled = true,
  volumePercent = 30,
  timing = { attackMs: 50, holdMs: 100, releaseMs: 200 },
) {
  let now = 0;
  const setDuckingGain = vi.fn<(gain: number, rampMs?: number) => void>();
  const controller = new VoiceDuckingController(
    { setDuckingGain },
    { enabled, volumePercent },
    { timing, now: () => now },
  );

  const advance = (milliseconds: number) => {
    now += milliseconds;
    vi.advanceTimersByTime(milliseconds);
  };

  return { controller, setDuckingGain, advance };
}

describe("VoiceDuckingController", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("is inert while disabled", () => {
    vi.useFakeTimers();
    const { controller, setDuckingGain, advance } = makeHarness(false);

    controller.handleVoiceActivity(12);
    advance(1_000);

    expect(setDuckingGain).not.toHaveBeenCalled();
    expect(controller.isDucking()).toBe(false);
    expect(controller.activeSpeakerCount()).toBe(0);
  });

  it("attacks once, refreshes the packet deadline, then releases", () => {
    vi.useFakeTimers();
    const { controller, setDuckingGain, advance } = makeHarness();

    controller.handleVoiceActivity(12);
    expect(setDuckingGain).toHaveBeenCalledWith(0.3, 50);

    advance(60);
    controller.handleVoiceActivity(12);
    expect(setDuckingGain).toHaveBeenCalledTimes(1);

    // The original t=100 sweep observes the refreshed t=160 deadline.
    advance(40);
    expect(controller.isDucking()).toBe(true);
    expect(setDuckingGain).toHaveBeenCalledTimes(1);

    advance(60);
    expect(controller.isDucking()).toBe(false);
    expect(setDuckingGain).toHaveBeenLastCalledWith(1, 200);
  });

  it("stays ducked until the last overlapping speaker expires", () => {
    vi.useFakeTimers();
    const { controller, setDuckingGain, advance } = makeHarness();

    controller.handleVoiceActivity(1);
    advance(50);
    controller.handleVoiceActivity(2);
    advance(50);

    expect(controller.activeSpeakerCount()).toBe(1);
    expect(controller.isDucking()).toBe(true);
    expect(setDuckingGain).toHaveBeenCalledTimes(1);

    advance(50);
    expect(controller.activeSpeakerCount()).toBe(0);
    expect(setDuckingGain).toHaveBeenLastCalledWith(1, 200);
  });

  it("removes a client immediately on leave without disturbing other speakers", () => {
    vi.useFakeTimers();
    const { controller, setDuckingGain } = makeHarness();

    controller.handleVoiceActivity(1);
    controller.handleVoiceActivity(2);
    controller.removeSpeaker(1);
    expect(controller.isDucking()).toBe(true);
    expect(controller.activeSpeakerCount()).toBe(1);

    controller.removeSpeaker(2);
    expect(controller.isDucking()).toBe(false);
    expect(setDuckingGain).toHaveBeenLastCalledWith(1, 200);
  });

  it("retargets a live duck and smoothly restores when disabled", () => {
    vi.useFakeTimers();
    const { controller, setDuckingGain } = makeHarness();

    controller.handleVoiceActivity(7);
    controller.updateSettings({ enabled: true, volumePercent: 45 });
    expect(setDuckingGain).toHaveBeenLastCalledWith(0.45, 50);

    controller.updateSettings({ enabled: false, volumePercent: 45 });
    expect(controller.isDucking()).toBe(false);
    expect(controller.activeSpeakerCount()).toBe(0);
    expect(setDuckingGain).toHaveBeenLastCalledWith(1, 200);
  });

  it("attacks again when speech resumes during the release window", () => {
    vi.useFakeTimers();
    const { controller, setDuckingGain, advance } = makeHarness();

    controller.handleVoiceActivity(7);
    advance(100);
    expect(setDuckingGain).toHaveBeenLastCalledWith(1, 200);

    advance(50);
    controller.handleVoiceActivity(7);
    expect(controller.isDucking()).toBe(true);
    expect(setDuckingGain).toHaveBeenLastCalledWith(0.3, 50);
  });

  it("invalidates an old expiry callback after reset", () => {
    vi.useFakeTimers();
    const { controller, setDuckingGain, advance } = makeHarness();

    controller.handleVoiceActivity(8);
    controller.reset(true);
    const callsAfterReset = setDuckingGain.mock.calls.length;
    advance(1_000);

    expect(setDuckingGain).toHaveBeenCalledTimes(callsAfterReset);
    expect(setDuckingGain).toHaveBeenLastCalledWith(1, 0);
  });

  it("rejects invalid client ids and supports an immediate lifecycle reset", () => {
    vi.useFakeTimers();
    const { controller, setDuckingGain } = makeHarness();

    for (const id of [0, -1, 1.5, Number.NaN]) {
      controller.handleVoiceActivity(id);
    }
    expect(setDuckingGain).not.toHaveBeenCalled();

    controller.handleVoiceActivity(8);
    controller.reset(true);
    expect(controller.isDucking()).toBe(false);
    expect(controller.activeSpeakerCount()).toBe(0);
    expect(setDuckingGain).toHaveBeenLastCalledWith(1, 0);
  });
});

// --- Packet-classification harness -------------------------------------------
//
// The packet path measures frame energy through an injected decoder, so tests
// control the reported level exactly instead of depending on opus internals.

/** PCM (16-bit LE) whose RMS equals the requested dBFS; -Infinity → silence. */
function pcmAtLevelDbfs(dbfs: number, samples = 480): Buffer {
  if (!Number.isFinite(dbfs)) return Buffer.alloc(samples * 2);
  const amplitude = Math.min(32_767, Math.round(32_768 * Math.pow(10, dbfs / 20)));
  const buf = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) buf.writeInt16LE(amplitude, i * 2);
  return buf;
}

/** A decoder that always reports one adjustable level. */
function makeLevelDecoder(initialDbfs: number) {
  const state = { dbfs: initialDbfs };
  const decoder: OpusFrameDecoder = { decode: () => pcmAtLevelDbfs(state.dbfs) };
  return { decoder, setLevel: (dbfs: number) => { state.dbfs = dbfs; } };
}

/** Production-like timings; individual tests may override. */
const PACKET_TIMING = { attackMs: 50, holdMs: 700, releaseMs: 500 };

interface PacketHarnessOptions {
  settings?: Partial<VoiceDuckingSettings>;
  timing?: Partial<VoiceDuckingTiming>;
  decoderFactory?: (codec: number) => OpusFrameDecoder | null;
}

function makePacketHarness(options: PacketHarnessOptions = {}) {
  let now = 0;
  const setDuckingGain = vi.fn<(gain: number, rampMs?: number) => void>();
  const controller = new VoiceDuckingController(
    { setDuckingGain },
    { enabled: true, volumePercent: 30, ...options.settings },
    {
      timing: { ...PACKET_TIMING, ...options.timing },
      now: () => now,
      // Omitted → the controller's real @discordjs/opus decoder.
      decoderFactory: options.decoderFactory,
    },
  );

  const advance = (milliseconds: number) => {
    now += milliseconds;
    vi.advanceTimersByTime(milliseconds);
  };

  return { controller, setDuckingGain, advance };
}

const framePacket = (codec = 5) => ({ data: new Uint8Array([0xfc, 0x70]), codec });
const endMarker = (codec = 5) => ({ data: new Uint8Array(0), codec });

describe("pcmLevelDbfs", () => {
  const constantPcm = (value: number, samples = 480) => {
    const buf = Buffer.alloc(samples * 2);
    for (let i = 0; i < samples; i++) buf.writeInt16LE(value, i * 2);
    return buf;
  };

  it("reads empty and pure-silence buffers as -Infinity", () => {
    expect(pcmLevelDbfs(Buffer.alloc(0))).toBe(Number.NEGATIVE_INFINITY);
    // A single stray byte is not a full sample: treated as silence, not garbage.
    expect(pcmLevelDbfs(Buffer.alloc(1))).toBe(Number.NEGATIVE_INFINITY);
    expect(pcmLevelDbfs(constantPcm(0))).toBe(Number.NEGATIVE_INFINITY);
  });

  it("maps constant amplitudes to dBFS regardless of sign", () => {
    expect(pcmLevelDbfs(constantPcm(32_767))).toBeCloseTo(0, 3);
    expect(pcmLevelDbfs(constantPcm(-32_767))).toBeCloseTo(0, 3);
    expect(pcmLevelDbfs(constantPcm(16_384))).toBeCloseTo(-6.02, 1);
    expect(pcmLevelDbfs(constantPcm(8_192))).toBeCloseTo(-12.04, 1);
    expect(pcmLevelDbfs(constantPcm(1))).toBeCloseTo(-90.3, 1);
  });
});

describe("VoiceDuckingController packet classification", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("ducks only after above-threshold audio persists for confirmMs", () => {
    vi.useFakeTimers();
    const level = makeLevelDecoder(-20); // comfortably above the -50 default
    const { controller, setDuckingGain, advance } = makePacketHarness({
      settings: { confirmMs: 200 },
      decoderFactory: () => level.decoder,
    });

    // ~20 ms speech packets covering 180 ms: still inside the window.
    for (let t = 0; t <= 180; t += 20) {
      controller.handleVoiceActivity(7, framePacket());
      expect(controller.isDucking()).toBe(false);
      advance(20);
    }

    // The packet landing confirmMs after the streak start confirms.
    controller.handleVoiceActivity(7, framePacket());
    expect(controller.isDucking()).toBe(true);
    expect(setDuckingGain).toHaveBeenCalledWith(0.3, 50);
  });

  it("never ducks on a single transient loud packet", () => {
    vi.useFakeTimers();
    const { controller, setDuckingGain, advance } = makePacketHarness({
      decoderFactory: () => makeLevelDecoder(-20).decoder,
    });

    controller.handleVoiceActivity(7, framePacket()); // a keyboard click
    expect(controller.isDucking()).toBe(false);

    advance(800); // past holdMs: the sweep must find nobody to release
    expect(setDuckingGain).not.toHaveBeenCalled();
    expect(controller.activeSpeakerCount()).toBe(0);
  });

  it("ignores frames below the threshold however sustained", () => {
    vi.useFakeTimers();
    const level = makeLevelDecoder(-70); // fan noise under the -50 threshold
    const { controller, setDuckingGain, advance } = makePacketHarness({
      decoderFactory: () => level.decoder,
    });

    for (let t = 0; t < 1_000; t += 20) {
      controller.handleVoiceActivity(7, framePacket());
      advance(20);
    }

    expect(setDuckingGain).not.toHaveBeenCalled();
    expect(controller.isDucking()).toBe(false);
    expect(controller.activeSpeakerCount()).toBe(0);
  });

  it("honors a configured threshold in both directions", () => {
    vi.useFakeTimers();
    const level = makeLevelDecoder(-45); // between -60 and -30

    // Lenient trigger (-60): -45 counts as speech, confirmMs 0 → instant.
    const lenient = makePacketHarness({
      settings: { thresholdDbfs: -60, confirmMs: 0 },
      decoderFactory: () => level.decoder,
    });
    lenient.controller.handleVoiceActivity(7, framePacket());
    expect(lenient.controller.isDucking()).toBe(true);

    // Strict trigger (-30): -45 stays background noise.
    const strict = makePacketHarness({
      settings: { thresholdDbfs: -30, confirmMs: 0 },
      decoderFactory: () => level.decoder,
    });
    strict.controller.handleVoiceActivity(7, framePacket());
    expect(strict.controller.isDucking()).toBe(false);
    expect(strict.setDuckingGain).not.toHaveBeenCalled();
  });

  it("breaks the confirmation streak on a below-threshold packet", () => {
    vi.useFakeTimers();
    const level = makeLevelDecoder(-20);
    const { controller, advance } = makePacketHarness({
      settings: { confirmMs: 100 },
      decoderFactory: () => level.decoder,
    });

    for (let t = 0; t < 80; t += 20) {
      controller.handleVoiceActivity(7, framePacket());
      advance(20);
    }
    // 80 ms of speech, then the noise floor: the streak must break.
    level.setLevel(-70);
    controller.handleVoiceActivity(7, framePacket());
    expect(controller.isDucking()).toBe(false);

    // Speech resumes: the window restarts from zero.
    level.setLevel(-20);
    controller.handleVoiceActivity(7, framePacket()); // t=80, new streak
    advance(20);
    controller.handleVoiceActivity(7, framePacket()); // t=100: 20 ms — not yet
    expect(controller.isDucking()).toBe(false);
    advance(80);
    controller.handleVoiceActivity(7, framePacket()); // t=180: 100 ms — confirmed
    expect(controller.isDucking()).toBe(true);
  });

  it("does not confirm a later burst with a streak left over from an expiry", () => {
    vi.useFakeTimers();
    const { controller, advance } = makePacketHarness({
      settings: { confirmMs: 200 },
      decoderFactory: () => makeLevelDecoder(-20).decoder,
    });

    // 100 ms of speech, then nothing: never confirmed; the hold sweep expires
    // the client together with its streak.
    for (let t = 0; t < 100; t += 20) {
      controller.handleVoiceActivity(7, framePacket());
      advance(20);
    }
    advance(800);
    expect(controller.activeSpeakerCount()).toBe(0);

    // A fresh burst must earn the full confirmation window again.
    controller.handleVoiceActivity(7, framePacket());
    expect(controller.isDucking()).toBe(false);
    advance(180);
    controller.handleVoiceActivity(7, framePacket()); // 180 ms < 200 ms
    expect(controller.isDucking()).toBe(false);
    advance(20);
    controller.handleVoiceActivity(7, framePacket()); // 200 ms — confirmed
    expect(controller.isDucking()).toBe(true);
  });

  it("restores the legacy instant attack at confirmMs 0", () => {
    vi.useFakeTimers();
    const { controller, setDuckingGain } = makePacketHarness({
      settings: { confirmMs: 0 },
      decoderFactory: () => makeLevelDecoder(-20).decoder,
    });

    controller.handleVoiceActivity(7, framePacket());
    expect(controller.isDucking()).toBe(true);
    expect(setDuckingGain).toHaveBeenCalledWith(0.3, 50);
  });

  it("releases immediately on the end-of-speech marker instead of holding", () => {
    vi.useFakeTimers();
    const { controller, setDuckingGain, advance } = makePacketHarness({
      settings: { confirmMs: 0 },
      decoderFactory: () => makeLevelDecoder(-20).decoder,
    });

    controller.handleVoiceActivity(7, framePacket());
    advance(100);
    expect(controller.isDucking()).toBe(true);

    // Empty payload = the speaker stopped. The old bug refreshed the hold
    // here; now the duck releases at once over the releaseMs ramp.
    controller.handleVoiceActivity(7, endMarker());
    expect(controller.isDucking()).toBe(false);
    expect(controller.activeSpeakerCount()).toBe(0);
    expect(setDuckingGain).toHaveBeenLastCalledWith(1, 500);
  });

  it("keeps ducking while another speaker is still active", () => {
    vi.useFakeTimers();
    const { controller, setDuckingGain } = makePacketHarness({
      settings: { confirmMs: 0 },
      decoderFactory: () => makeLevelDecoder(-20).decoder,
    });

    controller.handleVoiceActivity(1, framePacket());
    controller.handleVoiceActivity(2, framePacket());
    controller.handleVoiceActivity(1, endMarker());
    expect(controller.isDucking()).toBe(true);
    expect(controller.activeSpeakerCount()).toBe(1);
    expect(setDuckingGain).toHaveBeenCalledTimes(1); // no release yet

    controller.handleVoiceActivity(2, endMarker());
    expect(controller.isDucking()).toBe(false);
    expect(setDuckingGain).toHaveBeenLastCalledWith(1, 500);
  });

  it("treats an end-of-speech marker for an idle client as a no-op", () => {
    vi.useFakeTimers();
    const { controller, setDuckingGain } = makePacketHarness();

    controller.handleVoiceActivity(9, endMarker());
    expect(setDuckingGain).not.toHaveBeenCalled();
    expect(controller.activeSpeakerCount()).toBe(0);
    expect(controller.isDucking()).toBe(false);
  });

  it("counts undecodable legacy codecs as speech instead of dropping them", () => {
    vi.useFakeTimers();
    const factory = vi.fn(() => null); // speex / celt: no decoder available
    const { controller, setDuckingGain } = makePacketHarness({
      settings: { confirmMs: 0 },
      decoderFactory: factory,
    });

    controller.handleVoiceActivity(7, { data: new Uint8Array([1, 2]), codec: 0 });
    expect(controller.isDucking()).toBe(true);
    expect(setDuckingGain).toHaveBeenCalledWith(0.3, 50);
    expect(controller.activeSpeakerCount()).toBe(1);
  });

  it("applies the confirmation window to legacy codecs too", () => {
    vi.useFakeTimers();
    const { controller, advance } = makePacketHarness({
      settings: { confirmMs: 100 },
      decoderFactory: () => null,
    });

    controller.handleVoiceActivity(7, { data: new Uint8Array([1]), codec: 3 }); // CELT
    expect(controller.isDucking()).toBe(false);
    advance(40);
    controller.handleVoiceActivity(7, { data: new Uint8Array([1]), codec: 3 });
    expect(controller.isDucking()).toBe(false);
    advance(60);
    controller.handleVoiceActivity(7, { data: new Uint8Array([1]), codec: 3 }); // t=100
    expect(controller.isDucking()).toBe(true);
  });

  it("fails open to 'count as speech' when a frame cannot be decoded", () => {
    vi.useFakeTimers();
    const broken: OpusFrameDecoder = {
      decode: () => {
        throw new TypeError("The compressed data passed is corrupted");
      },
    };
    const { controller } = makePacketHarness({
      settings: { confirmMs: 0 },
      decoderFactory: () => broken,
    });

    controller.handleVoiceActivity(7, framePacket());
    expect(controller.isDucking()).toBe(true);
  });

  it("reuses one decoder per client and rebuilds it after the client leaves", () => {
    vi.useFakeTimers();
    const level = makeLevelDecoder(-20);
    const factory = vi.fn(() => level.decoder);
    const { controller } = makePacketHarness({
      settings: { confirmMs: 0 },
      decoderFactory: factory,
    });

    for (let i = 0; i < 5; i++) controller.handleVoiceActivity(7, framePacket());
    expect(factory).toHaveBeenCalledTimes(1);

    controller.removeSpeaker(7);
    controller.handleVoiceActivity(7, framePacket());
    expect(factory).toHaveBeenCalledTimes(2);
  });

  it("rebuilds the decoder when the same client switches codec", () => {
    vi.useFakeTimers();
    const seen: number[] = [];
    const level = makeLevelDecoder(-20);
    const { controller } = makePacketHarness({
      settings: { confirmMs: 0 },
      decoderFactory: (codec) => {
        seen.push(codec);
        return level.decoder;
      },
    });

    controller.handleVoiceActivity(7, framePacket(5));
    controller.handleVoiceActivity(7, framePacket(5));
    controller.handleVoiceActivity(7, framePacket(4));
    expect(seen).toEqual([5, 4]);
  });

  it("hot-applies threshold and confirmation changes through updateSettings", () => {
    vi.useFakeTimers();
    const level = makeLevelDecoder(-45);
    const { controller, setDuckingGain } = makePacketHarness({
      settings: { thresholdDbfs: -50, confirmMs: 200 },
      decoderFactory: () => level.decoder,
    });

    // Loud under the old threshold, but the confirmation window is pending.
    controller.handleVoiceActivity(7, framePacket());
    expect(controller.isDucking()).toBe(false);

    // Tighten the threshold past the level and drop the window: the next
    // packet is now background noise.
    controller.updateSettings({
      enabled: true,
      volumePercent: 30,
      thresholdDbfs: -30,
      confirmMs: 0,
    });
    controller.handleVoiceActivity(7, framePacket());
    expect(controller.isDucking()).toBe(false);

    // Loosen it again: loud with confirmMs 0 → instant attack.
    controller.updateSettings({
      enabled: true,
      volumePercent: 30,
      thresholdDbfs: -60,
      confirmMs: 0,
    });
    controller.handleVoiceActivity(7, framePacket());
    expect(controller.isDucking()).toBe(true);
    expect(setDuckingGain).toHaveBeenCalledWith(0.3, 50);
  });

  it("normalizes settings written before the trigger fields existed", () => {
    vi.useFakeTimers();
    const { controller, advance } = makePacketHarness({
      decoderFactory: () => makeLevelDecoder(-20).decoder,
    });

    // Legacy shape: only enabled + volumePercent.
    controller.updateSettings({ enabled: true, volumePercent: 40 });

    // Defaults kick in: threshold -50 dBFS, confirmation window 200 ms, so a
    // single packet no longer ducks and sustained speech does.
    controller.handleVoiceActivity(7, framePacket());
    expect(controller.isDucking()).toBe(false);
    advance(200);
    controller.handleVoiceActivity(7, framePacket());
    expect(controller.isDucking()).toBe(true);
  });

  it("measures real opus frames with the default decoder", () => {
    vi.useFakeTimers();

    // A fresh encoder per signal keeps the frames deterministic.
    const encodeTone = (dbfs: number): Uint8Array => {
      const encoder = new OpusEncoder(48_000, 2);
      const amplitude = 32_768 * Math.pow(10, dbfs / 20);
      const pcm = Buffer.alloc(960 * 2 * 2);
      for (let i = 0; i < 960; i++) {
        const sample = Math.round(Math.sin((2 * Math.PI * 440 * i) / 48_000) * amplitude);
        const clamped = Math.max(-32_768, Math.min(32_767, sample));
        pcm.writeInt16LE(clamped, i * 4);
        pcm.writeInt16LE(clamped, i * 4 + 2);
      }
      return encoder.encode(pcm);
    };
    const encodeSilence = (): Uint8Array => {
      const encoder = new OpusEncoder(48_000, 2);
      return encoder.encode(Buffer.alloc(960 * 2 * 2));
    };

    // No decoderFactory → the controller's real opus decoder, default -50.
    const loud = makePacketHarness({ settings: { confirmMs: 0 } });
    loud.controller.handleVoiceActivity(7, { data: encodeTone(-14), codec: 5 });
    expect(loud.controller.isDucking()).toBe(true);
    expect(loud.setDuckingGain).toHaveBeenCalledWith(0.3, 50);

    const quiet = makePacketHarness({ settings: { confirmMs: 0 } });
    quiet.controller.handleVoiceActivity(8, { data: encodeSilence(), codec: 4 });
    expect(quiet.controller.isDucking()).toBe(false);
    expect(quiet.setDuckingGain).not.toHaveBeenCalled();
    expect(quiet.controller.activeSpeakerCount()).toBe(0);
  });
});