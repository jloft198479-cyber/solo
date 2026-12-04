#!/usr/bin/env node
// solo 性能测速车道 · 采集端（零依赖，驱动**已装 release 版**）
//
// 为什么不用 debug 构建：AGENTS.md 禁止擅自本地构建；且 debug 与 release 的
// 渲染/启动路径不同，量 debug 对用户没有意义。本工具用环境变量
// WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS 给已装版开 CDP 端口，再用路径参数
// 让它直接打开指定文档 —— 一个实例只测一份文档，绕开命令面板与脏态切换
// （scripts/perf-baseline.py 自己注释里推荐的「更稳路线」）。
//
// 采集的数（口径见每个字段注释，输出里也带）：
//   ① 启动→内容就绪→首键落地（毫秒，自进程 spawn 起算，用页面内时钟换算）
//   ② 按键→DOM 变更落地 p50/p95（事务落地的**代理**，亚帧可分辨）
//   ③ 按键→上屏 p50/p95（双 rAF；60 Hz 下有约两帧地板，配 Event Timing 交叉校验）
//   ④ 空闲帧间隔基线（有效性闸门：基线不达标则**不出滚动数字**）
//   ⑤ 滚动帧间隔（fps / p95 / 最长 gap / 超 17ms、34ms 帧数）
//   ⑥ 进程私有工作集（给「图片内存先量后做」留的钩子）
//
// 安全纪律（与 scripts/perf-baseline.py 的差别，务必保持）：
//   - 只 kill 自己 spawn 的 PID，**绝不用 taskkill /IM**（会连带杀掉用户实例）；
//   - 不改用户的 session.json 备份/还原（会把用户期间的改动一起回滚），
//     只在收尾时把本次语料路径从「最近文件 / 阅读位置」里摘掉；
//   - 语料只写 outputs/perf/corpus/，不碰任何真实文档。
//
// 用法：
//   node scripts/perf/measure.mjs --label base
//   node scripts/perf/measure.mjs --sizes 10k,50k --runs 3 --label base
//   node scripts/perf/measure.mjs --doc D:\some\file.md --label probe
//   node scripts/perf/measure.mjs --exe D:\solo\solo.exe --gap 25 --runs 2

import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const CORPUS_DIR = path.join(ROOT, 'outputs', 'perf', 'corpus');
const OUT_DIR = path.join(ROOT, 'outputs', 'perf');

// ── 时间与采样常量（改这里，不要散落魔法数）──────────────────────────────
const CDP_POLL_INTERVAL_MS = 200;    // 轮询 CDP 目标的间隔
const CDP_POLL_TIMEOUT_MS = 30_000;  // 等不到 CDP 目标 → 本次运行判失败
const CONTENT_MIN_CHARS = 200;       // 「内容就绪」判据之一：ProseMirror 文本长度下限（文档是异步载入的）
                                     // 判据之二：状态栏出现「N 字」——极小文档与 heavy 档靠它兜底
                                     //（heavy 档开 content-visibility，离屏 innerText 可能为空）
const CONTENT_MIN_RATIO = 0.5;     // 「内容就绪」判据之三：状态栏字数至少要达到源字符数的这个比例
                                     //（实测 0.78–0.95）。只看「状态栏有数字」不够：文档没载入时
                                     // 状态栏照样会显示字数（实测 10k 档出现过 3 次里 2 次没载入，状态栏报 41 字）
const MAX_LOAD_RETRIES = 2;        // 文档没载入时的重跑次数（重跑前同样等满启动间隔）
const CONTENT_TIMEOUT_MS = 30_000;   // 内容迟迟不来的上限
const SETTLE_AFTER_LOAD_MS = 1_500;  // 载入后先落定，避免把启动尾巴算进基线与首键
const FIRST_KEY_CLICK_SETTLE_MS = 50; // 首键前只等极短时间：这一段会算进「启动→可输入」
const CLICK_SETTLE_MS = 300;         // 正式采样前等选区/装饰稳定（首键之后）
const FIRST_KEY_TIMEOUT_MS = 3_000;  // 首键落地的等待上限
const KEY_COUNT = 40;                // 打字样本数
const KEY_INTERVAL_MS = 60;          // 每键间隔（远大于一帧，避免互相挤占）
const POST_TYPE_WAIT_MS = 800;       // 序列化防抖 500ms + 余量：读脏态前必须等够
const IDLE_BASELINE_MS = 1_200;      // 空闲帧间隔基线采样时长
const BASELINE_MEDIAN_MAX_MS = 20;   // 基线有效性：中位帧间隔上限（60Hz≈16.7 / 120Hz≈8.3）
const BASELINE_P95_RATIO = 2;        // 基线有效性：p95 不得超过中位的 2 倍
const SCROLL_STEPS = 40;             // 滚轮步数
const SCROLL_DELTA_Y = 120;          // 每步滚动量（px）
const SCROLL_INTERVAL_MS = 16;       // 每步间隔（≈ 一帧）
const SCROLL_RAF_FRAMES = 120;          // rAF 驱动滚动的帧数
const SCROLL_RAF_STEP_PX = 40;          // rAF 驱动每帧推进距离（120×40=4800，与前两段同距）
const SCROLL_MIN_ADVANCE_RATIO = 0.9; // 滚动有效性：实际位移至少要达到预期的 90%，否则判本次滚动作废
const POST_SCROLL_WAIT_MS = 300;     // 滚动结束后再收几帧尾巴
const LAUNCH_GAP_SEC = 25;           // 两次启动最小间隔：11-18 实测「隔太近会量出假数据」
const SCROLL_SELECTOR = '.mk-editor';// 编辑区滚动容器（探针实测）
const EDITOR_SELECTOR = '.ProseMirror';
const SAVE_BTN_SELECTOR = '.statusbar-save-btn';

