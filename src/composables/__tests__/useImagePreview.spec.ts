import { describe, expect, it } from 'vitest';

describe('useImagePreview', () => {
  it('双击图片打开全屏预览浮层：视图模式不变，关闭后退出全屏', async () => {
    const { useImagePreview } = await import('../useImagePreview');
    const preview = useImagePreview();

    preview.openFullscreenPreview('asset://localhost/canonical/cover.png');

    // 全屏浮层叠在编辑器之上：视图模式必须仍是 editor，否则关掉浮层回不到正文
    expect(preview.isFullscreenPreview.value).toBe(true);
    expect(preview.imagePreviewUrl.value).toBe('asset://localhost/canonical/cover.png');
    expect(preview.activeViewMode.value).toBe('editor');

    preview.closeFullscreenPreview();
    expect(preview.isFullscreenPreview.value).toBe(false);
  });

  it('打开别的文档时回到编辑器并清掉预览地址，不留上一张图', async () => {
    const { useImagePreview } = await import('../useImagePreview');
    const preview = useImagePreview();
    preview.activeViewMode.value = 'image';
    preview.imagePreviewUrl.value = 'asset://localhost/old.png';

    preview.resetToEditor();

    expect(preview.activeViewMode.value).toBe('editor');
    expect(preview.imagePreviewUrl.value).toBeNull();
  });
});
