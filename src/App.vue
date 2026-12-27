<script setup lang="ts">
import { computed, defineAsyncComponent, onMounted, onUnmounted, ref, watch } from 'vue';
import { storeToRefs } from 'pinia';
import { useAppWindowSession } from './composables/useAppWindowSession';
import { useCommandDispatcher } from './composables/useCommandDispatcher';
import { useAppDomEvents } from './composables/useAppDomEvents';
import { useAppEditorState } from './composables/useAppEditorState';
import { useDocumentSession } from './composables/useDocumentSession';
import { useRecoveryDraft } from './composables/useRecoveryDraft';
import { checkUpdateAvailability } from './services/tauri/update';
import { useImagePreview } from './composables/useImagePreview';
import { useMenuEvents } from './composables/useMenuEvents';
import { useMenuShortcutsSync } from './composables/useMenuShortcutsSync';
import CustomTitlebar from './components/Layout/CustomTitlebar.vue';
import Icon from './components/icons/Icon';
import ErrorBoundary from './components/Layout/ErrorBoundary.vue';
import ImageFullscreenOverlay from './components/Editor/ImageFullscreenOverlay.vue';
import ImagePreviewView from './components/Editor/ImagePreviewView.vue';
import SettingsModal from './components/Settings/SettingsModal.vue';
import StatusbarQuickActions from './components/StatusbarQuickActions.vue';
import RecoveryBar from './components/Layout/RecoveryBar.vue';
import OutlinePanel from './components/Editor/OutlinePanel.vue';
import CommandPalette from './components/CommandPalette.vue';
import WindowResizeHandles from './components/Layout/WindowResizeHandles.vue';
import { useOutline } from './composables/useOutline';
import { useFileStore } from './stores/file';
import { useSettingsStore } from './stores/settings';
import { message } from './services/tauri/dialog';
import {
  closeCurrentWindow,
  destroyCurrentWindow,
  minimizeCurrentWindow,
  newEditorWindow,
  toggleCurrentWindowMaximized,
} from './services/tauri/window';
import { listenEditorFocus } from './services/tauri/events';
import { findCommandByShortcut, shortcutHint } from './commands/registry';
import { HEAVY_DOC_CHARS, isHeavyDocument } from './components/Editor/document-scale';

const MarkdownEditor = defineAsyncComponent(() => import('./components/Editor/MarkdownEditor.vue'));

const fileStore = useFileStore();
const settingsStore = useSettingsStore();

// 工具提示里的键位一律从注册表取（尊重用户自定义）——硬编码「(Ctrl+S)」在改键后会说谎（M-32）
const saveButtonHint = computed(() => {
  if (!fileStore.currentFile.isDirty) return '已保存';
  const hint = shortcutHint('file.save', settingsStore.settings.customShortcuts);
  return hint ? `点击保存 (${hint})` : '点击保存';
});
const settingsButtonHint = computed(() => {
  const hint = shortcutHint('settings.open', settingsStore.settings.customShortcuts);
  return hint ? `设置 (${hint})` : '设置';
});
const { settings, isLoaded } = storeToRefs(settingsStore);
const { editorRef, stats, handleEditorUpdate } = useAppEditorState();
const { isOpen: outlineOpen, toggle: toggleOutline, close: closeOutline } = useOutline();

const paletteOpen = ref(false);
function togglePalette() {
  paletteOpen.value = !paletteOpen.value;
}

const {
  activeViewMode,
  imagePreviewUrl,
  isFullscreenPreview,
  closeFullscreenPreview,
  openFullscreenPreview,
  resetToEditor,
} = useImagePreview();

const documentSession = useDocumentSession({
  resetViewMode: resetToEditor,
  getContent: () => editorRef.value?.getContent?.() ?? null,
  isSyncedWithStore: () => editorRef.value?.isSyncedWithStore?.() ?? false,
});

// 防丢保险：脏着时写影子草稿，保存成功 / 明确放弃 / 换文档时清理；启动后列出上次遗留的可恢复草稿
const recoveryDraft = useRecoveryDraft({
  isDirty: () => documentSession.evaluateDirtyFromEditor(),
  getLiveContent: () => editorRef.value?.getContent?.() ?? fileStore.currentFile.content,
  onRestored: () => {
    // 与正常打开文档一致：若当前停在图片预览视图切回编辑器，并清掉旧文档的外部修改提示
    resetToEditor();
    documentSession.clearExternalWarning();
  },
});
const {
  draftTooLarge,
  pendingDrafts,
  flushDraft,
  clearDraft,
  loadPendingDrafts,
  restorePendingDraft,
  discardPendingDraft,
} = recoveryDraft;

