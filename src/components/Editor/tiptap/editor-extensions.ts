import type { Ref } from 'vue';
import StarterKit from '@tiptap/starter-kit';
import BulletList from '@tiptap/extension-bullet-list';
import OrderedList from '@tiptap/extension-ordered-list';
import Paragraph from '@tiptap/extension-paragraph';
import Blockquote from '@tiptap/extension-blockquote';
import Strike from '@tiptap/extension-strike';
import Code from '@tiptap/extension-code';
import Highlight from '@tiptap/extension-highlight';
import Link from '@tiptap/extension-link';
import TaskList from '@tiptap/extension-task-list';
import TaskItem from '@tiptap/extension-task-item';
import { ListItem } from '@tiptap/extension-list';
import Placeholder from '@tiptap/extension-placeholder';
import type { SuggestionKeyDownProps, SuggestionProps } from '@tiptap/suggestion';
import { CustomCodeBlock } from './extensions/code-block';
import { demoteListItemToBlock } from './list-demote';
import { SemanticHeading } from './extensions/semantic-heading';
import {
  CustomTable,
  CustomTableRow,
  CustomTableHeader,
  CustomTableCell,
} from './extensions/table';
import { CustomImage } from './extensions/image';
import { Callout } from './extensions/callout';
import { MathBlock } from './extensions/math-block';
import { MathInline } from './extensions/math-inline';
import { MermaidBlock } from './extensions/mermaid-block';
import { MarkdownInput } from './extensions/markdown-input';
import { MarkdownPaste } from './extensions/markdown-paste';
import { Superscript, Subscript } from './extensions/sub-sup';
import { Dim } from './extensions/dim';
import { Frontmatter } from './extensions/frontmatter';
import { FootnoteRef, FootnoteSection, FootnoteDef } from './extensions/footnote';
import { Wikilink } from './extensions/wikilink';
import { WikilinkExistence } from './extensions/wikilink-existence';
import type { MarkdownFileList } from '../../../services/tauri/document';
import { LinkOpen } from './extensions/link-open';
import {
  SlashCommands,
  slashCommandItems,
  type SlashCommandItem,
} from './extensions/slash-commands';
import {
  EmojiSuggest,
  emojiItems,
  type EmojiItem,
} from './extensions/emoji-suggest';
import {
  WikilinkSuggest,
  filterWikilinkCandidates,
  refreshWikilinkCandidates,
  type WikilinkCandidateItem,
} from './extensions/wikilink-suggest';
import { ParagraphFocus } from './extensions/paragraph-focus';
import { ListFold } from './extensions/list-fold';
import { ListEnterGuard } from './extensions/list-enter-guard';
import { ListBackspaceGuard } from './extensions/list-backspace-guard';
import { guardListInputRules } from './extensions/list-input-guard';
import { CellContentGuard } from './extensions/cell-content-guard';
import { SearchHighlight, type SearchHighlightOptions } from './extensions/search-highlight';

type SlashCommandSuggestionProps = SuggestionProps<SlashCommandItem, SlashCommandItem>;
type EmojiSuggestSuggestionProps = SuggestionProps<EmojiItem, EmojiItem>;
type WikilinkSuggestSuggestionProps = SuggestionProps<WikilinkCandidateItem, WikilinkCandidateItem>;

export interface SlashMenuController {
  /** options.items：Suggestion 回调当帧快照，判空必须用它（props 传播滞后一帧，见 useFloatingListMenu.show） */
  show: (position: MenuPosition, options?: { items?: SlashCommandItem[] }) => void;
  hide: () => void;
  onKeyDown: (event: KeyboardEvent) => boolean;
}

export interface EmojiMenuController {
  /** options.items：Suggestion 回调当帧快照，判空必须用它（props 传播滞后一帧，见 useFloatingListMenu.show） */
  show: (position: MenuPosition, options?: { items?: EmojiItem[] }) => void;
  hide: () => void;
  onKeyDown: (event: KeyboardEvent) => boolean;
}

export interface WikilinkMenuController {
  /** allowEmpty：互链菜单豁免「空态即 hide」规则（唯一豁免者，见 useFloatingListMenu.show） */
  show: (position: MenuPosition, options?: { allowEmpty?: boolean }) => void;
  hide: () => void;
  onKeyDown: (event: KeyboardEvent) => boolean;
}

