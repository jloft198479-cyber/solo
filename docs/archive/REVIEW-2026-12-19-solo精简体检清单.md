---
title: solo「只减不增」精简体检清单（2026-12-19）
type: review
audience: maintainer
status: archive
tags: [精简, 体检, 清理, 依赖, 脚本, 仓库瘦身]
summary: 只读扫描 solo 仓库与源码，列出可删除/可精简的冗余项与重复路径，按风险分档供用户勾选；未改任何代码
updates: []
---

# solo「只减不增」精简体检清单（2026-12-19）

> **体检方式**：只读静态扫描（源码引用关系、依赖清单、命令注册表、脚本与文档引用、仓库跟踪文件）。**未跑测试/构建，未改任何代码**；工作区里你原有的未提交文件（`.gitignore`、营销图片等）未被触碰。
> **口径**：只找「常年用不到的冗余」和「重复绕路」，不碰界面、功能、主题与编辑器内核。每项都可单独勾选；不勾 = 不动。

## 总览（先看这张表）

| 编号 | 事项 | 动作 | 预计收益 | 风险 |
|---|---|---|---|---|
| A1 | 前端没用的剪贴板插件（Rust 插件 + npm 依赖 + 3 处权限） | 删 | 安装包略减、少一层插件初始化 | 低（需验证复制粘贴） |
| A2 | 重复的 CLI 解析插件（`tauri-plugin-cli`） | 删 | 安装包略减、少一条重复解析路径 | 低～中（需验证双击 .md / 命令行打开） |
| A3 | 脚手架残留：`/vite.svg` favicon、`public/vite.svg`、`src/assets/vue.svg` | 删/改正 | 少 2 个无用文件、修掉错误的浏览器图标 | 极低 |
| A4 | 4 个没人用的图标定义（`chevronRight` / `removeFormatting` / `trash` / `upload`） | 删 | 少几行死资源 | 极低（同步改图标测试） |
| A5 | 过期脚本：`perf-baseline.py`、`build-release.ps1`、`build-debug.ps1`、`dev.ps1` | 删（待确认） | 少 4 个过期脚本，避免误用硬编码路径 | 低（先确认你本机是否还在用） |
| A6 | `scripts/__pycache__/` 本地缓存 | 删 | 本地干净 | 无（已 gitignore） |
| A7 | 仓库瘦身：`solo-web-v2/_backup/`、`website/`、`design-samples/`、`audit/`、根 `icons/`、`marketing/`、`图片/` | 移出仓库/取消跟踪（保留本地） | 仓库少约 7MB+，clone/CI 更快 | 低（不动构建源与线上官网） |
| B1 | 合并/精简 `src-tauri/capabilities/` 权限配置（含死规则 `main-*`） | 合并/清理 | 配置更少重复、权限面更干净 | 中（需实机验证窗口功能） |

---

## 复查结论（2026-12-19 二次核对：删了会不会出事）

**总结：没有发现「删了就坏功能」的隐藏依赖；但有 4 件连带事项必须一起做，否则会留下文档过期或构建报错。**

1. **文档必须同批更新（A1/A2/B1 都会碰到）**：`ARCHITECTURE.md`（§4.1 插件清单、§5.4 权限文件说明、文件树里的 `main-window.json`/`secondary-window.json` 条目、§3 里「官方插件 store / window-state / dialog / opener / cli / clipboard」那句、§5.3 注记里「opener/dialog/clipboard/window-state」那句）和 `BUILD_GUIDE.md`（§8.2 Cargo 依赖清单、§8.3 npm 依赖清单）都写到了 `tauri-plugin-clipboard-manager`、`tauri-plugin-cli`、`@tauri-apps/plugin-clipboard-manager`。删插件不改这两份文档，文档就会和代码对不上（按家规属于「改架构/公共接口 → 更新 Tier A 文档」）。
2. **锁文件必须同步**：`package.json` 删依赖后要跑一次 `bun install` 更新 `bun.lock`；`Cargo.toml` 删依赖后由 `cargo check`（CI 会跑）更新 `Cargo.lock`。不更新也能过 CI（CI 用 `bun install` 非冻结模式），但仓库里会留旧锁条目。
3. **删权限前必须同步删干净**：如果只删 Rust 插件、却把 `capabilities/` 里的 `clipboard-manager:*` 留着，Tauri 构建会因「未知权限」报错；反过来只删权限、插件还在只是多占体积。A1 的四处、A2 的三处必须成套改。
4. **B1 权限合并的实机风险最高，且顺带发现一条死权限**：前端实际用的是 `maximize`/`unmaximize`（[window.ts](../../src/services/tauri/window.ts) 的 `toggleCurrentWindowMaximized`），**没有任何地方调用 `toggle-maximize`**——所以 `secondary-window.json` 里的 `core:window:allow-toggle-maximize` 也是没用到的，可以一起删。合并成一份后必须实机验证：主窗口和互链新开的窗口，双击标题栏最大化/还原、F11 全屏、置顶、关闭、打开/保存对话框、设置持久化。另注意 `ARCHITECTURE.md` §5.4 写的是两份文件，合并后要改文档；同处还写着多窗口是 `main-*` label（实际是 `editor-N`），顺手修正。

