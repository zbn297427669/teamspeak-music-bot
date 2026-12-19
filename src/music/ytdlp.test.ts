// 【本地新增】ytdlp 共享底座测试（体验修复包 A/B/D）：
//  - A：thumbnails 数组取最大图 + 单数 thumbnail 回落（封面全空的修复）；
//  - B：歌单展开 / 歌单元数据共享 helper（YouTube 与 YTM 两源共用）；
//  - D：resolveYtAudioUrl 进程内缓存（命中 / TTL 过期 / 失败不缓存）。
// mock execFile 不起真子进程（与 youtube.test.ts / ytmusic.test.ts 同一套手法）。
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const h = vi.hoisted(() => ({
  calls: [] as Array<{ bin: string; args: string[]; opts: { env?: NodeJS.ProcessEnv; timeout?: number } }>,
  next: { stdout: "", stderr: "", error: null as Error | null },
}));

vi.mock("node:child_process", async () => {
  const { promisify } = await import("node:util");
  const execFile = vi.fn(
    (
      bin: string,
      args: string[],
      opts: { env?: NodeJS.ProcessEnv; timeout?: number },
      cb: (err: Error | null, stdout: string, stderr: string) => void,
    ) => {
      h.calls.push({ bin, args, opts });
      queueMicrotask(() => {
        if (h.next.error) cb(h.next.error, "", h.next.stderr);
        else cb(null, h.next.stdout, h.next.stderr);
      });
    },
  );
  (execFile as unknown as Record<symbol, unknown>)[promisify.custom] = (
    bin: string,
    args: string[],
    opts: unknown,
  ) =>
    new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
      (execFile as unknown as (...a: unknown[]) => void)(bin, args, opts, (
        err: Error | null,
        stdout: string,
        stderr: string,
      ) => {
        if (err) reject(err);
        else resolve({ stdout, stderr });
      });
    });
  return { execFile };
});

import {
  ytEntryThumbnailUrl,
  ytEntryToSong,
  ytPlaylistUrl,
  ytPlaylistIdFrom,
  expandYtPlaylistSongs,
  fetchYtPlaylistDetail,
  resolveYtAudioUrl,
  hasCachedYtAudioUrl,
  resetYtAudioUrlCache,
  YT_AUDIO_URL_CACHE_TTL_MS,
  type YtDlpEntry,
} from "./ytdlp.js";

beforeEach(() => {
  h.calls.length = 0;
  h.next = { stdout: "", stderr: "", error: null };
  resetYtAudioUrlCache();
});

afterEach(() => {
  vi.restoreAllMocks();
  resetYtAudioUrlCache();
});

/** 部署实测的平铺条目封面形态：i.ytimg.com 签名 URL，最后一张通常最大。 */
function flatEntry(over: Partial<YtDlpEntry> = {}): YtDlpEntry {
  return {
    id: "vpBYwcf1p9I",
    title: "Real Video",
    _type: "url",
    thumbnails: [
      { url: "https://i.ytimg.com/vi/vpBYwcf1p9I/default.jpg", width: 120, height: 90 },
      { url: "https://i.ytimg.com/vi/vpBYwcf1p9I/mqdefault.jpg", width: 320, height: 180 },
      { url: "https://i.ytimg.com/vi/vpBYwcf1p9I/hqdefault.jpg", width: 480, height: 360 },
    ],
    ...over,
  };
}

// ---------------------------------------------------------------------------
// A：封面恢复——thumbnails 数组取最大图 + 回落
// ---------------------------------------------------------------------------

