import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import pino from "pino";
import type { BotManager } from "../bot/manager.js";
import type { MusicProvider } from "../music/provider.js";
import { createDatabase, type BotDatabase } from "../data/database.js";
import { getDefaultConfig } from "../data/config.js";
import { createAvatarStore } from "../data/avatars.js";

/**
 * `createWebServer` used to call `server.listen(port, cb)`, which makes Node
 * bind every interface. The fix passes an explicit host; this test pins both
 * the option plumbing and the two-argument `listen` call so a regression can't
 * silently re-expose the WebUI on 0.0.0.0.
 */
const httpMock = vi.hoisted(() => {
  const listen = vi.fn(
    (_port: number, _host: string, callback?: () => void) => {
      // Mirror Node: the callback fires once the server is listening.
      if (callback) callback();
      return fakeServer;
    },
  );
  const on = vi.fn();
  const fakeServer = { listen, on, close: vi.fn() };
  const createServer = vi.fn(() => fakeServer);
  return { listen, on, createServer, fakeServer };
});

vi.mock("node:http", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:http")>();
  return {
    ...actual,
    default: { ...actual, createServer: httpMock.createServer },
    createServer: httpMock.createServer,
  };
});

// Import AFTER the mock so the module picks up the fake createServer.
const { createWebServer } = await import("./server.js");

describe("createWebServer bind address", () => {
  let db: BotDatabase;
  let tmpDir: string;

  const stubProvider = () => ({}) as unknown as MusicProvider;
  // setupWebSocket subscribes to EventEmitter events on the manager; only the
  // methods it touches need to exist here.
  const botManager = {
    getAllBots: () => [],
    on: () => botManager,
    removeListener: () => botManager,
  } as unknown as BotManager;

  beforeEach(() => {
    httpMock.listen.mockClear();
    httpMock.createServer.mockClear();
    db = createDatabase(":memory:");
    tmpDir = mkdtempSync(join(tmpdir(), "web-server-bind-"));
  });

  afterEach(() => {
    db.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  function buildWebServer(port: number, host: string) {
    return createWebServer({
      port,
      host,
      botManager,
      neteaseProvider: stubProvider(),
      qqProvider: stubProvider(),
      bilibiliProvider: stubProvider(),
      localProvider: stubProvider(),
      kugouProvider: stubProvider(),
      spotifyProvider: stubProvider(),
      jellyfinProvider: stubProvider(),
      radioProvider: stubProvider(),
      database: db,
      config: { ...getDefaultConfig(), webPort: port, webHost: host },
      configPath: join(tmpDir, "config.json"),
      logger: pino({ level: "silent" }),
      avatarStore: createAvatarStore(tmpDir),
    });
  }

  it("passes the configured host to server.listen", async () => {
    const ws = buildWebServer(3123, "127.0.0.1");
    await ws.start();
    expect(httpMock.listen).toHaveBeenCalledTimes(1);
    expect(httpMock.listen.mock.calls[0][0]).toBe(3123);
    expect(httpMock.listen.mock.calls[0][1]).toBe("127.0.0.1");
    expect(typeof httpMock.listen.mock.calls[0][2]).toBe("function");
    ws.stop();
  });

  it("forwards a non-default host unchanged", async () => {
    const ws = buildWebServer(4444, "0.0.0.0");
    await ws.start();
    expect(httpMock.listen.mock.calls[0][1]).toBe("0.0.0.0");
    ws.stop();
  });
});
