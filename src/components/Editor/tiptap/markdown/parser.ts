/**
 * Markdown → ProseMirror Document 解析器
 *
 * 使用 markdown-it 解析 markdown 文本，转换为 ProseMirror 文档节点。
 * 基于 prosemirror-markdown 的 MarkdownParser 模式，但自定义 token 映射以支持 GFM 扩展。
 */
import MarkdownIt from 'markdown-it';
import Token from 'markdown-it/lib/token.mjs';
import { Mark } from '@tiptap/pm/model';
import type { Schema, Node as PMNode, MarkType, NodeType } from '@tiptap/pm/model';

// markdown-it 插件
import markdownItTaskLists from 'markdown-it-task-lists';
import markdownItMark from 'markdown-it-mark';
import markdownItSub from 'markdown-it-sub';
import markdownItSup from 'markdown-it-sup';
import markdownItTexmath from 'markdown-it-texmath';
import markdownItFootnote from 'markdown-it-footnote';
import {
  getPluginFenceHandlers,
  getPluginPreprocessors,
  getPluginTokenHandlers,
  getPluginTokenInterceptors,
} from './plugins';
// 块级公式的「独占整行」守卫（对齐业界标准，修台账 §二 #50 / #51）
import { installBlockMathGuard } from './plugins/math';
import { installFootnoteDefinitionPreserver } from './plugins/footnote';
import type { Preprocessor, TokenInterceptor } from './plugins';
import { extractDimsFromAlt, unescapeImageAlt } from '../extensions/image';
// ZWNJ 常量唯一来源（解析期插入 / 各读出点剥离，见 ../zwnj 与敏感区 #23）
import { ZWNJ } from '../zwnj';

/**
 * 把「代码区」替换为占位符，返回替换后的文本与还原函数。
 *
 * 用途：ZWNJ 预处理只在普通文本上有意义，代码内容必须逐字保真。覆盖范围：
 * 围栏代码块（``` / ~~~，含未闭合到文末的兜底分支）与行内 code span。
 * 说明：缩进式代码块（4 空格）不在覆盖内——它与列表续行难以静态区分，
 * 误判成本高于收益；此类内容仍走原逻辑。
 */
function protectCodeRegions(content: string): { text: string; restore: (value: string) => string } {
  const saved: string[] = [];
  const pattern =
    /^ {0,3}(`{3,})[^\n]*\n[\s\S]*?^ {0,3}`{3,}[^\n]*$|^ {0,3}(~{3,})[^\n]*\n[\s\S]*?^ {0,3}~{3,}[^\n]*$|`+[^`\n]+`+|^ {0,3}(?:`{3,}|~{3,})[^\n]*\n[\s\S]*$/gm;
  const text = content.replace(pattern, (match) => {
    saved.push(match);
    return `\u0000${saved.length - 1}\u0000`;
  });
  if (saved.length === 0) return { text: content, restore: (value) => value };
  return {
    text,
    restore: (value) =>
      // eslint-disable-next-line no-control-regex -- \u0000 是故意的占位哨兵，与上方 replace 成对，非误入的控制字符
      value.replace(/\u0000(\d+)\u0000/g, (_m, index: string) => saved[Number(index)] ?? ''),
  };
}

/**
 * 「ASCII 语法标点 + 代码区占位符」判定（ZWNJ 预处理的守卫用）。
 *
 * 为什么必须含 `\u0000`：行内 / 围栏代码区在 ZWNJ 预处理**之前**就被
 * `protectCodeRegions` 换成了 `\u0000N\u0000` 占位符。占位前该位置的字符是
 * **反引号**（属 `\p{S}`），而 NUL 既不是 `\p{P}\p{S}`、也不是空白 ⇒ 会被下面两条
 * flanking 规则当成「普通字」，于是在**闭合 `**` 之后**错插 ZWNJ，把
 * `**加粗 \`代码\`**——后文` 这类「强调里包行内代码」的加粗整段吃掉
 * （台账 §一 #35）。把 `\u0000` 与 `\p{P}\p{S}` 同等对待，占位前后的行为才与原字符一致。
 */
// eslint-disable-next-line no-control-regex -- \u0000 是故意的占位哨兵，与 protectCodeRegions 成对
const ASCII_SYNTAX_PUNCT = /[\x21-\x2F\x3A-\x40\x5B-\x60\x7B-\x7E\u0000]/;

// ── markdown-it 实例 ───────────────────────────────────────────

// texmath 插件需要一个 KaTeX 引擎用于渲染 HTML，但解析器只调用 md.parse()（仅分词），
// 不调用 md.render()，因此引擎永远不会被调用。传入空壳对象避免静态导入 KaTeX，
// 使 KaTeX 可以作为独立 chunk 懒加载（由 math-block/math-inline 的 NodeView 按需加载）。
const dummyKatexEngine = {
  renderToString: (latex: string) => latex,
};

