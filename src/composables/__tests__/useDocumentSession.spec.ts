import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_DISPLAY_NAME } from '../../stores/file';
import { stripDocumentExtension } from '../../utils/documentPath';
import type {
  DocumentLayout,
  DocumentOpenResult,
  DocumentSaveResult,
} from '../../services/tauri/document';
import {
  documentTier,
  setDocumentTier,
  HEAVY_DOC_CHARS,
  EXTREME_DOC_CHARS,
} from '../../components/Editor/document-scale';

const openMock = vi.fn();
const saveMock = vi.fn();
const confirmMock = vi.fn();
const messageMock = vi.fn();
const openDocumentMock = vi.fn();
const saveDocumentMock = vi.fn();
const renameFileMock = vi.fn();
const syncWikilinksMock = vi.fn();
const getFileMtimeMock = vi.fn();
const emitFileRenamedMock = vi.fn();
const listenFileRenamedMock = vi.fn();

interface MockFileState {
  path: string | null;
  content: string;
  isDirty: boolean;
  lastModifiedTime: number | null;
  contentHash?: string | null;
  displayName: string;
  originalBaseName: string;
  layout?: DocumentLayout | null;
}

const fileStoreState = {
  currentFile: {
    path: null,
    content: '',
    isDirty: false,
    lastModifiedTime: null,
    contentHash: null,
    displayName: DEFAULT_DISPLAY_NAME,
    /** 从 path 提取的原始文件名基础名（去扩展名），用于判定“标题是否被改过” */
    originalBaseName: DEFAULT_DISPLAY_NAME,
    layout: null,
  } as MockFileState,
  setLoading: vi.fn(),
  setFile: vi.fn(
    (
      content: string,
      path: string | null,
      lastModifiedTime: number | null,
      layout: DocumentLayout | null = null,
      contentHash: string | null = null,
    ) => {
      const originalBaseName = path
        ? stripDocumentExtension(path.split(/[/\\]/).pop() || DEFAULT_DISPLAY_NAME)
        : DEFAULT_DISPLAY_NAME;
      fileStoreState.currentFile = {
        path,
        content,
        isDirty: false,
        lastModifiedTime,
        contentHash,
        displayName: originalBaseName,
        originalBaseName,
        layout,
      };
    },
  ),
  adoptSavedPath: vi.fn(
    (path: string, lastModifiedTime: number | null, layout: DocumentLayout | null, contentHash: string | null = null) => {
      const baseName = path
        ? stripDocumentExtension(path.split(/[/\\]/).pop() || DEFAULT_DISPLAY_NAME)
        : DEFAULT_DISPLAY_NAME;
      fileStoreState.currentFile.path = path;
      fileStoreState.currentFile.displayName = baseName;
      fileStoreState.currentFile.originalBaseName = baseName;
      fileStoreState.currentFile.lastModifiedTime = lastModifiedTime;
      fileStoreState.currentFile.contentHash = contentHash;
      fileStoreState.currentFile.layout = layout;
    },
  ),
  markSaved: vi.fn((lastModifiedTime: number | null, content?: string, contentHash?: string | null) => {
    if (content !== undefined) {
      fileStoreState.currentFile.content = content;
    }
    fileStoreState.currentFile.isDirty = false;
    fileStoreState.currentFile.lastModifiedTime = lastModifiedTime;
    if (contentHash !== undefined) fileStoreState.currentFile.contentHash = contentHash;
  }),
  /**
   * 默认桩「永远不相等且不动脏态」，仅供不关心脏态的用例通过。
   * 脏态判定相关的用例必须调 `withFaithfulSyncEditedContent()` 换成忠实语义版
   * （真实实现见 stores/file.ts，stores/__tests__/file.spec.ts 覆盖）。
   */
  syncEditedContent: vi.fn((_content: string): boolean => false),
  renamePath: vi.fn((newPath: string) => {
    const baseName = newPath
        ? stripDocumentExtension(newPath.split(/[/\\]/).pop() || DEFAULT_DISPLAY_NAME)
        : DEFAULT_DISPLAY_NAME;
    fileStoreState.currentFile.path = newPath;
    fileStoreState.currentFile.displayName = baseName;
    fileStoreState.currentFile.originalBaseName = baseName;
  }),
  setDisplayName: vi.fn((name: string) => {
    fileStoreState.currentFile.displayName = name.trim() || DEFAULT_DISPLAY_NAME;
  }),
  syncLastModifiedTime: vi.fn((lastModifiedTime: number | null) => {
    fileStoreState.currentFile.lastModifiedTime = lastModifiedTime;
  }),
  reset: vi.fn(),
};

const settingsStoreState = {
  settings: {
    autoSave: false,
    autoSaveInterval: 30,
  },
};

vi.mock('../../services/tauri/dialog', () => ({
  open: openMock,
  save: saveMock,
  confirm: confirmMock,
  message: messageMock,
}));

vi.mock('../../services/tauri/document', () => ({
  openDocument: openDocumentMock,
  saveDocument: saveDocumentMock,
  renameFile: renameFileMock,
  syncWikilinksOnRename: syncWikilinksMock,
  getFileMtime: getFileMtimeMock,
}));

vi.mock('../../services/tauri/events', () => ({
  emitWikilinksSynced: vi.fn().mockResolvedValue(undefined),
  listenWikilinksSynced: vi.fn().mockResolvedValue(() => {}),
  emitFileRenamed: emitFileRenamedMock,
  listenFileRenamed: listenFileRenamedMock,
}));

vi.mock('../../stores/file', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../stores/file')>();
  return {
    ...actual,
    useFileStore: () => fileStoreState,
  };
});

vi.mock('../../stores/settings', () => ({
  useSettingsStore: () => settingsStoreState,
}));

vi.mock('vue', async () => {
  const actual = await vi.importActual<typeof import('vue')>('vue');
  return {
    ...actual,
    onUnmounted: vi.fn(),
  };
});

type FileRenamedHandler = (payload: { oldPath: string; newPath: string }) => void;
let capturedFileRenamedHandler: FileRenamedHandler | null = null;

