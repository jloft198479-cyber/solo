---
title: solo — 本地优先的 Markdown 编辑器
type: product
audience: user
status: active
tags: [产品导览, README]
summary: 产品介绍/安装/开发起步（简体中文）
updates: [README.md, README.ja-JP.md, README.ko-KR.md, docs/solo产品精神.md]
---

<p align="center">
  <img src="./public/icon.png" width="160" alt="solo Logo" />
</p>

<h1 align="center">solo</h1>

<p align="center">
  <strong>本地优先、极简沉浸的 Markdown 编辑器</strong>
</p>

<p align="center">
  <a href="https://solo.weimabbs.com/">🌐 官方网站</a>
  ·
  <a href="./README.md">English</a>
  ·
  <a href="./README.zh-CN.md">简体中文</a>
  ·
  <a href="./README.ja-JP.md">日本語</a>
  ·
  <a href="./README.ko-KR.md">한국어</a>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/license-Apache--2.0-blue.svg" alt="开源协议：Apache 2.0" />
  <img src="https://img.shields.io/badge/platform-Windows%2010%2B-0078D6.svg" alt="支持平台：Windows 10 及以上" />
  <img src="https://img.shields.io/github/v/release/jloft198479-cyber/solo.svg" alt="最新版本" />
  <img src="https://img.shields.io/github/stars/jloft198479-cyber/solo.svg" alt="GitHub Stars" />
</p>

## 界面截图

<p align="center">
  <img src="./docs/screenshots/screenshot-main.png" width="860" alt="solo 主编辑界面 — 书卷气主题" />
</p>

<table align="center">
  <tr>
    <td><img src="./docs/screenshots/theme-night.png" width="270" alt="solo 夜读墨色暗色主题" /></td>
    <td><img src="./docs/screenshots/theme-elegant.png" width="270" alt="solo 素笺浅色主题" /></td>
    <td><img src="./docs/screenshots/theme-jade.png" width="270" alt="solo 黛青主题" /></td>
  </tr>
</table>

<p align="center">
  <img src="./docs/screenshots/compact-window.png" width="240" alt="solo 窄窗竖屏形态" />
</p>

## 产品定位

solo 是一款免费、开源的 Windows Markdown 编辑器，一把「专为文字而生的手术刀」——秒开秒关、书卷气质、本地文件、不作生态。不是笔记软件，不是知识库。

## 核心特性

- **所见即所得** — 基于 TipTap / ProseMirror，输入即渲染，告别分栏预览。
- **多窗口** — 同时打开多个文件，每窗口独立会话。切窗口内容不丢失，并排对照无压力。
- **扩展语法** — KaTeX 数学公式、Mermaid 图表、GFM 表格、脚注、Frontmatter YAML、Callout（12 种，配色跟随主题）、WikiLink、高亮、上下标。
- **文艺版面** — 9 套书卷气主题（书卷气 / 夜读墨色 / 素笺 / 朱墨 / 朱墨暗 / 纸白 / 黛青 / 藕荷 / 石墨），支持自定义，字体按需下载，精心调校行距与留白。
- **桌面原生** — 无边框窗口、系统菜单、右键新建 .md、双击标题栏最大化、置顶。自动保存可选（默认关闭）。
- **内存克制** — 多窗口下 WebView2 MemoryUsageTargetLevel 自动降级，编辑器懒初始化，轻量安装包（基于系统 WebView2）。
- **复制为 HTML** — 一键复制富文本 HTML 到剪贴板，完整主题跟随，所见即所得。
- **格式保真** — 完整 Markdown round-trip 测试 + CommonMark spec 稳定性验证（测试数以 `bun run test` 为准），粘贴 Markdown 自动转换；Ctrl+C 复制出去的是干净文字（选区含公式 / 图表 / 互链等专有语法时自动给 Markdown 源码），要源码可按「复制为 Markdown」（Mod+Shift+M）。**solo 对文件做了什么、不会做什么，白纸黑字写在 [保真承诺](docs/FIDELITY-PROMISE.md) 里**——每条都挂着能跑的测试。

## 技术架构

Tauri 2（Rust）→ Vue 3 + Pinia + TipTap/ProseMirror + Tailwind CSS 4

* 前端业务层统一通过 `services/tauri/` 封装调用 Rust 命令
* Rust 侧返回结构化 DTO + `AppError`
* 通用能力优先使用 Tauri 官方插件

## 安装

从 [Releases](https://github.com/jloft198479-cyber/solo/releases) 下载最新安装包。支持自定义安装路径。

首次启动后可在设置中开启 Windows 文件关联（右键新建 .md）。

## 开发

```bash
bun install
bun run dev          # 纯前端
bun run dev:tauri    # 全栈开发
bun run build:tauri  # 构建安装包
bun run test         # 运行测试
```

需要 Rust 1.96+ 和 MSVC Build Tools。项目提供 `launch-dev.bat` 一键启动开发模式。

> **给 AI / 协作者：** 本项目的全部规则（禁令清单 · 真理源地图 · 敏感区索引）都在 [`AGENTS.md`](./AGENTS.md)，动手前必读。

## 联系方式

- 官方网站：<https://solo.weimabbs.com/>
- 微信：fzz198479

## License

solo 基于 [Apache License 2.0](LICENSE) 开源，基于 [MarkLight](https://github.com/xiaodou997/marklight) 重构而来。