/**
 * markdown-it 的 normalizeLink 会对 destination 做百分号编码：非 ASCII 字符
 * 一律编码（`assets/图片.png` → `assets/%E5%9B%BE%E7%89%87.png`）；空格只在
 * 尖括号形式里编码成 %20（裸形式本来就不允许空格）。本地文件路径必须
 * 还原成原始形式，否则：① 磁盘文档里的中文路径每次保存被静默改写成编码；
 * ② 含空格路径解析不出来，图片显示断链；③ 零编辑文档因 src 变化被误标脏。
 *
 * 只还原 markdown-it 为本地路径生成的 UTF-8 字节、空格与反斜杠；其余
 * 百分号编码原样保留，避免把 URL 的保留字符（如 %23、%26、%2F、%3D、%25）
 * 重新解释成实际地址。非法 UTF-8 序列整体回退原值。
 */
const NON_ASCII_PERCENT_RUN = /(?:%[89a-fA-F][0-9a-fA-F])+/g;

export function decodeLinkDestination(value: string): string {
  if (!value.includes('%')) return value;
  try {
    return value
      .replace(NON_ASCII_PERCENT_RUN, (encoded) => decodeURIComponent(encoded))
      .replace(/%20/gi, ' ')
      .replace(/%5c/gi, '\\');
  } catch {
    return value;
  }
}

function createMarkdownIt(): MarkdownIt {
  const md = new MarkdownIt('commonmark', { html: false, linkify: false }).enable([
    'table',
    'strikethrough',
  ]);

  // file: 目的地放行（审计 P2-5b）：markdown-it 默认 validateLink 连 file: 一起拒，
  // 磁盘上已有的 `![](file:///D:/x.png)` 打开时被当字面文本，serializer 又把 `[`
  // 恒转义 ⇒ 每存一次坏一层、二次不可逆。放行成节点后 src/href 原样往返（字节
  // 稳定），跳转仍被 link-open 的 http/https/mailto 白名单挡住，图片在编辑器里是
  // 「破图占位」而非内容损坏。javascript:/vbscript: 维持默认拒绝。
  const defaultValidateLink = md.validateLink;
  md.validateLink = (url: string) => /^file:/i.test(url.trim()) || defaultValidateLink(url);

  md.use(markdownItTaskLists, { enabled: true, label: false });
  // 记录任务标记原文大小写：上游插件把 `[ ] ` / `[X] ` 切片后只剩 checked 布尔值，
  // `[X]` 与 `[x]` 无法区分 ⇒ 保存时大写被压成小写（首次保存即改文件）。
  // 在插件运行前把标记原字符记到 list_item_open 的 meta 上，读入节点时随 attrs 带走。
  md.core.ruler.before('github-task-lists', 'task-marker-case', (state) => {
    const tokens = state.tokens;
    for (let i = 2; i < tokens.length; i++) {
      const inline = tokens[i];
      if (inline.type !== 'inline') continue;
      if (tokens[i - 1].type !== 'paragraph_open' || tokens[i - 2].type !== 'list_item_open') continue;
      const match = /^\[([ xX])\](?=[ \t]|$)/.exec(inline.content);
      if (!match) continue;
      tokens[i - 2].meta = { ...(tokens[i - 2].meta ?? {}), taskMarker: match[1] };
    }
  });
  md.use(markdownItMark);
  md.use(markdownItSub);
  md.use(markdownItSup);
  md.use(markdownItTexmath, {
    engine: dummyKatexEngine,
    delimiters: 'dollars',
  });
  // 必须在 texmath 之后：它是「替换 texmath 已注册的两条块规则」。
  // 作用只是补回上游缺失的「闭合 $$ 后必须到行尾」约束 —— 详见该函数头注释。
  installBlockMathGuard(md);

  md.use(markdownItFootnote);
  installFootnoteDefinitionPreserver(md);

  // 自定义 inline ruler：识别 <span class="mk-dim">…</span> → dim_open/dim_close token。
  // html:false 下 markdown-it 的 html_inline rule 被禁用（整段标签被当纯 text），
  // 故不能靠 html_inline handler，这里在 text 规则前手动匹配。
  // 仅当「已打开 mk-dim」时才匹配 </span>，避免吞掉用户手打的裸 </span> 文本。
  md.inline.ruler.before('text', 'mk_dim', (sState, silent) => {
    const src = sState.src;
    const openMatch = /^<span class="mk-dim">/.exec(src.slice(sState.pos));
    if (openMatch) {
      if (!silent) {
        sState.push('dim_open', 'span', 1);
        (sState as unknown as Record<string, number>).mkDimBalance =
          ((sState as unknown as Record<string, number>).mkDimBalance ?? 0) + 1;
      }
      sState.pos += openMatch[0].length;
      return true;
    }
    if (((sState as unknown as Record<string, number>).mkDimBalance ?? 0) > 0) {
      const closeMatch = /^<\/span>/.exec(src.slice(sState.pos));
      if (closeMatch) {
        if (!silent) {
          (sState as unknown as Record<string, number>).mkDimBalance -= 1;
          sState.push('dim_close', 'span', -1);
        }
        sState.pos += closeMatch[0].length;
        return true;
      }
    }
    return false;
  });

  return md;
}

// ── Token → PM 节点映射 ────────────────────────────────────────

interface StackItem {
  type: NodeType;
  attrs: Record<string, unknown>;
  content: PMNode[];
  marks: readonly Mark[];
}