/** 超大文档跳过草稿备份时的一次性状态栏提示 */
const DRAFT_TOO_LARGE_NOTICE = '文档过大，未开启草稿备份';
const DRAFT_NOTICE_DISPLAY_MS = 4000;
const draftNotice = ref<string | null>(null);
let draftNoticeTimer: ReturnType<typeof setTimeout> | null = null;
watch(draftTooLarge, (tooLarge) => {
  if (!tooLarge) return;
  draftNotice.value = DRAFT_TOO_LARGE_NOTICE;
  if (draftNoticeTimer) clearTimeout(draftNoticeTimer);
  draftNoticeTimer = setTimeout(() => {
    draftNotice.value = null;
    draftNoticeTimer = null;
  }, DRAFT_NOTICE_DISPLAY_MS);
});

function handleRestoreDraft(id: string) {
  void restorePendingDraft(id);
}

function handleDiscardDraft(id: string) {
  void discardPendingDraft(id);
}

async function handleOpenFile(path: string, silent = false) {
  await documentSession.openDocumentWithPrompt(path, silent);
}

/**
 * 互链跳转：另开一窗打开目标文档，当前文档留在原窗口（产品语义「一窗一文档」）。
 * 与 handleOpenFile 刻意分开——菜单「打开」/最近文件/拖入/启动走的是「我主动换文件」，
 * 仍在当前窗口内替换；点互链是「顺着链接跳过去」，不该顶掉当前这篇。
 */
async function handleWikilinkNavigate(path: string) {
  await newEditorWindow(path);
}

/** 命令面板「最近文件」入口：含脏态确认，取消时返回 false 让面板保持打开 */
async function handleOpenRecentFile(path: string) {
  return documentSession.openDocumentWithPrompt(path);
}

/**
 * 标题栏重命名：统一延迟模型。
 * 无论文件是否已保存，都只改 displayName 并标脏。
 * 实际文件重命名在保存时通过 save-as 流程完成，
 * 避免与自动保存的 atomic_write 产生竞态导致文件分裂。
 */
async function handleRename(name: string) {
  const trimmed = name.trim();
  if (!trimmed || trimmed === fileStore.currentFile.displayName) return;
  fileStore.setDisplayName(trimmed);
}

const { autoSaveStatus, externalFileWarning, checkExternalModification, clearExternalWarning } =
  documentSession;

const focusModeNotice = ref<{ message: string; timestamp: number } | null>(null);
const _focusNoticeTimer = ref<ReturnType<typeof setTimeout> | null>(null);
// 进入焦点模式的引导提示：淡入后 3.5s 自动消失
const focusEnterNotice = ref(false);
const _focusEnterTimer = ref<ReturnType<typeof setTimeout> | null>(null);

/** 关掉引导提示：定时到点、Esc 关浮层、切换归零——三处共用同一出口 */
function dismissFocusEnterHint() {
  if (_focusEnterTimer.value) clearTimeout(_focusEnterTimer.value);
  _focusEnterTimer.value = null;
  focusEnterNotice.value = false;
}

onUnmounted(() => {
  if (_focusNoticeTimer.value) clearTimeout(_focusNoticeTimer.value);
  dismissFocusEnterHint();
});
watch(
  () => settingsStore.isFocusMode,
  (active) => {
    // 每次切换先「归零」：清掉定时器，并把两条提示一起复位。
    // 只清定时器、不复位标志的话，「进入后 3.5s 内又退出」这条路径会把引导条永久钉在屏幕上
    // ——定时器被清掉后，再没有任何代码把 focusEnterNotice 置回 false（全项目仅此一个写入点）。
    // 同理，退出提示若在 2s 内被下一次「进入」打断，也会残留。
    if (_focusNoticeTimer.value) clearTimeout(_focusNoticeTimer.value);
    _focusNoticeTimer.value = null;
    dismissFocusEnterHint();
    focusModeNotice.value = null;
    if (active) {
      focusEnterNotice.value = true;
      _focusEnterTimer.value = setTimeout(dismissFocusEnterHint, 3500);
    } else {
      const msg = { message: '已退出焦点模式', timestamp: Date.now() };
      focusModeNotice.value = msg;
      _focusNoticeTimer.value = setTimeout(() => {
        _focusNoticeTimer.value = null;
        if (focusModeNotice.value?.timestamp === msg.timestamp) {
          focusModeNotice.value = null;
        }
      }, 2000);
    }
  },
);