describe('useDocumentSession', () => {
  beforeEach(() => {
    openMock.mockReset();
    saveMock.mockReset();
    confirmMock.mockReset();
    messageMock.mockReset();
    openDocumentMock.mockReset();
    saveDocumentMock.mockReset();
    renameFileMock.mockReset();
    syncWikilinksMock.mockReset();
    getFileMtimeMock.mockReset();
    getFileMtimeMock.mockResolvedValue(2000);
    emitFileRenamedMock.mockReset();
    emitFileRenamedMock.mockResolvedValue(undefined);
    listenFileRenamedMock.mockReset();
    capturedFileRenamedHandler = null;
    listenFileRenamedMock.mockImplementation((handler: FileRenamedHandler) => {
      capturedFileRenamedHandler = handler;
      return Promise.resolve(() => {});
    });
    // 默认：改名同步预览返回空（无文档链到旧名）→ 前端同步链路安全早退，不影响其它用例
    syncWikilinksMock.mockResolvedValue([]);
    fileStoreState.currentFile = {
      path: null,
      content: '',
      isDirty: false,
      lastModifiedTime: null,
      contentHash: null,
      displayName: DEFAULT_DISPLAY_NAME,
      originalBaseName: DEFAULT_DISPLAY_NAME,
      layout: null,
    };
    fileStoreState.setLoading.mockReset();
    fileStoreState.setFile.mockClear();
    fileStoreState.adoptSavedPath.mockClear();
    fileStoreState.markSaved.mockClear();
    fileStoreState.renamePath.mockClear();
    fileStoreState.setDisplayName.mockClear();
    fileStoreState.syncLastModifiedTime.mockClear();
    fileStoreState.reset.mockClear();
    // 忠实语义版只在其用例内需要，每个用例开头复位回默认桩，防跨用例泄漏
    fileStoreState.syncEditedContent.mockImplementation(() => false);
  });

  it('loads document content and mtime together', async () => {
    openDocumentMock.mockResolvedValue({
      path: '/tmp/demo.md',
      content: '# title',
      lastModifiedMs: 123,
      contentHash: 'open-hash',
      // W1：打开即带回排版习惯，随 setFile 落到 store，保存时原样传回
      layout: { encoding: 'utf8', ending: 'crlf', mixed: false },
    });

    const { useDocumentSession } = await import('../useDocumentSession');
    const session = useDocumentSession({
      resetViewMode: vi.fn(),
    });

    await expect(session.loadDocumentFromPath('/tmp/demo.md')).resolves.toBe(true);
    expect(fileStoreState.setLoading).toHaveBeenNthCalledWith(1, true);
    expect(fileStoreState.setLoading).toHaveBeenLastCalledWith(false);
    expect(fileStoreState.setFile).toHaveBeenCalledWith('# title', '/tmp/demo.md', 123, {
      encoding: 'utf8',
      ending: 'crlf',
      mixed: false,
    }, 'open-hash');
  });

  it('打开等待期间当前文档变脏时，不用加载结果覆盖新输入（F-01）', async () => {
    fileStoreState.currentFile = {
      path: '/tmp/a.md',
      content: 'A',
      isDirty: false,
      lastModifiedTime: 1000,
      displayName: 'a',
      originalBaseName: 'a',
    };
    let resolveOpen!: (value: DocumentOpenResult) => void;
    openDocumentMock.mockReturnValueOnce(
      new Promise<DocumentOpenResult>((resolve) => {
        resolveOpen = resolve;
      }),
    );
    let editorText = 'A';
    withFaithfulSyncEditedContent();

    const { useDocumentSession } = await import('../useDocumentSession');
    const session = useDocumentSession({
      resetViewMode: vi.fn(),
      getContent: () => editorText,
      isSyncedWithStore: () => false,
    });

    const opening = session.openDocumentWithPrompt('/tmp/b.md');
    await vi.waitFor(() => expect(openDocumentMock).toHaveBeenCalledWith('/tmp/b.md'));
    editorText = 'A＋等待期间输入';
    fileStoreState.syncEditedContent(editorText);
    resolveOpen({
      path: '/tmp/b.md',
      content: 'B',
      lastModifiedMs: 2000,
      contentHash: 'open-hash',
      layout: { encoding: 'utf8', ending: 'lf', mixed: false },
    });

    await expect(opening).resolves.toBe(false);
    expect(fileStoreState.setFile).not.toHaveBeenCalled();
    expect(fileStoreState.currentFile.path).toBe('/tmp/a.md');
    expect(fileStoreState.currentFile.content).toBe(editorText);
    expect(fileStoreState.currentFile.isDirty).toBe(true);
  });

  it('已有未保存修改但选择放弃后，仍能正常打开另一篇（F-01）', async () => {
    fileStoreState.currentFile = {
      path: '/tmp/a.md',
      content: 'A 的未保存修改',
      isDirty: true,
      lastModifiedTime: 1000,
      displayName: 'a',
      originalBaseName: 'a',
    };
    confirmMock.mockResolvedValueOnce(true);
    openDocumentMock.mockResolvedValueOnce({
      path: '/tmp/b.md',
      content: 'B',
      lastModifiedMs: 2000,
      contentHash: 'open-hash',
      layout: { encoding: 'utf8', ending: 'lf', mixed: false },
    });

    const { useDocumentSession } = await import('../useDocumentSession');
    const session = useDocumentSession({
      resetViewMode: vi.fn(),
      getContent: () => 'A 的未保存修改',
      isSyncedWithStore: () => true,
    });

    await expect(session.openDocumentWithPrompt('/tmp/b.md')).resolves.toBe(true);
    expect(fileStoreState.currentFile.path).toBe('/tmp/b.md');
    expect(fileStoreState.currentFile.content).toBe('B');
    expect(fileStoreState.currentFile.isDirty).toBe(false);
  });

  it('打开等待期间编辑并已保存时，也不用加载结果覆盖当前文档（F-01）', async () => {
    fileStoreState.currentFile = {
      path: '/tmp/a.md',
      content: 'A',
      isDirty: false,
      lastModifiedTime: 1000,
      displayName: 'a',
      originalBaseName: 'a',
    };
    let resolveOpen!: (value: DocumentOpenResult) => void;
    openDocumentMock.mockReturnValueOnce(
      new Promise<DocumentOpenResult>((resolve) => {
        resolveOpen = resolve;
      }),
    );
    let editorText = 'A';

    const { useDocumentSession } = await import('../useDocumentSession');
    const session = useDocumentSession({
      resetViewMode: vi.fn(),
      getContent: () => editorText,
      isSyncedWithStore: () => true,
    });

    const opening = session.openDocumentWithPrompt('/tmp/b.md');
    await vi.waitFor(() => expect(openDocumentMock).toHaveBeenCalledWith('/tmp/b.md'));
    editorText = 'A 的新编辑';
    fileStoreState.currentFile.content = editorText;
    fileStoreState.currentFile.isDirty = false;
    resolveOpen({
      path: '/tmp/b.md',
      content: 'B',
      lastModifiedMs: 2000,
      contentHash: 'open-hash',
      layout: { encoding: 'utf8', ending: 'lf', mixed: false },
    });

    await expect(opening).resolves.toBe(false);
    expect(fileStoreState.setFile).not.toHaveBeenCalled();
    expect(fileStoreState.currentFile.path).toBe('/tmp/a.md');
    expect(fileStoreState.currentFile.content).toBe(editorText);
  });

  it('未修改时不写盘：Ctrl+S 不再把 CRLF 文件静默改成 LF（M-03 回归锁）', async () => {
    fileStoreState.currentFile = {
      path: '/tmp/demo.md',
      content: 'a\r\nb\r\n',
      isDirty: false,
      lastModifiedTime: 1000,
      displayName: 'demo',
      originalBaseName: 'demo',
    };

    const { useDocumentSession } = await import('../useDocumentSession');
    const session = useDocumentSession({ resetViewMode: vi.fn() });

    await expect(session.saveCurrentDocument('manual')).resolves.toBe(true);
    expect(saveDocumentMock).not.toHaveBeenCalled();
  });

  /**
   * ⚠️ 上面那条是**弱锁**（2026-11-22 阶段 0 发现）：它既没给 `getContent` 也没给
   * `isSyncedWithStore` ⇒ `evaluateDirtyFromEditor` 走 `live == null` 分支直接返回
   * `isDirty`。短路成立的原因是「拿不到编辑器内容」，不是「基线与编辑器一致」——
   * 把基线换回磁盘原文它照样绿。留作历史留痕，不删。
   *
   * 下面两条才是承重的：显式给 `getContent`（模拟编辑器实时序列化）+ 故意关掉
   * `isSyncedWithStore` 快路径，逼它走真实的内容比对。
   */
  it('承重版：基线=序列化产物时，代际未锚定也不写盘（CRLF 文件不被归一）', async () => {
    // CRLF 文件 '# a\r\n\r\nb\r\n' 经 parser 后的产物（映射由 eol-fidelity.spec.ts 钉住）
    const baseline = '# a\n\nb\n';
    fileStoreState.currentFile = {
      path: '/tmp/demo.md',
      content: baseline,
      isDirty: false,
      lastModifiedTime: 1000,
      displayName: 'demo',
      originalBaseName: 'demo',
    };
    withFaithfulSyncEditedContent();

    const { useDocumentSession } = await import('../useDocumentSession');
    const session = useDocumentSession({
      resetViewMode: vi.fn(),
      getContent: () => baseline, // 编辑器实时序列化 == 基线
      isSyncedWithStore: () => false, // 关掉快路径，逼出内容比对
    });

    await expect(session.saveCurrentDocument('manual')).resolves.toBe(true);
    expect(saveDocumentMock).not.toHaveBeenCalled();
  });

  it('反证：基线存磁盘原文（CRLF）时同一短路失效 → 判脏并落盘（= 归一事故现场）', async () => {
    // 证明上一条不是空转：只要基线是原文，CRLF 文件光按一次保存就被全文重写。
    // 这也正是 W1 必须单独记录 layout、而不是「靠不回写换行」的根本原因。
    const diskText = '# a\r\n\r\nb\r\n';
    const live = '# a\n\nb\n';
    fileStoreState.currentFile = {
      path: '/tmp/demo.md',
      content: diskText,
      isDirty: false,
      lastModifiedTime: 1000,
      displayName: 'demo',
      originalBaseName: 'demo',
    };
    withFaithfulSyncEditedContent();
    saveDocumentMock.mockResolvedValueOnce({ path: '/tmp/demo.md', lastModifiedMs: 2000, contentHash: 'saved-hash' });

    const { useDocumentSession } = await import('../useDocumentSession');
    const session = useDocumentSession({
      resetViewMode: vi.fn(),
      getContent: () => live,
      isSyncedWithStore: () => false,
    });

    await expect(session.saveCurrentDocument('manual')).resolves.toBe(true);
    expect(saveDocumentMock).toHaveBeenCalledTimes(1);
    // 写下去的是 LF 全文，原文的 \r 一个都不剩
    expect(saveDocumentMock.mock.calls[0][1]).not.toContain('\r');
  });

  it('有未保存修改时 Ctrl+S 仍然写盘（门控不误伤正常保存）', async () => {
    fileStoreState.currentFile = {
      path: '/tmp/demo.md',
      content: 'draft',
      isDirty: true,
      lastModifiedTime: 1000,
      displayName: 'demo',
      originalBaseName: 'demo',
    };
    saveDocumentMock.mockResolvedValueOnce({ path: '/tmp/demo.md', lastModifiedMs: 1500, contentHash: 'saved-hash' });

    const { useDocumentSession } = await import('../useDocumentSession');
    const session = useDocumentSession({ resetViewMode: vi.fn() });

    await expect(session.saveCurrentDocument('manual')).resolves.toBe(true);
    expect(saveDocumentMock).toHaveBeenCalledTimes(1);
  });

  /**
   * 数据安全线复现锁（见 docs/REVIEW-2026-10-10-数据安全线复审-二次核实.md P1-①/②）。
   * 这两条改的是「脏态判定」，桩版 syncEditedContent 不会推进基线，必须换成语义
   * 比对真身，否则断言的是测试自己的假设。
   */
  function withFaithfulSyncEditedContent() {
    fileStoreState.syncEditedContent.mockImplementation((next: string) => {
      const strip = (s: string) => s.replace(/\n+$/, '');
      if (strip(next) === strip(fileStoreState.currentFile.content)) return false;
      fileStoreState.currentFile.content = next;
      fileStoreState.currentFile.isDirty = true;
      return true;
    });
  }

  it('编辑后 store 未追平（防抖窗口内）按 Ctrl+S 必须落盘（P1-① 复现锁）', async () => {
    fileStoreState.currentFile = {
      path: '/tmp/demo.md',
      content: '磁盘原文',
      // 500ms 序列化防抖 + 空闲调度（useEditorSync）还没把新内容写回 store，
      // 此刻 isDirty 仍是 false —— 修复前 Ctrl+S 被这个滞后门吞掉，静默不落盘。
      isDirty: false,
      lastModifiedTime: 1000,
      displayName: 'demo',
      originalBaseName: 'demo',
    };
    withFaithfulSyncEditedContent();
    saveDocumentMock.mockResolvedValue({ path: '/tmp/demo.md', lastModifiedMs: 2000, contentHash: 'saved-hash' });

    const { useDocumentSession } = await import('../useDocumentSession');
    const session = useDocumentSession({
      resetViewMode: vi.fn(),
      getContent: () => '磁盘原文＋刚敲的一个字',
      isSyncedWithStore: () => false,
    });

    await expect(session.saveCurrentDocument('manual')).resolves.toBe(true);
    expect(saveDocumentMock).toHaveBeenCalledTimes(1);
    expect(saveDocumentMock.mock.calls[0][1]).toBe('磁盘原文＋刚敲的一个字');
  });

  it('走实时评估后内容仍未变 ⇒ 照样不写盘（守住 §二 #20，修 P1-① 不许回潮）', async () => {
    // 基线是「编辑器序列化产物」（LF 规范化，见 MarkdownEditor.vue setContent(baseline)），
    // 拦住房 CRLF 被静默归一的是这个规范化基线 + 语义比对，不是快路径。
    fileStoreState.currentFile = {
      path: '/tmp/demo.md',
      content: '第一行\n第二行',
      isDirty: false,
      lastModifiedTime: 1000,
      displayName: 'demo',
      originalBaseName: 'demo',
    };
    withFaithfulSyncEditedContent();

    const { useDocumentSession } = await import('../useDocumentSession');
    const session = useDocumentSession({
      resetViewMode: vi.fn(),
      getContent: () => '第一行\n第二行',
      // 故意让快路径失效，逼门控走「冲刷实时内容再判」那条分支
      isSyncedWithStore: () => false,
    });

    await expect(session.saveCurrentDocument('manual')).resolves.toBe(true);
    expect(saveDocumentMock).not.toHaveBeenCalled();
    expect(fileStoreState.currentFile.isDirty).toBe(false);
  });

  it('保存往返期间的新编辑不得被旧快照 markSaved 洗成「已保存」（P1-② 复现锁）', async () => {
    let editorText = 'v1';
    fileStoreState.currentFile = {
      path: '/tmp/demo.md',
      content: 'v1',
      isDirty: true,
      lastModifiedTime: 1000,
      displayName: 'demo',
      originalBaseName: 'demo',
    };
    withFaithfulSyncEditedContent();
    saveDocumentMock.mockImplementation(async (_path: string, content: string) => {
      // IPC 往返期间空闲序列化落地：store 基线被推进到写盘快照之外的新内容
      editorText = `${content}＋往返期间又敲的字`;
      fileStoreState.syncEditedContent(editorText);
      return { path: '/tmp/demo.md', lastModifiedMs: 2000, contentHash: 'saved-hash' };
    });
    const getContentMock = vi.fn(() => editorText);

    const { useDocumentSession } = await import('../useDocumentSession');
    const session = useDocumentSession({
      resetViewMode: vi.fn(),
      getContent: getContentMock,
      // 空闲回调把 syncedGeneration 追平了 ⇒ 代际比对此刻正在**谎报**已同步
      isSyncedWithStore: () => true,
    });

    await expect(session.saveCurrentDocument('manual')).resolves.toBe(true);
    // 磁盘上确实只有快照 v1（不许事后追写，那属另一个话题）
    expect(saveDocumentMock.mock.calls[0][1]).toBe('v1');
    // 修复前：markSaved(v1) 把基线拉回 v1 并清了脏 ⇒「已保存」是假的，
    // 自动保存不再保存、关窗不弹确认 ⇒ 往返期间那笔编辑静默丢失。
    expect(fileStoreState.currentFile.isDirty).toBe(true);
    expect(fileStoreState.currentFile.content).toBe('v1＋往返期间又敲的字');
    // 竞态真发生过时才会二次取内容——那一次在生产里是缓存命中（回调刚刷过缓存）
    expect(getContentMock).toHaveBeenCalledTimes(2);
  });

  it('常规保存全链路只取一次实时内容（自动保存不许多跑一遍全文序列化）', async () => {
    fileStoreState.currentFile = {
      path: '/tmp/demo.md',
      content: 'draft',
      isDirty: true,
      lastModifiedTime: 1000,
      displayName: 'demo',
      originalBaseName: 'demo',
    };
    saveDocumentMock.mockResolvedValue({ path: '/tmp/demo.md', lastModifiedMs: 1500, contentHash: 'saved-hash' });
    const getContentMock = vi.fn(() => 'draft');

    const { useDocumentSession } = await import('../useDocumentSession');
    const session = useDocumentSession({
      resetViewMode: vi.fn(),
      getContent: getContentMock,
      isSyncedWithStore: () => true,
    });

    await expect(session.saveCurrentDocument('auto')).resolves.toBe(true);
    // 只有 persistDocument 取快照这一次：store 没被中途改动 ⇒ 保存后的 P1-② 复查不得触发。
    // 这条锁的意义是「有自动保存的会话里，每一次保存都多跑一遍全文序列化」不能发生。
    expect(getContentMock).toHaveBeenCalledTimes(1);
  });

  it('retries save with force after a document conflict is confirmed', async () => {
    fileStoreState.currentFile = {
      path: '/tmp/demo.md',
      content: 'draft',
      isDirty: true,
      lastModifiedTime: 1000,
      contentHash: 'baseline-hash',
      displayName: 'demo',
      originalBaseName: 'demo',
    };
    saveDocumentMock
      .mockRejectedValueOnce({ code: 'document_conflict', message: 'conflict' })
      .mockResolvedValueOnce({
        path: '/tmp/demo.md',
        lastModifiedMs: 1500,
        contentHash: 'saved-hash',
      });
    confirmMock.mockResolvedValueOnce(true);

    const { useDocumentSession } = await import('../useDocumentSession');
    const session = useDocumentSession({
      resetViewMode: vi.fn(),
    });

    await expect(session.saveCurrentDocument('auto')).resolves.toBe(true);
    expect(saveDocumentMock).toHaveBeenNthCalledWith(
      1,
      '/tmp/demo.md',
      'draft',
      'baseline-hash',
      false,
      undefined,
    );
    expect(saveDocumentMock).toHaveBeenNthCalledWith(
      2,
      '/tmp/demo.md',
      'draft',
      'baseline-hash',
      true,
      undefined,
    );
    expect(fileStoreState.markSaved).toHaveBeenCalledWith(1500, 'draft', 'saved-hash');
    // 普通「外部修改」冲突：正文取 Rust 消息，按钮仍是「强制覆盖」
    expect(confirmMock).toHaveBeenCalledWith(
      'conflict',
      expect.objectContaining({ okLabel: '强制覆盖' }),
    );
  });

  it('文件被移动或删除：提示重新加载或另存为，不提供重建、不二次写盘', async () => {
    fileStoreState.currentFile = {
      path: '/tmp/demo.md',
      content: 'draft',
      isDirty: true,
      lastModifiedTime: 1000,
      contentHash: 'baseline-hash',
      displayName: 'demo',
      originalBaseName: 'demo',
    };
    const goneMessage = '文件已被移动或删除，不会在旧路径重新创建；请重新加载或另存为';
    saveDocumentMock.mockRejectedValueOnce({
      code: 'document_conflict',
      message: goneMessage,
    });

    const { useDocumentSession } = await import('../useDocumentSession');
    const session = useDocumentSession({
      resetViewMode: vi.fn(),
      getContent: () => 'draft',
    });

    await expect(session.saveCurrentDocument('auto')).resolves.toBe(false);
    expect(confirmMock).not.toHaveBeenCalled();
    expect(saveDocumentMock).toHaveBeenCalledTimes(1);
    expect(messageMock).toHaveBeenCalledWith(
      expect.stringContaining(goneMessage),
      expect.objectContaining({ title: '错误' }),
    );
    expect(fileStoreState.currentFile.contentHash).toBe('baseline-hash');
  });

  it('冲突取消后基线不被污染、脏标不被洗白（保存失败静默丢编辑回归锁）', async () => {
    // C1 回归：旧实现在 persistDocument 里提前把基线改成编辑器内容，
    // 保存失败（冲突取消/磁盘满）后基线≠磁盘，后续 syncEditedContent
    // 语义比对「内容未变」会把 isDirty 洗成 false —— 关窗不弹确认，编辑丢失。
    fileStoreState.currentFile = {
      path: '/tmp/demo.md',
      content: '磁盘基线',
      isDirty: true,
      lastModifiedTime: 1000,
      displayName: 'demo',
      originalBaseName: 'demo',
    };
    saveDocumentMock.mockRejectedValueOnce({
      code: 'document_conflict',
      message: 'conflict',
    });
    confirmMock.mockResolvedValueOnce(false); // 用户在冲突弹框选「取消」

    const { useDocumentSession } = await import('../useDocumentSession');
    const session = useDocumentSession({
      resetViewMode: vi.fn(),
      getContent: () => '编辑器里的新内容',
    });

    await expect(session.saveCurrentDocument('auto')).resolves.toBe(false);
    // 基线仍是磁盘内容（未被提前回写），脏标保持 —— 关窗闸口会如实拦截
    expect(fileStoreState.currentFile.content).toBe('磁盘基线');
    expect(fileStoreState.currentFile.isDirty).toBe(true);
    expect(fileStoreState.markSaved).not.toHaveBeenCalled();
  });

  it('保存成功后基线同步为实际写入的内容（乐观路径不再依赖提前回写）', async () => {
    fileStoreState.currentFile = {
      path: '/tmp/demo.md',
      content: '旧基线',
      isDirty: true,
      lastModifiedTime: 1000,
      contentHash: 'baseline-hash',
      displayName: 'demo',
      originalBaseName: 'demo',
    };
    saveDocumentMock.mockResolvedValueOnce({
      path: '/tmp/demo.md',
      lastModifiedMs: 1500,
      contentHash: 'saved-hash',
    });

    const { useDocumentSession } = await import('../useDocumentSession');
    const session = useDocumentSession({
      resetViewMode: vi.fn(),
      getContent: () => '编辑器新内容',
    });

    await expect(session.saveCurrentDocument('auto')).resolves.toBe(true);
    // 第 5 参 = 当前文档的 layout。本文件的 currentFile 字面量都不带 layout 字段
    // ⇒ 实参是 undefined（真实链路里是 DocumentLayout 或 null）。
    expect(saveDocumentMock).toHaveBeenCalledWith(
      '/tmp/demo.md',
      '编辑器新内容',
      'baseline-hash',
      false,
      undefined,
    );
    expect(fileStoreState.currentFile.content).toBe('编辑器新内容');
    expect(fileStoreState.currentFile.contentHash).toBe('saved-hash');
    expect(fileStoreState.currentFile.isDirty).toBe(false);
  });

  it('saves a new document through save as', async () => {
    fileStoreState.currentFile = {
      path: null,
      content: 'draft',
      isDirty: true,
      lastModifiedTime: null,
      contentHash: null,
      displayName: DEFAULT_DISPLAY_NAME,
      originalBaseName: DEFAULT_DISPLAY_NAME,
    };
    saveMock.mockResolvedValue('/tmp/demo.md');
    saveDocumentMock.mockResolvedValue({
      path: '/tmp/demo.md',
      lastModifiedMs: 2000,
      contentHash: 'saved-hash',
    });

    const { useDocumentSession } = await import('../useDocumentSession');
    const session = useDocumentSession({
      resetViewMode: vi.fn(),
    });

    await expect(session.saveCurrentDocument('auto')).resolves.toBe(true);
    expect(saveDocumentMock).toHaveBeenCalledWith('/tmp/demo.md', 'draft', null, true, undefined);
    expect(fileStoreState.setFile).not.toHaveBeenCalled();
    expect(fileStoreState.currentFile.path).toBe('/tmp/demo.md');
    expect(fileStoreState.currentFile.content).toBe('draft');
    expect(fileStoreState.currentFile.isDirty).toBe(false);
    expect(fileStoreState.currentFile.lastModifiedTime).toBe(2000);
    expect(fileStoreState.currentFile.contentHash).toBe('saved-hash');
  });

  it('另存为保存期间的新编辑保留在新路径上，不被旧快照回灌（F-02）', async () => {
    const layout: DocumentLayout = { encoding: 'utf8Bom', ending: 'crlf', mixed: false };
    fileStoreState.currentFile = {
      path: '/tmp/original.md',
      content: 'v1',
      isDirty: true,
      lastModifiedTime: 1000,
      displayName: 'original',
      originalBaseName: 'original',
      layout,
    };
    let editorText = 'v1';
    let resolveSave!: (value: DocumentSaveResult) => void;
    saveMock.mockResolvedValue('/tmp/copy.md');
    saveDocumentMock.mockReturnValueOnce(
      new Promise<DocumentSaveResult>((resolve) => {
        resolveSave = resolve;
      }),
    );
    withFaithfulSyncEditedContent();

    const { useDocumentSession } = await import('../useDocumentSession');
    const session = useDocumentSession({
      resetViewMode: vi.fn(),
      getContent: () => editorText,
      isSyncedWithStore: () => false,
    });

    const saving = session.saveCurrentDocumentAs();
    await vi.waitFor(() => expect(saveDocumentMock).toHaveBeenCalled());
    editorText = 'v1＋另存期间输入';
    fileStoreState.syncEditedContent(editorText);
    resolveSave({ path: '/tmp/copy.md', lastModifiedMs: 2000, contentHash: 'saved-hash' });

    await expect(saving).resolves.toBe(true);
    expect(fileStoreState.setFile).not.toHaveBeenCalled();
    expect(fileStoreState.currentFile.path).toBe('/tmp/copy.md');
    expect(fileStoreState.currentFile.content).toBe(editorText);
    expect(fileStoreState.currentFile.isDirty).toBe(true);
    expect(fileStoreState.currentFile.lastModifiedTime).toBe(2000);
    expect(fileStoreState.currentFile.contentHash).toBe('saved-hash');
    expect(fileStoreState.currentFile.layout).toEqual(layout);
  });

  it('改名保存期间的新编辑保留在新路径上，不被旧快照回灌（F-02）', async () => {
    const layout: DocumentLayout = { encoding: 'utf8', ending: 'lf', mixed: false };
    fileStoreState.currentFile = {
      path: '/tmp/original.md',
      content: 'v1',
      isDirty: true,
      lastModifiedTime: 1000,
      displayName: '新标题',
      originalBaseName: 'original',
      layout,
    };
    let editorText = 'v1';
    let resolveSave!: (value: DocumentSaveResult) => void;
    renameFileMock.mockResolvedValue({ path: '/tmp/新标题.md' });
    saveDocumentMock.mockReturnValueOnce(
      new Promise<DocumentSaveResult>((resolve) => {
        resolveSave = resolve;
      }),
    );
    withFaithfulSyncEditedContent();

    const { useDocumentSession } = await import('../useDocumentSession');
    const session = useDocumentSession({
      resetViewMode: vi.fn(),
      getContent: () => editorText,
      isSyncedWithStore: () => false,
    });

    const saving = session.saveCurrentDocument('auto');
    await vi.waitFor(() => expect(saveDocumentMock).toHaveBeenCalled());
    editorText = 'v1＋改名期间输入';
    fileStoreState.syncEditedContent(editorText);
    resolveSave({ path: '/tmp/新标题.md', lastModifiedMs: 2000, contentHash: 'saved-hash' });

    await expect(saving).resolves.toBe(true);
    expect(fileStoreState.setFile).not.toHaveBeenCalled();
    expect(fileStoreState.currentFile.path).toBe('/tmp/新标题.md');
    expect(fileStoreState.currentFile.content).toBe(editorText);
    expect(fileStoreState.currentFile.isDirty).toBe(true);
    expect(fileStoreState.currentFile.lastModifiedTime).toBe(2000);
    expect(fileStoreState.currentFile.contentHash).toBe('saved-hash');
    expect(fileStoreState.currentFile.layout).toEqual(layout);
  });

  it('pre-fills save dialog with displayName + .md when path is empty', async () => {
    fileStoreState.currentFile = {
      path: null,
      content: 'draft',
      isDirty: true,
      lastModifiedTime: null,
      displayName: '学习笔记',
      originalBaseName: DEFAULT_DISPLAY_NAME,
    };
    saveMock.mockResolvedValue('/tmp/学习笔记.md');
    saveDocumentMock.mockResolvedValue({
      path: '/tmp/学习笔记.md',
      lastModifiedMs: 2000,
      contentHash: 'saved-hash',
    });

    const { useDocumentSession } = await import('../useDocumentSession');
    const session = useDocumentSession({
      resetViewMode: vi.fn(),
    });

    await session.saveCurrentDocument('auto');
    expect(saveMock).toHaveBeenCalledTimes(1);
    const callArgs = saveMock.mock.calls[0][0] as {
      defaultPath?: string;
      filters?: Array<{ extensions: string[] }>;
    };
    expect(callArgs.defaultPath).toBe('学习笔记.md');
    expect(callArgs.filters).toEqual([{ name: 'Markdown', extensions: ['md'] }]);
  });

  it('falls back to untitled-{timestamp}.md when displayName is empty', async () => {
    fileStoreState.currentFile = {
      path: null,
      content: 'draft',
      isDirty: true,
      lastModifiedTime: null,
      displayName: '',
      originalBaseName: DEFAULT_DISPLAY_NAME,
    };
    saveMock.mockResolvedValue('/tmp/untitled-1234.md');
    saveDocumentMock.mockResolvedValue({
      path: '/tmp/untitled-1234.md',
      lastModifiedMs: 2000,
      contentHash: 'saved-hash',
    });

    const { useDocumentSession } = await import('../useDocumentSession');
    const session = useDocumentSession({
      resetViewMode: vi.fn(),
    });

    await session.saveCurrentDocument('auto');
    const callArgs = saveMock.mock.calls[0][0] as { defaultPath?: string };
    expect(callArgs.defaultPath).toMatch(/^untitled-\d+\.md$/);
  });

  it('pre-fills save dialog when explicit saveAs is invoked on an open file', async () => {
    fileStoreState.currentFile = {
      path: '/tmp/original.md',
      content: 'draft',
      isDirty: true,
      lastModifiedTime: 1000,
      displayName: '改名后的笔记',
      originalBaseName: 'original',
    };
    saveMock.mockResolvedValue('/tmp/改名后的笔记.md');
    saveDocumentMock.mockResolvedValue({
      path: '/tmp/改名后的笔记.md',
      lastModifiedMs: 2000,
      contentHash: 'saved-hash',
    });

    const { useDocumentSession } = await import('../useDocumentSession');
    const session = useDocumentSession({
      resetViewMode: vi.fn(),
    });

    await session.saveCurrentDocumentAs();
    const callArgs = saveMock.mock.calls[0][0] as { defaultPath?: string };
    expect(callArgs.defaultPath).toBe('改名后的笔记.md');
  });

  it('routes save through rename when displayName differs from original base name', async () => {
    // 打开 original.md，标题被改为”新标题”且未保存
    fileStoreState.currentFile = {
      path: '/tmp/original.md',
      content: 'draft',
      isDirty: true,
      lastModifiedTime: 1000,
      displayName: '新标题',
      originalBaseName: 'original',
    };
    renameFileMock.mockResolvedValue({
      path: '/tmp/新标题.md',
      lastModifiedMs: 1500,
    });
    saveDocumentMock.mockResolvedValue({
      path: '/tmp/新标题.md',
      lastModifiedMs: 2000,
      contentHash: 'saved-hash',
    });

    const { useDocumentSession } = await import('../useDocumentSession');
    const session = useDocumentSession({
      resetViewMode: vi.fn(),
    });

    await session.saveCurrentDocument('auto');
    // 走 rename 路径：renameFile 被调，saveDocument 在新路径上被调，不弹保存对话框
    expect(renameFileMock).toHaveBeenCalledWith('/tmp/original.md', '新标题');
    expect(saveDocumentMock).toHaveBeenCalledWith('/tmp/新标题.md', 'draft', null, true, undefined);
    expect(saveMock).not.toHaveBeenCalled();
    // 原文件 /tmp/original.md 未被静默写回
    expect(saveDocumentMock).not.toHaveBeenCalledWith(
      '/tmp/original.md',
      'draft',
      1000,
      expect.anything(),
    );
  });

  it('renaming syncs inbound wikilinks automatically (no prompt)', async () => {
    fileStoreState.currentFile = {
      path: '/tmp/original.md',
      content: 'draft',
      isDirty: true,
      lastModifiedTime: 1000,
      displayName: '新标题',
      originalBaseName: 'original',
    };
    renameFileMock.mockResolvedValue({ path: '/tmp/新标题.md' });
    saveDocumentMock.mockResolvedValue({ path: '/tmp/新标题.md', lastModifiedMs: 2000, contentHash: 'saved-hash' });
    syncWikilinksMock.mockResolvedValueOnce(['a.md', 'b.md']);

    const { useDocumentSession } = await import('../useDocumentSession');
    const session = useDocumentSession({ resetViewMode: vi.fn() });
    const ok = await session.saveCurrentDocument('auto');

    expect(ok).toBe(true);
    // 一次调用直接改写，参数只有 (旧路径, 新路径) —— 不再有 dryRun 预览那一趟
    expect(syncWikilinksMock).toHaveBeenCalledTimes(1);
    expect(syncWikilinksMock).toHaveBeenCalledWith('/tmp/original.md', '/tmp/新标题.md');
    // 改名同步不再打扰用户（弹框会被自动保存打断，错过一次就永久不同步）
    expect(confirmMock).not.toHaveBeenCalled();
    // 广播旧→新，供「还开着旧路径的窗口」跟随（P1-1）
    expect(emitFileRenamedMock).toHaveBeenCalledWith({
      oldPath: '/tmp/original.md',
      newPath: '/tmp/新标题.md',
    });
  });

  /**
   * P1-1 回归锁：A 窗口改名后，B 窗口（开着旧路径）必须静默跟到新路径。
   * 不跟的后果：B 的自动保存发现旧文件没了 → 弹「重新创建」→ 磁盘上复活旧文件。
   */
  it('别的窗口改名 → 只换路径，不重载、不写盘、未保存内容原样保留', async () => {
    fileStoreState.currentFile = {
      path: '/tmp/original.md',
      content: 'draft',
      isDirty: true,
      lastModifiedTime: 1000,
      contentHash: 'disk-hash',
      displayName: '草稿标题',
      originalBaseName: 'original',
    };

    const { useDocumentSession } = await import('../useDocumentSession');
    useDocumentSession({ resetViewMode: vi.fn() });
    capturedFileRenamedHandler?.({ oldPath: '/tmp/original.md', newPath: '/tmp/新标题.md' });

    expect(fileStoreState.renamePath).toHaveBeenCalledWith('/tmp/新标题.md');
    expect(fileStoreState.currentFile.path).toBe('/tmp/新标题.md');
    expect(fileStoreState.currentFile.contentHash).toBe('disk-hash');
    // 内容与脏态不动：改名不是内容变更，重载会抹掉用户没保存的字
    expect(fileStoreState.currentFile.content).toBe('draft');
    expect(fileStoreState.currentFile.isDirty).toBe(true);
    // 本窗口改了一半的标题不能被连带抹掉
    expect(fileStoreState.currentFile.displayName).toBe('草稿标题');
    expect(openDocumentMock).not.toHaveBeenCalled();
    expect(saveDocumentMock).not.toHaveBeenCalled();
    // 基线对齐到新路径的 mtime，避免下次聚焦误报「外部修改」
    await vi.waitFor(() => expect(fileStoreState.syncLastModifiedTime).toHaveBeenCalledWith(2000));
  });

  it('改名跟随只认旧路径：与本文档无关就完全不动', async () => {
    fileStoreState.currentFile = {
      path: '/tmp/mine.md',
      content: 'draft',
      isDirty: false,
      lastModifiedTime: 1000,
      displayName: 'mine',
      originalBaseName: 'mine',
    };

    const { useDocumentSession } = await import('../useDocumentSession');
    useDocumentSession({ resetViewMode: vi.fn() });
    capturedFileRenamedHandler?.({ oldPath: '/tmp/other.md', newPath: '/tmp/other-2.md' });

    expect(fileStoreState.renamePath).not.toHaveBeenCalled();
    expect(fileStoreState.currentFile.path).toBe('/tmp/mine.md');
  });

  it('silent saves in place when displayName matches original base name', async () => {
    fileStoreState.currentFile = {
      path: '/tmp/original.md',
      content: 'draft',
      isDirty: true,
      lastModifiedTime: 1000,
      contentHash: 'baseline-hash',
      displayName: 'original',
      originalBaseName: 'original',
    };
    saveDocumentMock.mockResolvedValue({
      path: '/tmp/original.md',
      lastModifiedMs: 2000,
      contentHash: 'saved-hash',
    });

    const { useDocumentSession } = await import('../useDocumentSession');
    const session = useDocumentSession({
      resetViewMode: vi.fn(),
    });

    await session.saveCurrentDocument('auto');
    expect(saveMock).not.toHaveBeenCalled();
    expect(saveDocumentMock).toHaveBeenCalledWith(
      '/tmp/original.md',
      'draft',
      'baseline-hash',
      false,
      undefined,
    );
  });

  it('recovers to the renamed path when persisting content fails after rename', async () => {
    // P1-03 回归：rename 成功但写内容失败时，store 必须同步到新路径，
    // 否则下次保存会对已不存在的旧路径再 rename，永久死锁。
    fileStoreState.currentFile = {
      path: '/tmp/original.md',
      content: 'draft',
      isDirty: true,
      lastModifiedTime: 1000,
      contentHash: 'baseline-hash',
      displayName: '新标题',
      originalBaseName: 'original',
    };
    renameFileMock.mockResolvedValue({ path: '/tmp/新标题.md' });
    saveDocumentMock
      .mockRejectedValueOnce({ code: 'io_error', message: 'disk full' })
      .mockResolvedValueOnce({ path: '/tmp/新标题.md', lastModifiedMs: 2000, contentHash: 'saved-hash' });

    const { useDocumentSession } = await import('../useDocumentSession');
    const session = useDocumentSession({
      resetViewMode: vi.fn(),
    });

    const result = await session.saveCurrentDocument('auto');
    expect(result).toBe(false);
    // store 同步到新路径：path/displayName/originalBaseName 均为新名
    expect(fileStoreState.renamePath).toHaveBeenCalledWith('/tmp/新标题.md');
    expect(fileStoreState.currentFile.path).toBe('/tmp/新标题.md');
    expect(fileStoreState.currentFile.displayName).toBe('新标题');
    // 仍为脏状态，内容未丢失
    expect(fileStoreState.currentFile.isDirty).toBe(true);

    // 下次保存走正常分支直写新路径（不再 rename），不再死锁
    const retry = await session.saveCurrentDocument('auto');
    expect(retry).toBe(true);
    expect(renameFileMock).toHaveBeenCalledTimes(1);
    expect(saveDocumentMock).toHaveBeenNthCalledWith(
      2,
      '/tmp/新标题.md',
      'draft',
      'baseline-hash',
      false,
      undefined,
    );
  });

  it('passes displayName to renameFile for save-after-rename flow', async () => {
    fileStoreState.currentFile = {
      path: '/tmp/original.md',
      content: 'draft',
      isDirty: true,
      lastModifiedTime: 1000,
      displayName: 'a/b:c*d?e',
      originalBaseName: 'original',
    };
    renameFileMock.mockResolvedValue({
      path: '/tmp/a_b_c_d_e.md',
      lastModifiedMs: 1500,
    });
    saveDocumentMock.mockResolvedValue({
      path: '/tmp/a_b_c_d_e.md',
      lastModifiedMs: 2000,
      contentHash: 'saved-hash',
    });

    const { useDocumentSession } = await import('../useDocumentSession');
    const session = useDocumentSession({
      resetViewMode: vi.fn(),
    });

    await session.saveCurrentDocument('auto');
    // rename 路径：displayName 直接传给 renameFile，不弹保存对话框
    expect(renameFileMock).toHaveBeenCalledWith('/tmp/original.md', 'a/b:c*d?e');
    expect(saveDocumentMock).toHaveBeenCalledWith(
      '/tmp/a_b_c_d_e.md',
      'draft',
      null,
      true,
      undefined,
    );
    expect(saveMock).not.toHaveBeenCalled();
  });
});

