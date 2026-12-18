import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  applyDocumentCardSize,
  isCardSize,
  readCardSize,
  saveCardSize,
  CARD_SIZE_DEFAULT,
  CARD_SIZE_STORAGE_KEY,
  type CardSize,
} from './cardSize.js';

afterEach(() => vi.unstubAllGlobals());

function stubStorage(initial: Record<string, string> = {}) {
  const store = { ...initial };
  const setItem = vi.fn((k: string, v: string) => { store[k] = v; });
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => store[k] ?? null,
    setItem,
  });
  return { store, setItem };
}

describe('cardSize 持久化（同 themePreference 机制）', () => {
  it('默认「标准」；损坏 / 未知值一律回退「标准」', () => {
    for (const [saved, expected] of [
      [null, 'standard'],
      ['', 'standard'],
      ['compact', 'compact'],
      ['large', 'large'],
      ['huge', 'standard'],
      ['__proto__', 'standard'],
    ] as Array<[string | null, CardSize]>) {
      stubStorage(saved === null ? {} : { [CARD_SIZE_STORAGE_KEY]: saved });
      expect(readCardSize()).toBe(expected);
    }
    expect(CARD_SIZE_DEFAULT).toBe('standard');
  });

  it('localStorage 被禁时静默回退「标准」，写入不抛', () => {
    vi.stubGlobal('localStorage', {
      getItem: () => { throw new Error('blocked'); },
      setItem: () => { throw new Error('blocked'); },
    });
    expect(readCardSize()).toBe('standard');
    expect(() => saveCardSize('large')).not.toThrow();
  });

  it('保存后能读回（round-trip）', () => {
    const { store } = stubStorage();
    saveCardSize('compact');
    expect(store[CARD_SIZE_STORAGE_KEY]).toBe('compact');
    expect(readCardSize()).toBe('compact');
  });

  it('isCardSize 只认三档', () => {
    expect(isCardSize('compact')).toBe(true);
    expect(isCardSize('standard')).toBe(true);
    expect(isCardSize('large')).toBe(true);
    expect(isCardSize('medium')).toBe(false);
    expect(isCardSize(null)).toBe(false);
    expect(isCardSize(1)).toBe(false);
  });
});

describe('applyDocumentCardSize（根节点 data 属性驱动 CSS 变量）', () => {
  it('把档位写到 <html> 的 data-card-size 上', () => {
    const dataset: Record<string, string> = {};
    vi.stubGlobal('document', { documentElement: { dataset } });
    applyDocumentCardSize('compact');
    expect(dataset.cardSize).toBe('compact');
    applyDocumentCardSize('large');
    expect(dataset.cardSize).toBe('large');
  });
});