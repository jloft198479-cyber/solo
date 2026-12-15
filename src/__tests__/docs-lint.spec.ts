/**
 * docs 死链自动检查（task 2）。
 *
 * 用途：文档搬家 / 改名后，任何指向已不存在文件的相对链接都会让 Agent 全文检索命中
 * 过时结论。本 spec 在 `bun run test:full` 时随全量回归一起跑，把死链挡在合并前。
 *
 * 范围：仓库根下的文档 .md（docs/、wiki/、根级 README/AGENTS/ARCHITECTURE 等）。
 * 跳过：node_modules / dist / src-tauri / target / website / design-samples / public /
 *       outputs（agent 生成物）/ archive（历史快照，内部链接冻结不查）/ src（源码，其 .md 是测试夹具非文档）。
 * 不查：外部链接(http/邮件)、纯锚点(#sec)、wiki 互链([[...]])、脚注定义([^1]:)、
 *       代码块/行内代码里的「语法举例」、不像文件路径的目标(无 / 也无 . 的裸词)。
 */
import { describe, it, expect } from 'vitest';
import { resolve, dirname, relative } from 'node:path';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

function findRepoRoot(from: string): string {
  let dir = from;
  for (let i = 0; i < 12; i++) {
    if (existsSync(resolve(dir, 'package.json'))) return dir;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error('[docs-lint] 找不到仓库根');
}

const ROOT = findRepoRoot(dirname(fileURLToPath(import.meta.url)));
const SKIP_DIRS = new Set([
  'node_modules', 'dist', 'src-tauri', 'target', 'website', 'design-samples', 'public', 'outputs', 'archive', 'src',
]);

// 行内链接 [label](path) 与图片 ![alt](path)
const INLINE = /\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
// 参考式定义 [label]: path —— 排除脚注定义 [^1]:
const REFDEF = /^\s*\[(?![\^])[^\]]+\]:\s*(\S+)/gm;

