import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  filterByPlatform,
  isPlatformFilter,
  platformFilterOptions,
  platformLabel,
  readPlatformFilter,
  resolvePlatformFilter,
  savePlatformFilter,
  PLATFORM_FILTER_LABELS,
  PLATFORM_FILTER_STORAGE_KEY,
  type PlatformFilter,
} from './platformFilter.js';

afterEach(() => vi.unstubAllGlobals());

/** 最小 localStorage 桩：可预置值、记录写入。 */
function stubStorage(initial: Record<string, string> = {}) {
  const store = { ...initial };
  const setItem = vi.fn((k: string, v: string) => { store[k] = v; });
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => store[k] ?? null,
    setItem,
  });
  return { store, setItem };
}

const ENABLED = ['netease', 'qq', 'bilibili', 'youtube', 'ytmusic', 'kugou'];

describe('platformFilter 持久化（同 themePreference 机制）', () => {
  it('默认「全部」；损坏 / 未知值一律回退「全部」', () => {
    for (const [saved, expected] of [
      [null, 'all'],
      ['', 'all'],
      ['netease', 'netease'],
      ['ytmusic', 'ytmusic'],
      ['spotify', 'spotify'],
      ['radio', 'all'],       // radio 不是筛选值
      ['local', 'all'],       // local 不是筛选值
      ['__proto__', 'all'],
    ] as Array<[string | null, PlatformFilter]>) {
      stubStorage(saved === null ? {} : { [PLATFORM_FILTER_STORAGE_KEY]: saved });
      expect(readPlatformFilter()).toBe(expected);
    }
  });

  it('localStorage 被禁时静默回退「全部」，写入不抛', () => {
    vi.stubGlobal('localStorage', {
      getItem: () => { throw new Error('blocked'); },
      setItem: () => { throw new Error('blocked'); },
    });
    expect(readPlatformFilter()).toBe('all');
    expect(() => savePlatformFilter('qq')).not.toThrow();
  });

  it('保存后能读回（round-trip）', () => {
    const { store } = stubStorage();
    savePlatformFilter('youtube');
    expect(store[PLATFORM_FILTER_STORAGE_KEY]).toBe('youtube');
    expect(readPlatformFilter()).toBe('youtube');
  });

  it('isPlatformFilter 只认白名单值', () => {
    expect(isPlatformFilter('all')).toBe(true);
    expect(isPlatformFilter('bilibili')).toBe(true);
    expect(isPlatformFilter('radio')).toBe(false);
    expect(isPlatformFilter(null)).toBe(false);
    expect(isPlatformFilter(42)).toBe(false);
  });
});

describe('platformFilterOptions / resolvePlatformFilter', () => {
  it('选项 = 全部平台 + enabledProviders 里有的平台（固定顺序）', () => {
    expect(platformFilterOptions(ENABLED)).toEqual(['all', 'netease', 'qq', 'kugou', 'bilibili', 'youtube', 'ytmusic']);
    expect(platformFilterOptions([])).toEqual(['all']);
    // 未启用的平台不进选项；顺序不随 enabledProviders 的数组顺序变。
    expect(platformFilterOptions(['spotify', 'qq'])).toEqual(['all', 'qq', 'spotify']);
  });

  it('已停用的平台按「全部」处理；启用 / 全部原样保留', () => {
    expect(resolvePlatformFilter('all', ENABLED)).toBe('all');
    expect(resolvePlatformFilter('qq', ENABLED)).toBe('qq');
    expect(resolvePlatformFilter('jellyfin', ENABLED)).toBe('all'); // jellyfin 未启用
    expect(resolvePlatformFilter('youtube', [])).toBe('all');
  });
});

describe('filterByPlatform', () => {
  const items = [
    { platform: 'netease', id: 'a' },
    { platform: 'qq', id: 'b' },
    { platform: 'netease', id: 'c' },
  ];

  it('「全部」= 现状不过滤（返回副本，不改变原数组）', () => {
    const out = filterByPlatform(items, 'all');
    expect(out).toEqual(items);
    expect(out).not.toBe(items);
  });

  it('具体平台只留 platform 相等的条目', () => {
    expect(filterByPlatform(items, 'netease').map((i) => i.id)).toEqual(['a', 'c']);
    expect(filterByPlatform(items, 'qq').map((i) => i.id)).toEqual(['b']);
    expect(filterByPlatform(items, 'youtube')).toEqual([]);
  });
});

describe('platformLabel / 标签表', () => {
  it('每个筛选值都有非空中文/品牌标签', () => {
    for (const v of ['all', 'netease', 'qq', 'kugou', 'bilibili', 'youtube', 'ytmusic', 'jellyfin', 'spotify'] as PlatformFilter[]) {
      expect(PLATFORM_FILTER_LABELS[v]).toBeTruthy();
    }
    expect(PLATFORM_FILTER_LABELS.all).toBe('全部平台');
    expect(PLATFORM_FILTER_LABELS.ytmusic).toBe('YouTube Music');
  });

  it('徽标文案：已知平台出标签，未知平台回退原始 id，「全部」不出现在徽标里', () => {
    expect(platformLabel('netease')).toBe('网易云');
    expect(platformLabel('ytmusic')).toBe('YouTube Music');
    expect(platformLabel('kugou')).toBe('酷狗');
    expect(platformLabel('some-future-platform')).toBe('some-future-platform');
    expect(platformLabel('all')).toBe('all');
  });
});