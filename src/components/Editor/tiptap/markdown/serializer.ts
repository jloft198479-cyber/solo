/**
 * ProseMirror Document → Markdown 序列化器
 *
 * 将 ProseMirror 文档树转换为 markdown 字符串。
 * 自定义实现以精确控制输出格式，支持 GFM 表格、任务列表等扩展语法。
 */
import type { Node as PMNode, Mark, Slice } from '@tiptap/pm/model';
import { Fragment } from '@tiptap/pm/model';
import { getPluginNodeSerializers } from './plugins';
import { computeFence } from './plugins/fence';
// ZWNJ 剥离是**跨模块契约**（解析期插入 / 各读出点剥离），实现与常量统一在 ../zwnj
import { stripZwnj } from '../zwnj';
// alt 的最小转义与「插入图片」路径共用同一份规则（真理源一处，避免两套写法漂移）
import { escapeImageAlt, formatImageDims } from '../extensions/image';

// ── 序列化状态 ──────────────────────────────────────────────────

/** 三种列表容器（嵌套紧凑度判定用，见 renderContent） */
const LIST_NODE_NAMES = new Set(['bulletList', 'orderedList', 'taskList']);

/**
 * 待办项的勾选标记文本（不含前后分隔）。
 * 已勾选时保留原文大小写：大写 `[X]` 的存在感只在 marker attr 里，丢了就会被
 * 压成 `[x]`（首次保存即改文件）；用户手打勾选出来的项 marker 为 null ⇒ 写 `[x]`。
 */
function taskMarkerText(node: PMNode): string {
  if (!node.attrs.checked) return '[ ]';
  return node.attrs.marker === 'X' ? '[X]' : '[x]';
}

/** 待办项首块是空段落（`- [ ]` 后面没有正文） */
function taskItemHasEmptyFirstBlock(node: PMNode): boolean {
  const first = node.firstChild;
  return first !== null && first.type.name === 'paragraph' && first.content.size === 0;
}

/**
 * 待办项 marker：`- [x] ` / `1. [ ] `。
 * 首块为空段落时不写尾随空格（落盘成 `- [ ]` 而不是 `- [ ] `），与用户原文一致。
 */
function taskItemDelimiter(prefix: string, node: PMNode): string {
  const marker = `${prefix}${taskMarkerText(node)}`;
  return taskItemHasEmptyFirstBlock(node) ? marker : marker + ' ';
}

/**
 * 本块里哪些「成对触发」的字符必须转义——按**序列化后写出的形态**计数。
 *
 * 判据来自实测（markdown-it commonmark + sub/sup/mark/texmath，html:false）：
 *  - `x^2`（单个 ^）→ 纯文本；`a^b^c`（成对）→ 上标 ⇒ 计数 ≥2 才需转义
 *  - `价格 $5`（单个 $）→ 纯文本；`$x$`（成对）→ 行内公式 ⇒ 计数 ≥2 才需转义
 *  - `a == b`（一处 `==`）→ 纯文本；两处 `==` 才会被读成高亮 ⇒ ≥2 才需转义
 *
 * 计数来源（三缺一都会误判，审计 P2-1）：
 *  ① 文本节点的字面字符——**行内 code 的内容除外**（落在反引号里，重开不参与
 *     配对；计入反而平白转义、首存即改字节）；
 *  ② **序列化器自己写出的定界符**：每个 mathInline 记 2 个 `$`、每段连续的
 *     superscript 记 2 个 `^`、highlight 记 2 处 `==`——它们不在 textContent 里，
 *     漏记会把「一个字面 `$` + 一个行内公式」判成单个 ⇒ 不转义 ⇒ 重开时定界符
 *     与字面量重新配对：`价格\$5 对比 $x$ 公式` 整段「$5 对比 $x」被吞成一个
 *     公式（真跑复现，见 2026-10-25 核实报告）；
 *  ③ 其余行内原子（wikilink/图片/脚注引用/硬换行）语法不含这三类字符，不计。
 *
 * mark 范围的开/合按**渲染侧的真实写法**建模（renderMarks）：任何携带者都能
 * 开启范围，但**只有文本节点**能终止——不携带 mark 的原子（如图片）并不触发
 * 关闭，若按「逐节点比对」多计定界符，会平白转义、首存即改字节。
 * 单块内计算一次（renderInline 入口），供该块所有文本节点共用。
 */
function computePairEscapeFromNodes(parent: PMNode): { caret: boolean; equals: boolean; dollar: boolean } {
  let caret = 0;
  let dollar = 0;
  let eqRuns = 0;
  let inSup = false;
  let inHighlight = false;
  parent.forEach((child) => {
    const marks = child.marks;
    const sup = marks.some((m) => m.type.name === 'superscript');
    const highlight = marks.some((m) => m.type.name === 'highlight');
    if (sup && !inSup) {
      caret += 2;
      inSup = true;
    }
    if (highlight && !inHighlight) {
      eqRuns += 2;
      inHighlight = true;
    }
    if (child.isText) {
      // 文本节点才真正终止 mark 范围（见上：原子不触发关闭）
      if (!sup) inSup = false;
      if (!highlight) inHighlight = false;
      if (!marks.some((m) => m.type.name === 'code')) {
        const text = child.text ?? '';
        for (let i = 0; i < text.length; i++) {
          const c = text[i];
          if (c === '^') caret++;
          else if (c === '$') dollar++;
          else if (c === '=' && text[i + 1] === '=') {
            eqRuns++;
            i++;
          }
        }
      }
    }
    if (child.type.name === 'mathInline') dollar += 2;
  });
  return { caret: caret >= 2, equals: eqRuns >= 2, dollar: dollar >= 2 };
}

/**
 * 子列表的**第一行**会不会只剩一个 `-`（首项没有可见正文）。
 *
 * 这一行紧跟在一个有文字的段落后面时，会被 CommonMark 读成 **setext 下划线**
 * （`- A\n  - ` ⇒ 「A」变成 H2，重开即改块类型，2026-10-19 体检 P1）。
 * 故 `renderContent` 遇到这个形状必须用空行断开。
 *
 * 判据是「**没有可见正文**」而不是「内容长度为 0」（2026-10-20 复审）：
 * 只含空格的段落落盘也是 `-  `（短横 + 尾随空白），setext 下划线允许尾随空白，
 * 同样会被读成标题；只含硬换行的段落同理。ZWNJ 会在序列化时剥掉，一并算空。
 *
 * 只认 `bulletList` + `listItem`：有序列表的首行是 `1.`、待办项是 `- [ ]`，
 * 都不是合法的 setext 下划线，不需要也不应该插空行。
 */
function startsWithEmptyBulletItem(list: PMNode): boolean {
  if (list.type.name !== 'bulletList' || list.childCount === 0) return false;
  const first = list.child(0);
  if (first.type.name !== 'listItem') return false;
  const block = first.firstChild;
  return !!block && block.type.name === 'paragraph' && stripZwnj(block.textContent).trim() === '';
}

export class MarkdownSerializerState {
  /**
   * 输出分片。**刻意不累加字符串**：V8 的 `+=` 只生成惰性 ConsString（绳结），
   * 但只要做一次「需要真实字符」的读操作（`endsWith` / 下标 / `slice`），整条
   * 绳结就被摊平。每块摊平一次 ⇒ O(n²)，10 万字量级要几十秒。
   * 改为分片 push、出口一次性 join ⇒ O(n)。见 KNOWN-ISSUES §二 #18。
   */
  private chunks: string[] = [];
  private closed: PMNode | null = null;
  /**
   * 续行缩进列数（列表项内为项内容列）。
   *
   * 列表项的**续行**必须缩进到项内容列，否则块会脱出列表——
   * 例：`- 项一\n\n  ```\n  代码\n  ``` ` 若不缩进，代码块落到第 0 列，
   * 重开变成「列表 → 代码块 → 列表」三个平级块，且**二次不收敛**（每次保存都在变）。
   * 缩进量取项 marker 的内容列宽（`- ` → 2、`10. ` → 4），与 CommonMark 一致；
   * 实测缩进到内容列即留在项内，无需额外多缩（见 fixtures lists.md）。
   */
  private lineIndent = 0;
  /** 本块内需「成对」判定的字符（renderInline 入口重算一次，见 computePairEscape） */
  private pairNeeded = { caret: false, equals: false, dollar: false };
  /** 是否正在序列化表格单元格内容：`|` 在单元格里必须转义，否则会把单元格切开 */
  private inTableCell = false;
  readonly clipboard: boolean;