// ── Shell 集成动态注册/注销 ─────────────────────────────────
import { registerShellNew, unregisterShellNew } from './services/tauri/window';
import { isWindows } from './utils/platform';

watch(
  () => settingsStore.settings.shellIntegration,
  async (enabled) => {
    if (!isWindows) return;
    try {
      if (enabled) {
        await registerShellNew();
      } else {
        await unregisterShellNew();
      }
    } catch (e) {
      console.warn('[ShellIntegration] toggle failed:', e);
    }
  },
);

const { syncMenuShortcuts, stopWatching: stopWatchingMenuShortcuts } = useMenuShortcutsSync({
  customShortcuts: computed(() => settings.value.customShortcuts),
  isLoaded,
});

const windowTitle = computed(() => {
  const file = fileStore.currentFile;
  let fileName = file.displayName || '未命名';

  if (activeViewMode.value === 'image' && imagePreviewUrl.value) {
    fileName = '查看图片';
  }

  return fileName;
});

const windowSession = useAppWindowSession({
  openDocument: handleOpenFile,
  // 拖入文档先交给编辑器判「正文内 + 同目录 .md → 在落点成链」；未命中回落上面的打开逻辑
  requestWikilinkDrop: (paths, position) =>
    editorRef.value?.handleDocumentDrop?.(paths, position) ?? false,
  // 关窗时选「保存」是用户亲手点的：失败必须弹框，不能原样透传函数而漏掉触发方式
  saveDocument: () => documentSession.saveCurrentDocument('manual'),
  isDirty: () => documentSession.evaluateDirtyFromEditor(),
  windowTitle,
  shellIntegration: () => settingsStore.settings.shellIntegration,
  stopAutoSave: documentSession.stopAutoSave,
  resumeAutoSave: documentSession.resumeAutoSave,
  flushSettings: () => settingsStore.flushPendingSettings(),
  // 关窗前把 800ms 防抖窗口内的最后滚动位置强制落盘
  flushReadingPosition: () => editorRef.value?.flushReadingPosition?.(),
  // 取消关窗时补写草稿；真正关闭前清理已处理完的草稿
  flushDraft,
  clearDraft,
});

function switchToImageView() {
  activeViewMode.value = 'image';
  isFullscreenPreview.value = false;
}

// 大文档降级档：实时字数不再跟随编辑更新，状态栏显示的是打开时的基线，
// 用约号 + 悬停说明如实交代，不静默降低可信度。
const isDegradedDoc = computed(() => isHeavyDocument());
const degradedWordCountTitle = computed(() =>
  isDegradedDoc.value
    ? `大文档模式（${(HEAVY_DOC_CHARS / 10_000).toFixed(0)} 万字符以上自动开启）：字数按打开时统计，不再实时更新；代码块语言自动检测与焦点模式段落淡化已暂停`
    : '',
);

const { executeCommand } = useCommandDispatcher({
  editorRef,
  activeViewMode,
  handleNew: async () => {
    await newEditorWindow();
  },
  handleOpen: documentSession.handleOpenDocument,
  handleSave: () => documentSession.saveCurrentDocument('manual'),
  handleSaveAs: documentSession.saveCurrentDocumentAs,
  openSettings: () => settingsStore.openModal(),
  toggleFocusMode: () => settingsStore.toggleFocusMode(),
  // 「关于」统一走设置中心 about 分组（旧独立 About 弹窗已移除）
  showAbout: () => settingsStore.openModal('about'),
  toggleFullscreen: windowSession.toggleFullscreen,
  toggleOutline: toggleOutline,
  toggleCommandPalette: togglePalette,
  handleQuit: windowSession.handleQuit,
});

useAppDomEvents({
  activeViewMode,
  isFullscreenPreview,
  isFocusMode: () => settingsStore.isFocusMode,
  customShortcuts: () => settingsStore.settings.customShortcuts,
  findCommandByShortcut,
  executeCommand,
  clearFullscreenPreview: () => {
    isFullscreenPreview.value = false;
  },
  toggleFocusMode: () => settingsStore.toggleFocusMode(),
  isFocusEnterHintVisible: () => focusEnterNotice.value,
  dismissFocusEnterHint,
  showImagePasteWarning: (msg) => message(msg, { title: '粘贴图片', kind: 'warning' }),
  resetViewMode: resetToEditor,
});