/**
 * 格内 / 标题内的换行标签（GFM 单元格里**唯一**被各家渲染器认可的换行写法：
 * 尾随空格与反斜杠在单元格内普遍失效，Typora / GitHub / VS Code 预览一致支持 `<br>`）。
 * 只作用于**单行容器**（表格单元格 / ATX 标题），正文里的 `<br>` 保持字面。
 */
const BR_TAG_RE = /<br\s*\/?>/gi;

export class MarkdownParseState {
  schema: Schema;
  stack: StackItem[];
  marks: readonly Mark[];
  pluginData: Record<string, unknown>;

  constructor(schema: Schema, pluginData: Record<string, unknown> = {}) {
    this.schema = schema;
    this.stack = [{ type: schema.nodes.doc, attrs: {}, content: [], marks: Mark.none }];
    this.marks = Mark.none;
    this.pluginData = pluginData;
  }

  get top(): StackItem {
    return this.stack[this.stack.length - 1];
  }

  /**
   * 当前是否处在「**装不下块级内容**」的容器里（表格单元格 / ATX 标题）。
   *
   * 为什么需要它：`$$…$$` 在 texmath 里**始终是行内 token**（`math_inline_double`，
   * 连「独占一行」那种也是——只是前面多个 softbreak）。落成块级还是行内，**只能由
   * 上下文决定**：
   *  · 普通段落里 ⇒ 行间公式（块），这是 `正文\n$$\nE=mc^2\n$$\n` 的正确归宿；
   *  · 单元格 / 标题里 ⇒ GFM 单元格内容**只能是单行**、标题也是单行，块级公式无处
   *    安放：序列化时单元格把换行一律换成 `<br>`（serializer 的 `cellToText`），
   *    再看回来 `$$<br>b<br>$$` 又被当成公式 ⇒ **每存一次多一层 `<br>`、永不收敛**
   *    （台账 §二 #46）；标题则会被从中切断（§二 #48 的 N3b）。
   */
  get inSingleLineContainer(): boolean {
    for (const item of this.stack) {
      const name = item.type.name;
      if (name === 'tableCell' || name === 'tableHeader' || name === 'heading') return true;
    }
    return false;
  }

  /**
   * 当前是否处在**表格单元格**里（比 `inSingleLineContainer` 更窄——不含标题）。
   *
   * 为什么单独要一个：单元格的换行有**唯一的可靠载体** `<br>`（Typora / GitHub /
   * VS Code 一致），读写可以做成对称；而标题并没有这个约定（标题里出现 `<br>` 是
   * 从别的编辑器粘来的边角情形）。实测（2026-10-12）：把读侧那条 `<br>` 规则开到
   * 「含标题」会让「标题行尾带两个空格（硬换行）」的既有文档**二轮不收敛**（全仓
   * 保真体检基线 2 → 3）⇒ 范围必须按需要收紧到格子。
   */
  get inTableColumn(): boolean {
    for (const item of this.stack) {
      const name = item.type.name;
      if (name === 'tableCell' || name === 'tableHeader') return true;
    }
    return false;
  }

  addText(text: string) {
    if (!text) return;
    // **表格单元格**是行内语境：其中的 `<br>` 就是换行（见 `BR_TAG_RE` 注释）。
    // 序列化侧把格内换行一律写成 `<br>`，此处补上**读侧** ⇒ 双向对称。
    // 修的是：此前 `html:false` 下 `<br>` 是字面文本 ⇒ 含换行的格子（Shift+Enter，
    // 或序列化器自己写出的多块分隔）重开后屏幕上是 `<br>` 标签字符（台账 §二 #63）。
    // 分段里已不含 `<br>` ⇒ 递归一层即止。
    //
    // ⚠️ **只认单元格，不含标题**（实测订正）：标题也是「单行容器」，但把标题里的 `<br>`
    // 一起认成 hardBreak 会让「标题行尾带两个空格（硬换行）」这类既有文档**二轮不收敛**
    // （全仓保真体检基线 2 → 3）。⇒ 范围按需要收紧到格子。
    //
    // ⚠️ **行内代码里的 `<br>` 不是标签**（实测订正）：`` `<br>` `` 这种写法在文档里极常见
    // （本仓库的审核报告就满是它），而 code span 是**字面容器**。若照拆，会把
    // `` `<br>` `` 变成「空代码 + 换行 + 空代码」⇒ 行内代码静默丢失（全仓保真体检抓到：
    // 审核报告少 1 个 `<code>`）。⇒ 带 `code` mark 的文本一律不拆。
    if (this.inTableColumn && !this.marks.some((m) => m.type.name === 'code')) {
      const parts = text.split(BR_TAG_RE);
      if (parts.length > 1) {
        for (let i = 0; i < parts.length; i++) {
          if (i > 0) this.addNode(this.schema.nodes.hardBreak);
          if (parts[i]) this.addText(parts[i]);
        }
        return;
      }
    }
    // 文本只能进 textblock（`inline*`）。栈顶若**不是** textblock——例如块级节点
    // 把所在段落提前收掉了，而同一 inline 里还有后续文本子节点——直接 push 会把裸
    // 文本塞进 block 容器（doc / 列表项 / 单元格）⇒ 容器内容非法 ⇒ 逐层 `createAndFill`
    // 失败 ⇒ `buildDoc` 兜底成**空文档**：整篇内容凭空消失。
    // 兜底：补一个段落承接（字不丢，且结构仍合法）。
    if (!this.top.type.isTextblock) {
      this.openNode(this.schema.nodes.paragraph);
      // 块边界处的换行没有语义（它就是「上一块结束」的那个软换行）——若留在新段落
      // 开头，会多出一个空行、且首轮与次轮输出不一致（二次收敛）。
      text = text.replace(/^\n+/, '');
      if (!text) return;
    }
    const top = this.top;
    const nodes = top.content;
    const last = nodes[nodes.length - 1];
    const textNode = this.schema.text(text, this.marks);
    if (last?.isText && Mark.sameSet(last.marks, textNode.marks)) {
      nodes[nodes.length - 1] = this.schema.text(last.text! + text, this.marks);
    } else {
      nodes.push(textNode);
    }
  }

