import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { BotInstance } from "./instance.js";
import { PlayQueue } from "../audio/queue.js";
import { ManagedVoiceClientRegistry } from "./managed-voice-clients.js";
import { TS3Client } from "../ts-protocol/client.js";
import type { Logger } from "../logger.js";

/**
 * Auto-reconnect behaviour (unexpected drop → backoff retry → same channel).
 *
 * Harness pattern follows instance-recovery.test.ts: real BotInstance
 * prototype methods (connect/disconnect/setupTsEvents/scheduleReconnect) on a
 * stubbed object with fake collaborators. The idle/jellyfin pollers and the
 * managed-voice-client grace timer are stubbed so the ONLY fake timers alive
 * in these tests are the reconnect timers under test — that is what makes the
 * `vi.getTimerCount()` leak assertions meaningful.
 */

function makeStubLogger(): Logger {
  const logger = {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  } as unknown as Record<string, unknown>;
  logger.child = () => logger;
  return logger as unknown as Logger;
}

function makeFakeTsClient() {
  const tsClient = new EventEmitter() as any;
  tsClient.connect = vi.fn(async () => {
    tsClient.emit("connected");
  });
  tsClient.disconnect = vi.fn(() => {
    tsClient.emit("disconnected");
  });
  tsClient.getResolvedVoiceEndpoint = () => null;
  tsClient.getClientId = () => 1;
  tsClient.getClientUid = () => "uid";
  tsClient.getChannelId = () => 11n;
  tsClient.sendVoiceData = vi.fn();
  tsClient.getClientsInChannel = vi.fn(async () => []);
  return tsClient;
}

function makeBot(tsClient: any = makeFakeTsClient()) {
  const player = new EventEmitter() as any;
  player.getState = () => "idle";
  player.getPlaybackSessionId = () => 1;
  player.stop = vi.fn();
  player.pause = vi.fn();
  player.resume = vi.fn();
  const bot = Object.assign(Object.create(BotInstance.prototype), {
    id: "bot",
    name: "Bot",
    tsClient,
    player,
    queue: new PlayQueue(),
    openProtocol: { reset: vi.fn(), scheduleAnnounce: vi.fn() },
    spotifyController: { stop: vi.fn() },
    jellyfinReporter: null,
    snapshotTimer: null,
    connected: false,
    lifecycleGeneration: 0,
    disconnectEmitted: false,
    autoReconnectEnabled: false,
    reconnectTimer: null,
    reconnectDelayMs: 5_000,
    autoPaused: false,
    idleTimer: null,
    currentSourceIsSpotify: false,
    streamRecovery: null,
    voiceDucking: { reset: vi.fn(), removeSpeaker: vi.fn(), handleVoiceActivity: vi.fn() },
    managedVoiceClients: new ManagedVoiceClientRegistry(),
    configuredVoiceServerScope: { host: "localhost", voicePort: 9987 },
    voiceServerScope: { host: "localhost", voicePort: 9987 },
    profileManager: { onConnect: vi.fn(), onChannelMoved: vi.fn(async () => {}) },
    registerManagedVoiceClient: vi.fn(),
    unregisterManagedVoiceClient: vi.fn(),
    restoreQueueFromSnapshot: vi.fn(async () => {}),
    _startIdlePoller: vi.fn(),
    _cancelIdleTimer: vi.fn(),
    _startJellyfinReportPoller: vi.fn(),
    localProvider: {},
    config: {},
    logger: makeStubLogger(),
    emit: vi.fn(),
  }) as any;
  bot.setupTsEvents();
  return { bot, tsClient };
}

/** Minimal stand-in for the SDK client injected through TS3Client's
 *  sdkClientFactory test seam. */
function makeFakeSdkClient() {
  const sdk = new EventEmitter() as any;
  sdk.clientID = 42;
  sdk.uid = "fake-uid";
  sdk.connect = vi.fn(async () => {});
  sdk.disconnect = vi.fn(async () => {});
  return sdk;
}

let randomSpy: { mockReturnValue: (v: number) => unknown };