// ── 小工具 ────────────────────────────────────────────────────────────────
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const nowMs = () => Date.now();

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

function median(arr) {
  const s = arr.filter((v) => typeof v === 'number' && Number.isFinite(v)).sort((a, b) => a - b);
  return s.length ? s[Math.floor(s.length / 2)] : null;
}

function range(arr) {
  const s = arr.filter((v) => typeof v === 'number' && Number.isFinite(v)).sort((a, b) => a - b);
  return s.length ? { min: s[0], max: s[s.length - 1] } : null;
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const p = srv.address().port;
      srv.close(() => resolve(p));
    });
  });
}

function parseArgs(argv) {
  const out = {
    exe: process.env.SOLO_EXE || 'D:\\solo\\solo.exe', // 本机已装路径；换机用 --exe 或 SOLO_EXE 覆盖
    sizes: ['10k', '50k', '200k'],
    runs: 1,
    label: 'base',
    gap: LAUNCH_GAP_SEC,
    doc: null,
    keys: KEY_COUNT,
    outDir: OUT_DIR
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--exe') out.exe = argv[++i];
    else if (a === '--sizes') out.sizes = argv[++i].split(',').map((s) => s.trim()).filter(Boolean);
    else if (a === '--runs') out.runs = Number(argv[++i]);
    else if (a === '--label') out.label = argv[++i];
    else if (a === '--gap') out.gap = Number(argv[++i]);
    else if (a === '--doc') out.doc = argv[++i];
    else if (a === '--keys') out.keys = Number(argv[++i]);
    else if (a === '--out') out.outDir = argv[++i];
  }
  return out;
}

// ── CDP 连接（零依赖：Node 内置 fetch + 全局 WebSocket）───────────────────
async function connectCdp(port, tSpawn) {
  let list = null;
  const deadline = nowMs() + CDP_POLL_TIMEOUT_MS;
  while (nowMs() < deadline) {
    try {
      const r = await fetch('http://127.0.0.1:' + port + '/json/list');
      list = await r.json();
      if (list && list.length) break;
    } catch {}
    await sleep(CDP_POLL_INTERVAL_MS);
  }
  if (!list || !list.length) return { ok: false, reason: 'no cdp target within ' + CDP_POLL_TIMEOUT_MS + 'ms' };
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
  return { ok: true, ws, send, ev, evJSON, evJSONAsync, cdpReadyMs: nowMs() - tSpawn, targetUrl: target.url };
}

// 等真正落到应用页：/json/list 可能先给出还停在 about:blank 的 target，
// 此时页面一导航，执行上下文就被销毁（实测报 "Execution context was destroyed"）。
async function waitAppPage(c, timeoutMs) {
  const deadline = nowMs() + timeoutMs;
  while (nowMs() < deadline) {
    try {
      const href = await c.ev('location.href');
      if (typeof href === 'string' && href && href !== 'about:blank') return { ok: true, href: href };
    } catch (e) { /* 上下文被销毁 = 正在导航，等它完成 */ }
    await sleep(150);
  }
  return { ok: false, href: null };
}