  openMark(markType: MarkType, attrs?: Record<string, unknown>) {
    this.marks = markType.create(attrs).addToSet(this.marks);
  }

  closeMark(markType: MarkType) {
    this.marks = markType.removeFromSet(this.marks);
  }

  openNode(type: NodeType, attrs: Record<string, unknown> = {}) {
    this.stack.push({ type, attrs, content: [], marks: Mark.none });
  }

  /**
   * 关闭栈顶并挂到父节点。
   *
   * @param expected 期望关闭的容器类型（或类型集合）。传入时若栈顶**不是**该类型则
   *   **不关**（返回 null）。为什么需要这个守卫：`addNode` 遇到「块级节点落进还开着的
   *   段落」时会先把这个 textblock 收掉，随后到来的 `paragraph_close` / `heading_close`
   *   token 若照常 pop，就会**误弹父容器**（列表项 / 引用块 / doc），把结构搅乱。
   *   注意须传**集合**的两种情况：`bullet_list_close` 可能关 `bulletList` 或
   *   `taskList`（容器类型由 `areAllTopLevelItemsTasks` 决定）；`list_item_close`
   *   可能关 `listItem` 或 `taskItem`。
   */
  closeNode(expected?: NodeType | NodeType[]): PMNode | null {
    if (expected) {
      const allowed = Array.isArray(expected) ? expected : [expected];
      if (!allowed.includes(this.top.type)) return null;
    }
    const item = this.stack.pop()!;
    const node = item.type.createAndFill(item.attrs, item.content, this.marks);
    if (node) {
      this.top.content.push(node);
      return node;
    }
    // 内容装不进本容器（例如块节点混进了 `inline*`）——**绝不静默丢弃**。
    // 旧实现此处 `return this.schema.nodes.paragraph.create()`：既没推回父节点、
    // 又丢弃了已收集的全部内容 ⇒ 整段连同正文一起消失（`正文\n$$\nE=mc^2\n$$`
    // 实测连「正文」都丢，且不报错）。现改为把内容原件交还父节点——父节点若也装不下，
    // 会由它自己的兜底继续往上保；**「字不消失」优先于「结构好看」**。
    this.top.content.push(...item.content);
    return null;
  }

  addNode(type: NodeType, attrs: Record<string, unknown> = {}, content?: PMNode[]) {
    // 行内节点必须带上当前 marks（closeNode 一直在传，这里曾漏第三参）：
    // `[![alt](img)](url)` 的 image 落在 link 语境里，不带 link mark ⇒ 写出时
    // 外层 `[…](url)` 整条静默消失；`**![a](i)**` / `**$x$**` 同族丢加粗
    // （审计 P1-2）。块级节点不传——块不携带行内 marks，传了 createAndFill
    // 反而可能失败。
    const node = type.createAndFill(attrs, content, type.isInline ? this.marks : undefined);
    if (!node) return null;
    // ⚠️ `createAndFill` 只校验「新节点装不装得下自己的 content」，**不校验它能否
    // 放进父节点**。两类错位都必须在这里挡住，否则容器内容非法会**逐层放大**，
    // 最终 `buildDoc` 兜底成空文档（整篇消失）：
    //  · 块级节点落进 textblock（`inline*` 装不下块）⇒ 先把所在段落收掉再放
    //    （`正文\n$$\nE=mc^2\n$$\n` 的 math_inline_double 走这条）；
    //  · 行内节点落进非 textblock（block 容器装不下行内）⇒ 先补一个段落承接。
    // 迟到的 `paragraph_close` / `heading_close` 由 `closeNode(expected)` 守卫安全落空。
    if (type.isInline) {
      if (!this.top.type.isTextblock) this.openNode(this.schema.nodes.paragraph);
    } else if (this.top.type.isTextblock) {
      this.closeNode();
    }
    this.top.content.push(node);
    return node;
  }

  buildDoc(): PMNode {
    while (this.stack.length > 1) this.closeNode();
    const built = this.top.type.createAndFill(this.top.attrs, this.top.content);
    if (built) return built;
    // 最后一道闸：根节点内容非法时**绝不静默返回空文档**——旧兜底 `doc.create()`
    // 会让**整篇内容凭空消失**（2026-10-10 实测：一个混进根层的裸文本节点即可引爆，
    // 而全量单测全绿，是体检才现形）。把根节点装不下的子节点（裸文本 / 行内）按
    // **连续段**收成段落再试一次：结构可能变化，但**字一个都不丢**。
    const rescued: PMNode[] = [];
    let pending: PMNode[] = [];
    const flush = () => {
      if (pending.length) {
        rescued.push(this.schema.nodes.paragraph.create(null, pending));
        pending = [];
      }
    };
    for (const child of this.top.content) {
      if (child.isText || child.isInline) pending.push(child);
      else {
        flush();
        rescued.push(child);
      }
    }
    flush();
    return this.top.type.createAndFill(this.top.attrs, rescued) ?? this.schema.nodes.doc.create();
  }
}