/** 去掉围栏代码块与行内代码，避免把「举例 markdown 语法」当成真链接 */
function stripCode(md: string): string {
  return md
    .replace(/```[\s\S]*?```/g, '')
    .replace(/~~~[\s\S]*?~~~/g, '')
    .replace(/`[^`\n]*`/g, '');
}

function* walk(dir: string): Generator<string> {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name) || entry.name.startsWith('.')) continue;
    const p = resolve(dir, entry.name);
    if (entry.isDirectory()) yield* walk(p);
    else if (entry.name.endsWith('.md')) yield p;
  }
}

function extractTargets(md: string): string[] {
  const out: string[] = [];
  for (const m of md.matchAll(INLINE)) out.push(m[1]);
  for (const m of md.matchAll(REFDEF)) out.push(m[1]);
  return out;
}

const isExternal = (t: string): boolean =>
  /^(https?:|mailto:|tel:)/i.test(t) || t.startsWith('//');

/** 像文件路径：含 / 或含 .(扩展名感) 或就是 ./ ../ . .. */
const looksLikePath = (t: string): boolean =>
  /[./]/.test(t) || /^\.\.?$/.test(t);

describe('docs 死链检查', () => {
  it('所有相对链接应指向存在的文件', () => {
    const dead: string[] = [];
    for (const file of walk(ROOT)) {
      const md = stripCode(readFileSync(file, 'utf8'));
      const rel = relative(ROOT, file).split(/[\\/]/).join('/');
      for (const raw of extractTargets(md)) {
        // 去掉锚点 / 查询串，只判文件是否存在
        const target = raw.split('#')[0].split('?')[0];
        if (!target || target.startsWith('#')) continue;
        if (isExternal(target)) continue;
        if (!looksLikePath(target)) continue;
        // 以 / 开头按仓库根解析，否则按当前文件目录解析
        const abs = target.startsWith('/')
          ? resolve(ROOT, target.replace(/^\/+/, ''))
          : resolve(dirname(file), target);
        // 目标落在被忽略 / 非文档目录（outputs/archive/src-tauri/…）内时不查：
        // 这些目录不进版本库或仅生成物，CI/克隆环境本就不存在，属预期，不应判死链
        // （SKIP_DIRS 已把它们排除在扫描源之外，这里对「指向它们的链接」做对称处理）。
        if (SKIP_DIRS.has(relative(ROOT, abs).split(/[\\/]/)[0])) continue;
        if (!existsSync(abs)) dead.push(`${rel}  →  ${raw}`);
      }
    }
    expect(dead, `发现 ${dead.length} 处死链：\n` + dead.join('\n')).toEqual([]);
  });
});

/* ────────────────────────────────────────────────────────────────────────────
 * 项目位置硬编码检查（2026-11-10 加）
 *
 * 起因：项目文件夹从 `md-editor` 改名为 `03-solo` 后，一批启动/构建脚本因写死
 *      绝对路径而失效（`cd` 到不存在的目录）。
 * 判据：**不**扫工具链路径（`M:\rust` / `M:\VS` / `D:\nodejs` 属本机环境事实，
 *      见 BUILD_GUIDE.md）；只盯「项目所在目录」这一个前缀，且该前缀从仓库实际
 *      位置动态推导 —— 本 spec 自身也不写死具体路径。
 * 范围：git 跟踪的脚本 / 源码 / 文档；跳过历史归档与 agent 生成物。
 * 边界：仓库若直接放在盘符根（如 `F:\`），前缀过宽会误伤，此时跳过并告警。
 * ──────────────────────────────────────────────────────────────────────────── */

/** 只看这些扩展名，避免把图片 / 锁文件当文本读 */
const GUARD_EXT = /\.(md|markdown|bat|cmd|ps1|py|mjs|cjs|js|ts|vue|json|jsonc|toml|ya?ml)$/i;
/** 历史归档 / 生成物：归档即免责，不参与检查 */
const GUARD_SKIP = /^(docs\/archive\/|\.archive-档案室\/|outputs\/)/;

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

describe('项目位置硬编码检查', () => {
  it('被 git 跟踪的脚本/源码/文档不应写死项目所在目录的绝对路径', () => {
    const parentSegs = dirname(ROOT).split(/[\\/]/).filter(Boolean);
    if (parentSegs.length <= 1) {
      console.warn('[docs-lint] 仓库位于盘符根，项目位置前缀过宽，跳过硬编码检查');
      return;
    }
    const prefix = escapeRe(parentSegs.join('/')).replace(/\//g, '[\\\\/]+');
    const hardcoded = new RegExp(`${prefix}[\\\\/]`, 'i');

    let tracked: string[];
    try {
      tracked = execFileSync('git', ['ls-files', '-z'], { cwd: ROOT, encoding: 'utf8' })
        .split('\0')
        .filter(Boolean);
    } catch {
      console.warn('[docs-lint] 取不到 git 跟踪清单（非 git 环境），跳过硬编码检查');
      return;
    }

    const hits: string[] = [];
    for (const rel of tracked) {
      if (GUARD_SKIP.test(rel) || !GUARD_EXT.test(rel)) continue;
      const text = readFileSync(resolve(ROOT, rel), 'utf8');
      text.split(/\r?\n/).forEach((line, i) => {
        if (hardcoded.test(line)) hits.push(`${rel}:${i + 1}  ${line.trim().slice(0, 120)}`);
      });
    }

    expect(
      hits,
      `发现 ${hits.length} 处项目位置硬编码（改名 / 挪位即失效）。\n` +
        `改成自定位：.bat 用 %~dp0、PowerShell 用 $PSScriptRoot、Node 用 import.meta.url、Python 用 __file__。\n` +
        hits.join('\n'),
    ).toEqual([]);
  });
});

/* ────────────────────────────────────────────────────────────────────────────
 * 表格行内裸竖线（2026-12-15 加）
 *
 * 起因：GFM 的单元格切分发生在 inline 解析**之前** ⇒ 即使竖线包在 code span 里，
 *      没转义也会被当列分隔，导致该行尾列内容被静默丢弃（KNOWN-ISSUES §二 #82/#83
 *      记的就是这个现象）。#84 曾被整行并进 #83 那一行，正是这么写坏的。
 * 判据：表格数据行的未转义 `|` 数不得多于表头行。少了是安全的（GFM 补空）。
 * 边界：只查结构、不判断“该不该转义”；archive/ 已被 walk 跳过（归档即免责）。
 * ──────────────────────────────────────────────────────────────────────────── */

describe('docs 表格结构检查', () => {
  it('表格数据行的裸竖线数不得多于表头（否则尾列被静默丢弃）', () => {
    const bad: string[] = [];
    const BS = String.fromCharCode(92);

    /** 数一行里未被转义的 `|` —— 遇到 `\x` 跳过两位 */
    const countPipes = (line: string): number => {
      let n = 0;
      for (let i = 0; i < line.length; i++) {
        if (line[i] === BS) {
          i++;
          continue;
        }
        if (line[i] === '|') n++;
      }
      return n;
    };

    const isSeparator = (line: string): boolean =>
      /^\|?[\s:|-]+\|?$/.test(line.trim()) && line.includes('-');

    for (const file of walk(ROOT)) {
      const lines = readFileSync(file, 'utf8').split(/\r?\n/);
      const rel = relative(ROOT, file).split(/[\\/]/).join('/');
      let i = 0;
      while (i < lines.length - 1) {
        if (lines[i].trim().startsWith('|') && isSeparator(lines[i + 1])) {
          const head = countPipes(lines[i]);
          let j = i + 2;
          while (j < lines.length && lines[j].trim().startsWith('|')) {
            const n = countPipes(lines[j]);
            if (n > head) {
              bad.push(
                `${rel}:${j + 1}  裸竖线 ${n} > 表头 ${head} 条  「${lines[j].trim().slice(0, 60)}…」`,
              );
            }
            j++;
          }
          i = j;
        } else {
          i++;
        }
      }
    }

    expect(
      bad,
      `发现 ${bad.length} 行表格裸竖线多于表头（渲染时尾列内容会被丢弃）：\n` +
        bad.join('\n') +
        '\n修法：单元格内容里的竖线写成反斜杠转义（code span 内同样要转义）。',
    ).toEqual([]);
  });
});

/* ────────────────────────────────────────────────────────────────────────────
 * frontmatter 枚举合规（2026-12-15 加）
 *
 * 起因：一次全仓普查发现 `type: review` 用了 34 份、`report` 9 份，而 DOC-STANDARD
 *      的枚举里一个都没有 —— 定义落后于实际，两份文件各自“正确”。这类漂移链接检查
 *      抓不住（都是行内代码、无链接），只能靠枚举比对。另有 3 份把 archive 写成
 *      `archived`，词义没错、但不是枚举值，脚本与人各说各话。
 * 判据：type / status 必须在 DOC-STANDARD 枚举内；历史豁免值显式列出，不靠默认放过。
 * ──────────────────────────────────────────────────────────────────────────── */

const FM_TYPES = new Set([
  'core', 'guide', 'principle', 'proposal', 'archive', 'product', 'adr', 'reference',
  'review', 'report', 'audit', 'research',
]);
const FM_STATUS = new Set([
  'active', 'proposal', 'draft', 'parked', 'accepted', 'archive', 'deprecated',
]);
/** 档案区历史遗留值：DOC-STANDARD 明写「按归档即免责不再回改」 */
const FM_STATUS_GRANDFATHERED = new Set(['done', '结论', '已处理', 'implemented']);

describe('docs frontmatter 枚举检查', () => {
  it('type / status 必须在 DOC-STANDARD 枚举内', () => {
    const bad: string[] = [];
    for (const file of walk(ROOT)) {
      const rel = relative(ROOT, file).split(/[\\/]/).join('/');
      const head = readFileSync(file, 'utf8').slice(0, 800);
      const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(head);
      if (!fm) continue;
      const get = (key: string): string | undefined => {
        const m = new RegExp('^' + key + ':\\s*(\\S+)\\s*$', 'm').exec(fm[1]);
        return m?.[1];
      };
      const t = get('type');
      const s = get('status');
      if (t && !FM_TYPES.has(t)) bad.push(`${rel}  type: ${t}`);
      if (s && !FM_STATUS.has(s) && !FM_STATUS_GRANDFATHERED.has(s)) {
        bad.push(`${rel}  status: ${s}`);
      }
    }
    expect(
      bad,
      `发现 ${bad.length} 处枚举外的 frontmatter 值：\n` +
        bad.join('\n') +
        '\n枚举定义见 docs/DOC-STANDARD.md；确实需要新值就先扩枚举，再放开文档。',
    ).toEqual([]);
  });
});

/* ────────────────────────────────────────────────────────────────────────────
 * 位置式引用（2026-12-15 加）：活文档不许写「文件:行号」
 *
 * 缘起：DOC-STANDARD §四点五 定「指代码位置用符号引用，不写行号」。理由是行号是
 *      位置寻址 —— 代码一改就静默指错且不报错。2026-12-15 治理时实测到活的漂移
 *      案例：CHANGELOG 指 `MarkdownEditor.vue:902-913` 说「doc 引用缓存」，而那段
 *      已成销毁清理代码（缓存真实在别处几百行之后）；台账指某行是拖入逻辑，实际
 *      早已漂了 52 行。两条都读起来毫无破绽。
 *
 * 判据：`文件名.ext:数字`（含 `:12-15` / `:12,15` / `:12/15`）。
 * 豁免：docs/archive/ 与 outputs/（GUARD_SKIP，与硬编码检查共用）；代码围栏与行内
 *      代码不豁免 —— 因为「需要靠它去定位」的引用也常常写在反引号里。
 *      例外仅 DOC-STANDARD 明写的两种：现场证据（archive/ 已覆盖）与命令行参数里的
 *      真实行号（形如 `sed -n 1,40p`，不含文件名冒号，天然不会命中）。
 * ──────────────────────────────────────────────────────────────────────────── */

/** 文件名（可多段点、可带路径）+ :行号（可范围/多段）；g 让同一行多处都查到 */
const POSITIONAL_REF =
  /(?<![A-Za-z0-9_\-./])((?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*\.(?:ts|vue|rs|json|py|mjs|css|nsh|bat|ps1|yml|md|html)):(\d+(?:\s*[-~/,]\s*\d+)*)/g;

describe('docs 位置式引用检查', () => {
  it('活文档不许出现「文件:行号」，应改用符号名（DOC-STANDARD §四点五）', () => {
    const hits: string[] = [];
    for (const file of walk(ROOT)) {
      const rel = relative(ROOT, file).split(/[\\/]/).join('/');
      if (GUARD_SKIP.test(rel + '/') || /(^|\/)archive\//.test(rel)) continue;
      const lines = readFileSync(file, 'utf8').split(/\r?\n/);
      lines.forEach((line, i) => {
        for (const m of line.matchAll(POSITIONAL_REF)) {
          hits.push(`${rel}:${i + 1}  ${m[1]}:${m[2]}`);
        }
      });
    }
    expect(
      hits,
      `发现 ${hits.length} 处「文件:行号」位置式引用（改代码后会静默指错）：\n` +
        hits.join('\n') +
        '\n改成符号引用：文件名 + 函数名/常量名/键名/事件名/选择器/小节号。' +
        '\n判据：照着这句话去文件里搜一下就能定位；要靠数行才找得到的，不合格。' +
        '\n例外只有「当时查到的是这里」的现场证据（放 archive/）与命令行参数里的真实行号。',
    ).toEqual([]);
  });
});