**逐项复核里发现的其它小提醒**：

- **A1**：剪贴板插件在前端 `src/` 零引用（含测试），Rust 只注册未调用；`arboard` 是 `Cargo.toml` 直接依赖，删插件不影响 `read_clipboard_html`。`navigator.clipboard` 是浏览器自带能力，不依赖该插件权限。**无功能风险**，只需按上面第 1、2、3 条连带处理。
- **A2**：`tauri-plugin-cli` 只用于 `lib.rs` 里那段 `app.cli().matches()`，与前面的 `args_os` 解析读的是同一个 `file` 参数；删掉后 `args_os` 覆盖双击 `.md` 和命令行传参，macOS 的 `RunEvent::Opened` 是另一条独立路径，不受影响。**唯一要实测的是「双击关联文件打开」和「命令行带文件打开」两种方式**。
- **A3**：`/vite.svg` 只出现在 `index.html` 的 favicon 行，无测试引用；`public/icon.png` 已存在且 README 在用，改成它安全。
- **A4**：4 个图标只在 `svg.ts` 与 `icon-spec.spec.ts` 出现（测试断言总数为 39 且必选清单含 `trash`）；删图标要同改测试，其余无引用。
- **A5**：`scripts/perf/measure.mjs` 的注释里还提到 `scripts/perf-baseline.py`（只是注释，不是调用）；删旧脚本时顺手改这两行注释即可。`build-debug.ps1`/`build-release.ps1`/`dev.ps1` 没有任何脚本或文档调用；唯一风险是你本机外部 PowerShell 可能还在手动用它们（删前确认）。
- **A7**：`marketing/`、`图片/`、`audit/`、根 `icons/` 在文档、测试、构建配置里都没有引用；`solo-web-v2/_backup/` 也没有被主站文件引用。`design-samples/` 里文档链接的两个样稿（`solo-ai-interface.html`、`solo-ai-bridge.html`）本地存在但本来就未被 git 跟踪（GitHub 上链接本来就不通）；`git rm --cached` 只取消跟踪、本地文件保留。`website/官网方案.md` 里提到过 `icons/icon.png`（计划文字，不是链接，不影响）。`docs-lint` 与 `fidelity-scan` 都显式跳过这些目录，测试不会因此变红。
- **D1/D2/D3**：D1 去 `export` 后需跑 `vue-tsc` + `bun run test` 确认没有漏掉的类型引用；D2 拆 Rust 测试模块要 `cargo test` 验证（模块路径写法要对）；D3 改 `wiki/` 要跑 `bun run test`（docs-lint 会查死链与表格竖线）。都属于「改完验证」即可，无隐藏依赖。

---

## A 组 · 低风险、可直接删（建议做）

### [ ] A1 删掉前端根本没用的剪贴板插件

- **现状**：`package.json` 装了 `@tauri-apps/plugin-clipboard-manager`，Rust 侧也注册了 `tauri-plugin-clipboard-manager`，三份权限文件还给它开了 `clipboard-manager:default` / `clipboard-manager:allow-write-html`。但 `src/` 里对它的引用是 **0**——复制富文本走的是浏览器自带的 `navigator.clipboard`（[StatusbarQuickActions.vue](../../src/components/StatusbarQuickActions.vue) 等），读系统剪贴板 HTML 走的是 Rust 自己用 `arboard` 写的命令（[clipboard.rs](../../src-tauri/src/commands/clipboard.rs)），跟这个插件无关。
- **要删的四处**：
  1. `package.json` 的 `dependencies` 里 `@tauri-apps/plugin-clipboard-manager`（改完需 `bun install` 更新锁文件）
  2. `src-tauri/Cargo.toml` 的 `tauri-plugin-clipboard-manager = "2"`
  3. `src-tauri/src/lib.rs` 的 `.plugin(tauri_plugin_clipboard_manager::init())`
  4. `src-tauri/capabilities/` 三份文件里的 `clipboard-manager:*` 权限行
