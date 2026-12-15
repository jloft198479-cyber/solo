---
title: vmark 调研：有什么值得 solo 学
type: review
audience: agent
status: archive
tags: [调研, 竞品, 编辑器, 借鉴]
summary: 不 clone、只读 GitHub 源码，判断 xiaolai/vmark 有哪些做法值得 solo 借鉴，逐项标收益与代价
updates: []
---

# vmark 调研（2026-11-30）

> **调研方式**：`gh api` 读仓库树 / README / AGENTS.md / package.json / 关键源码文件头，**未 clone、未构建、未下载**。
> **对象**：[xiaolai/vmark](https://github.com/xiaolai/vmark)（945 star，2026-01 建仓，仍在日更）。作者李笑来，README 自称 "vibe-coded"（全部 AI 写、人监督）。
> **栈**：Tauri v2 + React 19 + Zustand + Tiptap + CodeMirror 6 + Tailwind v4 + pnpm。与 solo 同代（Tauri + Tiptap），区别在 React vs Vue。
> **许可**：ISC —— 借鉴甚至移植代码都可，保留版权声明即可。

## 一句话结论

**值得学的是三件事：中文排版整理、撤销被打断的问题、以及"把复杂度当回归指标"的测试法。其余（MCP 全家桶、40 条 lint 闸门、Source Peek）不建议跟。**

## 一、值得学（有明确收益）

### 1. CJK 一键排版 —— 收益最大，solo 完全没有

- **在哪**：`src/lib/cjkFormatter/`（约 30 个文件，从 Python `cjk-text-formatter` 移植），规则在 `rules/`（全角规范化、中英间距、破折号/引号、清理），测试极厚（`rules.test.ts` 74KB + `battleTest.test.ts` 24KB）。
- **做什么**：把整篇/选中文字按中文排版规范整理 —— 中英之间加空格、半角标点转全角（仅挨着汉字时）、`...` → `…`、直引号 → 弯引号/直角引号、连续标点收敛。
- **solo 现状**：`grep 全角|半角|中英文之间` 无命中，即**没有这个能力**；solo 只在解析层做 CJK flanking 的正确性（`parser.ts` 的 ZWNJ 预处理），不是排版功能。
- **可直接抄的设计（比功能本身更值钱）**：
  1. **先划保护区再动文字**：代码块、frontmatter、URL、行内公式、表格（按单元格而非按行处理）先识别并排除（`formatter.ts` 头注）。
  2. **改完自检**：比对「内容骨架」，不一致就**原样返回 + 告诉用户**，而不是静默改坏（`integrity.ts`）。源码里明确写过教训：早期有个不设保护的 `formatSelection`，全选时把 fenced code 和 frontmatter 改了，于是删掉。
  3. **一个入口**：选区只是全文的一个切片，不另开一条不设保护的路径。
- **对 solo 的落地形态**：命令面板一条「整理中文排版」（可选：设置里逐条开关规则）。**不新增常驻 UI**，用「加功能三问尺子」量：不多界面 ✅ / 不用不会发现 ✅ / 能删干净 ✅。
- **代价**：会改用户正文，必须给预览或撤销兜底；规则条数多，建议先做 5 条最高频的（中英间距、标点全角、省略号、引号、连续标点）。

### 2. 撤销完整性护栏 —— 成本极低，属"防静默崩溃"

- **在哪**：`src/plugins/undoIntegrity/tiptap.ts`（不到 4KB + 测试）。
- **问题**：prosemirror-history 的 undo 事务会再跑一遍所有 `appendTransaction`。任何"看到文档不对就顺手修"的插件，会在 undo 时改掉被恢复的文档，导致下一次 undo 回放到不存在的文档上 → `RangeError: Position N out of range`（vmark 实录两例：#1407、脚注清理）。
- **做法**：不逐个插件打补丁，而是在 `dispatchTransaction` 钩子里认出 history 事务，用 `filterTransaction` 统一拒绝在它之上追加修改。
- **solo 现状**：`appendTransaction` 有 3 处在用（`markdown-input.ts`、`list-fold` 相关、`cell-content-guard` 的 filter 侧），**没有这层护栏**。
- **注意**：不确定 solo 现在是否真会红（未实测）。但这是"编译过、测试绿、用户按 Ctrl+Z 才炸"的类别，值得补一条针对性测试确认，再决定加不加闸。

### 3. 复杂度回归测试 —— solo 只有功能模糊测试，没有复杂度锁

- **在哪**：`src/test/cpuClock.ts` 的 `measureGrowth` / `growthExponent`，用例 `pathologicalScaling.test.ts`；AGENTS.md 写明「Markdown 解析器对恶意输入必须是线性的」，并用 `patches/` 钉住 micromark、prosemirror-view 的行为。
- **关键细节**：量的是**测试线程自己的 CPU 时钟**，明确禁止 `process.cpuUsage()`（会把 V8 后台线程算进来）和裸 `performance.now()`。
- **对 solo 的用处**：粘贴 1MB 病态 Markdown（超长行、深嵌套列表、大量 `[`）时，断言耗时随 n 线性而非平方。solo 已有 `markdown/__tests__/fuzz.spec.ts` 管"对不对"，缺一条管"多慢"。

## 二、学思路但别照搬

| 项 | vmark 做法 | 为什么不建议跟 |
|---|---|---|
| MCP 全家桶 | `server/mcp` 边车 + `services/mcpBridge`（归属追踪、修订号、窗口焦点同步） | 与 solo 2026-11-27 已定结论冲突（只做剪贴板桥，不认任何 AI）；唯一可留的提醒：**将来 AI 写入必须能说清"这段是谁改的"**，`attribution.ts` / `revisionTracker.ts` 是这一点的参考实现 |
| Source Peek（F5 行内偷看源码）/ Source Mode（F6 CodeMirror） | 第三种、第四种视图，`plugins/sourcePeekInline/` | 设计精巧，但给 solo 加"第二种视图"过不了三问尺子（多界面、牵连快捷键与设置）。solo 的保真路线是"所见即所得不撒谎"，不是"再给一个源码窗" |
| 40+ 条 lint 闸门 | `check:static` 串联 40 余个脚本（ipc-contract、window-thread、user-select、theme-contrast、feature-map…） | solo 已有等价物（`arch-drift.spec.ts` 覆盖「文档 §4.2 ↔ generate_handler! ↔ command-names.ts」三向；eslint 拦裸 `invoke(`）。剩下的多为 React/Zustand 特性或不适用规模。**全文照搬会把 solo 拖进"维护闸门比写功能还累"** |
| 一坑一插件一测试（约 80 个 plugin 目录） | `compositionGuard`/`blankLinesGuard`/`safeBlockSplit`/`inlineCodeBoundary`/`listClickFix`… | solo 已是同样打法（`list-fold`、`cell-content-guard`、`composition-freeze`），无需改。其中 `blankLinesGuard`（split 把属性复制到两半导致多空行）与 solo 的**保真承诺**方向相反 —— solo 已声明多空行归一为一个，不该去保 |
| i18n 10 语言 / 扁平 key / 未翻译基线为空 | `src/locales/*` | 现阶段收益存疑，等真有外部用户再说 |
| AI Genies / 工作流审批 / 知识库面板 | `components/GeniePicker` 等 | 产品方向不同，solo 明确做"轻" |

## 三、两条只记一行的技术陷阱（Windows 相关）

1. **命令里创建窗口必须 async**（`scripts/check-window-creation-thread.mjs`）：同步 `#[tauri::command]` 在 Windows 上运行于 WebView2 的 COM 回调里，此时建窗口会**死锁且只在 Windows 出现**（vmark #1301/#1302）。solo 现在只在 `lib.rs` setup 里建一次窗口，暂不触发；**将来若加"设置独立窗/新窗口命令"，先把命令改成 async**。
2. **`user-select` 必须配 `-webkit-user-select`**（`check-user-select-prefix.mjs`）：WebKit 只认带前缀的那个。solo 当前 Windows 优先，暂不痛；若上 macOS 打包再补。

## 四、对 solo 的行动建议（按性价比）

1. **做**：CJK 排版整理（先 5 条规则 + 保护区 + 自检回退），一条命令、无新 UI。
2. **查**：补一条「undo 后文档是否被 appendTransaction 改写」的测试；红了再加护栏。
3. **可选**：给粘贴/解析加一条复杂度线性测试（大文档、病态输入）。
4. **不做**：MCP、Source Peek、照搬闸门体系。

## 附：证据位置速查

| 结论 | vmark 路径 |
|---|---|
| 中文排版 | `src/lib/cjkFormatter/{formatter,markdownParser,segments,integrity,rules}.ts` |
| 撤销护栏 | `src/plugins/undoIntegrity/tiptap.ts` |
| 复杂度测试 | `src/test/cpuClock.ts`、`pathologicalScaling.test.ts`、`vitest.*.config.ts` |
| 窗口死锁闸 | `scripts/check-window-creation-thread.mjs`（头注含一手报错引文） |
| IPC 契约闸 | `scripts/check-ipc-contract.mjs`（167/167 解析，零容忍无基线） |
| AI 归属 | `src/services/mcpBridge/{attribution,revisionTracker,writeContext}.ts` |
| 工程约定总入口 | `AGENTS.md`、`.claude/rules/` |