describe('useDocumentSession 关窗脏闸口的免序列化快路径', () => {
  function setFile(isDirty: boolean) {
    fileStoreState.currentFile = {
      path: '/tmp/big.md',
      content: 'baseline',
      isDirty,
      lastModifiedTime: 1000,
      displayName: 'big',
      originalBaseName: 'big',
    };
    fileStoreState.syncEditedContent.mockClear();
  }

  it('基线已追平时直接信任脏标记，一次 getContent 都不调（4MB 关窗免卡死）', async () => {
    setFile(false);
    const getContent = vi.fn(() => 'baseline');

    const { useDocumentSession } = await import('../useDocumentSession');
    const session = useDocumentSession({
      resetViewMode: vi.fn(),
      getContent,
      isSyncedWithStore: () => true,
    });

    expect(session.evaluateDirtyFromEditor()).toBe(false);
    expect(getContent).not.toHaveBeenCalled();
    expect(fileStoreState.syncEditedContent).not.toHaveBeenCalled();
  });

  it('基线已追平且确有编辑时，仍如实报脏（快路径不吞掉保存提示）', async () => {
    setFile(true);
    const getContent = vi.fn(() => 'edited');

    const { useDocumentSession } = await import('../useDocumentSession');
    const session = useDocumentSession({
      resetViewMode: vi.fn(),
      getContent,
      isSyncedWithStore: () => true,
    });

    expect(session.evaluateDirtyFromEditor()).toBe(true);
    expect(getContent).not.toHaveBeenCalled();
  });

  it('未追平时保留兜底：取实时内容并回写 store，坑2 的最后一秒编辑不丢', async () => {
    setFile(false);
    const getContent = vi.fn(() => 'edited');

    const { useDocumentSession } = await import('../useDocumentSession');
    const session = useDocumentSession({
      resetViewMode: vi.fn(),
      getContent,
      isSyncedWithStore: () => false,
    });

    session.evaluateDirtyFromEditor();
    expect(getContent).toHaveBeenCalledTimes(1);
    expect(fileStoreState.syncEditedContent).toHaveBeenCalledWith('edited');
  });

  it('调用方未提供 isSyncedWithStore 时，行为与改造前一致（走 getContent 兜底）', async () => {
    setFile(false);
    const getContent = vi.fn(() => 'edited');

    const { useDocumentSession } = await import('../useDocumentSession');
    const session = useDocumentSession({ resetViewMode: vi.fn(), getContent });

    session.evaluateDirtyFromEditor();
    expect(getContent).toHaveBeenCalledTimes(1);
  });
});