- **保留**：`arboard = "3"`（Rust 直接依赖，`read_clipboard_html` 在用）和 [clipboard.rs](../../src-tauri/src/commands/clipboard.rs) 整个文件。
- **连带必做**：同步更新 `ARCHITECTURE.md`（§4.1 插件清单、§3 官方插件那句）和 `BUILD_GUIDE.md`（§8.2 / §8.3 依赖清单）；`bun install` 更新 `bun.lock`，`cargo check` 更新 `Cargo.lock`。
- **验证**：`bun run test`、`cargo check`（CI 也会跑）、实机：复制全文到公众号 / 从外部应用粘贴富文本 / 代码块复制按钮。

### [ ] A2 删掉重复的 CLI 解析插件（`tauri-plugin-cli`）

- **现状**：打开文件路径有两套解析在跑同一件事——[lib.rs](../../src-tauri/src/lib.rs) 先用 `std::env::args_os()` 解析所有 `.md/.markdown/.txt` 参数（还专门注释了为什么不用 `std::env::args()`），紧接着又用 `tauri_plugin_cli` 的 `app.cli().matches()` 再读一次 `file` 参数，两次结果都 merge 进同一个队列（`merge` 自带去重，所以平时看不出重复）。
- **建议**：保留 `args_os` 那套（更稳，非 Unicode 参数不崩），删掉：
  1. `src-tauri/Cargo.toml` 的 `tauri-plugin-cli = "2"`
  2. `src-tauri/src/lib.rs` 的 `.plugin(tauri_plugin_cli::init())` 和 `CliExt` 那整段（`use tauri_plugin_cli::CliExt;` 到对应 `if let Ok(matches)` 块）
  3. `src-tauri/tauri.conf.json` 的 `plugins.cli` 配置块
- **连带必做**：同步更新 `ARCHITECTURE.md`（§4.1 插件清单）和 `BUILD_GUIDE.md`（§8.2 Cargo 依赖清单）；`cargo check` 更新 `Cargo.lock`。
- **验证**：`cargo check` + 实机两种打开方式——资源管理器双击 `.md`（走文件关联参数）、终端 `solo.exe 某文件.md`；再确认从已开窗口启动第二个文件也正常。
- **不确定点**：若你曾依赖 `--help` 之类的 CLI 子命令（当前配置里只有 `file` 一个参数，没有其他子命令），删前确认没有；没有就安全。macOS 的 `RunEvent::Opened` 是独立路径，不受影响。

### [ ] A3 清掉脚手架残留的 Vite / Vue 图标

- **现状**：[index.html](../../index.html) 的 favicon 指向 `/vite.svg`（Vite 默认图标，不是 solo 的图标）；`public/vite.svg`（约 1.5KB）和 `src/assets/vue.svg`（约 0.5KB）都没人引用。
- **建议**：`index.html` 的 `<link rel="icon">` 改成 `/icon.png`（`public/icon.png` 已存在，README 也在用），或直接删掉这行；然后删除 `public/vite.svg`、`src/assets/vue.svg`。
- **验证**：`bun run build`（或 CI）通过；打开窗口无 404 请求。

### [ ] A4 删掉 4 个没人用的图标定义

- **现状**：[svg.ts](../../src/components/icons/svg.ts) 里 `chevronRight`、`removeFormatting`、`trash`、`upload` 四个图标，在 `src/` 的页面/代码里没有任何使用处（只在图标定义文件和图标测试里出现）。
- **建议**：从 `svg.ts` 删掉这 4 项，同步改 [icon-spec.spec.ts](../../src/components/icons/__tests__/icon-spec.spec.ts)（图标总数与必选清单里去掉 `trash`）。
- **验证**：`bun run test` 里的图标测试通过；界面无变化（本来就没用到）。

### [ ] A5 清理过期脚本（先确认你本机是否还在用）