// 页面内测量桩：DOM 变更（事务落地代理）+ 双 rAF（上屏）+ Event Timing + 帧时间戳
const HARNESS = [
  'window.__perf = { mut: [], mutAbs: [], paint: [], et: [], frames: [], lt: [], loaf: [], pending: [], on: true };',
  '(function () {',
  '  var P = window.__perf;',
  '  var ed = document.querySelector(' + JSON.stringify(EDITOR_SELECTOR) + ');',
  '  if (ed) {',
  '    new MutationObserver(function () {',
  '      var t = performance.now();',
  '      if (P.pending.length) { var p = P.pending.shift(); P.mut.push(+(t - p).toFixed(2)); P.mutAbs.push(t); }',
  '    }).observe(ed, { subtree: true, childList: true, characterData: true });',
  '  }',
  '  window.addEventListener("keydown", function () {',
  '    var t0 = performance.now();',
  '    P.pending.push(t0);',
  '    requestAnimationFrame(function () { requestAnimationFrame(function () { P.paint.push(+(performance.now() - t0).toFixed(2)); }); });',
  '  }, true);',
  '  try {',
  '    new PerformanceObserver(function (l) {',
  '      for (var i = 0; i < l.getEntries().length; i++) {',
  '        var e = l.getEntries()[i];',
  '        if (e.name === "keydown") P.et.push(e.duration);',
  '      }',
  '    }).observe({ type: "event", durationThreshold: 16, buffered: false });',
  '  } catch (err) {}',
  '  try { new PerformanceObserver(function (l) { for (var i = 0; i < l.getEntries().length; i++) P.lt.push(Math.round(l.getEntries()[i].duration)); }).observe({ type: "longtask", buffered: false }); } catch (err) {}',
  '  try { new PerformanceObserver(function (l) { for (var i = 0; i < l.getEntries().length; i++) P.loaf.push(Math.round(l.getEntries()[i].duration)); }).observe({ type: "long-animation-frame", buffered: false }); } catch (err) {}',
  '  (function tick(t) { if (P.on) P.frames.push(t); requestAnimationFrame(tick); })(0);',
  '})();',
  '0'
].join('\n');

const RESET = 'window.__perf.frames.length = 0; window.__perf.lt.length = 0; window.__perf.loaf.length = 0; 0';
const WINDOW_STAT = [
  '(function () {',
  '  var P = window.__perf;',
  '  var f = P.frames.slice();',
  '  var g = [];',
  '  for (var i = 1; i < f.length; i++) g.push(+(f[i] - f[i - 1]).toFixed(2));',
  '  var s = g.slice().sort(function (a, b) { return a - b; });',
  '  var sc = document.querySelector(' + JSON.stringify(SCROLL_SELECTOR) + ');',
  '  return {',
  '    frames: f.length,',
  '    median: s.length ? s[Math.floor(s.length * 0.5)] : null,',
  '    p95: s.length ? s[Math.min(s.length - 1, Math.floor(s.length * 0.95))] : null,',
  '    max: s.length ? s[s.length - 1] : null,',
  '    over17: g.filter(function (x) { return x > 17; }).length,',
  '    over34: g.filter(function (x) { return x > 34; }).length,',
  '    fps: f.length > 1 ? +((f.length - 1) * 1000 / (f[f.length - 1] - f[0])).toFixed(1) : null,',
  '    scrollTop: sc ? sc.scrollTop : null,',
  '    scrollHeight: sc ? sc.scrollHeight : null,',
  '    longTasks: P.lt.length,',
  '    longTaskMax: P.lt.length ? Math.max.apply(null, P.lt) : 0,',
  '    loaf: P.loaf.length,',
  '    loafMax: P.loaf.length ? Math.max.apply(null, P.loaf) : 0',
  '  };',
  '})()'
].join('\n');

// 载入失败现场：把页面当时的状态抓下来，免得只留一句「没载入」无从排查
const PAGE_DUMP = [
  '(function () {',
  '  var ed = document.querySelector(' + JSON.stringify(EDITOR_SELECTOR) + ');',
  '  var sc = document.querySelector(' + JSON.stringify(SCROLL_SELECTOR) + ');',
  '  var dialogs = Array.prototype.slice.call(document.querySelectorAll("[role=dialog],[class*=modal],[class*=dialog],[class*=toast]"))',
  '    .map(function (e) { return (e.className || "") + " :: " + (e.innerText || "").replace(/\\s+/g, " ").slice(0, 140); });',
  '  return {',
  '    title: document.title,',
  '    statusbar: (document.querySelector(".minimal-statusbar") || {}).innerText || null,',
  '    editorLen: ed ? ed.innerText.length : -1,',
  '    editorHead: ed ? ed.innerText.replace(/\\s+/g, " ").slice(0, 140) : null,',
  '    scrollHeight: sc ? sc.scrollHeight : null,',
  '    heavy: document.documentElement.classList.contains("doc-heavy"),',
  '    dialogs: dialogs',
  '  };',
  '})()'
].join('\n');

async function typeChar(send, ch) {
  const code = 'Key' + ch.toUpperCase();
  const vk = ch.toUpperCase().charCodeAt(0);
  await send('Input.dispatchKeyEvent', { type: 'keyDown', text: ch, unmodifiedText: ch, key: ch, code: code, windowsVirtualKeyCode: vk });
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: ch, code: code, windowsVirtualKeyCode: vk });
}

