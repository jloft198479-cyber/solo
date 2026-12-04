#!/usr/bin/env node
// solo 性能测速车道 · 语料生成器
//
// 用途：生成三份「可复现」的中文 Markdown 语料（1 万 / 5 万 / 20 万字），
//       供 scripts/perf/measure.mjs 反复测量同一份输入。
//
// 纪律：
// - 种子化（mulberry32），同一 --seed 产出逐字节相同的文件，A/B 对比才有意义；
// - 只写 outputs/perf/corpus/（该目录被 .gitignore 忽略），**绝不碰用户真实文档**；
// - 不引入任何依赖（纯 node 内置模块）。
//
// 用法：
//   node scripts/perf/gen-corpus.mjs                # 生成 10k / 50k / 200k
//   node scripts/perf/gen-corpus.mjs --seed 7       # 换种子
//   node scripts/perf/gen-corpus.mjs --sizes 10k,50k

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const OUT_DIR = path.join(ROOT, 'outputs', 'perf', 'corpus');

// 语料规模（字符数 = JS 字符串长度；与 11-18 收手文档的「5 万字」门槛同量级）
// tiny = 启动固定开销对照（几乎没有文档增量）；500k = heavy 档（门槛 500_000，取 505_000 留余量）
// ⚠️ 档位按**源文本字符数**判（document-scale.ts 的 countVisibleChars），不是编辑器文本长度；
//    extreme 档（2_000_000）打开前要用户确认，本车道不碰。
const SIZES = { 'tiny': 500, '10k': 10_000, '50k': 50_000, '200k': 200_000, '500k': 505_000 };

// 结构配比：每 20 个块插一个二级标题；其余块按下列权重轮换，贴近真实写作文档
const BLOCKS_PER_SECTION = 20;
const KIND_WEIGHTS = [
  ['para', 6],
  ['bullets', 2],
  ['numbers', 1],
  ['quote', 1],
  ['table', 1],
  ['code', 1]
];

// 句子池：固定文案，避免随机词表导致「同一份语料」在不同机器上不一致
const SENTENCES = [
  '这是一段用来模拟真实写作的中文文字，包含标点与语气词。',
  '他说：「重点在这里」，我们需要一段足够长的内容来撑出真实的排版高度。',
  '换句话说，性能测量的前提是同一份输入、同一台机器、同一套脚本。',
  '当文档变长时，编辑器的每一次按键都要重新计算布局与装饰。',
  '这里提到一个[链接](https://example.com)以及一段\u0060行内代码\u0060作为行内元素样本。',
  '中文与 English 混排时，标点边界与加粗范围最容易出问题。',
  '表格、列表、引用与代码块会走不同的解析与序列化分支。',
  '如果只测纯段落，测出来的数字对真实用户没有参考价值。'
];
const CODE_LINES = [
  'const total = items.reduce((sum, it) => sum + it.value, 0);',
  'if (!Number.isFinite(total)) throw new Error("bad total");',
  'for (const it of items) {',
  '  if (it.skip) continue;',
  '  console.log(it.name, it.value);',
  '}',
  'export function summarize(items) {',
  '  return { count: items.length, total };',
  '}'
];

/** mulberry32：小而稳的种子化 PRNG，保证跨机器逐字节一致 */
function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pickKind(rand) {
  const total = KIND_WEIGHTS.reduce((s, [, w]) => s + w, 0);
  let r = rand() * total;
  for (const [kind, w] of KIND_WEIGHTS) {
    r -= w;
    if (r <= 0) return kind;
  }
  return 'para';
}

function sentence(rand, n) {
  let out = '';
  for (let i = 0; i < n; i++) out += SENTENCES[Math.floor(rand() * SENTENCES.length)];
  return out;
}

function block(rand, index) {
  const kind = pickKind(rand);
  if (kind === 'bullets') {
    const n = 3 + Math.floor(rand() * 3);
    return Array.from({ length: n }, (_, i) => '- 列表项 ' + (i + 1) + '：' + sentence(rand, 1)).join('\n');
  }
  if (kind === 'numbers') {
    const n = 3 + Math.floor(rand() * 2);
    return Array.from({ length: n }, (_, i) => (i + 1) + '. 编号项 ' + (i + 1) + '：' + sentence(rand, 1)).join('\n');
  }
  if (kind === 'quote') return '> 引用：' + sentence(rand, 2);
  if (kind === 'table') {
    const rows = 3 + Math.floor(rand() * 2);
    const head = '| 指标 | 数值 | 说明 |\n| --- | --- | --- |';
    const body = Array.from({ length: rows }, (_, i) => '| 项目 ' + (i + 1) + ' | ' + (10 + i * 7) + ' | ' + SENTENCES[i % SENTENCES.length].slice(0, 14) + ' |').join('\n');
    return head + '\n' + body;
  }
  if (kind === 'code') {
    const n = 5 + Math.floor(rand() * 4);
    return '\u0060\u0060\u0060js\n' + CODE_LINES.slice(0, n).join('\n') + '\n\u0060\u0060\u0060';
  }
  return '第 ' + (index + 1) + ' 段：' + sentence(rand, 2 + Math.floor(rand() * 2));
}

function build(targetChars, seed) {
  const rand = mulberry32(seed);
  const parts = ['# 性能测速语料（seed=' + seed + '）'];
  let chars = parts[0].length;
  let i = 0;
  while (chars < targetChars) {
    if (i % BLOCKS_PER_SECTION === 0) {
      const h = '## 第 ' + (i / BLOCKS_PER_SECTION + 1) + ' 节标题';
      parts.push(h);
      chars += h.length;
    }
    const b = block(rand, i);
    parts.push(b);
    chars += b.length;
    i++;
  }
  return parts.join('\n\n') + '\n';
}

function parseArgs(argv) {
  const out = { seed: 1, sizes: Object.keys(SIZES) };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--seed') out.seed = Number(argv[++i]);
    else if (argv[i] === '--sizes') out.sizes = argv[++i].split(',').map(s => s.trim()).filter(Boolean);
  }
  return out;
}

const { seed, sizes } = parseArgs(process.argv.slice(2));
fs.mkdirSync(OUT_DIR, { recursive: true });
const report = [];
for (const key of sizes) {
  const target = SIZES[key];
  if (!target) { console.error('[gen-corpus] 未知规模：' + key + '（可选 ' + Object.keys(SIZES).join(' / ') + '）'); process.exit(1); }
  const text = build(target, seed);
  const file = path.join(OUT_DIR, 'perf-' + key + '.md');
  fs.writeFileSync(file, text, 'utf8');
  report.push({
    size: key,
    file: path.relative(ROOT, file).split(path.sep).join('/'),
    chars: text.length,
    lines: text.split('\n').length,
    sha256: crypto.createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 16)
  });
}
console.log(JSON.stringify({ seed, outDir: path.relative(ROOT, OUT_DIR).split(path.sep).join('/'), docs: report }, null, 2));
