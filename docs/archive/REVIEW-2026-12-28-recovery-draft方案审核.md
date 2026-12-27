---
title: 审核：防丢保险方案（影子草稿+崩溃恢复）源码核实与设计审查
type: audit
audience: maintainer
status: archive
tags: [审核, 防丢, 崩溃恢复, 草稿快照, 方案审核, 现场证据]
summary: 对 PROPOSAL-recovery-draft.md 的 F1–F7 逐条对照源码核实（5 条完全成立，F6/F7 各有一处事实错误），并审出 3 处实施前必修（draftKey 碰撞、按已写键删除、原文件丢失的恢复分支）与 2 条建议项；方向 B 可行，拍板后先修订方案再开工
updates: []
---

# 审核：防丢保险方案（2026-12-28）

> **审核对象**：[PROPOSAL-recovery-draft.md](../PROPOSAL-recovery-draft.md)（status: proposal，待拍板）。
> **审核方式**：只读源码核实，未改任何代码。基于当前工作树（含未提交的主题相关改动，与本方案无关）。
> **读过的证据文件**：`src/stores/settings.ts`、`src/composables/useAppWindowSession.ts`、`src/composables/useDocumentSession.ts`、`src/composables/useEditorSync.ts`、`src-tauri/src/commands/session.rs`、`src-tauri/src/commands/document.rs`、`src-tauri/src/lib.rs`、`src-tauri/Cargo.toml`、`src-tauri/tauri.conf.json`、`src/App.vue`、`src/__tests__/docs-lint.spec.ts`。行号为 2026-12-28 现场证据（归档区允许）。

## 一句话结论

**方向 B（影子草稿）正确、与仓库惯例贴合（四处同步 / 原子写 / token / 不引依赖都对），取证大体扎实；但 F6/F7 各有一处事实错误，且 draftKey 设计有一个真实的丢数据洞——崩溃后重开同一篇继续编辑，会把等着被救的草稿本身覆盖掉。批准方向 B，先修订方案三处必修，再进阶段 1。**

## 一、取证逐条核实（F1–F7）

| # | 判定 | 证据（≤2 句） |
|---|---|---|
| F1 | PASS | `settings.ts:55-56` `autoSave: false` / `autoSaveInterval: 30`；`settings.ts:74` 下限 `MIN_AUTOSAVE_INTERVAL_SECONDS = 5`；`SaveSettingsPanel.vue` 有开关。 |
| F2 | PASS | `useAppWindowSession.ts:192-245` `runCloseChain` 三选；save 分支走 `options.saveDocument`（最终 `save_document_locked` 原子写）；cancel 分支 `abortCloseHandshake` 保窗口。 |
| F3 | PASS | 全仓 grep `draft/recovery`：`src-tauri/src` 0 命中；`src` 仅测试夹具与无关「恢复」（滚动位置、折叠态）。确无任何草稿落盘实现。 |
| F4 | PASS | 关闭链是前端 JS 驱动（`runCloseChain`），强杀/断电/蓝屏不经过 JS，机制必然。 |
| F5 | PASS | `session.rs`：读全文→`apply_record` 内存改→`save_state` tmp+rename；`spawn_blocking` 串行；`load_state` 损坏→`default()` 不报错。与方案描述逐字吻合。 |
| F6 | **PARTIAL** | 冲突检测属实：`persistDocument` 带 `expectedContentHash`，`document_conflict` 弹「强制覆盖/取消」（`useDocumentSession.ts:336-351`）；未命名→另存为属实（`:289-291`）。**但「原文件已删/移走→保存自然走另存为」不成立**：path 非空而文件不在时走 `fileGone` 分支只弹「保存失败」（`:338-352`），不会自动另存为。另：冲突弹窗选项是「强制覆盖/取消」，不是方案写的「覆盖或另存为」。 |
| F7 | **PARTIAL** | `document-locks` 属实但是**保存时锁**：`acquire_document_lock` 只在 `save_document_locked` 内调用（`document.rs:474`），`open_document`（`:240`）不加锁；全仓未见「已打开则聚焦既有窗口」机制。**「同一篇不会被两窗同时打开」不成立**——两窗可同时打开同一篇，冲突靠保存时 contentHash 兜底。方案 §5 把这当「异常绕过锁」，实际是正常可达场景。 |

## 二、设计审查：三处必修（实施前改方案）

### P1 · draftKey 碰撞——保险自己会丢数据（高）