  constructor(options?: { clipboard?: boolean }) {
    this.clipboard = options?.clipboard ?? false;
  }

  /** 已写出内容（拼接视图）。只在出口与子 state 取用时调用，**切勿放进循环** */
  get output(): string {
    return this.chunks.length > 1 ? this.chunks.join('') : (this.chunks[0] ?? '');
  }

  /** 整体改写输出（保留原 public 字段的赋值语义） */
  set output(value: string) {
    this.chunks = value ? [value] : [];
  }

  /** 取末尾至多 n 个字符——只回溯末尾几个分片，替代对全量字符串做 endsWith */
  private tailOf(n: number): string {
    let out = '';
    for (let i = this.chunks.length - 1; i >= 0 && out.length < n; i--) {
      const c = this.chunks[i];
      if (c) out = c.length >= n ? c.slice(-n) : c + out;
    }
    return out.length > n ? out.slice(-n) : out;
  }

  /** 记录当前输出分片位置，供节点序列化器做**局部**回改（不触全量摊平） */
  markOutput(): number {
    return this.chunks.length;
  }

  /**
   * 转义标题行内末尾「空格 + 连续 #」的第一个 `#`（避免被 re-parse 当成 ATX
   * closing marker 吃掉）。只拼接 `[anchor, end)` 段——即本标题的行内内容，
   * 长度有限，不触碰已累积的全量输出。
   */
  escapeTrailingHashes(anchor: number) {
    const seg = this.chunks.length > anchor ? this.chunks.slice(anchor).join('') : '';
    let hashStart = seg.length - 1;
    while (hashStart >= 0 && seg[hashStart] === '#') hashStart--;
    // 末字符非 #（停在末位）/ 全段皆 # / 井号串前无空格 ⇒ 均无需转义
    if (hashStart < 0 || hashStart === seg.length - 1 || seg[hashStart] !== ' ') return;
    const fixed = seg.slice(0, hashStart + 1) + '\\' + seg.slice(hashStart + 1);
    this.chunks.length = anchor;
    this.chunks.push(fixed);
  }

  /**
   * 创建共享配置的子 state（用于先渲染内层再整体加前缀的节点，如 blockquote/callout）。
   * 子 state 继承 clipboard 模式，保证内层转义策略与整体一致。
   * 做成实例方法而非直接 new，避免插件模块运行时 import 本类造成循环依赖。
   */
  createChild(): MarkdownSerializerState {
    return new MarkdownSerializerState({ clipboard: this.clipboard });
  }

  /** 是否处于行首（供续行缩进判定；只看末尾一个字符，O(1)） */
  private atLineStart(): boolean {
    const tail = this.tailOf(1);
    return tail === '' || tail === '\n';
  }

