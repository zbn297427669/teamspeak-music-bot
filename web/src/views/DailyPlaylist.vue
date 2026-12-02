<template>
  <div class="daily-page">
    <button class="back-btn" @click="$router.back()">
      <Icon icon="mdi:arrow-left" />
      返回
    </button>

    <!-- 每日推荐没有歌单 ID，是 provider 现取的，所以这里当"虚拟歌单"渲染 -->
    <div class="daily-hero">
      <div class="daily-cover">
        <Icon icon="mdi:calendar-star" />
      </div>
      <div class="daily-meta">
        <h1 class="daily-title">每日推荐</h1>
        <SourceTabs :model-value="sourceSafe" @update:model-value="source = $event" :sources="available" />
        <div class="daily-stats">
          <span>{{ songs.length }} 首歌曲</span>
          <span v-if="!loading && songs.length > 0" class="daily-hint">整份列表点「播放全部」直接排队播放</span>
        </div>
        <div class="daily-actions">
          <button v-if="canPlayAll" class="play-all-btn" :disabled="starting" @click="playAll">
            <Icon icon="mdi:play" />
            {{ starting ? '排队中…' : '播放全部' }}
          </button>
          <button class="ghost-btn" :disabled="loading" @click="load()">
            <Icon icon="mdi:refresh" />
            刷新
          </button>
        </div>
      </div>
    </div>

    <div v-if="loading" class="loading">加载中...</div>
    <div v-else-if="songs.length === 0" class="loading">
      这个音源暂时没有每日推荐（网易云/酷狗要登录后才有个性化结果）。
    </div>
    <div v-else class="song-list">
      <SongCard
        v-for="(song, i) in songs"
        :key="song.id"
        :song="song"
        :index="i + 1"
        :active="store.currentSong?.id === song.id"
        @play="store.playSong(song)"
        @playNext="store.playNextSong(song)"
        @add="store.addSong(song)"
      />
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import { useRoute } from 'vue-router';
import { Icon } from '@iconify/vue';
import axios from 'axios';
import { usePlayerStore } from '../stores/player.js';
import { useSession } from '../composables/useSession.js';
import SongCard from '../components/SongCard.vue';
import SourceTabs from '../components/SourceTabs.vue';
import type { Song, Source } from '../stores/player.js';

const store = usePlayerStore();
const route = useRoute();
const { can, guestCan } = useSession();

// 与首页一致：jellyfin 没有每日推荐这一说。
const available = computed<Source[]>(() => store.availableSources.filter((s) => s !== 'jellyfin') as Source[]);
const source = ref<Source>((route.query.platform as Source) || 'netease');
const sourceSafe = computed<Source>(() =>
  available.value.includes(source.value) ? source.value : available.value[0] ?? 'netease',
);

// 「播放全部」和整个歌单同权限：成员要 player.control，访客要 playCollection。
const canPlayAll = computed(() => can('player.control') || guestCan('playCollection'));

const songs = ref<Song[]>([]);
const loading = ref(true);
const starting = ref(false);

async function load() {
  loading.value = true;
  try {
    const res = await axios.get('/api/music/recommend/songs', { params: { platform: sourceSafe.value } });
    songs.value = res.data?.songs ?? [];
  } catch {
    songs.value = [];
  } finally {
    loading.value = false;
  }
}

async function playAll() {
  starting.value = true;
  try {
    await store.playDaily(sourceSafe.value);
  } finally {
    starting.value = false;
  }
}

watch(sourceSafe, () => void load());
onMounted(() => void load());
</script>

<style scoped>
.daily-page {
  padding: 24px;
  max-width: 1100px;
}

.back-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  background: none;
  border: none;
  color: var(--text-secondary, inherit);
  font-size: 14px;
  cursor: pointer;
  padding: 0;
  margin-bottom: 18px;
}

.daily-hero {
  display: flex;
  gap: 24px;
  align-items: flex-end;
  margin-bottom: 28px;
}

.daily-cover {
  width: 160px;
  height: 160px;
  border-radius: 14px;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 64px;
  color: #fff;
  background: linear-gradient(135deg, #6a5cff, #12b8a0);
  box-shadow: 0 12px 28px rgba(0, 0, 0, 0.22);
  flex-shrink: 0;
}

.daily-meta {
  min-width: 0;
}

.daily-title {
  margin: 0 0 10px;
  font-size: 26px;
  font-weight: 600;
}

.daily-stats {
  display: flex;
  align-items: center;
  gap: 12px;
  margin: 12px 0 16px;
  font-size: 13px;
  color: var(--text-secondary, inherit);
}

.daily-hint {
  opacity: 0.8;
}

.daily-actions {
  display: flex;
  gap: 10px;
  flex-wrap: wrap;
}

.play-all-btn,
.ghost-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  border-radius: 999px;
  padding: 8px 16px;
  font-size: 14px;
  cursor: pointer;
  border: 1px solid transparent;
}

.play-all-btn {
  background: var(--primary, #4f7cff);
  color: #fff;
}

.ghost-btn {
  background: transparent;
  color: inherit;
  border-color: currentColor;
  opacity: 0.85;
}

.play-all-btn:disabled,
.ghost-btn:disabled {
  opacity: 0.55;
  cursor: default;
}

.loading {
  padding: 32px 0;
  color: var(--text-secondary, inherit);
}

.song-list {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

@media (max-width: 700px) {
  .daily-hero {
    flex-direction: column;
    align-items: flex-start;
  }
  .daily-cover {
    width: 120px;
    height: 120px;
    font-size: 48px;
  }
}
</style>
