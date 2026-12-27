import { onUnmounted, ref, watch } from 'vue';
import {
  openDocument,
  saveDocument,
  renameFile,
  syncWikilinksOnRename,
  getFileMtime,
  type DocumentLayout,
  type DocumentOpenResult,
  type DocumentSaveResult,
} from '../services/tauri/document';
import { normalizeTauriError, withErrorHint } from '../services/tauri/client';
import { recordDocumentSession } from '../services/tauri/session';
import {
  emitFileRenamed,
  emitWikilinksSynced,
  listenFileRenamed,
  listenWikilinksSynced,
  type FileRenamedPayload,
  type UnlistenFn,
  type WikilinksSyncedPayload,
} from '../services/tauri/events';
import { confirm, message, open, save } from '../services/tauri/dialog';
import { useFileStore } from '../stores/file';
import { DEFAULT_DISPLAY_NAME } from '../stores/file';
import { useSettingsStore } from '../stores/settings';
import { DOCUMENT_EXTENSIONS } from '../utils/documentPath';
import {
  countVisibleChars,
  resolveDocumentTier,
  setDocumentTier,
  isHeavyDocument,
  HEAVY_DOC_CHARS,
} from '../components/Editor/document-scale';

export interface AutoSaveStatus {
  message: string;
  timestamp: number;
}

/**
 * 保存由谁发起。必填、不给缺省值：漏传在类型检查阶段就报错，
 * 不再出现「把函数原样传出去 / 重试时忘了带」而把 manual 弄丢的事故。
 * - `manual`：用户亲手点的（Ctrl+S / 状态栏按钮 / 关窗选「保存」/ 冲突后点「强制覆盖」），失败一律弹框
 * - `auto`：自动保存，首次失败弹框，之后降级为状态栏提示
 */
export type SaveTrigger = 'auto' | 'manual';

interface DocumentSessionOptions {
  resetViewMode: () => void;
  /** 从编辑器实时获取最新内容（绕过 store 防抖延迟）。编辑器不可用时返回 null。 */
  getContent?: () => string | null;
  /**
   * store 基线是否已等于编辑器当前 doc 的序列化产物。
   * true ⇒ isDirty 已是真相，闸口可直接返回，省掉一次全文序列化（大文档关窗卡死的主因）。
   * 未提供时一律走 getContent 兜底，保守但正确。
   */
  isSyncedWithStore?: () => boolean;
}

