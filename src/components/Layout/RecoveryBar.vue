<script setup lang="ts">
import { computed } from 'vue';
import type { RecoveryDraftMeta } from '../../services/tauri/draft';

/**
 * 防丢保险恢复条（阶段 3）：启动后若发现上一次进程遗留的未保存内容草稿，
 * 在主编辑区上方出现一条提示，用户点「恢复」把内容放回编辑器，或点「丢弃」删掉。
 * 多份时逐个处理：恢复/丢弃当前第一份后自动换下一份，全部处理完自动消失。
 */
const props = defineProps<{ drafts: RecoveryDraftMeta[] }>();
const emit = defineEmits<{
  (e: 'restore', id: string): void;
  (e: 'discard', id: string): void;
}>();

const current = computed(() => props.drafts[0] ?? null);
const total = computed(() => props.drafts.length);

function fileNameOf(meta: RecoveryDraftMeta): string {
  if (meta.displayName && meta.displayName.trim()) return meta.displayName;
  if (meta.originPath) return meta.originPath.split(/[/\\]/).pop() || meta.originPath;
  return '未命名';
}

function formatTime(ms: number): string {
  const date = new Date(ms);
  const now = new Date();
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();
  if (sameDay) return `${hh}:${mm}`;
  return `${date.getMonth() + 1}月${date.getDate()}日 ${hh}:${mm}`;
}
</script>

<template>
  <div v-if="current" class="recovery-bar" role="status">
    <span class="recovery-bar-text">
      上次有未保存的内容：<strong class="recovery-bar-name">{{ fileNameOf(current) }}</strong>
      （{{ formatTime(current.updatedMs) }}）
      <span v-if="total > 1" class="recovery-bar-count">，共 {{ total }} 份</span>
    </span>
    <div class="recovery-bar-actions">
      <button
        type="button"
        class="recovery-bar-btn recovery-bar-btn--primary"
        @click="emit('restore', current.id)"
      >
        恢复
      </button>
      <button type="button" class="recovery-bar-btn" @click="emit('discard', current.id)">
        丢弃
      </button>
    </div>
  </div>
</template>

<style scoped>
.recovery-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-md);
  padding: var(--space-sm) var(--space-lg);
  background: var(--warning-bg);
  border-bottom: 1px solid var(--border-light);
  color: var(--text-color);
  font-size: 12px;
  user-select: none;
}

.recovery-bar-text {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.recovery-bar-name {
  font-weight: 600;
}

.recovery-bar-count {
  color: var(--text-secondary);
}

.recovery-bar-actions {
  display: flex;
  align-items: center;
  gap: var(--space-sm);
  flex-shrink: 0;
}

.recovery-bar-btn {
  padding: var(--space-xs) var(--space-md);
  border: none;
  border-radius: var(--radius-sm);
  background: var(--btn-secondary-bg);
  color: var(--btn-secondary-text);
  font-size: 12px;
  cursor: pointer;
  transition: background-color var(--motion-fast);
}

.recovery-bar-btn:hover {
  background: var(--btn-secondary-hover);
}

.recovery-bar-btn--primary {
  background: var(--btn-primary-bg);
  color: var(--btn-primary-text);
}

.recovery-bar-btn--primary:hover {
  background: var(--btn-primary-hover);
}
</style>
