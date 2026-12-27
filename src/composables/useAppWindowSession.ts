import type { Ref } from 'vue';
import { onUnmounted, watch } from 'vue';
import type { AppOpenPathsPayload } from '../services/tauri/events';
import { listenWindowCloseRequested, subscribeDragDrop } from '../services/tauri/events';
import { isDocumentPath } from '../components/Editor/tiptap/extensions/wikilink-drop';
import { saveWindowState, StateFlags } from '@tauri-apps/plugin-window-state';
import { normalizeTauriError, withErrorHint } from '../services/tauri/client';
import { message } from '../services/tauri/dialog';
import {
  destroyCurrentWindow,
  isCurrentWindowFullscreen,
  newEditorWindow,
  registerShellNew,
  reportWindowClose,
  requestAppQuit,
  setCurrentWindowFullscreen,
  setCurrentWindowTitle,
  startupReady,
} from '../services/tauri/window';

interface AppWindowSessionOptions {
  openDocument: (path: string, silent?: boolean) => void | Promise<void>;
  /**
   * 拖入文档时先问编辑器：落在正文内 + 同目录 .md 则**在落点处**插互链、返回 true（窗口层不再打开）。
   * 未提供 / 返回 false 时维持现状（打开首个文档）。
   */
  requestWikilinkDrop?: (
    paths: string[],
    position: { x: number; y: number },
  ) => boolean | Promise<boolean>;
  saveDocument: () => Promise<boolean>;
  isDirty: () => boolean;
  windowTitle: Ref<string>;
  /** 是否启用 Windows Shell 集成（注册表文件关联） */
  shellIntegration: () => boolean;
  /** 关闭前停掉自动保存，避免 isSaving 锁阻塞 */
  stopAutoSave?: () => void;
  /** 关闭链中止、窗口继续存活时恢复自动保存 */
  resumeAutoSave?: () => void;
  /** 关闭前强制落盘防抖窗口内的设置改动，避免丢最后一次配置修改 */
  flushSettings?: () => Promise<void> | void;
  /** 关闭前强制落盘防抖窗口内的阅读位置，避免丢最后 800ms 内的滚动位置 */
  flushReadingPosition?: () => void;
  /** 用户在关窗确认里点「取消」时立即补写一次草稿（防丢保险） */
  flushDraft?: () => Promise<void> | void;
  /** 即将真正销毁窗口前清理本会话草稿（已保存 / 明确放弃都算处理完） */
  clearDraft?: () => Promise<void> | void;
}

/** 当前打开的确认弹窗的清理函数，供外部（如组件 unmount 时）强制关闭 */
let pendingDialogCleanup: (() => void) | null = null;

export function confirmUnsavedChanges(): Promise<'save' | 'discard' | 'cancel'> {
  return new Promise((resolve) => {
    const overlay = document.createElement('div');
    overlay.className = 'unsaved-overlay';

    const dialog = document.createElement('div');
    dialog.className = 'unsaved-dialog';
    dialog.innerHTML = `
      <div class="unsaved-dialog-inner">
        <h3 class="unsaved-title">未保存的更改</h3>
        <p class="unsaved-message">文件内容尚未保存。</p>
        <div class="unsaved-actions">
          <button class="unsaved-btn unsaved-btn--save" data-action="save">保存</button>
          <button class="unsaved-btn unsaved-btn--discard" data-action="discard">不保存</button>
          <button class="unsaved-btn unsaved-btn--cancel" data-action="cancel">取消</button>
        </div>
      </div>
    `;

    overlay.appendChild(dialog);

    let resolved = false;

    function cleanup() {
      overlay.remove();
      document.removeEventListener('keydown', handleKeyDown);
      dialog.removeEventListener('click', handleClick);
      pendingDialogCleanup = null;
    }

    function handleClick(e: MouseEvent) {
      const target = (e.target as HTMLElement).closest('[data-action]');
      if (!target) return;
      const action = (target as HTMLElement).dataset.action as 'save' | 'discard' | 'cancel';
      if (resolved) return;
      resolved = true;
      cleanup();
      resolve(action);
    }

    function handleKeyDown(e: KeyboardEvent) {
      if (e.key === 'Escape') {
        if (resolved) return;
        resolved = true;
        cleanup();
        resolve('cancel');
      }
    }

    // 注册外部清理路径：组件 unmount 时可强制关闭弹窗
    pendingDialogCleanup = () => {
      if (resolved) return;
      resolved = true;
      cleanup();
      resolve('cancel');
    };

    dialog.addEventListener('click', handleClick);
    document.addEventListener('keydown', handleKeyDown);
    document.body.appendChild(overlay);

    const firstBtn = dialog.querySelector('[data-action]') as HTMLButtonElement | null;
    firstBtn?.focus();
  });
}

