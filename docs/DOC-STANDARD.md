---
title: 文档规范（SSOT + DRY + frontmatter 标准）
type: core
audience: agent
status: active
tags: [文档规范, ssot, frontmatter, 死链, 减文件]
summary: 全仓库文档的写法与治理规则：单一真源 / 不重复 / 减文件 / 死链即 Bug / frontmatter 字段标准
updates: [docs/INDEX.md, AGENTS.md]
---

# 文档规范

> **目标**：每件事只在一处写真版，别处只引用不复制 —— 根除冗余、版本不一致与 AI 读取无效上下文。
> 本文件是文档规范的**定义真理源**；文档全量清单与每份的 tag/摘要见 [docs/INDEX.md](./INDEX.md)。

## 一、单一真实源（SSOT）

- 每个事实只在一处写（真理源），别处只放「一句指向它的话 + 链接」，不抄内容。
- **代码级 SSOT**：命令名 → `src/services/tauri/command-names.ts`；命令定义/快捷键 → `src/commands/registry.ts`；字体 → `src/constants/fonts.ts` + `src/utils/fontStack.ts`；主题色彩 → `src/themes/types.ts::CSS_VAR_MAP`。完整地图见 [docs/agent-playbook.md §A](./agent-playbook.md) 与 [docs/sensitive-areas.md §11.6](../docs/sensitive-areas.md)。
- **代码真相优先**：文档与代码不符时，**以代码为准并更新文档**（不以注释、不以记忆）。

## 二、不要重复自己（DRY）

- 信息拆成原子可复用内容，全局统一引用而非复制。
- 纯指针/索引类文件（无独家内容）应并入真理源后删除，不留空壳。
- 多语言 README（zh-CN / ja-JP / ko-KR）是必要本地化，**不算冗余，保留**。

## 三、L2 减文件纪律（实操顺序）

1. 合并/删文件前，先确认独有价值内容**已存在于真理源**。
2. 先把**所有引用它的链接改指**真理源。
3. 再删文件。
4. 删后用「含隐藏目录的递归 grep」跑死链扫描，确认**零孤儿引用**。

- **两层受众区分**：人类文档（README / CONTRIBUTING / SECURITY / 多语言 README）保持可读、不碎片化；agent 文档（ARCHITECTURE / AGENTS / HANDOVER / docs/\*）可激进原子化以省 AI 上下文。
- **禁止为做「原子 include」引入构建工具/新脚本**（守「不擅自装软件」纪律）；Markdown 的 DRY 用**链接引用**实现，不引 preprocessor。

## 四、死链即 Bug

- 任何指向已删/已改名文件的链接都是 Bug，**发现即修**。
- 删文件走 §三 顺序（先改引用再删）。

## 四点五、指代码位置用「符号引用」，不写行号

> **判据：照着这句话去文件里搜一下就能定位吗？要靠数行才找得到的，不合格。**

- **只写「文件名 + 函数名 / 常量名 / 键名 / 事件名 / 选择器 / CSS 变量名 / 小节号」**，不写 `文件:行号`、不写「第几行 / 第几列」。
- 原因：行号是**位置寻址**，代码一改就**静默指错且不报错**；符号名是**名字寻址**，人搬到哪都能搜到。（术语：symbolic reference 符号引用 / 反面 positional reference 位置式引用）
- 找不到名字可指时，**给那个位置起个名**（提成常量、加注释标记），而不是敷衈写行号。
- 第三方依赖（`node_modules` 里的包）同理：写「包名 + 导出名 / 规则名」，不写包内行号。
- **例外只有两种**：① 排查 / 账本类记录里「当时查到的是这里」的**现场证据**；② **代码块或命令参数里的真实行号**（如 `sed -n 40,60p`）。即便例外，也应写明这是「当时快照」。
- **自动校验**：[`docs-lint.spec.ts`](../src/__tests__/docs-lint.spec.ts) 会扫活文档里的 `文件名:行号` 并报错（`docs/archive/` 与 `outputs/` 已豁免）。2026-12-15 全仓治理，活文档 162 条位置引用清零。

## 五、改动自查（触发式，见 AGENTS.md §3）

- **语法 / 逻辑**：每改一处立刻自查，不只改完才查。
- **交叉引用（死链）**：**仅删除 / 重命名 / 移动文件时**查（`grep -rn "<文件名>" --include=*.md`）。纯内容改动不查。
- **`updates` 字段**：仅在改**架构 / 公共接口 / schema / Rust 命令 / 敏感区 / 发版流程**时回查联动对象；其余改动不查。