// ── 浮动菜单定位 ───────────────────────────────────────────────
//
// 菜单定位的边界检测：原先直接用 `rect.bottom + 4, rect.left` 放置菜单，
// 当光标在编辑器下方或右边缘时，菜单会被视口边缘遮挡。
// 现在改为：
//  - 下方放得下就放下方（默认）；放不下且上方放得下 → 翻转到上方
//  - 上方也放不下（菜单比视口还高）→ 钉在视口顶部，靠 scroll 滚动
//  - 右侧超出 → 向左收缩；左侧超出 → 钉在视口左边
//
// 抽成纯函数便于单测覆盖「下方遮挡 / 上方翻转 / 右侧遮挡 / 极端小视口」等场景。
//
// 对齐业界做法（Floating UI 的 `size` + `flip` 组合），两步缺一不可：
//   flip —— 下方放不下就翻到上方；
//   size —— 菜单高度**不是常量**，由当侧可用空间裁决，放不下就压缩 + 自身滚动。
// 只做 flip 而把高度写死，翻上去后菜单会按「最大高度」占座，内容少时底边
// 离光标一大截（看着像飘在别处，与输入点毫无关联）。
//
// 上方改用 bottom 而非 top 定位：菜单是 position: fixed，bottom 相对视口底，
// 于是「菜单底边贴光标上沿」恒成立——不必事先测量菜单高度，也就没有
// 「先渲染再校正」的一帧抖动。
// 下发为滚动区（.mk-slash-menu-scroll）的 max-height，非菜单总高：
// 菜单还要再加 padding(4*2) + border(1*2) = 10px，故超出该值的部分由
// VIEWPORT_MARGIN=8 吸收，内容填满时净越界 ≤2px，肉眼不可见，不值得为它加码。
const MENU_IDEAL_HEIGHT = 340; // 富余空间下的高度上限（≈ 历史 320 + padding/border）
const MENU_MIN_HEIGHT = 120; // 空间再挤也别把菜单压成一条缝（宁可略微溢出）
const MENU_MIN_WIDTH = 240;
const VIEWPORT_MARGIN = 8;
const CURSOR_GAP = 4;

export interface MenuPosition {
  /** 放光标下方时给 top；放上方时给 bottom（二者互斥） */
  top?: number;
  bottom?: number;
  left: number;
  /** 该侧可用高度，下发为 CSS max-height；内容超出时菜单自身滚动 */
  maxHeight: number;
}

export function computeMenuPosition(
  rect: { top: number; bottom: number; left: number },
  viewport: { width: number; height: number } = {
    width: typeof window !== 'undefined' ? window.innerWidth : 1024,
    height: typeof window !== 'undefined' ? window.innerHeight : 768,
  },
): MenuPosition {
  const { width: vw, height: vh } = viewport;

  // 两侧可用空间：已扣掉视口边距和与光标之间的缝隙
  const spaceBelow = vh - VIEWPORT_MARGIN - rect.bottom - CURSOR_GAP;
  const spaceAbove = rect.top - VIEWPORT_MARGIN - CURSOR_GAP;

  // flip：下方优先；下方放不下理想高度时，退到更宽敞的一侧
  const placeBelow = spaceBelow >= MENU_IDEAL_HEIGHT || spaceBelow >= spaceAbove;

  const vertical: Pick<MenuPosition, 'top' | 'bottom'> = placeBelow
    ? { top: rect.bottom + CURSOR_GAP }
    : { bottom: vh - rect.top + CURSOR_GAP };
  // size：菜单高度由当侧可用空间裁决，并夹在 [下限, 理想高度] 内——
  // 上限不可省：空间富余时若不封顶，菜单会随光标位置忽高忽低（同目录文件多
  // 或 slash 条目多时，屏幕上方输入会展开成近全屏高，退回到「菜单高度写死」
  // 的反面）。下限则保证再挤也还有几行可用（宁可略微溢出，不压成一条缝）。
  const maxHeight = Math.min(
    Math.max(placeBelow ? spaceBelow : spaceAbove, MENU_MIN_HEIGHT),
    MENU_IDEAL_HEIGHT,
  );

  let left = rect.left;
  if (left + MENU_MIN_WIDTH > vw - VIEWPORT_MARGIN) {
    left = vw - MENU_MIN_WIDTH - VIEWPORT_MARGIN;
  }
  if (left < VIEWPORT_MARGIN) {
    left = VIEWPORT_MARGIN;
  }

  return { ...vertical, left, maxHeight };
}