  /**
   * 是否处于**块内容起点**——行首，或行首的列表 marker / 引用前缀之后。
   *
   * 为什么不能只看行首：`- \>文字` 的 `>` 紧跟在 `- ` 之后，不在「行首」，
   * 但位置等价于块内容起点——不转义就会被读成「列表项内含引用块」，文字丢失。
   * 旧版靠**无条件转义 `>`** 掩盖了这一点，按语境收敛后必须显式判定。
   *
   * ⚠️ **表格单元格内一律不是块起点**（台账 §二 #61，P1）：GFM 单元格的内容只按**行内**
   * 解析，格内根本不存在块语法（实测 markdown-it 把 `| - 项 |` 读回来是**字面文本**
   * `- 项`、不是列表）。而 `cellToText` 是在**子状态**里渲染格内内容的，子状态输出为空
   * ⇒ 不加这道守卫就会走到下面的 `prefix === ''` ⇒ `true` ⇒ 给格首的 `-` / `+` / `>` /
   * `#` / `1.` 平白加一层反斜杠：**渲染一模一样、用户看不见，只有文件字节被改**。
   * 触发面不需要用户误操作——**任何别的编辑器写的表格**只要某格以这些字符起头，打开→
   * 保存即被改写（正是 B1「按语境转义」清过的那类漂移的残留口子）。
   * 注：格内**必须**的 `\|` 转义走另一条规则（`markTableCell()` / 行内 code 分支），
   * 行内**恒需**转义（`*` `` ` `` `[` `~`）也不受影响——它们与「块起点」无关。
   *
   * 只看当前行前缀（回看 64 字符足够放下 marker + 引用前缀；超过则必是行中间）。
   */
  private atBlockStart(): boolean {
    if (this.inTableCell) return false;
    if (this.closed !== null) return true; // 前一块已关闭、换行未写出 ≡ 行首
    const tail = this.tailOf(64);
    const nl = tail.lastIndexOf('\n');
    const prefix = nl >= 0 ? tail.slice(nl + 1) : tail;
    if (prefix === '') return true;
    // 列表 marker（可带缩进）：`- ` `* ` `+ ` `1. ` `1) `，含 task 勾选框
    if (/^\s*(?:[-*+]|\d{1,9}[.)])\s+(?:\[[ xX]\]\s+)?$/.test(prefix)) return true;
    // 引用前缀：`> ` / `> > ` / `>>>` 等
    return /^\s*(?:>\s*)+$/.test(prefix);
  }

  /** 标记「接下来渲染的是表格单元格内容」⇒ `|` 参与转义（否则会把单元格切开） */
  markTableCell() {
    this.inTableCell = true;
  }

  /** 是否正在序列化表格单元格内容（供节点序列化器按上下文转义，如 image 的 alt 尺寸后缀） */
  get isInTableCell(): boolean {
    return this.inTableCell;
  }

  /**
   * 表格单元格内的 `|` 一律写成 `\|` —— **含 href / title / latex / 互链别名 /
   * 脚注 label 这些不经 escapeInline 的属性与定界符通道**（文本 / code / alt
   * 通道另有各自的转义点）：GFM 切列时才还原 `\|`，裸 `|` 会把该行切出多余列，
   * 公式 / 互链 / 链接当场劈开且不可逆（审计 P1-1）。读侧零改动——markdown-it
   * 的 escapedSplit 会把 `\|` 还原成 `|` 再交给行内解析。
   */
  escapeCellPipe(text: string): string {
    return this.inTableCell ? text.replace(/\|/g, '\\|') : text;
  }

  /**
   * 写入文本。行首自动补 `lineIndent` 缩进（文本内含换行时**每行**都补）——
   * 这是「列表项内的块留在项内」的唯一机制，块序列化器无需各自关心缩进。
   *
   * 空行不补（避免行尾空格）。`lineIndent === 0`（绝大多数场景）走原路径，零额外开销。
   */
  write(text: string) {
    this.flushClose();
    if (!text) return;
    if (this.lineIndent <= 0) {
      this.chunks.push(text);
      return;
    }
    const atStart = this.atLineStart();
    // 常见路径：不在行首、且文本不含换行 ⇒ 无需补缩进，跳过 split/join
    if (!atStart && !text.includes('\n')) {
      this.chunks.push(text);
      return;
    }
    const pad = ' '.repeat(this.lineIndent);
    const lines = text.split('\n');
    for (let i = 0; i < lines.length; i++) {
      if ((i === 0 ? atStart : true) && lines[i]) lines[i] = pad + lines[i];
    }
    this.chunks.push(lines.join('\n'));
  }

  /** 写入一行（末尾加换行） */
  writeLine(text: string) {
    this.write(text + '\n');
  }

  /** 确保输出以换行结尾 */
  ensureNewline() {
    const tail = this.tailOf(1);
    if (tail && tail !== '\n') this.chunks.push('\n');
  }

  /** 关闭段落（延迟写入换行，用于列表紧凑模式判断） */
  closeBlock(node: PMNode) {
    this.closed = node;
  }

  flushClose(extra = 0) {
    if (!this.closed) return;
    this.closed = null;
    this.ensureNewline();
    if (extra > 0) this.chunks.push('\n'.repeat(extra));
  }

  /** 增加空行分隔 */
  blankLine() {
    this.flushClose();
    this.ensureNewline();
    if (this.tailOf(2) !== '\n\n') this.chunks.push('\n');
  }

  /** 序列化 inline 内容 */
  renderInline(parent: PMNode) {
    const codeDelims = this._precomputeCodeDelims(parent);
    // 成对触发的转义判定按**整块**算（文本节点边界会切碎一对符号，只看单节点会
    // 漏判），且必须按**写出的形态**计数：文本字面量 + 序列化器将写出的定界符
    // （mathInline 的 `$`、sup/highlight 的 `^`/`==`）——只数 textContent 会把
    // 「字面 $ + 行内公式」判成单个而不转义，重开配对错位、内容被吞（P2-1）
    this.pairNeeded = computePairEscapeFromNodes(parent);
    parent.forEach((child, _offset, index) => {
      if (child.isText) {
        this.renderMarks(child, parent, index, true, codeDelims);
        const hasCodeMark = child.marks.some((mark) => mark.type.name === 'code');
        if (hasCodeMark) {
          // 行内 code 内容按字面写出（不做内联转义），但**表格单元格内的 `|` 例外**：
          // GFM 规定表格里的 `|` 即使位于 code span 也必须写成 `\|`，否则重开时
          // markdown-it 的表格规则会在此切列，该行竖线之后的文字被当新列**丢弃**
          // （`| A | `WM_MOVE|WM_MOVING` 调它 |` 丢掉「WM_MOVING 调它」）。
          // 注：解析侧无需配套（裸 `|` 在 GFM 里本来就非法，GitHub 同样切列）——
          // 这里只负责不再产出「solo 自己读回来会坏」的文件。
          let text = stripZwnj(child.text ?? '');
          if (this.inTableCell) text = text.replace(/\|/g, '\\|');
          this.write(text);
        } else {
          this.write(this.escapeInline(child.text ?? ''));
        }
        this.renderMarks(child, parent, index, false, codeDelims);
      } else {
        this.renderMarks(child, parent, index, true, codeDelims);
        this.renderNode(child);
        this.renderMarks(child, parent, index, false, codeDelims);
      }
    });
  }

  /**
   * 把一棵**块级子树拍平成行内文本**——只保文字、丢掉一切块级语法与装饰。
   *
   * 用途只有一个：表格单元格（见 `cellToText`）。GFM 单元格只能表达行内内容，
   * 把块级语法写进去必然不收敛（台账 §二 #60 实测）：`$$…$$` 重开变 `$…$` 且 latex
   * 被塞进 `<br>`、围栏代码降级成行内码并把语言名并进正文、callout 退化成裸 `> [!NOTE]`。
   *
   * 递归规则（依据各节点的 `content` 表达式，2026-10-11 逐个核过）：
   *  · **textblock 直接取行内内容** —— `paragraph`/`heading`（`inline*`）与
   *    `codeBlock`/`mathBlock`/`mermaidBlock`（`text*`）的文字都在 content 里，
   *    `renderInline` 一步拿到，围栏 / `$$` / ```mermaid 这些**外衣自然丢掉**；
   *  · **其余容器继续下钻** —— `bulletList`/`orderedList`/`taskList`/`blockquote`/
   *    `callout` 都是 `block+` 语义容器，标记（`- ` / `1. ` / `[ ] ` / `> `）由各自
   *    的序列化器写出，不走它们就不会进输出；
   *  · ⚠️ **`callout.title` 存在 attrs 里**（不在 content）⇒ 必须显式补写，否则丢字。
   *
   * ⚠️ **分隔符补在每一层兄弟块之间**（2026-10-11 第二次订正，台账 §二 #60）：
   * 只在格的直接子块之间补，容器**内部**的兄弟块仍会首尾黏连（实测
   * `taskList[买奶✓, 写码]` ⇒ `买奶写码`、`bulletList[第一项, 第二项]` ⇒ `第一项第二项`）
   * —— 字符没少但**词与词的边界丢了**，属内容变形。⇒ 递归里同样补。
   *
   * 分隔符统一用 `<br>`：它是 **GFM 单元格里唯一被各家渲染器认可的换行写法**
   * （尾随空格与反斜杠在格内普遍失效；Typora / GitHub / VS Code 预览一致支持），
   * 且**读侧已由 parser 的 `inSingleLineContainer` 分支认回**（`<br>` → `hardBreak`）
   * ⇒ 写出去的东西自己读得回来（此前是单向约定，重开屏幕上是字面标签，台账 §二 #63）。
   *
   * 与「先渲染再剥前缀」路线的区别：那条要逐类处理块语法、漏一类就漏一类；这条按
   * 「是 textblock 就拿文字、不是就下钻」两条规则一刀切，新增块类型**默认被拍平**，
   * 不会因为忘了登记而把块语法漏进单元格（退化安全）。
   *
   * @returns 该子树拍平后的行内文本（不含首尾空白）
   */
  renderFlattenedInline(node: PMNode): string {
    if (node.isTextblock) {
      const s = this.createChild();
      s.markTableCell();
      s.renderInline(node);
      return s.output.trim();
    }
    const parts: string[] = [];
    if (node.type.name === 'callout') {
      const title = typeof node.attrs.title === 'string' ? node.attrs.title.trim() : '';
      // ⚠️ 标题在 **attrs** 里（不在 content），不显式补写就会丢字
      if (title) parts.push(this.escapeInline(stripZwnj(title)));
    }
    node.forEach((child) => parts.push(this.renderFlattenedInline(child)));
    return parts.filter(Boolean).join('<br>');
  }

  /**
   * 已开启的 marks，**按打开时间排序**（不是 schema 的 rank 序）。
   *
   * 关闭时必须逆此序（后开先关），定界符才会落在正确的嵌套层。
   * 反例：`*foo [bar](/url)*` 的 doc 是 `T"foo"[italic] T"bar"[link,italic]`，
   * 两个 mark 的打开顺序为 italic → link，但数组序（schema rank）为 link → italic
   * （`link` rank 0 < `italic` rank 3）。若照数组逆序关，link 的收尾 `](…)` 会写在
   * italic 的 `*` **之前**，输出 `*foo [bar*](/url)` —— 语法当场损坏。
   * 见 `KNOWN-ISSUES.md` §二 #11-A。
   */
  private activeMarks: Mark[] = [];

  /** 写入单个 mark 的定界符：code 走反引号围栏（含内容含反引号时的加长计算），其余走 markDelimiter */
  private writeMarkDelim(
    mark: Mark,
    opening: boolean,
    node: PMNode,
    parent: PMNode,
    index: number,
    codeDelims?: Map<number, { open: string; close: string }>,
  ) {
    if (mark.type.name !== 'code') {
      this.write(this.markDelimiter(mark, opening));
      return;
    }
    const delims = codeDelims?.get(index) ?? this._codeSpanDelims(node, parent, index);
    this.write(opening ? delims.open : delims.close);
  }

  /** 开启/关闭 marks（关闭按「打开顺序」逆序，理由见 activeMarks） */
  private renderMarks(node: PMNode, parent: PMNode, index: number, opening: boolean, codeDelims?: Map<number, { open: string; close: string }>) {
    const marks = node.marks;

    if (opening) {
      const fresh = marks.filter((mark) => !mark.isInSet(this.activeMarks));
      if (fresh.length > 1) this.sortOpeningMarks(fresh, parent, index);
      for (const mark of fresh) {
        // 追加而非 addToSet：数组即「打开时间栈」，关闭时要靠它定序
        this.activeMarks = [...this.activeMarks, mark];
        this.writeMarkDelim(mark, true, node, parent, index, codeDelims);
      }
      return;
    }

    const next = this.findNextNonToken(parent, index);
    for (let i = this.activeMarks.length - 1; i >= 0; i--) {
      const mark = this.activeMarks[i];
      if (!mark.isInSet(marks)) continue; // 本节点不含此 mark（防御）
      if (next && mark.isInSet(next.marks)) continue; // 下一节点延续，不关
      this.activeMarks = this.activeMarks.filter((m) => !m.eq(mark));
      this.writeMarkDelim(mark, false, node, parent, index, codeDelims);
    }
  }

  /**
   * 同一节点**同时开启**多个 mark 时，决定定界符的先后（谁在外层）。
   *
   * 为什么不能用 `node.marks` 的数组序：那是 schema 的 marks **定义序（rank）**，
   * 与真实嵌套层次无关（关闭侧「后开先关」修的就是同一类误用，见 activeMarks 注释）。
   * 开启侧此前一直按 rank 序写，于是「外层 mark 的 rank 更大」时，外层定界符被写到
   * 内层**之前** ⇒ 定界符交叉 ⇒ 外层格式降级成字面字符，且**不报错**（数据损失级）：
   *   `**[a](b) c**` → `[**a](b) c**`（bold 消失，且二次不收敛）
   *   `*[a](b) c*` / `~~[a](b) c~~` / `==[a](b) c==` 同类
   *   `==`x`==` → `` `==x==` ``（同范围，code 被写到外层，高亮变字面）
   *
   * 判据（两条，顺序固定）：
   *  ① **延续终点更晚者先开**（＝范围更宽＝更外层）。终点按本块内该 mark 的
   *     连续延续计算；只对「本节点新开启」的 mark 求值，扫描长度摊还到 O(n)。
   *  ② 终点相同（同范围）时 **`code` 恒排最后**——code 的内容是**字面量**，被别的
   *     定界符包住就会把对方的定界符写成字面字符。其余同范围 mark（如 link 与 bold
   *     精确等长）先后不影响渲染，返回 0 交稳定排序保持原 rank 序，避免无谓漂移。
   */
  private sortOpeningMarks(fresh: Mark[], parent: PMNode, index: number) {
    const endOf = new Map<Mark, number>();
    for (const mark of fresh) {
      let end = index;
      while (end + 1 < parent.childCount && mark.isInSet(parent.child(end + 1).marks)) end++;
      endOf.set(mark, end);
    }
    fresh.sort((a, b) => {
      const ea = endOf.get(a)!;
      const eb = endOf.get(b)!;
      if (ea !== eb) return eb - ea;
      const ca = a.type.name === 'code';
      const cb = b.type.name === 'code';
      if (ca !== cb) return ca ? 1 : -1;
      return 0;
    });
  }

  /** 预计算 code span 分隔符组，O(N) 一次扫描替代 _codeSpanDelims 的 O(N²) 扫描 */
  private _precomputeCodeDelims(parent: PMNode): Map<number, { open: string; close: string }> {
    const cache = new Map<number, { open: string; close: string }>();
    let i = 0;
    const count = parent.childCount;
    while (i < count) {
      const child = parent.child(i);
      if (child.isText && child.marks.some(m => m.type.name === 'code')) {
        let start = i;
        while (start > 0) {
          const prev = parent.child(start - 1);
          if (!prev.isText || !prev.marks.some(m => m.type.name === 'code') || !this._hasSameCodeMarkSet(prev, child)) break;
          start--;
        }
        let end = i;
        while (end < count - 1) {
          const next = parent.child(end + 1);
          if (!next.isText || !next.marks.some(m => m.type.name === 'code') || !this._hasSameCodeMarkSet(next, child)) break;
          end++;
        }
        let content = '';
        for (let j = start; j <= end; j++) content += parent.child(j).text ?? '';
        const delims = codeSpanDelimiters(content);
        for (let j = start; j <= end; j++) cache.set(j, delims);
        i = end + 1;
      } else {
        i++;
      }
    }
    return cache;
  }

  /** 计算 code span 的开/关分隔符（处理内容含反引号、首尾空白等边界） */
  private _codeSpanDelims(node: PMNode, parent: PMNode, index: number): { open: string; close: string } {
    let startIdx = index;
    while (startIdx > 0) {
      const prev = parent.child(startIdx - 1);
      if (!prev.isText) break;
      if (!prev.marks.some(m => m.type.name === 'code')) break;
      if (!this._hasSameCodeMarkSet(prev, node)) break;
      startIdx--;
    }
    let endIdx = index;
    while (endIdx < parent.childCount - 1) {
      const next = parent.child(endIdx + 1);
      if (!next.isText) break;
      if (!next.marks.some(m => m.type.name === 'code')) break;
      if (!this._hasSameCodeMarkSet(next, node)) break;
      endIdx++;
    }
    let content = '';
    for (let i = startIdx; i <= endIdx; i++) {
      content += parent.child(i).text ?? '';
    }
    return codeSpanDelimiters(content);
  }

  private _hasSameCodeMarkSet(a: PMNode, b: PMNode): boolean {
    const aCode = a.marks.filter(m => m.type.name === 'code');
    const bCode = b.marks.filter(m => m.type.name === 'code');
    if (aCode.length !== bCode.length) return false;
    for (let i = 0; i < aCode.length; i++) {
      if (!aCode[i].eq(bCode[i])) return false;
    }
    return true;
  }

  private markDelimiter(mark: Mark, _opening: boolean): string {
    switch (mark.type.name) {
      case 'bold': return '**';
      case 'italic': return '*';
      case 'strike': return '~~';
      case 'code': return '`';
      case 'highlight': return '==';
      case 'superscript': return '^';
      case 'subscript': return '~';
      case 'dim': return _opening ? '<span class="mk-dim">' : '</span>';
      case 'link': {
        if (_opening) return '[';
        // stripZwnj：href 是属性通道（不经过 escapeInline）——解析期插的 ZWNJ 会落进
        // attrs 并原样写进用户文件的地址里（`[标题](https://x.com/a，**b**.md)` 实测中招）
        // escapeCellPipe：单元格内 href 的 `|` 会切列（P1-1，与文本/code 的 `\|` 同口径）
        const href = this.escapeCellPipe(escapeLinkDestination(stripZwnj(mark.attrs.href as string)));
        // stripZwnj：link 的 title 同样走属性通道（不经过 escapeInline）
        const title = mark.attrs.title ? stripZwnj(mark.attrs.title as string) : '';
        return `](${href}${title ? ` "${this.escapeCellPipe(escapeLinkTitle(title))}"` : ''})`;
      }
      // ⚠️ default 分支是**数据损失出口**，不是「未知类型兜底」：
      // mark 无 case ⇒ 开闭都不写 ⇒ 文本在、格式静默消失（用户看不出已丢）。
      // 加新 mark 时若漏在这里，探针会报「往返丢 mark」——
      // 防线见 `__tests__/schema-contract.spec.ts` 与 `mark-delimiter-coverage.spec.ts`。
      // 唯一可接受的落空是「该 mark 无 markdown 载体」——那就**不该进 schema**。
      default: return '';
    }
  }

  /** 查找下一个非 token 节点（用于判断 mark 是否需要关闭） */
  private findNextNonToken(parent: PMNode, index: number): PMNode | null {
    // ProseMirror 中所有子节点都是真实节点，不存在需要跳过的 token。
    // 直接返回下一个兄弟节点，若无则返回 null。
    const nextIndex = index + 1;
    return nextIndex < parent.childCount ? parent.child(nextIndex) : null;
  }

  private escapeInline(text: string): string {
    // 判断当前是否处于行首位置（需要额外转义行首特殊字符）
    // this.closed 不为 null 表示前一个块已关闭但换行尚未写入，等效于行首
    // 末字符取分片尾部（O(1)），不读全量 output —— 本函数每个文本节点都跑，是头号热点
    const tail = this.tailOf(1);
    const atLineStart = this.closed !== null || tail === '' || tail === '\n';

    let result = escapeBackslashes(text);

    // `_` 选择性转义（B1/B2）：必须在 `\` 转义**之后**（否则自己产出的 `\_`
    // 会被二次转义成 `\\_`，parse 后还原为 `\` + 未转义 `_`，反而变斜体）；
    // 后续类转义不含 `_` 与 `\`，`\_` 产物可安全穿过
    if (result.includes('_')) result = escapeUnderscores(result);

    if (this.clipboard) {
      // 剪贴板模式：轻量转义。核心语法 + `_~[]<>`（出站粘到 Obsidian/Typora
      // 不被重新解释为斜体/删除线/链接样式/HTML）；`_` 由 escapeUnderscores 处理
      result = result.replace(/([`*~[\]<>])/g, '\\$1');
      // 单元格内 `|` 照样切列（GFM 语义与粘贴目标无关），轻量转义不等于裸奔
      if (this.inTableCell) result = result.replace(/\|/g, '\\|');
      if (atLineStart) {
        result = result.replace(/^([#+\-.>=])/, '\\$1');
      }
      result = result.replace(/\n([#+\-.>=])/g, '\n\\$1');
    } else {
      // 文件保存模式：**只转义「不转义就会改变解析」的字符**。
      // 旧版无条件转义 `` ` [ ] ( ) * ~ ^ = | $ < > { } ``，后果是「首次保存即改文件」：
      // `List<String>`→`List\<String\>`、`foo(a, b)`→`foo\(a, b\)`、`x^2`→`x\^2`。
      // 实测（markdown-it commonmark + sub/sup/mark/texmath，html:false）逐类定性：
      //   恒需转义：`` ` ``（代码区间）、`[`（链接/图片）、`*`（强调）、`~`（删除线/下标）
      //   成对才需：`^` `=` `$`（单个 `x^2` / `x = 1` / `价格 $5` 都是纯文本）
      //   视位置才需：`]` 仅链接文本内（`[a]b](u)` 会让链接失效）、`|` 仅表格单元格内
      //   无需转义：`(` `)` `{` `}` 是字面量；`<` 仅自动链接形态需转义（见下）
      // 剪贴板模式不在此列——它的目标是粘进微信/Word 等外部编辑器，语义不同。
      result = result.replace(/([`[*~])/g, '\\$1');
      if (this.pairNeeded.caret) result = result.replace(/\^/g, (m) => '\\' + m);
      if (this.pairNeeded.equals) result = result.replace(/==/g, (m) => m.replace(/=/g, '\\='));
      if (this.pairNeeded.dollar) result = result.replace(/\$/g, (m) => '\\' + m);
      // `<` 只在可能被读成自动链接时转义（`<https://x>` / `<a@b.com>`）。
      // 形如 `<String>` `<u>` 的「像标签」文本在 html:false 下是字面量，转义反而是噪音。
      result = result.replace(/<(?=[a-zA-Z][a-zA-Z0-9+.-]*[@:])/g, '\\<');
      // `]` 仅在链接文本内需转义：`[` 由 link mark 定界符裸写，文本里的 `]` 会提前闭合
      if (this.activeMarks.some((m) => m.type.name === 'link')) {
        result = result.replace(/\]/g, '\\]');
      }
      if (this.inTableCell) result = result.replace(/\|/g, '\\|');
      // `&` 后跟**实体形态**时转义（`&amp;` / `&#65;` / `&#x42;`）。
      // 为什么要拦：parser 会把实体解码成字面字符，若原样写回，就是「层层剥皮」——
      // 源文件 `&amp;lt;` → 首次保存 `&lt;` → 再开再存 `<`（每次保存都在变，不收敛）。
      // 转义成 `\&lt;` 后重开还原为字面 `&lt;`，收敛且不丢一层。
      // 注：普通 `&`（`A&B` / `AT&T`）后面不跟 `;` 形态，不受影响。
      result = result.replace(/&(?=[a-zA-Z][a-zA-Z0-9]*;|#[0-9]+;|#[xX][0-9a-fA-F]+;)/g, '\\&');
      // 块内容起点：块语法起始符需转义。判据是 atBlockStart()（行首 **或** 列表
      // marker / 引用前缀之后），不是单纯行首——`- \>x` 的 `>` 紧随 marker，
      // 漏判即被读成嵌套引用块。实测（markdown-it commonmark）修正两处旧偏差：
      //   ① 行首单独的 `.` **不是**语法（`.text` 仍是段落）⇒ 不必转义；
      //   ② 而「数字 + `.`/`)` + 空白」**是**有序列表（`1.` `1)` `12.` 皆然，
      //      段首 `1. ` 可中断段落而 `- ` 不可）⇒ 旧版只转义首字符、漏了数字开头，
      //      于是 `1\. 文字` 这类转义过的段首在保存后会被读回列表（丢结构）。
      if (this.atBlockStart()) {
        result = result.replace(/^([#+\->])/, '\\$1');
        result = result.replace(/^(\d{1,9})([.)])(?=\s|$)/, '$1\\$2');
      }
      // ⚠️ **格内一律不做「按 `\n` 判行首」的转义**（2026-10-11 第二次订正，台账 §二 #61）：
      // 下面三条都以 `\n` 为行界，而**格内的 `\n` 不是行** —— `cellToText` 会在最后把它们
      // 统一换成 `<br>`（合规的格内换行写法）。上面 `atBlockStart()` 那道守卫只管得住
      // `^` 锚定的两条，管不住这三条 ⇒ 于是多行内容（`text*` 容器的文字天然含 `\n`）的
      // **第二行起仍被平白加反斜杠**：实测格内多行 `codeBlock` R1=`…<br>\- 行二…`、
      // R2=`…<br>- 行二…` ⇒ **R1≠R2，首存即改文件**（正是 #61 要清的那类漂移）。
      // 门控安全性与 `atBlockStart()` 同源：格内那点转义**永远不会被需要**。
      if (!this.inTableCell) {
        result = result.replace(/\n([#+\->])/g, '\n\\$1');
        result = result.replace(/\n(\d{1,9})([.)])(?=\s|$)/g, '\n$1\\$2');
        // 整行 `=` 是 setext 标题下划线（H1）：`bar\n===` 会被读成「bar」是一级标题。
        // 必须与行内 `==高亮==` 的成对判定分开——`===` 只有**一个** `==` run，
        // pairNeeded.equals 判为「不成对」而放行，但它在行首是块级语法。
        // 判据收紧到「整行只有 `=` 与尾随空白」，避免 `= foo` 这类普通文本被误伤。
        result = result.replace(/(^|\n)(=+)(?=[ \t]*(?:\n|$))/g, '$1\\$2');
      }
    }

    // ZWNJ 仅供解析阶段使用，序列化时移除以避免污染输出
    return stripZwnj(result);
  }

  /** 序列化节点 */
  renderNode(node: PMNode) {
    const handler = nodeSerializers[node.type.name];
    if (handler) {
      handler(this, node);
    } else {
      // 未知节点 → 按文本序列化
      if (node.isTextblock) {
        this.renderInline(node);
        this.closeBlock(node);
      } else {
        this.renderContent(node);
      }
    }
  }

  /** 递归序列化子节点 */
  renderContent(parent: PMNode) {
    // 列表项内「文本块 → 子列表」用单换行（紧凑嵌套）。此前一律插空行，后果有两层：
    // ① 列表被读成 loose（外部渲染留白变化）；② 每次保存都把文件重写一遍。
    // CommonMark 实测：子列表缩进到项内容列即留在项内，空行并非必需。
    // 见 fixtures 登记表 lists.md / real-world.md（修好后对应登记须删除）。
    // 注：首块空段落不再跳过（跳过补丁随 schema 放开 `block+` 删除，台账 §二 #30）——
    // schema 不再逼出占位段后，项内空段只能是用户手造，按空行语义落盘，
    // 与 doc / 引用块内空段同款策略（serializer paragraph 分支）。
    const tightChildList = parent.type.name === 'listItem' || parent.type.name === 'taskItem';
    let prev: PMNode | null = null;
    parent.forEach((child, _offset) => {
      if (prev && child.isBlock) {
        if (prev.type.name === 'horizontalRule' && child.type.name === 'horizontalRule') {
          this.ensureNewline();
        } else if (tightChildList && LIST_NODE_NAMES.has(child.type.name)) {
          // 空首子项的第一行只剩 `-`，紧跟段落会被读成 setext 下划线 ⇒ 必须空行断开；
          // 其余嵌套保持紧凑单换行（普通列表输出不受影响）
          const setextRisk =
            prev.type.name === 'paragraph' &&
            prev.content.size > 0 &&
            startsWithEmptyBulletItem(child);
          if (setextRisk) this.blankLine();
          else this.ensureNewline();
        } else {
          this.blankLine();
        }
      }
      prev = child;
      this.renderNode(child);
    });
  }

  /** 序列化列表 */
  renderList(
    node: PMNode,
    getDelim: (index: number, node: PMNode) => string,
    itemIndentWidth?: (delim: string) => number,
  ) {
    node.forEach((child, _offset, index) => {
      if (index > 0) this.ensureNewline();
      const delim = getDelim(index, child);
      // marker 行的缩进由 write 按外层 lineIndent 补（不再自己拼空格串）
      this.write(delim);
      // 本项内容列 = 外层缩进 + marker 宽度。marker 宽度即项内容的起始列：
      // `- ` → 2、`1. ` → 3、`10. ` → 4（有序列表第 10 项起变宽，固定值会让
      // 子列表脱出父项）；task 项的勾选框属内容，由 itemIndentWidth 特判为 2。
      const width = itemIndentWidth ? itemIndentWidth(delim) : delim.length;
      const prevIndent = this.lineIndent;
      this.lineIndent = prevIndent + width;
      this.renderContent(child);
      this.lineIndent = prevIndent;
    });
  }
}

// ── 节点序列化器 ──────────────────���─────────────────────────────

export type NodeSerializer = (state: MarkdownSerializerState, node: PMNode) => void;

const nodeSerializers: Record<string, NodeSerializer> = {
  doc(state, node) {
    state.renderContent(node);
  },

  paragraph(state, node) {
    if (node.childCount === 0) {
      // 空段落零输出：空段落本无 markdown 载体（空行不产生段落），历史写法
      // U+00A0 会把不可见垃圾原样落盘——TrailingNode 在文档以列表结尾时必补
      // 一个空段 ⇒ 文件尾必多一行 NBSP（KNOWN-ISSUES §二 #29 症状②）。
      // 现行为：尾部空段被 serializeMarkdown 的尾换行规范化吸收；中途空段留
      // 一个干净空行（重开按 markdown 语义归一，与主流编辑器一致）；空列表项
      // `- ` 首轮即真收敛（旧写法首轮漂移成 `- \u00a0`）。
      state.closeBlock(node);
      return;
    }

    state.renderInline(node);
    state.closeBlock(node);
  },

  heading(state, node) {
    const marker = '#'.repeat(node.attrs.level);
    state.write(marker + ' ');
    const anchor = state.markOutput();
    state.renderInline(node);
    // 转义行末 #（前有空格），避免被 re-parse 当成 ATX closing marker 吃掉
    state.escapeTrailingHashes(anchor);
    state.closeBlock(node);
  },

  blockquote(state, node) {
    // 序列化引用块：逐行添加 > 前缀
    const inner = state.createChild();
    inner.renderContent(node);
    const text = inner.output.replace(/\n$/, '');
    const lines = text.split('\n');
    for (const line of lines) {
      // 空行输出干净的 ">"（不带尾随空格）——callout 序列化器同款（B10）；
      // 尾随空白是首存字节漂移与 git diff 噪音源（审计 B-2）
      state.writeLine(line ? `> ${line}` : '>');
    }
    state.closeBlock(node);
  },

  bulletList(state, node) {
    // 容器可同时容纳普通项与待办项（见 editor-extensions 的 content 放开），
    // 故 marker 逐项决定：待办项必须带上勾选框，否则 checked 状态在往返中被抹平。
    state.renderList(
      node,
      (_index, child) => {
        if (child.type.name !== 'taskItem') return '- ';
        return taskItemDelimiter('- ', child);
      },
      // 勾选框属于列表项内容，marker 实际是 '- '（宽 2）
      () => 2,
    );
  },

  orderedList(state, node) {
    const start = node.attrs.start ?? 1;
    state.renderList(
      node,
      (index, child) => {
        const marker = `${start + index}. `;
        if (child.type.name !== 'taskItem') return marker;
        return taskItemDelimiter(marker, child);
      },
      // 缩进宽度只算 marker（勾选框属内容）：有勾选框时取 '[' 之前的长度
      (delim) => {
        const checkboxAt = delim.indexOf('[');
        return checkboxAt >= 0 ? checkboxAt : delim.length;
      },
    );
  },

  listItem(state, node) {
    state.renderContent(node);
  },

  taskList(state, node) {
    state.renderList(
      node,
      (_index, child) => taskItemDelimiter('- ', child),
      // checkbox 是列表项内容而非 marker，实际 marker 是 '- '（宽 2）
      () => 2,
    );
  },

  taskItem(state, node) {
    state.renderContent(node);
  },

  codeBlock(state, node) {
    const lang = node.attrs.language || '';
    const content = stripZwnj(node.textContent);
    // CommonMark: backtick fence 的 info string 不能含反引号,
    // 遇到含反引号的 language 时改用 ~~~ fence
    const hasLangBackticks = lang.includes('`');
    const fenceChar = hasLangBackticks ? '~' : '`';
    const fence = computeFence(content, fenceChar);
    state.writeLine(fence + lang);
    state.writeLine(content);
    state.writeLine(fence);
    state.closeBlock(node);
  },

  horizontalRule(state, node) {
    state.writeLine('---');
    state.closeBlock(node);
  },

  hardBreak(state) {
    state.write('  \n');
  },

  image(state, node) {
    // stripZwnj：alt / title 是**属性通道**——解析期插的 ZWNJ 会落进 attrs，
    // 这里**不经过** escapeInline，不剥就写进用户文件（台账 §二 #32 / 敏感区 #23④）
    // escapeImageAlt：alt 里的 `[` `]` `` ` `` 不转义会打破 image 语法括号配对，
    // 重开整张图退化成字面文本（台账 §二 #38）
    const alt = escapeImageAlt(stripZwnj(node.attrs.alt || ''));
    const title = node.attrs.title ? stripZwnj(node.attrs.title as string) : undefined;
    // stripZwnj：src 同走属性通道，漏剥则隐形字符落进用户文件的路径里；
    // escapeCellPipe：单元格内 src / title / alt 的 `|` 都会切列（P1-1，
    // alt 含 `|WxH` 尺寸后缀，原先只有 alt 一条通道转义）
    const src = state.escapeCellPipe(escapeLinkDestination(stripZwnj(node.attrs.src || '')));
    const dims = formatImageDims(node.attrs.width, node.attrs.height);
    // 有尺寸时输出 `![alt|WxH](src)`，无尺寸时输出 `![alt](src)`
    let altWithDims = dims ? `${alt}|${dims}` : alt;
    // 表格单元格内：`|`（含 `|WxH` 的分隔符本身）会切列，必须转义 —— 重开时
    // markdown-it 的表格规则把 `\|` 还原成 `|`，alt 与尺寸后缀都能正确读回
    altWithDims = state.escapeCellPipe(altWithDims);
    if (title) {
      state.write(`![${altWithDims}](${src} "${state.escapeCellPipe(escapeLinkTitle(title as string))}")`);
    } else {
      state.write(`![${altWithDims}](${src})`);
    }
  },

  // ── 表格 ──

  table(state, node) {
    const rows: PMNode[] = [];
    node.forEach((row) => rows.push(row));
    if (rows.length === 0) return;

    // 列数取**各行最大值**，不能只看表头（rows[0]）。
    // 为什么：schema 不约束各行格数相等（HTML 粘贴带 colspan/rowspan 可造出「表头 2 格 +
    // 数据行 3 格」），此时分隔行会按 3 列写出而表头只有 2 格 ⇒ GFM 判「分隔行与表头
    // 格数不一致」⇒ **整张表退化成纯文本**；反之若按表头截断，多出的格内容直接丢。
    // 取最大值 + 逐行补齐（见下）两个方向都不丢。
    const colCount = rows.reduce((max, row) => Math.max(max, row.childCount), 0);
    if (colCount === 0) return;

    // 每列对齐（A3）：取该列**首个非空** align（表头未设时回落到数据行，
    // 与 Tiptap Table 扩展的判定一致）。schema 值域 'left'|'right'|'center'|null。
    const colAligns: (string | null)[] = Array(colCount).fill(null) as (string | null)[];
    for (const row of rows) {
      row.forEach((cell, _offset, colIndex) => {
        if (colAligns[colIndex] == null && cell.attrs.align) {
          colAligns[colIndex] = cell.attrs.align as string;
        }
      });
    }

    // 计算每列最大宽度（B5：按显示宽度——东亚宽字符记 2，含中文的列视觉对齐）
    const colWidths: number[] = Array(colCount).fill(3); // 最小3（分隔行 ---）
    for (const row of rows) {
      row.forEach((cell, _offset, colIndex) => {
        const text = cellToText(state, cell);
        colWidths[colIndex] = Math.max(colWidths[colIndex], visualWidth(text));
      });
    }

    // 序列化每行
    for (let r = 0; r < rows.length; r++) {
      const row = rows[r];
      const cells: string[] = [];
      row.forEach((cell, _offset, colIndex) => {
        const text = cellToText(state, cell);
        cells.push(padEndVisual(text, colWidths[colIndex]));
      });
      // 格数不足的行补齐到 colCount（**表头也补**）——GFM 要求分隔行的格数与表头一致，
      // 且各行格数不齐时多余的格会被丢弃；补空是唯一两个方向都不丢的写法。
      // `colWidths` 长度已是 colCount 且只增不减，故此处索引恒在界内（旧代码里
      // 「越界取到 undefined ⇒ alignDelimiter 的 `-`.repeat(NaN) = 空片段」的路径
      // 被这一处根因修复从结构上消掉了，无需再叠加 NaN 守卫）。
      while (cells.length < colCount) cells.push(padEndVisual('', colWidths[cells.length]));
      state.writeLine('| ' + cells.join(' | ') + ' |');

      // 在第一行（表头）后插入分隔行
      if (r === 0) {
        const sep = colWidths.map((w, i) => alignDelimiter(w, colAligns[i]));
        state.writeLine('| ' + sep.join(' | ') + ' |');
      }
    }
    state.closeBlock(node);
  },

  tableRow() { /* handled by table */ },
  tableHeader() { /* handled by table */ },
  tableCell() { /* handled by table */ },

  // ── 插件节点 ──

  ...getPluginNodeSerializers(),

};

/**
 * 将表格单元格节点序列化为纯文本（含 inline 标记）。
 *
 * **格内一切块级结构一律拍平为行内文本**（台账 §二 #60，决策二 B1）——理由见
 * `renderFlattenedInline`。schema 侧已把单元格内容收紧为 `paragraph`（GFM 格内没有块级
 * 语法），这里保留拍平分支是**退化安全**：不假设 schema 永远完美（旧 JSON 快照 / 未来回归
 * 都不会把块级语法写进格子）。
 * 多个子块之间以 `<br>` 分隔；`hardBreak` 写出的 `'  \n'` 也一并归一成 `<br>`
 * ⇒ 与读侧（parser 把格内 `<br>` 认成 `hardBreak`）对称，写出去的东西自己读得回来。
 */
function cellToText(state: MarkdownSerializerState, cell: PMNode): string {
  const s = state.createChild();
  s.markTableCell();
  const parts: string[] = [];
  cell.forEach((child) => parts.push(s.renderFlattenedInline(child)));
  return parts.filter(Boolean).join('<br>').replace(/ {2}\n/g, '<br>').replace(/\n/g, '<br>');
}

const WORD_CHAR_RE = /[\p{L}\p{N}]/u;

/**
 * 东亚宽字符（East Asian Width W/F，显示宽 2）判定——表格列对齐用（B5）。
 * 覆盖：CJK 统一表意/扩展、假名、谚文、全角 ASCII/标点、CJK 兼容区、
 * 注音/彝文、竖排与小形式变体、扩展 B-F 平面、常见 emoji 区段。
 * 区间为 wcwidth 类实现的常用子集，非完整 Unicode EAW 表——对表格对齐足够。
 */
const WIDE_CHAR_RE =
  /[\u1100-\u115f\u2e80-\u303e\u3041-\u33ff\u3400-\u4dbf\u4e00-\u9fff\ua000-\ua4cf\ua960-\ua97f\uac00-\ud7a3\uf900-\ufaff\ufe10-\ufe19\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6\u{1f300}-\u{1f9ff}\u{20000}-\u{3fffd}]/u;

/** 字符串显示宽度（宽字符记 2，其余记 1），按码点迭代防代理对漏判 */
function visualWidth(str: string): number {
  let w = 0;
  for (const ch of str) {
    w += WIDE_CHAR_RE.test(ch) ? 2 : 1;
  }
  return w;
}

/** 按显示宽度右侧补空格（padEnd 的东亚宽度版） */
function padEndVisual(str: string, width: number): string {
  return str + ' '.repeat(Math.max(0, width - visualWidth(str)));
}

/**
 * 表格分隔线的单列片段（A3）。宽 `width` 为列显示宽度（≥3，由调用方保证）：
 * `left` → `:---`、`right` → `---:`、`center` → `:--:`、无对齐 → `----`。
 * 与 markdown-it / GFM 的写法一致，保证「读进来什么样，存回去什么样」。
 */
function alignDelimiter(width: number, align: string | null): string {
  const dashes = Math.max(1, width - (align === 'center' ? 2 : align ? 1 : 0));
  const bar = '-'.repeat(dashes);
  if (align === 'center') return ':' + bar + ':';
  if (align === 'left') return ':' + bar;
  if (align === 'right') return bar + ':';
  return bar;
}

/**
 * `_` 选择性转义（CommonMark intraword 例外，B1/B2）：
 * - 前后都是字母/数字的 `_`（snake_case、中文_中文）不构成强调定界符，保持原样，
 *   落盘/出站字节干净；
 * - 其余位置（空格/行首/标点包围）的 `_` 会被 CommonMark 解释为斜体，转义为 `\_`。
 * 全局转义虽也正确，但会让代码标识符满屏反斜杠；选择性转义在保真正确性前提下
 * 最小化字节改动。
 */
/** ASCII 可打印标点（CommonMark 转义序列的标点集：0x21-2F / 3A-40 / 5B-60 / 7B-7E） */
const ASCII_PUNCT_RE = /[!-/:-@[-`{-~]/;

/**
 * 行内文本的反斜杠选择性转义（CommonMark 规则，实测 markdown-it）。
 *
 * 只有会构成转义序列、重解析后反斜杠会消失的位置才补一个反斜杠：
 * - 「\ + ASCII 标点」是合法转义，重解析吞掉反斜杠（`\*` → `*`）→ 补成 `\\`
 * - 「\ + 行尾」（换行 / 文本末）转义换行成硬换行，反斜杠本身消失 → 补成 `\\`
 * - 「\ + 其它」（字母 / 数字 / CJK / 空格）不是转义序列，重解析保留字面反斜杠
 *   → 原样输出。Windows 路径 `G:\skills`、LaTeX `\alpha` 保持字节干净。
 *
 * 修复 2026-09-12 用户报障：此前为无条件全转义（`text.replace(/\\/g, '\\\\')`），
 * 把正文里每条路径 / 公式的反斜杠都翻倍，复制到微信 / Word 满屏多余 `\`；
 * 且该行位于 clipboard 分支**之前**，保存与复制两条路一起中招。
 *
 * 逐字符判定而非全局正则——CommonMark 的转义是「\ 与紧跟字符」逐对配对，
 * 必须按每个反斜杠的紧邻字符单独决定，连续反斜杠的奇偶才能自动正确
 * （`\\*` → `\\\\*`：首反斜杠后是 `\`、次反斜杠后是 `*`，两个都补）。
 */
function escapeBackslashes(text: string): string {
  if (!text.includes('\\')) return text;
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch !== '\\') {
      out += ch;
      continue;
    }
    const next = text[i + 1];
    // next === undefined → 文本末尾；next === '\n' → 行尾（软换行前）
    out += next === undefined || next === '\n' || ASCII_PUNCT_RE.test(next) ? '\\\\' : '\\';
  }
  return out;
}

function escapeUnderscores(text: string): string {
  let out = '';
  let prevIsWord = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '_') {
      const nextIsWord = i + 1 < text.length && WORD_CHAR_RE.test(text[i + 1]);
      out += prevIsWord && nextIsWord ? ch : '\\_';
    } else {
      out += ch;
    }
    prevIsWord = WORD_CHAR_RE.test(ch);
  }
  return out;
}

/**
 * code span 是否需要首尾空格 padding（B6）：
 * - 内容首/尾含反引号：padding 防止与定界符粘连；
 * - 内容首尾**同时**有空格且非全空格：CommonMark 会剥掉首尾各一个空格，
 *   必须 padding 一个空格让剥除后还原（` x ` → `` `  x  ` `` → 剥回 ` x `）；
 * - 全空格内容 CommonMark 不剥，无需 padding。
 */
function needsCodePadding(content: string): boolean {
  return (
    content.startsWith('`') ||
    content.endsWith('`') ||
    (content.startsWith(' ') && content.endsWith(' ') && content.trim() !== '')
  );
}

function codeSpanDelimiters(content: string): { open: string; close: string } {
  let maxRun = 0;
  let cur = 0;
  for (const ch of content) {
    if (ch === '`') {
      cur++;
      maxRun = Math.max(maxRun, cur);
    } else {
      cur = 0;
    }
  }
  const delim = '`'.repeat(maxRun + 1);
  return needsCodePadding(content)
    ? { open: delim + ' ', close: ' ' + delim }
    : { open: delim, close: delim };
}

function escapeLinkTitle(title: string): string {
  return title.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

/**
 * 链接 destination 中反斜杠的稳定性转义（CommonMark 规则，实测 markdown-it）：
 * - 「\ + ASCII 标点」是合法转义，重解析会吃掉反斜杠（foo\*bar → foo*bar）→ 补成 \\
 * - 末尾单独的 \ 会转义闭合括号/尖括号，整条链接解析失败（Ex 603）→ 补成 \\
 * - 「\ + 非标点」（\n \a \中文）不是转义，重解析保留字面反斜杠 → 原样输出，
 *   Windows 路径 C:\notes\a.md 保持字节干净（B8）
 */
function escapeDestBackslashes(src: string): string {
  return src.replace(/\\(?=[!-/:-@[-`{-~])|\\$/g, '\\\\');
}

/**
 * 链接/图片地址的落盘转义（CommonMark destination 规则）：
 * - 括号成对时是合法 destination，原样输出（保持既有文档字节不变）
 * - 含空白/尖括号/落单括号时用 `<...>` 包裹形式（实测 markdown-it：
 *   反斜杠转义对括号有效、对空格无效——`\ ` 会让整个图片语法解析失败，
 *   只有尖括号形式能携带空格）
 * 历史 bug：`Pasted image xxx.png`（剪贴板粘贴/带空格截图文件名）原样写入后
 * 重开解析不出 image 节点，整段退化成字面文本——图片「丢失」。
 */
export function escapeLinkDestination(src: string): string {
  let depth = 0;
  let unbalanced = false;
  for (const ch of src) {
    if (ch === '(') depth++;
    else if (ch === ')') {
      depth--;
      if (depth < 0) {
        unbalanced = true;
        break;
      }
    }
  }
  if (depth !== 0) unbalanced = true;

  if (!unbalanced && !/[\s<>]/.test(src)) {
    return escapeDestBackslashes(src).replace(/\(/g, '\\(').replace(/\)/g, '\\)');
  }
  return `<${escapeDestBackslashes(src).replace(/([<>])/g, '\\$1')}>`;
}

// ── 导出 ─────────────────��────────────��───────────────────────

export function serializeMarkdown(doc: PMNode): string {
  const state = new MarkdownSerializerState();
  state.renderNode(doc);
  let output = state.output;
  // 确保文件以单个换行结尾
  output = output.replace(/\n*$/, '\n');
  return output;
}

/** 剪贴板序列化：使用轻量转义，避免 `\=` `\?` `\!` 等多余符号 */
export function serializeMarkdownForClipboard(doc: PMNode): string {
  const state = new MarkdownSerializerState({ clipboard: true });
  state.renderNode(doc);
  let output = state.output;
  output = output.replace(/\n*$/, '\n');
  return output;
}

/**
 * 递归剥掉开口 slice 两端「部分包含」的容器层，只留下完全包含的内容。
 *
 * PM 的 slice 语义：openStart/openEnd 标记的边界节点只被选区「部分包含」，
 * 但 `slice.content` 把它们原样放在 fragment 里——`doc.copy()` 会丢掉开口标记，
 * 序列化器就把容器当闭合节点整段渲染，粘出去变成整张 GFM 表格 / 带标记的
 * 引用块（格内选两个字 → `| 剪映 |`）。
 *
 * 剥层规则：
 * - textblock（paragraph 等）是内容语义层（提供换行），且 inline 不能作为
 *   doc content 顶层（renderContent 对顶层 inline 输出为空）——到此为止；
 * - 表格**内部**节点（tableRow/tableHeader/tableCell：`nodeSerializers` 注册为空 handler、
 *   渲染靠父级 table 整体处理）离开 table 无法独立序列化，视为透明容器随时剥掉；
 *   **`table` 本体有完整序列化器（见 `nodeSerializers.table`），不在此列**——闭合整表选区原样保留、输出 GFM；
 * - 其余语义容器（blockquote/callout/listItem 等）只按开口计数剥——
 *   闭合选区（整篇、NodeSelection）原样保留，扩展语法标记不丢。
 */
function stripOpenLayers(frag: Fragment, openStart: number, openEnd: number): Fragment {
  if (frag.childCount === 0) return frag;
  if (frag.childCount === 1) {
    const child = frag.firstChild!;
    if (child.isTextblock || child.isInline) return frag;
    // 透明容器随时剥；语义容器仅在开口时剥（闭合选区原样保留，扩展语法不丢）
    if (openStart <= 0 && openEnd <= 0 && !isTableInternal(child)) return frag;
    return stripOpenLayers(child.content, Math.max(openStart - 1, 0), Math.max(openEnd - 1, 0));
  }
  const nodes: PMNode[] = [];
  frag.forEach((child, _offset, index) => {
    const first = index === 0;
    const last = index === frag.childCount - 1;
    const open = first ? openStart : last ? openEnd : 0;
    // 可剥的边界 child：透明容器（无论开口与否，离开 table 无法独立渲染），
    // 或开口的非 textblock 语义容器。textblock 是内容层，整节点保留
    // （选区外的文字已被 slice.content 截断，不存在泄漏）。
    const peel = isTableInternal(child) || (!child.isTextblock && !child.isInline && open > 0);
    if (peel) {
      stripOpenLayers(child.content, first ? Math.max(openStart - 1, 0) : 0, last ? Math.max(openEnd - 1, 0) : 0).forEach((n) => nodes.push(n));
    } else {
      nodes.push(child);
    }
  });
  return Fragment.fromArray(nodes);
}

/** 渲染逻辑挂在父级 table handler 里的节点（nodeSerializers 里是空实现），离开 table 无法独立渲染 */
function isTableInternal(node: PMNode): boolean {
  const name = node.type.name;
  // 注意不含 'table'——table 本体有完整序列化器，闭合整表选区应保留（P1-3）
  return name === 'tableRow' || name === 'tableHeader' || name === 'tableCell';
}

/**
 * 出站复制：把选区 Slice 序列化为 Markdown 纯文本（供 `editorProps.clipboardTextSerializer` 使用）。
 *
 * ProseMirror 默认 `clipboardTextSerializer` 只输出 `textContent`（纯文本），
 * 导致 callout / 数学公式 / mermaid / wikilink / frontmatter / 脚注等 solo
 * 扩展语法粘到外部 Markdown 编辑器时标记全丢。这里用文档的 schema 把选区内容
 * 重新序列化为 Markdown，外部编辑器从 `text/plain` 即可拿到完整语法。
 * `text/html` 仍由 ProseMirror 默认生成（标准格式走 HTML 还原，不受影响）。
 *
 * 序列化前先剥开口层（见 `stripOpenLayers`）：选区内完全包含的内容才参与
 * 序列化，边界容器只到 textblock 为止——「格内选两个字」粘出去就是那两个字，
 * 而不是整张表格；闭合 slice（整篇/NodeSelection）原样保留，扩展语法标记不丢。
 */
export function serializeClipboardSlice(doc: PMNode, slice: Slice): string {
  const inner = stripOpenLayers(slice.content, slice.openStart, slice.openEnd);
  const sliced = doc.copy(inner);
  return serializeMarkdownForClipboard(sliced);
}

// ── 剪贴板 text/plain：干净文字 vs Markdown 源码 ────────────────

/**
 * 纯文本能「去掉标记后仍是原文」的节点白名单。
 *
 * 用白名单而非黑名单：将来新增扩展节点默认走 Markdown 回落，
 * 绝不会因为忘了登记而在纯文本槽里静默丢内容（退化安全）。
 */
const PLAIN_TEXT_SAFE_NODES = new Set([
  'doc',
  'paragraph',
  'heading',
  'text',
  'hardBreak',
  'blockquote',
  'bulletList',
  'orderedList',
  'listItem',
  'taskList',
  'taskItem',
  'codeBlock',
  'horizontalRule',
  'table',
  'tableRow',
  'tableHeader',
  'tableCell',
]);

/** 无文字内容的叶子在纯文本里的替身：分隔线留 `---`、硬换行留换行 */
const PLAIN_TEXT_LEAF: Record<string, string> = {
  horizontalRule: '---',
  hardBreak: '\n',
};

/** 选区是否含 solo 专有节点（公式 / 图表 / 互链 / 脚注 / frontmatter / callout / 图片） */
function hasProprietaryNode(frag: Fragment): boolean {
  for (let i = 0; i < frag.childCount; i++) {
    const child = frag.child(i);
    if (!PLAIN_TEXT_SAFE_NODES.has(child.type.name)) return true;
    if (child.childCount > 0 && hasProprietaryNode(child.content)) return true;
  }
  return false;
}

/**
 * 剪贴板 text/plain 内容（照 Typora 范式：纯文本槽里放「渲染后的文字」）。
 *
 * - 选区只含文本型内容 → 干净纯文本。`## 标题` 粘到微信/Word/记事本得到
 *   `标题`，不再有 `\*` `\#` `\=` 这类「为 Markdown 目标做的」转义噪音。
 * - 选区含 solo 专有节点 → 回落 Markdown 源码。这些语法在纯文本里没有等价
 *   表达（回落总比静默丢公式强），顺带让「粘到外部 Markdown 编辑器」拿到原文。
 *
 * solo 内部粘贴不依赖这条路径——HTML 槽 + 各扩展的 parseHTML 负责还原。
 * 需要主动拿 Markdown 源码时用「复制为 Markdown 源码」命令。
 */
export function serializeClipboardText(doc: PMNode, slice: Slice): string {
  const inner = stripOpenLayers(slice.content, slice.openStart, slice.openEnd);
  if (hasProprietaryNode(inner)) return serializeMarkdownForClipboard(doc.copy(inner));
  // stripZwnj：这条路径**不经过** escapeInline，必须自己剥——否则解析期插入的
  // U+200C 会随选区粘进微信 / Word（隐形字符，肉眼不可见但影响对方搜索与长度判断）
  return stripZwnj(inner.textBetween(0, inner.size, '\n\n', (node) => PLAIN_TEXT_LEAF[node.type.name] ?? ''));
}
