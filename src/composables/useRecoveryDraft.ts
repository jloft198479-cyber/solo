import { onUnmounted, ref, watch } from 'vue';
import { useFileStore } from '../stores/file';
import { normalizeTauriError } from '../services/tauri/client';
import { confirm } from '../services/tauri/dialog';
import { getFileMtime } from '../services/tauri/document';
import {
  deleteRecoveryDraft,
  listRecoveryDrafts,
  readRecoveryDraft,
  writeRecoveryDraft,
  type RecoveryDraftInput,
  type RecoveryDraftMeta,
} from '../services/tauri/draft';

/** 正文变动后多久落一份草稿（毫秒，尾随防抖） */
export const DRAFT_DEBOUNCE_MS = 2000;
/** 连续打字期间同一份草稿两次落盘的最小间隔（毫秒） */
export const DRAFT_MIN_WRITE_INTERVAL_MS = 10000;
/** 单份草稿体积上限（字节）；与 Rust 侧 `DRAFT_MAX_BYTES` 保持一致 */
export const DRAFT_MAX_BYTES = 16 * 1024 * 1024;

function randomToken(): string {
  return Math.random().toString(36).slice(2, 10);
}

export interface UseRecoveryDraftOptions {
  /** 测试注入：草稿编号前缀；缺省为每个窗口页面随机生成（保证多窗口互不撞车） */
  idPrefix?: string;
  /** 测试注入：单份体积上限；缺省 `DRAFT_MAX_BYTES` */
  maxBytes?: number;
  /** 当前文档是否有未保存改动（恢复前确认用）；缺省读 store.isDirty */
  isDirty?: () => boolean;
  /** 取编辑器实时内容（用于恢复装载前的并发编辑核对，避免覆盖读取期间敲的新字） */
  getLiveContent?: () => string | null;
  /** 恢复装载完成后调用：切回编辑器视图、清外部修改提示等（与正常打开文档一致） */
  onRestored?: () => void;
}

/**
 * 单份草稿是否超体积上限（按 UTF-8 字节数算，与 Rust `content.len()` 对齐）。
 * 普通文档（码元数 × 3 ≤ 上限）O(1) 放行；只有纯多字节字符密集且接近上限时才逐字数一次，
 * 数到超上限立即停。避免按码元数判断漏掉「5M+ 汉字 = 16MB+ 字节」反复全量 IPC 被拒。
 */
export function exceedsDraftMaxBytes(content: string, maxBytes: number): boolean {
  if (content.length > maxBytes) return true;
  if (content.length * 3 <= maxBytes) return false;
  let bytes = 0;
  for (let i = 0; i < content.length; i++) {
    const code = content.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < content.length) {
      bytes += 4;
      i += 1;
    } else {
      bytes += 3;
    }
    if (bytes > maxBytes) return true;
  }
  return false;
}

/**
 * 防丢保险（写入/清理部分）：文档脏着时把未保存内容副本写到 solo 自己的数据目录，
 * 保存成功（变干净）或用户明确放弃/换文档时删掉。只跟 store 的防抖基线走，
 * 不额外逼编辑器做全文序列化（大文档零额外卡顿）。恢复 UI 在阶段 3。
 *
 * 草稿编号（rev1）：每次「本会话这篇文档」首次需要落草稿时生成唯一 id，
 * 不由路径或窗口标签推导；改名/另存为沿用同一 id，只有 meta 里的 originPath 变化。
 */
