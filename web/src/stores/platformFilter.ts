/**
 * 平台切换（全局平台筛选）——纯逻辑模块。
 *
 * store 只持有状态（platformFilter）；选项列表、失效回退、过滤都在这里，
 * 与 theme.ts / sourceTabs.ts 同一套「逻辑可单测」的做法。
 *
 * 作用范围（owner 拍板）：音乐库页的「我的收藏」「我的歌单」按所选平台
 * 过滤；「全部」= 现状不过滤。最近播放 / 其他 section 与搜索页不受影响。
 */

/** 筛选值：「全部」+ 可能出现在歌单里的各平台。 */
export type PlatformFilter =
  | 'all'
  | 'netease'
  | 'qq'
  | 'kugou'
  | 'bilibili'
  | 'youtube'
  | 'ytmusic'
  | 'jellyfin'
  | 'spotify';

export const ALL_PLATFORM_FILTERS: readonly PlatformFilter[] = [
  'all',
  'netease',
  'qq',
  'kugou',
  'bilibili',
  'youtube',
  'ytmusic',
  'jellyfin',
  'spotify',
];

/** 固定展示顺序（不含「全部」）：owner 口径里列的平台顺序。 */
const PLATFORM_ORDER: readonly Exclude<PlatformFilter, 'all'>[] = [
  'netease',
  'qq',
  'kugou',
  'bilibili',
  'youtube',
  'ytmusic',
  'jellyfin',
  'spotify',
];

export const PLATFORM_FILTER_LABELS: Record<PlatformFilter, string> = {
  all: '全部平台',
  netease: '网易云',
  qq: 'QQ',
  kugou: '酷狗',
  bilibili: 'B站',
  youtube: 'YouTube',
  ytmusic: 'YouTube Music',
  jellyfin: 'Jellyfin',
  spotify: 'Spotify',
};

export function isPlatformFilter(value: unknown): value is PlatformFilter {
  return typeof value === 'string' && (ALL_PLATFORM_FILTERS as readonly string[]).includes(value);
}

export const PLATFORM_FILTER_STORAGE_KEY = 'platform-filter';

/** 存法同 themePreference：localStorage 直读，缺失 / 损坏一律回退「全部」。 */
export function readPlatformFilter(): PlatformFilter {
  try {
    const saved = localStorage.getItem(PLATFORM_FILTER_STORAGE_KEY);
    return isPlatformFilter(saved) ? saved : 'all';
  } catch {
    return 'all';
  }
}

export function savePlatformFilter(value: PlatformFilter): void {
  try {
    localStorage.setItem(PLATFORM_FILTER_STORAGE_KEY, value);
  } catch {
    // localStorage 不可用（隐私浏览等）：静默 no-op，选择保留在本次会话。
  }
}

/** 选择器选项 = 「全部平台」+ enabledProviders 里实际有的平台（服务端门控口径）。 */
export function platformFilterOptions(enabledProviders: readonly string[]): PlatformFilter[] {
  return ['all', ...PLATFORM_ORDER.filter((p) => enabledProviders.includes(p))];
}

/**
 * 持久化的选择可能指向已被管理员停用的平台：按「全部」处理，
 * 别让音乐库停在一个永远空白的筛选上。
 */
export function resolvePlatformFilter(filter: PlatformFilter, enabledProviders: readonly string[]): PlatformFilter {
  if (filter === 'all') return 'all';
  return enabledProviders.includes(filter) ? filter : 'all';
}

/** 「全部」= 不过滤（现状）；否则只留 platform 相等的条目。 */
export function filterByPlatform<T extends { platform: string }>(items: readonly T[], filter: PlatformFilter): T[] {
  if (filter === 'all') return [...items];
  return items.filter((item) => item.platform === filter);
}

/** 平台徽标文案（导入预览等）：未知平台回退显示原始 id。 */
export function platformLabel(platform: string): string {
  return isPlatformFilter(platform) && platform !== 'all' ? PLATFORM_FILTER_LABELS[platform] : platform;
}