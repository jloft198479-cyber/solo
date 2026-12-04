#!/usr/bin/env node
// heavy 档收益模拟实验（零依赖，驱动**已装 release 版**，不重新构建）
//
// 为什么能模拟：heavy 档的**渲染降级**是纯 CSS 门控 ——
//   html.doc-heavy .tiptap-editor > * { content-visibility: auto; ... }
// （src/components/Editor/tiptap/editor.css:121）。所以在页面里直接给
// <html> 加上 doc-heavy 类，就等价于「这份文档被判定为 heavy」时的渲染行为，
// 不需要改代码、不需要重新构建、不需要等发版。
//
// 本实验测的是**渲染降级**的收益（内存 + 打字延迟）。
// 注意：heavy 档还有一组 JS 侧的功能降级（实时字数 / 代码块自动语言检测 /
// 焦点模式段落淡化 / 列表折叠装饰 / 搜索降频 / 外部修改不自动重载），
// 由 isHeavyDocument() 这个模块状态驱动，**加 class 不会触发**——
// 那部分收益与代价要等阈值真的改了才能验证。
//
// 用法：
//   node scripts/perf/heavy-sim.mjs --sizes 10k,50k,200k,500k --label heavy1
//   node scripts/perf/heavy-sim.mjs --doc outputs/perf/corpus/perf-200k.md --label heavy200k
// 输出：outputs/perf/<label>-<时间>.jsonl + <label>-<时间>.summary.md

import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const CORPUS_DIR = path.join(ROOT, 'outputs', 'perf', 'corpus');
const OUT_DIR = path.join(ROOT, 'outputs', 'perf');

const CONTENT_MIN_CHARS = 200;
const CONTENT_MIN_RATIO = 0.5;
const CONTENT_TIMEOUT_MS = 30_000;
const SETTLE_MS = 3_000;
const TOGGLE_SETTLE_MS = 3_000;      // 加/摘 class 后给布局重新计算的时间
const LAUNCH_GAP_SEC = 25;
const KEY_COUNT = 40;
const KEY_INTERVAL_MS = 60;
const POST_TYPE_WAIT_MS = 800;
const EDITOR_SELECTOR = '.ProseMirror';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const nowMs = () => Date.now();
const mb = (bytes) => +(bytes / 1048576).toFixed(1);

function parseArgs(argv) {
  const out = {
    exe: process.env.SOLO_EXE || 'D:\\solo\\solo.exe',
    sizes: ['10k', '50k', '200k', '500k'],
    label: 'heavy',
    gap: LAUNCH_GAP_SEC,
    doc: null,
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

// 页面内测量桩：keydown → 首次 DOM 变更（事务落地代理）
const HARNESS = [
  'window.__perf = { mut: [], pending: [] };',
  '(function () {',
  '  var P = window.__perf;',
  '  var ed = document.querySelector(' + JSON.stringify(EDITOR_SELECTOR) + ');',
  '  if (ed) {',
  '    new MutationObserver(function () {',
  '      var t = performance.now();',
  '      if (P.pending.length) { var p = P.pending.shift(); P.mut.push(+(t - p).toFixed(2)); }',
  '    }).observe(ed, { subtree: true, childList: true, characterData: true });',
  '  }',
  '  window.addEventListener("keydown", function () { P.pending.push(performance.now()); }, true);',
  '})();',
  '0'
].join('\n');

async function typeChar(send, ch) {
  const code = 'Key' + ch.toUpperCase();
  const vk = ch.toUpperCase().charCodeAt(0);
  await send('Input.dispatchKeyEvent', { type: 'keyDown', text: ch, unmodifiedText: ch, key: ch, code: code, windowsVirtualKeyCode: vk });
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: ch, code: code, windowsVirtualKeyCode: vk });
}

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
    const list = arr.map((p) => {
      const r = role(p);
      const priv = Number(p.priv) || 0;
      totalPriv += priv;
      if (!byRole[r]) byRole[r] = { n: 0, privMB: 0 };
      byRole[r].n += 1;
      byRole[r].privMB = +(byRole[r].privMB + priv / 1048576).toFixed(1);
      return { role: r, privMB: mb(priv) };
    });
    return { count: list.length, totalPrivateMB: mb(totalPriv), byRole: byRole, list: list };
  } catch (e) {
    return { error: e.message };
  }
}