describe('useDocumentSession 保存失败的提示口径（亲手点的一律弹框 / 自动保存后续降级）', () => {
  beforeEach(() => {
    // 独立分组：只重置本组用到的桩，不依赖别的分组的准备段
    saveDocumentMock.mockReset();
    confirmMock.mockReset();
    messageMock.mockReset();
    listenFileRenamedMock.mockResolvedValue(() => {});
  });

  /** 开一篇「已修改」的文档并让写盘恒定失败，供本组用例复用 */
  async function sessionWithFailingSave() {
    fileStoreState.currentFile = {
      path: '/t/a.md',
      content: '基线\n',
      isDirty: true,
      lastModifiedTime: 1000,
      contentHash: 'baseline-hash',
      displayName: 'a',
      originalBaseName: 'a',
    };
    saveDocumentMock.mockRejectedValue(new Error('disk full'));
    const { useDocumentSession } = await import('../useDocumentSession');
    return useDocumentSession({ resetViewMode: vi.fn(), getContent: vi.fn(() => '编辑后\n') });
  }

  it('自动保存连续失败：首次弹框，之后只刷状态栏；成功一次后重新计数', async () => {
    const session = await sessionWithFailingSave();

    await expect(session.saveCurrentDocument('auto')).resolves.toBe(false);
    expect(messageMock).toHaveBeenCalledTimes(1);

    // 第二次起不再弹框轰炸，只在状态栏留一句
    await expect(session.saveCurrentDocument('auto')).resolves.toBe(false);
    expect(messageMock).toHaveBeenCalledTimes(1);
    expect(session.autoSaveStatus.value?.message).toContain('保存失败');

    // 成功一次就清零：磁盘再坏时重新享有「首次弹框」，不会从此只剩状态栏提示
    saveDocumentMock.mockResolvedValueOnce({
      path: '/t/a.md',
      lastModifiedMs: 2000,
      contentHash: 'saved-hash',
    });
    await expect(session.saveCurrentDocument('auto')).resolves.toBe(true);
    fileStoreState.currentFile.isDirty = true;
    await expect(session.saveCurrentDocument('auto')).resolves.toBe(false);
    expect(messageMock).toHaveBeenCalledTimes(2);
  });

  it('自动保存已降级后，用户亲手点的保存失败仍然弹框', async () => {
    const session = await sessionWithFailingSave();
    await session.saveCurrentDocument('auto');
    await session.saveCurrentDocument('auto');
    expect(messageMock).toHaveBeenCalledTimes(1);

    await expect(session.saveCurrentDocument('manual')).resolves.toBe(false);
    expect(messageMock).toHaveBeenCalledTimes(2);
    expect(messageMock).toHaveBeenLastCalledWith(
      expect.stringContaining('保存失败'),
      expect.objectContaining({ title: '错误', kind: 'error' }),
    );
  });

  it('冲突后点「强制覆盖」再失败：仍按用户亲手点的保存弹框（重试不丢触发方式）', async () => {
    const session = await sessionWithFailingSave();
    // 先让自动保存失败过一次，计数进入「只刷状态栏」的区间
    await session.saveCurrentDocument('auto');
    expect(messageMock).toHaveBeenCalledTimes(1);

    saveDocumentMock
      .mockRejectedValueOnce({ code: 'document_conflict', message: 'conflict' })
      .mockRejectedValueOnce(new Error('disk full'));
    confirmMock.mockResolvedValueOnce(true);

    await expect(session.saveCurrentDocument('manual')).resolves.toBe(false);
    expect(saveDocumentMock).toHaveBeenNthCalledWith(
      3,
      '/t/a.md',
      '编辑后\n',
      'baseline-hash',
      true,
      undefined,
    );
    expect(messageMock).toHaveBeenCalledTimes(2);
  });
});