- **候选 1**：`scripts/perf-baseline.py`（约 14KB）——早期的实验性测速脚本，头部自己写着「部分未收敛」；现在已有 `scripts/perf/` 四个新脚本，文档里只在 `docs/archive/` 提过它。建议删（`scripts/perf/measure.mjs` 注释里还提到它，删时顺手改那两行注释）。
- **候选 2**：`scripts/build-release.ps1`（约 1KB）——本地打 release 包用，但现在的规矩是发版只走 GitHub CI、本地默认不构建；建议删，避免误用。
- **候选 3**：`scripts/build-debug.ps1`、`scripts/dev.ps1`（各约 2.5KB）——把 `M:\rust`、`M:\VS` 等工具链路径写死在脚本里；文档没有引用它们，`BUILD_GUIDE.md` 推荐的是 `launch-dev.bat` 和 `bun run dev:tauri`。若你不在外部 PowerShell 用它们，建议删；若还在用，至少把硬编码路径改成读环境变量。
- **验证**：删完 grep 文档无残留引用；`launch-dev.bat` / `bun run dev:tauri` 不受影响。

### [ ] A6 清掉本地 Python 缓存

- `scripts/__pycache__/`（约 31KB，已 gitignore，未被跟踪）是运行探针脚本留下的缓存，随手删掉即可，不影响仓库。

### [ ] A7 仓库瘦身（不删本地文件，只让仓库变轻）

> 原则：**只取消跟踪 / 移出仓库，本地文件保留**；构建与线上官网需要的文件不动。

| 目录 | 现状（约） | 建议 |
|---|---|---|
| `solo-web-v2/_backup/` | 1.1MB，38 个旧官网快照文件 | 删除（git 历史里已有，保留主目录的官网源） |
| `marketing/` | 5.3MB，公众号配图/产品截图 | 移出仓库（放本地素材目录或单独素材库） |
| `图片/` | 736KB，5 张主题/产品截图 | 移出仓库 |
| `design-samples/` | 176KB，6 个旧设计样稿被跟踪；`.gitignore` 已写明「keep local-only, not part of the repo」。本地实际有 10 个文件，其中 `docs/PROPOSAL-ai-interface.md` 链接的两个样稿（`solo-ai-interface.html`、`solo-ai-bridge.html`）本来就没进 git，GitHub 上链接本就不通 | `git rm --cached` 取消跟踪（本地文件保留）；如需 GitHub 上链接可用，再单独决定那两个样稿要不要入库，或改文档链接 |
| `website/` | 64KB，早期官网草稿；`.gitignore` 已写明「非线上真源，不进 git」却仍被跟踪 | `git rm --cached` 取消跟踪（本地保留） |
| `audit/` | 64KB，9 个官网一次性审计脚本（依赖本机 Chrome 路径），文档无引用 | 归档到 `docs/archive/` 或删除 |
| 根 `icons/` | 76KB，6 个旧版图标副本（和 `src-tauri/icons/` 不是同一份，且构建用的是 `src-tauri/icons/`） | 删除（设计源文件可留一份在本地） |

- **不动**：`src-tauri/icons/`（打包图标真理源）、`public/icon.png`（README 在用）、`solo-web-v2/` 主站点文件、`docs/`（含 archive 与截图）、`wiki/`。
- **可选**：`solo-web-v2/` 里的几份一次性报告（`上线前检查报告-*.md`、`上线核查-*.md`、`REVIEW-*.md`、`OPTIMIZATION-*.md`、`修正说明.md`）可移到 `docs/archive/`，让官网目录只留站点文件。
- **验证**：删/移后 `bun run test`（docs-lint 死链检查）、`bun run build`；官网文件不缺；CI 正常。

---

## B 组 · 需要你拍板（有权限/行为面，需实机验证）

### [ ] B1 精简 `src-tauri/capabilities/` 三份权限配置

- **现状**：
  - `secondary-window.json` 的 `"windows": ["main-*", "editor-*"]` 里，`main-*` 永远不会匹配（实际窗口 label 只有 `main` 和 `editor-N`，[lib.rs](../../src-tauri/src/lib.rs) 有同样结论的注释）；
  - `main-window.json` 与 `secondary-window.json` 两份权限列表几乎逐行重复（只差 `toggle-maximize` 一项）；
  - `default.json` 已经给所有窗口发了一批 `core:default` / `dialog:default` / `store:default` / `window-state:default`，两份窗口文件又各自列了一遍具体权限。
- **建议**（做完 A1 后更干净）：
  1. 去掉 `main-*` 这条死规则；
  2. 把 `main-window.json` 与 `secondary-window.json` 合并成一份（窗口匹配 `["main", "editor-*"]`），或至少保持两份内容一致、去重；
  3. 顺手删掉 `core:window:allow-toggle-maximize`（前端实际调的是 `maximize`/`unmaximize`，没有地方调 `toggle-maximize`）；
  4. 评估 `default.json` 与窗口文件重复的权限能否只留一处——**这一条先别急着做**，要逐个核对 Tauri 默认权限包是否已包含，没把握就保留现状；
  5. 合并后同步更新 `ARCHITECTURE.md` §5.4（文件名）和 §文件树（顺手修正「多窗口是 `main-*` label」的旧说法，实际是 `editor-N`）。
