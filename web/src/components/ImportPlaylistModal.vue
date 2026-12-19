<template>
  <div class="import-modal-overlay" @click.self="close">
    <div class="import-modal" role="dialog" aria-modal="true" aria-label="导入歌单">
      <div class="import-modal-head">
        <h3 class="modal-title">导入歌单</h3>
        <button class="import-close-btn" aria-label="关闭" title="关闭" @click="close">
          <Icon icon="mdi:close" />
        </button>
      </div>

      <!-- 第一步：粘贴链接 -->
      <div class="import-input-row">
        <input
          v-model="urlInput"
          class="import-input"
          type="text"
          placeholder="粘贴网易云 / QQ / YouTube 歌单链接"
          :disabled="resolving"
          @keyup.enter="resolve"
        />
        <button
          class="btn-primary import-resolve-btn"
          :disabled="resolving || !urlInput.trim() || !store.activeBotId"
          @click="resolve"
        >
          {{ resolving ? '解析中…' : '解析' }}
        </button>
      </div>
      <p class="import-hint">支持 网易云音乐 / QQ音乐 / YouTube 歌单链接；YouTube Music 原生歌单暂不支持。</p>

      <p v-if="error" class="import-error" role="alert">{{ error }}</p>

      <!-- 第二步：预览 + 三个动作 -->
      <template v-if="result">
        <div class="import-preview-head">
          <CoverArt :url="result.coverUrl ?? ''" :size="64" :radius="8" :show-shadow="true" />
          <div class="import-preview-meta">
            <div class="import-preview-name" :title="result.name || '导入歌单'">{{ result.name || '导入歌单' }}</div>
            <div class="import-preview-sub">
              <span class="platform-badge">{{ platformLabel(result.platform) }}</span>
              <span>共 {{ result.totalCount }} 首</span>
              <span v-if="result.totalCount > result.previewSongs.length">（预览前 {{ result.previewSongs.length }} 首）</span>
            </div>
          </div>
        </div>

        <div class="import-preview-list">
          <div v-for="s in result.previewSongs" :key="`${s.platform}:${s.id}`" class="import-preview-row">
            <CoverArt :url="s.coverUrl" :size="36" :radius="6" />
            <div class="import-row-info">
              <div class="import-row-name" :title="s.name">{{ s.name }}</div>
              <div class="import-row-artist" :title="s.artist">{{ s.artist }}</div>
            </div>
            <span class="platform-badge">{{ platformLabel(s.platform) }}</span>
            <span class="import-row-duration">{{ formatDuration(s.duration) }}</span>
          </div>
        </div>

        <div class="modal-actions">
          <button class="btn-secondary" :disabled="!canAct || busy" title="收藏存入我的歌单" @click="doFavorite">
            {{ acting === 'fav' ? '收藏中…' : '收藏' }}
          </button>
          <button class="btn-secondary" :disabled="!canAct || busy" title="追加到队列末尾" @click="doQueue">
            {{ acting === 'queue' ? '追加中…' : '追加到队列' }}
          </button>
          <button class="btn-primary" :disabled="!canAct || busy" title="替换当前队列并播放" @click="doPlay">
            {{ acting === 'play' ? '播放中…' : '立即播放' }}
          </button>
        </div>
        <p v-if="!canAct" class="import-hint warn">你没有导入歌单的权限（需要「播放整个歌单」）。</p>
      </template>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue';
import axios from 'axios';
import { Icon } from '@iconify/vue';
import { usePlayerStore } from '../stores/player.js';
import { useSession } from '../composables/useSession.js';
import { platformLabel } from '../stores/platformFilter.js';
import CoverArt from './CoverArt.vue';

const emit = defineEmits<{ close: [] }>();

const store = usePlayerStore();
const { can, guestCan } = useSession();
// 与后端 resolve / add-playlist 的鉴权同口径（player.control + guest playCollection）。
const canAct = computed(() => can('player.control') || guestCan('playCollection'));

interface PreviewSong {
  id: string;
  name: string;
  artist: string;
  duration: number;
  coverUrl: string;
  platform: string;
}

