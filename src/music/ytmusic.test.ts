// 【本地新增】YouTube Music 源测试：搜索 URL 编码与参数、视频条目过滤
// （mix/playlist/album/artist 丢弃）、offset 切片、getSongUrl 复用 YouTube
// 解析（共享 helper + requireProxy）、代理/cookie 复用模块级注入。
// mock execFile 不起真子进程（与 youtube.test.ts 同一套手法）。
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// 共享状态放 hoisted 对象里，mock 工厂与测试体都能安全引用。
const h = vi.hoisted(() => ({
  calls: [] as Array<{
    bin: string;
    args: string[];
    opts: { env?: NodeJS.ProcessEnv; timeout?: number };
  }>,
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
  // 真 execFile 带 [promisify.custom]（resolve 成 {stdout, stderr} 对象）。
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

import { YtmusicProvider, isYtmusicVideoEntry } from "./ytmusic.js";
import { YouTubeProvider } from "./youtube.js";
import {
  configureYouTubeSource,
  resetYouTubeSourceConfig,
  resetYtDlpAvailabilityCache,
  resetYtAudioUrlCache,
} from "./ytdlp.js";
import type { YtDlpEntry } from "./ytdlp.js";

let tmpDir: string;

beforeEach(() => {
  h.calls.length = 0;
  h.next = { stdout: "", stderr: "", error: null };
  resetYouTubeSourceConfig();
  resetYtDlpAvailabilityCache();
  // 【体验修复 D】取流缓存是模块级的：每个用例前清空，避免跨用例命中。
  resetYtAudioUrlCache();
  tmpDir = mkdtempSync(join(tmpdir(), "tsmb-ytm-"));
});

afterEach(() => {
  rmSync(tmpDir, { recursive: true, force: true });
  resetYouTubeSourceConfig();
  resetYtDlpAvailabilityCache();
});

/** N 行 ndjson 搜索结果的拼串。 */
function ndjson(entries: YtDlpEntry[]): string {
  return entries.map((e) => JSON.stringify(e)).join("\n") + "\n";
}

/**
 * 真实 YTM 搜索视频条目形态（部署实测 2026-12-18）：`_type` 是 **"url"**
 * 而非 "video"，另带 ie_key 与 watch url。上一版过滤器按 `_type !== "video"`
 * 一票否决，把这种真实条目全丢了（搜索恒空）——所有保留向用例必须用它。
 */
function realYtmVideo(id: string, title: string, extra: Record<string, unknown> = {}): YtDlpEntry {
  return {
    title,
    ie_key: "Youtube",
    id,
    _type: "url",
    url: `https://music.youtube.com/watch?v=${id}`,
    ...extra,
  } as YtDlpEntry;
}

describe("YtmusicProvider.search — 搜索 URL 与参数", () => {
  it("走 music.youtube.com/search URL，query 做 URL 编码，flat+dump-json", async () => {
    h.next.stdout = ndjson([realYtmVideo("abc12345678", "T")]);
    await new YtmusicProvider().search("hello world & more");
    expect(h.calls.length).toBe(1);
    const args = h.calls[0].args;
    // encodeURIComponent：空格 → %20，& → %26，问号等一律编码——查询词永远
    // 不会撕破 URL 结构。
    expect(args[0]).toBe(
      `https://music.youtube.com/search?q=${encodeURIComponent("hello world & more")}`,
    );
    expect(args[0]).toContain("q=hello%20world%20%26%20more");
    expect(args).toContain("--flat-playlist");
    expect(args).toContain("--dump-json");
    expect(args).toContain("--no-warnings");
    expect(args).toContain("--quiet");
    // 不是 ytsearch 前缀形式（本机 yt-dlp 构建不支持，实测 Unsupported url scheme）。
    expect(args[0]).not.toMatch(/^ytsearch/);
  });

  it("默认 limit=5 offset=0：单条结果照常返回", async () => {
    h.next.stdout = ndjson([
      realYtmVideo("aaaaaaaaaaa", "A"),
      realYtmVideo("bbbbbbbbbbb", "B"),
    ]);
    const result = await new YtmusicProvider().search("x");
    expect(result.songs.map((s) => s.id)).toEqual(["aaaaaaaaaaa", "bbbbbbbbbbb"]);
  });

  it("解析失败（子进程报错）返回空结果，不 throw", async () => {
    h.next.error = new Error("ERROR: Unsupported url scheme");
    const result = await new YtmusicProvider().search("x");
    expect(result).toEqual({ songs: [], playlists: [], albums: [] });
  });

  it("结果恒不带 playlists / albums（v1 不做歌单）", async () => {
    h.next.stdout = ndjson([realYtmVideo("ccccccccccc", "C")]);
    const result = await new YtmusicProvider().search("x");
    expect(result.playlists).toEqual([]);
    expect(result.albums).toEqual([]);
  });
});

describe("YtmusicProvider.search — 条目过滤（只留真视频）", () => {
  it("回归：真实条目形态（_type:\"url\" + 11 位 id + watch url）必须保留", async () => {
    // 部署实测的真实输出（公开字段）：{"title":"說好的幸福呢","ie_key":"Youtube",
    // "id":"vpBYwcf1p9I","_type":"url","url":"https://music.youtube.com/watch?v=vpBYwcf1p9I"}。
    // 上一版按 `_type !== "video"` 一票否决 → 搜索恒空。
    h.next.stdout = ndjson([
      {
        title: "說好的幸福呢",
        ie_key: "Youtube",
        id: "vpBYwcf1p9I",
        _type: "url",
        url: "https://music.youtube.com/watch?v=vpBYwcf1p9I",
      } as YtDlpEntry,
    ]);
    const result = await new YtmusicProvider().search("jay chou");
    expect(result.songs).toHaveLength(1);
    expect(result.songs[0]).toMatchObject({
      id: "vpBYwcf1p9I",
      name: "說好的幸福呢",
      platform: "ytmusic",
    });
  });

  it("保留 11 位视频 ID 形态的条目（_type url/video/缺失均放行），platform=ytmusic", async () => {
    h.next.stdout = ndjson([
      realYtmVideo("dQw4w9WgXcQ", "Video Url Type", { duration: 212, thumbnail: "http://t/1", uploader: "Chan" }),
      { id: "zzzzzzzzzzz", title: "No Type But Video-Shaped ID" } as YtDlpEntry,
      { id: "yyyyyyyyyyy", title: "Video Type", _type: "video" } as YtDlpEntry,
    ]);
    const result = await new YtmusicProvider().search("x");
    expect(result.songs).toHaveLength(3);
    expect(result.songs[0]).toEqual({
      id: "dQw4w9WgXcQ",
      name: "Video Url Type",
      artist: "Chan",
      album: "YouTube Music",
      duration: 212,
      coverUrl: "http://t/1",
      platform: "ytmusic",
    });
    expect(result.songs[1].platform).toBe("ytmusic");
    expect(result.songs[1].album).toBe("YouTube Music");
    expect(result.songs[2].name).toBe("Video Type");
  });

  it("丢弃 mix（RD 前缀）与 playlist / album / artist 等 browse 条目（真实 id 形态）", async () => {
    h.next.stdout = ndjson([
      { id: "RDCLACKabcdefgh", title: "Mix", _type: "playlist" } as YtDlpEntry,
      { id: "VLPL-abcdefghij", title: "My Playlist", _type: "playlist" } as YtDlpEntry,
      { id: "OLAK5uy_k8example", title: "Album", _type: "album" } as YtDlpEntry,
      { id: "MPEmabcd1234567", title: "Artist Card", _type: "artist" } as YtDlpEntry,
      realYtmVideo("dQw4w9WgXcQ", "Real Video"),
    ]);
    const result = await new YtmusicProvider().search("x");
    expect(result.songs.map((s) => s.name)).toEqual(["Real Video"]);
  });

  it("id 恰为 11 位但 _type 显式是 browse 类型（artist/channel）也丢弃", async () => {
    h.next.stdout = ndjson([
      { id: "artist123456", title: "Artist Card", _type: "artist" } as YtDlpEntry,
      { id: "channel123456", title: "Channel", _type: "channel" } as YtDlpEntry,
      realYtmVideo("dQw4w9WgXcQ", "OK"),
    ]);
    const result = await new YtmusicProvider().search("x");
    expect(result.songs.map((s) => s.name)).toEqual(["OK"]);
  });

  it("丢弃 id 不是 11 位视频形态的杂项条目（即使 _type=video）", async () => {
    h.next.stdout = ndjson([
      { id: "short", title: "Bad ID" } as YtDlpEntry,
      { id: "waytoolongtobeavideo", title: "Long ID" } as YtDlpEntry,
      { id: "notavideo12345678", title: "Video Type Bad ID", _type: "video" } as YtDlpEntry,
      realYtmVideo("dQw4w9WgXcQ", "OK"),
    ]);
    const result = await new YtmusicProvider().search("x");
    expect(result.songs.map((s) => s.name)).toEqual(["OK"]);
  });

  it("isYtmusicVideoEntry 单元口径：id 形态优先，RD 一票否决，browse _type 否决", () => {
    // 真实形态：_type "url" + 11 位 id → 保留（回归核心）。
    expect(isYtmusicVideoEntry(realYtmVideo("vpBYwcf1p9I", "v"))).toBe(true);
    expect(isYtmusicVideoEntry({ id: "dQw4w9WgXcQ", title: "v", _type: "video" } as YtDlpEntry)).toBe(true);
    expect(isYtmusicVideoEntry({ id: "dQw4w9WgXcQ", title: "v" } as YtDlpEntry)).toBe(true);
    // RD 前缀（mix 电台单）：即便 _type 缺失也丢弃。
    expect(isYtmusicVideoEntry({ id: "RD000000000", title: "m" } as YtDlpEntry)).toBe(false);
    // browse 条目：VL 前缀歌单 id 长于 11 位 → 丢弃。
    expect(isYtmusicVideoEntry({ id: "VLPLabcdefgh", title: "p", _type: "playlist" } as YtDlpEntry)).toBe(false);
    expect(isYtmusicVideoEntry({ id: "OLAK5uy_k8example", title: "a", _type: "album" } as YtDlpEntry)).toBe(false);
    // id 恰 11 位但 _type 显式 browse 类型 → 丢弃。
    expect(isYtmusicVideoEntry({ id: "artist123456", title: "a", _type: "artist" } as YtDlpEntry)).toBe(false);
    expect(isYtmusicVideoEntry({ id: "channel12345", title: "c", _type: "channel" } as YtDlpEntry)).toBe(false);
    // 空 id / 非 11 位 id：丢弃（旧口径里 _type=video 空 id 保留，已按新规则收紧）。
    expect(isYtmusicVideoEntry({ id: "", title: "no id", _type: "video" } as YtDlpEntry)).toBe(false);
    expect(isYtmusicVideoEntry({ id: "short", title: "s", _type: "video" } as YtDlpEntry)).toBe(false);
  });
});

describe("YtmusicProvider.search — offset 切片（照抄 YouTubeProvider）", () => {
  it("total=offset+limit 拉取后本地切片", async () => {
    // 11 位视频 ID 形态 + 真实 _type:"url"（与部署实测输出一致）。
    const entries = Array.from({ length: 8 }, (_, i) =>
      realYtmVideo(`vid${String(i).padStart(8, "0")}`, `S${i}`),
    );
    h.next.stdout = ndjson(entries);
    const p = new YtmusicProvider();
    const first = await p.search("q", 3, 0);
    expect(h.calls[0].args[0]).toContain("music.youtube.com");
    expect(first.songs.map((s) => s.id)).toEqual(["vid00000000", "vid00000001", "vid00000002"]);

    h.calls.length = 0;
    const second = await p.search("q", 3, 3);
    expect(second.songs.map((s) => s.id)).toEqual(["vid00000003", "vid00000004", "vid00000005"]);
    // 两页在原始结果流上首尾相接：不重不漏。
    expect(second.songs.map((s) => s.id)).not.toEqual(
      expect.arrayContaining(first.songs.map((s) => s.id)),
    );
  });

  it("切片发生在过滤之前：页内 browse 条目被丢弃，但不会把后页条目顶进来", async () => {
    // 前 4 条里混一个 playlist：limit=2 offset=0 → 原始窗口是前 2 条（都是视频）。
    h.next.stdout = ndjson([
      realYtmVideo("vid00000000", "S0"),
      realYtmVideo("vid00000001", "S1"),
      { id: "RD000000001", title: "Mix", _type: "playlist" } as YtDlpEntry,
      realYtmVideo("vid00000003", "S3"),
    ]);
    const result = await new YtmusicProvider().search("q", 2, 0);
    expect(result.songs.map((s) => s.id)).toEqual(["vid00000000", "vid00000001"]);
  });

  it("窗口内全是 browse 条目时返回空页（而非越界取后面条目）", async () => {
    h.next.stdout = ndjson([
      { id: "RD000000001", title: "Mix", _type: "playlist" },
      { id: "VLPLabcdefgh", title: "PL", _type: "playlist" },
    ]);
    const result = await new YtmusicProvider().search("q", 2, 0);
    expect(result.songs).toEqual([]);
  });
});

describe("YtmusicProvider.getSongUrl — 复用 YouTube 解析", () => {
  it("watch URL + bestaudio 格式串 + requireProxy:true", async () => {
    h.next.stdout = "https://manifest.googlevideo.com/audio\n";
    const result = await new YtmusicProvider().getSongUrl("dQw4w9WgXcQ");
    expect(h.calls.length).toBe(1);
    const args = h.calls[0].args;
    expect(args[0]).toBe("https://www.youtube.com/watch?v=dQw4w9WgXcQ");
    expect(args).toContain("--get-url");
    expect(args).toContain("-f");
    expect(args).toContain("bestaudio[ext=webm]/bestaudio[ext=m4a]/bestaudio");
    expect(result).toEqual({
      url: "https://manifest.googlevideo.com/audio",
      requireProxy: true,
    });
  });

  it("与 YouTubeProvider.getSongUrl 发出逐字节相同的 yt-dlp 参数（共享 helper）", async () => {
    h.next.stdout = "https://manifest.googlevideo.com/audio\n";
    await new YouTubeProvider().getSongUrl("sameVideoId1");
    const ytArgs = [...h.calls[0].args];
    h.calls.length = 0;
    // 清掉上一次解析写入的取流缓存——否则第二次调用命中缓存、根本不起
    // yt-dlp，比较不到参数（缓存行为本身另有专门用例覆盖）。
    resetYtAudioUrlCache();
    await new YtmusicProvider().getSongUrl("sameVideoId1");
    expect(h.calls[0].args).toEqual(ytArgs);
  });

  it("解析失败返回 null（不 throw）", async () => {
    h.next.error = new Error("Sign in to confirm you are not a bot");
    expect(await new YtmusicProvider().getSongUrl("abc")).toBeNull();
  });
});

describe("YtmusicProvider — 代理/cookie 复用模块级注入（youtubeProxy/youtubeCookies）", () => {
  it("搜索子进程同样挂代理 env 与 --cookies（不另起配置）", async () => {
    const cookiePath = join(tmpDir, "yt.txt");
    writeFileSync(
      cookiePath,
      "# Netscape HTTP Cookie File\n.youtube.com\tTRUE\t/\tTRUE\t2147483647\tSID\tsecret-value\n",
    );
    configureYouTubeSource({ proxy: "http://127.0.0.1:7897", cookiesPath: cookiePath });
    h.next.stdout = ndjson([realYtmVideo("dQw4w9WgXcQ", "T")]);
    await new YtmusicProvider().search("hello");
    const env = h.calls[0].opts.env!;
    expect(env.HTTP_PROXY).toBe("http://127.0.0.1:7897");
    expect(env.https_proxy).toBe("http://127.0.0.1:7897");
    expect(h.calls[0].args.slice(-2)).toEqual(["--cookies", cookiePath]);
    // cookie 内容绝不进参数。
    expect(JSON.stringify(h.calls[0].args)).not.toContain("secret-value");
  });

  it("getSongUrl 子进程同样挂代理 env 与 --cookies", async () => {
    const cookiePath = join(tmpDir, "yt.txt");
    writeFileSync(cookiePath, "# Netscape HTTP Cookie File\n");
    configureYouTubeSource({ proxy: "http://127.0.0.1:7897", cookiesPath: cookiePath });
    h.next.stdout = "https://manifest.googlevideo.com/audio\n";
    await new YtmusicProvider().getSongUrl("abc");
    expect(h.calls[0].opts.env!.HTTPS_PROXY).toBe("http://127.0.0.1:7897");
    expect(h.calls[0].args.slice(-2)).toEqual(["--cookies", cookiePath]);
  });
});

describe("YtmusicProvider — 元数据与空实现", () => {
  it("getSongDetail 复用 watch URL dump-json，platform=ytmusic", async () => {
    h.next.stdout = JSON.stringify({
      id: "dQw4w9WgXcQ",
      title: "Song",
      uploader: "Artist",
      duration: 180.6,
      thumbnail: "http://t/2",
    });
    const song = await new YtmusicProvider().getSongDetail("dQw4w9WgXcQ");
    expect(h.calls[0].args[0]).toBe("https://www.youtube.com/watch?v=dQw4w9WgXcQ");
    expect(h.calls[0].args).toContain("--dump-json");
    expect(song).toEqual({
      id: "dQw4w9WgXcQ",
      name: "Song",
      artist: "Artist",
      album: "YouTube Music",
      duration: 181,
      coverUrl: "http://t/2",
      platform: "ytmusic",
    });
  });

  it("getSongDetail 失败返回 null", async () => {
    h.next.error = new Error("boom");
    expect(await new YtmusicProvider().getSongDetail("x")).toBeNull();
  });

  it("【体验修复 C】getPlaylistSongs 委托共享展开：platform=ytmusic、封面来自 thumbnails", async () => {
    h.next.stdout =
      ndjson([
        {
          id: "vpBYwcf1p9I",
          title: "First",
          _type: "url",
          duration: 100,
          thumbnails: [
            { url: "https://i.ytimg.com/vi/vpBYwcf1p9I/default.jpg", width: 120, height: 90 },
            { url: "https://i.ytimg.com/vi/vpBYwcf1p9I/hqdefault.jpg", width: 480, height: 360 },
          ],
          playlist_title: "PL Title",
          playlist_count: 1,
        },
      ]) + "\n";
    const songs = await new YtmusicProvider().getPlaylistSongs("PLwUNvBOxUWrGmsycbYT7PmpAKV6EhvdXj");
    // 与 YouTubeProvider 同一条展开命令（格式串只留一份，见 ytdlp.test.ts）。
    expect(h.calls[0].args[0]).toBe("https://www.youtube.com/playlist?list=PLwUNvBOxUWrGmsycbYT7PmpAKV6EhvdXj");
    expect(h.calls[0].args).toContain("--flat-playlist");
    expect(songs).toHaveLength(1);
    expect(songs[0]).toMatchObject({
      id: "vpBYwcf1p9I",
      name: "First",
      platform: "ytmusic",
      album: "YouTube Music",
      coverUrl: "https://i.ytimg.com/vi/vpBYwcf1p9I/hqdefault.jpg",
    });
  });

  it("【体验修复 C】展开失败（YTM 原生 L 前缀等 yt-dlp 拉不动）→ []，不 throw", async () => {
    h.next.error = new Error("Requested format is not available");
    expect(await new YtmusicProvider().getPlaylistSongs("LMabcdefgh")).toEqual([]);
  });

  it("【体验修复 B】getPlaylistDetail 委托共享 helper：playlist_title + 首曲封面", async () => {
    h.next.stdout =
      JSON.stringify({
        id: "vpBYwcf1p9I",
        title: "First",
        thumbnails: [{ url: "https://i.ytimg.com/vi/vpBYwcf1p9I/hqdefault.jpg", width: 480, height: 360 }],
        playlist_title: "xQc Playlist (Updated May 2026)",
        playlist_count: 137,
      }) + "\n";
    const detail = await new YtmusicProvider().getPlaylistDetail("PLwUNvBOxUWrGmsycbYT7PmpAKV6EhvdXj");
    expect(h.calls[0].args).toContain("--playlist-items");
    expect(detail).toEqual({
      id: "PLwUNvBOxUWrGmsycbYT7PmpAKV6EhvdXj",
      name: "xQc Playlist (Updated May 2026)",
      description: "",
      coverUrl: "https://i.ytimg.com/vi/vpBYwcf1p9I/hqdefault.jpg",
      songCount: 137,
    });
  });

  it("getAuthStatus 共用 yt-dlp 可用性检测", async () => {
    h.next.stdout = "2026.12.12\n";
    const ok = await new YtmusicProvider().getAuthStatus();
    expect(h.calls[0].args).toEqual(["--version"]);
    expect(ok).toEqual({ loggedIn: true, nickname: "YouTube Music (yt-dlp)" });

    h.calls.length = 0;
    resetYtDlpAvailabilityCache();
    h.next.error = new Error("ENOENT");
    const missing = await new YtmusicProvider().getAuthStatus();
    expect(missing.loggedIn).toBe(false);
    expect(missing.nickname).toContain("not installed");
  });

  it("QR / cookie / 歌词 / 推荐均为 YouTube 同款空实现", async () => {
    const p = new YtmusicProvider();
    expect(await p.getQrCode()).toEqual({ qrUrl: "", key: "" });
    expect(await p.checkQrCodeStatus("k")).toBe("expired");
    expect(await p.getLyrics("x")).toEqual([]);
    expect(await p.getRecommendPlaylists()).toEqual([]);
    expect(await p.getAlbumSongs("x")).toEqual([]);
    p.setCookie("whatever");
    expect(p.getCookie()).toBe("");
    expect(p.platform).toBe("ytmusic");
  });

  it("quality 读写与 YouTube 同款（不参与解析）", () => {
    const p = new YtmusicProvider();
    expect(p.getQuality()).toBe("bestaudio");
    p.setQuality("128");
    expect(p.getQuality()).toBe("128");
  });
});