interface EditorExtensionOptions {
  slashMenuRef: Ref<SlashMenuController | null>;
  slashMenuItems: Ref<SlashCommandItem[]>;
  slashMenuCommand: Ref<(item: SlashCommandItem) => void>;
  emojiMenuRef: Ref<EmojiMenuController | null>;
  emojiMenuItems: Ref<EmojiItem[]>;
  emojiMenuCommand: Ref<(item: EmojiItem) => void>;
  wikilinkMenuRef: Ref<WikilinkMenuController | null>;
  wikilinkMenuItems: Ref<WikilinkCandidateItem[]>;
  wikilinkMenuCommand: Ref<(item: WikilinkCandidateItem) => void>;
  searchHighlightOptions: SearchHighlightOptions;
  /** 返回当前文档路径，用于粘贴图片时落盘 */
  getDocumentPath?: () => string | null;
  /** 返回自定义图片存储路径 */
  getStoragePath?: () => string | null;
  /** 互链 [[target]] 点击回调，由上层解析路径并打开目标文档 */
  onWikilinkNavigate?: (target: string) => void;
  /**
   * 空文档提示文案。由上层拼装 —— 键位必须走 `shortcutHint()` 动态取，
   * 不能在这里写死 `Ctrl+F`（用户改键 / Mac 上会当面撒谎）。
   * 返回函数而非字符串：Placeholder 每次重算装饰时都会调，改键后点一下编辑器即刷新。
   */
  getEmptyDocHint?: () => string;
  /**
   * 目录树候选清单（含「完整/不完整」标志），用来标记指向不存在文件的互链。
   * 复用 `wikilink-suggest` 的候选缓存，不额外读目录；`truncated` 为真（扫描触闸）
   * 时一律不标红 —— 排在闸门外的文件会被误判成「不存在」。
   */
  getWikilinkSiblingFiles?: () => MarkdownFileList;
}

