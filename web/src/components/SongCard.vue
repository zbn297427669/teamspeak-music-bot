<template>
  <div class="song-card" :class="{ active }" @click="onRowClick" @dblclick="showPlay && $emit('play')">
    <div class="song-index">{{ index }}</div>
    <div class="song-cover" :class="{ 'song-cover-pending': pending }">
      <CoverArt :url="song.coverUrl" :size="36" :radius="6" />
      <!-- 【体验修复 D】YouTube/YTM 取流 ~12s：封面上叠一个转圈，点没点、
           等不等一眼可见。纯视觉——不挡点击、不阻塞其他操作。 -->
      <div v-if="pending" class="song-cover-loading" aria-hidden="true">
        <span class="song-spinner" />
      </div>
    </div>
    <div class="song-info">
      <div class="song-name-row">
        <span class="song-name">{{ song.name }}</span>
        <span
          class="platform-badge"
          :class="badge.class"
        >{{ badge.label }}</span>
        <span
          v-if="song.requestedBy"
          class="requester-badge"
          :class="{ 'requester-badge-guest': song.requestedBy === '游客' }"
        >{{ song.requestedBy }}</span>
      </div>
      <div class="song-artist">{{ song.artist }}</div>
    </div>
    <div class="song-album">{{ song.album }}</div>
    <div class="song-duration">{{ song.live ? '直播' : formatDuration(song.duration) }}</div>
    <div class="song-actions">
      <button v-if="showPlay" class="action-btn" @click.stop="$emit('play')" title="播放">
        <Icon icon="mdi:play" />
      </button>
      <button v-if="showPlayNext" class="action-btn" @click.stop="$emit('playNext')" title="下一首播放">
        <Icon icon="mdi:playlist-play" />
      </button>
      <button v-if="showAdd" class="action-btn" @click.stop="$emit('add')" title="添加到队列">
        <Icon icon="mdi:playlist-plus" />
      </button>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue';
import { Icon } from '@iconify/vue';
import CoverArt from './CoverArt.vue';
import { Song, usePlayerStore } from '../stores/player.js';
import { useSession } from '../composables/useSession.js';

const props = defineProps<{
  song: Song;
  index: number;
  active?: boolean;
}>();

const { can, guestCan } = useSession();
// 【体验修复 D】store 记 pendingSongKey（playSong / playNextSong 进入解析时
// 打上、响应回来清除），卡片只读——队列 / 搜索 / 历史 / 歌单页全部生效。
const playerStore = usePlayerStore();
const pending = computed(() => playerStore.isSongPending(props.song));
const showPlay = computed(() => can('player.control') || guestCan('playNow'));
const showPlayNext = computed(() => can('player.control') || guestCan('playNext'));
const showAdd = computed(() => can('player.queue') || guestCan('addToQueue'));

/**
 * Platform badge. One table instead of the nested ternaries this used to be —
 * those ended in a `badge-netease` fallback, so a source added later (radio)
 * was silently labelled 网易云 on the history page.
 */
const PLATFORM_BADGES: Record<string, { label: string; class: string }> = {
  netease: { label: '网易云', class: 'badge-netease' },
  qq: { label: 'QQ', class: 'badge-qq' },
  kugou: { label: '酷狗', class: 'badge-kugou' },
  bilibili: { label: 'B站', class: 'badge-bilibili' },
  youtube: { label: 'YouTube', class: 'badge-youtube' },
  ytmusic: { label: 'YouTube Music', class: 'badge-ytmusic' },
  spotify: { label: 'Spotify', class: 'badge-spotify' },
  jellyfin: { label: 'Jellyfin', class: 'badge-jellyfin' },
  local: { label: '本地', class: 'badge-local' },
  radio: { label: '电台', class: 'badge-radio' },
};
const badge = computed(
  () => PLATFORM_BADGES[props.song.platform] ?? PLATFORM_BADGES.netease,
);

const emit = defineEmits<{
  play: [];
  playNext: [];
  add: [];
}>();

/**
 * Was this click made with a finger/stylus rather than a mouse? (#143)
 *
 * `dblclick` is mouse-only and never fires on touch, so double-tap-to-play was
 * simply dead on phones. A single *tap* plays instead, while a single mouse
 * click must keep doing nothing — otherwise desktop behaviour changes and the
 * surviving dblclick would fire play twice.
 *
 * The check is per-EVENT, not per-device: a `click` is a PointerEvent in modern
 * browsers, so pointerType describes how *this* click was made. A global
 * matchMedia('(pointer: coarse)') check reports only the *primary* pointer and
 * is therefore wrong on hybrid laptops (touchscreen + trackpad); it is used only
 * as a fallback for browsers that give us no pointerType.
 */