// ── Token 处理器 ────────────────────��───────────────────────────

export type TokenHandler = (
  state: MarkdownParseState,
  token: Token,
  tokens: Token[],
  index: number,
) => void;

/** 任务列表项判据：`markdown-it-task-lists` 在 `list_item_open` 的 class 上打标 */
function isTaskListItem(token: Token): boolean {
  return token.attrGet('class')?.includes('task-list-item') ?? false;
}

/** 上游漏认的任务标记：空待办（`- [ ]`）或标记后跟 Tab（`- [ ]\t甲`） */
const MISSED_TASK_MARKER_RE = /^\[([ xX])\](?:[ \t]+([\s\S]*))?$/;

/**
 * 补认「上游漏掉的任务项」。
 *
 * 上游 markdown-it-task-lists 的判据要求标记后跟一个**空格**（`[ ] `），两类写法被漏掉：
 *  · 空待办 `- [ ]` / `- [x]`（标记后没有正文）⇒ 同一列表变成「任务项 + 普通项」混排
 *    ⇒ 容器降级成 bulletList；
 *  · 标记后用 Tab 分隔 `- [ ]\t甲` ⇒ 整项被当普通文本，保存时还会被加反斜杠转义。
 * 这里把漏掉的项补成与插件完全同款的 token 形态（`list_item_open` 打
 * `task-list-item enabled`、inline 首子节点换成勾选框 html_inline）。
 *
 * 判据必须**同时**看原文与子节点：只看原文会把「引用式链接」`- [x]`（文档里有
 * `[x]: url` 定义时，子节点是 link_open/text/link_close）误当成空待办，勾选框一换
 * 链接就静默消失；只看子节点则会把转义写法 `- \[ \]` 误认成待办。
 * 全部条件核完才动手改 token，顺序不能反。
 */
function normalizeMissedTaskItems(tokens: Token[]): void {
  for (let i = 2; i < tokens.length; i++) {
    const inline = tokens[i];
    if (inline.type !== 'inline') continue;
    if (tokens[i - 1].type !== 'paragraph_open' || tokens[i - 2].type !== 'list_item_open') continue;
    const itemToken = tokens[i - 2];
    if (isTaskListItem(itemToken)) continue;
    const match = MISSED_TASK_MARKER_RE.exec(inline.content);
    if (!match) continue;
    const onlyChild = inline.children?.length === 1 ? inline.children[0] : null;
    if (!onlyChild || onlyChild.type !== 'text' || onlyChild.content !== inline.content) continue;

    const marker = match[1];
    const checked = marker.toLowerCase() === 'x';
    const rest = match[2] ?? '';
    const checkbox = new Token('html_inline', '', 0);
    checkbox.content = `<input class="task-list-item-checkbox"${checked ? ' checked=""' : ''}type="checkbox">`;
    const children: Token[] = [checkbox];
    if (rest) {
      const text = new Token('text', '', 0);
      text.content = rest;
      children.push(text);
    }
    inline.children = children;
    inline.content = rest;
    const classIndex = itemToken.attrIndex('class');
    if (classIndex < 0) itemToken.attrPush(['class', 'task-list-item enabled']);
    else itemToken.attrs![classIndex][1] += ' task-list-item enabled';
    itemToken.meta = { ...(itemToken.meta ?? {}), taskMarker: marker };
  }
}

/**
 * 本层列表项是否「全部是任务项」（用于决定容器用 `taskList` 还是 `bulletList`）。
 *
 * 为什么要判「全部」：容器类型决定子项能是什么 —— `taskList` 的约束是
 * `taskItem+`，混入 `listItem` 会让容器 `createAndFill` 失败，内容被静默丢弃。
 *
 * 扫描必须**跳过嵌套层**：`- 父\n  - [ ] 子` 的外层不能被内层的任务项带跑
 * （旧实现只判「任意一项」，嵌套与混排都会踩中）。
 */
function areAllTopLevelItemsTasks(tokens: Token[], index: number): boolean {
  let depth = 0;
  let sawItem = false;
  for (let i = index + 1; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.type === 'bullet_list_open' || t.type === 'ordered_list_open') {
      depth += 1;
      continue;
    }
    if (t.type === 'bullet_list_close' || t.type === 'ordered_list_close') {
      if (depth === 0) break;
      depth -= 1;
      continue;
    }
    if (depth === 0 && t.type === 'list_item_open') {
      sawItem = true;
      if (!isTaskListItem(t)) return false;
    }
  }
  return sawItem;
}

const handlersCache = new WeakMap<Schema, Record<string, TokenHandler>>();
const preprocessorsCache = new WeakMap<Schema, Preprocessor[]>();
const interceptorsCache = new WeakMap<Schema, TokenInterceptor[]>();

