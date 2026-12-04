#!/usr/bin/env node
// solo 内存归属测量（零依赖，驱动**已装 release 版**，不碰应用代码）
//
// 为什么要单独一个脚本：性能基线只给出「进程树私有内存」一个总数，
// 而 20 万字比极小文档多吃一百多 MB —— 不知道这些内存 在谁手里，就没法立项。
// 这里把它拆成三类：
//   ① solo.exe（Rust 侧：文档内容、撤销/会话等）
//   ② WebView2 渲染进程（DOM + 布局 + JS 堆 —— 编辑器真正花内存的地方）
//   ③ WebView2 浏览器/GPU/工具进程（多进程地板，与文档大小无关）
// 再加上 CDP 的硬数字：JS 堆、DOM 节点数、事件监听数、编辑器内元素数。
//
// --input 会在「载入 + 强制 GC」之后再打 40 个字、滚 4800 px，各读一次内存：
// 用来回答「基线里那组更高的数字，有多少是编辑与滚动本身造成的」。
//
// 安全纪律与 scripts/perf/measure.mjs 一致：只 kill 自己 spawn 的 PID（绝不用 /IM）、
// 不整体还原 session.json、语料跑完还原原始字节。
//
// 用法：
//   node scripts/perf/mem-attrib.mjs --sizes tiny,10k,50k,200k,500k --label mem1
//   node scripts/perf/mem-attrib.mjs --sizes 200k,500k --label mem2 --input
//   node scripts/perf/mem-attrib.mjs --doc D:\some\file.md --label mem-custom
// 输出：outputs/perf/<label>-<时间>.jsonl + <label>-<时间>.summary.md

import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const CORPUS_DIR = path.join(ROOT, 'outputs', 'perf', 'corpus');
const OUT_DIR = path.join(ROOT, 'outputs', 'perf');

const CONTENT_MIN_CHARS = 200;      // 与 measure.mjs 同口径：正文长度下限
const CONTENT_MIN_RATIO = 0.5;      // 与 measure.mjs 同口径：状态栏字数至少达源字符数的这个比例
const CONTENT_TIMEOUT_MS = 30_000;  // 内容迟迟不来的上限
const SETTLE_MS = 3_000;            // 载入后落定（装饰、语法高亮、异步任务）
const POST_GC_WAIT_MS = 500;        // 强制 GC 后再等一下再读堆
const LAUNCH_GAP_SEC = 25;          // 两次启动最小间隔（11-18 已知坑）
const INPUT_KEYS = 40;              // --input：打字样本数（与基线一致）
const KEY_INTERVAL_MS = 60;         // --input：每键间隔
const POST_TYPE_WAIT_MS = 800;      // --input：序列化防抖 500ms + 余量
const SCROLL_RAF_FRAMES = 120;      // --input：rAF 驱动滚动帧数
const SCROLL_RAF_STEP_PX = 40;      // --input：每帧推进距离（120×40=4800，与基线同距）
const SCROLL_MIN_ADVANCE_RATIO = 0.9;
const EDITOR_SELECTOR = '.ProseMirror';
const SCROLL_SELECTOR = '.mk-editor';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const nowMs = () => Date.now();
const mb = (bytes) => +(bytes / 1048576).toFixed(1);

function parseArgs(argv) {
  const out = {
    exe: process.env.SOLO_EXE || 'D:\\solo\\solo.exe',
    sizes: ['tiny', '10k', '50k', '200k', '500k'],
    label: 'mem',
    gap: LAUNCH_GAP_SEC,
    doc: null,
    input: false,
    outDir: OUT_DIR
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--exe') out.exe = argv[++i];
    else if (a === '--sizes') out.sizes = argv[++i].split(',').map((s) => s.trim()).filter(Boolean);
    else if (a === '--label') out.label = argv[++i];
    else if (a === '--gap') out.gap = Number(argv[++i]);
    else if (a === '--doc') out.doc = argv[++i];
    else if (a === '--out') out.outDir = argv[++i];
    else if (a === '--input') out.input = true;
  }
  return out;
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => { const p = srv.address().port; srv.close(() => resolve(p)); });
  });
}