- **风险**：权限给多了是安全问题，给少了窗口按钮（最大化/全屏/置顶/保存/打开对话框）会失灵。**必须实机手测**：主窗口 + 互链新开的窗口，逐个试 最大化/全屏/置顶/关闭/保存/打开/导出主题。
- **验证**：`cargo check` + 上述手测；`docs/SECURITY.md` 如有权限清单需同步。

---

## C 组 · 已核查，**不要删**（防以后误删）

| 文件/路径 | 为什么看着像冗余、实际不能删 |
|---|---|
| [markdown-to-html.ts](../../src/utils/markdown-to-html.ts) | 它是出站 HTML 的**兜底出口**：编辑器被卸载（图片预览模式）或主链路抛错时才走，属于有意保留的 fallback（文件头有说明，且有测试） |
| [clipboard-html.ts](../../src/components/Editor/tiptap/clipboard-html.ts) / [externalize-html.ts](../../src/components/Editor/tiptap/externalize-html.ts) / [external-styles.ts](../../src/components/Editor/tiptap/external-styles.ts) | 出站 HTML 的正统唯一链路，三条文件各司其职，不是三套重复实现 |
| [clipboard.rs](../../src-tauri/src/commands/clipboard.rs) | 用 `arboard` 直读系统剪贴板 HTML，粘贴保格式的可靠来源；删 A1 的插件不影响它 |
| `src/components/Editor/tiptap/markdown/parser.ts` 与 `serializer.ts` | 一读一写，配对存在，不是重复 |
| `docs/`、`wiki/` | 文档不占安装包；`wiki/` 里确有几条过时说法（见 [FEATURE-MATRIX.md](../FEATURE-MATRIX.md) 附录 B），属于文档修正项，不在本次精简范围 |

---

## D 组 · 可选的结构/规范项（非删除，收益小）

- [ ] **D1 去掉多余 `export` / 未用类型**：扫描发现一批导出符号只在定义文件内部使用（多为类型/接口，如 `CommandScope`、`ThemeMeta` 等），可以去掉 `export` 或删掉真没用的类型。纯洁癖项，不改变行为，建议顺手做、不单独开工。
- [ ] **D2 拆分 Rust 测试模块**：`document.rs` 生产代码约 1375 行、测试约 1707 行；如觉得文件太长，可把 `#[cfg(test)] mod tests` 拆到同目录的测试文件（不改行为、不改测试内容）。
- [ ] **D3 修正 `wiki/` 过时条目**：自动保存默认值、查找快捷键、导出/打印等旧说法（见 [FEATURE-MATRIX.md](../FEATURE-MATRIX.md) 附录 B），避免用户被旧说明误导。

---

## 已核查、没有问题的部分（给你吃个定心丸）

- `src/` 里**没有孤岛文件**：每个生产 `.ts/.vue` 文件都被其他生产文件引用（入口/测试除外）。
- **Rust 命令前后端一一对应**：注册表、命令名常量表、前端调用三处一致，没有注册了却没人调的命令。
- **npm 依赖都有使用处**（唯一没用的是 A1 的剪贴板插件）。
- `index.html`、`src-tauri/tauri.conf.json`、CI 工作流、测试配置均无多余配置项（除 A3 的 favicon）。

---

## 建议的执行顺序

1. 先勾 A 组里你认可的项 → 我按批改（A1/A3/A4/A5/A6 一批，A2 单独一批方便验证，A7 单独一批）。
2. 每批只跑轻量校验（`bun run lint` / `bun run test` / `bunx vue-tsc --noEmit`），Rust 改动交给 CI 的 `cargo check` / `cargo test`；**本地不构建安装包**。
3. A2/B1 做完后实机手测一遍：双击 `.md` 打开、命令行带文件打开、复制全文到公众号、从外部粘贴富文本、多窗口、关窗确认。
4. B1 与 D 组看情况再做，不着急。

---

## 执行记录（2026-12-19）

> 回滚锚点：本地 tag `pre-slim-2026-12-19`（指向改动前的 HEAD）。改动已暂存，**尚未提交**。

