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
} from "./ytdlp.js";
import type { YtDlpEntry } from "./ytdlp.js";

let tmpDir: string;

beforeEach(() => {
  h.calls.length = 0;
  h.next = { stdout: "", stderr: "", error: null };
  resetYouTubeSourceConfig();
  resetYtDlpAvailabilityCache();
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

describe("YtmusicProvider.search — 搜索 URL 与参数", () => {
  it("走 music.youtube.com/search URL，query 做 URL 编码，flat+dump-json", async () => {
    h.next.stdout = ndjson([{ id: "abc12345678", title: "T", _type: "video" }]);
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
      { id: "aaaaaaaaaaa", title: "A", _type: "video" },
      { id: "bbbbbbbbbbb", title: "B", _type: "video" },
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
    h.next.stdout = ndjson([{ id: "ccccccccccc", title: "C", _type: "video" }]);
    const result = await new YtmusicProvider().search("x");
    expect(result.playlists).toEqual([]);
    expect(result.albums).toEqual([]);
  });
});

describe("YtmusicProvider.search — 条目过滤（只留真视频）", () => {
  it("保留 _type=video 与 11 位视频 ID 形态的条目，platform=ytmusic", async () => {
    h.next.stdout = ndjson([
      { id: "dQw4w9WgXcQ", title: "Video Type", duration: 212, thumbnail: "http://t/1", _type: "video", uploader: "Chan" },
      { id: "zzzzzzzzzzz", title: "No Type But Video-Shaped ID", _type: undefined },
    ]);
    const result = await new YtmusicProvider().search("x");
    expect(result.songs).toHaveLength(2);
    expect(result.songs[0]).toEqual({
      id: "dQw4w9WgXcQ",
      name: "Video Type",
      artist: "Chan",
      album: "YouTube Music",
      duration: 212,
      coverUrl: "http://t/1",
      platform: "ytmusic",
    });
    expect(result.songs[1].platform).toBe("ytmusic");
    expect(result.songs[1].album).toBe("YouTube Music");
  });

  it("丢弃 mix（RD 前缀）、playlist / album / artist 等 browse 条目", async () => {
    h.next.stdout = ndjson([
      { id: "RDCLACK1234", title: "Mix", _type: "playlist" },
      { id: "VLPL-abcdefgh", title: "My Playlist", _type: "playlist" },
      { id: "MPREb_abcdefgh", title: "Album", _type: "album" },
      { id: "artist123456", title: "Artist Card", _type: "artist" },
      { id: "dQw4w9WgXcQ", title: "Real Video", _type: "video" },
    ]);
    const result = await new YtmusicProvider().search("x");
    expect(result.songs.map((s) => s.name)).toEqual(["Real Video"]);
  });

  it("丢弃 id 不是 11 位视频形态且无 _type=video 的杂项条目", async () => {
    h.next.stdout = ndjson([
      { id: "short", title: "Bad ID", _type: undefined },
      { id: "waytoolongtobeavideo", title: "Long ID" },
      { id: "dQw4w9WgXcQ", title: "OK" },
    ]);
    const result = await new YtmusicProvider().search("x");
    expect(result.songs.map((s) => s.name)).toEqual(["OK"]);
  });

  it("isYtmusicVideoEntry 单元口径：RD 前缀一票否决", () => {
    // 即便 _type 缺失或异常，RD 前缀（mix 电台单）也丢弃。
    expect(isYtmusicVideoEntry({ id: "RD000000000", title: "m" } as YtDlpEntry)).toBe(false);
    expect(isYtmusicVideoEntry({ id: "dQw4w9WgXcQ", title: "v", _type: "video" } as YtDlpEntry)).toBe(true);
    expect(isYtmusicVideoEntry({ id: "dQw4w9WgXcQ", title: "v" } as YtDlpEntry)).toBe(true);
    expect(isYtmusicVideoEntry({ id: "VLPLabcdefgh", title: "p", _type: "playlist" } as YtDlpEntry)).toBe(false);
    expect(isYtmusicVideoEntry({ id: "", title: "no id", _type: "video" } as YtDlpEntry)).toBe(true);
  });
});

describe("YtmusicProvider.search — offset 切片（照抄 YouTubeProvider）", () => {
  it("total=offset+limit 拉取后本地切片", async () => {
    const entries = Array.from({ length: 8 }, (_, i) => ({
      id: `id${String(i).padStart(8, "0")}`,
      title: `S${i}`,
      _type: "video",
    }));
    h.next.stdout = ndjson(entries);
    const p = new YtmusicProvider();
    const first = await p.search("q", 3, 0);
    expect(h.calls[0].args[0]).toContain("music.youtube.com");
    expect(first.songs.map((s) => s.id)).toEqual(["id00000000", "id00000001", "id00000002"]);

    h.calls.length = 0;
    const second = await p.search("q", 3, 3);
    expect(second.songs.map((s) => s.id)).toEqual(["id00000003", "id00000004", "id00000005"]);
    // 两页在原始结果流上首尾相接：不重不漏。
    expect(second.songs.map((s) => s.id)).not.toEqual(
      expect.arrayContaining(first.songs.map((s) => s.id)),
    );
  });

  it("切片发生在过滤之前：页内 browse 条目被丢弃，但不会把后页条目顶进来", async () => {
    // 前 4 条里混一个 playlist：limit=2 offset=0 → 原始窗口是前 2 条（都是视频）。
    h.next.stdout = ndjson([
      { id: "id00000000", title: "S0", _type: "video" },
      { id: "id00000001", title: "S1", _type: "video" },
      { id: "RD000000001", title: "Mix", _type: "playlist" },
      { id: "id00000003", title: "S3", _type: "video" },
    ]);
    const result = await new YtmusicProvider().search("q", 2, 0);
    expect(result.songs.map((s) => s.id)).toEqual(["id00000000", "id00000001"]);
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
    h.next.stdout = ndjson([{ id: "dQw4w9WgXcQ", title: "T", _type: "video" }]);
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

  it("getPlaylistSongs 恒空（v1 不做 YTM 原生歌单，上游 #14591）", async () => {
    const songs = await new YtmusicProvider().getPlaylistSongs("VLPL-abcdefgh");
    expect(songs).toEqual([]);
    expect(h.calls.length).toBe(0); // 连子进程都不起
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