interface ImportResult {
  platform: string;
  playlistId: string;
  totalCount: number;
  previewSongs: PreviewSong[];
  name?: string;
  coverUrl?: string;
}

const urlInput = ref('');
const resolving = ref(false);
const error = ref('');
const result = ref<ImportResult | null>(null);
const acting = ref<'' | 'play' | 'queue' | 'fav'>('');
const busy = computed(() => acting.value !== '');

function close() {
  emit('close');
}

async function resolve() {
  const botId = store.activeBotId;
  if (!botId || resolving.value || !urlInput.value.trim()) return;
  resolving.value = true;
  error.value = '';
  result.value = null;
  try {
    const res = await axios.post(`/api/player/${botId}/import-playlist/resolve`, {
      url: urlInput.value.trim(),
    });
    if (res.data?.ok === true) {
      result.value = res.data as ImportResult;
    } else {
      // 统一失败契约：200 + ok:false（弹窗只有一条失败展示路径）。
      error.value = res.data?.message ?? '解析失败，请稍后重试';
    }
  } catch (e: any) {
    const status = e?.response?.status;
    error.value =
      status === 403
        ? '没有权限导入歌单'
        : e?.response?.data?.error ?? '解析失败，请稍后重试';
  } finally {
    resolving.value = false;
  }
}

async function doPlay() {
  const r = result.value;
  if (!r || busy.value) return;
  acting.value = 'play';
  try {
    // 复用现有 play-playlist：替换队列、开播第一首。
    await store.playPlaylist(r.playlistId, r.platform);
    close();
  } finally {
    acting.value = '';
  }
}

async function doQueue() {
  const r = result.value;
  if (!r || busy.value) return;
  acting.value = 'queue';
  try {
    await store.addPlaylistToQueue(r.playlistId, r.platform);
    close();
  } finally {
    acting.value = '';
  }
}

async function doFavorite() {
  const r = result.value;
  if (!r || busy.value) return;
  acting.value = 'fav';
  try {
    // 复用现有收藏机制（POST /api/favorites），不新造存储。
    // imported: true → 后端落 imported 标记，卡片显示「导入」角标
    // （区别于详情页 / 搜索页心形收藏的平台原生歌单）。
    await store.addFavorite({
      platform: r.platform,
      playlistId: r.playlistId,
      name: r.name || '导入歌单',
      coverUrl: r.coverUrl ?? '',
      songCount: r.totalCount,
      imported: true,
    });
    close();
  } finally {
    acting.value = '';
  }
}

function formatDuration(seconds: number): string {
  if (!seconds || seconds <= 0) return '--:--';
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return `${m}:${s.toString().padStart(2, '0')}`;
}
</script>

<style lang="scss" scoped>
.import-modal-overlay {
  position: fixed;
  inset: 0;
  background: var(--bg-modal-scrim);
  z-index: 1000;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 16px;
}

.import-modal {
  background: var(--bg-secondary);
  border-radius: var(--radius-lg);
  padding: 24px;
  width: 560px;
  max-width: 100%;
  max-height: 86vh;
  display: flex;
  flex-direction: column;
  box-shadow: var(--shadow-modal);
}

.import-modal-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 16px;
}

.modal-title {
  font-size: 20px;
  font-weight: 700;
  color: var(--text-primary);
}

.import-close-btn {
  display: grid;
  place-items: center;
  width: 32px;
  height: 32px;
  border-radius: var(--radius-sm);
  color: var(--text-secondary);
  font-size: 18px;
  transition: background var(--transition-fast), color var(--transition-fast);

  &:hover {
    background: var(--hover-bg);
    color: var(--text-primary);
  }
}

.import-input-row {
  display: flex;
  gap: 8px;
}

.import-input {
  flex: 1;
  min-width: 0;
  padding: 10px 12px;
  font-size: 13px;
  background: var(--hover-bg);
  border: 1px solid var(--border-color);
  border-radius: var(--radius-sm);
  color: inherit;

  &:focus {
    outline: none;
    border-color: var(--color-primary);
  }

  &:disabled {
    opacity: 0.6;
  }
}

