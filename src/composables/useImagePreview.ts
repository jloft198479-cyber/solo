import { ref } from 'vue';

export function useImagePreview() {
  const activeViewMode = ref<'editor' | 'image'>('editor');
  const imagePreviewUrl = ref<string | null>(null);
  const isFullscreenPreview = ref(false);

  function closeFullscreenPreview() {
    isFullscreenPreview.value = false;
  }

  /** 编辑器内双击图片 → 直接打开全屏预览浮层（不切换视图模式） */
  function openFullscreenPreview(url: string) {
    imagePreviewUrl.value = url;
    isFullscreenPreview.value = true;
  }

  function resetToEditor() {
    activeViewMode.value = 'editor';
    imagePreviewUrl.value = null;
  }

  return {
    activeViewMode,
    imagePreviewUrl,
    isFullscreenPreview,
    closeFullscreenPreview,
    openFullscreenPreview,
    resetToEditor,
  };
}
