/**
 * 歌单卡片徽标模型（PlaylistCard.vue 的纯逻辑部分）。
 * 口径：「我的收藏 / 我的歌单」都显示平台徽标（platformLabel 文案）；
 * 「导入」角标只属于导入弹窗收藏的条目（imported === true）。
 */
import { describe, it, expect } from 'vitest';
import { playlistCardBadges, platformBadgeClass } from './playlistCard.js';

describe('playlistCardBadges — 平台徽标', () => {
  it('ytmusic → YouTube Music（platformLabel 口径）', () => {
    expect(playlistCardBadges({ platform: 'ytmusic' }).platformText).toBe('YouTube Music');
  });

  it('各平台文案与 PLATFORM_FILTER_LABELS 一致', () => {
    expect(playlistCardBadges({ platform: 'netease' }).platformText).toBe('网易云');
    expect(playlistCardBadges({ platform: 'qq' }).platformText).toBe('QQ');
    expect(playlistCardBadges({ platform: 'kugou' }).platformText).toBe('酷狗');
    expect(playlistCardBadges({ platform: 'bilibili' }).platformText).toBe('B站');
    expect(playlistCardBadges({ platform: 'youtube' }).platformText).toBe('YouTube');
    expect(playlistCardBadges({ platform: 'jellyfin' }).platformText).toBe('Jellyfin');
    expect(playlistCardBadges({ platform: 'spotify' }).platformText).toBe('Spotify');
  });

  it('未知平台回退显示原始 id（不空白）', () => {
    expect(playlistCardBadges({ platform: 'mystery' }).platformText).toBe('mystery');
  });
});

describe('playlistCardBadges — 「导入」角标', () => {
  it('imported === true → 显示', () => {
    expect(playlistCardBadges({ platform: 'ytmusic', imported: true }).showImported).toBe(true);
  });

  it('平台原生歌单（无 imported 字段）→ 不显示', () => {
    expect(playlistCardBadges({ platform: 'netease' }).showImported).toBe(false);
  });

  it('imported 非 true（false / 缺席 / 脏值）一律不显示', () => {
    expect(playlistCardBadges({ platform: 'youtube', imported: false }).showImported).toBe(false);
    expect(playlistCardBadges({ platform: 'youtube', imported: undefined }).showImported).toBe(false);
    expect(playlistCardBadges({ platform: 'youtube', imported: 'yes' as unknown as boolean }).showImported).toBe(false);
  });
});

describe('platformBadgeClass — 徽标配色', () => {
  it('已知平台映射到品牌色 class（与 SongCard 同口径）', () => {
    expect(platformBadgeClass('netease')).toBe('badge-netease');
    expect(platformBadgeClass('qq')).toBe('badge-qq');
    expect(platformBadgeClass('kugou')).toBe('badge-kugou');
    expect(platformBadgeClass('bilibili')).toBe('badge-bilibili');
    expect(platformBadgeClass('youtube')).toBe('badge-youtube');
    expect(platformBadgeClass('ytmusic')).toBe('badge-ytmusic');
    expect(platformBadgeClass('spotify')).toBe('badge-spotify');
    expect(platformBadgeClass('jellyfin')).toBe('badge-jellyfin');
  });

  it('未知平台回退中性样式（空 class）', () => {
    expect(platformBadgeClass('mystery')).toBe('');
  });
});