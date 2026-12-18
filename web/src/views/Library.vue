<template>
  <div class="library-page">
    <div class="page-header">
      <h1 class="page-title">音乐库</h1>
      <button v-if="canImport" class="import-btn" @click="importModalOpen = true">
        <Icon icon="mdi:playlist-import" />
        导入歌单
      </button>
    </div>

    <!-- 手机（≤900px）吸顶平台标签条：与 Navbar 的平台选择共用同一 store 状态，双向同步 -->
    <div v-if="platformTabOptions.length > 1" class="platform-tabs">
      <button
        v-for="opt in platformTabOptions"
        :key="opt"
        type="button"
        class="platform-tab"
        :class="{ active: opt === effectivePlatformFilter }"
        @click="store.setPlatformFilter(opt)"
      >
        {{ PLATFORM_FILTER_LABELS[opt] }}
      </button>
    </div>

    <!-- 我的收藏 -->
    <section class="section" v-if="visibleFavorites.length > 0">
      <h2 class="section-title">
        <Icon icon="mdi:heart" style="color: var(--color-primary)" />
        我的收藏
        <span class="section-count">{{ visibleFavorites.length }}</span>
      </h2>
      <div class="playlist-grid">
        <RouterLink
          v-for="fav in visibleFavorites"
          :key="fav.id"
          :to="`/playlist/${fav.playlistId}?platform=${fav.platform}`"
          class="playlist-card hover-scale"
        >
          <CoverArt :url="fav.coverUrl" :size="160" :radius="10" :show-shadow="true" />
          <div class="playlist-name">{{ fav.name }}</div>
          <div class="playlist-count">{{ fav.songCount }} 首</div>
        </RouterLink>
      </div>
    </section>

    <!-- 我的歌单 -->
    <section class="section" v-if="userAvailable.length > 0">
      <h2 class="section-title">
        我的歌单
        <span v-if="currentUserPlaylists.length > 0" class="section-count">{{ currentUserPlaylists.length }}</span>
        <SourceTabs :model-value="userSourceSafe" @update:model-value="userSource = $event" :sources="userAvailable" />
      </h2>
      <div class="playlist-grid">
        <RouterLink
          v-for="pl in currentUserPlaylists"
          :key="pl.id"
          :to="`/playlist/${pl.id}?platform=${pl.platform}`"
          class="playlist-card hover-scale"
        >
          <CoverArt :url="pl.coverUrl" :size="160" :radius="10" :show-shadow="true" />
          <div class="playlist-name">{{ pl.name }}</div>
          <div class="playlist-count">{{ pl.songCount }} 首</div>
        </RouterLink>
      </div>
    </section>

    <!-- 最近播放 -->
    <section class="section">
      <h2 class="section-title">最近播放</h2>
      <div v-if="historyLoading" class="loading">加载中...</div>
      <div v-else-if="history.length === 0" class="empty">暂无播放记录</div>
      <div v-else class="song-list">
        <SongCard
          v-for="(song, i) in history.slice(0, 10)"
          :key="`hist-${song.id}-${i}`"
          :song="song"
          :index="i + 1"
          :active="store.currentSong?.id === song.id"
          @play="store.play(song.name, song.platform)"
          @playNext="store.playNextSong(song)"
          @add="store.addToQueue(song.name, song.platform)"
        />
      </div>
    </section>

    <div v-if="!historyLoading && userAvailable.length === 0 && history.length === 0" class="empty-state">
      <Icon icon="mdi:music-box-outline" class="empty-icon" />
      <div>登录网易云或QQ音乐后，这里将显示你的歌单和播放记录</div>
    </div>

    <!-- 导入歌单弹窗（粘贴链接 → 预览 → 立即播放 / 追加到队列 / 收藏） -->
    <ImportPlaylistModal v-if="importModalOpen" @close="importModalOpen = false" />
  </div>
</template>

<script setup lang="ts">
import { ref, computed, watch, onMounted } from 'vue';
import { RouterLink } from 'vue-router';
import { Icon } from '@iconify/vue';
import axios from 'axios';
import { usePlayerStore, type Song, type Source } from '../stores/player.js';
import { loadTabSource, saveTabSource } from '../stores/sourceTabs.js';
import {
  PLATFORM_FILTER_LABELS,
  filterByPlatform,
  platformFilterOptions,
  resolvePlatformFilter,
} from '../stores/platformFilter.js';
import { useSession } from '../composables/useSession.js';
import CoverArt from '../components/CoverArt.vue';
import SongCard from '../components/SongCard.vue';
import SourceTabs from '../components/SourceTabs.vue';
import ImportPlaylistModal from '../components/ImportPlaylistModal.vue';

const store = usePlayerStore();
const { can, guestCan } = useSession();

const history = ref<Song[]>([]);
const historyLoading = ref(true);