describe("ytEntryThumbnailUrl — 平铺封面字段修复", () => {
  it("thumbnails 数组存在时取尺寸最大那张（按 width*height）", () => {
    // 故意把最大图放在数组中间：选择必须按尺寸打分，不是「取最后一张」。
    const entry = flatEntry({
      thumbnails: [
        { url: "small", width: 120, height: 90 },
        { url: "biggest", width: 1280, height: 720 },
        { url: "medium", width: 480, height: 360 },
      ],
    });
    expect(ytEntryThumbnailUrl(entry)).toBe("biggest");
  });

  it("尺寸字段缺失时按 0 打分，仍有 url 的档不会被误选", () => {
    const entry = flatEntry({
      thumbnails: [
        { url: "no-dims" },
        { url: "tiny", width: 0, height: 0 },
        { url: "real", width: 320, height: 180 },
      ],
    });
    expect(ytEntryThumbnailUrl(entry)).toBe("real");
  });

  it("没有 thumbnails（或全是无 url 的档）时回落单数 thumbnail 字段", () => {
    expect(ytEntryThumbnailUrl({ id: "a", title: "t", thumbnail: "https://legacy/cover.jpg" })).toBe("https://legacy/cover.jpg");
    expect(
      ytEntryThumbnailUrl({ id: "a", title: "t", thumbnail: "https://legacy/cover.jpg", thumbnails: [{ width: 10, height: 10 }] }),
    ).toBe("https://legacy/cover.jpg");
  });

  it("搜索平铺条目无任何 thumbnail 字段（实测真实形态）：id 是视频 ID 形态 → 拼 i.ytimg hqdefault", () => {
    // 部署实测 2026-12-19：music.youtube.com/search 平铺条目的 keys 里
    // 没有 thumbnails / thumbnail——封面只能由视频 ID 拼静态图。
    expect(ytEntryThumbnailUrl({ id: "cT27CzUnD-I", title: "T", _type: "url" })).toBe(
      "https://i.ytimg.com/vi/cT27CzUnD-I/hqdefault.jpg",
    );
  });

  it("id 不是 11 位视频 ID 形态（browse 条目残段）且无封面字段 → 空串，不乱拼 URL", () => {
    expect(ytEntryThumbnailUrl({ id: "a", title: "t" })).toBe("");
    expect(ytEntryThumbnailUrl({ id: "VLPLtoolong123", title: "t", thumbnails: [] })).toBe("");
    expect(ytEntryThumbnailUrl({ id: "", title: "t" })).toBe("");
  });

  it("ytEntryToSong 的 coverUrl 走同一选择：搜索 / 歌单展开条目封面不再全空", () => {
    const song = ytEntryToSong(flatEntry(), "ytmusic");
    expect(song.coverUrl).toBe("https://i.ytimg.com/vi/vpBYwcf1p9I/hqdefault.jpg");
    const legacy = ytEntryToSong({ id: "x", title: "T", thumbnail: "https://legacy/c.jpg" }, "youtube");
    expect(legacy.coverUrl).toBe("https://legacy/c.jpg");
    const none = ytEntryToSong({ id: "y", title: "T" }, "youtube");
    expect(none.coverUrl).toBe("");
  });
});

// ---------------------------------------------------------------------------
// B：歌单展开 / 元数据共享 helper（YouTube 与 YTM 共用一份格式串）
// ---------------------------------------------------------------------------

describe("expandYtPlaylistSongs — 共享歌单展开", () => {
  it("裸 id 补成歌单页 URL，平铺参数一份；条目 → Song（platform 标签随参数）", async () => {
    h.next.stdout = [
      JSON.stringify({ ...flatEntry({ id: "v1", title: "First" }), playlist_title: "P", playlist_count: 2 }),
      JSON.stringify({ ...flatEntry({ id: "v2", title: "Second" }), playlist_title: "P", playlist_count: 2 }),
    ].join("\n") + "\n";

    const yt = await expandYtPlaylistSongs("PLabc", "youtube");
    expect(h.calls[0].args[0]).toBe("https://www.youtube.com/playlist?list=PLabc");
    expect(h.calls[0].args).toContain("--flat-playlist");
    expect(h.calls[0].args).toContain("--dump-json");
    expect(yt).toHaveLength(2);
    expect(yt[0]).toMatchObject({ id: "v1", name: "First", platform: "youtube", album: "YouTube" });
    expect(yt[0].coverUrl).toContain("i.ytimg.com");

    h.calls.length = 0;
    const ytm = await expandYtPlaylistSongs("PLabc", "ytmusic");
    // 同一歌单页 URL、同一份格式串——两个源只差 platform 标签。
    expect(h.calls[0].args[0]).toBe("https://www.youtube.com/playlist?list=PLabc");
    expect(ytm[1]).toMatchObject({ id: "v2", platform: "ytmusic", album: "YouTube Music" });
  });

  it("完整链接原样透传（YTM 链接不二次包装）", async () => {
    h.next.stdout = "";
    await expandYtPlaylistSongs("https://music.youtube.com/playlist?list=PLx", "ytmusic");
    expect(h.calls[0].args[0]).toBe("https://music.youtube.com/playlist?list=PLx");
  });

  it("yt-dlp 失败 / 输出非 JSON → []（永不 throw，调用方按空歌单处理）", async () => {
    h.next.error = new Error("playlist not found");
    expect(await expandYtPlaylistSongs("PLbad", "youtube")).toEqual([]);
    h.next.error = null;
    h.next.stdout = "not json\n";
    expect(await expandYtPlaylistSongs("PLbad", "youtube")).toEqual([]);
  });
});

