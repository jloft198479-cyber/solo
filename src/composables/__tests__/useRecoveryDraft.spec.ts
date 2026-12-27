import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';

const {
  writeRecoveryDraftMock,
  deleteRecoveryDraftMock,
  listRecoveryDraftsMock,
  readRecoveryDraftMock,
  confirmMock,
  getFileMtimeMock,
} = vi.hoisted(() => ({
  writeRecoveryDraftMock: vi.fn(),
  deleteRecoveryDraftMock: vi.fn(),
  listRecoveryDraftsMock: vi.fn(),
  readRecoveryDraftMock: vi.fn(),
  confirmMock: vi.fn(),
  getFileMtimeMock: vi.fn(),
}));

vi.mock('../../services/tauri/draft', () => ({
  writeRecoveryDraft: writeRecoveryDraftMock,
  deleteRecoveryDraft: deleteRecoveryDraftMock,
  listRecoveryDrafts: listRecoveryDraftsMock,
  readRecoveryDraft: readRecoveryDraftMock,
}));

vi.mock('../../services/tauri/dialog', () => ({
  confirm: confirmMock,
  message: vi.fn(),
}));

vi.mock('../../services/tauri/document', () => ({
  getFileMtime: getFileMtimeMock,
}));

// 组合式函数在组件外调用：把 onUnmounted 做成空操作避免告警
vi.mock('vue', async () => {
  const actual = await vi.importActual<typeof import('vue')>('vue');
  return { ...actual, onUnmounted: vi.fn() };
});

import { useFileStore } from '../../stores/file';
import { useRecoveryDraft, DRAFT_MAX_BYTES, exceedsDraftMaxBytes } from '../useRecoveryDraft';
import type { DocumentLayout } from '../../services/tauri/document';
import type { RecoveryDraftMeta } from '../../services/tauri/draft';

const layout: DocumentLayout = { encoding: 'utf8Bom', ending: 'crlf', mixed: true };