// 导入歌单：与后端 resolve / add-playlist 同口径的权限（player.control + guest playCollection）。
const canImport = computed(() => can('player.control') || guestCan('playCollection'));
const importModalOpen = ref(false);

// 平台筛选：选项 = 全部 + enabledProviders 里有的平台；持久化的选择若指向
// 已停用平台，按「全部」处理（resolvePlatformFilter）。
const platformTabOptions = computed(() => platformFilterOptions(store.enabledProviders));
const effectivePlatformFilter = computed(() =>
  resolvePlatformFilter(store.platformFilter, store.enabledProviders)
);

const userAvailable = computed<Source[]>(() => store.availableSources);

const userSource = ref<Source>(loadTabSource('library.user'));
watch(userSource, (v) => saveTabSource('library.user', v));

const userSourceSafe = computed<Source>(() =>
  userAvailable.value.includes(userSource.value)
    ? userSource.value
    : userAvailable.value[0] ?? 'netease'
);

// 「我的收藏」「我的歌单」按所选平台过滤（全部 = 现状不过滤）；
// 最近播放 / 其他 section 不受影响。
const visibleFavorites = computed(() =>
  filterByPlatform(store.favoritedPlaylists, effectivePlatformFilter.value)
);
const currentUserPlaylists = computed(() =>
  filterByPlatform(store.userPlaylists[userSourceSafe.value] ?? [], effectivePlatformFilter.value)
);

onMounted(async () => {
  if (!store.activeBotId) {
    await store.fetchBots();
  }

  store.fetchHomeData();

  if (store.activeBotId) {
    try {
      const res = await axios.get(`/api/player/${store.activeBotId}/history`);
      history.value = res.data.history ?? [];
    } catch {
      // API may not be ready
    }
  }

  historyLoading.value = false;
});
</script>

<style lang="scss" scoped>
.page-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 24px;

  .page-title {
    margin-bottom: 0;
  }
}

.page-title {
  font-size: var(--fs-hero);
  font-weight: var(--fw-bold);
  margin-bottom: 24px;
}

.import-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 8px 16px;
  min-height: 36px;
  font-size: var(--fs-sm);
  font-weight: var(--fw-semi);
  color: var(--color-on-primary);
  background: var(--color-primary);
  border-radius: var(--radius-md);
  white-space: nowrap;
  transition: filter var(--transition-fast);

  &:hover {
    filter: brightness(1.08);
  }

  @media (max-width: 768px) {
    padding: 6px 12px;
    min-height: 32px;
    font-size: var(--fs-xs);
  }
}

/* 手机吸顶平台标签条（≤900px）：与 Navbar 平台选择同一 store 状态。
   top 跟 --navbar-height（各断点已被 mobile.scss 收好：56/58/52）。 */
.platform-tabs {
  display: none;
}

@media (max-width: 900px) {
  .platform-tabs {
    display: flex;
    gap: 6px;
    overflow-x: auto;
    padding: 8px 0;
    margin-bottom: 12px;
    position: sticky;
    top: var(--navbar-height);
    z-index: 90;
    background: var(--bg-primary);
    scrollbar-width: none;

    &::-webkit-scrollbar {
      display: none;
    }
  }

  .platform-tab {
    padding: 6px 12px;
    min-height: 32px;
    font-size: var(--fs-xs);
    font-weight: var(--fw-medium);
    color: var(--text-secondary);
    background: var(--hover-bg);
    border-radius: var(--radius-full);
    white-space: nowrap;
    flex-shrink: 0;
    transition: color var(--transition-fast), background var(--transition-fast);

    &.active {
      color: var(--color-primary);
      background: var(--color-primary-12);
      font-weight: var(--fw-semi);
    }
  }
}

.section {
  margin-bottom: 36px;
}

.section-title {
  font-size: var(--fs-hero);
  font-weight: var(--fw-bold);
  margin-bottom: 16px;
  display: flex;
  align-items: center;
  gap: 8px;
}

.section-count {
  font-size: var(--fs-sm);
  font-weight: var(--fw-medium);
  color: var(--text-tertiary);
}

/* .playlist-grid 的列数/间距/封面尺寸统一在 global.scss（卡片大小档位 +
   断点收口），这里不再各写各的。 */

.playlist-card {
  cursor: pointer;
  display: block;
  text-decoration: none;
  color: inherit;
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
  margin-top: 2px;
}

.song-list {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.loading {
  text-align: center;
  padding: 40px;
  color: var(--text-secondary);
}

.empty {
  text-align: center;
  padding: 40px;
  color: var(--text-tertiary);
  font-size: var(--fs-body);
}

.empty-state {
  text-align: center;
  padding: 80px 20px;
  color: var(--text-tertiary);
  font-size: var(--fs-body);
}

.empty-icon {
  font-size: 48px;
  opacity: 0.3;
  margin-bottom: 16px;
}
</style>