function isTouchClick(e: MouseEvent): boolean {
  const pointerType = (e as PointerEvent).pointerType;
  if (pointerType) return pointerType === 'touch' || pointerType === 'pen';
  return window.matchMedia?.('(pointer: coarse)').matches ?? false;
}

// Listening on `click` rather than `pointerup` on purpose: the browser already
// suppresses the click that ended a scroll gesture, so a tap that was really the
// start of a flick can't hijack playback for everyone in the channel.
// (The action buttons stop propagation, so they never double-fire this.)
function onRowClick(e: MouseEvent) {
  if (!showPlay.value || !isTouchClick(e)) return;
  emit('play');
}

function formatDuration(seconds: number): string {
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return `${m}:${s.toString().padStart(2, '0')}`;
}
</script>

<style lang="scss" scoped>
.song-card {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 8px 12px;
  border-radius: var(--radius-md);
  transition: background var(--transition-fast);
  cursor: pointer;

  &:hover {
    background: var(--hover-bg);
    .song-actions { opacity: 1; }
  }

  &.active {
    background: var(--color-primary-10);
  }
}

.song-index {
  width: 24px;
  text-align: center;
  font-size: 13px;
  color: var(--text-tertiary);
}

// 封面容器：解析中（YouTube/YTM 取流 ~12s）叠转圈遮罩。
.song-cover {
  position: relative;
  flex-shrink: 0;
  border-radius: 6px;
}

.song-cover-pending .cover-art {
  filter: brightness(0.75);
}

.song-cover-loading {
  position: absolute;
  inset: 0;
  z-index: 2;
  display: flex;
  align-items: center;
  justify-content: center;
  border-radius: 6px;
  background: rgba(0, 0, 0, 0.35);
  pointer-events: none;
}

.song-spinner {
  width: 16px;
  height: 16px;
  border: 2px solid rgba(255, 255, 255, 0.35);
  border-top-color: #fff;
  border-radius: 50%;
  animation: song-spinner-spin 0.8s linear infinite;
}

@keyframes song-spinner-spin {
  to { transform: rotate(360deg); }
}

.song-info {
  flex: 1;
  min-width: 0;
}

.song-name-row {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.song-name {
  font-size: 14px;
  font-weight: 500;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.platform-badge {
  flex-shrink: 0;
  font-size: var(--fs-micro);
  font-weight: var(--fw-semi);
  padding: 1px 5px;
  border-radius: var(--radius-xs);
  line-height: 1.4;
}

.requester-badge {
  flex-shrink: 0;
  max-width: 96px;
  font-size: var(--fs-micro);
  font-weight: var(--fw-semi);
  padding: 1px 5px;
  border-radius: var(--radius-xs);
  line-height: 1.4;
  background: var(--color-online-15);
  color: var(--color-online);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.requester-badge-guest {
  background: rgba(156, 163, 175, 0.18);
  color: rgba(156, 163, 175, 0.95);
}

.badge-netease {
  background: var(--brand-netease-15);
  color: var(--brand-netease);
}

.badge-qq {
  background: var(--brand-qq-15);
  color: var(--brand-qq);
}

.badge-bilibili {
  background: var(--brand-bilibili-15);
  color: var(--brand-bilibili);
}

.badge-youtube {
  background: var(--brand-youtube-12);
  color: var(--brand-youtube);
}

/* YouTube Music：与 badge-youtube 同系品牌红。 */
.badge-ytmusic {
  background: var(--brand-youtube-12);
  color: var(--brand-youtube);
}

.badge-local {
  background: var(--color-primary-10);
  color: var(--color-primary);
}

.badge-kugou {
  background: var(--brand-kugou-12);
  color: var(--brand-kugou);
}

.badge-spotify {
  background: var(--brand-spotify-12);
  color: var(--brand-spotify);
}

.badge-jellyfin {
  background: var(--brand-jellyfin-12);
  color: var(--brand-jellyfin);
}

.badge-radio {
  background: var(--brand-radio-12);
  color: var(--brand-radio);
}

.song-artist {
  font-size: 12px;
  color: var(--text-secondary);
}

.song-album {
  width: 160px;
  font-size: 12px;
  color: var(--text-secondary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.song-duration {
  width: 48px;
  font-size: 12px;
  color: var(--text-tertiary);
  text-align: right;
}

.song-actions {
  display: flex;
  gap: 4px;
  opacity: 0;
  transition: opacity var(--transition-fast);
}

// Touch devices have no :hover, so the parent-hover-reveals-actions
// pattern leaves all action buttons invisible. Always show on coarse-
// pointer (touch) inputs — this is also where bigger tap targets matter.
@media (pointer: coarse) {
  .song-actions {
    opacity: 1;
  }
}

.action-btn {
  font-size: 18px;
  padding: 4px;
  border-radius: var(--radius-sm);
  opacity: 0.7;
  transition: opacity var(--transition-fast);
  &:hover { opacity: 1; }
}
</style>