export function useRecoveryDraft(options: UseRecoveryDraftOptions = {}) {
  const fileStore = useFileStore();
  const idPrefix = options.idPrefix ?? randomToken();
  const maxBytes = options.maxBytes ?? DRAFT_MAX_BYTES;

  /** 单份超过体积上限：本会话不再尝试写草稿（供界面一次性提示） */
  const draftTooLarge = ref(false);
  /** 上次进程遗留、等待用户处理的可恢复草稿（按更新时间新→旧，每次只展示第一份） */
  const pendingDrafts = ref<RecoveryDraftMeta[]>([]);

  let draftId: string | null = null;
  let nextDraftId = 1;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let lastWriteAt = 0;
  let lastWrittenContent: string | null = null;
  let lastWrittenMetaKey = '';
  /** 每次明确清理递增：识别「落盘期间文档已被处理」的迟到写入并删掉，避免已保存内容复活 */
  let generation = 0;
  let inflight: Promise<void> | null = null;
  let disposed = false;
  /** 恢复/丢弃进行中标记：防止连点产生并发操作 */
  let resolvingDraft = false;
  /** 删盘偶发失败（如杀毒占用）的草稿编号集合：下次写草稿/清理时补删，不留复活旧草稿 */
  const pendingDeleteIds = new Set<string>();
  const deleteFailureWarned = new Set<string>();

  async function deleteDraftSafely(id: string): Promise<void> {
    try {
      await deleteRecoveryDraft(id);
      pendingDeleteIds.delete(id);
      deleteFailureWarned.delete(id);
    } catch (error) {
      pendingDeleteIds.add(id);
      if (!deleteFailureWarned.has(id)) {
        deleteFailureWarned.add(id);
        console.warn(
          '[recovery-draft] 删草稿失败，稍后自动补删:',
          normalizeTauriError(error).message,
        );
      }
    }
  }

  async function flushPendingDeletes(): Promise<void> {
    if (pendingDeleteIds.size === 0) return;
    await Promise.all([...pendingDeleteIds].map((id) => deleteDraftSafely(id)));
  }

  function newDraftId(): string {
    const id = `${idPrefix}-${nextDraftId}`;
    nextDraftId += 1;
    return id;
  }

  function metaKeyOf(): string {
    const cf = fileStore.currentFile;
    const layout = cf.layout
      ? `${cf.layout.encoding}/${cf.layout.ending}/${cf.layout.mixed ? 1 : 0}`
      : '';
    return `${cf.path ?? ''}\n${cf.displayName}\n${layout}`;
  }

  function cancelTimer() {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  }

  function scheduleWrite() {
    if (disposed) return;
    cancelTimer();
    const elapsed = lastWriteAt === 0 ? DRAFT_MIN_WRITE_INTERVAL_MS : Date.now() - lastWriteAt;
    const delay = Math.max(DRAFT_DEBOUNCE_MS, DRAFT_MIN_WRITE_INTERVAL_MS - elapsed);
    timer = setTimeout(() => {
      timer = null;
      void performWrite();
    }, delay);
  }

  async function performWrite(): Promise<void> {
    const cf = fileStore.currentFile;
    if (!cf.isDirty) return;
    const content = cf.content;
    if (exceedsDraftMaxBytes(content, maxBytes)) {
      draftTooLarge.value = true;
      return;
    }
    if (pendingDeleteIds.size > 0) await flushPendingDeletes();
    const metaKey = metaKeyOf();
    if (content === lastWrittenContent && metaKey === lastWrittenMetaKey) return;

    const requestGeneration = generation;
    const id = draftId ?? (draftId = newDraftId());
    const payload: RecoveryDraftInput = {
      id,
      originPath: cf.path,
      displayName: cf.displayName,
      layout: cf.layout,
      baseContentHash: cf.contentHash,
      baseLastModifiedMs: cf.lastModifiedTime,
      content,
    };

    const request = writeRecoveryDraft(payload);
    inflight = request;
    try {
      await request;
      if (requestGeneration !== generation) {
        // 落盘期间文档已被保存/放弃/切换：立刻删掉这份迟到草稿，不能复活
        void deleteDraftSafely(id);
        return;
      }
      lastWriteAt = Date.now();
      lastWrittenContent = content;
      lastWrittenMetaKey = metaKey;
      draftTooLarge.value = false;
    } catch (error) {
      if (requestGeneration !== generation) return;
      const appError = normalizeTauriError(error);
      if (appError.code === 'validation_error' && /上限/.test(appError.message)) {
        draftTooLarge.value = true;
      } else {
        console.warn('[recovery-draft] 写草稿失败:', appError.message);
      }
    } finally {
      if (inflight === request) inflight = null;
    }
  }

  /** 立即补写（关窗确认点「取消」时用）：不等防抖与最小间隔，内容/元信息没变则跳过 */
  async function flushDraft(): Promise<void> {
    cancelTimer();
    await performWrite();
  }

  /**
   * 明确处理掉未保存内容（保存成功 / 明确放弃 / 换文档）后清理本会话草稿：
   * 取消待写、等挂起的写入收尾、按本会话实际写过的 id 删除，并重置会话状态。
   */
  async function clearDraft(): Promise<void> {
    cancelTimer();
    const id = draftId;
    if (id === null && inflight === null && pendingDeleteIds.size === 0) return;

    generation += 1;
    draftId = null;
    lastWrittenContent = null;
    lastWrittenMetaKey = '';
    lastWriteAt = 0;

    if (inflight) {
      try {
        await inflight;
      } catch {
        // performWrite 已自行处理异常
      }
    }
    // 先补删以前遗留的失败项，再删本次这份；本次这份若失败由 deleteDraftSafely 记入集合，留到下次再补，
    // 避免在同一拍里对刚失败的删除立刻重试（如杀毒刚锁住文件，连续重试也删不掉）。
    await flushPendingDeletes();
    if (id !== null) await deleteDraftSafely(id);
  }

  /**
   * 启动后列出「上一次进程遗留」的可恢复草稿。Rust 侧按进程归属过滤掉
   * 本进程所有窗口正在编辑的活草稿（多窗口共享同一进程 id），前端无需再筛。
   */
  async function loadPendingDrafts(): Promise<void> {
    try {
      pendingDrafts.value = await listRecoveryDrafts();
    } catch (error) {
      console.warn('[recovery-draft] 读取可恢复草稿失败:', normalizeTauriError(error).message);
      pendingDrafts.value = [];
    }
  }

  /** 丢弃一份待恢复草稿（删本地副本并移出列表）。删除失败时保留条目，让用户可重试。 */
  async function discardPendingDraft(id: string): Promise<boolean> {
    if (resolvingDraft) return false;
    resolvingDraft = true;
    try {
      await deleteRecoveryDraft(id);
      pendingDrafts.value = pendingDrafts.value.filter((meta) => meta.id !== id);
      return true;
    } catch (error) {
      console.warn('[recovery-draft] 丢弃草稿失败:', normalizeTauriError(error).message);
      return false;
    } finally {
      resolvingDraft = false;
    }
  }

  /**
   * 恢复一份待恢复草稿到当前窗口：
   * - 当前文档有未保存改动 → 先让用户确认放弃（取消则原样不动）；
   * - 原文件还在 → 挂回原路径、带旧基线哈希，按 Ctrl+S 保存时自动走既有冲突检查；
   * - 原文件已删/移走或本来就是未命名 → 降级成未命名脏文档，点保存走另存为；
   * - 恢复后沿用这份草稿编号作为本会话草稿（保存成功/明确放弃时删的就是它）。
   */
  async function restorePendingDraft(id: string): Promise<boolean> {
    if (resolvingDraft) return false;
    const meta = pendingDrafts.value.find((item) => item.id === id);
    if (!meta) return false;
    resolvingDraft = true;
    try {
      const dirtyCheck = options.isDirty ?? (() => fileStore.currentFile.isDirty);
      const liveContent = () =>
        options.getLiveContent?.() ?? fileStore.currentFile.content;
      const snapshotPath = fileStore.currentFile.path;
      const snapshotContent = liveContent();

      if (dirtyCheck()) {
        const proceed = await confirm('当前文件有未保存的更改，是否放弃更改并恢复？', {
          title: '未保存的更改',
          kind: 'warning',
          okLabel: '放弃并恢复',
          cancelLabel: '取消',
        });
        if (!proceed) return false;
      }

      const draft = await readRecoveryDraft(id);

      let originPath = draft.meta.originPath;
      let diskMtime: number | null = null;
      if (originPath) {
        try {
          diskMtime = await getFileMtime(originPath);
        } catch {
          originPath = null;
        }
      }

      // 装载前做一次快照核对：读草稿 / 弹确认期间用户若又敲了字或切了文档，
      // 直接放弃本次恢复并保留恢复条条目。核对与 setFile 之间**没有 await**，
      // JS 单线程跑完这一整段，用户新输入不可能被静默覆盖。
      if (
        fileStore.currentFile.path !== snapshotPath ||
        liveContent() !== snapshotContent
      ) {
        return false;
      }

      // 同步作废当前会话旧草稿的身份（取消待写定时器 + 代际 +1 让挂起写入失效）；
      // 旧草稿删盘放到装载后异步做，不在 setFile 前插入 await。
      cancelTimer();
      const previousDraftId = draftId;
      generation += 1;
      draftId = null;
      lastWrittenContent = null;
      lastWrittenMetaKey = '';
      lastWriteAt = 0;

      const layout = draft.meta.layout ?? null;
      if (originPath) {
        const lastModified = draft.meta.baseLastModifiedMs ?? diskMtime;
        fileStore.setFile(
          draft.content,
          originPath,
          lastModified,
          layout,
          draft.meta.baseContentHash,
        );
        if (
          draft.meta.displayName &&
          draft.meta.displayName !== fileStore.currentFile.displayName
        ) {
          fileStore.setDisplayName(draft.meta.displayName);
        } else {
          fileStore.markDirty();
        }
      } else {
        fileStore.setFile(draft.content, null, null, layout, null);
        fileStore.setDisplayName(draft.meta.displayName);
      }

      options.onRestored?.();

      // 接管这份草稿：沿用原编号，内容/元信息已与草稿一致 → 下次落盘前不会重复写
      draftId = id;
      lastWrittenContent = draft.content;
      lastWrittenMetaKey = metaKeyOf();
      lastWriteAt = 0;
      pendingDrafts.value = pendingDrafts.value.filter((item) => item.id !== id);

      if (previousDraftId !== null) void deleteDraftSafely(previousDraftId);
      void flushPendingDeletes();
      return true;
    } catch (error) {
      console.warn('[recovery-draft] 恢复草稿失败:', normalizeTauriError(error).message);
      return false;
    } finally {
      resolvingDraft = false;
    }
  }

  watch(
    () => [
      fileStore.currentFile.isDirty,
      fileStore.currentFile.content,
      fileStore.currentFile.path,
      fileStore.currentFile.displayName,
    ] as const,
    ([dirty], [prevDirty]) => {
      if (disposed) return;
      if (!dirty) {
        // 只在「脏→净」跳变或本地仍持有会话草稿时清一次：
        // markSaved / setFile 会连续改多个字段，避免同一拍里对同一草稿反复调用删盘
        if (prevDirty || draftId !== null) void clearDraft();
        return;
      }
      scheduleWrite();
    },
    { flush: 'sync' },
  );

  onUnmounted(() => {
    disposed = true;
    cancelTimer();
  });

  return {
    draftTooLarge,
    pendingDrafts,
    flushDraft,
    clearDraft,
    loadPendingDrafts,
    restorePendingDraft,
    discardPendingDraft,
  };
}