function stat(arr) {
  if (!arr || !arr.length) return null;
  const s = arr.slice().sort((a, b) => a - b);
  return {
    n: s.length,
    p50: s[Math.floor(s.length * 0.5)],
    p95: s[Math.min(s.length - 1, Math.floor(s.length * 0.95))],
    max: s[s.length - 1]
  };
}

// 一次「打字 + 内存」采样
async function sample(c, pid, keys) {
  const pm = await c.evJSON('(function () { var r = document.querySelector(' + JSON.stringify(EDITOR_SELECTOR) + ').getBoundingClientRect();'
    + ' return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + 30) }; })()');
  await c.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: pm.x, y: pm.y, button: 'left', clickCount: 1 });
  await c.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: pm.x, y: pm.y, button: 'left', clickCount: 1 });
  await sleep(300);
  await c.ev('window.__perf.mut.length = 0; window.__perf.pending.length = 0; 0');
  for (let i = 0; i < keys; i++) {
    await typeChar(c.send, 'x');
    await sleep(KEY_INTERVAL_MS);
  }
  await sleep(POST_TYPE_WAIT_MS);
  const mut = await c.evJSON('(function () { var P = window.__perf; var s = P.mut.slice().sort(function (a, b) { return a - b; });'
    + ' return { n: s.length, p50: s.length ? s[Math.floor(s.length * 0.5)] : null,'
    + '   p95: s.length ? s[Math.min(s.length - 1, Math.floor(s.length * 0.95))] : null,'
    + '   max: s.length ? s[s.length - 1] : null }; })()');
  const page = await c.evJSON('(function () { var ed = document.querySelector(' + JSON.stringify(EDITOR_SELECTOR) + ');'
    + ' return { innerTextLen: ed ? ed.innerText.length : -1, elements: ed ? ed.getElementsByTagName("*").length : -1,'
    + '   heavyClass: document.documentElement.classList.contains("doc-heavy") }; })()');
  // 内存读数前先强制 GC：否则读到的是「载入残留的垃圾」，不是活着的对象（这正是
  // mem-attrib 与基线数字差几十 MB 的原因）。
  try { await c.send('HeapProfiler.enable'); } catch (e) {}
  try { await c.send('HeapProfiler.collectGarbage'); } catch (e) {}
  await sleep(500);
  let heap = null;
  try { heap = await c.send('Runtime.getHeapUsage'); } catch (e) { /* 略 */ }
  return {
    mut: mut,
    page: page,
    procs: readProcTree(pid),
    heapUsedMB: heap ? mb(heap.usedSize) : null
  };
}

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

async function runOnce(opts, docPath, sizeKey) {
  const port = await freePort();
  const pristine = fs.readFileSync(docPath);
  const child = spawn(opts.exe, [docPath], {
    env: Object.assign({}, process.env, { WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: '--remote-debugging-port=' + port }),
    stdio: 'ignore'
  });
  const kill = () => { try { execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); } catch (e) {} };
  const rec = {
    label: opts.label, size: sizeKey, doc: path.basename(docPath),
    docChars: pristine.toString('utf8').length, docBytes: pristine.length,
    exe: opts.exe, pid: child.pid, port: port, gapSec: opts.gap, ts: new Date().toISOString()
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
      + '   if (el && (len >= need || count >= need)) return resolve({ ok: true, len: len, count: count });'
      + '   if (performance.now() - t0 > ' + CONTENT_TIMEOUT_MS + ') return resolve({ ok: false, len: len, count: count });'
      + '   setTimeout(poll, 20);'
      + ' })();'
      + '})');
    if (!content.ok) return finish({ failed: 'doc not loaded (len=' + content.len + ', count=' + content.count + ', need=' + need + ')' });

    await sleep(SETTLE_MS);
    await c.ev(HARNESS);
    rec.appTier = await c.ev('document.documentElement.classList.contains("doc-heavy") ? "heavy" : "normal"');

    // 阶段 A：应用当前档位（50 万字本来就是 heavy，其余是 normal）
    rec.before = await sample(c, child.pid, KEY_COUNT);

    // 阶段 B：注入 doc-heavy —— 等价于「这份文档被判为 heavy 时的渲染行为」
    await c.ev('document.documentElement.classList.add("doc-heavy"); 0');
    await sleep(TOGGLE_SETTLE_MS);
    rec.after = await sample(c, child.pid, KEY_COUNT);

    return finish({ ok: true });
  } catch (e) {
    return finish({ failed: 'exception: ' + e.message });
  }
}