useMenuEvents(async (commandId) => {
  await executeCommand(commandId, 'menu');
});

// ── 窗口控制 ──────────────────────────────────────────────
async function handleMinimize() {
  await minimizeCurrentWindow();
}

async function handleMaximize() {
  await toggleCurrentWindowMaximized();
}

async function handleClose() {
  // 标题栏 X 必须走原生关闭通道（与 Alt+F4 同一条路）：
  // Rust 看门狗统一登记去重后再 emit 给前端弹确认框，
  // 否则 X 直接跑前端关闭链、不经看门狗，与 Alt+F4 叠加会叠两个确认框。
  try {
    await closeCurrentWindow();
  } catch (e) {
    console.warn('[handleClose] 原生 close 不可用，回退前端关闭链:', e);
    try {
      await windowSession.handleCloseRequest();
    } catch (e2) {
      console.error('[handleClose] close failed, forcing destroy:', e2);
      await destroyCurrentWindow();
    }
  }
}

onMounted(async () => {
  try {
    // 阶段3：只加载主题和背景色，立即启动窗口会话（触发 startupReady 显示窗口）
    await settingsStore.initThemeOnly();
    await windowSession.setup();
    // 窗口已可见后再查上次进程遗留的可恢复草稿（不挡首屏；空列表零 UI）
    void loadPendingDrafts();
    // 阶段4：窗口已可见，后台加载完整配置、初始化主题列表、启动 watcher
    await Promise.all([settingsStore.init(), syncMenuShortcuts()]);
    autoCheckForUpdate();

    // 窗口获得焦点时检查外部修改
    try {
      unlistenEditorFocus = await listenEditorFocus(() => {
        checkExternalModification();
      });
    } catch {
      // 事件系统不可用时跳过
    }
  } catch (e) {
    console.error('[App] onMounted init failed:', e);
  }
});

async function autoCheckForUpdate() {
  if (!settings.value.enableAutoUpdateCheck) return;
  try {
    await checkUpdateAvailability();
  } catch {
    // 静默忽略网络错误，不打扰用户
  }
}

/** 用户点击状态栏外部修改警告 → 重新加载文件 */
async function handleReloadFromExternal() {
  const path = fileStore.currentFile.path;
  if (!path) {
    clearExternalWarning();
    return;
  }
  // openDocumentWithPrompt 内含脏态确认（有未保存编辑时让用户决定）与错误弹窗，
  // 此前直接用 loadDocumentFromPath(silent) 会静默丢弃未保存编辑且错误无人捕获。
  await documentSession.openDocumentWithPrompt(path);
}

let unlistenEditorFocus: (() => void) | null = null;

onUnmounted(() => {
  windowSession.cleanup();
  stopWatchingMenuShortcuts();
  unlistenEditorFocus?.();
  if (draftNoticeTimer) clearTimeout(draftNoticeTimer);
});
</script>