// 内存按**进程树**汇总：WebView2 的浏览器/渲染进程是独立子进程，只读 solo.exe 会漏掉大头
function readMemory(pid) {
  try {
    const ps = [
      '$all = Get-CimInstance Win32_Process | Select-Object ProcessId, ParentProcessId',
      '$ids = New-Object System.Collections.Generic.List[int]',
      '$ids.Add(' + pid + ')',
      'for ($i = 0; $i -lt 5; $i++) { $parents = $ids.ToArray(); $kids = @($all | Where-Object { $parents -contains $_.ParentProcessId } | Select-Object -ExpandProperty ProcessId); if ($kids.Count -eq 0) { break }; foreach ($k in $kids) { if (-not $ids.Contains([int]$k)) { $ids.Add([int]$k) } } }',
      '$procs = @(Get-Process -Id $ids.ToArray() -ErrorAction SilentlyContinue)',
      '[pscustomobject]@{ procs = $procs.Count; ws = [int64](($procs | Measure-Object WorkingSet64 -Sum).Sum); priv = [int64](($procs | Measure-Object PrivateMemorySize64 -Sum).Sum) } | ConvertTo-Json -Compress'
    ].join('; ');
    const j = JSON.parse(execFileSync('powershell', ['-NoProfile', '-Command', ps], { encoding: 'utf8' }));
    return { procs: j.procs, workingSetMB: +(j.ws / 1048576).toFixed(1), privateMB: +(j.priv / 1048576).toFixed(1) };
  } catch (e) {
    return null;
  }
}

function exeVersion(exe) {
  try {
    return execFileSync('powershell', ['-NoProfile', '-Command',
      '(Get-Item -LiteralPath ' + JSON.stringify(exe) + ').VersionInfo.ProductVersion'], { encoding: 'utf8' }).trim();
  } catch (e) {
    return null;
  }
}

function otherSoloInstances() {
  try {
    const out = execFileSync('powershell', ['-NoProfile', '-Command',
      '@(Get-Process -Name solo -ErrorAction SilentlyContinue).Count'], { encoding: 'utf8' });
    return Number(out.trim()) || 0;
  } catch (e) {
    return null;
  }
}

// 收尾：只把本次语料路径从「最近文件 / 阅读位置」里摘掉，绝不整体还原（那会回滚用户期间的改动）
function scrubSession() {
  const file = path.join(process.env.LOCALAPPDATA || '', 'com.solomarkdown', 'session', 'document-session.json');
  try {
    if (!fs.existsSync(file)) return { touched: false, reason: 'no session file' };
    const raw = fs.readFileSync(file, 'utf8');
    const j = JSON.parse(raw);
    const before = JSON.stringify(j);
    const inCorpus = (p) => typeof p === 'string' && p.toLowerCase().startsWith(CORPUS_DIR.toLowerCase());
    if (Array.isArray(j.recentFiles)) j.recentFiles = j.recentFiles.filter((p) => !inCorpus(p));
    if (j.readingPositions && typeof j.readingPositions === 'object') {
      for (const k of Object.keys(j.readingPositions)) if (inCorpus(k)) delete j.readingPositions[k];
    }
    const after = JSON.stringify(j);
    if (before === after) return { touched: false, reason: 'nothing of ours' };
    fs.writeFileSync(file, after, 'utf8');
    return { touched: true };
  } catch (e) {
    return { touched: false, reason: 'skip: ' + e.message };
  }
}

