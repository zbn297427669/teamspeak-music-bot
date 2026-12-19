/**
 * 收藏 store 流（收藏修复包）：
 *  - addFavorite 把「导入」标记透传给 POST /api/favorites（弹窗收藏 imported:true，
 *    心形收藏不传）；
 *  - removeFavorite 调 DELETE /api/favorites/:id 后重取，favoritedPlaylists 即时
 *    更新——首页与音乐库页共用同一 store 状态，删一处两页都消失。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import axios from 'axios';
import { usePlayerStore, type FavoritePlaylist } from './player.js';

function fav(over: Partial<FavoritePlaylist> = {}): FavoritePlaylist {
  return {
    id: 1,
    userId: 'u1',
    platform: 'ytmusic',
    playlistId: 'PLx1',
    name: '电音精选',
    coverUrl: 'https://x/c.jpg',
    songCount: 42,
    createdAt: '2026-12-18 12:04:00',
    ...over,
  };
}

describe('addFavorite — imported 标记透传', () => {
  beforeEach(() => {
    vi.stubGlobal('window', { matchMedia: () => ({ matches: false }) });
    setActivePinia(createPinia());
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('导入弹窗收藏：POST body 带 imported:true', async () => {
    const store = usePlayerStore();
    const post = vi.spyOn(axios, 'post').mockResolvedValue({ data: { success: true } });
    vi.spyOn(axios, 'get').mockResolvedValue({ data: { favorites: [] } });

    await store.addFavorite({
      platform: 'ytmusic',
      playlistId: 'PLimport',
      name: '导入歌单',
      coverUrl: '',
      songCount: 3,
      imported: true,
    });

    expect(post).toHaveBeenCalledTimes(1);
    expect(post).toHaveBeenCalledWith(
      '/api/favorites',
      expect.objectContaining({ playlistId: 'PLimport', imported: true }),
    );
    expect(store.notification?.message).toBe('已收藏');
  });

  it('心形收藏（不传 imported）：body 不带该字段', async () => {
    const store = usePlayerStore();
    const post = vi.spyOn(axios, 'post').mockResolvedValue({ data: { success: true } });
    vi.spyOn(axios, 'get').mockResolvedValue({ data: { favorites: [] } });

    await store.addFavorite({
      platform: 'netease',
      playlistId: 'PLnative',
      name: '我的歌单',
      coverUrl: 'https://x/n.jpg',
      songCount: 9,
    });

    const body = post.mock.calls[0][1] as Record<string, unknown>;
    expect(body).not.toHaveProperty('imported');
  });
});

describe('removeFavorite — 删除收藏并即时更新列表', () => {
  beforeEach(() => {
    vi.stubGlobal('window', { matchMedia: () => ({ matches: false }) });
    setActivePinia(createPinia());
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('DELETE /api/favorites/:id 后重取，卡片从列表移除', async () => {
    const store = usePlayerStore();
    store.favoritedPlaylists = [fav({ id: 1, playlistId: 'PLa' }), fav({ id: 2, playlistId: 'PLb', name: '另一条' })];

    const del = vi.spyOn(axios, 'delete').mockResolvedValue({ data: { success: true } });
    vi.spyOn(axios, 'get').mockResolvedValue({
      data: { favorites: [fav({ id: 2, playlistId: 'PLb', name: '另一条' })] },
    });

    await store.removeFavorite(1);

    expect(del).toHaveBeenCalledWith('/api/favorites/1');
    expect(store.favoritedPlaylists.map((f) => f.id)).toEqual([2]);
    expect(store.notification?.message).toBe('已取消收藏');
  });

  it('404（已被别处删除）：静默重同步，不报错', async () => {
    const store = usePlayerStore();
    store.favoritedPlaylists = [fav()];

    vi.spyOn(axios, 'delete').mockRejectedValue({ response: { status: 404 } });
    const get = vi.spyOn(axios, 'get').mockResolvedValue({ data: { favorites: [] } });

    await store.removeFavorite(1);

    expect(get).toHaveBeenCalled();
    expect(store.favoritedPlaylists).toHaveLength(0);
    expect(store.notification).toBeNull();
  });

  it('其他错误：提示失败、列表保持原样', async () => {
    const store = usePlayerStore();
    store.favoritedPlaylists = [fav()];

    vi.spyOn(axios, 'delete').mockRejectedValue(new Error('network'));

    await store.removeFavorite(1);

    expect(store.favoritedPlaylists).toHaveLength(1);
    expect(store.notification?.type).toBe('error');
  });
});

describe('fetchFavorites — 服务端返回的 imported 标记进入 store', () => {
  beforeEach(() => {
    vi.stubGlobal('window', { matchMedia: () => ({ matches: false }) });
    setActivePinia(createPinia());
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('响应里的 imported 原样保留（卡片角标的数据源）', async () => {
    const store = usePlayerStore();
    vi.spyOn(axios, 'get').mockResolvedValue({
      data: { favorites: [fav({ imported: true }), fav({ id: 2, playlistId: 'PLy', name: '原生', imported: false })] },
    });

    await store.fetchFavorites();

    expect(store.favoritedPlaylists[0].imported).toBe(true);
    expect(store.favoritedPlaylists[1].imported).toBe(false);
  });
});