async function connectCdp(port) {
  const deadline = nowMs() + 30_000;
  let list = null;
  while (nowMs() < deadline) {
    try {
      const r = await fetch('http://127.0.0.1:' + port + '/json/list');
      list = await r.json();
      if (list && list.length) break;
    } catch (e) { /* 还没起来 */ }
    await sleep(200);
  }
  if (!list || !list.length) return null;
  const target = list.find((t) => t.type === 'page') || list[0];
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('ws error')); });
  let seq = 0;
  const pending = new Map();
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.id && pending.has(m.id)) {
      const p = pending.get(m.id);
      pending.delete(m.id);
      if (m.error) p.rej(new Error(JSON.stringify(m.error))); else p.res(m.result);
    }
  };
  const send = (method, params) => new Promise((res, rej) => {
    const i = ++seq;
    pending.set(i, { res, rej });
    ws.send(JSON.stringify({ id: i, method: method, params: params || {} }));
  });
  const ev = async (expr) => {
    const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception ? r.exceptionDetails.exception.description : r.exceptionDetails.text);
    return r.result ? r.result.value : undefined;
  };
  const evJSON = async (expr) => JSON.parse(await ev('JSON.stringify(' + expr + ')'));
  const evJSONAsync = async (expr) => JSON.parse(await ev('(async function () { return JSON.stringify(await (' + expr + ')); })()'));
  return { ws: ws, send: send, ev: ev, evJSON: evJSON, evJSONAsync: evJSONAsync };
}

async function waitAppPage(c, timeoutMs) {
  const deadline = nowMs() + timeoutMs;
  while (nowMs() < deadline) {
    try {
      const href = await c.ev('location.href');
      if (typeof href === 'string' && href && href !== 'about:blank') return true;
    } catch (e) { /* 上下文被销毁 = 正在导航 */ }
    await sleep(150);
  }
  return false;
}

const PAGE_STATS = [
  '(function () {',
  '  var ed = document.querySelector(' + JSON.stringify(EDITOR_SELECTOR) + ');',
  '  var sc = document.querySelector(' + JSON.stringify(SCROLL_SELECTOR) + ');',
  '  var sb = (document.querySelector(".minimal-statusbar") || {}).innerText || "";',
  '  var m = sb.match(/([0-9][0-9,]*)\\s*字/);',
  '  return {',
  '    heavy: document.documentElement.classList.contains("doc-heavy"),',
  '    statusbarCount: m ? parseInt(m[1].replace(/,/g, ""), 10) : 0,',
  '    allElements: document.getElementsByTagName("*").length,',
  '    editorElements: ed ? ed.getElementsByTagName("*").length : -1,',
  '    editorBlocks: ed ? ed.querySelectorAll("p,h1,h2,h3,h4,h5,h6,li,pre,blockquote,table").length : -1,',
  '    editorTextLen: ed ? ed.innerText.length : -1,',
  '    images: document.getElementsByTagName("img").length,',
  '    scrollHeight: sc ? sc.scrollHeight : null,',
  '    scrollRoom: sc ? sc.scrollHeight - sc.clientHeight : 0',
  '  };',
  '})()'
].join('\n');

async function typeChar(send, ch) {
  const code = 'Key' + ch.toUpperCase();
  const vk = ch.toUpperCase().charCodeAt(0);
  await send('Input.dispatchKeyEvent', { type: 'keyDown', text: ch, unmodifiedText: ch, key: ch, code: code, windowsVirtualKeyCode: vk });
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: ch, code: code, windowsVirtualKeyCode: vk });
}