// ── 单次运行：起一个实例 → 测 → 只杀这个实例 ──────────────────────────────
async function runOnce(opts, docPath, runIndex) {
  const port = await freePort();
  const pristine = fs.readFileSync(docPath); // 跑完还原：万一用户开了自动保存，也不污染下一轮
  const tSpawn = nowMs();
  const child = spawn(opts.exe, [docPath], {
    env: Object.assign({}, process.env, { WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: '--remote-debugging-port=' + port }),
    stdio: 'ignore'
  });
  const kill = () => { try { execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); } catch (e) {} };
  const rec = {
    label: opts.label, run: runIndex, doc: path.basename(docPath), docChars: null,
    exe: opts.exe, exeVersion: opts.exeVersion, pid: child.pid, port: port,
    gapSec: opts.gap, launchReliable: opts.gap >= LAUNCH_GAP_SEC, ts: new Date().toISOString()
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
    rec.docChars = pristine.toString('utf8').length; // 源文本字符数 = 档位判据（countVisibleChars 口径；语料无 base64 图片）
    rec.docBytes = pristine.length;                 // 字节数仅作参考，别拿它判档位
    const c = await connectCdp(port, tSpawn);
    if (!c.ok) return finish({ failed: c.reason });
    ws = c.ws;
    rec.cdpReadyMs = c.cdpReadyMs;
    await c.send('Runtime.enable');
    await c.send('Page.enable');
    await c.send('Page.bringToFront').catch(() => {});
    await c.send('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
    rec.step = 'app-page';
    const app = await waitAppPage(c, CDP_POLL_TIMEOUT_MS);
    if (!app.ok) return finish({ failed: 'app page never appeared' });
    rec.appUrl = app.href;
    const timeOrigin = await c.ev('performance.timeOrigin');
    rec.navStartMs = Math.round(timeOrigin - tSpawn); // 进程起 → 页面导航开始（WebView2 初始化那段）

    // ① 内容就绪（文档是异步载入的，不能只看编辑器存在）
    rec.step = 'content';
    // 正文长度与状态栏字数都必须「够大」，不能只看「有数字」：文档没载入时状态栏也会报字数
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
      + '   var heavy = document.documentElement.classList.contains("doc-heavy");'
      + '   var byText = len >= need;'
      + '   var byCount = count >= need;'
      + '   if (el && (byText || byCount)) return resolve({ ok: true, t: performance.now(), len: len, count: count, by: byText ? "text" : "statusbar", heavy: heavy });'
      + '   if (performance.now() - t0 > ' + CONTENT_TIMEOUT_MS + ') return resolve({ ok: false, t: performance.now(), len: len, count: count, heavy: heavy });'
      + '   setTimeout(poll, 20);'
      + ' })();'
      + '})');
    if (!content.ok) {
      // 抓现场再收尾：这一轮的数据一律作废，交给主循环重跑
      try { rec.docLoadDump = await c.evJSON(PAGE_DUMP); } catch (e) { rec.docLoadDump = { error: e.message }; }
      rec.docLoadNeed = need;
      return finish({ failed: 'doc not loaded (len=' + content.len + ', statusbarCount=' + content.count + ', need=' + need + ')' });
    }
    rec.contentReadyMs = Math.round(timeOrigin + content.t - tSpawn);
    rec.contentChars = content.len;
    rec.statusbarCount = content.count; // 状态栏字数（与源字符数的比值就是「可见字符」口径的实测值）
    rec.contentBy = content.by;      // 判据来源：text（正文长度）/ statusbar（状态栏字数）
    rec.docHeavy = content.heavy;    // 是否进了 heavy 档（<html class="doc-heavy">）

    await c.ev(HARNESS);

    const pm = await c.evJSON('(function () { var r = document.querySelector(' + JSON.stringify(EDITOR_SELECTOR) + ').getBoundingClientRect();'
      + ' return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + 30), w: Math.round(r.width), h: Math.round(r.height) }; })()');
    rec.win = await c.evJSON('({ w: innerWidth, h: innerHeight })');
    await c.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: pm.x, y: pm.y, button: 'left', clickCount: 1 });
    await c.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: pm.x, y: pm.y, button: 'left', clickCount: 1 });
    await c.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'End', code: 'End', windowsVirtualKeyCode: 35 });
    await c.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'End', code: 'End', windowsVirtualKeyCode: 35 });
    await sleep(FIRST_KEY_CLICK_SETTLE_MS);
    await c.ev('window.__perf.mut.length = 0; window.__perf.mutAbs.length = 0; window.__perf.paint.length = 0; window.__perf.et.length = 0; window.__perf.pending.length = 0; 0');

    // ② 首键落地（= 真正「可输入」）
    rec.step = 'first-key';
    await typeChar(c.send, 'x');
    const first = await c.evJSONAsync('new Promise(function (resolve) {'
      + ' var t0 = performance.now();'
      + ' (function poll() {'
      + '   if (window.__perf.mutAbs.length) return resolve({ ok: true, t: window.__perf.mutAbs[0] });'
      + '   if (performance.now() - t0 > ' + FIRST_KEY_TIMEOUT_MS + ') return resolve({ ok: false, t: performance.now() });'
      + '   setTimeout(poll, 8);'
      + ' })();'
      + '})');
    rec.firstKeyLandedMs = first.ok ? Math.round(timeOrigin + first.t - tSpawn) : null;
    if (!first.ok) rec.firstKeyFailed = true;

    // 首键之后再落定：把启动尾巴挡在正式采样之外
    await sleep(SETTLE_AFTER_LOAD_MS);
    await sleep(CLICK_SETTLE_MS);

    // ③ 打字：事务落地（DOM 变更）+ 上屏（双 rAF）+ Event Timing
    rec.step = 'typing';
    await c.ev('window.__perf.mut.length = 0; window.__perf.paint.length = 0; window.__perf.et.length = 0; window.__perf.pending.length = 0; 0');
    for (let i = 0; i < opts.keys; i++) {
      await typeChar(c.send, 'x');
      await sleep(KEY_INTERVAL_MS);
    }
    await sleep(POST_TYPE_WAIT_MS);
    rec.typing = await c.evJSON('(function () {'
      + ' var P = window.__perf;'
      + ' function st(a) { if (!a.length) return null; var s = a.slice().sort(function (x, y) { return x - y; });'
      + '   return { n: s.length, p50: s[Math.floor(s.length * 0.5)], p95: s[Math.min(s.length - 1, Math.floor(s.length * 0.95))], max: s[s.length - 1] }; }'
      + ' var btn = document.querySelector(' + JSON.stringify(SAVE_BTN_SELECTOR) + ');'
      + ' return { mut: st(P.mut), paint: st(P.paint), eventTiming: st(P.et), pendingLeft: P.pending.length,'
      + '   dirtyText: btn ? btn.innerText.trim() : null, dirtyCls: btn ? String(btn.className) : null,'
      + '   statusbar: (document.querySelector(".minimal-statusbar") || {}).innerText || "" };'
      + '})()');

    // ④ 空闲帧间隔基线（有效性闸门）
    rec.step = 'baseline';
    await c.ev(RESET);
    await sleep(IDLE_BASELINE_MS);
    const idle = await c.evJSON(WINDOW_STAT);
    idle.valid = idle.median !== null && idle.median <= BASELINE_MEDIAN_MAX_MS
      && idle.p95 !== null && idle.p95 <= idle.median * BASELINE_P95_RATIO;
    rec.idle = idle;

    // ⑤ 滚动（基线不达标就作废，不出数字）
    rec.step = 'scroll';
    if (idle.valid) {
      // 滚前重取坐标与滚动余量：打字会改布局，沿用首键前的坐标可能打到别处
      const sc = await c.evJSON('(function () { var el = document.querySelector(' + JSON.stringify(SCROLL_SELECTOR) + ');'
        + ' var r = document.querySelector(' + JSON.stringify(EDITOR_SELECTOR) + ').getBoundingClientRect();'
        + ' return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + 30), room: el ? el.scrollHeight - el.clientHeight : 0 }; })()');
      const expected = SCROLL_STEPS * SCROLL_DELTA_Y;
      const toTop = async () => {
        await c.ev('(function () { var el = document.querySelector(' + JSON.stringify(SCROLL_SELECTOR) + '); if (el) el.scrollTop = 0; return 0; })()');
        await sleep(150);
      };
      const judge = (w, exp) => {
        w.advancedPx = w.scrollTop === null ? 0 : w.scrollTop; // 每段都从顶部起，位移即 scrollTop
        w.expectedPx = exp;
        w.valid = w.advancedPx >= exp * SCROLL_MIN_ADVANCE_RATIO;
        return w;
      };

      if (sc.room < expected * 1.05) {
        // 极小文档没有滚动余量：三段滚动跳过并记原因，不算失败
        rec.scroll = null;
        rec.scrollBurst = null;
        rec.scrollRaf = null;
        rec.scrollSkipped = 'not enough scroll room (' + sc.room + 'px, need ' + expected + 'px)';
      } else {
        // ① 稳态：按 ~一帧间隔喂真实滚轮（受 CDP 往返与 vsync 量化影响，只作对照）
        await toTop();
        await c.ev(RESET);
        for (let i = 0; i < SCROLL_STEPS; i++) {
          await c.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: sc.x, y: sc.y, deltaX: 0, deltaY: SCROLL_DELTA_Y });
          await sleep(SCROLL_INTERVAL_MS);
        }
        await sleep(POST_SCROLL_WAIT_MS);
        rec.scroll = judge(await c.evJSON(WINDOW_STAT), expected);

        // ② 爆发：不加间隔连发（同样受 CDP 节奏支配，仅作压力对照）
        await toTop();
        await c.ev(RESET);
        for (let i = 0; i < SCROLL_STEPS; i++) {
          await c.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: sc.x, y: sc.y, deltaX: 0, deltaY: SCROLL_DELTA_Y });
        }
        await sleep(POST_SCROLL_WAIT_MS);
        rec.scrollBurst = judge(await c.evJSON(WINDOW_STAT), expected);

        // ③ rAF 驱动：每帧推进固定距离，去掉 CDP 抖动 —— **这一段才是滚动成本的判据**
        await toTop();
        await c.ev(RESET);
        await c.evJSONAsync('new Promise(function (resolve) {'
          + ' var el = document.querySelector(' + JSON.stringify(SCROLL_SELECTOR) + ');'
          + ' if (!el) return resolve({ ok: false });'
          + ' var n = 0;'
          + ' (function tick() {'
          + '   if (n >= ' + SCROLL_RAF_FRAMES + ') return resolve({ ok: true });'
          + '   el.scrollTop += ' + SCROLL_RAF_STEP_PX + '; n++; requestAnimationFrame(tick);'
          + ' })();'
          + '})');
        await sleep(POST_SCROLL_WAIT_MS);
        rec.scrollRaf = judge(await c.evJSON(WINDOW_STAT), SCROLL_RAF_FRAMES * SCROLL_RAF_STEP_PX);
      }
    } else {
      rec.scroll = null;
      rec.scrollBurst = null;
      rec.scrollRaf = null;
      rec.scrollSkipped = 'idle baseline not ok (median=' + idle.median + ', p95=' + idle.p95 + ')';
    }

    // ⑥ 内存
    rec.step = 'memory';
    rec.mem = readMemory(child.pid);
    return finish({ ok: true });
  } catch (e) {
    return finish({ failed: 'exception: ' + e.message });
  }
}

