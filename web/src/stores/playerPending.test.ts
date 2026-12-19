// 【体验修复 D】点歌加载反馈：playSong / playNextSong 的 pending 状态。
//  - 被点的歌曲在解析期间（YouTube/YTM 取流实测 ~12s）挂在 pendingSongKeys，
//    SongCard 靠它显示转圈；响应回来（成功 / 失败）必须清除。
//  - 仅 youtube / ytmusic 平台曲目发一次 toast（playArtist 先例）。
//  - pending 是纯视觉标记：不阻塞其他操作（别的歌照点、标记不重复堆积）。
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import axios from "axios";
import { usePlayerStore, type Song } from "./player.js";

function track(over: Partial<Song> = {}): Song {
  return {
    id: "vid1",
    name: "Song",
    artist: "A",
    album: "X",
    duration: 180,
    coverUrl: "",
    platform: "ytmusic",
    ...over,
  };
}

/** 手动控制的 axios.post：观察「请求进行中」的中间态。 */
function deferredPost() {
  let resolve!: (v: { data: unknown }) => void;
  let reject!: (e: Error) => void;
  const promise = new Promise<{ data: unknown }>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  const spy = vi.spyOn(axios, "post").mockReturnValue(promise as unknown as ReturnType<typeof axios.post>);
  return { promise, resolve, reject, spy };
}

describe("playSong / playNextSong pending 状态（体验修复 D）", () => {
  beforeEach(() => {
    vi.stubGlobal("window", { matchMedia: () => ({ matches: false }) });
    setActivePinia(createPinia());
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("YouTube/YTM 曲目：解析期间挂 pending + 发一次 toast，响应回来清除", async () => {
    const store = usePlayerStore();
    store.activeBotId = "b1";
    const post = deferredPost();
    const song = track({ platform: "ytmusic", id: "abc12345678" });

    const call = store.playSong(song);
    // 请求进行中：卡片加载态生效。
    expect(store.pendingSongKeys).toEqual(["ytmusic:abc12345678"]);
    expect(store.isSongPending(song)).toBe(true);
    // toast（playArtist 先例）：仅提示一次，info 级。
    expect(store.notification).toMatchObject({ message: "正在解析 YouTube 音源，约需十几秒…", type: "info" });

    post.resolve({ data: { ok: true } });
    await call;
    expect(store.pendingSongKeys).toEqual([]);
    expect(store.isSongPending(song)).toBe(false);
  });

  it("playNextSong 同口径：pending 标记 + 清除", async () => {
    const store = usePlayerStore();
    store.activeBotId = "b1";
    const post = deferredPost();
    const song = track({ platform: "youtube", id: "xyz98765432" });

    const call = store.playNextSong(song);
    expect(store.pendingSongKeys).toEqual(["youtube:xyz98765432"]);
    expect(store.notification?.message).toBe("正在解析 YouTube 音源，约需十几秒…");

    post.resolve({ data: { ok: true, message: "已插入队列" } });
    await call;
    expect(store.pendingSongKeys).toEqual([]);
  });

  it("非 YouTube 系平台：不发 toast，但 pending 标记照常（响应回来清除）", async () => {
    const store = usePlayerStore();
    store.activeBotId = "b1";
    const post = deferredPost();
    const song = track({ platform: "netease", id: "9527" });

    const call = store.playSong(song);
    expect(store.pendingSongKeys).toEqual(["netease:9527"]);
    expect(store.notification).toBeNull(); // 没有 toast

    post.resolve({ data: { ok: true } });
    await call;
    expect(store.pendingSongKeys).toEqual([]);
  });

  it("请求失败（网络异常）：pending 也清除，异常照常上抛（行为不变）", async () => {
    const store = usePlayerStore();
    store.activeBotId = "b1";
    const post = deferredPost();
    const song = track({ platform: "youtube", id: "fail1234567" });

    const call = store.playSong(song, true); // skipPartCheck 无关平台，直接 true 简化
    expect(store.pendingSongKeys).toEqual(["youtube:fail1234567"]);
    post.reject(new Error("network down"));
    await expect(call).rejects.toThrow("network down");
    expect(store.pendingSongKeys).toEqual([]);
  });

  it("同一首重复点击：标记不重复堆积，第一次响应回来即清除", async () => {
    const store = usePlayerStore();
    store.activeBotId = "b1";
    const post = deferredPost();
    const song = track({ platform: "ytmusic", id: "dup12345678" });

    const call1 = store.playSong(song, true);
    const call2 = store.playSong(song, true);
    expect(store.pendingSongKeys).toEqual(["ytmusic:dup12345678"]); // 只有一个键

    post.resolve({ data: { ok: true } });
    await Promise.all([call1, call2]);
    expect(store.pendingSongKeys).toEqual([]);
  });

  it("不同平台的同 id 曲目互不串（键是 platform:id）", async () => {
    const store = usePlayerStore();
    store.activeBotId = "b1";
    const post = deferredPost();
    const yt = track({ platform: "youtube", id: "same12345678" });
    const ytm = track({ platform: "ytmusic", id: "same12345678" });

    const call = store.playSong(yt, true);
    store._markSongPending(ytm); // 模拟另一首同 id 的 YTM 曲目也在解析
    expect(store.pendingSongKeys).toHaveLength(2);
    expect(store.isSongPending(ytm)).toBe(true);
    expect(store.isSongPending(yt)).toBe(true);

    post.resolve({ data: { ok: true } });
    await call;
    expect(store.isSongPending(yt)).toBe(false);
    expect(store.isSongPending(ytm)).toBe(true); // 另一首不受影响
    store._unmarkSongPending(ytm);
    expect(store.pendingSongKeys).toEqual([]);
  });

  it("pending 不阻塞其他操作：解析中的歌之外照常点别的（toast 各发一次）", async () => {
    const store = usePlayerStore();
    store.activeBotId = "b1";
    const post = deferredPost();
    const first = track({ platform: "youtube", id: "aaa12345678" });
    const second = track({ platform: "netease", id: "bbb" });

    const call1 = store.playSong(first, true);
    const call2 = store.playSong(second, true); // 第二个请求照发，不被阻塞
    expect(post.spy).toHaveBeenCalledTimes(2);
    expect(store.pendingSongKeys).toEqual(["youtube:aaa12345678", "netease:bbb"]);

    post.resolve({ data: { ok: true } });
    await Promise.all([call1, call2]);
    expect(store.pendingSongKeys).toEqual([]);
  });
});