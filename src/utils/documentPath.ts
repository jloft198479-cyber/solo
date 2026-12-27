/**
 * 「solo 能打开哪些文档」的唯一真理源（后缀一律小写）。
 *
 * 窗口层打开、图片拖入让路、store 取显示名、打开对话框筛选都用这份清单。放在 utils 是因为
 * store / composables 不许反向依赖编辑器组件 —— 它原先住在 `tiptap/extensions/wikilink-drop.ts`，
 * 底层用不上，只能各处手抄正则。
 *
 * Rust 侧同源于 `src-tauri/src/commands/document.rs` 的 `OPEN_EXTENSIONS`，
 * 由 `__tests__/documentPath.spec.ts` 读 Rust 源码比对；新增可打开类型时两边一起改。
 */
export const DOCUMENT_EXTENSIONS = ['md', 'markdown', 'txt'] as const;

// 不带 g 标志：无 lastIndex 状态，可跨模块共享同一个正则对象
const DOCUMENT_EXT_RE = new RegExp(`\\.(${DOCUMENT_EXTENSIONS.join('|')})$`, 'i');

/** 是否「可打开的文档」。窗口层 openDocument 与图片拖入让路共用此判定。 */
export function isDocumentPath(path: string): boolean {
  return DOCUMENT_EXT_RE.test(path);
}

/** 去掉文档后缀（大小写不敏感）；不是可打开的文档后缀则原样返回。取显示名用。 */
export function stripDocumentExtension(name: string): string {
  return name.replace(DOCUMENT_EXT_RE, '');
}