// ── 主流程 ────────────────────────────────────────────────────────────────
const opts = parseArgs(process.argv.slice(2));
if (!fs.existsSync(opts.exe)) { console.error('[measure] 找不到可执行文件：' + opts.exe + '（用 --exe 或 SOLO_EXE 指定）'); process.exit(2); }
opts.exeVersion = exeVersion(opts.exe);
const others = otherSoloInstances();
if (others) console.error('[measure] ⚠️ 已有 ' + others + ' 个 solo 实例在跑，会干扰启动与帧率读数（本次不杀它们）');

const docs = [];
if (opts.doc) docs.push({ key: 'custom', file: path.resolve(opts.doc) });
else {
  for (const key of opts.sizes) {
    const f = path.join(CORPUS_DIR, 'perf-' + key + '.md');
    if (!fs.existsSync(f)) { console.error('[measure] 缺语料 ' + f + '，先跑 node scripts/perf/gen-corpus.mjs'); process.exit(2); }
    docs.push({ key: key, file: f });
  }
}

fs.mkdirSync(opts.outDir, { recursive: true });
const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
const jsonl = path.join(opts.outDir, opts.label + '-' + stamp + '.jsonl');
const rows = [];

let firstLaunch = true;
for (const d of docs) {
  for (let r = 0; r < opts.runs; r++) {
    // 文档没载入的那一轮作废重跑（最多 MAX_LOAD_RETRIES 次）；其余失败不重跑，如实记录
    for (let attempt = 0; attempt <= MAX_LOAD_RETRIES; attempt++) {
      if (!firstLaunch) await sleep(Math.max(0, opts.gap) * 1000); // 两次启动间隔（11-18 已知坑）
      firstLaunch = false;
      const rec = await runOnce(opts, d.file, r);
      rec.size = d.key;
      rec.attempt = attempt;
      rows.push(rec);
      fs.appendFileSync(jsonl, JSON.stringify(rec) + '\n', 'utf8');
      console.error('[measure] ' + d.key + ' run ' + r + (rec.ok ? ' ok' : ' FAILED: ' + rec.failed) + (attempt ? ' (retry ' + attempt + ')' : ''));
      if (rec.ok || !String(rec.failed || '').startsWith('doc not loaded')) break;
    }
  }
}