export function useAppWindowSession(options: AppWindowSessionOptions) {
  let unlistenCloseRequest: (() => void) | null = null;
  let unlistenDragDrop: (() => void) | null = null;
  let removeDragOverListener: (() => void) | null = null;
  let removeDropListener: (() => void) | null = null;
  let stopTitleWatcher: (() => void) | null = null;

  /** 打开一个启动路径；文件不存在则静默跳过，其他错误弹窗但不中断后续步骤。 */
  async function openStartupPath(path: string) {
    // 启动路径可能来自 OS 文件关联 / 更新后重启的残留参数，
    // 文件可能已被移动或删除。silent=true 让内层不弹"打开失败"对话框，
    // 把错误抛到这里做静默跳过。
    try {
      await options.openDocument(path, true);
    } catch (err) {
      // invokeCommand 抛的是 TauriAppError 对象 {code, message}，
      // 用 normalizeTauriError 提取 message 再做正则匹配。
      const msg = normalizeTauriError(err).message;
      // os error 2 = ERROR_FILE_NOT_FOUND（Windows）| ENOENT（Unix）
      if (/os error\s*2|No such file|file not found/i.test(msg)) {
        console.warn(`[startup] 跳过不存在的启动文件: ${path}`);
      } else {
        // 非文件缺失的错误（如权限问题）弹窗提示用户，
        // 但不 throw 以免中断 setup（setupDragDrop 等后续步骤仍需执行）。
        console.error(`[startup] 打开启动文件失败: ${path}`, msg);
        await message(`打开文件失败: ${withErrorHint(msg)}`, { title: '错误', kind: 'error' });
      }
    }
  }

  async function handleOpenPayload(payload: AppOpenPathsPayload | null | undefined) {
    const paths = (payload?.paths ?? []).filter((path): path is string => Boolean(path));
    const [first, ...rest] = paths;
    if (!first) return;

    // 本窗口只承接第一个，其余**各开一窗**。
    // Windows 资源管理器多选 .md 回车时，一条命令行会带上全部路径；
    // 旧实现顺序在同一窗口打开，前几个被后一个顶掉 —— 用户只看到最后一份。
    // 「一窗一文档」是产品设定（见 App.vue 的互链跳转注释），多文件就该多窗。
    await openStartupPath(first);
    for (const path of rest) {
      try {
        await newEditorWindow(path);
      } catch (error) {
        console.warn(`[startup] 为新窗口打开失败，跳过: ${path}`, error);
      }
    }
  }

  /** 通知 Rust「本次关闭链已中止」，让下一次关闭请求重新弹窗。失败不影响关闭链本身。 */
  function abortCloseHandshake(): Promise<void> {
    return reportWindowClose('abort').catch((error: unknown) => {
      console.warn('[close] abort 失败:', error);
    });
  }

  async function handleCloseRequest(): Promise<boolean> {
    // 逃生舱握手：第一时间 fire-and-forget 通知 Rust「JS 还活着」，
    // 此后重复的关闭请求会被吞掉（不再叠框）。绝不能 await——
    // 大文档场景下紧接着的序列化会把 JS 线程占死，消息必须在那之前发出去。
    void reportWindowClose('ack').catch((error: unknown) => {
      console.warn('[close] ack 失败:', error);
    });

    try {
      return await runCloseChain();
    } catch (error) {
      // ack 已发出 ⇒ Rust 侧 CloseGuard 停在 Waiting，之后每次点 X 都被静默吞掉。
      // 链路中途抛异常（大文档序列化炸、destroy 失败等）若不 abort 复位，窗口就**再也
      // 关不掉**，只能杀进程。统一兜底：abort + 留在原窗口，让用户能重走一遍确认。
      console.error('[close] 关闭链异常，复位逃生舱看门狗:', error);
      options.resumeAutoSave?.();
      void abortCloseHandshake();
      return false;
    }
  }

  async function runCloseChain(): Promise<boolean> {
    options.stopAutoSave?.();

    // 300ms 防抖窗口内的最后一次设置改动要在销毁前强制落盘
    try {
      await options.flushSettings?.();
    } catch {
      // 设置落盘失败不阻断关闭流程
    }

    // 800ms 防抖窗口内的最后一次阅读位置同理强制落盘（同步 invoke，fire-and-forget）
    try {
      options.flushReadingPosition?.();
    } catch {
      // 阅读位置落盘失败不阻断关闭流程
    }

    let discarded = false;
    if (options.isDirty()) {
      const result = await confirmUnsavedChanges();
      if (result === 'cancel') {
        // 用户决定继续编辑：把上次防抖窗口内的最新内容立即补写成草稿再留下
        try {
          await options.flushDraft?.();
        } catch {
          // 草稿补写失败不阻断取消流程
        }
        options.resumeAutoSave?.();
        void abortCloseHandshake();
        return false;
      }
      if (result === 'save') {
        const saved = await options.saveDocument();
        if (!saved) {
          options.resumeAutoSave?.();
          void abortCloseHandshake();
          return false;
        }
      } else if (result === 'discard') {
        discarded = true;
      }
    }

    // 先保存窗口状态，再销毁窗口，避免窗口关闭后状态丢失
    try {
      await saveWindowState(StateFlags.SIZE | StateFlags.POSITION | StateFlags.MAXIMIZED);
    } catch {
      // 窗口状态保存失败不影响关闭流程
    }
    if (!discarded && options.isDirty()) {
      options.resumeAutoSave?.();
      void abortCloseHandshake();
      await message('关闭准备期间又有新的编辑，已保留窗口；请稍后再关闭。', { title: '尚未关闭' });
      return false;
    }
    // 真正销毁窗口前清理本会话草稿：走到这里说明未保存内容已被明确处理（保存成功 /
    // 明确放弃 / 本来就没有），留着只会在下次启动冒假恢复条。清理失败不阻断关闭。
    try {
      await options.clearDraft?.();
    } catch {
      // 草稿清理失败不阻断关闭
    }
    // destroy 失败交给 handleCloseRequest 的 catch：abort 复位看门狗 + 返回 false。
    // 若保持 acked 状态，CloseGuard 会永久停在 Waiting，逃生舱失效、后续关闭全被吞。
    await destroyCurrentWindow();
    return true;
  }

  async function setupDragDrop() {
    const preventNavigation = (event: DragEvent) => {
      event.preventDefault();
    };
    if (typeof document !== 'undefined') {
      document.addEventListener('dragover', preventNavigation);
      document.addEventListener('drop', preventNavigation);
      removeDragOverListener = () => {
        document.removeEventListener('dragover', preventNavigation);
      };
      removeDropListener = () => {
        document.removeEventListener('drop', preventNavigation);
      };
    }

    // 使用共享拖拽监听器：与图片拖入共用同一个 Tauri 事件订阅
    unlistenDragDrop = await subscribeDragDrop(async (payload) => {
      // 先问编辑器能否把这次拖入就地变成互链（落在正文 + 同目录 .md，插到落点处）；
      // 未接住则回落下方「打开首个文档」的现状逻辑。
      const handled = await options.requestWikilinkDrop?.(payload.paths, payload.position);
      if (handled) return;
      const documentPath = payload.paths.find(isDocumentPath);
      if (documentPath) {
        await options.openDocument(documentPath);
      }
    });
  }

  async function setup() {
    stopTitleWatcher = watch(
      options.windowTitle,
      (title) => {
        setCurrentWindowTitle(title).catch((error: string) => {
          if (!String(error).includes('window.set_title not allowed')) {
            console.error('Failed to set window title:', error);
          }
        });
      },
      { immediate: true },
    );

    // 监听注册失败绝不能阻塞后面的 startupReady——窗口显示只认那一个 IPC，
    // 这里一旦抛出，窗口永远不可见也无报错（双击图标「装死」）。
    // 降级最坏后果：关窗事件无人应答，3 秒宽限期后第二次关闭被 Rust 逃生舱强放。
    try {
      unlistenCloseRequest = await listenWindowCloseRequested(async () => {
        await handleCloseRequest();
      });
    } catch (error) {
      console.error('[startup] 关窗监听注册失败，关闭确认链降级（逃生舱仍可用）:', error);
    }

    await handleOpenPayload(await startupReady());
    await setupDragDrop();

    // 仅在用户启用 Shell 集成时注册 Windows 右键"新建 Markdown 文档"
    if (options.shellIntegration()) {
      await registerShellNew().catch((e) => console.warn('[ShellNew] registration failed:', e));
    }
  }

  function cleanup() {
    // 关闭可能残留的确认弹窗，防止 DOM/监听器泄漏
    pendingDialogCleanup?.();
    pendingDialogCleanup = null;

    unlistenCloseRequest?.();
    unlistenCloseRequest = null;
    unlistenDragDrop?.();
    unlistenDragDrop = null;
    removeDragOverListener?.();
    removeDragOverListener = null;
    removeDropListener?.();
    removeDropListener = null;
    stopTitleWatcher?.();
    stopTitleWatcher = null;
  }

  async function toggleFullscreen() {
    await setCurrentWindowFullscreen(!(await isCurrentWindowFullscreen()));
  }

  async function handleQuit() {
    // 应用级退出：Rust 向所有已加载窗口广播 close-requested，
    // 各窗口（含本窗口）自行走「脏态确认 → 保存 → destroy」链路；
    // 任一窗口取消即中止退出，所有窗口关闭后进程自然退出。
    await requestAppQuit();
  }

  onUnmounted(cleanup);

  return {
    setup,
    cleanup,
    toggleFullscreen,
    handleQuit,
    handleCloseRequest,
  };
}