.import-resolve-btn {
  padding: 10px 18px;
  background: var(--color-primary);
  color: var(--color-on-primary);
  border-radius: var(--radius-sm);
  font-size: 13px;
  font-weight: 600;
  white-space: nowrap;
  cursor: pointer;
  transition: filter var(--transition-fast);

  &:hover:not(:disabled) {
    filter: brightness(1.08);
  }
  &:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }
}

.import-hint {
  margin-top: 8px;
  font-size: 12px;
  line-height: 1.5;
  color: var(--text-tertiary);

  &.warn {
    color: var(--color-paused);
  }
}

.import-error {
  margin-top: 12px;
  padding: 10px 12px;
  font-size: 13px;
  line-height: 1.5;
  color: #ef4444;
  background: rgba(239, 68, 68, 0.08);
  border: 1px solid rgba(239, 68, 68, 0.25);
  border-radius: var(--radius-sm);
}

// 预览头
.import-preview-head {
  display: flex;
  align-items: center;
  gap: 12px;
  margin-top: 16px;
  padding: 12px;
  background: var(--hover-bg);
  border: 1px solid var(--border-color);
  border-radius: var(--radius-sm);
}

.import-preview-meta {
  flex: 1;
  min-width: 0;
}

.import-preview-name {
  font-size: 14px;
  font-weight: 600;
  color: var(--text-primary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.import-preview-sub {
  margin-top: 4px;
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 12px;
  color: var(--text-secondary);
}

.platform-badge {
  padding: 2px 8px;
  font-size: 11px;
  font-weight: 600;
  color: var(--color-primary);
  background: var(--color-primary-12);
  border-radius: var(--radius-full);
  flex-shrink: 0;
}

// 预览列表（最多 50 行）
.import-preview-list {
  margin-top: 12px;
  display: flex;
  flex-direction: column;
  gap: 4px;
  overflow-y: auto;
  min-height: 0;
  padding-right: 4px;

  &::-webkit-scrollbar {
    width: 6px;
  }
  &::-webkit-scrollbar-thumb {
    background: var(--border-color);
    border-radius: var(--radius-sm);
  }
}

.import-preview-row {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 6px 10px;
  border-radius: var(--radius-sm);

  &:hover {
    background: var(--hover-bg);
  }
}

.import-row-info {
  flex: 1;
  min-width: 0;
}

.import-row-name {
  font-size: 13px;
  color: var(--text-primary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.import-row-artist {
  font-size: 12px;
  color: var(--text-secondary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.import-row-duration {
  font-size: 12px;
  color: var(--text-tertiary);
  font-variant-numeric: tabular-nums;
  flex-shrink: 0;
}

// 动作按钮
.modal-actions {
  display: flex;
  gap: 10px;
  justify-content: flex-end;
  margin-top: 16px;
}

.btn-primary {
  padding: 10px 20px;
  background: var(--color-primary);
  color: var(--color-on-primary);
  border-radius: var(--radius-sm);
  font-size: 13px;
  font-weight: 600;
  white-space: nowrap;
  border: none;
  cursor: pointer;
  transition: transform var(--transition-fast);

  &:hover:not(:disabled) {
    transform: scale(1.02);
  }
  &:active:not(:disabled) {
    transform: scale(0.98);
  }
  &:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }
}

.btn-secondary {
  padding: 10px 20px;
  background: var(--hover-bg);
  border-radius: var(--radius-sm);
  font-size: 13px;
  font-weight: 600;
  color: var(--text-primary);
  border: none;
  cursor: pointer;
  white-space: nowrap;
  transition: opacity var(--transition-fast);

  &:hover:not(:disabled) {
    opacity: 0.8;
  }
  &:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }
}

@media (max-width: 768px) {
  .import-modal {
    padding: 18px;
  }

  .modal-actions {
    flex-wrap: wrap;

    .btn-primary,
    .btn-secondary {
      flex: 1 1 auto;
    }
  }
}
</style>