三个碰撞场景，前两个是**正常使用流程**：

1. **未命名跨重启**：窗口 label 是 `main` / `editor-N`，计数器 `WINDOW_COUNTER` 是进程级（`lib.rs:89-94`），重启归零。新进程的未命名文档写 `untitled-main`，直接覆盖上次崩溃留下的同键草稿。方案「窗口标签唯一」只在单进程内成立。
2. **崩溃后重开同一篇**：path 键 = 路径哈希。崩溃→重启→从最近文件重开同一篇→继续编辑，新草稿覆盖崩溃草稿；恢复条还挂着旧条目，内容却已被换掉。
3. **两窗同开一篇**（F7 修正后属正常场景）：同键互覆，崩溃后只剩最后写者那份。

**修法方向**：存储键加入 `instanceId` + `windowLabel`（如 `drafts/<instanceId>/<pathHash 或 untitled-windowLabel>/`），进程间、窗口间写入互不覆盖；崩溃遗留靠既有 7 天 / 20 份清理兜底。meta 里已有 instanceId，只是键没用上。

### P2 · 删除必须「按实际写过的键」，不能按当前路径（中）

改名保存成功走 `applyPathSaveResult`（`useDocumentSession.ts:257-274`）：`adoptSavedPath` 换新路径 + `markSaved` 清脏；跨窗口改名跟随（`renamePath`）也换路径。若「isDirty 变 false 就删」按**当前路径**算键，草稿当初写在**旧路径键**下 → 旧键草稿成孤儿，崩溃后复活旧文件名。

**修法方向**：每窗口记录「最后一次实际写入的 draftKey」，干净/放弃时按记录的键删；路径变化时旧键随之删除或迁移。方案 §3.2 删触发 1 里「改名」这一项靠 isDirty 归零自动完成是不成立的。

### P3 · 原文件丢失的恢复分支要重写（中）

方案 §3.4「原文件已删/移走→恢复后保存自然走另存为」与验收 5 的隐含预期，均与现码不符（见 F6）：挂回 originPath 后 Ctrl+S 只会弹「保存失败: 文件已被移动或删除」。

**修法方向**：恢复时检测原文件是否还在——不在则按未命名恢复（保留 displayName），保存自然走另存为；或保存失败时显式引导另存为。§3.4 与验收口径同步改写。D2「挂回原路径」推荐本身没问题，但要带上这条兜底。

## 三、两条建议项（不阻塞，写进方案即可）

- **S1 多实例误报**：无单实例保护（`Cargo.toml` 无 single-instance 插件，`lib.rs` 无自定义互斥）。另一个**活着的** solo 进程的草稿会被 `instanceId !== 当前` 误判为可恢复。要么做存活判定（pid+启动时间核对，或心跳文件超时判死），要么在 §5 明写接受此边界。
- **S2 配对与损失窗口**：① meta/content 是两个文件各自原子写，断电可能「新 meta 配旧 content」——先写 content 后写 meta，meta 里加正文长度/哈希，读取时配对校验，不一致视为损坏。② 明写最坏损失窗口：连续打字限频 10s + 序列化滞后约 2.5s（500ms 防抖 + 至多 2s 空闲调度，`useEditorSync.ts:37,87-96`），崩溃最多丢最近约 12 秒输入——这是设计取舍，写进 §5 免得被当「零丢失」。③ 关窗「取消」补写前应先 `flushPendingSerialize`（`useEditorSync.ts:196`），否则补写的仍是滞后基线。

## 四、拍板项与验收口径

- **D1–D4 无异议**：提示条、挂回原路径标脏、7 天/20 份、永远开——推荐均合理，与 solo「不擅动用户文件、少配置面」立场一致。D2 需与 P3 兜底绑定。
- **验收补充三条**（对应三处必修，真机走）：
  7. 改字→改名保存成功→强杀→重启→不应出现旧文件名的恢复条（验 P2）。
  8. 崩溃后手动删掉原文件→恢复→保存→内容必须能落盘（另存为/未命名），不能只报「保存失败」（验 P3）。
  9. 两窗同开一篇各改不同内容→强杀→重启→两份内容都应可恢复（验 P1）。

## 五、处置建议

批准方向 B → 先把 P1/P2/P3 修订进方案（含 F6/F7 两处事实更正、§5 边界改写）→ 再按原四阶段实施。阶段划分、四处同步、不碰内核的判断均无问题，无需重跑 5 套契约锁的结论成立。