<template>
  <div
    class="app-root h-screen flex flex-col overflow-hidden select-none"
    :class="{ 'focus-mode': settingsStore.isFocusMode }"
  >
    <!-- Windows 边缘缩放由 Rust 原生覆盖层接管（src-tauri/src/native_resize.rs），
         前端 IPC 手柄仅保留给 macOS / 其他平台 -->
    <WindowResizeHandles v-if="!isWindows" />

    <CustomTitlebar
      :title="windowTitle"
      :file-path="fileStore.currentFile.path"
      :display-name="fileStore.currentFile.displayName"
      :auto-hide="settingsStore.settings.titlebarAutoHide"
      :always-on-top="settingsStore.settings.alwaysOnTop"
      :focus-mode="settingsStore.isFocusMode"
      @rename="handleRename"
      @minimize="handleMinimize"
      @maximize="handleMaximize"
      @close="handleClose"
      @toggle-always-on-top="settingsStore.toggleAlwaysOnTop()"
      @toggle-focus-mode="settingsStore.toggleFocusMode()"
      @toggle-outline="toggleOutline"
      :outline-open="outlineOpen"
    />

    <RecoveryBar
      v-if="pendingDrafts.length"
      :drafts="pendingDrafts"
      @restore="handleRestoreDraft"
      @discard="handleDiscardDraft"
    />

    <main class="flex-1 relative overflow-hidden select-text flex">
      <!-- 文档加载指示：大文件读取/解析期间此前界面无任何反馈 -->
      <div v-if="fileStore.isLoading" class="loading-bar" aria-hidden="true"></div>

      <!-- 焦点模式进入引导：移动到顶部退出聚焦 -->
      <Transition name="focus-hint">
        <div v-if="focusEnterNotice" class="focus-enter-hint">移到顶部退出聚焦</div>
      </Transition>

      <!-- ErrorBoundary 是双根 fragment（v-if/v-else），Vue 无法把 class 自动继承到单根，
           直接写 class 会被丢弃（Extraneous non-props attributes 警告）→ .editor-area 的
           min-width:0 / flex-column 布局不生效，编辑区宽度随内容重排、IME 光标矩形抖动。
           故用独立 div 承载布局 class，保证始终生效。 -->
      <div class="editor-area">
        <ErrorBoundary>
          <MarkdownEditor
            v-if="activeViewMode === 'editor'"
            ref="editorRef"
            :initial-content="fileStore.currentFile.content"
            :outline-open="outlineOpen"
            @update="handleEditorUpdate"
            @image-dblclick="openFullscreenPreview"
            @navigate-wikilink="handleWikilinkNavigate"
          />

          <ImagePreviewView
            v-else-if="activeViewMode === 'image' && imagePreviewUrl"
            :image-url="imagePreviewUrl"
            @open-fullscreen="isFullscreenPreview = true"
          />
        </ErrorBoundary>
      </div>

      <OutlinePanel
        :is-open="outlineOpen"
        :items="stats.outline"
        :editor-ref="editorRef"
        @close="closeOutline"
      />
    </main>

    <!-- 极简状态栏 -->
    <div
      class="statusbar-container transition-opacity duration-300"
      :class="{ 'opacity-0 pointer-events-none': settingsStore.isFocusMode }"
    >
      <div class="minimal-statusbar">
        <div class="statusbar-left">
          <span v-if="draftNotice" class="statusbar-stat statusbar-stat--warn">{{
            draftNotice
          }}</span>
          <span v-else-if="focusModeNotice" class="statusbar-stat statusbar-stat--accent">{{
            focusModeNotice.message
          }}</span>
          <span v-else-if="stats.selectionLen" class="statusbar-stat statusbar-stat--accent"
            >{{ stats.selectionLen }} 字选中</span
          >
          <button
            v-else-if="externalFileWarning"
            class="statusbar-stat statusbar-stat--warn statusbar-stat--clickable"
            @click="handleReloadFromExternal"
            :title="externalFileWarning"
          >
            {{ externalFileWarning }}
          </button>
          <span v-else class="statusbar-stat" :title="degradedWordCountTitle"
            >{{ isDegradedDoc ? '≈' : '' }}{{ stats.wordCount }} 字</span
          >
        </div>
        <div class="statusbar-right">
          <span v-if="autoSaveStatus" class="statusbar-stat statusbar-stat--success">{{
            autoSaveStatus.message
          }}</span>
          <button
            v-else
            class="statusbar-save-btn"
            :class="{ 'is-dirty': fileStore.currentFile.isDirty }"
            :title="saveButtonHint"
            @click="documentSession.saveCurrentDocument('manual')"
          >
            <span class="statusbar-save-dot" />
            {{ fileStore.currentFile.isDirty ? '未保存' : '已保存' }}
          </button>

          <!-- 快捷入口：主题/字体 直达弹出菜单 -->
          <StatusbarQuickActions :editor-ref="editorRef" />

          <button
            class="ghost-icon-btn"
            :title="settingsButtonHint"
            @click="settingsStore.openModal()"
          >
            <Icon name="settings" :size="14" />
          </button>
        </div>
      </div>
    </div>

    <ErrorBoundary>
      <!-- 常驻挂载：显隐由组件内部 v-if 驱动。此前外层 v-if 会让组件每次开关都重新创建，
           Teleport 内的 Transition 进出场动画永远播不出来（设计规范化 2026-10-17 · A1） -->
      <SettingsModal />
    </ErrorBoundary>

    <ImageFullscreenOverlay
      :visible="isFullscreenPreview && Boolean(imagePreviewUrl)"
      :image-url="imagePreviewUrl || ''"
      @close="closeFullscreenPreview"
      @open-in-viewer="switchToImageView"
    />

    <!-- 命令面板：Ctrl+K 唤起 -->
    <CommandPalette
      :open="paletteOpen"
      :execute-command="(id) => executeCommand(id, 'palette')"
      :custom-shortcuts="settings.customShortcuts"
      :open-recent-file="handleOpenRecentFile"
      @close="paletteOpen = false"
    />
  </div>