// 按**进程树**读内存，并保留每个进程的角色 —— 只看 solo.exe 会漏掉 WebView2 的大头
function readProcTree(pid) {
  try {
    const ps = [
      '$all = @(Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,CommandLine,WorkingSetSize,PrivatePageCount)',
      '$ids = New-Object System.Collections.Generic.List[int]',
      '$ids.Add(' + pid + ')',
      'for ($i = 0; $i -lt 5; $i++) { $parents = $ids.ToArray(); $kids = @($all | Where-Object { $parents -contains [int]$_.ParentProcessId } | Select-Object -ExpandProperty ProcessId); if ($kids.Count -eq 0) { break }; foreach ($k in $kids) { if (-not $ids.Contains([int]$k)) { $ids.Add([int]$k) } } }',
      '$sel = @($all | Where-Object { $ids -contains [int]$_.ProcessId })',
      '$sel | ForEach-Object { [pscustomobject]@{ pid = [int]$_.ProcessId; name = $_.Name; cmd = $_.CommandLine; ws = [int64]$_.WorkingSetSize; priv = [int64]$_.PrivatePageCount } } | ConvertTo-Json -Compress'
    ].join('; ');
    const raw = execFileSync('powershell', ['-NoProfile', '-Command', ps], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
    let arr = JSON.parse(raw);
    if (!Array.isArray(arr)) arr = [arr];
    const role = (p) => {
      const name = String(p.name || '').toLowerCase();
      const cmd = String(p.cmd || '');
      if (name === 'solo.exe') return 'solo';
      if (cmd.indexOf('--type=renderer') >= 0) return 'renderer';
      if (cmd.indexOf('--type=gpu-process') >= 0) return 'gpu';
      if (cmd.indexOf('--type=utility') >= 0) return 'utility';
      if (name.indexOf('msedgewebview2') >= 0) return 'browser';
      return 'other';
    };
    const byRole = {};
    let totalPriv = 0;
    let totalWs = 0;
    const list = arr.map((p) => {
      const r = role(p);
      const priv = Number(p.priv) || 0;
      const ws = Number(p.ws) || 0;
      totalPriv += priv;
      totalWs += ws;
      if (!byRole[r]) byRole[r] = { n: 0, privMB: 0, wsMB: 0 };
      byRole[r].n += 1;
      byRole[r].privMB = +(byRole[r].privMB + priv / 1048576).toFixed(1);
      byRole[r].wsMB = +(byRole[r].wsMB + ws / 1048576).toFixed(1);
      return { pid: p.pid, name: p.name, role: r, privMB: mb(priv), wsMB: mb(ws) };
    });
    return {
      count: list.length,
      totalPrivateMB: mb(totalPriv),
      totalWorkingSetMB: mb(totalWs),
      byRole: byRole,
      list: list
    };
  } catch (e) {
    return { error: e.message };
  }
}

function exeVersion(exe) {
  try {
    return execFileSync('powershell', ['-NoProfile', '-Command',
      '(Get-Item -LiteralPath ' + JSON.stringify(exe) + ').VersionInfo.ProductVersion'], { encoding: 'utf8' }).trim();
  } catch (e) { return null; }
}

// 收尾：只把本次语料路径从「最近文件 / 阅读位置」里摘掉，绝不整体还原
function scrubSession() {
  const file = path.join(process.env.LOCALAPPDATA || '', 'com.solomarkdown', 'session', 'document-session.json');
  try {
    if (!fs.existsSync(file)) return { touched: false, reason: 'no session file' };
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    const before = JSON.stringify(j);
    const inCorpus = (p) => typeof p === 'string' && p.toLowerCase().startsWith(CORPUS_DIR.toLowerCase());
    if (Array.isArray(j.recentFiles)) j.recentFiles = j.recentFiles.filter((p) => !inCorpus(p));
    if (j.readingPositions && typeof j.readingPositions === 'object') {
      for (const k of Object.keys(j.readingPositions)) if (inCorpus(k)) delete j.readingPositions[k];
    }
    if (JSON.stringify(j) === before) return { touched: false, reason: 'nothing of ours' };
    fs.writeFileSync(file, JSON.stringify(j), 'utf8');
    return { touched: true };
  } catch (e) { return { touched: false, reason: 'skip: ' + e.message }; }
}

// 一次内存快照：进程树（按角色）+ JS 堆 + DOM 节点 + 监听器
async function snapshot(c, pid) {
  let metrics = {};
  try {
    const r = await c.send('Performance.getMetrics');
    for (const it of r.metrics) metrics[it.name] = it.value;
  } catch (e) { /* 指标拿不到就留空 */ }
  let heap = null;
  try { heap = await c.send('Runtime.getHeapUsage'); } catch (e) { /* 同上 */ }
  return {
    procs: readProcTree(pid),
    heapUsedMB: heap ? mb(heap.usedSize) : null,
    heapTotalMB: heap ? mb(heap.totalSize) : null,
    nodes: metrics.Nodes !== undefined ? metrics.Nodes : null,
    jsEventListeners: metrics.JSEventListeners !== undefined ? metrics.JSEventListeners : null
  };
}

async function runOnce(opts, docPath, sizeKey) {
  const port = await freePort();
  const pristine = fs.readFileSync(docPath);
  const tSpawn = nowMs();
  const child = spawn(opts.exe, [docPath], {
    env: Object.assign({}, process.env, { WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: '--remote-debugging-port=' + port }),
    stdio: 'ignore'
  });
  const kill = () => { try { execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); } catch (e) {} };
  const rec = {
    label: opts.label, size: sizeKey, doc: path.basename(docPath),
    docChars: pristine.toString('utf8').length, docBytes: pristine.length,
    exe: opts.exe, exeVersion: opts.exeVersion, pid: child.pid, port: port,
    gapSec: opts.gap, input: opts.input, ts: new Date().toISOString()
  };
  let ws = null;
  const finish = (extra) => {
    Object.assign(rec, extra || {});
    try { if (ws) ws.close(); } catch (e) {}
    kill();
    try {
      const after = fs.readFileSync(docPath);
      rec.docChangedByRun = !after.equals(pristine);
      if (rec.docChangedByRun) fs.writeFileSync(docPath, pristine);
    } catch (e) {}
    return rec;
  };

  try {
    const c = await connectCdp(port);
    if (!c) return finish({ failed: 'no cdp target' });
    ws = c.ws;
    await c.send('Runtime.enable');
    await c.send('Page.enable');
    await c.send('Page.bringToFront').catch(() => {});
    await c.send('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
    if (!(await waitAppPage(c, 30_000))) return finish({ failed: 'app page never appeared' });
    const timeOrigin = await c.ev('performance.timeOrigin');
    rec.navStartMs = Math.round(timeOrigin - tSpawn);

    // 内容就绪（与 measure.mjs 同口径：正文长度或状态栏字数都要「够大」）
    const need = Math.max(CONTENT_MIN_CHARS, Math.floor(rec.docChars * CONTENT_MIN_RATIO));
    const content = await c.evJSONAsync('new Promise(function (resolve) {'
      + ' var need = ' + need + ';'
      + ' var t0 = performance.now();'
      + ' (function poll() {'
      + '   var el = document.querySelector(' + JSON.stringify(EDITOR_SELECTOR) + ');'
      + '   var len = el ? el.innerText.length : 0;'
      + '   var sb = (document.querySelector(".minimal-statusbar") || {}).innerText || "";'
      + '   var m = sb.match(/([0-9][0-9,]*)\\s*字/);'
      + '   var count = m ? parseInt(m[1].replace(/,/g, ""), 10) : 0;'
      + '   if (el && (len >= need || count >= need)) return resolve({ ok: true, t: performance.now(), len: len, count: count });'
      + '   if (performance.now() - t0 > ' + CONTENT_TIMEOUT_MS + ') return resolve({ ok: false, t: performance.now(), len: len, count: count });'
      + '   setTimeout(poll, 20);'
      + ' })();'
      + '})');
    if (!content.ok) return finish({ failed: 'doc not loaded (len=' + content.len + ', count=' + content.count + ', need=' + need + ')' });
    rec.contentReadyMs = Math.round(timeOrigin + content.t - tSpawn);
    rec.contentBy = content.len >= need ? 'text' : 'statusbar';

    await sleep(SETTLE_MS);
    try { await c.send('Performance.enable'); } catch (e) {}

    // 阶段一：载入 + 强制 GC 后的稳态
    try { await c.send('HeapProfiler.enable'); } catch (e) {}
    try { await c.send('HeapProfiler.collectGarbage'); } catch (e) {}
    await sleep(POST_GC_WAIT_MS);
    rec.page = await c.evJSON(PAGE_STATS);
    rec.snapLoad = await snapshot(c, child.pid);

    if (opts.input) {
      // 阶段二：打 40 个字（不做 GC —— 与基线同条件）
      const pm = await c.evJSON('(function () { var r = document.querySelector(' + JSON.stringify(EDITOR_SELECTOR) + ').getBoundingClientRect();'
        + ' return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + 30) }; })()');
      await c.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: pm.x, y: pm.y, button: 'left', clickCount: 1 });
      await c.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: pm.x, y: pm.y, button: 'left', clickCount: 1 });
      await sleep(300);
      for (let i = 0; i < INPUT_KEYS; i++) {
        await typeChar(c.send, 'x');
        await sleep(KEY_INTERVAL_MS);
      }
      await sleep(POST_TYPE_WAIT_MS);
      rec.snapTyping = await snapshot(c, child.pid);

      // 阶段三：rAF 驱动滚动 4800 px（滚动余量不够就跳过并记原因）
      const room = await c.ev('(function () { var el = document.querySelector(' + JSON.stringify(SCROLL_SELECTOR) + '); return el ? el.scrollHeight - el.clientHeight : 0; })()');
      const expected = SCROLL_RAF_FRAMES * SCROLL_RAF_STEP_PX;
      if (room < expected * 1.05) {
        rec.scrollSkipped = 'not enough scroll room (' + room + 'px, need ' + expected + 'px)';
      } else {
        const adv = await c.evJSONAsync('new Promise(function (resolve) {'
          + ' var el = document.querySelector(' + JSON.stringify(SCROLL_SELECTOR) + ');'
          + ' if (!el) return resolve(0);'
          + ' var n = 0;'
          + ' (function tick() {'
          + '   if (n >= ' + SCROLL_RAF_FRAMES + ') return resolve(el.scrollTop);'
          + '   el.scrollTop += ' + SCROLL_RAF_STEP_PX + '; n++; requestAnimationFrame(tick);'
          + ' })();'
          + '})');
        rec.scrollAdvancedPx = adv;
        rec.scrollValid = adv >= expected * SCROLL_MIN_ADVANCE_RATIO;
        await sleep(300);
        rec.snapScroll = await snapshot(c, child.pid);
      }
    }

    return finish({ ok: true });
  } catch (e) {
    return finish({ failed: 'exception: ' + e.message });
  }
}