/**
 * 从表格单元格 token 提取对齐方式（A3）。
 *
 * markdown-it 不把对齐放在独立字段，而是把 GFM 分隔行 `:--` / `:-:` / `--:` 解析成
 * `th_open` / `td_open` 上的 `style="text-align:left|center|right"` 属性；
 * 无对齐则该属性不存在。单元格 schema 自带 `align`（Tiptap Table 扩展提供，
 * renderHTML 渲染为 `text-align`）——读进来即可显示，并在序列化时还原成对齐标记，
 * 否则对齐信息会在「打开 → 保存」后静默丢失。
 */
function tableCellAlign(token: Token): string | null {
  const style = token.attrGet('style') || '';
  const m = /text-align:\s*(left|right|center)/.exec(style);
  return m ? m[1] : null;
}

export function getTokenHandlers(schema: Schema): Record<string, TokenHandler> {
  const cached = handlersCache.get(schema);
  if (cached) return cached;

  const handlers: Record<string, TokenHandler> = {};
  const fenceHandlers = getPluginFenceHandlers(schema);

  // ── 块级节点 ──

  handlers.paragraph_open = (state) => {
    state.openNode(schema.nodes.paragraph);
  };
  handlers.paragraph_close = (state) => {
    state.closeNode(schema.nodes.paragraph);
  };

  handlers.heading_open = (state, token) => {
    const level = parseInt(token.tag.slice(1));
    state.openNode(schema.nodes.heading, { level });
  };
  handlers.heading_close = (state) => {
    state.closeNode(schema.nodes.heading);
  };

  handlers.blockquote_open = (state) => {
    state.openNode(schema.nodes.blockquote);
  };
  handlers.blockquote_close = (state) => {
    state.closeNode(schema.nodes.blockquote);
  };

  handlers.bullet_list_open = (state, _token, tokens, index) => {
    // 仅当本层**每一项**都是任务项时才用 taskList（语义：任务列表 = 全待办）。
    // 混排（普通项 + 任务项）交给 bulletList —— 其 content 已放开为
    // `(listItem | taskItem)+`，两类项都装得下。
    //
    // ⚠️ 不能按「任意一项是任务」判 taskList：`taskList` 的约束是 `taskItem+`，
    // 混排时其中的 `listItem` 会让 `createAndFill` 返回 null，`closeNode` 兜底成
    // 空段落且**丢弃已收集内容** ⇒ 整段静默消失（长期存在的丢失级缺陷）。
    if (schema.nodes.taskList && areAllTopLevelItemsTasks(tokens, index)) {
      state.openNode(schema.nodes.taskList);
      return;
    }
    state.openNode(schema.nodes.bulletList);
  };
  handlers.bullet_list_close = (state) => {
    // 容器类型可能是 bulletList 或 taskList（由 areAllTopLevelItemsTasks 决定）
    state.closeNode([schema.nodes.bulletList, schema.nodes.taskList]);
  };

  handlers.ordered_list_open = (state, token) => {
    const start = token.attrGet('start');
    state.openNode(schema.nodes.orderedList, { start: start ? parseInt(start) : 1 });
  };
  handlers.ordered_list_close = (state) => {
    state.closeNode(schema.nodes.orderedList);
  };

  handlers.list_item_open = (state, token) => {
    // 项类型逐项判断，与容器判定共用 isTaskListItem —— 两处判据只写一处，
    // 避免「容器说这是任务列表、项说我不是」这类漂移。
    // checked 状态不在 class 里，而在子 html_inline 的 <input checked="">，由
    // html_inline handler 回溯补齐；marker 保留原文标记字符（大写 `[X]` 存盘不变）。
    if (isTaskListItem(token)) {
      const marker = (token.meta as { taskMarker?: string } | null)?.taskMarker ?? null;
      state.openNode(schema.nodes.taskItem, { checked: false, marker });
    } else {
      state.openNode(schema.nodes.listItem);
    }
  };
  handlers.list_item_close = (state) => {
    // 项类型可能是 listItem 或 taskItem（由 isTaskListItem 决定）
    state.closeNode([schema.nodes.listItem, schema.nodes.taskItem]);
  };

  handlers.code_block = (state, token) => {
    state.addNode(schema.nodes.codeBlock, { language: null }, [
      schema.text(token.content.replace(/\n$/, '') || ' '),
    ]);
  };

  handlers.fence = (state, token) => {
    // 保留 info 串**原样大小写**（旧实现 toLowerCase ⇒ ```` ```JavaScript ```` 首次保存即被
    // 改写成 ```` ```javascript ````，属「打开→保存就改文件」家族；台账 §一 #49）。
    // 规模判定（math / mermaid）改用大小写不敏感比较，见各插件 fenceHandler。
    const lang = token.info?.trim() || null;
    const content = token.content.replace(/\n$/, '');

    for (const handler of fenceHandlers) {
      if (handler(state, token, lang, content)) {
        return;
      }
    }

    state.addNode(
      schema.nodes.codeBlock,
      { language: lang },
      content ? [schema.text(content)] : undefined,
    );
  };

  handlers.hr = (state) => {
    state.addNode(schema.nodes.horizontalRule);
  };

  // ── 表格 ──

  handlers.table_open = (state) => {
    state.openNode(schema.nodes.table);
  };
  handlers.table_close = (state) => {
    state.closeNode(schema.nodes.table);
  };

  handlers.thead_open = () => {
    /* skip, rows handled directly */
  };
  handlers.thead_close = () => {};
  handlers.tbody_open = () => {};
  handlers.tbody_close = () => {};

  handlers.tr_open = (state) => {
    state.openNode(schema.nodes.tableRow);
  };
  handlers.tr_close = (state) => {
    state.closeNode(schema.nodes.tableRow);
  };

  handlers.th_open = (state, token) => {
    const align = tableCellAlign(token);
    state.openNode(schema.nodes.tableHeader, align ? { align } : {});
    state.openNode(schema.nodes.paragraph);
  };
  handlers.th_close = (state) => {
    state.closeNode(schema.nodes.paragraph);
    state.closeNode(schema.nodes.tableHeader);
  };

  handlers.td_open = (state, token) => {
    const align = tableCellAlign(token);
    state.openNode(schema.nodes.tableCell, align ? { align } : {});
    state.openNode(schema.nodes.paragraph);
  };
  handlers.td_close = (state) => {
    state.closeNode(schema.nodes.paragraph);
    state.closeNode(schema.nodes.tableCell);
  };

  // ── 图片 ──

  handlers.image = (state, token) => {
    const src = decodeLinkDestination(token.attrGet('src') || '');
    // token.content 是方括号内的**原文**（转义未被处理）⇒ 必须先还原，与写出侧的
    // `escapeImageAlt` 成对，否则 alt 里的 `[` 会每存一次多一层反斜杠（不收敛）。
    // children 分支已 inline 解析（转义已处理），不可再还原，故只对 content 走还原。
    const rawAlt = token.content
      ? unescapeImageAlt(token.content)
      : token.children?.map((t) => t.content).join('') || '';
    const title = token.attrGet('title') || null;
    const { alt, width, height } = extractDimsFromAlt(rawAlt);
    state.addNode(schema.nodes.image, { src, alt, title, width, height });
  };

  // ── 行内标记 ──

  handlers.em_open = (state) => {
    state.openMark(schema.marks.italic);
  };
  handlers.em_close = (state) => {
    state.closeMark(schema.marks.italic);
  };

  handlers.strong_open = (state) => {
    state.openMark(schema.marks.bold);
  };
  handlers.strong_close = (state) => {
    state.closeMark(schema.marks.bold);
  };

  handlers.s_open = (state) => {
    state.openMark(schema.marks.strike);
  };
  handlers.s_close = (state) => {
    state.closeMark(schema.marks.strike);
  };

  handlers.code_inline = (state, token) => {
    state.openMark(schema.marks.code);
    state.addText(token.content);
    state.closeMark(schema.marks.code);
  };

  handlers.link_open = (state, token) => {
    const href = decodeLinkDestination(token.attrGet('href') || '');
    const title = token.attrGet('title') || null;
    state.openMark(schema.marks.link, { href, target: null, title });
  };
  handlers.link_close = (state) => {
    state.closeMark(schema.marks.link);
  };

  // highlight (==text==)
  handlers.mark_open = (state) => {
    state.openMark(schema.marks.highlight);
  };
  handlers.mark_close = (state) => {
    state.closeMark(schema.marks.highlight);
  };

  // superscript (^text^)
  if (schema.marks.superscript) {
    handlers.sup_open = (state) => {
      state.openMark(schema.marks.superscript);
    };
    handlers.sup_close = (state) => {
      state.closeMark(schema.marks.superscript);
    };
  }

  // subscript (~text~)
  if (schema.marks.subscript) {
    handlers.sub_open = (state) => {
      state.openMark(schema.marks.subscript);
    };
    handlers.sub_close = (state) => {
      state.closeMark(schema.marks.subscript);
    };
  }

  // 文字变浅 (<span class="mk-dim">…</span>)
  if (schema.marks.dim) {
    handlers.dim_open = (state) => {
      state.openMark(schema.marks.dim);
    };
    handlers.dim_close = (state) => {
      state.closeMark(schema.marks.dim);
    };
  }

  // ── 文本和硬换行 ──

  handlers.text = (state, token) => {
    state.addText(token.content);
  };

  handlers.inline = (state, token) => {
    if (token.children) {
      let skipNextSpace = false;
      for (let i = 0; i < token.children.length; i++) {
        const child = token.children[i];
        // 任务列表 checkbox 后，下一个文本节点开头的空格是 checkbox 与内容之间的分隔符
        // 去掉它以保持输出整洁（否则 - [ ] todo → - [ ]  todo）
        if (skipNextSpace && child.type === 'text' && child.content.startsWith(' ')) {
          state.addText(child.content.slice(1));
          skipNextSpace = false;
          continue;
        }
        const handler = handlers[child.type];
        if (handler) {
          handler(state, child, token.children!, i);
          if (child.type === 'html_inline' && child.content.includes('type="checkbox"')) {
            skipNextSpace = true;
          }
        } else if (child.type === 'text') {
          state.addText(child.content);
        }
      }
    }
  };

  handlers.softbreak = (state) => {
    state.addText('\n');
  };

  handlers.hardbreak = (state) => {
    state.addNode(schema.nodes.hardBreak);
  };

  // ── HTML 块（忽略） ──
  handlers.html_block = () => {};
  handlers.html_inline = (state, token) => {
    // 任务列表复选框：inline 在 paragraph 中处理，paragraph 在 taskItem 中
    // 提取 checked="" 状态设置到父级 taskItem 节点
    if (token.content.includes('type="checkbox"')) {
      if (token.content.includes('checked=""')) {
        for (let i = state.stack.length - 1; i >= 0; i--) {
          if (state.stack[i].type.name === 'taskItem') {
            state.stack[i].attrs = { ...state.stack[i].attrs, checked: true };
            break;
          }
        }
      }
      return;
    }
    if (/^<br\s*\/?>$/i.test(token.content.trim())) {
      state.addNode(schema.nodes.hardBreak);
      return;
    }
    state.addText(token.content);
  };

  Object.assign(handlers, getPluginTokenHandlers(schema));

  handlersCache.set(schema, handlers);
  return handlers;
}