const opts = parseArgs(process.argv.slice(2));
if (!fs.existsSync(opts.exe)) { console.error('[heavy-sim] 找不到可执行文件：' + opts.exe); process.exit(2); }

const docs = [];
if (opts.doc) docs.push({ key: 'custom', file: path.resolve(opts.doc) });
else {
  for (const key of opts.sizes) {
    const f = path.join(CORPUS_DIR, 'perf-' + key + '.md');
    if (!fs.existsSync(f)) { console.error('[heavy-sim] 缺语料 ' + f); process.exit(2); }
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
  console.error('[heavy-sim] ' + d.key + (rec.ok ? ' ok' : ' FAILED: ' + rec.failed));
}
const scrub = scrubSession();

const ok = rows.filter((r) => r.ok);
const md = [];
md.push('# heavy 档收益模拟 · ' + opts.label + '（' + stamp + '）');
md.push('');
md.push('- 做法：在已装版页面里给 <html> 加 doc-heavy 类（渲染降级的 CSS 门控），对比前后；未重新构建。');
md.push('- 原始数据 ' + path.relative(ROOT, jsonl).split(path.sep).join('/'));
md.push('');
md.push('| 语料 | 源字符 | 应用档位 | 总私有 MB 前→后 | 渲染进程 MB 前→后 | JS 堆 MB 前→后 | 事务 p95 ms 前→后 | innerText 长度 前→后 |');
md.push('|---|---|---|---|---|---|---|---|');
for (const r of ok) {
  const a = r.before;
  const b = r.after;
  const rend = (s) => (s.procs.byRole.renderer ? s.procs.byRole.renderer.privMB : '—');
  md.push('| ' + r.size + ' | ' + r.docChars + ' | ' + r.appTier
    + ' | ' + a.procs.totalPrivateMB + ' → ' + b.procs.totalPrivateMB
    + ' | ' + rend(a) + ' → ' + rend(b)
    + ' | ' + a.heapUsedMB + ' → ' + b.heapUsedMB
    + ' | ' + a.mut.p95 + ' → ' + b.mut.p95
    + ' | ' + a.page.innerTextLen + ' → ' + b.page.innerTextLen + ' |');
}
md.push('');
md.push('> 事务 p95 = keydown → 首次 DOM 变更；渲染进程 = 进程树里 --type=renderer 的私有字节。');
md.push('> 注意：加 class 只触发**渲染降级**；heavy 档的 JS 侧功能降级（实时字数、代码块自动语言检测、焦点模式淡化、列表折叠、搜索降频）不在这张表里。');
const mdFile = path.join(opts.outDir, opts.label + '-' + stamp + '.summary.md');
fs.writeFileSync(mdFile, md.join('\n') + '\n', 'utf8');

console.log(JSON.stringify({
  label: opts.label, jsonl: path.relative(ROOT, jsonl).split(path.sep).join('/'),
  summaryMd: path.relative(ROOT, mdFile).split(path.sep).join('/'),
  sessionScrub: scrub,
  rows: ok.map((r) => ({
    size: r.size, docChars: r.docChars, appTier: r.appTier,
    before: { total: r.before.procs.totalPrivateMB, renderer: r.before.procs.byRole.renderer, heap: r.before.heapUsedMB, mut: r.before.mut, innerText: r.before.page.innerTextLen },
    after: { total: r.after.procs.totalPrivateMB, renderer: r.after.procs.byRole.renderer, heap: r.after.heapUsedMB, mut: r.after.mut, innerText: r.after.page.innerTextLen }
  })),
  failed: rows.filter((r) => !r.ok).map((r) => ({ size: r.size, failed: r.failed }))
}, null, 2));
