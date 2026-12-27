import type { Editor as TiptapEditor } from '@tiptap/vue-3';

import { authorizeImageAsset, importDocumentImage } from '../../../services/tauri/document';
import { confirm, message } from '../../../services/tauri/dialog';
import {
  subscribeDragDrop,
  type UnlistenFn,
} from '../../../services/tauri/events';
import { isDocumentPath } from '../../../utils/documentPath';

interface EditorRef {
  value: TiptapEditor | null;
}

interface SetupEditorImageDropOptions {
  editor: EditorRef;
  getDocumentPath: () => string | null;
  getStoragePath: () => string | null;
}

// 允许拖入的图片扩展名。须与 Rust document.rs 的 IMAGE_EXTENSIONS 保持一致，
// 否则会出现「能拖入保存但显示失败」（如 .bmp/.ico）。
const supportedImageExtensions = new Set(['png', 'jpg', 'jpeg', 'gif', 'svg', 'webp', 'bmp', 'ico']);

function isSupportedImagePath(path: string) {
  const ext = path.split('.').pop()?.toLowerCase() || '';
  return supportedImageExtensions.has(ext);
}

export async function setupEditorImageDrop({
  editor,
  getDocumentPath,
  getStoragePath,
}: SetupEditorImageDropOptions): Promise<UnlistenFn | null> {
  try {
    return await subscribeDragDrop(async (payload) => {
      const paths = payload.paths;
      if (!paths?.length || !editor.value) return;

      // 混拖 .md + 图片：窗口侧订阅者会切换文档，图片循环会被插进切换后的新文档
      // （相对路径仍指向旧文档 assets → 断链）。混拖时以打开文档为准，图片不处理。
      if (paths.some(isDocumentPath)) return;

      const storagePath = getStoragePath();
      const documentPath = getDocumentPath();

      // 没有自定义路径且文档未保存 → 无法确定图片存放位置
      if (!storagePath && !documentPath) {
        await confirm(
          '请先保存文档，或设置图片存储位置，才能拖入图片。',
          { title: '拖入图片', kind: 'warning', okLabel: '我知道了' },
        );
        return;
      }

      for (const imagePath of paths) {
        if (!isSupportedImagePath(imagePath)) continue;

        try {
          const savedImage = await importDocumentImage(
            imagePath,
            documentPath || '',
            storagePath ?? undefined,
          );
          const ed = editor.value;
          if (!ed || ed.isDestroyed) continue;

          // 授权 asset 协议作用域
          await authorizeImageAsset(savedImage.absolutePath);

          // 始终存相对路径（便携 + 跨 session 有效）
          const imgSrc = savedImage.relativePath;

          // 用 ProseMirror API 插入图片（包在自己的段落里，作为独立 Block）
          const imgNode = ed.schema.nodes.image?.create({ src: imgSrc, alt: '' });
          if (!imgNode) continue;

          const paragraph = ed.schema.nodes.paragraph.create(null, imgNode);
          const tr = ed.state.tr.replaceSelectionWith(paragraph);
          ed.view.dispatch(tr);
        } catch (err) {
          console.error('Failed to handle dropped image:', err);
          await message(
            `无法导入图片：${imagePath}\n原因：${err instanceof Error ? err.message : String(err)}`,
            { title: '拖入图片失败', kind: 'error' },
          );
        }
      }
    });
  } catch (err) {
    console.error('Failed to setup drag-drop:', err);
    return null;
  }
}