const opts = parseArgs(process.argv.slice(2));
if (!fs.existsSync(opts.exe)) { console.error('[mem] 找不到可执行文件：' + opts.exe); process.exit(2); }
opts.exeVersion = exeVersion(opts.exe);

const docs = [];
if (opts.doc) docs.push({ key: 'custom', file: path.resolve(opts.doc) });
else {
  for (const key of opts.sizes) {
    const f = path.join(CORPUS_DIR, 'perf-' + key + '.md');
    if (!fs.existsSync(f)) { console.error('[mem] 缺语料 ' + f + '，先跑 node scripts/perf/gen-corpus.mjs'); process.exit(2); }
    docs.push({ key: key, file: f });
  }
}

fs.mkdirSync(opts.outDir, { recursive: true });
const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
const jsonl = path.join(opts.outDir, opts.label + '-' + stamp + '.jsonl');
const rows = [];
let first = true;
for (const d of docs) {
  if (!first) await sleep(Math.max(0, opts.gap) * 1000);
  first = false;
  const rec = await runOnce(opts, d.file, d.key);
  rows.push(rec);
  fs.appendFileSync(jsonl, JSON.stringify(rec) + '\n', 'utf8');
  console.error('[mem] ' + d.key + (rec.ok ? ' ok' : ' FAILED: ' + rec.failed));
}
const scrub = scrubSession();

