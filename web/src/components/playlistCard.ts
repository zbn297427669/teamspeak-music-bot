/**
 * 歌单卡片（PlaylistCard.vue）的纯逻辑——徽标模型可单测，组件只负责渲染。
 *
 * 两类卡片共用：
 *  - 「我的收藏」（favoritedPlaylists）：平台徽标 +（imported 时）「导入」角标
 *    + 删除入口；
 *  - 「我的歌单」（平台原生 userPlaylists）：只有平台徽标，无「导入」角标、
 *    无删除（原生歌单不归收藏管）。
 */
import { platformLabel } from '../stores/platformFilter.js';

export interface PlaylistCardItem {
  name: string;
  coverUrl: string;
  songCount: number;
  platform: string;
  /** 仅收藏条目有（后端 favorite_playlists.imported）；平台原生歌单无此字段。 */
  imported?: boolean;
}

export interface PlaylistCardBadges {
  /** 平台徽标文案（platformLabel 口径：未知平台回退原始 id）。 */
  platformText: string;
  /** 是否显示「导入」角标——只有导入弹窗收藏的条目为 true。 */
  showImported: boolean;
}

export function playlistCardBadges(
  item: Pick<PlaylistCardItem, 'platform' | 'imported'>,
): PlaylistCardBadges {
  return {
    platformText: platformLabel(item.platform),
    showImported: item.imported === true,
  };
}

/** 平台徽标配色 class（与 SongCard 的 badge-* 同一套品牌色口径）。 */
const BADGE_CLASS: Record<string, string> = {
  netease: 'badge-netease',
  qq: 'badge-qq',
  kugou: 'badge-kugou',
  bilibili: 'badge-bilibili',
  youtube: 'badge-youtube',
  ytmusic: 'badge-ytmusic',
  spotify: 'badge-spotify',
  jellyfin: 'badge-jellyfin',
};

/** 未知平台回退中性样式（无 class → 组件里的默认灰底）。 */
export function platformBadgeClass(platform: string): string {
  return BADGE_CLASS[platform] ?? '';
}