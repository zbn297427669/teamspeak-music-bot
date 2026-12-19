// 【本地新增】队列预热测试（prewarm.ts）：触发条件（仅 YT 平台 / 缓存未命中）、
// 并发上限 1、失败静默、假 queue / 假 logger 容忍。mock 掉 ytdlp.js，不起真子进程。
import { describe, it, expect, vi, beforeEach } from "vitest";

const h = vi.hoisted(() => ({
  resolve: vi.fn(async (_id: string): Promise<string | null> => `https://stream.test/x`),
  cached: vi.fn((_id: string) => false),
}));

vi.mock("./ytdlp.js", () => ({
  resolveYtAudioUrl: h.resolve,
  hasCachedYtAudioUrl: h.cached,
}));

import {
  prewarmNextQueueAudio,
  isPrewarmInFlight,
  resetPrewarmState,
} from "./prewarm.js";
import type { QueuedSong } from "../audio/queue.js";

function song(id: string, platform: QueuedSong["platform"]): QueuedSong {
  return {
    id,
    name: "n",
    artist: "a",
    album: "al",
    platform,
    coverUrl: "c",
    duration: 100,
  };
}

const flush = () => new Promise((r) => setImmediate(r));

describe("prewarmNextQueueAudio", () => {
  let logger: any;

  beforeEach(() => {
    logger = { debug: vi.fn(), warn: vi.fn(), info: vi.fn(), error: vi.fn() };
    h.resolve.mockReset();
    h.resolve.mockImplementation(async (id: string) => `https://stream.test/${id}`);
    h.cached.mockReset();
    h.cached.mockReturnValue(false);
    resetPrewarmState();
  });

  it("fires resolveYtAudioUrl with the next song's id for youtube", async () => {
    const q = { peekNext: () => song("abc123def45", "youtube") };
    expect(prewarmNextQueueAudio(q as any, logger)).toBe(true);
    expect(h.resolve).toHaveBeenCalledWith("abc123def45");
    expect(isPrewarmInFlight()).toBe(true);
    await flush();
    expect(isPrewarmInFlight()).toBe(false);
    expect(logger.debug).toHaveBeenCalled();
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("fires for ytmusic too（与 YouTube 共用取流缓存）", async () => {
    const q = { peekNext: () => song("vIdOTrKmAcs", "ytmusic") };
    expect(prewarmNextQueueAudio(q as any, logger)).toBe(true);
    expect(h.resolve).toHaveBeenCalledWith("vIdOTrKmAcs");
    await flush();
  });

  it.each(["netease", "qq", "bilibili", "kugou", "local", "spotify", "jellyfin", "radio"])(
    "never touches %s（非 YT 平台零改动）",
    async (platform) => {
      const q = { peekNext: () => song("x1", platform as QueuedSong["platform"]) };
      expect(prewarmNextQueueAudio(q as any, logger)).toBe(false);
      expect(h.resolve).not.toHaveBeenCalled();
      expect(isPrewarmInFlight()).toBe(false);
    },
  );

  it("skips when the cache already holds the url（缓存命中不预热）", () => {
    h.cached.mockReturnValue(true);
    const q = { peekNext: () => song("cached12345", "youtube") };
    expect(prewarmNextQueueAudio(q as any, logger)).toBe(false);
    expect(h.cached).toHaveBeenCalledWith("cached12345");
    expect(h.resolve).not.toHaveBeenCalled();
  });

  it("skips when there is no next song（队尾 / 空队列）", () => {
    expect(prewarmNextQueueAudio({ peekNext: () => null } as any, logger)).toBe(false);
    expect(h.resolve).not.toHaveBeenCalled();
  });

  it("skips a next song without an id", () => {
    const q = { peekNext: () => ({ ...song("", "youtube"), id: "" }) };
    expect(prewarmNextQueueAudio(q as any, logger)).toBe(false);
    expect(h.resolve).not.toHaveBeenCalled();
  });

  it("concurrency cap 1：上一轮未完成不叠加、不排队", async () => {
    let release!: (v: string) => void;
    h.resolve.mockImplementationOnce(
      () => new Promise<string>((res) => { release = res; }),
    );
    const q = { peekNext: () => song("inflight123", "youtube") };

    expect(prewarmNextQueueAudio(q as any, logger)).toBe(true);
    expect(isPrewarmInFlight()).toBe(true);
    // 第二轮：直接放弃（返回 false），resolve 不被再次调用——不积压。
    expect(prewarmNextQueueAudio(q as any, logger)).toBe(false);
    expect(h.resolve).toHaveBeenCalledTimes(1);

    release("https://stream.test/inflight123");
    await flush();
    expect(isPrewarmInFlight()).toBe(false);
    // 上一轮落地后可以再发起。
    expect(prewarmNextQueueAudio(q as any, logger)).toBe(true);
    expect(h.resolve).toHaveBeenCalledTimes(2);
    await flush();
  });

  it("失败静默：resolve 返回 null 只 debug、不 warn、不 throw", async () => {
    h.resolve.mockResolvedValue(null);
    const q = { peekNext: () => song("nullres1234", "youtube") };
    expect(() => prewarmNextQueueAudio(q as any, logger)).not.toThrow();
    await flush();
    expect(logger.warn).not.toHaveBeenCalled();
    expect(isPrewarmInFlight()).toBe(false);
  });

  it("失败静默：resolve 意外 reject 只 warn 一条、闸释放、无未捕获异常", async () => {
    h.resolve.mockRejectedValue(new Error("yt-dlp exploded"));
    const q = { peekNext: () => song("reject12345", "youtube") };
    expect(() => prewarmNextQueueAudio(q as any, logger)).not.toThrow();
    await flush();
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn.mock.calls[0][1]).toContain("队列预热失败");
    expect(isPrewarmInFlight()).toBe(false);
    // reject 后不影响下一次预热。
    h.resolve.mockResolvedValue("https://stream.test/ok");
    expect(prewarmNextQueueAudio(q as any, logger)).toBe(true);
    await flush();
  });

  it("容忍假 queue / 假 logger（假 BotInstance 测试对象上也不炸）", () => {
    expect(prewarmNextQueueAudio(undefined, logger)).toBe(false);
    expect(prewarmNextQueueAudio(null, logger)).toBe(false);
    expect(prewarmNextQueueAudio({}, logger)).toBe(false); // 无 peekNext
    expect(
      prewarmNextQueueAudio(
        { peekNext: () => { throw new Error("boom"); } } as any,
        logger,
      ),
    ).toBe(false);
    expect(h.resolve).not.toHaveBeenCalled();
    // logger 缺席也不炸（预热照常发起，日志静默）。
    const q = { peekNext: () => song("nologger123", "youtube") };
    expect(prewarmNextQueueAudio(q as any, undefined)).toBe(true);
    resetPrewarmState();
  });
});