## 六、frontmatter 标准（每份文档必带）

> 全仓库 markdown 文档（`README` 系列与测试 fixture 除外）顶部必须有 YAML frontmatter：

```yaml
---
title: 文档名（人类可读）
type: core | guide | principle | proposal | archive | product | adr | reference | review | report | audit | research
audience: user | dev | agent | maintainer
status: active | proposal | archive | deprecated
tags: [主题标签，小写英文，逗号分隔]
summary: 一句话摘要（≤40 汉字，说明本文是什么、给谁用）
updates: [本文事实来源 / 联动对象——改这些代码或文档必须回查本文]
---
```

- `type` 取值：**core**（全项目真理源：ARCHITECTURE / BUILD_GUIDE / AGENTS / KNOWN-ISSUES / CHANGELOG / RELEASE_PROCESS / INDEX / DOC-STANDARD）· **guide**（指南 / 手册）· **principle**（原则 / 理念）· **proposal**（未执行提案）· **archive**（历史快照 / 归档）· **product**（对外产品导览）· **adr**（决策记录，`docs/adr/` 专用，只增不改）· **reference**（速查表 / 索引类，如 code-wiki/08）· **review**（審核 / 评审 / 调研报告，含竞品调研）· **report**（复审 / 复查 / 复盘底稿）· **audit**（审计 / 一致性核查）· **research**（技术调研 / 外部实现核查）
  > 后四类（review / report / audit / research）是 2026-12-15 根据全仓实测补入的：此前枚举只到 reference，而仓库实际已在用 review（34 份）、report（9 份）、audit（2 份）、research（1 份），属于「定义落后于实际」而非文档违规。四类均为**一次性产出物**，默认与 `status: archive` 搭配，不进真理源链。
- `audience`：**user**（终端用户）· **dev**（开发者）· **agent**（AI 代理）· **maintainer**（维护者 / 发布者）
- `status` 语义：描述**文档自身**的生命周期，**不用于标记内容里的未结项**。「里面还有待办」≠「文档还在维护」——把待办写进 `status` 会产出 `type: archive` + `status: active` 这种自相矛盾的组合。**未结项一律登记 [docs/KNOWN-ISSUES.md §二](./KNOWN-ISSUES.md)**（待办的唯一真理源）。取值：**active**（活跃维护）· **proposal**（提案待定）· **draft**（起草中，如活跃方案稿）· **parked**（明确搁置、保留重启条件）· **accepted**（ADR 批准产物，ADR 专用）· **archive**（已归档冻结）· **deprecated**（已废弃）。档案区文件一律 `status: archive`（2026-11-23 治理审核已全量纠正；历史遗留的 done / 已处理 等枚举外值按「归档即免责」不再回改）。**`archived` 是错拼，不是免赦值**：2026-12-15 全仓实测还有 3 份写成 `archived`（genius 核查 / 超 PM 评审 / vmark 调研），已统一改回 `archive`。
- **非法组合**：`type: archive`（历史快照）**不得**搭配 `status: active`（活跃维护）——二者语义互斥。已归档文档若仍有参考价值，用 `status: archive`，靠 INDEX 备注指明「未结项归口在哪」。
- **与 DOC-LIFECYCLE 三标记的关系**：`doc-life` / `review-by` / `owner` 三标记**只在决策区（adr/）与档案区（archive/）强制**，契约区文档不强制（用 status + INDEX 台账代替，避免两套字段并存打架）；写了就按 DOC-LIFECYCLE §二语义填。
- **新增文档**：必须带完整 frontmatter + 在 [docs/INDEX.md](./INDEX.md) 登记一行 + 需要时在 [AGENTS.md](../AGENTS.md) 文档地图加一行。
- **事实变化时**：更新对应文档 `status`（如 active → archive）与 `summary`，不硬撑过期内容。
- **INDEX 与源文档必须逐字一致**：`docs/INDEX.md` 的 type/status 列是**照抄**源文档 frontmatter，不是独立判断。改任一侧，另一侧同步（曾出现索引写 `archive`、源文件是 `proposal` 的漂移）。

## See also

- [文档索引与术语表](./INDEX.md)
- [Agent 契约](../AGENTS.md)
