---
title: quiet-md 调研：技术选型、性能与值得 solo 学的
type: review
audience: maintainer
status: archive
tags: [调研, 竞品, 性能, 技术选型, gpuI]
summary: 不 clone、只读 GitHub 文档与脚本，判断 quiet-md 的技术选型与性能做法有哪些值得 solo 借鉴，含换栈结论
updates: []
---

# quiet-md 调研（2026-12-04）

> **调研方式**：`gh api` 读仓库树 / README / `docs/` / `Cargo.toml` / Windows 安装器脚本 / CI 配置，**未 clone、未构建、未下载源码**；只把十余份文档抓到 `outputs/quiet-md-study/`（gitignore）精读。
> **对象**：[s1dashu/quiet-md](https://github.com/s1dashu/quiet-md)（3411 star / 300 fork，2026-11-01 建仓，2026-12-03 最后推送，MIT，主语言 Rust）。
> ⚠️ **数字边界**：对方的性能数据全部测自 **macOS（Apple M5 Pro / M6）**，solo 主战场是 Windows + WebView2。**两边数字不能直接比大小**，只能学方法与量级。本机已装 Quiet 0.2.1（`D:\Quiet`），**本报告未对它做任何实机测量**。

## 一句话结论

**它的「丝滑」主要来自三件与功能多少无关的事：原生 GPU 渲染 + 虚拟化列表、凡重活离主线程、每个优化都做新旧交替实测。功能比 solo 多，是因为它选了「文档库」形态，solo 选了「单文件」形态——这是定位差，不是能力差。**

**对 solo：不建议换技术选型**（换 GPUI ≈ 重写整个产品 + 放弃 Markdown 字节保真 + 丢掉 IME 战果）。**但有 6 件不碰编辑器内核的事值得做**，其中「自动保存默认开 + 崩溃恢复」是唯一一条与「会不会丢稿」相关的。

---

## 一、它的技术选型（可核对的事实）

| 维度 | quiet-md | solo | 含义 |
|---|---|---|---|
| 渲染 | GPUI（vendor 的 Zed 快照 + 自家 patch 系列，`tools/vendor-sync` 记录） | Tauri 2 + Vue 3 + WebView2 | 对方每帧直接画 GPU；solo 每帧走 DOM/样式/合成 |
| 进程模型 | 单进程多窗口（Windows 用命名管道做单实例） | 每个 `.md` 独立进程多窗口 | 对方共享一份库内存；solo 天然隔离 |
| **存储格式** | **DocxXML 是原生格式**（磁盘就是 `.xml`），Markdown 只是导入/导出 | **Markdown 就是用户的文件**（保真承诺） | **根本分歧，见 §四** |
| 文档模型 | 内存块树（`model.rs`）+ `BlockKind::nests()` | ProseMirror 文档 + schema | 对方的块列表天生适合虚拟化 |
| 编辑引擎 | `editor::Core`，放在 `crates/core`（**GPUI-free**，纯 `cargo test` 可测） | TipTap 扩展 + 自研 parser/serializer | 对方把「引擎」与「画」彻底分层 |
| 撤销 | **整文档快照**，`VecDeque` 最多 500 步 / 约 256 MB 预算（长文档保底 20 步） | ProseMirror history | 对方用空间换绝对正确；solo 用增量 |
| 虚拟化 | GPUI `List` + `hash_block` 行键 + 前后缀不变区间 `splice` | 无（仅 >50 万字符档开 `content-visibility`） | 见 §C2：不可类比 |
| 表格/数据库 | sqlite + 公式引擎 + 视图查询（`table/*`） | GFM 表格（单元格拍平，ADR-0002） | 定位差 |
| 白板 | Excalidraw 移植（`board/*`，约 2.6 万行） | 无 | 定位差 |
| 打包 | **Inno Setup**（`packaging/windows/quiet-md.iss`） | NSIS + 自定义 hook | 对方安装器写法是本仓 #84 的参照物 |
| 更新 | `minisign-verify` 应用内校验签名 | Tauri updater + 代理探测 | — |
| WebView | 自述「无 WebView / 无 Electron / 无后台服务」；**实际 Windows 上 PDF 与打印用 `webview2-com`**（`printing.rs`） | 整个应用跑在 WebView2 | 对方的「无 WebView」指主界面 |
| 体积 | macOS 约 18 MB / Windows 约 14 MB | 装机约 14.8 MB | 同一量级 |
| 测试 | `cargo test` + **随机编辑 fuzz（编辑器状态不变量 + Vim 键序列）** + 字节级 roundtrip fixture | vitest 四张保真网 + Markdown fuzz | 对方多了「编辑器状态」这一层，见 A5 |
| 工程纪律 | `AGENTS.md` 与 `CLAUDE.md` 同文；`scripts/check.sh`（测试 + clippy 零警告）；**不跑 rustfmt**；改引擎后跑 2000 种子 fuzz；改 vendor 后必须记录 patch | `AGENTS.md` 最小集合 + `docs/agent-playbook.md` 展开层 | 思路一致，solo 的锁更密 |

---

## 二、性能：它凭什么丝滑

### 2.1 关键数字（全部 macOS，标出处）

| 场景 | 数字 | 出处 |
|---|---|---|
| 100 万字 / 549 章，连续输入 100 次 | 帧 P50 **5.06 ms** / P95 5.78 ms | `docs/PERFORMANCE.md` |
| 同上，连续退格 | P50 4.99 ms / P95 5.55 ms | 同上 |
| 同上，连续滚动 | P50 2.08 ms / P95 4.14 ms（120 Hz 预算 8.3 ms） | 同上 |
| **按键→上屏（端到端）** | p50 **46.8 ms**，其中应用内约 5 ms，**其余大多是显示管线**（帧排到两帧后的 drawable + Metal 再一帧） | `docs/performance/baseline-0.1.14-0.2.1.md` |
| 启动到内容 | 390–415 ms | 同上 |
| 首次打开 1 万篇 | 窗口 531 ms 就出现（显示「正在载入」），内容 2.17 s | 同上 |
| 1.5 万篇、双窗口内存 | 约 935 MB → **约 330 MB**（侧栏首帧只画可见行） | `docs/MEMORY.md` |
| 图片库首页内存 | 1160 MB → **207 MB** | 同上 |
| 100 MB Markdown 打开 | 2.56 s → 1.76 s（解析器修）；离主线程后**窗口 261 ms 出现**、主线程最长等待 65 ms | baseline |
| 块拖拽 | 每帧 `render` 14.2 ms → **0.07 ms** | `docs/PERFORMANCE.md` |
| 拖滚动条 | 帧均值 18.0 ms → **5.4 ms** | 同上 |

### 2.2 六条与渲染栈无关、可迁移的机制

1. **虚拟化是一等公民**：行键用 `hash_block`，与上一帧比键后只 `splice` 变化区间，只有变化的行需要重新量高。⚠️ 但对方也算过账：把行键从「文本长度」换成「文本内容」哈希，百万字文档**每键多约 3 ms**——虚拟化的收益来自「键便宜 + 只重排变化区间」，不是来自暴力。
2. **凡重活离主线程**：列目录、解析 ≥1 MB 的 Markdown、解码图片、读数据库卡片、重命名/移动的写队列（`tree_writes`：界面先改，后台按 id 逐个写，写完由 store 接管）。共同点是**主线程只负责画当前帧**。
3. **内存有预算与回收策略**：离屏图缓存 64 MiB 上限 + LRU、30 秒过期、2 秒一次清扫；按显示尺寸解码（JPEG 在 IDCT 阶段直接出半/四分之一尺寸）；上传 GPU 后释放 CPU 像素；≥1 MiB 的分配走 mmap 立刻还页；GPUI 的 arena 每 16 次清理归还多余 chunk。
4. **用「加载层」代替空白**：大库首次打开先出窗 + 灰行 + 进度（「正在载入 3,214 / 15,000 篇」），而不是等 2 秒后一次性出现。**solo 打开大文件也可以有中间态**（见 A4）。
5. **每个优化都有 before/after 交替实测 + 像素级截图对比**（`tools/harness/compare.py`；纯重构必须逐像素一致）。
6. **诚实写落后项**：基线文档单列 `Targets`，明说 100 MB 文件占 15 倍内存、首次开大库比旧版慢 0.5 s、每开一个文档多 75 MB 图形内存且「来源未查明」。

### 2.3 方法论：solo 最缺的是这条

- 对方有一条**常驻测量车道**：语料生成器（`tools/perf/gen_*.py`）+ 脚本驱动（`tools/harness`，可驱动已装版）+ 帧计时 + 新旧两个 build **交替跑** + 原始数据落盘（`docs/performance/data/<日期>/*.jsonl`）+ 基线文档。
- 判定标准是「用户会少等多久」，且**先有基线再改代码**。
- 对照 solo：2026-11-18 的收手决策把 T0 测量基建整体回滚（`af52c7e` 可取回），理由是「没有体感的优化 = 复杂度税」。**这个结论是对的**，但副作用是**没有数字就无法证明体感**——对方正是靠车道才敢说「这一项不值得」。

---

## 三、功能面：它多出来的东西（逐项过 solo 的三问尺子）

> 尺子出自 `docs/solo产品精神.md`：一问会让界面上多出东西吗；二问不用它的时候我会注意到它吗；三问删掉它会留下残渣吗。三条全过才做。

| 功能 | 对方实现 | solo 现状 | 三问 | 结论 |
|---|---|---|---|---|
| 文档库（真实文件夹即库）+ 侧栏树 + 文件夹页卡片 | `store.rs` / `top_folders.rs` / `folder_page.rs` | 无（文件树早已删除，属产品减法） | 多界面 ✗ | 不做 |
| 版本历史（每篇 1–30 份，5 分钟节流，库级 200 MiB 预算；抽屉内只读预览 + 块级差异高亮） | `versions.rs` / `history.rs` / `changes.rs` | 无 | 多界面 ✗ | 想要「不丢稿」只需 A2，不必做抽屉 |
| 回收站 / 置顶 / 反向引用 / 跨库搜索 + 正则替换 | `trash.rs` / `pins.rs` / `search.rs` | 无（单文档内查找替换已有） | ✗ | 不做 |
| 数据表 / 数据库（单选、日期、数字、公式、查找引用、关联字段；视图筛选排序分组） | `table/*` | GFM 表格（单元格拍平，ADR-0002） | ✗ | 不做 |
| 白板（Excalidraw 移植，可嵌文档） | `board/*` | 无 | ✗ | 不做 |
| 导入 Obsidian / Logseq / 思源 / Typora / iA；导出 Markdown / PDF / 打印 | `paste.rs` / `siyuan/*` / `html.rs` / `printing.rs` | 导出系统已删；无打印 | ✗ | 不做（「把内容带出去」已由复制为 HTML 覆盖） |
| **500 ms 自动保存 + 写失败保留脏态 + 关机时写恢复副本** | `app.rs` / `store.rs` | **自动保存默认关闭**（`src/stores/settings.ts` 的 `autoSave: false`，间隔 30 s，下限 5 s）；崩溃只留 `.tmp`、>1 h 清理、**不提示恢复** | 不多界面 ✅ / 不用不会发现 ✅ / 能删干净 ✅ | **做（A2）** |
| 4 套外观 + CSS 自写主题 + 自动推导深色；9 种语言 | `theme.rs` / `src/l10n/` | 9 套主题 + 7 款字体 + 自定义主题 | — | 已有，不追 |
| 专注 / 打字机 / 段落聚焦 | `modes.rs` | 焦点模式已有（最小块级），无打字机 | 打字机会改阅读体验 | 可选（B5） |
| 快捷键全可改 | `keymap.rs` | 命令注册表 + 部分可改 | — | 已有 |
| CLI + MCP + Agent skill（`quiet` / `quiet mcp` / `quiet run` 内嵌 QuickJS） | `crates/cli` | 无；AI 接口已有判例（只做剪贴板桥） | CLI 不多界面 ✅ | 讨论（B3） |
| 键盘可达性：F6 / ⇧F6 区域切换、Esc 回文档、侧栏树与文件夹页全键盘、对话框与菜单的焦点陷阱与焦点归还 | `regions.rs` / `tree_keys.rs` / `page_keys.rs` / `design/focus` | 未核查 | 不多界面 ✅ | 先核查再定（A6） |
| 设计系统 + 组件库面板（`quiet_md --components`，live 实例，浅色深色都在里面看） | `src/design/` / `gallery/` | 主题 token 已全量映射 CSS 变量 | 属开发工具 | 可选（B4） |
| **编辑器状态不变量 fuzz**（每次随机编辑后断言：选区两端是同一作用域内的可见停靠点、块 id 唯一、run 不越界不重叠、列宽和为 1、合并单元格不重叠、只有可嵌套块有子块、代码块无样式、保存重载不变、撤销到底再重做回到同一状态；Vim 键序列单独一套） | `crates/core/src/editor/fuzz_tests.rs` | 只有 Markdown roundtrip fuzz（管「对不对」），**无编辑器状态 fuzz** | 不多界面 ✅ | **做（A5）** |
| 安装器幂等：`DefaultIcon` 一次写成 `{app}\quiet_md.exe,0`；PATH 用 `PathPos` 判重，注释写明「装多少次都只加一次」 | `packaging/windows/quiet-md.iss` | 刚修完同类事故（NSIS 钩子每次安装追加 `,0` → `.md` 图标空白，见 `docs/KNOWN-ISSUES.md` §二 #84） | — | 对方写法即本仓修复的参照物 |
| **不抢默认关联**：只写 `OpenWithProgids` + `SupportedTypes` + 文件夹右键「Open with Quiet」，不碰 `.md` 默认值与 `UserChoice` | 同上 | solo 写 `solo.markdown` ProgID，且曾出现在 `.md\UserChoice` | — | 可借鉴的克制 |

---

## 四、换不换技术选型：不换

1. **成本量级不对等。** 对方自述约 9 万行 Rust（其中白板约 2.6 万），外加 vendor 的 Zed 快照与自家 patch 系列（改 vendor 后必须跑 `tools/vendor-sync` 记录 patch）。solo 的 Rust 侧与前端规模远小于此（以 `ARCHITECTURE.md` 的目录树为准）。换过去等于重写整个产品。
2. **存储格式是根本分歧。** 对方磁盘格式是 DocxXML，Markdown 只是进口与出口。solo 的立身之本是「用户文件字节保真」（`docs/FIDELITY-PROMISE.md` + 四张保真网 + ZWNJ 契约）。换过去要么放弃保真承诺，要么自己再造一套 Markdown ↔ 块的**无损双向**映射——**对方也没做这件事**。
3. **产品精神直接判死。** 三问尺子 + 「像记事本一样轻、单文件、不要侧边栏」。对方的库、侧栏树、文件夹页、回收站、历史抽屉、数据库、白板**全部过不了三问**。功能比它少是选择，不是落后。
4. **风险全在已付代价的地方。** IME（候选窗失锚是 solo 打过最贵的一仗，见 `docs/IME-经验卡-失锚翻身记.md`）、Windows 打包/签名/更新链路、整套 Tauri 命令与 `arch-drift` 机器锁、整套文档体系——全部作废重来的收益是「每帧少几毫秒」。

**如果将来真要动（只列条件，不是建议）**：唯一值得评估的中间态是「**把重活搬出 WebView**」——解析、序列化、搜索、图片解码放到 Rust 侧（solo 已有 Rust 层与 IPC 服务层），界面仍用 Vue。这条不换渲染栈、不动保真链路，但**必须先有 §2.3 的测量车道**才谈得上判断收益。现在不做。

---

## 五、建议清单（按性价比）

### A 档 · 不碰编辑器内核、收益确定（建议做）

**A1 立一条性能测量车道**（不是「再优化一轮」）

- 内容：固定三份语料（1 万 / 5 万 / 20 万字，生成到临时目录，**不碰真实用户数据**）+ 五个数（冷启动→可输入、打开→可输入、按键→事务 p95、按键→上屏 p95、滚动帧率）+ 每次改动新旧交替跑 + 原始数据落盘。
- 手段：已验证可用且**不需要本地构建**——用 `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=<端口>` 给已装 release 版开 CDP 读页面自带计时（见 `docs/archive/DECISION-2026-11-18-性能优化收手与结论.md` §八）。
- 与 11-18 收手结论的关系：**不冲突**。收手否的是「没有体感的优化」，不是「不要仪表」；而且该文 §五 的三条重启条件（日常文档进 5 万字且能描述卡顿 / 有可复现采样 / 渲染层变化）**没有一条能在没有车道时判定**。
- 已知坑（会复发）：两次启动至少隔 25 秒，否则上一个实例的浏览器内核没退干净，「首页请求→送达」会虚高到 550–700 ms。
- 验收（用户视角）：用户什么都不变；维护者能在 10 分钟内拿到同一份文档的五个数并与上次对比。

**A2 自动保存默认开 + 崩溃恢复**（唯一与丢稿相关的一条）

- 现状：`src/stores/settings.ts` 的 `autoSave: false`、`autoSaveInterval: 30`；崩溃只留 `.tmp` 且 >1 h 才清（`src-tauri/src/commands/document.rs` 的 `cleanup_stale_tmp_files`）、**不提示恢复**；`docs/FEATURE-MATRIX.md` 附录 B-1 已记「wiki 写 2 秒自动保存是错的」——**用户以为有自动保存，实际默认不保存**。
- 对方参照：500 ms 防抖落盘；写失败保留脏态 + 顶栏报错 + 切文档/新建/退出前提示（重试 / 从磁盘重载 / 存恢复副本）；系统关机时把正文写进恢复目录，重开库时生成恢复文档且**不动原文件**。
- 三问：不多界面 ✅（状态栏已有「已保存」提示）/ 不用不会发现 ✅ / 能删干净 ✅（设置里仍可关）。
- 代价：碰保存链路与脏态基线（敏感区），必须过 `baseline-dirty.spec.ts` + 真机三种失败态（断网 / 只读目录 / 磁盘满）+ 冲突检测回归。**建议独立立项，不与性能混做。**

**A3 图片内存：先量后做**

- 对方 1160 MB → 207 MB 的主因是「按显示尺寸解码 + 上传后释放 CPU 像素 + 大块 mmap」。solo 的图片走 WebView2，解码尺寸由浏览器决定，**能否干预未验证**。
- 动作：先量一篇含若干手机尺寸照片的文档在 solo 里的内存（任务管理器「内存」列；solo 已有失焦降档机制），与空文档对比。**差异显著才立专项，否则登记结案。**

**A4 打开大文件：中间态 + 离主线程（有明确立项门槛）**

- 对方：≥1 MB 的 Markdown 走后台线程读 + 解析，窗口立刻出现（261 ms），主线程最长等待 65 ms，解析完再换页，期间显示「Opening …」。
- solo：11-18 已把「打开文件链路」登记为残余并写了门槛——**5 万字文档「打开→可输入」> 500 ms，或序列化占该链路 > 30%**。→ **先按门槛量一次**（A1 的车道正好干这事），达标才立专项。

**A5 编辑器状态不变量 fuzz**（防「测试全绿、用户按 Ctrl+Z 才炸」）

- 对方断言项见 §三 表格最后第二行；Vim 键序列单独一套，并额外断言 Normal 模式光标不越过行尾。
- solo 现状：`markdown/__tests__/fuzz.spec.ts` 管 roundtrip 对不对，**没有编辑器状态不变量**；vmark 调研已点名「撤销后被 `appendTransaction` 改写」这一类（`docs/archive/REVIEW-2026-11-30-vmark调研.md` §一.2）。
- 代价：中等（要构造随机编辑序列 + 断言「可见停靠点」）；收益是这类静默崩溃的长期护栏。

**A6 键盘可达性：先核查再定**

- 对方有 F6 / ⇧F6 区域切换、Esc 回文档、树与卡片全键盘、对话框与菜单的焦点陷阱与焦点归还。
- solo 是单文件编辑器、面板少：先核查命令面板、设置弹窗、搜索面板的**焦点陷阱 / Esc 关闭 / 焦点归还**三项，按结果定要不要做。

### B 档 · 值得学但要过三问尺子（讨论，不建议直接做）

- **B1 版本历史**：对方形态（抽屉 + 预览 + 差异高亮）过不了三问。若只为「不丢稿」，A2 已覆盖；不要为了历史引入抽屉。
- **B2 跨文件搜索 / 文档库 / 侧栏**：与「单文件、不要侧边栏」直接冲突，不做。
- **B3 CLI / MCP**：对方让 agent 读写文档库。solo 的 AI 判例（2026-11-27）已定「只做剪贴板桥、不认任何 AI」。可讨论的最小形态是**只读 CLI**，但要单独过三问，且 Markdown 本身就是 agent 可读的接口，收益存疑。
- **B4 组件库面板**：开发工具而非产品功能，能省主题/组件回归时间，优先级低。
- **B5 打字机模式**：`docs/BENCHMARK-editing-experience.md` 已标 🟡 低；它会改阅读体验，倾向不做。
- **B6 撤销完整性护栏**：与 A5 同族，vmark 调研已提；先由 A5 的 fuzz 判定是否真会红。

### C 档 · 明确不做

- **C1 换 GPUI / 重写渲染栈**（理由见 §四）。
- **C2 虚拟化 ProseMirror**：11-18 两份审查 + 9 月结论一致判死（等于重写编辑器内核，且下调大文档阈值会放大 IME 失锚暴露面）。**对方虚拟化便宜，是因为它的文档模型本来就是块列表**；solo 的模型是 ProseMirror 文档，两者不可类比。
- **C3 白板 / 数据库 / 文档库 / 回收站 / 多语言 / 主题商店**。
- **C4 追「每帧省几毫秒」的原生级跟手**：WebView2 是平台下限，11-18 已定「不作为目标」。

---

## 六、与既有结论的对照（防重复劳动）

| 既有结论 | 出处 | 本报告的关系 |
|---|---|---|
| 虚拟化不采纳 | `docs/PROPOSAL-perf-smoothness-execution.md` 未采纳清单 #8 | 一致（§C2），并补一条新论据：对方虚拟化便宜源于块列表模型 |
| 序列化分片 / Worker 不采纳 | 同上 #2 与 T9 | 一致，本报告不重提 |
| 「WebView2 不是原生渲染器，追 Typora 跟手度有物理天花板」 | `docs/archive/DECISION-2026-11-18-性能优化收手与结论.md` §三 | 结论一致；但本报告补一条**对方端到端 46.8 ms 里应用内只占约 5 ms** 的事实——说明跟手度的差距主要不在「每帧省几毫秒」，而在**有没有把重活搬出主线程、有没有掉帧、有没有中间态**。⚠️ solo 目前没有可比的「按键→上屏」数字（测量基建已回滚），**这条无法直接对比**，正是 A1 的理由 |
| 测量基建 T0 整体回滚 | 同上 §六 | 本报告建议以「车道」形式重启（A1），理由见 §2.3 |
| 「编辑器延迟加载已是现状」 | 同上 §八.1 | 一致，不重提 |
| 自动保存默认关闭、wiki 写错 | `docs/FEATURE-MATRIX.md` 附录 B-1 | A2 的依据 |
| 只做剪贴板桥、不做侧边栏 AI | `docs/PROPOSAL-ai-interface.md` + 产品精神判例 | 一致（§B3） |
| CJK 排版整理值得做 | `docs/archive/REVIEW-2026-11-30-vmark调研.md` §一.1 | 不重复；对方有**同族但更窄**的能力（`spacing.rs` 的盘古之白 + 「整理本文空格」命令），可作交叉印证，**不等同**于 vmark 的全角标点规范化 |
| 安装钩子追加 `,0` 致 `.md` 图标空白 | `docs/KNOWN-ISSUES.md` §二 #84（2026-12-04 已修） | 对方安装器写法（一次覆盖 + PATH 判重 + 不抢默认关联）是同一问题的参照实现 |

---

## 七、证据位置速查

对方仓库（用 `gh api repos/s1dashu/quiet-md/contents/<路径>` 读；**这些路径不在本仓，勿当链接**）：

| 结论 | 对方路径 |
|---|---|
| 架构分层 / 撤销 / 渲染虚拟化 / 保存与版本历史 | `docs/ARCHITECTURE.md` |
| 帧耗时 / 拖滚动条 / 块拖拽 / 大库 / 分场景内存 | `docs/PERFORMANCE.md` |
| 图片与启动内存实验 | `docs/MEMORY.md` |
| 启动与打开基线、`Targets`、解析器修复、离主线程 | `docs/performance/baseline-0.1.14-0.2.1.md` |
| 空闲 CPU | `docs/performance/idle-497.md` |
| 存储格式 | `docs/FORMAT.md` |
| 工程纪律 / vendor patch / fuzz / CI 分层 | `AGENTS.md`（与 `CLAUDE.md` 同文） |
| 依赖与 `dist` / `web` profile | `Cargo.toml` |
| Windows 安装器（图标 / 关联 / PATH 幂等） | `packaging/windows/quiet-md.iss` |
| CI（push 只跑 clippy，全量放夜间与 PR） | `.github/workflows/ci.yml` |

本仓对应位置：

| 事项 | 路径 |
|---|---|
| 自动保存默认值 | `src/stores/settings.ts` |
| 会话（最近文件 / 阅读位置） | `src-tauri/src/commands/session.rs` |
| 大文档分档 | `src/components/Editor/document-scale.ts` |
| 崩溃只清 `.tmp` | `src-tauri/src/commands/document.rs` |
| 保真承诺 | `docs/FIDELITY-PROMISE.md` |
| 性能收手与测量坑 | `docs/archive/DECISION-2026-11-18-性能优化收手与结论.md` |
| 产品三问尺子 | `docs/solo产品精神.md` |

---

## 附：本轮未做 / 未验证

- 未 clone、未构建 quiet-md，**未在本机实测 Quiet 0.2.1 的任何数字**。
- 对方数据全部来自其自带文档（macOS 机器），**Windows 侧只有内存一项有实测**；其在 Windows 上的输入法表现未查证。
- 对方 README 自述与文档一致，但**未逐条与源码核对**（`Cargo.toml`、安装器脚本、CI 配置三份已读原文）。
- 本报告**未改任何代码**；A 档各项均未开工，也**未登记进 `docs/KNOWN-ISSUES.md`**——待拍板后再登记。