export function useDocumentSession(options: DocumentSessionOptions) {
  const fileStore = useFileStore();
  const settingsStore = useSettingsStore();

  const autoSaveStatus = ref<AutoSaveStatus | null>(null);
  const externalFileWarning = ref<string | null>(null);

  let autoSaveIntervalId: ReturnType<typeof setTimeout> | null = null;
  let autoSaveStatusTimer: ReturnType<typeof setTimeout> | null = null;
  let externalWarningTimer: ReturnType<typeof setTimeout> | null = null;
  /** 保存互斥锁：防止自动保存与手动保存并发执行导致冲突 */
  let isSaving = false;
  /** 文件打开互斥锁：防止同时打开两个文件导致编辑器状态竞争 */
  let isOpeningFile = false;
  /** 自动保存是否应继续运行（用户关闭/禁用时停止递归） */
  let autoSaveActive = false;
  let autoSaveGeneration = 0;

  /** 自动保存状态消息展示时长（毫秒），超时后自动清除 */
  const AUTOSAVE_STATUS_DISPLAY_MS = 2000;
  /** 自动保存间隔下限（秒），与 settings store 保持一致 */
  const MIN_AUTOSAVE_INTERVAL_SECONDS = 5;

  /**
   * 跨窗口比对文件路径：Windows 大小写不敏感，Rust 侧与前端拿到的路径
   * 可能一个用 `\`、一个用 `/`，直接全等比会漏判。
   */
  function isSamePath(a: string, b: string): boolean {
    return a.replace(/\\/g, '/').toLowerCase() === b.replace(/\\/g, '/').toLowerCase();
  }

  /** 路径所在目录（统一 `/` + 小写），用于判断改名同步是否越出了本篇所在目录。 */
  function dirOfPath(path: string): string {
    const norm = path.replace(/\\/g, '/').toLowerCase();
    const cut = norm.lastIndexOf('/');
    return cut < 0 ? '' : norm.slice(0, cut);
  }

  /**
   * 为另存为对话框生成预填的文件名。
   * - 标题为空 / 默认占位时回退到 `untitled-{时间戳}.md`，避免多次新建产生同名冲突
   * - 过滤文件系统非法字符（跨平台：Windows / macOS / Linux）
   * - 采用行业惯例（VSCode / Typora / Sublime）：仅支持 markdown，自动补 `.md` 扩展名
   */
  function buildDefaultSavePath(displayName: string, now: number = Date.now()): string {
    const trimmed = displayName.trim();
    if (!trimmed || trimmed === DEFAULT_DISPLAY_NAME) {
      return `untitled-${now}.md`;
    }
    // 过滤 Windows + macOS + Linux 文件系统非法字符
    const sanitized = trimmed.replace(/[/\\:*?"<>|]/g, '_');
    return `${sanitized}.md`;
  }

  async function loadDocumentFromPath(path: string, silent = false): Promise<boolean> {
    if (isOpeningFile) return false;
    isOpeningFile = true;
    const sourcePath = fileStore.currentFile.path;
    const sourceContent = options.getContent?.() ?? fileStore.currentFile.content;
    try {
      fileStore.setLoading(true);
      const document = await openDocument(path);

      // 加载完成，取消 loading 避免阻塞 UI 交互
      fileStore.setLoading(false);

      // 档位判定放在 loading=false 之后：extreme 档要弹确认框，不能压在 loading 遮罩下。
      // 度量剔除 base64 内嵌图片——它们渲染成独立节点，不参与编辑期的全文遍历。
      const textLength = countVisibleChars(document.content);
      const tier = resolveDocumentTier(textLength);
      if (tier === 'extreme') {
        const sizeMB = (textLength / (1024 * 1024)).toFixed(1);
        const proceed = await confirm(
          `该文件约 ${sizeMB} MB，逐字符遍历的编辑特性（序列化、大纲、搜索）会明显变慢。` +
            `仍要打开编辑吗？\n` +
            `（${(HEAVY_DOC_CHARS / 10_000).toFixed(0)} 万字符以上还会自动暂停代码自动语言检测、焦点模式装饰和实时字数）`,
          { title: '超大文件提示', kind: 'warning', okLabel: '继续编辑', cancelLabel: '取消' },
        );
        if (!proceed) {
          return false;
        }
      }

      const liveContent = options.getContent?.();
      const contentChanged = (liveContent ?? fileStore.currentFile.content) !== sourceContent;
      if (fileStore.currentFile.path !== sourcePath || contentChanged) {
        return false;
      }

      fileStore.setLoading(true);
      // 必须在写入 store 之前发布档位：store 变化会立刻触发编辑器解析文档，
      // 插件在解析阶段就要按档位决定建不建装饰、做不做自动语言检测。
      setDocumentTier(tier);
      applyLoadedDocument(document);
      return true;
    } catch (error) {
      // silent 模式：启动/恢复场景下，路径可能指向已被移动/删除的文件，
      // 把错误抛给外层（如 useAppWindowSession.handleOpenPayload）做静默跳过，
      // 避免在用户没主动操作时弹"打开文件失败"对话框。
      if (silent) throw error;
      const { message: errorMessage } = normalizeTauriError(error);
      console.error('Failed to open document:', errorMessage);
      await message(`打开文件失败: ${withErrorHint(errorMessage)}`, {
        title: '错误',
        kind: 'error',
      });
      return false;
    } finally {
      fileStore.setLoading(false);
      isOpeningFile = false;
    }
  }

  function applyLoadedDocument(document: DocumentOpenResult) {
    fileStore.setFile(
      document.content,
      document.path,
      document.lastModifiedMs,
      document.layout,
      document.contentHash,
    );
    // 记入「最近文件」（scroll_ratio=null 只更新 recent_files，不动阅读位置——
    // 位置由编辑器滚动防抖单独记录）。失败只留痕，不影响打开流程。
    void recordDocumentSession(document.path, null).catch((error: unknown) => {
      console.warn('[session] 记录最近文件失败:', normalizeTauriError(error).message);
    });
  }

  /** 闸口前强制用编辑器实时内容评估脏态（坑2）：绕开 500ms 序列化防抖，
   * 避免「编辑后 <500ms 就关窗/切换」时 store 还是旧基线而误判未修改、丢最后半秒编辑。
   * 快路径：store 基线已追上当前 doc 的序列化结果时，isDirty 本身就是真相，
   * 直接返回不再 getContent()——4MB 文档「打开后立刻关窗」的那一次全量序列化就是卡死来源。 */
  function evaluateDirtyFromEditor() {
    if (options.isSyncedWithStore?.()) {
      return fileStore.currentFile.isDirty;
    }
    const live = options.getContent?.();
    if (live == null) return fileStore.currentFile.isDirty;
    fileStore.syncEditedContent(live);
    return fileStore.currentFile.isDirty;
  }

  async function confirmDiscardUnsavedChanges() {
    if (!fileStore.currentFile.path && !fileStore.currentFile.content.trim()) {
      return true;
    }
    evaluateDirtyFromEditor();
    if (!fileStore.currentFile.isDirty) {
      return true;
    }

    return confirm('当前文件有未保存的更改，是否放弃更改？', {
      title: '未保存的更改',
      kind: 'warning',
      okLabel: '放弃更改',
      cancelLabel: '取消',
    });
  }

  async function openDocumentWithPrompt(path: string, silent = false): Promise<boolean> {
    if (!(await confirmDiscardUnsavedChanges())) {
      return false;
    }

    const loaded = await loadDocumentFromPath(path, silent);
    if (loaded) {
      clearExternalWarning();
      options.resetViewMode();
    }
    return loaded;
  }

  async function handleOpenDocument() {
    const selected = await open({
      multiple: false,
      filters: [{ name: 'Markdown', extensions: [...DOCUMENT_EXTENSIONS] }],
    });
    if (selected && typeof selected === 'string') {
      await openDocumentWithPrompt(selected);
    }
  }

  async function persistDocument(
    path: string,
    force: boolean,
    expectedContentHash?: string | null,
  ) {
    // 优先从编辑器实时取内容，避免防抖延迟导致保存旧内容
    const content = options.getContent?.() ?? fileStore.currentFile.content;
    // 注意：这里绝不提前回写 store 基线——基线只能在保存成功后同步
    // （markSaved(result, content) / setFile）。失败/冲突取消时若基线已被
    // 污染，后续 syncEditedContent 语义比对会因「内容未变」把脏标洗白，
    // 未保存编辑静默丢失（关窗不弹确认、自动保存不再重试）。
    // 布局随文档走：打开时由 Rust 报出，保存时原样传回（BOM / 换行按原文件还原）。
    // 新建文档 layout 为 null → 保存走历史行为（UTF-8 无 BOM、LF）。
    const result = await saveDocument(
      path,
      content,
      expectedContentHash,
      force,
      fileStore.currentFile.layout,
    );
    return { result, content };
  }

  function applyPathSaveResult(
    result: DocumentSaveResult,
    content: string,
    layout: DocumentLayout | null,
  ) {
    const storeMovedDuringSave = fileStore.currentFile.content !== content;
    fileStore.adoptSavedPath(
      result.path,
      result.lastModifiedMs,
      layout,
      result.contentHash,
    );
    fileStore.markSaved(result.lastModifiedMs, content, result.contentHash);
    if (storeMovedDuringSave || !options.isSyncedWithStore?.()) {
      const liveAfterSave = options.getContent?.();
      if (liveAfterSave != null) fileStore.syncEditedContent(liveAfterSave);
    }
  }

  /** 保存连续失败计数（手动、自动都计入）：自动保存首次弹 modal，后续降级为状态栏非阻塞提示。
   * 任意一次保存成功后重置。避免磁盘满/权限拒绝时每 5s 弹一次 modal 轰炸用户。 */
  let autoSaveFailCount = 0;
  const AUTO_SAVE_MAX_MODAL = 1;

  let _savePromise: Promise<boolean> | null = null;

  async function saveCurrentDocument(
    trigger: SaveTrigger,
    { force = false }: { force?: boolean } = {},
  ): Promise<boolean> {
    if (_savePromise) {
      await _savePromise;
    }

    const currentFile = fileStore.currentFile;
    if (!currentFile.path) {
      return saveCurrentDocumentAs();
    }

    if (currentFile.displayName !== currentFile.originalBaseName) {
      return saveRenamedDocument();
    }

    // 未修改则不写盘（M-03）：否则打开一个别人的 CRLF 文件、不动内容按一下保存，
    // 行尾就被静默归一成 LF（台账 §二 #20）。force（冲突重试 / 另存为）不受影响。
    //
    // 但 `isDirty` 有滞后：序列化防抖 500ms + 空闲调度至多 2s 才回写 store
    // （useEditorSync）。刚敲完就按 Ctrl+S / 点菜单「保存」会被这个滞后门整个吞掉——
    // 不写盘、不报错、状态栏还显示「已保存」（P1-①）。所以 store 报「干净」时不能
    // 直接短路，要先按编辑器**实时**内容评估一次再判：真没改（与规范化基线语义相等）
    // 仍不写盘，§二 #20 不回潮。短路顺序要紧——store 已报脏时绝不先评估，否则白付
    // 一次全文序列化（4MB 文档上就是几百毫秒的按键卡顿）。
    if (!force && !fileStore.currentFile.isDirty && !evaluateDirtyFromEditor()) {
      return true;
    }

    isSaving = true;
    const savePath = currentFile.path;
    const saveContentHash = currentFile.contentHash;
    _savePromise = (async () => {
      try {
        const { result, content } = await persistDocument(savePath, force, saveContentHash);
        // P1-② 的判据必须在 markSaved **之前**取：markSaved 一执行，store 内容就被
        // 覆盖成快照，之后再比永远相等（写错这一步 = 修复静默失效）。
        // 「store 内容已不等于刚写盘的快照」只可能由 IPC 往返期间落地的空闲序列化造成，
        // 故常规保存（含每一次自动保存）零额外开销：一次字符串比对，不碰序列化。
        const storeMovedDuringSave = fileStore.currentFile.content !== content;
        // 保存成功才同步基线：写入磁盘的内容成为新的语义比对基准
        fileStore.markSaved(result.lastModifiedMs, content, result.contentHash);
        // 竞态发生过：空闲序列化先把新内容写进 store，紧接着被 markSaved 的旧快照覆盖
        // 并清脏，同时那个回调还把代际追平 ⇒ `isSyncedWithStore()` 谎报已同步 ⇒ 关窗不弹
        // 确认、自动保存不再保存 ⇒ 那笔编辑静默丢失。重算一次把基线与脏态拉回事实——
        // 磁盘仍是快照，多出的部分重新标脏。此处取实时内容是**缓存命中**
        // （那个回调的 onSerialize 刚刷新过 cachedSerialize），不额外序列化。
        if (storeMovedDuringSave) {
          const liveAfterSave = options.getContent?.();
          if (liveAfterSave != null) fileStore.syncEditedContent(liveAfterSave);
        }
        autoSaveFailCount = 0;
        return true;
      } catch (error) {
        const appError = normalizeTauriError(error);
        if (appError.code === 'document_conflict' && !force) {
          const reason = appError.message || '文件已被外部修改，是否强制覆盖？';
          const fileGone = /移动或删除/.test(reason);
          if (!fileGone) {
            const confirmed = await confirm(reason, {
              title: '检测到冲突',
              kind: 'warning',
              okLabel: '强制覆盖',
              cancelLabel: '取消',
            });
            if (!confirmed) {
              return false;
            }
            _savePromise = null;
            // 重试必须带上原来的触发方式：用户点了「强制覆盖」再失败，照样要弹框
            return saveCurrentDocument(trigger, { force: true });
          }
          // 文件已不在旧路径：不提供重建，直接走下方错误提示。
        }

        console.error('Failed to save document:', appError.message);
        // 用户亲手点的保存（见 SaveTrigger）永远弹 modal；自动保存首次弹 modal，后续降级
        autoSaveFailCount += 1;
        if (trigger === 'manual' || autoSaveFailCount <= AUTO_SAVE_MAX_MODAL) {
          await message(`保存失败: ${withErrorHint(appError.message)}`, {
            title: '错误',
            kind: 'error',
          });
        } else {
          updateAutoSaveStatus(`保存失败: ${appError.message}`);
        }
        return false;
      }
    })();

    let result: boolean;
    try {
      result = await _savePromise;
    } catch (error) {
      // 兜住「catch 分支里的确认框/错误框自身 reject」：旧实现这里一抛，
      // isSaving/_savePromise 永不复位 ⇒ 之后的每次保存（含自动保存）全部
      // 静默失败，保存功能死到重启窗口（审计 D-1）
      console.error('[save] 保存链异常（含确认/错误弹窗失败）:', error);
      result = false;
    } finally {
      isSaving = false;
      _savePromise = null;
    }
    return result;
  }

  async function saveCurrentDocumentAs(): Promise<boolean> {
    // 另存为也需要互斥锁
    if (isSaving) {
      return false;
    }

    const selected = await save({
      defaultPath: buildDefaultSavePath(fileStore.currentFile.displayName),
      filters: [{ name: 'Markdown', extensions: ['md'] }],
    });
    if (!selected) {
      return false;
    }

    isSaving = true;
    try {
      // 另存为 = 同内容换路径：排版习惯（BOM / 换行）跟着文档走，不因换路径改字节风格
      const layout = fileStore.currentFile.layout;
      const { result, content } = await persistDocument(selected, true, null);
      applyPathSaveResult(result, content, layout);
      clearExternalWarning();
      autoSaveFailCount = 0;
      return true;
    } catch (error) {
      const appError = normalizeTauriError(error);
      console.error('Failed to save document:', appError.message);
      await message(`保存失败: ${withErrorHint(appError.message)}`, {
        title: '错误',
        kind: 'error',
      });
      return false;
    } finally {
      isSaving = false;
    }
  }

  /**
   * 标题栏重命名后的保存：先用 Rust rename 移动文件到新名字，
   * 再把内容写入新路径。受 isSaving 互斥保护，不会与自动保存竞态。
   */
  async function saveRenamedDocument(): Promise<boolean> {
    if (isSaving) return false;

    const currentFile = fileStore.currentFile;
    if (!currentFile.path) return saveCurrentDocumentAs();

    // 捕获改名前的旧路径（setFile 之后 currentFile.path 会变成新路径，故先存）
    const oldPath = currentFile.path;

    isSaving = true;
    // rename 成功后会拿到新路径——即使后续写内容失败，也必须让 store 跟到新路径，
    // 否则磁盘文件已是新名而 store.path 仍指向已不存在的旧路径，下次保存会
    // 再次 rename（报“原文件不存在”）而永久死锁。
    let renamedPath: string | null = null;
    let saveOk = false;
    try {
      // 1. Rust fs::rename：原子移动文件到新名字
      const renameResult = await renameFile(currentFile.path, currentFile.displayName);
      renamedPath = renameResult.path;

      // 2. 保存内容到新路径（force=true，因为文件刚被 rename 过来）
      //    改名不改排版：layout 取改名前的（setFile 会重置 currentFile）
      const layout = fileStore.currentFile.layout;
      const { result: saveResult, content: savedContent } = await persistDocument(
        renamedPath,
        true,
        null,
      );

      applyPathSaveResult(saveResult, savedContent, layout);
      autoSaveFailCount = 0;
      saveOk = true;
    } catch (error) {
      if (renamedPath) {
        // 磁盘文件已是新名，同步 store 路径；isDirty 保持 true，
        // 下次保存走正常分支直写新路径即可，不会死锁。
        fileStore.renamePath(renamedPath);
      }
      const appError = normalizeTauriError(error);
      console.error('Failed to save renamed document:', appError.message);
      await message(`保存失败: ${withErrorHint(appError.message)}`, {
        title: '错误',
        kind: 'error',
      });
    } finally {
      isSaving = false;
    }

    // 改名已落盘成功、且已释放 isSaving 锁，才同步「指向本文档」的互链。
    // 放在锁外跑，避免弹框等交互期间仍持有 isSaving（否则 saveCurrentDocumentAs 遇 isSaving
    // 会直接 return false，用户点"另存为"没反应无提示）。失败只留痕、不影响改名结果。
    if (saveOk && renamedPath) {
      // 先让「还开着旧路径的窗口」跟到新路径：它不在下面的改动清单里，收不到同步广播；
      // 不跟的话，它下一次自动保存会弹出「重新创建」把旧路径的文件复活（P1-1）。
      await emitFileRenamed({ oldPath, newPath: renamedPath }).catch((error: unknown) => {
        console.warn('[file-renamed] 广播失败:', normalizeTauriError(error).message);
      });
      await syncInboundWikilinks(oldPath, renamedPath);
    }
    return saveOk;
  }

  /**
   * 改名成功后同步「指向本文档」的互链：直接改写同一目录树下 `[[旧名]]` 的目标段并返回改动篇数。
   *
   * **不问用户**（2026-10-20 改，原先是「先预览列清单 → 弹框确认 → 再改写」）：
   * 改名就是要链接跟着走；弹框会被自动保存打断、用户随手关掉，答过「先不动」之后
   * 再没有第二次机会，链接会一直指着旧名而界面毫无提示。实测踩过这个坑。
   *
   * 改写落盘后必须**广播**出去：被改的那几篇此刻可能正开在**别的窗口**里，
   * 那个窗口的内存态还留着旧链接名，只有收到广播才会重载（见 handleWikilinksSynced）。
   */
  async function syncInboundWikilinks(oldPath: string, newPath: string) {
    let changed: string[];
    try {
      // Rust 返回**绝对路径**（引用方可能在改名文档的上两层目录，相对路径会带 `..`，
      // 不归一就对不上接收方窗口的 docPath ⇒ 不在这里做第二次换算）
      changed = await syncWikilinksOnRename(oldPath, newPath);
    } catch (error) {
      const msg = normalizeTauriError(error).message;
      console.warn('[wikilink-sync] failed:', msg);
      // 改名已成功、只是链接没跟上 —— 必须让用户看见，否则他会以为同步生效了
      await message(`链接同步失败：${withErrorHint(msg)}`, { title: '互链同步', kind: 'error' });
      return;
    }
    if (changed.length === 0) return;

    // Rust 会向上找两级引用方 ⇒ 改写可能落在本篇所在目录之外。超出时点名篇数，
    // 否则用户「只改了个名，怎么动了上级目录的文件」无从知晓（不弹框：改名同步不问用户是既定取舍）
    const selfDir = dirOfPath(newPath);
    const upstairs = changed.filter((p) => dirOfPath(p) !== selfDir).length;
    updateAutoSaveStatus(
      upstairs > 0
        ? `已更新 ${changed.length} 篇文档里的链接（其中 ${upstairs} 篇在上级目录）`
        : `已更新 ${changed.length} 篇文档里的链接`,
    );
    try {
      await emitWikilinksSynced({ paths: changed });
    } catch (error) {
      // 广播失败只影响「别的窗口不会自动刷新」，盘上已经改好 —— 不能报「同步失败」吓用户
      console.warn('[wikilink-sync] 广播失败:', normalizeTauriError(error).message);
    }
  }

  /** 外部修改后的统一提示（30s 自动消失，避免常驻挡视野）。脏态与无脏态共用同一出口。 */
  function promptExternalModified() {
    externalFileWarning.value = '文件已被外部修改，点击重新加载';
    if (externalWarningTimer) clearTimeout(externalWarningTimer);
    externalWarningTimer = setTimeout(() => {
      externalFileWarning.value = null;
    }, 30_000);
  }

  /**
   * 收到「改名同步改写了某文档」广播时的自处理。
   * - 改的不是我正开着的这篇 → 与我无关，直接返回（多窗口场景下必然如此）
   * - 是这篇、内容干净且**非大文档** → 静默重载，让被改写的链接名**当场**变新
   * - 是这篇、有未保存编辑 / 已属 heavy 档 → 不动内容，改走既有「外部修改」提示由用户裁决
   *
   * 大文档挡在门外是为性能：重载 = 全量重新解析 + NodeView 重渲（50 万字档上是可见的一次顿挫），
   * 不值当为「链接名刷新」这一个收益自动付；heavy 档本就靠用户挑时机（同 `file.ts` 的档位取舍）。
   */
  async function handleWikilinksSynced(payload: WikilinksSyncedPayload) {
    const path = fileStore.currentFile.path;
    if (!path || isSaving || isOpeningFile) return;
    // 事件可能来自任何窗口，载荷按「这是不是我开着的这篇」自过滤
    const claimed =
      Array.isArray(payload?.paths) &&
      payload.paths.some((p) => typeof p === 'string' && isSamePath(p, path));
    if (!claimed) return;

    if (evaluateDirtyFromEditor() || isHeavyDocument()) {
      promptExternalModified();
      return;
    }

    try {
      const document = await openDocument(path);
      // 重载期间用户换了文档 / 撞上保存：放弃刷新，避免把另一篇的内容写进当前这篇
      if (!isSamePath(fileStore.currentFile.path ?? '', path) || isSaving) return;
      // 读盘这几百毫秒里用户可能已经开始输入：await 之前那次脏态判断已经过时，
      // 脏了就不能 setFile（会把刚打的字静默抹掉），改走既有提示让用户裁决。
      if (evaluateDirtyFromEditor()) {
        promptExternalModified();
        return;
      }
      // 重载 = 以磁盘新状态为准，layout 必须刷新（外部工具可能把 LF 改成了 CRLF）
      fileStore.setFile(
        document.content,
        document.path,
        document.lastModifiedMs,
        document.layout,
        document.contentHash,
      );
      clearExternalWarning();
    } catch (error) {
      console.warn('[wikilink-sync] 刷新被改写文档失败:', normalizeTauriError(error).message);
    }
  }

  /**
   * 别的窗口把这篇文章改名了：静默把本窗口的路径跟到新名字（VS Code / Obsidian 的既有做法）。
   *
   * - **只换路径，不动 buffer / 脏态**：改名不改内容，内存里没保存的编辑原样保留；
   * - 不弹框、不写盘；脏着的话，下次自动保存直写新路径，若与改名窗口的落盘撞车，
   *   由 `save_document` 的 mtime 冲突检查兜底（既有机制，不在这里另造一套）；
   * - 同一窗口自己改名时 store 路径已先更新，不会命中本条。
   */
  function handleFileRenamed(payload: FileRenamedPayload) {
    const oldPath = payload?.oldPath;
    const newPath = payload?.newPath;
    if (!oldPath || !newPath) return;

    const path = fileStore.currentFile.path;
    if (!path || isSaving || isOpeningFile) return;
    if (!isSamePath(path, oldPath)) return;

    // 用户在这边改了一半的标题不能被改名连带抹掉：跟随之后仍按他的标题去保存
    const pendingTitle =
      fileStore.currentFile.displayName !== fileStore.currentFile.originalBaseName
        ? fileStore.currentFile.displayName
        : null;

    fileStore.renamePath(newPath);
    if (pendingTitle) fileStore.setDisplayName(pendingTitle);

    // 基线对齐到新路径的磁盘时间；不取到就置 null（宁可下次多问一次，也不假装没变）
    void getFileMtime(newPath)
      .then((mtime) => {
        if (isSamePath(fileStore.currentFile.path ?? '', newPath)) {
          fileStore.syncLastModifiedTime(mtime);
        }
      })
      .catch(() => {
        if (isSamePath(fileStore.currentFile.path ?? '', newPath)) {
          fileStore.syncLastModifiedTime(null);
        }
      });

    updateAutoSaveStatus(`文档已改名：${newPath.split(/[/\\]/).pop() ?? newPath}`);
  }

  function clearExternalWarning() {
    if (externalWarningTimer) {
      clearTimeout(externalWarningTimer);
      externalWarningTimer = null;
    }
    externalFileWarning.value = null;
  }

  /**
   * 检查当前文件是否被外部修改。
   * 在窗口获得焦点时调用，对比磁盘 mtime 与上次保存/加载时记录的 mtime。
   * 不一致就统一提示（**无脏态也提示**——静默重载会丢失光标/滚动位置，打断阅读），
   * 由用户决定是否重新加载。
   */
  async function checkExternalModification(): Promise<void> {
    const path = fileStore.currentFile.path;
    if (!path) return;
    // 正在保存/打开时跳过，避免与自身保存触发的 mtime 变化冲突
    if (isSaving || isOpeningFile) return;

    try {
      const diskMtime = await getFileMtime(path);
      const baseline = fileStore.currentFile.lastModifiedTime;
      if (baseline !== null && diskMtime === baseline) return;

      promptExternalModified();
    } catch (error) {
      // 获取 mtime 失败（文件可能被删除/移动）：跳过本次检查，但留痕便于排查
      console.warn('[external-check] getFileMtime failed:', error);
    }
  }

  function updateAutoSaveStatus(messageText: string) {
    if (autoSaveStatusTimer) {
      clearTimeout(autoSaveStatusTimer);
    }

    const timestamp = Date.now();
    autoSaveStatus.value = {
      message: messageText,
      timestamp,
    };
    autoSaveStatusTimer = setTimeout(() => {
      if (autoSaveStatus.value?.timestamp === timestamp) {
        autoSaveStatus.value = null;
      }
    }, AUTOSAVE_STATUS_DISPLAY_MS);
  }

  function stopAutoSave() {
    autoSaveActive = false;
    autoSaveGeneration += 1;
    if (autoSaveIntervalId) {
      clearTimeout(autoSaveIntervalId);
      autoSaveIntervalId = null;
    }
  }

  function startAutoSave() {
    stopAutoSave();
    const enabled = settingsStore.settings.autoSave;
    const intervalSeconds = settingsStore.settings.autoSaveInterval;
    if (!enabled) {
      return;
    }

    // 下限保护：即使配置异常也不会导致过于频繁的保存
    const safeIntervalSeconds = Math.max(intervalSeconds, MIN_AUTOSAVE_INTERVAL_SECONDS);
    autoSaveActive = true;

    // 递归 setTimeout：保存完成后才设下一个 tick，避免并发和跳过
    const generation = autoSaveGeneration;
    const scheduleNext = () => {
      if (!autoSaveActive || generation !== autoSaveGeneration) return;
      autoSaveIntervalId = setTimeout(async () => {
        if (!autoSaveActive || generation !== autoSaveGeneration) return;

        if (fileStore.currentFile.isDirty && fileStore.currentFile.path) {
          const saved = await saveCurrentDocument('auto');
          if (saved) {
            updateAutoSaveStatus('已自动保存');
          }
        }
        // 无论是否实际保存，继续调度下一次
        scheduleNext();
      }, safeIntervalSeconds * 1000);
    };

    scheduleNext();
  }

  watch(
    () => [settingsStore.settings.autoSave, settingsStore.settings.autoSaveInterval] as const,
    startAutoSave,
    { immediate: true },
  );

  // 跨窗口广播监听：别的窗口改名同步改写了我正开着的这篇 → 立刻刷新（见 handleWikilinksSynced）
  let unlistenWikilinksSynced: UnlistenFn | null = null;
  let disposed = false;
  void listenWikilinksSynced(handleWikilinksSynced)
    .then((fn) => {
      // 注册是异步的，onUnmounted 可能先跑完：此时直接注销，别把监听器漏在外面
      if (disposed) fn();
      else unlistenWikilinksSynced = fn;
    })
    .catch((error: unknown) => {
      // 事件系统不可用时跳过本次订阅（与 App.vue 对 listenEditorFocus 的兜法一致）
      console.warn('[wikilink-sync] 监听广播失败:', normalizeTauriError(error).message);
    });

  // 跨窗口改名跟随：别的窗口把这篇改名了 → 静默换路径（见 handleFileRenamed）
  let unlistenFileRenamed: UnlistenFn | null = null;
  void listenFileRenamed(handleFileRenamed)
    .then((fn) => {
      if (disposed) fn();
      else unlistenFileRenamed = fn;
    })
    .catch((error: unknown) => {
      console.warn('[file-renamed] 监听广播失败:', normalizeTauriError(error).message);
    });

  onUnmounted(() => {
    disposed = true;
    unlistenWikilinksSynced?.();
    unlistenFileRenamed?.();
    stopAutoSave();
    if (autoSaveStatusTimer) {
      clearTimeout(autoSaveStatusTimer);
    }
    clearExternalWarning();
  });

  return {
    autoSaveStatus,
    externalFileWarning,
    loadDocumentFromPath,
    openDocumentWithPrompt,
    handleOpenDocument,
    saveCurrentDocument,
    saveCurrentDocumentAs,
    stopAutoSave,
    resumeAutoSave: startAutoSave,
    evaluateDirtyFromEditor,
    checkExternalModification,
    clearExternalWarning,
  };
}