describe("fetchYtPlaylistDetail — 歌单名称 / 封面", () => {
  it("只取第一条（--playlist-items 1），name=playlist_title、cover=首曲封面、count=playlist_count", async () => {
    h.next.stdout =
      JSON.stringify({
        ...flatEntry(),
        playlist_title: "xQc Playlist (Updated May 2026)",
        playlist_count: 137,
        playlist_id: "PLwUNvBOxUWrGmsycbYT7PmpAKV6EhvdXj",
      }) + "\n";

    const detail = await fetchYtPlaylistDetail("PLwUNvBOxUWrGmsycbYT7PmpAKV6EhvdXj");
    expect(h.calls[0].args).toContain("--playlist-items");
    expect(h.calls[0].args).toContain("1");
    expect(detail).toEqual({
      id: "PLwUNvBOxUWrGmsycbYT7PmpAKV6EhvdXj",
      name: "xQc Playlist (Updated May 2026)",
      description: "",
      coverUrl: "https://i.ytimg.com/vi/vpBYwcf1p9I/hqdefault.jpg",
      songCount: 137,
    });
  });

  it("完整链接输入：id 取 list= 参数", async () => {
    h.next.stdout =
      JSON.stringify({ ...flatEntry(), playlist_title: "T", playlist_count: 3 }) + "\n";
    const detail = await fetchYtPlaylistDetail("https://music.youtube.com/playlist?list=PLxyz");
    expect(detail?.id).toBe("PLxyz");
    expect(h.calls[0].args[0]).toBe("https://music.youtube.com/playlist?list=PLxyz");
  });

  it("失败 / 空输出 / 无 playlist_title（视频链接误当歌单）→ null，不 throw", async () => {
    h.next.error = new Error("boom");
    expect(await fetchYtPlaylistDetail("PLbad")).toBeNull();
    h.next.error = null;
    h.next.stdout = "";
    expect(await fetchYtPlaylistDetail("PLEmpty")).toBeNull();
    h.next.stdout = JSON.stringify({ id: "v1", title: "Just a video" }) + "\n";
    expect(await fetchYtPlaylistDetail("PLnotAPlaylist")).toBeNull();
  });
});

describe("ytPlaylistUrl / ytPlaylistIdFrom", () => {
  it("裸 id ↔ 歌单页 URL 互转；非法 URL 原样保留", () => {
    expect(ytPlaylistUrl("PLabc")).toBe("https://www.youtube.com/playlist?list=PLabc");
    expect(ytPlaylistUrl("https://music.youtube.com/playlist?list=PLabc")).toBe("https://music.youtube.com/playlist?list=PLabc");
    expect(ytPlaylistIdFrom("PLabc")).toBe("PLabc");
    expect(ytPlaylistIdFrom("https://www.youtube.com/playlist?list=PLabc")).toBe("PLabc");
    expect(ytPlaylistIdFrom("not a url")).toBe("not a url");
  });
});

// ---------------------------------------------------------------------------
// D：resolveYtAudioUrl 进程内缓存（TTL 30 分钟、失败不缓存、命中跳过 yt-dlp）
// ---------------------------------------------------------------------------