// ── 汇总 ────────────────────────────────────────────────────────────────
const ok = rows.filter((r) => r.ok);
const floorRow = ok.find((r) => r.size === 'tiny') || null;
const floorMB = floorRow ? floorRow.snapLoad.procs.totalPrivateMB : null;
const roleOf = (snap, role) => (snap && snap.procs && snap.procs.byRole && snap.procs.byRole[role] ? snap.procs.byRole[role].privMB : null);
const webviewOther = (snap) => {
  if (!snap || !snap.procs || !snap.procs.byRole) return null;
  const b = snap.procs.byRole;
  const sum = (b.browser ? b.browser.privMB : 0) + (b.gpu ? b.gpu.privMB : 0) + (b.utility ? b.utility.privMB : 0) + (b.other ? b.other.privMB : 0);
  return +sum.toFixed(1);
};
const cell = (v) => (v === null || v === undefined ? '—' : v);

const md = [];
md.push('# solo 内存归属 · ' + opts.label + '（' + stamp + '）');
md.push('');
md.push('- 可执行文件：' + opts.exe + '（版本 ' + (opts.exeVersion || '未知') + '）；每档 1 次；启动间隔 ' + opts.gap + ' s；input=' + (opts.input ? '开' : '关'));
md.push('- 原始数据 ' + path.relative(ROOT, jsonl).split(path.sep).join('/') + '；内存 = 进程树私有字节');
md.push('');
md.push('## 阶段一：载入 + 强制 GC 后的稳态');
md.push('');
md.push('| 语料 | 源字符 | 档位 | 总私有 MB | solo.exe | 渲染进程 | 浏览器+GPU+工具 | JS 堆 MB | DOM 节点 | 编辑器元素 | 块数 | 增量 MB | 每字字节 |');
md.push('|---|---|---|---|---|---|---|---|---|---|---|---|---|');
for (const r of ok) {
  const s = r.snapLoad;
  const total = s.procs.totalPrivateMB;
  const inc = floorMB === null ? null : +(total - floorMB).toFixed(1);
  const perChar = inc === null ? null : Math.round(inc * 1048576 / r.docChars);
  md.push('| ' + r.size + ' | ' + r.docChars + ' | ' + (r.page.heavy ? 'heavy' : 'normal') + ' | ' + total
    + ' | ' + cell(roleOf(s, 'solo')) + ' | ' + cell(roleOf(s, 'renderer')) + ' | ' + cell(webviewOther(s))
    + ' | ' + cell(s.heapUsedMB) + ' | ' + cell(s.nodes) + ' | ' + r.page.editorElements + ' | ' + r.page.editorBlocks
    + ' | ' + cell(inc) + ' | ' + cell(perChar) + ' |');
}
md.push('');
md.push('> 增量 MB = 该档总私有 − tiny 档总私有（tiny 即 WebView2 多进程地板）；每字字节 = 增量 ÷ 源字符数。');
md.push('> JS 堆 = Runtime.getHeapUsage；DOM 节点 = Performance.getMetrics 的 Nodes；块数 = 编辑器内 p/h*/li/pre/blockquote/table。');