const scrub = scrubSession();

// ── 汇总 ──────────────────────────────────────────────────────────────────
const summary = docs.map((d) => {
  const rs = rows.filter((r) => r.size === d.key && r.ok);
  const pick = (fn) => median(rs.map(fn));
  return {
    size: d.key,
    runs: rs.length,
    loadFailures: rows.filter((r) => r.size === d.key && !r.ok).length, // 文档没载入被作废重跑的次数
    docChars: pick((r) => r.docChars),
    docHeavy: rs.length ? rs.every((r) => r.docHeavy === true) : null,
    contentBy: rs.length ? rs[0].contentBy : null,
    spread: {
      contentReadyMs: range(rs.map((r) => r.contentReadyMs)),
      firstKeyLandedMs: range(rs.map((r) => r.firstKeyLandedMs)),
      mutP95: range(rs.map((r) => r.typing && r.typing.mut ? r.typing.mut.p95 : null)),
      eventTimingP95: range(rs.map((r) => r.typing && r.typing.eventTiming ? r.typing.eventTiming.p95 : null)),
      privateMB: range(rs.map((r) => r.mem ? r.mem.privateMB : null))
    },
    navStartMs: pick((r) => r.navStartMs),
    contentReadyMs: pick((r) => r.contentReadyMs),
    firstKeyLandedMs: pick((r) => r.firstKeyLandedMs),
    mutP50: pick((r) => r.typing && r.typing.mut ? r.typing.mut.p50 : null),
    mutP95: pick((r) => r.typing && r.typing.mut ? r.typing.mut.p95 : null),
    paintP50: pick((r) => r.typing && r.typing.paint ? r.typing.paint.p50 : null),
    paintP95: pick((r) => r.typing && r.typing.paint ? r.typing.paint.p95 : null),
    eventTimingP95: pick((r) => r.typing && r.typing.eventTiming ? r.typing.eventTiming.p95 : null),
    idleMedian: pick((r) => r.idle ? r.idle.median : null),
    idleValid: rs.length ? rs.every((r) => r.idle && r.idle.valid) : null,
    scrollValid: rs.length ? rs.every((r) => r.scroll && r.scroll.valid) : null,
    scrollAdvancedPx: pick((r) => r.scroll ? r.scroll.advancedPx : null),
    scrollFps: pick((r) => r.scroll ? r.scroll.fps : null),
    scrollP95: pick((r) => r.scroll ? r.scroll.p95 : null),
    scrollMax: pick((r) => r.scroll ? r.scroll.max : null),
    scrollOver17: pick((r) => r.scroll ? r.scroll.over17 : null),
    scrollLongTasks: pick((r) => r.scroll ? r.scroll.longTasks : null),
    scrollLoafMax: pick((r) => r.scroll ? r.scroll.loafMax : null),
    burstValid: rs.length ? rs.every((r) => r.scrollBurst && r.scrollBurst.valid) : null,
    burstAdvancedPx: pick((r) => r.scrollBurst ? r.scrollBurst.advancedPx : null),
    burstFps: pick((r) => r.scrollBurst ? r.scrollBurst.fps : null),
    burstP95: pick((r) => r.scrollBurst ? r.scrollBurst.p95 : null),
    burstMax: pick((r) => r.scrollBurst ? r.scrollBurst.max : null),
    burstLongTasks: pick((r) => r.scrollBurst ? r.scrollBurst.longTasks : null),
    burstLoafMax: pick((r) => r.scrollBurst ? r.scrollBurst.loafMax : null),
    rafValid: rs.length ? rs.every((r) => r.scrollRaf && r.scrollRaf.valid) : null,
    rafAdvancedPx: pick((r) => r.scrollRaf ? r.scrollRaf.advancedPx : null),
    rafFps: pick((r) => r.scrollRaf ? r.scrollRaf.fps : null),
    rafP95: pick((r) => r.scrollRaf ? r.scrollRaf.p95 : null),
    rafMax: pick((r) => r.scrollRaf ? r.scrollRaf.max : null),
    rafLongTasks: pick((r) => r.scrollRaf ? r.scrollRaf.longTasks : null),
    rafLoafMax: pick((r) => r.scrollRaf ? r.scrollRaf.loafMax : null),
    privateMB: pick((r) => r.mem ? r.mem.privateMB : null)
  };
});

