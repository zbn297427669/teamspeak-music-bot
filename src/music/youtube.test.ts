// 【本地新增】YouTube 源接通测试：yt-dlp 子进程的代理 env 注入、--cookies
// 拼装（mock execFile，不起真子进程）、getSongUrl 的 requireProxy 标记。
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
  // 不挂同一符号的话，youtube.ts 的 promisify(execFile) 会按默认回调约定
  // resolve 成参数数组，runYtDlp 里 raw.trim() 直接抛 TypeError。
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
  YouTubeProvider,
  configureYouTubeSource,
  resetYouTubeSourceConfig,
  resetYtAudioUrlCache,
} from "./youtube.js";

let tmpDir: string;

beforeEach(() => {
  h.calls.length = 0;
  h.next = { stdout: "", stderr: "", error: null };
  resetYouTubeSourceConfig();
  // 【体验修复 D】取流缓存是模块级的：每个用例前清空，避免跨用例命中。
  resetYtAudioUrlCache();
  tmpDir = mkdtempSync(join(tmpdir(), "tsmb-yt-"));
});

afterEach(() => {
  rmSync(tmpDir, { recursive: true, force: true });
  resetYouTubeSourceConfig();
});

/** 写一个真实的 Netscape 格式 cookie 临时文件，返回路径。 */
function writeCookieFile(name = "cookies.txt"): string {
  const p = join(tmpDir, name);
  writeFileSync(
    p,
    "# Netscape HTTP Cookie File\n.youtube.com\tTRUE\t/\tTRUE\t2147483647\tSID\tsecret-value\n",
  );
  return p;
}

describe("runYtDlp — 代理 env 注入（youtubeProxy）", () => {
  it("youtubeProxy 非空时给子进程 env 副本注入四个代理变量", async () => {
    configureYouTubeSource({ proxy: "http://127.0.0.1:7897" });
    h.next.stdout = '{"id":"abc","title":"T"}\n';
    const p = new YouTubeProvider();
    await p.search("hello");
    expect(h.calls.length).toBe(1);
    const env = h.calls[0].opts.env!;
    expect(env.HTTP_PROXY).toBe("http://127.0.0.1:7897");
    expect(env.HTTPS_PROXY).toBe("http://127.0.0.1:7897");
    expect(env.http_proxy).toBe("http://127.0.0.1:7897");
    expect(env.https_proxy).toBe("http://127.0.0.1:7897");
  });

  it("只改子进程 env 副本，绝不污染 process.env 全局", async () => {
    const saved = {
      HTTP_PROXY: process.env.HTTP_PROXY,
      HTTPS_PROXY: process.env.HTTPS_PROXY,
      http_proxy: process.env.http_proxy,
      https_proxy: process.env.https_proxy,
    };
    delete process.env.HTTP_PROXY;
    delete process.env.HTTPS_PROXY;
    delete process.env.http_proxy;
    delete process.env.https_proxy;
    try {
      configureYouTubeSource({ proxy: "http://127.0.0.1:7897" });
      h.next.stdout = '{"id":"abc"}\n';
      await new YouTubeProvider().search("hello");
      expect(h.calls[0].opts.env!.HTTP_PROXY).toBe("http://127.0.0.1:7897");
      // 全局一个字节都没动——国内平台路径不受 YouTube 代理影响。
      expect(process.env.HTTP_PROXY).toBeUndefined();
      expect(process.env.HTTPS_PROXY).toBeUndefined();
      expect(process.env.http_proxy).toBeUndefined();
      expect(process.env.https_proxy).toBeUndefined();
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k as "HTTP_PROXY"];
        else process.env[k as "HTTP_PROXY"] = v;
      }
    }
  });

  it("youtubeProxy 为空（默认）时不注入——env 就是 process.env 的副本", async () => {
    delete process.env.HTTP_PROXY;
    delete process.env.HTTPS_PROXY;
    h.next.stdout = '{"id":"abc"}\n';
    await new YouTubeProvider().search("hello");
    const env = h.calls[0].opts.env!;
    expect(env.HTTP_PROXY).toBeUndefined();
    expect(env.HTTPS_PROXY).toBeUndefined();
    // 仍是副本而非同一引用。
    expect(env).not.toBe(process.env);
  });

  it("非法代理（socks / 乱码）按没配处理，不注入", async () => {
    configureYouTubeSource({ proxy: "socks5://127.0.0.1:1080" });
    h.next.stdout = '{"id":"abc"}\n';
    await new YouTubeProvider().search("hello");
    const env = h.calls[0].opts.env!;
    expect(env.HTTP_PROXY).toBeUndefined();
    expect(env.HTTPS_PROXY).toBeUndefined();
  });

  it("代理值注入覆盖子进程 env 副本里已有的旧代理", async () => {
    process.env.HTTP_PROXY = "http://stale:1";
    try {
      configureYouTubeSource({ proxy: "http://127.0.0.1:7897" });
      h.next.stdout = '{"id":"abc"}\n';
      await new YouTubeProvider().search("hello");
      expect(h.calls[0].opts.env!.HTTP_PROXY).toBe("http://127.0.0.1:7897");
    } finally {
      delete process.env.HTTP_PROXY;
    }
  });
});

