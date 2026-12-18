import { describe, expect, it, vi } from "vitest";
import { writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Logger } from "../logger.js";
import {
  YT_LIVE_RETRY_DELAY_MS,
  YT_LIVE_TIMEOUT_MS,
  YOUTUBE_LIVE_GROUP,
  YouTubeLiveResolver,
  configureYouTubeSource,
  resetYouTubeSourceConfig,
  isYouTubeLiveUrl,
  selectYtLiveFormat,
  type YtLiveRunner,
} from "./youtube.js";

const logger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  child: () => logger,
} as unknown as Logger;

/** A real-shaped live info JSON (实测 2026-12-16，房间 rFZHOHl-L8A). */
function liveInfo(over: Record<string, unknown> = {}) {
  return {
    id: "rFZHOHl-L8A",
    title: "lofi hip hop radio",
    is_live: true,
    live_status: "is_live",
    duration: null,
    url: "https://manifest.googlevideo.com/api/manifest/hls_playlist/top",
    http_headers: { "User-Agent": "Mozilla/5.0", "Sec-Fetch-Mode": "navigate" },
    formats: [
      { format_id: "233", format_note: "Default, low", protocol: "m3u8_native", vcodec: "none", url: "https://manifest.googlevideo.com/audio-low" },
      { format_id: "234", format_note: "Default, high", protocol: "m3u8_native", vcodec: "none", url: "https://manifest.googlevideo.com/audio-high" },
      { format_id: "91", protocol: "m3u8_native", vcodec: "avc1.42C00B", tbr: 290, url: "https://manifest.googlevideo.com/muxed-144p" },
      { format_id: "229", protocol: "m3u8_native", vcodec: "avc1.4D4015", tbr: 546, url: "https://manifest.googlevideo.com/muxed-240p" },
    ],
    ...over,
  };
}

function runnerWith(r: Partial<Awaited<ReturnType<YtLiveRunner>>> | (() => Partial<Awaited<ReturnType<YtLiveRunner>>>)): YtLiveRunner {
  return vi.fn(async () => (typeof r === "function" ? r() : r)) as unknown as YtLiveRunner;
}

function makeResolver(over: Partial<ConstructorParameters<typeof YouTubeLiveResolver>[0]> = {}) {
  return new YouTubeLiveResolver({ logger, sleep: async () => {}, ...over });
}

// ---------------------------------------------------------------------------

describe("isYouTubeLiveUrl", () => {
  it("accepts the YouTube host family over http(s)", () => {
    for (const url of [
      "https://www.youtube.com/watch?v=rFZHOHl-L8A",
      "https://youtube.com/live/abc",
      "https://m.youtube.com/watch?v=abc",
      "https://music.youtube.com/watch?v=abc",
      "https://youtu.be/rFZHOHl-L8A",
      "http://www.youtu.be/rFZHOHl-L8A",
    ]) {
      expect(isYouTubeLiveUrl(url), url).toBe(true);
    }
  });

  it("rejects other hosts, non-http schemes, and junk", () => {
    for (const bad of [
      "https://live.bilibili.com/27519423",
      "https://example.com/watch?v=abc",
      "ftp://youtube.com/x",
      "javascript:x",
      "not a url",
      "",
      null,
      undefined,
      42,
      {},
    ]) {
      expect(isYouTubeLiveUrl(bad as unknown), String(bad)).toBe(false);
    }
  });

  it("group constant is what the import normalizer uses", () => {
    expect(YOUTUBE_LIVE_GROUP).toBe("YouTube直播");
  });
});