describe("resolveYtAudioUrl — 取流缓存", () => {
  it("首次解析起 yt-dlp；同 id 第二次命中缓存，不再起子进程", async () => {
    h.next.stdout = "https://manifest.googlevideo.com/audio\n";
    const first = await resolveYtAudioUrl("cachedVideo1");
    expect(first).toBe("https://manifest.googlevideo.com/audio");
    expect(h.calls).toHaveLength(1);

    h.next.stdout = "https://manifest.googlevideo.com/SHOULD-NOT-BE-USED\n";
    const second = await resolveYtAudioUrl("cachedVideo1");
    expect(second).toBe("https://manifest.googlevideo.com/audio");
    expect(h.calls).toHaveLength(1); // 命中：没有第二次调用
  });

  it("不同 id 各走各的缓存，不互相串", async () => {
    h.next.stdout = "https://manifest.googlevideo.com/a\n";
    expect(await resolveYtAudioUrl("idA")).toBe("https://manifest.googlevideo.com/a");
    h.next.stdout = "https://manifest.googlevideo.com/b\n";
    expect(await resolveYtAudioUrl("idB")).toBe("https://manifest.googlevideo.com/b");
    expect(h.calls).toHaveLength(2);
  });

  it("TTL 内命中、过期（≥30 分钟）重新解析", async () => {
    const nowSpy = vi.spyOn(Date, "now");
    const t0 = 1_000_000;
    nowSpy.mockReturnValue(t0);
    h.next.stdout = "https://manifest.googlevideo.com/old\n";
    expect(await resolveYtAudioUrl("ttlVideo")).toBe("https://manifest.googlevideo.com/old");

    // TTL 内（差 1ms 都没过期）：命中。
    nowSpy.mockReturnValue(t0 + YT_AUDIO_URL_CACHE_TTL_MS - 1);
    h.next.stdout = "https://manifest.googlevideo.com/should-not-be-used\n";
    expect(await resolveYtAudioUrl("ttlVideo")).toBe("https://manifest.googlevideo.com/old");
    expect(h.calls).toHaveLength(1);

    // 过期：重新起 yt-dlp 并刷新缓存。
    nowSpy.mockReturnValue(t0 + YT_AUDIO_URL_CACHE_TTL_MS);
    h.next.stdout = "https://manifest.googlevideo.com/fresh\n";
    expect(await resolveYtAudioUrl("ttlVideo")).toBe("https://manifest.googlevideo.com/fresh");
    expect(h.calls).toHaveLength(2);

    // 刷新后的新时间戳生效：再过 TTL-1ms 仍命中 fresh。
    nowSpy.mockReturnValue(t0 + YT_AUDIO_URL_CACHE_TTL_MS * 2 - 1);
    expect(await resolveYtAudioUrl("ttlVideo")).toBe("https://manifest.googlevideo.com/fresh");
    expect(h.calls).toHaveLength(2);
  });

  it("解析失败不缓存：下一次同 id 仍会真解析", async () => {
    h.next.error = new Error("Sign in to confirm you are not a bot");
    expect(await resolveYtAudioUrl("failVideo")).toBeNull();
    expect(h.calls).toHaveLength(1);

    h.next.error = null;
    h.next.stdout = "https://manifest.googlevideo.com/retry\n";
    expect(await resolveYtAudioUrl("failVideo")).toBe("https://manifest.googlevideo.com/retry");
    expect(h.calls).toHaveLength(2);
  });

  it("空输出视为失败，也不缓存", async () => {
    h.next.stdout = "\n";
    expect(await resolveYtAudioUrl("emptyVideo")).toBeNull();
    h.next.stdout = "https://manifest.googlevideo.com/later\n";
    expect(await resolveYtAudioUrl("emptyVideo")).toBe("https://manifest.googlevideo.com/later");
    expect(h.calls).toHaveLength(2);
  });

  it("resetYtAudioUrlCache 清空后重新解析", async () => {
    h.next.stdout = "https://manifest.googlevideo.com/x\n";
    await resolveYtAudioUrl("resetVideo");
    resetYtAudioUrlCache();
    h.next.stdout = "https://manifest.googlevideo.com/y\n";
    expect(await resolveYtAudioUrl("resetVideo")).toBe("https://manifest.googlevideo.com/y");
    expect(h.calls).toHaveLength(2);
  });
});
// ---------------------------------------------------------------------------
// D2：hasCachedYtAudioUrl —— 预热侧的「缓存是否已命中」谓词（与 resolveYtAudioUrl
// 同一 TTL 口径；过期条目顺手清掉）。
// ---------------------------------------------------------------------------

describe("hasCachedYtAudioUrl — 取流缓存命中谓词", () => {
  it("没解析过的 id → false，且不起子进程", () => {
    expect(hasCachedYtAudioUrl("never1234567")).toBe(false);
    expect(h.calls).toHaveLength(0);
  });

  it("解析成功后 TTL 内 → true", async () => {
    h.next.stdout = "https://manifest.googlevideo.com/audio\n";
    await resolveYtAudioUrl("peekVideo1");
    expect(hasCachedYtAudioUrl("peekVideo1")).toBe(true);
  });

  it("TTL 过期 → false，且过期条目被清掉（与 resolveYtAudioUrl 同口径）", async () => {
    const nowSpy = vi.spyOn(Date, "now");
    const t0 = 2_000_000;
    nowSpy.mockReturnValue(t0);
    h.next.stdout = "https://manifest.googlevideo.com/old\n";
    await resolveYtAudioUrl("peekTtl");

    nowSpy.mockReturnValue(t0 + YT_AUDIO_URL_CACHE_TTL_MS - 1);
    expect(hasCachedYtAudioUrl("peekTtl")).toBe(true);

    nowSpy.mockReturnValue(t0 + YT_AUDIO_URL_CACHE_TTL_MS);
    expect(hasCachedYtAudioUrl("peekTtl")).toBe(false);
    // 过期条目已不在缓存里：下一次解析必然真起 yt-dlp。
    h.next.stdout = "https://manifest.googlevideo.com/fresh\n";
    expect(await resolveYtAudioUrl("peekTtl")).toBe("https://manifest.googlevideo.com/fresh");
    expect(h.calls).toHaveLength(2);
  });

  it("解析失败不写缓存 → 谓词始终 false", async () => {
    h.next.error = new Error("bot check");
    expect(await resolveYtAudioUrl("peekFail")).toBeNull();
    expect(hasCachedYtAudioUrl("peekFail")).toBe(false);
  });

  it("resetYtAudioUrlCache 后 → false", async () => {
    h.next.stdout = "https://manifest.googlevideo.com/x\n";
    await resolveYtAudioUrl("peekReset");
    expect(hasCachedYtAudioUrl("peekReset")).toBe(true);
    resetYtAudioUrlCache();
    expect(hasCachedYtAudioUrl("peekReset")).toBe(false);
  });
});
