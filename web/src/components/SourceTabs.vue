<template>
  <div v-if="sources.length > 0" class="source-tabs">
    <template v-if="sources.length >= 2">
      <button
        v-for="src in sources"
        :key="src"
        type="button"
        class="source-tab"
        :class="{ active: src === modelValue }"
        @click="$emit('update:modelValue', src)"
      >
        {{ LABELS[src] }}
      </button>
    </template>
    <span v-else class="source-tab-label" :title="`数据来自${LABELS[sources[0]]}`">
      {{ LABELS[sources[0]] }}
    </span>
  </div>
</template>

<script setup lang="ts">
import type { Source } from '../stores/player.js';

// 「我的歌单」页签只会出现有账号概念的平台（availableSources），但标签表
// 必须覆盖全部平台：youtube / ytmusic / bilibili 没有账号概念、永远进不了
// 这个页签条，可平台筛选与导入预览的徽标用同一套命名——补齐映射，别让
// 任何地方查不到标签。
const SOURCE_LABELS: Record<Source, string> = {
  jellyfin: 'Jellyfin',
  netease: '网易云',
  qq: 'QQ',
  kugou: '酷狗',
  spotify: 'Spotify',
};

const EXTRA_PLATFORM_LABELS: Record<'youtube' | 'ytmusic' | 'bilibili', string> = {
  youtube: 'YouTube',
  ytmusic: 'YouTube Music',
  bilibili: 'B站',
};

const LABELS: Record<string, string> = { ...SOURCE_LABELS, ...EXTRA_PLATFORM_LABELS };

defineProps<{
  modelValue: Source;
  sources: Source[];
}>();

defineEmits<{
  'update:modelValue': [value: Source];
}>();
</script>

<style lang="scss" scoped>
.source-tabs {
  display: inline-flex;
  gap: 4px;
  margin-left: 12px;
  align-items: center;
}

.source-tab {
  padding: 4px 10px;
  min-height: 28px;
  font-size: var(--fs-sm);
  font-weight: var(--fw-medium);
  color: var(--text-secondary);
  background: transparent;
  border: none;
  border-radius: var(--radius-sm);
  cursor: pointer;
  transition: color var(--transition-fast), background var(--transition-fast);

  &:hover {
    color: var(--text-primary);
    background: var(--hover-bg);
  }

  &.active {
    color: var(--color-primary);
    background: var(--color-primary-12);
    font-weight: var(--fw-semi);
  }
}

// Single-source mode: not interactive, but tells the user which platform
// they're looking at instead of leaving them guessing.
.source-tab-label {
  padding: 4px 10px;
  font-size: var(--fs-xs);
  font-weight: var(--fw-medium);
  color: var(--text-tertiary);
  background: var(--hover-bg);
  border-radius: var(--radius-sm);
}

@media (max-width: 768px) {
  .source-tabs {
    margin-left: 8px;
    gap: 2px;
  }

  .source-tab {
    padding: 6px 10px;
    min-height: 36px; // larger touch target on mobile
    font-size: var(--fs-xs);
  }
}
</style>
