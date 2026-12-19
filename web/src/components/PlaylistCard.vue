<template>
  <div class="playlist-card hover-scale">
    <RouterLink :to="to" class="playlist-card-link">
      <!-- 封面 wrapper：与封面同尺寸的定位上下文——「导入」角标 / 删除按钮
           压在封面四角上，而不是漂在比封面宽的网格列空白里。尺寸规则与
           global.scss / mobile.scss 对 .cover-art 的覆盖保持同一口径。 -->
      <div class="cover-wrap">
        <CoverArt :url="item.coverUrl" :size="160" :radius="10" :show-shadow="true" />
        <!-- 「导入」角标：仅导入弹窗收藏的条目（封面左上角，不占布局高度） -->
        <span v-if="badges.showImported" class="imported-badge">导入</span>
        <!-- 删除入口（仅收藏卡片）：.stop.prevent 阻断冒泡——按钮在
             RouterLink 内，不拦的话点删除会顺带导航进详情页 -->
        <button
          v-if="deletable"
          type="button"
          class="delete-btn"
          title="取消收藏"
          aria-label="取消收藏"
          @click.stop.prevent="confirmOpen = true"
        >
          <Icon icon="mdi:trash-can-outline" />
        </button>
      </div>
      <div class="playlist-name">{{ item.name }}</div>
      <div class="playlist-card-meta">
        <span class="platform-badge" :class="badgeClass">{{ badges.platformText }}</span>
        <span class="playlist-count">{{ item.songCount }} 首</span>
      </div>
    </RouterLink>

    <!-- 确认弹窗：Teleport 到 body——卡片 hover-scale 的 transform 会让
         fixed 定位失效，必须脱离卡片上下文。 -->
    <Teleport to="body">
      <div v-if="confirmOpen" class="fav-confirm-overlay" @click.self="confirmOpen = false">
        <div class="fav-confirm-dialog" role="dialog" aria-modal="true" aria-label="取消收藏">
          <div class="fav-confirm-title">取消收藏</div>
          <div class="fav-confirm-text">
            确定要取消收藏「{{ item.name }}」吗？它会从「我的收藏」移除（歌单本身不受影响）。
          </div>
          <div class="fav-confirm-actions">
            <button type="button" class="fav-confirm-cancel" @click="confirmOpen = false">取消</button>
            <button type="button" class="fav-confirm-ok" @click="onConfirm">删除</button>
          </div>
        </div>
      </div>
    </Teleport>
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue';
import { RouterLink } from 'vue-router';
import { Icon } from '@iconify/vue';
import CoverArt from './CoverArt.vue';
import { playlistCardBadges, platformBadgeClass, type PlaylistCardItem } from './playlistCard.js';

const props = withDefaults(
  defineProps<{
    item: PlaylistCardItem;
    /** 路由目标（/playlist/:id?platform=:platform）。 */
    to: string;
    /** true = 收藏卡片：显示删除入口 + 确认弹窗；平台原生歌单卡片不传。 */
    deletable?: boolean;
  }>(),
  { deletable: false },
);

const emit = defineEmits<{ delete: [] }>();

const badges = computed(() => playlistCardBadges(props.item));
const badgeClass = computed(() => platformBadgeClass(props.item.platform));
const confirmOpen = ref(false);

function onConfirm() {
  confirmOpen.value = false;
  emit('delete');
}
</script>

<style lang="scss" scoped>
.playlist-card {
  position: relative;
  min-width: 0;
}

.playlist-card-link {
  display: block;
  text-decoration: none;
  color: inherit;
}

/* 封面定位上下文：与 global.scss / mobile.scss 对 .cover-art 的尺寸覆盖
   同口径——>768px 跟档位变量（窄列里 max-width 收小），≤768px 流式 100%。
   「导入」角标与删除按钮绝对定位在这里，永远压在封面四角上。 */
.cover-wrap {
  position: relative;
  width: var(--playlist-cover-size, 160px);
  max-width: 100%;
}

@media (max-width: 768px) {
  .cover-wrap {
    width: 100%;
  }
}