describe('useDocumentSession 大文档档位闸门（阈值分层 + 自动降级）', () => {
  async function loadWith(content: string) {
    openDocumentMock.mockResolvedValue({ path: '/tmp/big.md', content, lastModifiedMs: 1 });
    const { useDocumentSession } = await import('../useDocumentSession');
    const session = useDocumentSession({ resetViewMode: vi.fn() });
    return session.loadDocumentFromPath('/tmp/big.md');
  }

  beforeEach(() => {
    confirmMock.mockReset();
    openDocumentMock.mockReset();
    saveDocumentMock.mockReset();
    listenFileRenamedMock.mockImplementation((handler: FileRenamedHandler) => {
      capturedFileRenamedHandler = handler;
      return Promise.resolve(() => {});
    });
    fileStoreState.setFile.mockClear();
    setDocumentTier('normal');
  });

  it('heavy 档：自动降级但绝不打扰用户（不弹确认框）', async () => {
    await expect(loadWith('x'.repeat(HEAVY_DOC_CHARS))).resolves.toBe(true);
    expect(confirmMock).not.toHaveBeenCalled();
    expect(documentTier.value).toBe('heavy');
    expect(fileStoreState.setFile).toHaveBeenCalledTimes(1);
  });

  it('extreme 档：用户取消则不写 store，也不留下降级痕迹', async () => {
    confirmMock.mockResolvedValueOnce(false);
    await expect(loadWith('x'.repeat(EXTREME_DOC_CHARS))).resolves.toBe(false);
    expect(fileStoreState.setFile).not.toHaveBeenCalled();
    expect(documentTier.value).toBe('normal');
  });

  it('extreme 档：用户确认后才按 extreme 档发布并写入', async () => {
    confirmMock.mockResolvedValueOnce(true);
    await expect(loadWith('x'.repeat(EXTREME_DOC_CHARS))).resolves.toBe(true);
    expect(documentTier.value).toBe('extreme');
    expect(fileStoreState.setFile).toHaveBeenCalledTimes(1);
  });

  it('base64 内嵌图片不计入档位度量（渲染成独立节点，不参与全文遍历）', async () => {
    const md = `![p](data:image/png;base64,${'A'.repeat(EXTREME_DOC_CHARS)})\n正文`;
    await expect(loadWith(md)).resolves.toBe(true);
    expect(confirmMock).not.toHaveBeenCalled();
    expect(documentTier.value).toBe('normal');
  });

  it('停止后可恢复自动保存调度（F-03）', async () => {
    vi.useFakeTimers();
    let stopAutoSave: (() => void) | undefined;
    try {
      settingsStoreState.settings.autoSave = true;
      settingsStoreState.settings.autoSaveInterval = 5;
      fileStoreState.currentFile = {
        path: '/tmp/autosave.md',
        content: 'baseline',
        isDirty: true,
        lastModifiedTime: 1000,
        contentHash: 'baseline-hash',
        displayName: 'autosave',
        originalBaseName: 'autosave',
      };
      saveDocumentMock.mockResolvedValue({ path: '/tmp/autosave.md', lastModifiedMs: 2000, contentHash: 'saved-hash' });

      const { useDocumentSession } = await import('../useDocumentSession');
      const session = useDocumentSession({
        resetViewMode: vi.fn(),
        getContent: () => 'edited',
        isSyncedWithStore: () => true,
      });
      stopAutoSave = session.stopAutoSave;

      session.stopAutoSave();
      await vi.advanceTimersByTimeAsync(5000);
      expect(saveDocumentMock).not.toHaveBeenCalled();

      session.resumeAutoSave();
      await vi.advanceTimersByTimeAsync(5000);
      expect(saveDocumentMock).toHaveBeenCalledWith(
        '/tmp/autosave.md',
        'edited',
        'baseline-hash',
        false,
        undefined,
      );
    } finally {
      stopAutoSave?.();
      settingsStoreState.settings.autoSave = false;
      vi.useRealTimers();
    }
  });

  it('保存进行中停止再恢复，不留下两条自动保存调度（F-03）', async () => {
    vi.useFakeTimers();
    let stopAutoSave: (() => void) | undefined;
    let resolveSave!: (value: DocumentSaveResult) => void;
    const pendingSave = new Promise<DocumentSaveResult>((resolve) => {
      resolveSave = resolve;
    });
    try {
      settingsStoreState.settings.autoSave = true;
      settingsStoreState.settings.autoSaveInterval = 5;
      fileStoreState.currentFile = {
        path: '/tmp/autosave.md',
        content: 'baseline',
        isDirty: true,
        lastModifiedTime: 1000,
        contentHash: 'baseline-hash',
        displayName: 'autosave',
        originalBaseName: 'autosave',
      };
      fileStoreState.syncEditedContent.mockImplementation(() => false);
      saveDocumentMock
        .mockReturnValueOnce(pendingSave)
        .mockResolvedValue({ path: '/tmp/autosave.md', lastModifiedMs: 2000, contentHash: 'saved-hash' });

      const { useDocumentSession } = await import('../useDocumentSession');
      const session = useDocumentSession({
        resetViewMode: vi.fn(),
        getContent: () => 'edited',
        isSyncedWithStore: () => true,
      });
      stopAutoSave = session.stopAutoSave;

      await vi.advanceTimersByTimeAsync(5000);
      expect(saveDocumentMock).toHaveBeenCalledTimes(1);
      session.stopAutoSave();
      session.resumeAutoSave();
      resolveSave({ path: '/tmp/autosave.md', lastModifiedMs: 2000, contentHash: 'saved-hash' });
      await vi.advanceTimersByTimeAsync(0);
      expect(vi.getTimerCount(), '恢复后只能有一条自动保存调度和一条状态展示计时器').toBe(2);
      fileStoreState.currentFile.isDirty = true;
      await vi.advanceTimersByTimeAsync(5000);

      expect(saveDocumentMock).toHaveBeenCalledTimes(2);
    } finally {
      stopAutoSave?.();
      settingsStoreState.settings.autoSave = false;
      vi.useRealTimers();
    }
  });

  it('保存失败的错误弹窗自身 reject 也不得卡死保存链（isSaving 必须复位，审计 D-1）', async () => {
    fileStoreState.currentFile = {
      path: '/t/a.md',
      content: '基线\n',
      isDirty: true,
      lastModifiedTime: 1000,
      displayName: 'a',
      originalBaseName: 'a',
    };
    saveDocumentMock.mockRejectedValue(new Error('disk full'));
    // 弹窗插件自身也坏掉（旧实现：catch 里 await message 抛错 ⇒ isSaving/_savePromise
    // 永不复位 ⇒ 之后的每次保存都静默失败，保存功能死到重启窗口）
    messageMock.mockRejectedValue(new Error('dialog broken'));
    const { useDocumentSession } = await import('../useDocumentSession');
    const session = useDocumentSession({
      resetViewMode: vi.fn(),
      getContent: vi.fn(() => '编辑后\n'),
    });

    const first = await session.saveCurrentDocument('manual');
    expect(first).toBe(false);

    // 锁必须已复位：第二次保存能再次真正发起
    saveDocumentMock.mockClear();
    await session.saveCurrentDocument('manual');
    expect(saveDocumentMock).toHaveBeenCalled();
  });
});