</template>

<style scoped>
.app-root {
  background-color: var(--bg-color);
  color: var(--text-color);
}

/* ── 编辑区：横向 flex 中占满剩余宽度，outline 展开时让位（push） ── */
.editor-area {
  flex: 1;
  min-width: 0;
  height: 100%;
  display: flex;
  flex-direction: column;
}

/* ── 焦点模式进入引导提示 ──────────────────────────────── */
.focus-enter-hint {
  position: absolute;
  top: 12px;
  left: 50%;
  transform: translateX(-50%);
  z-index: var(--z-hint);
  padding: 6px 14px;
  font-size: 12px;
  font-weight: 500;
  color: var(--text-secondary);
  background: var(--popover-bg);
  border: 1px solid var(--border-light);
  border-radius: var(--radius-pill);
  box-shadow: var(--shadow-md);
  pointer-events: none;
  user-select: none;
  white-space: nowrap;
}

.focus-hint-enter-active,
.focus-hint-leave-active {
  transition:
    opacity 0.4s ease,
    transform 0.4s ease;
}

.focus-hint-enter-from,
.focus-hint-leave-to {
  opacity: 0;
  transform: translateX(-50%) translateY(-6px);
}

/* ── 极简状态栏 ──────────────────────────────────────────────
   与画布同色一体（不画分隔线），图标按钮 32×32 命中区，hover 态有微妙背景反馈。
   高度 42px = 32px 按钮 + 上下各 5px 呼吸。此前 36px 只剩 2px —— 图标贴着窗口
   底边、hover 胶囊几乎压线，看着拥挤（2026-10-17 反馈）。 */
.minimal-statusbar {
  height: 42px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 0 22px;
  font-size: 12px;
  font-variant-numeric: tabular-nums;
  letter-spacing: 0.01em;
  user-select: none;
}

.statusbar-left,
.statusbar-right {
  display: flex;
  align-items: center;
  gap: var(--space-md);
}

.statusbar-stat {
  color: var(--text-secondary);
  font-weight: 500;
  white-space: nowrap;
}

.statusbar-stat--accent {
  color: var(--primary-color);
  font-weight: 600;
}

.statusbar-stat--warn {
  color: var(--warning-color);
}

.statusbar-stat--clickable {
  cursor: pointer;
  background: none;
  border: none;
  padding: inherit;
  font: inherit;
  text-align: inherit;
}
.statusbar-stat--clickable:hover {
  opacity: 0.8;
}

.statusbar-stat--success {
  color: var(--primary-color);
}

/* ── 保存状态按钮 ────────────────────────────────────────
   颜色统一走主题主色：历史上用过独立状态色（琥珀系，v1.2.15 起叫 dirtyColor），
   但它在任何主题下都是黄褐色、与主题整体不协调，2026-10-13 移除。
   两个状态改由圆点形状区分：未保存＝空心圈（圈还没填满）、已保存＝实心点。 */
.statusbar-save-btn {
  display: inline-flex;
  align-items: center;
  gap: var(--space-sm);
  border: none;
  background: transparent;
  cursor: pointer;
  font-size: 12px;
  font-weight: 500;
  padding: var(--space-xs) var(--space-md);
  border-radius: var(--radius-lg);
  color: var(--primary-color);
  transition:
    background-color var(--motion-fast),
    color var(--motion-fast);
}

.statusbar-save-btn:hover {
  background-color: var(--hover-bg);
  color: var(--primary-hover);
}

/* 未保存：空心圈；已保存走基础样式 = 实心点 */
.statusbar-save-btn.is-dirty .statusbar-save-dot {
  background-color: transparent;
  border: 1px solid currentColor;
}

.statusbar-save-dot {
  box-sizing: border-box;
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background-color: currentColor;
  flex-shrink: 0;
}

</style>