/* 「导入」角标：封面左上角小 chip，pointer-events:none 不挡卡片点击。 */
.imported-badge {
  position: absolute;
  top: 6px;
  left: 6px;
  z-index: 2;
  padding: 1px 6px;
  font-size: var(--fs-micro);
  font-weight: var(--fw-semi);
  line-height: 1.5;
  color: #fff;
  background: rgba(17, 24, 39, 0.72);
  border-radius: var(--radius-xs);
  backdrop-filter: blur(2px);
  pointer-events: none;
}

/* 删除按钮：封面右上角，压在封面上不占布局；hover 变红给出危险 affordance。
   触屏没有 hover，常驻不透明。 */
.delete-btn {
  position: absolute;
  top: 6px;
  right: 6px;
  z-index: 2;
  display: grid;
  place-items: center;
  width: 30px;
  height: 30px;
  padding: 0;
  border: none;
  border-radius: var(--radius-sm);
  background: rgba(17, 24, 39, 0.55);
  color: #fff;
  font-size: 17px;
  cursor: pointer;
  opacity: 0.85;
  transition: background var(--transition-fast), opacity var(--transition-fast);

  &:hover {
    background: rgba(239, 68, 68, 0.92);
    opacity: 1;
  }
}

@media (hover: none) {
  .delete-btn {
    opacity: 1;
  }
}

/* 平台徽标 + 首数同一行：徽标沿用 SongCard 的 badge 视觉口径（小 chip）。 */
.playlist-card-meta {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-top: 2px;
  min-width: 0;
  overflow: hidden;
}

.platform-badge {
  flex-shrink: 0;
  font-size: var(--fs-micro);
  font-weight: var(--fw-semi);
  padding: 1px 6px;
  border-radius: var(--radius-xs);
  line-height: 1.4;
  background: var(--hover-bg);
  color: var(--text-secondary);
}

.badge-netease {
  background: var(--brand-netease-15);
  color: var(--brand-netease);
}

.badge-qq {
  background: var(--brand-qq-15);
  color: var(--brand-qq);
}

.badge-kugou {
  background: var(--brand-kugou-12);
  color: var(--brand-kugou);
}

.badge-bilibili {
  background: var(--brand-bilibili-15);
  color: var(--brand-bilibili);
}

.badge-youtube {
  background: var(--brand-youtube-12);
  color: var(--brand-youtube);
}

/* YouTube Music：与 badge-youtube 同系品牌红（SongCard 同口径）。 */
.badge-ytmusic {
  background: var(--brand-youtube-12);
  color: var(--brand-youtube);
}

.badge-spotify {
  background: var(--brand-spotify-12);
  color: var(--brand-spotify);
}

.badge-jellyfin {
  background: var(--brand-jellyfin-12);
  color: var(--brand-jellyfin);
}

.playlist-name {
  margin-top: 8px;
  font-size: var(--fs-sm);
  font-weight: var(--fw-medium);
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}

.playlist-count {
  font-size: var(--fs-xs);
  color: var(--text-tertiary);
  min-width: 0;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

/* 取消收藏确认弹窗（Teleport 到 body，样式与导入弹窗同一套视觉）。 */
.fav-confirm-overlay {
  position: fixed;
  inset: 0;
  z-index: 1100;
  background: var(--bg-modal-scrim);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 16px;
}

.fav-confirm-dialog {
  background: var(--bg-secondary);
  border-radius: var(--radius-lg);
  padding: 20px;
  width: 380px;
  max-width: 100%;
  box-shadow: var(--shadow-modal);
}

.fav-confirm-title {
  font-size: 16px;
  font-weight: 700;
  color: var(--text-primary);
}

.fav-confirm-text {
  margin-top: 8px;
  font-size: 13px;
  line-height: 1.6;
  color: var(--text-secondary);
}

.fav-confirm-actions {
  margin-top: 16px;
  display: flex;
  justify-content: flex-end;
  gap: 10px;
}

.fav-confirm-cancel {
  padding: 8px 16px;
  background: var(--hover-bg);
  border: none;
  border-radius: var(--radius-sm);
  font-size: 13px;
  font-weight: 600;
  color: var(--text-primary);
  cursor: pointer;

  &:hover {
    opacity: 0.85;
  }
}

.fav-confirm-ok {
  padding: 8px 16px;
  background: #ef4444;
  border: none;
  border-radius: var(--radius-sm);
  font-size: 13px;
  font-weight: 600;
  color: #fff;
  cursor: pointer;

  &:hover {
    filter: brightness(1.08);
  }
}
</style>