// ── 解析入口 ──────────────────────────��──────────────────────────

const md = createMarkdownIt();

export function parseMarkdown(schema: Schema, content: string): PMNode {
  if (!content || !content.trim()) {
    return schema.nodes.doc.create(null, [schema.nodes.paragraph.create()]);
  }

  const pluginData: Record<string, unknown> = {};
  const state = new MarkdownParseState(schema, pluginData);

  let preprocessors = preprocessorsCache.get(schema);
  if (!preprocessors) {
    preprocessors = getPluginPreprocessors(schema);
    preprocessorsCache.set(schema, preprocessors);
  }
  const preprocessResults = preprocessors.map((preprocessor) => {
    const result = preprocessor.preprocess({ content });
    content = result.content;
    pluginData[preprocessor.name] = result.data;
    return { preprocessor, data: result.data };
  });

  for (const result of preprocessResults) {
    if (result.preprocessor.beforeParse && result.data !== undefined) {
      result.preprocessor.beforeParse(state, result.data);
    }
  }

  // 1.5. 预处理：插入 ZWNJ，防止 markdown-it 因 Unicode 标点边界拒绝打开或关闭
  // 详见 AGENTS.md 「方案决策」章节了解背景和取舍。
  // 顺序很重要：必须先关后开，避免互踩。
  // 关闭方向：punct**word → punct\u200C**word（如 」**吗 → right_flanking=false）
  // 排除 ASCII 标点（!-/:;?@[-`{-~），它们是 markdown 语法字符而非内容标点。
  // 注意：不能按"是否含 CJK 字符"短路，因为 ™(U+2122) 等 Unicode 符号(\p{S})
  // 同样需要 flanking 处理，而它们不在 CJK 范围内。
  // 代码区先占位保护：ZWNJ 落进代码内容会随代码原样存盘（序列化只有普通文本走
  // escapeInline 剥离），在外部编辑器 / 版本比对时现形。
  // ⚠️ 占位符 `\u0000` 必须与 `\p{P}\p{S}` 同等对待（见 ASCII_SYNTAX_PUNCT 注释）：
  // 漏了它，闭合 `**` 会被误判成「前面是字、可开启」而错插 ZWNJ，吃掉整段加粗。
  const codeRegions = protectCodeRegions(content);
  const zwnjSource = codeRegions.text;
  content = codeRegions.restore(
    zwnjSource
      .replace(
        // eslint-disable-next-line no-control-regex -- \u0000 = 代码区占位符，须与 \p{P}\p{S} 同等
        /(?<!\*)(?<=[\p{P}\p{S}\u0000])(\*+)(?=[^\s\p{P}\p{S}\u0000])/gu,
        (_match, delim: string, offset: number) => {
          const prevChar = zwnjSource[offset - 1];
          if (prevChar && ASCII_SYNTAX_PUNCT.test(prevChar)) {
            return delim;
          }
          return ZWNJ + delim;
        },
      )
      // 开启方向：word**punct → word**\u200Cpunct（如 嘿**「→ left_flanking=false）
      .replace(
        // eslint-disable-next-line no-control-regex -- \u0000 = 代码区占位符，须与 \p{P}\p{S} 同等
        /(?<!\*)(?<=[^\s\p{P}\p{S}\u0000])(\*{1,2})(?=[\p{P}\p{S}\u0000])(?!\*)/gu,
        (_match, delim: string, offset: number) => {
          const nextChar = zwnjSource[offset + delim.length];
          if (nextChar && ASCII_SYNTAX_PUNCT.test(nextChar)) {
            return delim;
          }
          return delim + ZWNJ;
        },
      ),
  );

  // 2. 用 markdown-it 解析主体内容
  const tokens = md.parse(content, {});
  normalizeMissedTaskItems(tokens);
  const handlers = getTokenHandlers(schema);
  let tokenInterceptors = interceptorsCache.get(schema);
  if (!tokenInterceptors) {
    tokenInterceptors = getPluginTokenInterceptors(schema);
    interceptorsCache.set(schema, tokenInterceptors);
  }

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];

    if (tokenInterceptors.some((interceptor) => interceptor(state, token, tokens, i))) {
      continue;
    }

    const handler = handlers[token.type];
    if (handler) {
      handler(state, token, tokens, i);
    }
  }

  return state.buildDoc();
}