describe("selectYtLiveFormat", () => {
  it("prefers the audio-only HLS manifest (music scenario: ~1/10 bandwidth)", () => {
    const picked = selectYtLiveFormat(liveInfo()) as any;
    expect(picked.url).toBe("https://manifest.googlevideo.com/audio-high");
    expect(picked.format_id).toBe("234");
  });

  it("falls back to muxed HLS (avc first, then higher bitrate) when no audio-only档", () => {
    const info = liveInfo({
      formats: [
        { format_id: "91", protocol: "m3u8_native", vcodec: "avc1.42C00B", tbr: 290, url: "u144" },
        { format_id: "229", protocol: "m3u8_native", vcodec: "avc1.4D4015", tbr: 546, url: "u240" },
        { format_id: "300", protocol: "m3u8_native", vcodec: "hevc1.4D4015", tbr: 900, url: "uhevc" },
      ],
    });
    expect((selectYtLiveFormat(info) as any).url).toBe("u240");
  });

  it("audio-only beats muxed regardless of protocol (first criterion dominates)", () => {
    const info = liveInfo({
      formats: [
        { format_id: "a", protocol: "https", vcodec: "none", url: "u-dash-audio" },
        { format_id: "b", protocol: "m3u8_native", vcodec: "avc1", tbr: 100, url: "u-hls-muxed" },
      ],
    });
    // audio-only wins on the first criterion regardless of protocol.
    expect((selectYtLiveFormat(info) as any).url).toBe("u-dash-audio");
  });

  it("falls back to a top-level url when there are no usable formats", () => {
    const info = { url: "https://top.example/s", formats: [] };
    expect((selectYtLiveFormat(info) as any).url).toBe("https://top.example/s");
  });

  it("returns null for junk", () => {
    expect(selectYtLiveFormat(null)).toBeNull();
    expect(selectYtLiveFormat({})).toBeNull();
    expect(selectYtLiveFormat({ formats: [{ url: "" }] })).toBeNull();
  });
});