describe("runYtDlp — --cookies 拼装（youtubeCookies）", () => {
  it("cookie 文件存在时所有 yt-dlp 调用追加 --cookies <路径>", async () => {
    const cookiePath = writeCookieFile();
    configureYouTubeSource({ cookiesPath: cookiePath });
    h.next.stdout = '{"id":"abc","title":"T"}\n';
    const p = new YouTubeProvider();
    await p.search("hello");
    expect(h.calls[0].args.slice(-2)).toEqual(["--cookies", cookiePath]);
    // getSongUrl 同样带上（所有调用，不只搜索）。
    h.calls.length = 0;
    h.next.stdout = "https://googlevideo.example/stream\n";
    await p.getSongUrl("abc");
    expect(h.calls[0].args.slice(-2)).toEqual(["--cookies", cookiePath]);
    // 原始参数不被破坏：目标仍是 watch 页地址。
    expect(h.calls[0].args[0]).toContain("youtube.com/watch?v=abc");
  });

  it("cookie 文件不存在时静默不加 --cookies（行为不变）", async () => {
    configureYouTubeSource({ cookiesPath: join(tmpDir, "missing.txt") });
    h.next.stdout = '{"id":"abc"}\n';
    await new YouTubeProvider().search("hello");
    expect(h.calls[0].args).not.toContain("--cookies");
  });

  it("youtubeCookies 为空（默认）时不加 --cookies", async () => {
    h.next.stdout = '{"id":"abc"}\n';
    await new YouTubeProvider().search("hello");
    expect(h.calls[0].args).not.toContain("--cookies");
  });

  it("代理 + cookie 同时配置：env 注入与 --cookies 各走各的", async () => {
    const cookiePath = writeCookieFile("yt.txt");
    configureYouTubeSource({ proxy: "http://127.0.0.1:7897", cookiesPath: cookiePath });
    h.next.stdout = '{"id":"abc"}\n';
    await new YouTubeProvider().search("hello");
    expect(h.calls[0].opts.env!.HTTPS_PROXY).toBe("http://127.0.0.1:7897");
    expect(h.calls[0].args.slice(-2)).toEqual(["--cookies", cookiePath]);
  });

  it("cookie 内容绝不进日志/参数：只有路径出现， nowhere 有内容", async () => {
    const cookiePath = writeCookieFile();
    configureYouTubeSource({ cookiesPath: cookiePath });
    h.next.stdout = '{"id":"abc"}\n';
    await new YouTubeProvider().search("hello");
    const serialized = JSON.stringify(h.calls[0].args);
    expect(serialized).not.toContain("secret-value");
    expect(serialized).not.toContain("SID");
    expect(serialized).toContain(cookiePath); // 路径本身允许出现
  });
});

describe("YouTubeProvider.getSongUrl — requireProxy 标记", () => {
  it("解析出的 googlevideo 流带 requireProxy:true（拉流必走代理）", async () => {
    h.next.stdout = "https://manifest.googlevideo.com/audio\n";
    const result = await new YouTubeProvider().getSongUrl("abc");
    expect(result).toEqual({
      url: "https://manifest.googlevideo.com/audio",
      requireProxy: true,
    });
  });

  it("解析失败返回 null（不 throw）", async () => {
    h.next.error = new Error("Sign in to confirm you are not a bot");
    expect(await new YouTubeProvider().getSongUrl("abc")).toBeNull();
  });
});

describe("YouTubeProvider — 歌单展开 / 元数据委托共享 helper（体验修复 A/B）", () => {
  it("getPlaylistSongs 走共享平铺展开：platform=youtube、封面来自 thumbnails", async () => {
    h.next.stdout = [
      JSON.stringify({
        id: "v1",
        title: "First",
        duration: 100,
        thumbnails: [{ url: "https://i.ytimg.com/vi/v1/hqdefault.jpg", width: 480, height: 360 }],
      }),
      JSON.stringify({ id: "v2", title: "Second", thumbnail: "https://legacy/c2.jpg" }),
    ].join("\n") + "\n";
    const songs = await new YouTubeProvider().getPlaylistSongs("PLabc");
    expect(h.calls[0].args[0]).toBe("https://www.youtube.com/playlist?list=PLabc");
    expect(h.calls[0].args).toContain("--flat-playlist");
    expect(songs).toHaveLength(2);
    expect(songs[0]).toMatchObject({ id: "v1", platform: "youtube", coverUrl: "https://i.ytimg.com/vi/v1/hqdefault.jpg" });
    // 旧单数字段仍兼容（回落路径）。
    expect(songs[1].coverUrl).toBe("https://legacy/c2.jpg");
  });

  it("getPlaylistDetail 返回 playlist_title / 首曲封面 / playlist_count", async () => {
    h.next.stdout =
      JSON.stringify({
        id: "v1",
        title: "First",
        thumbnails: [{ url: "https://i.ytimg.com/vi/v1/hqdefault.jpg", width: 480, height: 360 }],
        playlist_title: "My YouTube Playlist",
        playlist_count: 42,
      }) + "\n";
    const detail = await new YouTubeProvider().getPlaylistDetail("PLabc");
    expect(h.calls[0].args).toContain("--playlist-items");
    expect(detail).toEqual({
      id: "PLabc",
      name: "My YouTube Playlist",
      description: "",
      coverUrl: "https://i.ytimg.com/vi/v1/hqdefault.jpg",
      songCount: 42,
    });
  });

  it("getPlaylistDetail 失败 → null（导入预览按无元数据降级，不拖垮展开）", async () => {
    h.next.error = new Error("boom");
    expect(await new YouTubeProvider().getPlaylistDetail("PLbad")).toBeNull();
  });
});