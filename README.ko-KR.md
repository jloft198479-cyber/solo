---
title: solo — 로컬 우선 Markdown 에디터
type: product
audience: user
status: active
tags: [产品导览, README]
summary: 제품 소개/설치/개발 시작 (한국어)
updates: [README.md, README.zh-CN.md, README.ja-JP.md, docs/solo产品精神.md]
---

<p align="center">
  <img src="./public/icon.png" width="160" alt="solo Logo" />
</p>

<h1 align="center">solo</h1>

<p align="center">
  <strong>로컬 우선, 미니멀 몰입형 Markdown 편집기</strong>
</p>

<p align="center">
  <a href="https://solo.weimabbs.com/">🌐 공식 웹사이트</a>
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
  <img src="https://img.shields.io/badge/license-Apache--2.0-blue.svg" alt="라이선스: Apache 2.0" />
  <img src="https://img.shields.io/badge/platform-Windows%2010%2B-0078D6.svg" alt="지원 플랫폼: Windows 10 이상" />
  <img src="https://img.shields.io/github/v/release/jloft198479-cyber/solo.svg" alt="최신 릴리스" />
  <img src="https://img.shields.io/github/stars/jloft198479-cyber/solo.svg" alt="GitHub stars" />
</p>

## 스크린샷

<p align="center">
  <img src="./docs/screenshots/screenshot-main.png" width="860" alt="solo 메인 편집기 화면 — 서권기 테마" />
</p>

<table align="center">
  <tr>
    <td><img src="./docs/screenshots/theme-night.png" width="270" alt="solo 야독묵색 다크 테마" /></td>
    <td><img src="./docs/screenshots/theme-elegant.png" width="270" alt="solo 소견 라이트 테마" /></td>
    <td><img src="./docs/screenshots/theme-jade.png" width="270" alt="solo 대청 테마" /></td>
  </tr>
</table>

<p align="center">
  <img src="./docs/screenshots/compact-window.png" width="240" alt="solo 컴팩트 창" />
</p>

## 개요

solo는 "글을 위한 메스" — 즉시 실행되고, 로컬 `.md` 파일을 직접 편집하며, 필요 없으면 사라집니다. 노트 앱도, 지식 베이스도, 플랫폼도 아닙니다.

## 기능

- **WYSIWYG 편집** — TipTap / ProseMirror 기반. 입력 즉시 렌더링
- **멀티 윈도우** — 여러 파일을 별도 창에서 동시 편집. 포커스 전환 시 콘텐츠 유지
- **확장 구문** — KaTeX 수식, Mermaid 다이어그램, GFM 표, 각주, Frontmatter YAML, Callout(12종, 색상은 테마를 따름), WikiLink, 하이라이트, 위첨자/아래첨자
- **우아한 타이포그래피** — 9가지 테마(书卷气 / 夜读墨色 / 素笺 / 朱墨 / 朱墨暗 / 纸白 / 黛青 / 藕荷 / 石墨, 테마명은 UI 표기 그대로 중국어), 폰트 온디맨드 다운로드
- **데스크톱 네이티브** — 프레임리스 창, 우클릭 새 .md 만들기, 제목 표시줄 더블클릭 최대화, 항상 위에 표시
- **메모리 절약** — 포커스 상실 시 WebView2 MemoryUsageTargetLevel 감소, 편집기 지연 초기화, 가벼운 설치 프로그램(시스템 WebView2 사용)
- **HTML 복사** — 원클릭으로 리치 HTML을 클립보드에 복사, 테마 따름, 보이는 그대로 출력
- **형식 충실도** — 완전한 Markdown 왕복 테스트 + CommonMark spec 안정성 검증(테스트 수는 `bun run test` 참조). Markdown 붙여넣기 자동 변환, Ctrl+C는 정리된 일반 텍스트를 복사합니다(수식·다이어그램·위키링크 등이 포함된 선택 시에만 Markdown 소스). 소스가 필요하면 **Copy as Markdown**(Mod+Shift+M)을 사용하세요.

## 기술 스택

Tauri 2 (Rust) → Vue 3 + Pinia + TipTap/ProseMirror + Tailwind CSS 4

## 설치

[Releases](https://github.com/jloft198479-cyber/solo/releases)에서 최신 설치 프로그램을 다운로드하세요.

## 개발

```bash
bun install
bun run dev
bun run dev:tauri
bun run build:tauri
bun run test
```

Rust 1.96+ 및 MSVC Build Tools가 필요합니다.

> **AI agents / contributors:** all project rules live in [`AGENTS.md`](./AGENTS.md) — read it before making changes.

## 연락처

- 공식 웹사이트: <https://solo.weimabbs.com/>
- WeChat: fzz198479

## License

[Apache License 2.0](LICENSE)에 따라 오픈소스로 제공됩니다. [MarkLight](https://github.com/xiaodou997/marklight)에서 포크되었습니다.