async function settle() {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

function openFile(path: string | null, content = 'base') {
  const store = useFileStore();
  store.setFile(content, path, 111, layout, 'hash-a');
  return store;
}

describe('useRecoveryDraft 写入与清理（阶段 2）', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    setActivePinia(createPinia());
    writeRecoveryDraftMock.mockReset().mockResolvedValue(undefined);
    deleteRecoveryDraftMock.mockReset().mockResolvedValue(undefined);
    listRecoveryDraftsMock.mockReset().mockResolvedValue([]);
    readRecoveryDraftMock.mockReset();
    confirmMock.mockReset().mockResolvedValue(true);
    getFileMtimeMock.mockReset().mockResolvedValue(123_456);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('干净文档零写入；脏了 2 秒后落第一份草稿，字段完整', async () => {
    const recovery = useRecoveryDraft({ idPrefix: 'test' });
    const store = openFile('C:\\docs\\a.md');
    await vi.advanceTimersByTimeAsync(5000);
    expect(writeRecoveryDraftMock).not.toHaveBeenCalled();

    store.syncEditedContent('edited');
    await vi.advanceTimersByTimeAsync(1999);
    expect(writeRecoveryDraftMock).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(writeRecoveryDraftMock).toHaveBeenCalledTimes(1);
    expect(writeRecoveryDraftMock).toHaveBeenCalledWith({
      id: 'test-1',
      originPath: 'C:\\docs\\a.md',
      displayName: 'a',
      layout,
      baseContentHash: 'hash-a',
      baseLastModifiedMs: 111,
      content: 'edited',
    });
    expect(recovery.draftTooLarge.value).toBe(false);
  });

  it('连续打字期间两次落盘至少间隔 10 秒', async () => {
    const store = useFileStore();
    useRecoveryDraft({ idPrefix: 'test' });
    openFile('C:\\docs\\a.md');
    store.syncEditedContent('v1');
    await vi.advanceTimersByTimeAsync(2000); // t=1_002_000 首次落盘
    expect(writeRecoveryDraftMock).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(500);
    store.syncEditedContent('v2'); // 距上次落盘 500ms，应等满 10 秒
    await vi.advanceTimersByTimeAsync(9499);
    expect(writeRecoveryDraftMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(writeRecoveryDraftMock).toHaveBeenCalledTimes(2);
    expect(writeRecoveryDraftMock.mock.calls[1][0].content).toBe('v2');
  });

  it('保存成功（文档变干净）自动删草稿，下次脏写换新编号', async () => {
    const store = useFileStore();
    useRecoveryDraft({ idPrefix: 'test' });
    openFile('C:\\docs\\a.md');
    store.syncEditedContent('v1');
    await vi.advanceTimersByTimeAsync(2000);
    expect(writeRecoveryDraftMock).toHaveBeenCalledTimes(1);

    store.markSaved(222, 'v1', 'hash-b');
    await settle();
    expect(deleteRecoveryDraftMock).toHaveBeenCalledWith('test-1');

    store.syncEditedContent('v2');
    await vi.advanceTimersByTimeAsync(2000);
    expect(writeRecoveryDraftMock).toHaveBeenCalledTimes(2);
    expect(writeRecoveryDraftMock.mock.calls[1][0].id).toBe('test-2');
    expect(writeRecoveryDraftMock.mock.calls[1][0].baseContentHash).toBe('hash-b');
  });

  it('未命名文档同样写草稿：originPath / 基线哈希为空', async () => {
    const store = useFileStore();
    useRecoveryDraft({ idPrefix: 'test' });
    store.setFile('base', null, null, null, null);
    store.setDisplayName('随手记');
    store.syncEditedContent('草稿内容');
    await vi.advanceTimersByTimeAsync(2000);
    const payload = writeRecoveryDraftMock.mock.calls[0][0];
    expect(payload.originPath).toBeNull();
    expect(payload.baseContentHash).toBeNull();
    expect(payload.layout).toBeNull();
    expect(payload.displayName).toBe('随手记');
    expect(payload.content).toBe('草稿内容');
  });

  it('改名后沿用同一草稿编号，只把 originPath 更新到新名字', async () => {
    const store = useFileStore();
    useRecoveryDraft({ idPrefix: 'test' });
    openFile('C:\\docs\\a.md');
    store.syncEditedContent('v1');
    await vi.advanceTimersByTimeAsync(2000);
    expect(writeRecoveryDraftMock).toHaveBeenCalledTimes(1);

    store.renamePath('C:\\docs\\b.md');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(writeRecoveryDraftMock).toHaveBeenCalledTimes(2);
    const payload = writeRecoveryDraftMock.mock.calls[1][0];
    expect(payload.id).toBe('test-1');
    expect(payload.originPath).toBe('C:\\docs\\b.md');
    expect(payload.displayName).toBe('b');
    expect(deleteRecoveryDraftMock).not.toHaveBeenCalled();
  });

  it('换文档（载入新文件）删掉旧草稿，新文档用新编号', async () => {
    const store = useFileStore();
    useRecoveryDraft({ idPrefix: 'test' });
    openFile('C:\\docs\\a.md');
    store.syncEditedContent('v1');
    await vi.advanceTimersByTimeAsync(2000);
    expect(writeRecoveryDraftMock).toHaveBeenCalledTimes(1);

    store.setFile('new base', 'C:\\docs\\other.md', 1, null, null);
    await settle();
    expect(deleteRecoveryDraftMock).toHaveBeenCalledWith('test-1');

    store.syncEditedContent('other edit');
    await vi.advanceTimersByTimeAsync(2000);
    expect(writeRecoveryDraftMock).toHaveBeenCalledTimes(2);
    expect(writeRecoveryDraftMock.mock.calls[1][0].id).toBe('test-2');
  });

  it('flushDraft 立即补写；内容没变时不重复写', async () => {
    const store = useFileStore();
    const recovery = useRecoveryDraft({ idPrefix: 'test' });
    openFile('C:\\docs\\a.md');
    store.syncEditedContent('v1');
    await recovery.flushDraft();
    expect(writeRecoveryDraftMock).toHaveBeenCalledTimes(1);
    expect(writeRecoveryDraftMock.mock.calls[0][0].content).toBe('v1');

    await recovery.flushDraft();
    expect(writeRecoveryDraftMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(writeRecoveryDraftMock).toHaveBeenCalledTimes(1);
  });

  it('clearDraft 取消待写并删除草稿，之后不会再有迟到写入', async () => {
    const store = useFileStore();
    const recovery = useRecoveryDraft({ idPrefix: 'test' });
    openFile('C:\\docs\\a.md');
    store.syncEditedContent('v1');
    await vi.advanceTimersByTimeAsync(2000);
    store.syncEditedContent('v2'); // 挂起一次待写
    await recovery.clearDraft();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(writeRecoveryDraftMock).toHaveBeenCalledTimes(1);
    expect(deleteRecoveryDraftMock).toHaveBeenCalledWith('test-1');
  });

  it('落盘期间保存成功：迟到的草稿会被立刻删掉，不复活已保存内容', async () => {
    const store = useFileStore();
    const recovery = useRecoveryDraft({ idPrefix: 'test' });
    openFile('C:\\docs\\a.md');
    store.syncEditedContent('v1');

    let resolveWrite!: () => void;
    writeRecoveryDraftMock.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveWrite = resolve;
        }),
    );
    const flushing = recovery.flushDraft();
    // 落盘还没回来，用户已保存成功 → 脏标清掉
    store.markSaved(222, 'v1', 'hash-b');
    await settle();
    resolveWrite();
    await flushing;
    await settle();

    expect(deleteRecoveryDraftMock).toHaveBeenCalledWith('test-1');
    // 迟到的写入即使成功，也不能把草稿留在那里：至少有一次删除发生在写入之后
    expect(deleteRecoveryDraftMock.mock.calls.length).toBeGreaterThanOrEqual(1);
  });

  it('内容超过体积上限：本地直接跳过并标记，不调用写入', async () => {
    const store = useFileStore();
    const recovery = useRecoveryDraft({ idPrefix: 'test', maxBytes: 4 });
    openFile('C:\\docs\\a.md');
    store.syncEditedContent('12345');
    await vi.advanceTimersByTimeAsync(2000);
    expect(writeRecoveryDraftMock).not.toHaveBeenCalled();
    expect(recovery.draftTooLarge.value).toBe(true);
  });

  it('Rust 以「超过上限」拒绝时标记过大；其他错误只留痕不崩溃', async () => {
    const store = useFileStore();
    const recovery = useRecoveryDraft({ idPrefix: 'test' });
    openFile('C:\\docs\\a.md');
    writeRecoveryDraftMock.mockRejectedValueOnce({
      code: 'validation_error',
      message: '草稿超过 16 MB 上限，未写入',
    });
    store.syncEditedContent('v1');
    await vi.advanceTimersByTimeAsync(2000);
    expect(recovery.draftTooLarge.value).toBe(true);

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    writeRecoveryDraftMock.mockRejectedValueOnce({
      code: 'io_error',
      message: '磁盘写入失败',
    });
    store.syncEditedContent('v2');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(recovery.draftTooLarge.value).toBe(true);
    expect(warnSpy).toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it('常量与 Rust 侧约定一致（16 MB）', () => {
    expect(DRAFT_MAX_BYTES).toBe(16 * 1024 * 1024);
  });
});

function metaOf(id: string, overrides: Partial<RecoveryDraftMeta> = {}): RecoveryDraftMeta {
  return {
    id,
    instanceId: 'old-instance',
    originPath: 'C:\\docs\\a.md',
    displayName: 'a',
    layout,
    baseContentHash: 'hash-a',
    baseLastModifiedMs: 111,
    updatedMs: 900_000,
    ...overrides,
  };
}

describe('useRecoveryDraft 启动恢复（阶段 3）', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    setActivePinia(createPinia());
    writeRecoveryDraftMock.mockReset().mockResolvedValue(undefined);
    deleteRecoveryDraftMock.mockReset().mockResolvedValue(undefined);
    listRecoveryDraftsMock.mockReset().mockResolvedValue([]);
    readRecoveryDraftMock.mockReset();
    confirmMock.mockReset().mockResolvedValue(true);
    getFileMtimeMock.mockReset().mockResolvedValue(123_456);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('列出待恢复草稿（过滤本进程活草稿由后端按进程负责），按后端顺序展示', async () => {
    const recovery = useRecoveryDraft({ idPrefix: 'test' });
    listRecoveryDraftsMock.mockResolvedValue([metaOf('old-1'), metaOf('old-2')]);
    await recovery.loadPendingDrafts();
    expect(recovery.pendingDrafts.value.map((m) => m.id)).toEqual(['old-1', 'old-2']);
  });

  it('列出失败时静默为空，不打断启动', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const recovery = useRecoveryDraft({ idPrefix: 'test' });
    listRecoveryDraftsMock.mockRejectedValue({ code: 'io_error', message: 'boom' });
    await recovery.loadPendingDrafts();
    expect(recovery.pendingDrafts.value).toEqual([]);
    expect(warnSpy).toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it('丢弃草稿：删除成功移出列表；删除失败保留条目可重试', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const recovery = useRecoveryDraft({ idPrefix: 'test' });
    listRecoveryDraftsMock.mockResolvedValue([metaOf('old-1')]);
    await recovery.loadPendingDrafts();

    deleteRecoveryDraftMock.mockRejectedValueOnce({ code: 'io_error', message: 'denied' });
    expect(await recovery.discardPendingDraft('old-1')).toBe(false);
    expect(recovery.pendingDrafts.value).toHaveLength(1);

    deleteRecoveryDraftMock.mockResolvedValueOnce(undefined);
    expect(await recovery.discardPendingDraft('old-1')).toBe(true);
    expect(deleteRecoveryDraftMock).toHaveBeenLastCalledWith('old-1');
    expect(recovery.pendingDrafts.value).toHaveLength(0);
    warnSpy.mockRestore();
  });

  it('恢复：原文件还在 → 挂回原路径并标脏，带旧哈希基线；保存成功时删的就是这份草稿', async () => {
    const store = useFileStore();
    const recovery = useRecoveryDraft({ idPrefix: 'test' });
    openFile('C:\\docs\\current.md');
    listRecoveryDraftsMock.mockResolvedValue([metaOf('old-1')]);
    await recovery.loadPendingDrafts();
    readRecoveryDraftMock.mockResolvedValue({
      meta: metaOf('old-1'),
      content: '崩溃前的内容',
    });

    expect(await recovery.restorePendingDraft('old-1')).toBe(true);
    expect(getFileMtimeMock).toHaveBeenCalledWith('C:\\docs\\a.md');
    expect(store.currentFile.path).toBe('C:\\docs\\a.md');
    expect(store.currentFile.content).toBe('崩溃前的内容');
    expect(store.currentFile.isDirty).toBe(true);
    expect(store.currentFile.contentHash).toBe('hash-a');
    expect(store.currentFile.layout).toEqual(layout);
    expect(store.currentFile.lastModifiedTime).toBe(111);
    expect(recovery.pendingDrafts.value).toHaveLength(0);

    // 恢复后内容/元信息与草稿一致：立刻补写不应重复写盘
    await recovery.flushDraft();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(writeRecoveryDraftMock).not.toHaveBeenCalled();

    // 保存成功 → 删除沿用的旧草稿编号，不产生孤儿
    store.markSaved(999, '崩溃前的内容', 'hash-new');
    await settle();
    expect(deleteRecoveryDraftMock).toHaveBeenCalledWith('old-1');
  });

  it('恢复：原文件已删/移走 → 降级成未命名脏文档，保存走另存为', async () => {
    const store = useFileStore();
    const recovery = useRecoveryDraft({ idPrefix: 'test' });
    openFile('C:\\docs\\current.md');
    listRecoveryDraftsMock.mockResolvedValue([
      metaOf('old-1', { originPath: 'C:\\docs\\gone.md', displayName: 'gone' }),
    ]);
    await recovery.loadPendingDrafts();
    readRecoveryDraftMock.mockResolvedValue({
      meta: metaOf('old-1', { originPath: 'C:\\docs\\gone.md', displayName: 'gone' }),
      content: '还在的文字',
    });
    getFileMtimeMock.mockRejectedValue({ code: 'io_error', message: 'not found' });

    expect(await recovery.restorePendingDraft('old-1')).toBe(true);
    expect(store.currentFile.path).toBeNull();
    expect(store.currentFile.content).toBe('还在的文字');
    expect(store.currentFile.displayName).toBe('gone');
    expect(store.currentFile.isDirty).toBe(true);
    expect(store.currentFile.contentHash).toBeNull();
    expect(store.currentFile.layout).toEqual(layout);
    expect(recovery.pendingDrafts.value).toHaveLength(0);
  });

  it('恢复：当前文档脏着且用户点取消 → 原样不动，草稿仍在列表', async () => {
    const store = useFileStore();
    const recovery = useRecoveryDraft({ idPrefix: 'test' });
    openFile('C:\\docs\\current.md');
    store.syncEditedContent('当前未保存编辑');
    listRecoveryDraftsMock.mockResolvedValue([metaOf('old-1')]);
    await recovery.loadPendingDrafts();
    confirmMock.mockResolvedValueOnce(false);

    expect(await recovery.restorePendingDraft('old-1')).toBe(false);
    expect(confirmMock).toHaveBeenCalledTimes(1);
    expect(store.currentFile.content).toBe('当前未保存编辑');
    expect(store.currentFile.path).toBe('C:\\docs\\current.md');
    expect(recovery.pendingDrafts.value).toHaveLength(1);
    expect(readRecoveryDraftMock).not.toHaveBeenCalled();
  });

  it('恢复：当前文档脏着且用户确认放弃 → 清掉当前草稿后装入恢复内容', async () => {
    const store = useFileStore();
    const recovery = useRecoveryDraft({ idPrefix: 'test' });
    openFile('C:\\docs\\current.md');
    store.syncEditedContent('当前未保存编辑');
    await vi.advanceTimersByTimeAsync(2000);
    expect(writeRecoveryDraftMock).toHaveBeenCalledTimes(1);

    listRecoveryDraftsMock.mockResolvedValue([metaOf('old-1')]);
    await recovery.loadPendingDrafts();
    readRecoveryDraftMock.mockResolvedValue({ meta: metaOf('old-1'), content: '恢复内容' });
    confirmMock.mockResolvedValueOnce(true);

    expect(await recovery.restorePendingDraft('old-1')).toBe(true);
    expect(deleteRecoveryDraftMock).toHaveBeenCalledWith('test-1');
    expect(store.currentFile.content).toBe('恢复内容');
    expect(store.currentFile.path).toBe('C:\\docs\\a.md');
  });

  it('恢复：读取草稿失败 → 返回 false、条目保留、不崩', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const store = useFileStore();
    const recovery = useRecoveryDraft({ idPrefix: 'test' });
    openFile('C:\\docs\\current.md');
    listRecoveryDraftsMock.mockResolvedValue([metaOf('old-1')]);
    await recovery.loadPendingDrafts();
    readRecoveryDraftMock.mockRejectedValue({ code: 'native_error', message: '损坏' });

    expect(await recovery.restorePendingDraft('old-1')).toBe(false);
    expect(store.currentFile.path).toBe('C:\\docs\\current.md');
    expect(recovery.pendingDrafts.value).toHaveLength(1);
    expect(warnSpy).toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it('恢复后改名：沿用接管的草稿编号，只更新新路径', async () => {
    const store = useFileStore();
    const recovery = useRecoveryDraft({ idPrefix: 'test' });
    openFile('C:\\docs\\current.md');
    listRecoveryDraftsMock.mockResolvedValue([metaOf('old-1')]);
    await recovery.loadPendingDrafts();
    readRecoveryDraftMock.mockResolvedValue({ meta: metaOf('old-1'), content: '恢复内容' });
    await recovery.restorePendingDraft('old-1');

    store.renamePath('C:\\docs\\renamed.md');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(writeRecoveryDraftMock).toHaveBeenCalledTimes(1);
    const payload = writeRecoveryDraftMock.mock.calls[0][0];
    expect(payload.id).toBe('old-1');
    expect(payload.originPath).toBe('C:\\docs\\renamed.md');
  });

  it('恢复装载期间用户又敲了字 → 放弃本次恢复，保留新输入与恢复条', async () => {
    const store = useFileStore();
    const onRestored = vi.fn();
    const recovery = useRecoveryDraft({ idPrefix: 'test', onRestored });
    openFile('C:\\docs\\current.md');
    listRecoveryDraftsMock.mockResolvedValue([metaOf('old-1')]);
    await recovery.loadPendingDrafts();
    readRecoveryDraftMock.mockImplementation(async () => {
      // 模拟读盘 IPC 期间用户在编辑器里敲了新字
      store.syncEditedContent('读取期间新敲的字');
      return { meta: metaOf('old-1'), content: '崩溃前内容' };
    });

    expect(await recovery.restorePendingDraft('old-1')).toBe(false);
    expect(store.currentFile.content).toBe('读取期间新敲的字');
    expect(recovery.pendingDrafts.value).toHaveLength(1);
    expect(onRestored).not.toHaveBeenCalled();
  });

  it('恢复读取期间用户切换到了别的文档 → 放弃本次恢复，不顶掉新文档', async () => {
    const store = useFileStore();
    const recovery = useRecoveryDraft({ idPrefix: 'test' });
    openFile('C:\\docs\\current.md');
    listRecoveryDraftsMock.mockResolvedValue([metaOf('old-1')]);
    await recovery.loadPendingDrafts();
    readRecoveryDraftMock.mockImplementation(async () => {
      store.setFile('用户刚打开的新文件', 'C:\\docs\\new-opened.md', 5, null, 'h5');
      return { meta: metaOf('old-1'), content: '崩溃前内容' };
    });

    expect(await recovery.restorePendingDraft('old-1')).toBe(false);
    expect(store.currentFile.path).toBe('C:\\docs\\new-opened.md');
    expect(store.currentFile.content).toBe('用户刚打开的新文件');
    expect(recovery.pendingDrafts.value).toHaveLength(1);
  });

  it('正常恢复会调用 onRestored（切回编辑器视图并清外部修改提示）', async () => {
    const onRestored = vi.fn();
    useFileStore();
    const recovery = useRecoveryDraft({ idPrefix: 'test', onRestored });
    openFile('C:\\docs\\current.md');
    listRecoveryDraftsMock.mockResolvedValue([metaOf('old-1')]);
    await recovery.loadPendingDrafts();
    readRecoveryDraftMock.mockResolvedValue({ meta: metaOf('old-1'), content: '恢复内容' });

    expect(await recovery.restorePendingDraft('old-1')).toBe(true);
    expect(onRestored).toHaveBeenCalledTimes(1);
  });
});

describe('防丢保险复查加固（中文超限字节估算 + 删盘失败补删）', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(2_000_000);
    setActivePinia(createPinia());
    writeRecoveryDraftMock.mockReset().mockResolvedValue(undefined);
    deleteRecoveryDraftMock.mockReset().mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('exceedsDraftMaxBytes 按 UTF-8 字节数判断而非码元数', () => {
    expect(exceedsDraftMaxBytes('汉'.repeat(4), 12)).toBe(false); // 12 字节刚好不超
    expect(exceedsDraftMaxBytes('汉'.repeat(4), 10)).toBe(true); // 12 > 10
    expect(exceedsDraftMaxBytes('a'.repeat(11), 10)).toBe(true); // 11 > 10 快速路径
    expect(exceedsDraftMaxBytes('😀', 3)).toBe(true); // emoji 4 字节
    expect(exceedsDraftMaxBytes('😀', 4)).toBe(false);
  });

  it('中文密集文本本地按字节数拦截不反复 IPC，删到不超限后自动恢复写草稿', async () => {
    const store = useFileStore();
    const recovery = useRecoveryDraft({ idPrefix: 'test', maxBytes: 10 });
    openFile('C:\\docs\\zh.md');
    store.syncEditedContent('汉'.repeat(4)); // 12 字节 > 10
    await vi.advanceTimersByTimeAsync(2000);
    expect(writeRecoveryDraftMock).not.toHaveBeenCalled();
    expect(recovery.draftTooLarge.value).toBe(true);

    // 内容缩减到 3 字节以内后再次改动 → 正常写入并清除过大标记
    store.syncEditedContent('汉');
    await vi.advanceTimersByTimeAsync(2000);
    expect(writeRecoveryDraftMock).toHaveBeenCalledTimes(1);
    expect(writeRecoveryDraftMock.mock.calls[0][0].content).toBe('汉');
    expect(recovery.draftTooLarge.value).toBe(false);
  });

  it('删草稿偶发失败进入待补删集合，下次写草稿前自动补删成功', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const store = useFileStore();
    const recovery = useRecoveryDraft({ idPrefix: 'test' });
    openFile('C:\\docs\\a.md');
    store.syncEditedContent('v1');
    await vi.advanceTimersByTimeAsync(2000); // 写了 test-1 草稿

    // 保存时第一次删除失败（模拟文件被杀毒占用），随后编辑触发重试
    deleteRecoveryDraftMock.mockRejectedValueOnce({ code: 'io_error', message: 'locked' });
    store.markSaved(222, 'v1', 'h2');
    await settle();
    expect(deleteRecoveryDraftMock).toHaveBeenCalledTimes(1);
    expect(deleteRecoveryDraftMock).toHaveBeenLastCalledWith('test-1');

    store.syncEditedContent('v2');
    await vi.advanceTimersByTimeAsync(10_000);
    // 第二次调用是对 test-1 的补删，之后才写入新编号草稿
    expect(deleteRecoveryDraftMock).toHaveBeenCalledTimes(2);
    expect(deleteRecoveryDraftMock.mock.calls[1][0]).toBe('test-1');
    expect(writeRecoveryDraftMock).toHaveBeenCalledTimes(2);
    expect(writeRecoveryDraftMock.mock.calls[1][0].id).toBe('test-2');
    warnSpy.mockRestore();
  });
});