export function createEditorExtensions(options: EditorExtensionOptions) {
  const {
    slashMenuRef,
    slashMenuItems,
    slashMenuCommand,
    emojiMenuRef,
    emojiMenuItems,
    emojiMenuCommand,
    wikilinkMenuRef,
    wikilinkMenuItems,
    wikilinkMenuCommand,
  } = options;

  return [
    StarterKit.configure({
      // 禁用 StarterKit 内置节点，使用自定义扩展处理 Markdown fidelity 和 IME 行为。
      codeBlock: false,
      link: false,
      heading: false,
      // code 需放开 excludes，故关闭内置版本、改用下方的 extend 版本
      code: false,
      // 列表容器需要放开 content 约束，故关闭内置版本、改用下方的 extend 版本
      bulletList: false,
      orderedList: false,
      // 列表项首格放开为 `block+`（台账 §二 #30），关闭内置、改用下方的 extend 版本
      // （不关会与下方同名重复注册，触发 tiptap duplicate 警告）
      listItem: false,
      // paragraph / blockquote / strike 三项关闭内置、改用下方的 extend 版本：
      // 键位对齐注册表（键位真理源 src/commands/registry.ts，台账 §二 #28）。
      // TipTap 默认键（Mod-Alt-0 / Mod-Shift-b / Mod-Shift-s）与注册表承诺的
      // 用户心智键（Mod-0 / Mod-Shift-q / Mod-Shift-x，Typora/中文软件惯例）不一致，
      // 导致「设置页展示的键按了没反应、实际生效的键从未宣传」。覆写后编辑器内
      // 真实生效的键 = 注册表声明的键，一致性由 commands/__tests__/shortcut-consistency.spec 锁定。
      // 顺带修复：strike 的 TipTap 默认键 Mod-Shift-s 曾与 file.saveAs（Mod-Shift-s）
      // 抢键——编辑区内 Ctrl+Shift+S 被删除线吃掉、另存为弹不出。覆写后该键归还另存为。
      paragraph: false,
      blockquote: false,
      strike: false,
      // Underline 必须显式关闭（2026-10-03）——**它此前是唯一漏网的默认 mark**。
      //  三个原因让它不能留在生产 schema 里：
      //  ① Markdown/CommonMark/GFM **没有下划线语法**（那是 HTML `<u>` 的事），
      //     而 solo 刻意 `html:false` 不解析原始 HTML ⇒ 往返无处落地；
      //  ② serializer 的 `markDelimiter()` 没有 `case 'underline'`，落`default: return ''`
      //     ⇒ 静默吞 mark。探针实测：`<u>下划线</u>` 粘贴进来 marks=[underline]、
      //     屏幕上有下划线，存盘后成`这是下划线`、重开格式消失 ⇒ **数据损失级**；
      //  ③ 它没有 UI 入口（无快捷键/ 无 slash 菜单 / `editor-commands.ts` 无 case），
      //     用户主动打不出下划线，唯一入口是粘贴 ⇒ 只带来损失、不带来功能。
      // 代价对比已权衡：新增 `++下划线++` 之类方言语法要动 parser + serializer +
      // `escapeInline` 的按语境转义规则（§一 #28），且发出去别人打开是字面量。
      // 回归锁见 `__tests__/schema-contract.spec.ts`「无 markdown 载体的mark」组。
      underline: false,
    }),
    Frontmatter,
    FootnoteRef,
    FootnoteSection,
    FootnoteDef,
    SemanticHeading,
    CustomCodeBlock,
    CustomTable,
    CustomTableRow,
    CustomTableHeader,
    CustomTableCell,
    CustomImage,
    Callout,
    // Code mark 放开 excludes —— Tiptap 默认 `excludes: '_'`（排斥所有其他 mark），
    // 导致 `**加粗 `代码` 加粗**` 里的 bold 被 code 截断且无法跨过：中文写作中
    // 「强调里包行内代码」很常见，截断既改坏文件内容、又让 round-trip 不收敛
    // （fixture `all-marks.md` 与 CommonMark Ex 478 / 479 实测命中）。
    // 放开后 code 可与 bold/italic 共存，序列化按嵌套正确输出。
    // 键位对齐注册表（Mod-`，TipTap 默认 Mod-e 从未宣传过，理由见 configure 注释）。
    Code.extend({
      excludes: '',
      addKeyboardShortcuts() {
        return { 'Mod-`': () => this.editor.commands.toggleCode() };
      },
    }),
    Highlight.configure({ multicolor: false }),
    // 三个 StarterKit 内置的 extend 替换版（configure 已关内置，理由见 configure 注释）：
    // 键位对齐注册表承诺（Mod-0 / Mod-Shift-q / Mod-Shift-x）
    Paragraph.extend({
      addKeyboardShortcuts() {
        // Ctrl+0 是「转正文」最高频的入口，同样要先托孤（台账 §一 #50）——
        // 只补命令面板那条是不够的，键盘路径会绕过它。
        return {
          'Mod-0': () =>
            demoteListItemToBlock(this.editor.view) ||
            this.editor.commands.setParagraph(),
        };
      },
    }),
    Blockquote.extend({
      addKeyboardShortcuts() {
        return { 'Mod-Shift-q': () => this.editor.commands.toggleBlockquote() };
      },
    }),
    Strike.extend({
      addKeyboardShortcuts() {
        return { 'Mod-Shift-x': () => this.editor.commands.toggleStrike() };
      },
    }),
    ParagraphFocus,
    // 列表折叠 / 展开（幕布式大纲体验）——纯视图层装饰，折叠态不进文档。
    // 注入 getDocumentPath：折叠态按文档路径记忆，切走再切回可恢复（进程内存，不落盘）
    ListFold.configure({ getPath: options.getDocumentPath ?? (() => null) }),
    SearchHighlight.configure(options.searchHighlightOptions),
    Link.configure({
      openOnClick: false,
      HTMLAttributes: { class: '' },
    }),
    LinkOpen,
    // 列表容器放开的理由：同层混排（普通项 + 待办项）是合法且常见的 Markdown
    // —— markdown-it 会把空行分隔的两个 `-` 列表合并为一个，所以「一个列表里既有
    // 普通项又有待办项」必然出现。若容器只肯装单一类型，混排时 createAndFill 失败，
    // closeNode 兜底成空段落并丢弃已收集内容 ⇒ 整段静默消失（数据丢失级缺陷）。
    // taskList 保持 `taskItem+`：容器判定已保证它只收任务项，语义更纯。
    // 三个列表**标记**的输入规则一律套上「项内不嵌套」早退守卫（台账 §二 #59）：在列表项
    // 里敲 `- ` / `1. ` / `[ ] ` 只吃掉标记，不再把当前行塞进子列表——契约公理 2「只有层级
    // 动词（Tab / Shift+Tab / 拖曳 / 转普通段落）能改缩进」，敲标记不是层级动词。
    // ⚠️ 规则归属别搞错（实测）：`- ` 在 BulletList、`1. ` 在 OrderedList、**`[ ] ` 在
    // TaskItem**（`@tiptap/extension-list:1339`），TaskList 自己**一条输入规则都没有**
    // ⇒ 守卫要挂在 TaskItem 上，挂 TaskList 是死代码。
    // 理由、判据与「引用块内放行」的边界见 extensions/list-input-guard.ts 头注释；
    // 非列表项路径原样走上游规则（同一个 handler 对象 ⇒ 逐字节等价）。
    BulletList.extend({
      content: '(listItem | taskItem)+',
      addInputRules() {
        return guardListInputRules(this.parent?.() ?? []);
      },
    }),
    OrderedList.extend({
      content: '(listItem | taskItem)+',
      addInputRules() {
        return guardListInputRules(this.parent?.() ?? []);
      },
    }),
    TaskList,
    // 列表项首格放开为 `block+`（台账 §二 #30，Typora 同款）：TipTap 默认
    // `paragraph block*` 逼着「列表项里打标题」产出占位空段（`- # 标题` 读盘
    // 被 createAndFill 补成 [空段, heading]，手打走 markdown-input 的 split 同构）。
    // 放开后对齐 CommonMark 语义（`- # 标题` ⇒ <li><h1>标题</h1></li>）：
    // 读盘直接装下 heading、手打原地转型，占位空段从读写两侧同时消失。
    ListItem.extend({ content: 'block+' }),
    TaskItem.extend({
      content: 'block+',
      addAttributes() {
        return {
          ...this.parent?.(),
          // 原始勾选标记大小写（`[X]` vs `[x]`）：上游解析把标记切片后只剩 checked
          // 布尔值，大写信息丢失 ⇒ 保存时被压成小写。仅用于序列化回写，不进 HTML。
          marker: {
            default: null,
            parseHTML: () => null,
            renderHTML: () => ({}),
          },
        };
      },
      // `[ ] ` 的输入规则挂在 TaskItem 身上（TaskList 一条都没有）⇒ 守卫也挂这里
      addInputRules() {
        return guardListInputRules(this.parent?.() ?? []);
      },
    }).configure({ nested: true }),
    // 列表回车「新建同级项」守卫——父项行尾回车不再把子列表甩给新项（2026-10-19
    // 用户报告）；与下方 Backspace 守卫同批，详见 extensions/list-enter-guard.ts
    ListEnterGuard,
    // 列表行首退格「永不劈开列表」守卫——必须在 ListKeymap（StarterKit 内，
    // priority 100）之前接管 Backspace / Mod-Backspace / Shift-Tab，
    // 方案与契约锁见 extensions/list-backspace-guard.ts 头注释
    ListBackspaceGuard,
    // 单元格内容守卫——schema 已把格内内容收紧为 `paragraph`（见 extensions/table.ts），
    // 但入站路径（粘贴 / insertContent / 拖拽）会绕过 schema 并**破坏表格结构**，
    // 本守卫是那道中枢拦截（详见 extensions/cell-content-guard.ts 头注释）
    CellContentGuard,
    Placeholder.configure({
      // 空文档独占的那行提示：只教「从哪开始」——/ 命令、查找、命令面板。
      // 完整键位速查在 Ctrl+K 命令面板里（每条命令右侧已显示），这里不重复。
      placeholder: () => options.getEmptyDocHint?.() ?? '开始写作… 输入 / 唤起命令',
    }),
    MathBlock,
    MathInline,
    MermaidBlock,
    MarkdownInput,
    MarkdownPaste.configure({
      getDocumentPath: options.getDocumentPath,
      getStoragePath: options.getStoragePath,
    }),
    Superscript,
    Subscript,
    Dim,
    Wikilink.configure({
      onNavigate: options.onWikilinkNavigate,
    }),
    WikilinkExistence.configure({
      // 兜底必须是「完整清单形状」：旧写法返回数组，buildDecorations 一解构就炸
      getSiblingFiles:
        options.getWikilinkSiblingFiles ??
        (() => ({ files: [] as string[], truncated: false })),
    }),
    SlashCommands.configure({
      suggestion: {
        char: '/',
        startOfLine: false,
        // 允许 / 在任意前缀后触发：中文没有词间空格习惯，用户在「你好/」
        // 或「hello/」后敲 / 也应唤出菜单。Suggestion 默认 allowedPrefixes=[' ']
        // 会过滤掉所有「非空格、非行首」的前缀，对中文场景致命。
        allowedPrefixes: null,
        // 代码上下文不弹菜单（A5 守卫当时漏加给 Slash，只加了 Emoji——勿再漏）：
        // 代码块里敲 `// 注释` 不应唤出命令菜单
        allow: ({ editor }) => !editor.isActive('codeBlock') && !editor.isActive('code'),
        items: ({ query }: { query: string }) => {
          const q = query.toLowerCase();
          return slashCommandItems.filter(
            (item) =>
              item.title.toLowerCase().includes(q) ||
              item.description.toLowerCase().includes(q) ||
              (item.alias?.toLowerCase().includes(q) ?? false),
          );
        },
        render: () => ({
          onStart: (props: SlashCommandSuggestionProps) => {
            slashMenuItems.value = props.items;
            slashMenuCommand.value = props.command;
            const rect = props.clientRect?.();
            // items 快照：props 传播滞后一帧，判空必须用当帧数据（否则启动后首次 / 不弹）
            if (rect) slashMenuRef.value?.show(computeMenuPosition(rect), { items: props.items });
          },
          onUpdate: (props: SlashCommandSuggestionProps) => {
            slashMenuItems.value = props.items;
            slashMenuCommand.value = props.command;
            const rect = props.clientRect?.();
            if (rect) slashMenuRef.value?.show(computeMenuPosition(rect), { items: props.items });
          },
          onKeyDown: (props: SuggestionKeyDownProps) => {
            const { event } = props;
            if (event.key === 'Escape') {
              // stopPropagation：关 Slash 菜单不应顺带触发 window 级 Esc（焦点模式切换），
              // 与 Emoji / Wikilink 菜单一致
              event.stopPropagation();
              slashMenuRef.value?.hide();
              return true;
            }
            return slashMenuRef.value?.onKeyDown(event) ?? false;
          },
          onExit: () => {
            slashMenuRef.value?.hide();
          },
        }),
      },
    }),
    EmojiSuggest.configure({
      suggestion: {
        char: ':',
        startOfLine: false,
        // 代码上下文不弹菜单（与 Slash 一致）：行内 code 里的 `https:` 等
        // 冒号内容不应唤出 Emoji 菜单
        allow: ({ editor }) => !editor.isActive('codeBlock') && !editor.isActive('code'),
        // 同 Slash：中文无词间空格习惯，「你好:微笑」也应唤出菜单。
        // Suggestion 默认 allowedPrefixes=[' '] 会过滤所有非空格/非行首前缀，
        // 对中文场景致命（Slash 已修，Emoji 漏修——勿再犯）。
        allowedPrefixes: null,
        items: ({ query }: { query: string }) => {
          const q = query.toLowerCase();
          if (!q) {
            return emojiItems.slice(0, 20);
          }
          return emojiItems.filter(
            (item) =>
              item.name.toLowerCase().includes(q) ||
              item.keywords.some((kw) => kw.toLowerCase().includes(q)),
          );
        },
        command: ({ editor, range, props }) => {
          editor.chain().focus().deleteRange(range).insertContent(props.emoji).run();
        },
        render: () => ({
          onStart: (props: EmojiSuggestSuggestionProps) => {
            emojiMenuItems.value = props.items;
            emojiMenuCommand.value = props.command;
            const rect = props.clientRect?.();
            // items 快照：props 传播滞后一帧，判空必须用当帧数据（与 Slash 同病灶）
            if (rect) emojiMenuRef.value?.show(computeMenuPosition(rect), { items: props.items });
          },
          onUpdate: (props: EmojiSuggestSuggestionProps) => {
            emojiMenuItems.value = props.items;
            emojiMenuCommand.value = props.command;
            const rect = props.clientRect?.();
            if (rect) emojiMenuRef.value?.show(computeMenuPosition(rect), { items: props.items });
          },
          onKeyDown: (props: SuggestionKeyDownProps) => {
            const { event } = props;
            if (event.key === 'Escape') {
              // stopPropagation：关 Emoji 菜单不应顺带触发 window 级 Esc
              // （焦点模式切换），与 Slash 菜单一致
              event.stopPropagation();
              emojiMenuRef.value?.hide();
              return true;
            }
            return emojiMenuRef.value?.onKeyDown(event) ?? false;
          },
          onExit: () => {
            emojiMenuRef.value?.hide();
          },
        }),
      },
    }),
    // 历史坑：`[[` 菜单曾因扩展级门控未接线而永不弹出（v1.2.43 起回归）。
    // 现门控只判代码上下文，文档路径只在 items / render 里按需读
    // options.getDocumentPath——不下沉到扩展，避免同一份状态两处维护。
    WikilinkSuggest.configure({
      suggestion: {
        // 中文无词间空格习惯（Slash/Emoji 同款教训），任意前缀后输入 [[ 都应唤出
        allowedPrefixes: null,
        items: ({ query }: { query: string }) =>
          filterWikilinkCandidates(query, options.getDocumentPath?.() ?? null),
        render: () => {
          // 异步候选刷新完成时重过滤：items() 是同步读缓存，磁盘列表到达后
          // 主动重算当前 query 的结果，菜单无缝从「缓存/空列表」切到新列表
          let currentQuery = '';
          const updateItems = () => {
            wikilinkMenuItems.value = filterWikilinkCandidates(
              currentQuery,
              options.getDocumentPath?.() ?? null,
            );
          };
          return {
            onStart: (props: WikilinkSuggestSuggestionProps) => {
              currentQuery = props.query;
              wikilinkMenuCommand.value = props.command;
              updateItems();
              const rect = props.clientRect?.();
              // allowEmpty：互链菜单是「空态即 hide」规则（useFloatingListMenu.show）
              // 的唯一豁免者——未保存文档时那句「存到文件夹后，可链接同目录文档」
              // 是用法说明，不是无结果提示；且这里先显示缓存、异步再补数据，
              // 收起会导致数据到达后无人重唤（详见 show() 注释）。
              if (rect) {
                wikilinkMenuRef.value?.show(computeMenuPosition(rect), { allowEmpty: true });
              }
              // 后台刷新同目录候选（去重并发）；菜单先显示缓存，刷新后无缝更新
              void refreshWikilinkCandidates(options.getDocumentPath?.() ?? null).then(() => {
                updateItems();
              });
            },
            onUpdate: (props: WikilinkSuggestSuggestionProps) => {
              currentQuery = props.query;
              wikilinkMenuCommand.value = props.command;
              updateItems();
              const rect = props.clientRect?.();
              // allowEmpty：同 onStart，互链菜单豁免「空态即 hide」
              if (rect) {
                wikilinkMenuRef.value?.show(computeMenuPosition(rect), { allowEmpty: true });
              }
            },
            onKeyDown: (props: SuggestionKeyDownProps) => {
              const { event } = props;
              if (event.key === 'Escape') {
                // stopPropagation：关互链菜单不应顺带触发 window 级 Esc
                //（焦点模式切换），与 Slash/Emoji 菜单一致
                event.stopPropagation();
                wikilinkMenuRef.value?.hide();
                return true;
              }
              return wikilinkMenuRef.value?.onKeyDown(event) ?? false;
            },
            onExit: () => {
              wikilinkMenuRef.value?.hide();
            },
          };
        },
      },
    }),
  ];
}