beforeEach(() => {
  vi.useFakeTimers();
  // Jitter factor = 1 + 0.2*(2*0.5-1) = exactly 1.0 → deterministic delays.
  randomSpy = vi.spyOn(Math, "random").mockReturnValue(0.5);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("BotInstance auto-reconnect backoff", () => {
  it("retries with 5→10→20→40→60→60s backoff after an unexpected drop", async () => {
    const { bot, tsClient } = makeBot();
    await bot.connect();
    expect(bot.connected).toBe(true);

    tsClient.connect.mockRejectedValue(new Error("Connection refused"));
    tsClient.emit("disconnected"); // the network died on its own
    expect(bot.connected).toBe(false);

    // ±20% jitter is neutralised (factor 1.0) so each delay is exact.
    for (const delayMs of [5_000, 10_000, 20_000, 40_000, 60_000, 60_000]) {
      tsClient.connect.mockClear();
      await vi.advanceTimersByTimeAsync(delayMs - 1);
      expect(tsClient.connect).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(tsClient.connect).toHaveBeenCalledTimes(1);
      // Retries keep the bot reported as disconnected to the WebUI.
      expect(bot.connected).toBe(false);
    }
    // Still retrying after the 6th failure — the loop is unbounded.
    expect(vi.getTimerCount()).toBe(1);
  });

  it("keeps jitter within ±20% and never above 60s × 1.2", async () => {
    randomSpy.mockReturnValue(1); // jitter factor = 1.2 (upper edge)
    const { bot, tsClient } = makeBot();
    await bot.connect();
    tsClient.connect.mockRejectedValue(new Error("down"));
    tsClient.emit("disconnected");

    // Bases 5/10/20/40/60s × 1.2; the capped base must never exceed 72s.
    for (const delayMs of [6_000, 12_000, 24_000, 48_000, 72_000, 72_000]) {
      tsClient.connect.mockClear();
      await vi.advanceTimersByTimeAsync(delayMs - 1);
      expect(tsClient.connect).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(tsClient.connect).toHaveBeenCalledTimes(1);
    }

    randomSpy.mockReturnValue(0); // jitter factor = 0.8 (lower edge)
    const second = makeBot();
    await second.bot.connect();
    second.tsClient.connect.mockRejectedValue(new Error("down"));
    second.tsClient.emit("disconnected");
    second.tsClient.connect.mockClear();
    await vi.advanceTimersByTimeAsync(3_999);
    expect(second.tsClient.connect).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(second.tsClient.connect).toHaveBeenCalledTimes(1);
  });

  it("resets the backoff to 5s after a successful reconnect", async () => {
    const { bot, tsClient } = makeBot();
    await bot.connect();
    tsClient.connect.mockRejectedValue(new Error("down"));
    tsClient.emit("disconnected");
    await vi.advanceTimersByTimeAsync(5_000); // attempt 1 fails → next base 10s
    tsClient.connect.mockImplementation(async () => {
      tsClient.emit("connected");
    });
    await vi.advanceTimersByTimeAsync(10_000); // attempt 2 succeeds
    expect(bot.connected).toBe(true);

    // A fresh drop must start again from the 5s base, not from 20s.
    tsClient.connect.mockRejectedValue(new Error("down again"));
    tsClient.emit("disconnected");
    tsClient.connect.mockClear();
    await vi.advanceTimersByTimeAsync(4_999);
    expect(tsClient.connect).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(tsClient.connect).toHaveBeenCalledTimes(1);
  });
});

describe("BotInstance explicit stop never reconnects", () => {
  it("does not schedule a reconnect after disconnect() (user stop)", async () => {
    const { bot, tsClient } = makeBot();
    await bot.connect();
    tsClient.connect.mockClear();

    bot.disconnect(); // WebUI stop / stopBot / removeBot / shutdown all land here

    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(600_000);
    expect(tsClient.connect).not.toHaveBeenCalled();
  });

  it("clears a pending reconnect timer on disconnect() — no leaked timers", async () => {
    const { bot, tsClient } = makeBot();
    await bot.connect();
    tsClient.emit("disconnected"); // drop arms a reconnect timer
    expect(vi.getTimerCount()).toBe(1);

    bot.disconnect(); // user stops the bot while the retry is pending

    expect(vi.getTimerCount()).toBe(0);
    tsClient.connect.mockClear();
    await vi.advanceTimersByTimeAsync(600_000);
    expect(tsClient.connect).not.toHaveBeenCalled();
  });

  it("stops retrying when disconnect() lands while a reconnect attempt is in flight", async () => {
    const { bot, tsClient } = makeBot();
    await bot.connect();
    let rejectAttempt: ((err: Error) => void) | undefined;
    tsClient.connect.mockImplementation(
      () => new Promise((_res, rej) => { rejectAttempt = rej; })
    );
    tsClient.emit("disconnected");
    await vi.advanceTimersByTimeAsync(5_000); // attempt in flight (hangs)

    bot.disconnect();
    rejectAttempt?.(new Error("aborted"));
    await vi.advanceTimersByTimeAsync(600_000);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("BotInstance 521 too-many-clones handling", () => {
  const cases: Array<[string, () => Error]> = [
    ["ServerError-shaped (code 521)", () => Object.assign(new Error("TeamSpeak server error: too many clones already connected (code 521)"), { code: 521 })],
    ["message-only (too many clones)", () => new Error("connect failed: too many clones already connected")],
    ["bare code 521 on a wrapped error", () => Object.assign(new Error("connect failed"), { code: 521 })],
    ["cause chain carries the 521", () => new Error("wrapper", { cause: Object.assign(new Error("inner"), { code: 521 }) })],
  ];

  it.each(cases)("forces the next backoff to ≥60s after %s", async (_name, makeErr) => {
    const { bot, tsClient } = makeBot();
    await bot.connect();
    tsClient.connect.mockRejectedValue(makeErr());
    tsClient.emit("disconnected");

    await vi.advanceTimersByTimeAsync(5_000); // first attempt bounces off 521
    tsClient.connect.mockClear();
    // The zombie session is not reaped yet — the next attempt must wait 60s.
    await vi.advanceTimersByTimeAsync(59_999);
    expect(tsClient.connect).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(tsClient.connect).toHaveBeenCalledTimes(1);
  });

  it("a non-521 failure keeps the normal backoff (no 60s jump)", async () => {
    const { bot, tsClient } = makeBot();
    await bot.connect();
    tsClient.connect.mockRejectedValue(new Error("ECONNREFUSED"));
    tsClient.emit("disconnected");
    await vi.advanceTimersByTimeAsync(5_000);
    tsClient.connect.mockClear();
    await vi.advanceTimersByTimeAsync(9_999);
    expect(tsClient.connect).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(tsClient.connect).toHaveBeenCalledTimes(1);
  });
});

describe("BotInstance reconnect reuses the saved connection parameters", () => {
  // Real TS3Client (via its sdkClientFactory seam) inside the bot, so the
  // assertion covers the whole path: reconnect → TS3Client.connect() →
  // joinChannel with the SAVED channel parameters.

  function makeRealTsClientBot(tsOptions: Record<string, unknown>) {
    const created: any[] = [];
    const tsClient = new TS3Client(
      {
        host: "sh.teamspeak.work",
        port: 10108,
        queryPort: 10011,
        nickname: "bot",
        serverProtocol: "ts3", // skip real protocol detection (no network)
        sdkClientFactory: () => {
          const sdk = makeFakeSdkClient();
          created.push(sdk);
          return sdk;
        },
        ...tsOptions,
      } as any,
      makeStubLogger()
    );
    const joinSpy = vi.spyOn(tsClient, "joinChannel").mockResolvedValue(undefined);
    const { bot } = makeBot(tsClient);
    return { bot, tsClient, joinSpy, created };
  }

  /** Emit the drop the way the SDK does: sdk "disconnected" → wrapper emits. */
  function drop(tsClient: any, sdk: any) {
    sdk.emit("disconnected", { error: new Error("Connection closed") });
  }

  it("① with channelId=11: reconnect re-joins channel 11 with the saved password", async () => {
    const { bot, joinSpy, created } = makeRealTsClientBot({
      channelId: "11",
      channelPassword: "7777",
    });
    await bot.connect();
    expect(joinSpy).toHaveBeenCalledWith("11", "7777");
    joinSpy.mockClear();

    drop(null, created[0]); // unexpected drop
    expect(bot.connected).toBe(false);

    await vi.advanceTimersByTimeAsync(5_000); // reconnect attempt
    expect(bot.connected).toBe(true);
    // The retry dialed with the SAME tsOptions — same channel, same password.
    expect(joinSpy).toHaveBeenCalledWith("11", "7777");
  });

  it("② with channelId and defaultChannel both empty: reconnect never calls joinChannel", async () => {
    const { bot, joinSpy, created } = makeRealTsClientBot({
      channelId: undefined,
      defaultChannel: undefined,
    });
    await bot.connect();
    expect(joinSpy).not.toHaveBeenCalled();
    joinSpy.mockClear();

    drop(null, created[0]);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(bot.connected).toBe(true);
    // No channel forced — the server decides, exactly like the first connect.
    expect(joinSpy).not.toHaveBeenCalled();
  });
});