if (opts.input) {
  md.push('');
  md.push('## 阶段二/三：打字 40 键、滚动 4800 px 之后（都不做 GC）');
  md.push('');
  md.push('| 语料 | 总私有：载入 → 打字 → 滚动 | 渲染进程：载入 → 打字 → 滚动 | JS 堆：载入 → 打字 → 滚动 | DOM 节点：载入 → 打字 → 滚动 |');
  md.push('|---|---|---|---|---|');
  for (const r of ok) {
    const a = r.snapLoad;
    const b = r.snapTyping || null;
    const d = r.snapScroll || null;
    const trio = (fn) => cell(fn(a)) + ' → ' + cell(b ? fn(b) : null) + ' → ' + (d ? cell(fn(d)) : (r.scrollSkipped ? '跳过' : '—'));
    md.push('| ' + r.size
      + ' | ' + trio((s) => s.procs.totalPrivateMB)
      + ' | ' + trio((s) => roleOf(s, 'renderer'))
      + ' | ' + trio((s) => s.heapUsedMB)
      + ' | ' + trio((s) => s.nodes) + ' |');
  }
  md.push('');
  md.push('> 这一张表回答：基线里那组更高的内存数字，有多少是「打字 + 滚动 + 未回收垃圾」带来的。');
}

const mdFile = path.join(opts.outDir, opts.label + '-' + stamp + '.summary.md');
fs.writeFileSync(mdFile, md.join('\n') + '\n', 'utf8');

console.log(JSON.stringify({
  label: opts.label, exe: opts.exe, exeVersion: opts.exeVersion, gapSec: opts.gap, input: opts.input,
  jsonl: path.relative(ROOT, jsonl).split(path.sep).join('/'),
  summaryMd: path.relative(ROOT, mdFile).split(path.sep).join('/'),
  sessionScrub: scrub,
  rows: ok.map((r) => ({
    size: r.size, docChars: r.docChars, heavy: r.page.heavy,
    load: { total: r.snapLoad.procs.totalPrivateMB, ws: r.snapLoad.procs.totalWorkingSetMB, byRole: r.snapLoad.procs.byRole, heap: r.snapLoad.heapUsedMB, nodes: r.snapLoad.nodes, listeners: r.snapLoad.jsEventListeners },
    typing: r.snapTyping ? { total: r.snapTyping.procs.totalPrivateMB, renderer: roleOf(r.snapTyping, 'renderer'), heap: r.snapTyping.heapUsedMB, nodes: r.snapTyping.nodes } : null,
    scroll: r.snapScroll ? { total: r.snapScroll.procs.totalPrivateMB, renderer: roleOf(r.snapScroll, 'renderer'), heap: r.snapScroll.heapUsedMB, nodes: r.snapScroll.nodes, advancedPx: r.scrollAdvancedPx, valid: r.scrollValid } : null,
    scrollSkipped: r.scrollSkipped || null,
    page: r.page, contentReadyMs: r.contentReadyMs, docChangedByRun: r.docChangedByRun
  })),
  failed: rows.filter((r) => !r.ok).map((r) => ({ size: r.size, failed: r.failed }))
}, null, 2));
