import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Logger } from "../logger.js";
import {
  BILIBILI_LIVE_GROUP,
  BiliLiveResolver,
  biliDisplayName,
  bilibiliRoomId,
  bilibiliStationUrl,
  cleanHeaders,
  headersToFFmpegString,
  isBilibiliLiveUrl,
  selectBiliFormat,
  type YtDlpRunner,
} from "./bilibili-live.js";

const logger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  child: () => logger,
} as unknown as Logger;

// ---- temp dirs for buvid3 persistence (never the production data/) ----
const tempDirs: string[] = [];
function tempDataDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "bili-live-test-"));
  tempDirs.push(dir);
  return dir;
}
afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

// ---- fixtures -------------------------------------------------------------

/** A getRoomPlayInfo success payload with one pure-audio FLV candidate. */
function playinfoPayload(over: {
  code?: number;
  message?: string;
  liveStatus?: number | null;
  nestRoomInfo?: boolean;
  formats?: unknown[];
} = {}) {
  const {
    code = 0,
    message = "0",
    liveStatus = 1,
    nestRoomInfo = false,
    formats,
  } = over;
  const stream = formats ?? [
    {
      protocol_name: "http_stream",
      format: [
        {
          format_name: "flv",
          codec: [
            {
              codec_name: "avc", // untrustworthy under only_audio=1 — must NOT filter on it
              base_url: "live-27519423-1699999999.m4s?",
              url_info: [
                { host: "https://a1--etc-d3-live-blizzard01.bilivideo.com/", extra: "exp=1" },
              ],
            },
          ],
        },
      ],
    },
  ];
  const data: Record<string, unknown> = { playurl_info: { playurl: { stream } } };
  if (nestRoomInfo) {
    data.room_info = { live_status: liveStatus };
  } else if (liveStatus !== null && liveStatus !== undefined) {
    data.live_status = liveStatus;
  }
  return { code, message, data };
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

/** Sequential fetch responses; records every (url, headers) pair. */
function seqFetch(...responses: Array<unknown | (() => unknown)>) {
  const calls: Array<{ url: string; headers: Record<string, string> }> = [];
  let i = 0;
  const fetchImpl = vi.fn(async (url: any, init: any) => {
    calls.push({ url: String(url), headers: (init?.headers ?? {}) as Record<string, string> });
    const r = responses[Math.min(i, responses.length - 1)];
    i++;
    const value = typeof r === "function" ? (r as any)() : r;
    if (value instanceof Response) return value;
    return jsonResponse(value);
  });
  return { fetchImpl: fetchImpl as unknown as typeof fetch, calls };
}

function ytdlpResult(r: Partial<Awaited<ReturnType<YtDlpRunner>>> = {}): YtDlpRunner {
  return vi.fn(async () => ({
    stdout: r.stdout ?? "",
    stderr: r.stderr ?? "",
    code: r.code ?? 0,
    spawnError: r.spawnError,
  })) as unknown as YtDlpRunner;
}

function makeResolver(over: Partial<ConstructorParameters<typeof BiliLiveResolver>[0]> = {}) {
  const dir = over.dataDir ?? over.buvid3Path ? undefined : tempDataDir();
  return new BiliLiveResolver({
    logger,
    buvid3Path: over.buvid3Path ?? (dir ? join(dir, "buvid3.txt") : undefined),
    sleep: async () => {},
    ...over,
  });
}

// ---------------------------------------------------------------------------

describe("bilibiliRoomId / bilibiliStationUrl / isBilibiliLiveUrl", () => {
  it("accepts a bare numeric room id", () => {
    expect(bilibiliRoomId("27519423")).toBe("27519423");
    expect(bilibiliRoomId(" 27519423 ")).toBe("27519423");
  });

  it("accepts live.bilibili.com page URLs (blanc prefix, query, fragment, hosts)", () => {
    expect(bilibiliRoomId("https://live.bilibili.com/27519423")).toBe("27519423");
    expect(bilibiliRoomId("https://live.bilibili.com/blanc/27519423")).toBe("27519423");
    expect(bilibiliRoomId("https://m.live.bilibili.com/27519423")).toBe("27519423");
    expect(bilibiliRoomId("https://www.live.bilibili.com/27519423?spm_id_from=x#y")).toBe("27519423");
    expect(bilibiliRoomId("http://LIVE.bilibili.com/27519423")).toBe("27519423");
  });

  it("rejects non-live hosts, non-numeric paths, and junk", () => {
    for (const bad of [
      "https://www.bilibili.com/video/BV1x411c7yf",
      "https://live.bilibili.com/h5/rooted",
      "https://example.com/27519423",
      "ftp://live.bilibili.com/27519423",
      "",
      "   ",
      "not a url",
      "27519423x",
      123,
      null,
      undefined,
      {},
    ]) {
      expect(bilibiliRoomId(bad as unknown)).toBe("");
    }
  });

  it("round-trips through the canonical station URL", () => {
    const url = bilibiliStationUrl("27519423");
    expect(url).toBe("https://live.bilibili.com/27519423");
    expect(bilibiliRoomId(url)).toBe("27519423");
    expect(isBilibiliLiveUrl(url)).toBe(true);
    expect(isBilibiliLiveUrl("27519423")).toBe(true);
    expect(isBilibiliLiveUrl("http://radio.example/s")).toBe(false);
  });

  it("group constant matches the import normalizer", () => {
    expect(BILIBILI_LIVE_GROUP).toBe("B站直播");
  });
});

describe("cleanHeaders / headersToFFmpegString", () => {
  it("strips CR/LF from values (ffmpeg -headers CRLF injection guard)", () => {
    // \r 与 \n 各自压成空格：注入的伪字段不会成为新的 CRLF 分隔行。
    const out = cleanHeaders({ Referer: "https://live.bilibili.com/\r\nX-Evil: 1" });
    expect(out.Referer).toBe("https://live.bilibili.com/  X-Evil: 1");
    expect(out.Referer).not.toContain("\r");
    expect(out.Referer).not.toContain("\n");
    expect(out["X-Evil"]).toBeUndefined();
  });

  it("drops empty names/values, colon-bearing names, and non-strings", () => {
    const out = cleanHeaders({
      "": "x",
      "Bad:Name": "y",
      Empty: "",
      Blank: "   ",
      Num: 42,
      Good: "ok",
    });
    expect(Object.keys(out)).toEqual(["Good"]);
  });

  it("tolulates non-object input", () => {
    expect(cleanHeaders(null)).toEqual({});
    expect(cleanHeaders("nope")).toEqual({});
    expect(cleanHeaders(undefined)).toEqual({});
  });

  it("serializes to a CRLF-terminated ffmpeg header string", () => {
    expect(headersToFFmpegString({ A: "1", B: "2" })).toBe("A: 1\r\nB: 2\r\n");
    expect(headersToFFmpegString({})).toBe("");
    expect(headersToFFmpegString(null)).toBe("");
  });
});

describe("selectBiliFormat", () => {
  it("prefers m3u8 (HLS) over flv, avc before hevc, then higher quality", () => {
    const info = {
      formats: [
        { url: "u-flv-avc", protocol: "flv", vcodec: "avc", quality: 1000 },
        { url: "u-flv-hevc", protocol: "flv", vcodec: "hevc", quality: 2000 },
        { url: "u-hls-hevc", protocol: "m3u8_native", vcodec: "hevc", quality: 500 },
        { url: "u-hls-avc", protocol: "m3u8_native", vcodec: "avc", quality: 600 },
      ],
    };
    // HLS pool wins; within it avc beats hevc.
    expect((selectBiliFormat(info) as any).url).toBe("u-hls-avc");
  });

  it("picks avc first, then highest quality within the same codec class", () => {
    const info = {
      formats: [
        { url: "a", protocol: "flv", vcodec: "hevc", quality: 999 },
        { url: "b", protocol: "flv", vcodec: "avc", quality: 100 },
        { url: "c", protocol: "flv", vcodec: "avc", quality: 900 },
      ],
    };
    expect((selectBiliFormat(info) as any).url).toBe("c");
  });

  it("falls back to a top-level url when there are no format entries", () => {
    const info = { url: "https://top.example/s", protocol: "https", format_id: "top" };
    const picked = selectBiliFormat(info) as any;
    expect(picked.url).toBe("https://top.example/s");
    expect(picked.format_id).toBe("top");
  });

  it("ignores format entries without a url", () => {
    const info = { formats: [{ url: "", protocol: "flv" }, { url: "  ", protocol: "flv" }] };
    expect(selectBiliFormat(info)).toBeNull();
  });

  it("returns null for junk", () => {
    expect(selectBiliFormat(null)).toBeNull();
    expect(selectBiliFormat("x")).toBeNull();
    expect(selectBiliFormat({})).toBeNull();
  });
});

describe("BiliLiveResolver — main (API) channel", () => {
  it("matches only bilibili live inputs", () => {
    const r = makeResolver();
    expect(r.matches("https://live.bilibili.com/27519423")).toBe(true);
    expect(r.matches("27519423")).toBe(true);
    expect(r.matches("http://radio.example/s")).toBe(false);
  });

  it("resolves a live room: concatenates host+base_url+extra, audio-only, direct, with headers", async () => {
    const { fetchImpl, calls } = seqFetch(playinfoPayload());
    const r = makeResolver({ fetchImpl });
    const res = await r.resolve("https://live.bilibili.com/27519423");
    expect(res.ok).toBe(true);
    expect(res.url).toBe("https://a1--etc-d3-live-blizzard01.bilivideo.com/live-27519423-1699999999.m4s?exp=1");
    expect(res.audioOnly).toBe(true);
    expect(res.bypassProxy).toBe(true);
    expect(res.biliLiveRoomId).toBe("27519423");
    // ffmpeg must carry UA/Referer/buvid3 or the CDN 403s.
    expect(res.headers?.["User-Agent"]).toContain("Mozilla");
    expect(res.headers?.Referer).toBe("https://live.bilibili.com/");
    expect(res.headers?.Cookie).toMatch(/^buvid3=[0-9a-f]{32}$/);
    // The API request itself used the same auth headers and only_audio=1.
    expect(calls[0].url).toContain("only_audio=1");
    expect(calls[0].headers.Cookie).toMatch(/^buvid3=[0-9a-f]{32}$/);
  });

  it("persists a random anonymous buvid3 and reuses it across instances", async () => {
    const dir = tempDataDir();
    const a = makeResolver({ dataDir: dir, fetchImpl: seqFetch(playinfoPayload()).fetchImpl });
    await a.resolve("27519423");
    const saved = readFileSync(join(dir, "bilibili-buvid3.txt"), "utf8").trim();
    expect(saved).toMatch(/^[0-9a-f]{32}$/);
    // Second resolver, same data dir → same buvid3 (no regeneration).
    const seq = seqFetch(playinfoPayload());
    const b = makeResolver({ dataDir: dir, fetchImpl: seq.fetchImpl });
    await b.resolve("27519423");
    expect(seq.calls[0].headers.Cookie).toBe(`buvid3=${saved}`);
  });

  it("rotates buvid3 and retries once on -352 risk control, then succeeds", async () => {
    const { fetchImpl, calls } = seqFetch(
      { code: -352, message: "风控校验失败" },
      playinfoPayload(),
    );
    const r = makeResolver({ fetchImpl });
    const res = await r.resolve("27519423");
    expect(res.ok).toBe(true);
    expect(calls.length).toBe(2);
    const first = calls[0].headers.Cookie.match(/buvid3=([0-9a-f]{32})/)![1];
    const second = calls[1].headers.Cookie.match(/buvid3=([0-9a-f]{32})/)![1];
    expect(second).not.toBe(first); // rotated
  });

  it("gives up on the API channel after a second -352 and reports a merged failure", async () => {
    const { fetchImpl, calls } = seqFetch(
      { code: -352, message: "风控校验失败" },
      { code: -352, message: "风控校验失败" },
    );
    const r = makeResolver({ fetchImpl, ytDlpRunner: ytdlpResult({ code: 1, stderr: "boom" }) });
    const res = await r.resolve("27519423");
    expect(res.ok).toBe(false);
    expect(res.error).toContain("风控");
    expect(calls.length).toBe(2); // exactly one retry, then stop
  });

  it("reads live_status from the data top level (flat shape)", async () => {
    const r = makeResolver({
      fetchImpl: seqFetch(playinfoPayload({ liveStatus: 0 })).fetchImpl,
      ytDlpRunner: ytdlpResult({ code: 1, stderr: "主播未开播" }),
    });
    const res = await r.resolve("27519423");
    expect(res.notLive).toBe(true);
    expect(res.ok).toBe(false);
  });

  it("reads live_status nested under room_info (legacy shape)", async () => {
    const r = makeResolver({
      fetchImpl: seqFetch(playinfoPayload({ liveStatus: 2, nestRoomInfo: true })).fetchImpl,
      ytDlpRunner: ytdlpResult({ code: 1, stderr: "streamer is not live" }),
    });
    const res = await r.resolve("27519423");
    expect(res.notLive).toBe(true);
  });

  it("does not filter candidates on the untrustworthy codec_name", async () => {
    // only_audio=1 still labels the codec avc/hevc; a codec named avc must be kept.
    const r = makeResolver({
      fetchImpl: seqFetch(playinfoPayload()).fetchImpl,
    });
    const res = await r.resolve("27519423");
    expect(res.ok).toBe(true);
    expect(res.formatId).toContain("flv");
  });
});

describe("BiliLiveResolver — fallback (yt-dlp) channel", () => {
  it("falls back when the API channel finds no audio candidates", async () => {
    const info = {
      formats: [{ url: "https://mux.example/s", protocol: "flv", vcodec: "avc", quality: 1000, format_id: "10000" }],
      http_headers: { "User-Agent": "yt-dlp-UA", Referer: "https://live.bilibili.com/" },
    };
    const r = makeResolver({
      fetchImpl: seqFetch(playinfoPayload({ formats: [] })).fetchImpl,
      ytDlpRunner: ytdlpResult({ stdout: JSON.stringify(info) }),
    });
    const res = await r.resolve("27519423");
    expect(res.ok).toBe(true);
    expect(res.url).toBe("https://mux.example/s");
    expect(res.audioOnly).toBe(false);
    expect(res.bypassProxy).toBe(true);
    expect(res.headers?.["User-Agent"]).toBe("yt-dlp-UA");
  });

  it("uses yt-dlp http_headers, then top-level info headers, then the API header set", async () => {
    const mk = (info: unknown) =>
      makeResolver({
        fetchImpl: seqFetch(playinfoPayload({ formats: [] })).fetchImpl,
        ytDlpRunner: ytdlpResult({ stdout: JSON.stringify(info) }),
      });
    // info-level headers only
    const a = await mk({
      formats: [{ url: "https://m.example/s", protocol: "flv", vcodec: "avc", quality: 1 }],
      http_headers: { Referer: "https://live.bilibili.com/" },
    }).resolve("27519423");
    expect(a.headers?.Referer).toBe("https://live.bilibili.com/");
    // neither fmt nor info headers → API header fallback (Cookie buvid3)
    const b = await mk({
      formats: [{ url: "https://m.example/s", protocol: "flv", vcodec: "avc", quality: 1 }],
    }).resolve("27519423");
    expect(b.headers?.Cookie).toMatch(/^buvid3=/);
  });

  it("treats yt-dlp 'not live' stderr markers as notLive (both channels agree)", async () => {
    for (const marker of ["ERROR: [BiliLive] streamer is not live.", "ERROR: 主播未开播"]) {
      const r = makeResolver({
        fetchImpl: seqFetch(playinfoPayload({ liveStatus: 0 })).fetchImpl,
        ytDlpRunner: ytdlpResult({ code: 1, stderr: marker }),
      });
      const res = await r.resolve("27519423");
      expect(res.notLive).toBe(true);
    }
  });

  it("prefers the yt-dlp stream when the API said not-live but yt-dlp resolved a stream", async () => {
    const r = makeResolver({
      fetchImpl: seqFetch(playinfoPayload({ liveStatus: 0 })).fetchImpl,
      ytDlpRunner: ytdlpResult({
        stdout: JSON.stringify({ formats: [{ url: "https://mux.example/s", protocol: "flv", vcodec: "avc", quality: 1 }] }),
      }),
    });
    const res = await r.resolve("27519423");
    expect(res.ok).toBe(true);
    expect(res.url).toBe("https://mux.example/s");
  });

  it("strips proxy env vars so the B站 source stays direct", async () => {
    let seenEnv: NodeJS.ProcessEnv | undefined;
    const runner: YtDlpRunner = vi.fn(async (_args, opts) => {
      seenEnv = opts.env;
      return { stdout: JSON.stringify({ formats: [{ url: "https://m.example/s", protocol: "flv", vcodec: "avc", quality: 1 }] }), stderr: "", code: 0 };
    }) as unknown as YtDlpRunner;
    const saved = { ...process.env };
    process.env.HTTP_PROXY = "http://proxy:8080";
    process.env.https_proxy = "http://proxy:8080";
    try {
      const r = makeResolver({
        fetchImpl: seqFetch(playinfoPayload({ formats: [] })).fetchImpl,
        ytDlpRunner: runner,
      });
      await r.resolve("27519423");
      expect(seenEnv).toBeDefined();
      expect(seenEnv!.HTTP_PROXY).toBeUndefined();
      expect(seenEnv!.https_proxy).toBeUndefined();
    } finally {
      process.env.HTTP_PROXY = saved.HTTP_PROXY;
      process.env.https_proxy = saved.https_proxy;
    }
  });

  it("reports a missing yt-dlp binary without throwing", async () => {
    const r = makeResolver({
      fetchImpl: seqFetch(playinfoPayload({ formats: [] })).fetchImpl,
      ytDlpRunner: ytdlpResult({ spawnError: "yt-dlp 未安装（bin/ 或 PATH 中找不到）" }),
    });
    const res = await r.resolve("27519423");
    expect(res.ok).toBe(false);
    expect(res.error).toContain("未安装");
  });

  it("rejects a non-bilibili input without touching the network", async () => {
    const { fetchImpl } = seqFetch(playinfoPayload());
    const r = makeResolver({ fetchImpl });
    const res = await r.resolve("http://radio.example/s");
    expect(res.ok).toBe(false);
    expect(res.error).toContain("不是有效的 B站直播间");
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe("BiliLiveResolver.fetchRoomInfo (name sync)", () => {
  it("combines room title and anchor name", async () => {
    const r = makeResolver({
      fetchImpl: seqFetch(
        { code: 0, data: { title: "深夜电台", uid: "4321" } },
        { code: 0, data: { name: "阿婆主" } },
      ).fetchImpl,
    });
    const info = await r.fetchRoomInfo("27519423");
    expect(info).toEqual({ title: "深夜电台", anchorName: "阿婆主" });
  });

  it("retries once on acc/info -799 rate limit, then degrades to title-only", async () => {
    const sleep = vi.fn(async () => {});
    const r = makeResolver({
      fetchImpl: seqFetch(
        { code: 0, data: { title: "深夜电台", uid: "4321" } },
        { code: -799, message: "请求过于频繁" },
        { code: 0, data: { name: "阿婆主" } },
      ).fetchImpl,
      sleep,
    });
    const info = await r.fetchRoomInfo("27519423");
    expect(info).toEqual({ title: "深夜电台", anchorName: "阿婆主" });
    expect(sleep).toHaveBeenCalledWith(2000);
  });

  it("degrades to title when the anchor name keeps failing", async () => {
    const r = makeResolver({
      fetchImpl: seqFetch(
        { code: 0, data: { title: "深夜电台", uid: "4321" } },
        { code: -799 },
        { code: -799 },
      ).fetchImpl,
    });
    const info = await r.fetchRoomInfo("27519423");
    expect(info).toEqual({ title: "深夜电台", anchorName: "" });
  });

  it("returns null when neither name is obtainable (keeps the original station name)", async () => {
    const r = makeResolver({
      fetchImpl: seqFetch({ code: -400, message: "bad" }, { code: -400 }).fetchImpl,
    });
    expect(await r.fetchRoomInfo("27519423")).toBeNull();
  });

  it("returns null for a non-bilibili room id", async () => {
    const { fetchImpl } = seqFetch({ code: 0, data: {} });
    const r = makeResolver({ fetchImpl });
    expect(await r.fetchRoomInfo("http://radio.example/s")).toBeNull();
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe("biliDisplayName", () => {
  it("joins title and anchor with a middot", () => {
    expect(biliDisplayName({ title: "深夜电台", anchorName: "阿婆主" })).toBe("深夜电台 · 阿婆主");
  });
  it("degrades to whichever half exists, then to the fallback", () => {
    expect(biliDisplayName({ title: "深夜电台", anchorName: "" })).toBe("深夜电台");
    expect(biliDisplayName({ title: "", anchorName: "阿婆主" })).toBe("阿婆主");
    expect(biliDisplayName({ title: "", anchorName: "" }, "原名")).toBe("原名");
    expect(biliDisplayName(null, "原名")).toBe("原名");
  });
});