describe("YouTubeLiveResolver.resolve — live outcomes", () => {
  it("resolves a live stream: audio-only manifest URL + info-level headers, no bypassProxy", async () => {
    const runner = runnerWith({ stdout: JSON.stringify(liveInfo()), stderr: "", code: 0 });
    const r = makeResolver({ runner });
    const res = await r.resolve("https://www.youtube.com/watch?v=rFZHOHl-L8A");
    expect(res.url).toBe("https://manifest.googlevideo.com/audio-high");
    // 实测 YouTube 直播的头在 info 级（格式级缺省）。
    expect(res.headers?.["User-Agent"]).toBe("Mozilla/5.0");
    // YouTube 必须走代理：绝不标记 bypassProxy，而是 requireProxy
    // （RadioProvider 透传 → applyStreamProxy 挂 youtubeProxy，回退 radioProxy）。
    expect(res.bypassProxy).toBeUndefined();
    expect(res.requireProxy).toBe(true);
    expect(res.notLive).toBeUndefined();
    // 子进程参数与环境：-J 元数据 + 30s 超时。
    const [args, opts] = (runner as unknown as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(args).toEqual(["https://www.youtube.com/watch?v=rFZHOHl-L8A", "-J", "--no-warnings", "--quiet"]);
    expect(opts.timeoutMs).toBe(YT_LIVE_TIMEOUT_MS);
  });

  it("injects the configured proxy into the yt-dlp subprocess env", async () => {
    let seenEnv: NodeJS.ProcessEnv | undefined;
    const runner: YtLiveRunner = vi.fn(async (_args, opts) => {
      seenEnv = opts.env;
      return { stdout: JSON.stringify(liveInfo()), stderr: "", code: 0 };
    }) as unknown as YtLiveRunner;
    const r = makeResolver({ runner, proxy: "http://proxy.example:8080" });
    await r.resolve("https://youtu.be/rFZHOHl-L8A");
    expect(seenEnv!.HTTP_PROXY).toBe("http://proxy.example:8080");
    expect(seenEnv!.HTTPS_PROXY).toBe("http://proxy.example:8080");
    expect(seenEnv!.http_proxy).toBe("http://proxy.example:8080");
    expect(seenEnv!.https_proxy).toBe("http://proxy.example:8080");
  });

  it("appends --cookies to the yt-dlp args when a cookie file is configured", async () => {
    const runner = runnerWith({ stdout: JSON.stringify(liveInfo()), stderr: "", code: 0 });
    const r = makeResolver({ runner });
    const cookiePath = join(tmpdir(), `yt-live-cookies-${process.pid}.txt`);
    writeFileSync(cookiePath, "# Netscape HTTP Cookie File\n");
    try {
      configureYouTubeSource({ cookiesPath: cookiePath });
      await r.resolve("https://youtu.be/rFZHOHl-L8A");
      const [args] = (runner as unknown as ReturnType<typeof vi.fn>).mock.calls[0];
      expect(args).toEqual([
        "https://youtu.be/rFZHOHl-L8A",
        "-J",
        "--no-warnings",
        "--quiet",
        "--cookies",
        cookiePath,
      ]);
    } finally {
      resetYouTubeSourceConfig();
      rmSync(cookiePath, { force: true });
    }
  });

  it("leaves the env untouched when no proxy is configured", async () => {
    let seenEnv: NodeJS.ProcessEnv | undefined;
    const runner: YtLiveRunner = vi.fn(async (_args, opts) => {
      seenEnv = opts.env;
      return { stdout: JSON.stringify(liveInfo()), stderr: "", code: 0 };
    }) as unknown as YtLiveRunner;
    const r = makeResolver({ runner, proxy: "" });
    await r.resolve("https://youtu.be/rFZHOHl-L8A");
    // 继承本进程环境（不显式注入代理变量）。
    expect(seenEnv!.HTTP_PROXY).toBe(process.env.HTTP_PROXY);
  });

  it("prefers format-level http_headers over info-level", async () => {
    const info = liveInfo();
    (info.formats as any[])[1].http_headers = { Referer: "https://www.youtube.com/" };
    const r = makeResolver({ runner: runnerWith({ stdout: JSON.stringify(info), stderr: "", code: 0 }) });
    const res = await r.resolve("https://youtu.be/rFZHOHl-L8A");
    expect(res.headers?.Referer).toBe("https://www.youtube.com/");
  });

  it("strips CR/LF from passthrough headers (ffmpeg -headers injection guard)", async () => {
    const info = liveInfo({ http_headers: { Referer: "https://x.example/\r\nX-Evil: 1" } });
    const r = makeResolver({ runner: runnerWith({ stdout: JSON.stringify(info), stderr: "", code: 0 }) });
    const res = await r.resolve("https://youtu.be/rFZHOHl-L8A");
    expect(res.headers?.Referer).not.toContain("\r");
    expect(res.headers?.Referer).not.toContain("\n");
    expect(res.headers?.["X-Evil"]).toBeUndefined();
  });

  it("omits headers entirely when yt-dlp gives none", async () => {
    const info = liveInfo({ http_headers: undefined });
    const r = makeResolver({ runner: runnerWith({ stdout: JSON.stringify(info), stderr: "", code: 0 }) });
    const res = await r.resolve("https://youtu.be/rFZHOHl-L8A");
    expect(res.url).toBeTruthy();
    expect(res.headers).toBeUndefined();
  });

  it("rejects a non-YouTube input without touching the subprocess", async () => {
    const runner = runnerWith({ stdout: "{}", stderr: "", code: 0 });
    const r = makeResolver({ runner });
    const res = await r.resolve("https://live.bilibili.com/27519423");
    expect(res.error).toContain("不是有效的 YouTube");
    expect(runner).not.toHaveBeenCalled();
  });
});

describe("YouTubeLiveResolver.resolve — non-live outcomes", () => {
  it("treats an upcoming stream as notLive (未开播，不计失败)", async () => {
    const info = liveInfo({ is_live: false, live_status: "is_upcoming", formats: [] });
    const r = makeResolver({ runner: runnerWith({ stdout: JSON.stringify(info), stderr: "", code: 0 }) });
    const res = await r.resolve("https://youtu.be/rFZHOHl-L8A");
    expect(res.notLive).toBe(true);
    expect(res.url).toBeUndefined();
  });

  it("treats was_live as a counted failure 「直播已结束」 (not notLive)", async () => {
    const info = liveInfo({ is_live: false, live_status: "was_live" });
    const r = makeResolver({ runner: runnerWith({ stdout: JSON.stringify(info), stderr: "", code: 0 }) });
    const res = await r.resolve("https://youtu.be/rFZHOHl-L8A");
    expect(res.error).toBe("直播已结束");
    expect(res.notLive).toBeUndefined(); // 关键差异：普通失败，计入死台标记
  });

  it("treats a plain VOD as a counted failure (永远不会播的直播台)", async () => {
    const info = liveInfo({ is_live: false, live_status: undefined });
    delete (info as any).live_status;
    const r = makeResolver({ runner: runnerWith({ stdout: JSON.stringify(info), stderr: "", code: 0 }) });
    const res = await r.resolve("https://youtu.be/rFZHOHl-L8A");
    expect(res.error).toContain("不是一场直播");
    expect(res.notLive).toBeUndefined();
  });

  it("maps the real ended-stream stderr marker to 「直播已结束」 without retry", async () => {
    // 实测（2026-12-16）：纯直播无回放 → rc=1 + "This live stream recording is not available."
    const runner = runnerWith({
      stdout: "",
      stderr: "ERROR: [youtube] jfKfPfyJRdk: This live stream recording is not available.",
      code: 1,
    });
    const r = makeResolver({ runner });
    const res = await r.resolve("https://www.youtube.com/watch?v=jfKfPfyJRdk");
    expect(res.error).toBe("直播已结束");
    expect(runner).toHaveBeenCalledTimes(1); // 确定性结局：不烧重试
  });

  it("maps 'streamer is not live'-style stderr to notLive", async () => {
    const r = makeResolver({
      runner: runnerWith({ stdout: "", stderr: "ERROR: [youtube] xx: Stream is not live right now", code: 1 }),
    });
    const res = await r.resolve("https://youtu.be/rFZHOHl-L8A");
    expect(res.notLive).toBe(true);
  });

  it("a missing yt-dlp binary is a fatal failure (no bounded retry)", async () => {
    const runner = runnerWith({ stdout: "", stderr: "", code: null, spawnError: "yt-dlp 未安装（bin/ 或 PATH 中找不到）" });
    const r = makeResolver({ runner });
    const res = await r.resolve("https://youtu.be/rFZHOHl-L8A");
    expect(res.error).toContain("未安装");
    expect(runner).toHaveBeenCalledTimes(1);
  });
});

describe("YouTubeLiveResolver.resolve — transient failures & bounded retry", () => {
  it("retries exactly once after the bounded delay, then reports failure", async () => {
    const runner = runnerWith({ stdout: "", stderr: "curl: (7) Failed to connect", code: 1 });
    const sleep = vi.fn(async () => {});
    const r = makeResolver({ runner, sleep });
    const res = await r.resolve("https://youtu.be/rFZHOHl-L8A");
    expect(runner).toHaveBeenCalledTimes(2); // 1 + 1 bounded retry
    expect(sleep).toHaveBeenCalledExactlyOnceWith(YT_LIVE_RETRY_DELAY_MS);
    expect(res.error).toContain("Failed to connect");
    // 未配代理时附带排查提示（【本地新增】提示语已改为「YouTube/电台代理」）。
    expect(res.error).toContain("未配置");
  });

  it("no proxy hint when a proxy IS configured", async () => {
    const runner = runnerWith({ spawnError: "yt-dlp 解析超时（30s）", code: null });
    const r = makeResolver({ runner, proxy: "http://proxy.example:8080" });
    const res = await r.resolve("https://youtu.be/rFZHOHl-L8A");
    expect(res.error).toContain("超时");
    expect(res.error).not.toContain("radioProxy");
  });

  it("invalid JSON from yt-dlp is transient (retried once)", async () => {
    const runner = runnerWith({ stdout: "not json", stderr: "", code: 0 });
    const sleep = vi.fn(async () => {});
    const r = makeResolver({ runner, sleep });
    const res = await r.resolve("https://youtu.be/rFZHOHl-L8A");
    expect(runner).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledTimes(1);
    expect(res.error).toContain("不是有效 JSON");
  });

  it("a runner that throws is contained (never rejects out of resolve)", async () => {
    const runner: YtLiveRunner = vi.fn(async () => {
      throw new Error("EACCES");
    }) as unknown as YtLiveRunner;
    const r = makeResolver({ runner });
    const res = await r.resolve("https://youtu.be/rFZHOHl-L8A");
    expect(res.error).toContain("EACCES");
  });

  it("recovers when the second attempt succeeds", async () => {
    const runner: YtLiveRunner = vi.fn()
      .mockResolvedValueOnce({ stdout: "", stderr: "transient", code: 1 })
      .mockResolvedValueOnce({ stdout: JSON.stringify(liveInfo()), stderr: "", code: 0 });
    const r = makeResolver({ runner });
    const res = await r.resolve("https://youtu.be/rFZHOHl-L8A");
    expect(res.url).toBe("https://manifest.googlevideo.com/audio-high");
    expect(runner).toHaveBeenCalledTimes(2);
  });
});