// 人读用的汇总表（与 jsonl 同目录；outputs/ 被 gitignore，不进版本库）
const mdCell = (v, sp) => (v === null || v === undefined) ? '—' : (sp && sp.min !== sp.max ? v + ' (' + sp.min + '–' + sp.max + ')' : String(v));
const md = [];
md.push('# solo 性能基线 · ' + opts.label + '（' + stamp + '）');
md.push('');
md.push('- 可执行文件：`' + opts.exe + '`（版本 ' + (opts.exeVersion || '未知') + '）');
md.push('- 每档 ' + opts.runs + ' 次取中位；启动间隔 ' + opts.gap + ' s（' + (opts.gap >= LAUNCH_GAP_SEC ? '达标' : '**不足 25 s，启动类读数不可靠**') + '）');
md.push('- 打字 ' + opts.keys + ' 键/次；滚动位移断言 ' + (SCROLL_STEPS * SCROLL_DELTA_Y) + ' px；原始数据 `' + path.relative(ROOT, jsonl).split(path.sep).join('/') + '`');
md.push('');
md.push('| 语料 | 源字符 | 档位 | 内容就绪 ms | 首键落地 ms | 事务 p95 ms | EventTiming p95 ms | rAF 滚动 fps | 内存 MB |');
md.push('|---|---|---|---|---|---|---|---|---|');
for (const s of summary) {
  md.push('| ' + s.size + ' | ' + mdCell(s.docChars) + ' | ' + (s.docHeavy === null ? '—' : (s.docHeavy ? 'heavy' : 'normal')) + ' | '
    + mdCell(s.contentReadyMs, s.spread.contentReadyMs) + ' | ' + mdCell(s.firstKeyLandedMs, s.spread.firstKeyLandedMs) + ' | '
    + mdCell(s.mutP95, s.spread.mutP95) + ' | ' + mdCell(s.eventTimingP95, s.spread.eventTimingP95) + ' | '
    + (s.rafValid ? s.rafFps : '跳过') + ' | ' + mdCell(s.privateMB, s.spread.privateMB) + ' |');
}
md.push('');
const badLoads = summary.filter((s) => s.loadFailures > 0);
if (badLoads.length) {
  md.push('> ⚠️ 载入失败作废重跑：' + badLoads.map((s) => s.size + ' ×' + s.loadFailures).join('、') + '（现场见 jsonl 的 docLoadDump）');
  md.push('');
}
md.push('> 口径：内容就绪 = 正文超阈值或状态栏出现字数；首键落地 = 进程起 → 第一颗真实按键的 DOM 变更；');
md.push('> 事务 p95 = keydown → 首次 DOM 变更（事务落地的代理）；EventTiming = 浏览器事件计时（含呈现，8 ms 粒度）；');
md.push('> rAF 滚动 = 页面内每帧推进 ' + SCROLL_RAF_STEP_PX + ' px（去掉 CDP 抖动）；内存 = 进程树私有工作集。');
const mdFile = path.join(opts.outDir, opts.label + '-' + stamp + '.summary.md');
fs.writeFileSync(mdFile, md.join('\n') + '\n', 'utf8');

console.log(JSON.stringify({
  label: opts.label, exe: opts.exe, exeVersion: opts.exeVersion, runs: opts.runs, gapSec: opts.gap,
  summaryMd: path.relative(ROOT, mdFile).split(path.sep).join('/'),
  launchReliable: opts.gap >= LAUNCH_GAP_SEC, keys: opts.keys, otherSoloInstances: others,
  jsonl: path.relative(ROOT, jsonl).split(path.sep).join('/'), sessionScrub: scrub, summary: summary
}, null, 2));