- **A1 已完成**：删 `@tauri-apps/plugin-clipboard-manager`（package.json / bun.lock）、`tauri-plugin-clipboard-manager`（Cargo.toml / lib.rs / Cargo.lock）、三份 capability 里的 `clipboard-manager:*`；同步更新 ARCHITECTURE.md、BUILD_GUIDE.md。
- **A2 已完成**：删 `tauri-plugin-cli`（Cargo.toml / lib.rs 的插件注册与 `CliExt` 解析块 / tauri.conf.json 的 `plugins.cli` / Cargo.lock）；保留 `args_os` 解析；同步更新 ARCHITECTURE.md、BUILD_GUIDE.md。
- **A3 已完成**：`index.html` favicon 改指 `/icon.png`；删 `public/vite.svg`、`src/assets/vue.svg`。
- **A4 已完成**：`svg.ts` 删 `chevronRight` / `removeFormatting` / `trash` / `upload`；`icon-spec.spec.ts` 同步改为 35 个、必选清单去掉 `trash`。
- **A5 已完成**：删 `scripts/perf-baseline.py`、`scripts/build-debug.ps1`、`scripts/build-release.ps1`、`scripts/dev.ps1`；`scripts/perf/measure.mjs` 两处注释去掉旧脚本名。
- **A6 已完成**：删本地 `scripts/__pycache__/`。
- **A7 已完成**：`git rm` 删除 `solo-web-v2/_backup/`、`audit/`、根 `icons/`；`git rm --cached` 取消跟踪 `website/`、`design-samples/`、`marketing/`、`图片/`（本地文件全部保留）；`.gitignore` 补 `marketing/`、`图片/`。
- **B1 已完成**：`main-window.json` + `secondary-window.json` 合并为 `window.json`（窗口 `["main", "editor-*"]`），去掉死规则 `main-*`、去掉未使用的 `core:window:allow-toggle-maximize`、去掉 `clipboard-manager:allow-write-html`；ARCHITECTURE.md 对应段落同步更新。

### 验证结果

- `bun run lint`：0 errors（70 条既有 warning）。
- `bunx vue-tsc --noEmit`：通过。
- `bun run build`：通过（Vite 前端构建成功）。
- `bun run test`：除 1 条与本轮无关的既有失败外全绿（数量以 `bun run test` 实际为准）；`docs-lint` 在把删除暂存后 5/5 通过；唯一剩余失败是 `syntax-vectors.spec.ts` 的「FEATURE-MATRIX 的语法表」——`docs/FEATURE-MATRIX.md` 在 Windows 上被 `core.autocrlf=true` 检出为 CRLF，而测试按 LF 逐字比较；该文件本轮未改（`git diff HEAD` 为空），属于本机既有换行差异，CI（LF）不受影响。
- 独立子代理复审：A1–A7、B1 全部 PASS；复审指出的 3 处遗留已补齐——`docs/code-wiki/01-系统架构.md` 与 `06-依赖关系与边界.md` 的插件清单、`BUILD_GUIDE.md` §6.12 的旧日志名、`clipboard.rs` 顶部过时注释。
- Rust：`Cargo.toml` TOML 解析通过；`rustfmt` 可正常解析 `lib.rs`；按家规未在本地跑 `cargo check`（避免产生构建产物），由 CI 把关。
- 已核查无残留引用：`src/`、`src-tauri/src/`、配置、文档里对已删插件/权限文件/脚本的引用已清零（仅本地忽略目录 `.dumate/`、`.workbuddy/` 留有历史记录，不入库）。

### 仍需实机确认（本地无法替代）

1. 资源管理器双击 `.md` 打开、终端 `solo.exe 某文件.md` 打开（验证 A2 删 CLI 插件后仍正常）。
2. 复制全文到公众号、从外部应用粘贴富文本、代码块复制按钮（验证 A1）。
3. 主窗口 + 互链新开窗口：双击标题栏最大化/还原、F11 全屏、置顶、关闭、打开/保存对话框、设置持久化、边缘拖拽缩放（验证 B1 合并后的 `window.json`）。

---

## 附：本轮未做 / 未验证

- 未运行 `bun run test`、`cargo check`、`cargo build`（只读体检，不产生构建产物）。
- 未实测删除 A1/A2 后的安装包体积变化（需 CI 构建后对比，不做本地构建）。
- 未逐行读 `solo-web-v2/` 与 `docs/` 的历史文件内容，仅按引用关系与 `.gitignore` 判断。
- 未改任何代码、未删除任何文件；工作区里你原有的未提交改动保持原样。
