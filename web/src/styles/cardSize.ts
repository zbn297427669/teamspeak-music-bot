/**
 * 卡片大小（紧凑 / 标准 / 大）——存法同 themePreference（localStorage 直读直写）。
 *
 * 根节点 data-card-size 属性驱动 global.scss 里的 --playlist-grid-cols /
 * --playlist-grid-gap / --playlist-cover-size 变量（作用范围 = 歌单卡片网格
 * playlist-grid）。列数的断点收口（≤1200px 4 列、≤900px 3 列封顶）也在
 * global.scss / mobile.scss 里，这里只管「档位 → 根节点属性」。
 */

export type CardSize = 'compact' | 'standard' | 'large';

export const CARD_SIZES: readonly CardSize[] = ['compact', 'standard', 'large'];

export const CARD_SIZE_DEFAULT: CardSize = 'standard';

export const CARD_SIZE_STORAGE_KEY = 'card-size';

export function isCardSize(value: unknown): value is CardSize {
  return typeof value === 'string' && (CARD_SIZES as readonly string[]).includes(value);
}

export function readCardSize(): CardSize {
  try {
    const saved = localStorage.getItem(CARD_SIZE_STORAGE_KEY);
    return isCardSize(saved) ? saved : CARD_SIZE_DEFAULT;
  } catch {
    return CARD_SIZE_DEFAULT;
  }
}

export function saveCardSize(size: CardSize): void {
  try {
    localStorage.setItem(CARD_SIZE_STORAGE_KEY, size);
  } catch {
    // localStorage 不可用（隐私浏览等）：静默 no-op，选择保留在本次会话。
  }
}

/** 写根节点 data 属性（与 applyDocumentTheme 同款机制），CSS 变量跟着属性走。 */
export function applyDocumentCardSize(size: CardSize): void {
  document.documentElement.dataset.cardSize = size;
}