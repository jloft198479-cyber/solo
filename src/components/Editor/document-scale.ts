import { shallowRef } from 'vue';

/**
 * 文档规模档位。度量口径统一为「剔除 base64 内嵌图片后的字符数」——
 * 内嵌图片渲染成独立节点，不参与编辑期的全文遍历，不该把它算进「会让编辑器变慢的规模」。
 */
export type DocumentTier = 'normal' | 'heavy' | 'extreme';

/**
 * heavy：自动降级三项高开销编辑特性（代码块自动语言检测 / 焦点模式装饰 / 实时字数）。
 *
 * 2026-12-04 重新标定（本机实测：已装版 1.2.69 + CDP 驱动，五档 × 3 次；
 * 采集脚本 `scripts/perf/measure.mjs` / `scripts/perf/mem-attrib.mjs` / `scripts/perf/heavy-sim.mjs`，
 * 原始数据在 `outputs/perf/`，不进版本库）：
 *   - 20 万字（normal 档末端）打字事务 p95 27.9ms、Event Timing p95 48ms（≈3 帧）；
 *     50 万字（heavy 档）同口径 p95 18.7ms。差距来自档位降级，不是文档本身。
 *   - 同一份 20 万字文档在页面里注入 `doc-heavy`（content-visibility 生效）后，
 *     打字事务 p95 40.5ms → 16.5ms（-59%）：**降级确实显著改善输入延迟**。
 *   - 内存：事后注入几乎不省（总私有 327MB → 321MB）——收益来自「加载时就不布局
 *     离屏内容」，事后加 class 收不回来；跨文档看每 DOM 节点成本 normal ≈3.6KB /
 *     heavy ≈0.9KB。内存收益须由「阈值下调后从加载路径走」另行 A/B 复核。
 * ⇒ 2026-09-15 的原结论（「维持 50 万不动」，理由是「下调只关功能、换不可测的收益」）
 *   **前提已被推翻**：收益是可测的（打字 p95 -59%）。故下调到 20 万。
 *
 * 下调的代价（与收益一起看，别只看收益）：
 *   ① **IME 候选窗失锚**：`content-visibility` 隐含 contain:layout style paint，干扰
 *      WebView2/TSF 组字光标矩形（已封存为宿主行为、进程内不可达，见
 *      `docs/archive/IME-CANDIDATE-WINDOW.md` 与 KNOWN-ISSUES §一 #15）。
 *      下调门槛 = 更多文档暴露在这条已知缺陷下，而中文输入是本项目主场景。
 *   ② 实时字数停更、代码块语言自动检测关闭、焦点模式段落淡化与列表折叠装饰不建、
 *      搜索刷新降频、外部修改不再自动重载、阅读位置恢复有偏差（占位 scrollHeight）。
 *
 * 真正错位的判据在 `code-block.ts`：自动语言检测的成本只跟**代码块自身大小**有关，
 * 与文档总规模无关，已改为按块判定（`AUTO_DETECT_MAX_CHARS`）。
 */
export const HEAVY_DOC_CHARS = 200_000;
/** extreme：打开前必须用户确认才进可编辑模式 */
export const EXTREME_DOC_CHARS = 2_000_000;

export function resolveDocumentTier(charCount: number): DocumentTier {
  if (charCount >= EXTREME_DOC_CHARS) return 'extreme';
  if (charCount >= HEAVY_DOC_CHARS) return 'heavy';
  return 'normal';
}

/**
 * 本窗口当前档位。每个 WebviewWindow 是独立的页面与 JS 上下文，
 * 模块级状态天然按窗口隔离，与 `document.documentElement.classList` 上的 focus-mode 同一套作用域。
 */
export const documentTier = shallowRef<DocumentTier>('normal');

/** 高开销特性是否该让路。extreme 是 heavy 的超集，因此两档都降级。 */
export function isHeavyDocument(): boolean {
  return documentTier.value !== 'normal';
}

/** 打开文件后由 `loadDocumentFromPath` 调用；新建文档时复位为 normal。 */
export function setDocumentTier(tier: DocumentTier) {
  documentTier.value = tier;
  // 映射到 <html> class（与 focus-mode 同一套作用域），供 CSS 门控渲染优化：
  // content-visibility 会干扰 WebView2/TSF 组字光标矩形（IME 候选窗失锚变形），
  // 故仅大文档（doc-heavy）启用，普通文档关闭以保证输入法正确。
  // node 环境（部分单测）无 document，守卫跳过。
  if (typeof document !== 'undefined') {
    document.documentElement.classList.toggle('doc-heavy', tier !== 'normal');
  }
}

/** 档位度量口径：剔除 base64 内嵌图片后的源文本长度。 */
export function countVisibleChars(markdown: string): number {
  const stripped =
    markdown.indexOf('data:image') >= 0
      ? markdown.replace(/!\[.*?\]\(data:image\/[^;]+;base64,[^)]+\)/g, '')
      : markdown;
  return stripped.length;
}
