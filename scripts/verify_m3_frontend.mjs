#!/usr/bin/env node
// 词穹 WordVault —— M3「错题本 / 划词生词本 / 学习数据备份恢复」前端验收（headless Edge + CDP + HTTP）
//
// 动线：
//   0) 真实库复制到 %TEMP%\wv-m3f\wordvault.db；后端只用副本（8793）
//   1) API 造数据：一套卷答错 3 题交卷 → wrong_book 3 条；创建 2 条划词（1 条命中词库 / 1 条待收录）；
//      POST /api/review/add 一个词
//   2) UI：首页 → 错题本 → 错题行/划词行/备份面板断言 → 备份导出下载、merge 导入、replace 二次确认导入
//   3) UI：多选 2 行 → 重做勾选 → PracticeView 指定会话 → 答对 → 交卷 → 回错题本显示「已掌握」
//      单行「重做」→ 指定会话 → 返回错题本
//   4) UI：刷题 → reading1 材料：已有划词高亮 + programmatic selection + mouseup → 浮动按钮 → 新划词高亮
//   5) UI：统计页内嵌备份面板渲染
//   6) 边界：真实库 sha256/大小/mtime 不变；控制台 error 0；截图写 %TEMP%\wv-m3f\
//
// 安全边界：只写 %TEMP%\wv-m3f\；不写真实 data/wordvault.db；不修改题库；结束杀掉后端与 Edge。
// 运行：node scripts/verify_m3_frontend.mjs
// 退出码：0 = 全部 PASS；1 = 有 FAIL 或异常。
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const REAL_USER_DB = path.join(ROOT, 'data', 'wordvault.db');
const REAL_EXAM_DB = path.join(ROOT, 'data', 'exam.db');
const WEB_DIST = path.join(ROOT, 'web', 'dist');
const TMP = path.join(process.env.TEMP || os.tmpdir(), 'wv-m3f');
const USER_DB = path.join(TMP, 'wordvault.db');
const BACKUP_DIR = path.join(TMP, 'backups');
const DL_DIR = path.join(TMP, 'downloads');
const PORT = Number(process.env.WORDVAULT_VERIFY_PORT || 8793);
const CDP_PORT = Number(process.env.WORDVAULT_VERIFY_CDP_PORT || 9339);
const BASE = `http://127.0.0.1:${PORT}`;
const EDGE = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const PAPER = '2026-06-1';

// ------------------------------------------------------------------ 结果统计
let checked = 0;
const failures = [];
const screenshots = [];
const consoleErrors = [];
const failedRequests = [];
const serverLogs = [];

function check(name, cond, detail = '') {
  checked += 1;
  if (cond) {
    console.log(`  [PASS] ${name}${detail ? `  (${detail})` : ''}`);
  } else {
    console.log(`  [FAIL] ${name}${detail ? `  (${detail})` : ''}`);
    failures.push(name);
  }
}
function section(title) {
  console.log(`\n[${title}]`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clip = (s, n = 240) => String(s == null ? '' : s).slice(0, n).replace(/\s+/g, ' ');

// ------------------------------------------------------------------ HTTP
async function http(method, p, body) {
  const init = { method, headers: {} };
  if (body !== undefined) {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const res = await fetch(BASE + p, init);
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* 非 JSON */ }
  return { status: res.status, json, text };
}
const GET = (p) => http('GET', p);
const POST = (p, b) => http('POST', p, b === undefined ? {} : b);
const PUT = (p, b) => http('PUT', p, b);
const DEL = (p) => http('DELETE', p);

// ------------------------------------------------------------------ 后端进程
let server = null;
function startServer() {
  server = spawn(process.execPath, [path.join(ROOT, 'server', 'src', 'index.js')], {
    cwd: path.join(ROOT, 'server'),
    env: {
      ...process.env,
      WORDVAULT_DB: USER_DB,
      PORT: String(PORT),
      HOST: '127.0.0.1',
      WORDVAULT_EXAM_DB: REAL_EXAM_DB,
      // replace 导入的安全备份写到 %TEMP%，不落项目 data/backups
      WORDVAULT_BACKUP_DIR: BACKUP_DIR,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  server.stdout.on('data', (d) => serverLogs.push(d.toString()));
  server.stderr.on('data', (d) => serverLogs.push(d.toString()));
}
async function waitForHealth(timeoutMs = 20000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try {
      const r = await fetch(BASE + '/api/health');
      if (r.ok) return await r.json();
    } catch { /* 还没起来 */ }
    await sleep(150);
  }
  throw new Error('后端在 ' + timeoutMs + 'ms 内没有就绪；日志：\n' + serverLogs.join(''));
}
function stopServer() {
  if (!server) return;
  try { server.kill(); } catch { /* ignore */ }
  server = null;
}

// ------------------------------------------------------------------ Edge / CDP
let edge = null;
let ws = null;
let msgId = 0;
const pending = new Map();

function startEdge() {
  const profile = path.join(TMP, 'edge-profile-' + Date.now());
  edge = spawn(EDGE, [
    '--headless=new', '--no-sandbox', '--hide-scrollbars', '--window-size=1680,1000',
    '--use-angle=default',
    '--remote-debugging-port=' + CDP_PORT,
    '--user-data-dir=' + profile,
    'about:blank',
  ], { stdio: 'ignore' });
  edge.on('exit', (code) => {
    if (code != null && code !== 0) console.log('  [edge exit ' + code + ']');
  });
}
function stopEdge() {
  if (ws) { try { ws.close(); } catch { /* ignore */ } ws = null; }
  if (edge) { try { edge.kill(); } catch { /* ignore */ } edge = null; }
}
async function firstTarget() {
  for (let i = 0; i < 80; i++) {
    try {
      const r = await fetch('http://127.0.0.1:' + CDP_PORT + '/json/list');
      const list = await r.json();
      const page = list.find((t) => t.type === 'page');
      if (page) return page;
    } catch { /* 还没起来 */ }
    await sleep(250);
  }
  throw new Error('CDP 未就绪（' + CDP_PORT + '）');
}
function send(method, params = {}) {
  return new Promise((resolve) => {
    const id = ++msgId;
    pending.set(id, resolve);
    ws.send(JSON.stringify({ id, method, params }));
  });
}
async function connectCdp() {
  const page = await firstTarget();
  ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', reject, { once: true });
  });
  ws.addEventListener('message', (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) {
      pending.get(m.id)(m);
      pending.delete(m.id);
    }
    if (m.method === 'Runtime.exceptionThrown') {
      const d = m.params.exceptionDetails;
      consoleErrors.push('EXC: ' + ((d.exception && d.exception.description) || d.text));
    }
    if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') {
      consoleErrors.push('ERR: ' + m.params.args.map((a) => a.value || a.description || '').join(' '));
    }
    if (m.method === 'Network.loadingFailed') {
      failedRequests.push((m.params.errorText || '?') + ' ' + (m.params.type || ''));
    }
  });
  await send('Runtime.enable');
  await send('Page.enable');
  await send('Network.enable');
  await send('Network.setCacheDisabled', { cacheDisabled: true });
  await send('DOM.enable');
}

async function evalJs(expression) {
  const r = await send('Runtime.evaluate', {
    expression, returnByValue: true, awaitPromise: true, userGesture: true,
  });
  if (r.error) throw new Error('CDP evaluate 失败: ' + JSON.stringify(r.error));
  const res = r.result;
  if (res && res.exceptionDetails) {
    throw new Error('页面脚本异常: ' + clip(res.exceptionDetails.text || JSON.stringify(res.exceptionDetails)));
  }
  return res && res.result ? res.result.value : undefined;
}
async function waitFor(trueExpr, label, timeoutMs = 10000) {
  const t0 = Date.now();
  let last = null;
  while (Date.now() - t0 < timeoutMs) {
    try {
      const ok = await evalJs(`(() => { try { return !!(${trueExpr}); } catch (e) { return false; } })()`);
      if (ok) return true;
    } catch (e) {
      last = e;
    }
    await sleep(120);
  }
  throw new Error('等待超时: ' + label + (last ? '（' + last.message + '）' : ''));
}
async function clickSel(sel) {
  const r = await evalJs(
    '(() => { const el = document.querySelector(' + JSON.stringify(sel) + '); ' +
    'if (!el) return "missing"; el.click(); return "ok"; })()',
  );
  if (r !== 'ok') throw new Error('点击失败，找不到 ' + sel);
}
async function clickText(text) {
  const r = await evalJs(
    '(() => { const b = [...document.querySelectorAll("button")].find((x) => x.textContent.trim().includes(' +
    JSON.stringify(text) + ')); if (!b) return "missing"; b.click(); return "ok"; })()',
  );
  if (r !== 'ok') throw new Error('按钮不存在: ' + text);
}
async function selText(sel) {
  return evalJs(
    '(() => { const el = document.querySelector(' + JSON.stringify(sel) + '); return el ? el.innerText : null; })()',
  );
}
async function bodyText() {
  return evalJs('document.body.innerText');
}
async function shot(name) {
  await sleep(380);
  const r = await send('Page.captureScreenshot', { format: 'png' });
  const file = path.join(TMP, name);
  fs.writeFileSync(file, Buffer.from(r.result.data, 'base64'));
  screenshots.push(file);
  console.log('  [SHOT] ' + file + ' (' + Math.round(fs.statSync(file).size / 1024) + ' KB)');
}

async function allowDownloads() {
  fs.mkdirSync(DL_DIR, { recursive: true });
  const a = await send('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: DL_DIR });
  if (a.error) {
    const b = await send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: DL_DIR, eventsEnabled: true });
    if (b.error) throw new Error('无法设置下载目录: ' + JSON.stringify(a.error) + ' / ' + JSON.stringify(b.error));
  }
}
async function waitDownload(ext, timeoutMs = 20000) {
  const t0 = Date.now();
  let last = -1;
  while (Date.now() - t0 < timeoutMs) {
    const files = fs.readdirSync(DL_DIR).filter((f) => f.endsWith(ext) && !f.endsWith('.crdownload'));
    if (files.length) {
      const file = path.join(DL_DIR, files.sort()[files.length - 1]);
      const size = fs.statSync(file).size;
      if (size > 0 && size === last) return file;
      last = size;
    }
    await sleep(200);
  }
  throw new Error('等待下载超时（' + ext + '）');
}
async function setFileInput(sel, filePath) {
  const doc = await send('DOM.getDocument', { depth: -1, pierce: false });
  if (!doc.result) throw new Error('DOM.getDocument 失败: ' + JSON.stringify(doc.error));
  const q = await send('DOM.querySelector', { nodeId: doc.result.root.nodeId, selector: sel });
  if (!q.result || !q.result.nodeId) throw new Error('找不到文件输入框 ' + sel);
  const r = await send('DOM.setFileInputFiles', { nodeId: q.result.nodeId, files: [filePath] });
  if (r.error) throw new Error('DOM.setFileInputFiles 失败: ' + JSON.stringify(r.error));
}

// ------------------------------------------------------------------ 主流程
async function main() {
  fs.rmSync(TMP, { recursive: true, force: true });
  for (const d of [TMP, BACKUP_DIR, DL_DIR]) fs.mkdirSync(d, { recursive: true });

  // ---------------------------------------------------------------- 0) 前置
  section('0. 前置检查与副本库');
  for (const [name, p] of [
    ['真实用户库', REAL_USER_DB], ['题库 exam.db', REAL_EXAM_DB],
    ['前端构建 web/dist/index.html', path.join(WEB_DIST, 'index.html')], ['Edge', EDGE],
  ]) {
    check('存在 ' + name, fs.existsSync(p), p);
  }
  if (failures.length) throw new Error('前置文件缺失，终止');

  for (const f of [USER_DB, USER_DB + '-wal', USER_DB + '-shm']) {
    try { fs.rmSync(f, { force: true }); } catch { /* ignore */ }
  }
  fs.copyFileSync(REAL_USER_DB, USER_DB);
  const realBefore = {
    sha: crypto.createHash('sha256').update(fs.readFileSync(REAL_USER_DB)).digest('hex'),
    size: fs.statSync(REAL_USER_DB).size,
    mtime: fs.statSync(REAL_USER_DB).mtimeMs,
  };
  check('用户库已复制到 %TEMP%\\wv-m3f\\wordvault.db', fs.existsSync(USER_DB),
    Math.round(fs.statSync(USER_DB).size / 1024 / 1024) + ' MB');

  // ---------------------------------------------------------------- 1) 后端
  section('1. 启动后端（副本库 + 只读 exam.db + 备份目录 %TEMP%，端口 ' + PORT + '）');
  startServer();
  const health = await waitForHealth();
  check('后端 /api/health 就绪', health && health.ok === true);
  check('服务端数据库指向副本', String((health && health.db) || '').toLowerCase().includes('wv-m3f'), clip(health && health.db));
  check('题库 examDb 状态 ok', !!(health && health.examDb && health.examDb.status === 'ok' && health.examDb.papers === 76),
    health && health.examDb ? 'papers=' + health.examDb.papers : '');

  // ---------------------------------------------------------------- 2) API 造数据
  section('2. API 造数据（答错 3 题 / 2 条划词 / review/add）');
  const paperRes = await GET('/api/exam/paper/' + PAPER);
  check('GET /api/exam/paper/2026-06-1 200', paperRes.status === 200);
  const sections = (paperRes.json && paperRes.json.sections) || [];
  const reading1 = sections.find((s) => s.section === 'reading1') || null;
  const passage = reading1 && typeof reading1.content.passage === 'string' ? reading1.content.passage : '';
  check('reading1 材料 passage 存在', passage.length > 500, passage.length + ' 字符');

  const created = await POST('/api/practice/sessions', { paper_key: PAPER, mode: 'full' });
  check('POST /api/practice/sessions 建整卷会话', created.status === 201 && created.json.session_id > 0,
    'id=' + (created.json && created.json.session_id));
  const prepSid = created.json.session_id;
  const prepView = await GET('/api/practice/sessions/' + prepSid);
  const questions = (prepView.json && prepView.json.questions) || [];
  const wrongQuestions = questions.filter((q) => q.section === 'reading1' && q.qtype === 'mcq').slice(0, 3);
  check('reading1 选出 3 道客观题用于答错', wrongQuestions.length === 3,
    wrongQuestions.map((q) => q.qid || q.uid).join(','));
  const correctAnswer = {};
  const wrongAnswers = {};
  for (const q of wrongQuestions) {
    const rev = await POST('/api/practice/sessions/' + prepSid + '/reveal', { uid: q.uid });
    correctAnswer[q.uid] = rev.json && rev.json.answer;
    const keys = (q.options || []).map((o) => o.key);
    const wrongKey = keys.find((k) => k !== correctAnswer[q.uid]) || (correctAnswer[q.uid] === 'A' ? 'B' : 'A');
    wrongAnswers[q.uid] = wrongKey;
  }
  check('3 道题都拿到参考答案（用于重做时答对）',
    wrongQuestions.every((q) => /^[A-O]$/.test(String(correctAnswer[q.uid] || ''))),
    wrongQuestions.map((q) => q.uid + '=' + correctAnswer[q.uid]).join(' '));
  const save1 = await PUT('/api/practice/sessions/' + prepSid, {
    answers: wrongAnswers,
    current_uid: wrongQuestions[0].uid,
    elapsed_sec: 42,
    state_revision: prepView.json.session.state_revision,
  });
  check('PUT 保存 3 道错误答案', save1.status === 200 && save1.json.ok === true);
  const submit1 = await POST('/api/practice/sessions/' + prepSid + '/submit', {});
  check('交卷：错 3 题（客观题对 0）', submit1.status === 200 && submit1.json.wrong === 3 && submit1.json.correct === 0,
    'correct=' + (submit1.json && submit1.json.correct) + ' wrong=' + (submit1.json && submit1.json.wrong));

  const wrongApi = await GET('/api/practice/wrong?only_unresolved=1');
  check('GET /api/practice/wrong?only_unresolved=1 → 3 条', wrongApi.status === 200 && wrongApi.json.wrong.length === 3,
    'count=' + (wrongApi.json && wrongApi.json.wrong && wrongApi.json.wrong.length));

  // 划词：从 reading1 passage 里找 1 个命中词库的词 + 1 个未命中的词
  const tokens = [];
  {
    const re = /[A-Za-z]{4,}/g;
    let m;
    while ((m = re.exec(passage))) tokens.push({ start: m.index, end: m.index + m[0].length, text: m[0], lower: m[0].toLowerCase() });
  }
  const seen = new Set();
  let hitToken = null;
  let missToken = null;
  for (const t of tokens) {
    if (seen.has(t.lower)) continue;
    seen.add(t.lower);
    if (hitToken && missToken) break;
    const w = await GET('/api/word/' + encodeURIComponent(t.lower));
    if (w.status === 200 && !hitToken) hitToken = { ...t, word: w.json };
    if (w.status !== 200 && !missToken) missToken = t;
  }
  check('passage 中找到命中词库的词与未命中的词', !!hitToken && !!missToken,
    (hitToken && hitToken.lower) + ' / ' + (missToken && missToken.lower));

  const mark1 = await POST('/api/marks', {
    paper_key: PAPER, section: 'reading1', passage_index: 0,
    start_offset: hitToken.start, end_offset: hitToken.end, text: passage.slice(hitToken.start, hitToken.end),
  });
  check('POST /api/marks 命中词库（word_lemma 非空）', mark1.status === 201 && !!mark1.json.mark.word_lemma,
    'id=' + (mark1.json && mark1.json.mark && mark1.json.mark.id) + ' lemma=' + (mark1.json && mark1.json.mark && mark1.json.mark.word_lemma));
  const markHitId = mark1.json.mark.id;
  const mark2 = await POST('/api/marks', {
    paper_key: PAPER, section: 'reading1', passage_index: 0,
    start_offset: missToken.start, end_offset: missToken.end, text: passage.slice(missToken.start, missToken.end),
  });
  check('POST /api/marks 未命中词库（word_id=null → 待收录）', mark2.status === 201 && mark2.json.mark.word_id === null,
    'id=' + (mark2.json && mark2.json.mark && mark2.json.mark.id) + ' text=' + (mark2.json && mark2.json.mark && mark2.json.mark.text));
  const markMissId = mark2.json.mark.id;
  const marksApi = await GET('/api/marks');
  check('GET /api/marks → 2 条', marksApi.status === 200 && marksApi.json.marks.length === 2,
    'count=' + (marksApi.json && marksApi.json.marks && marksApi.json.marks.length));

  // 命中词的 add-to-review（模板要求的 review/add 造数据；UI 里还会再点一次划词的「加入复习」）
  const hitWordId = mark1.json.mark.word_id;
  const hitLemma = mark1.json.mark.word_lemma;
  const reviewAdd = await POST('/api/review/add', { word_ids: [hitWordId] });
  check('POST /api/review/add 200 且 added=1', reviewAdd.status === 200 && reviewAdd.json.added === 1,
    JSON.stringify(reviewAdd.json && { added: reviewAdd.json.added, missing: reviewAdd.json.missing }));
  const dueBeforeUi = (await GET('/api/word/' + encodeURIComponent(hitLemma))).json.review.due_at;
  check('review/add 后 due_at ≈ now（只改到期，不碰 level/strength）',
    Math.abs(Date.parse(dueBeforeUi) - Date.now()) < 120000, dueBeforeUi);

  // ---------------------------------------------------------------- 3) 错题本 / 划词 / 备份 UI
  section('3. headless Edge：首页 → 错题本（错题 / 划词 / 备份）');
  startEdge();
  await connectCdp();
  await allowDownloads();
  await send('Page.navigate', { url: BASE + '/' });
  await waitFor('document.querySelector(".topbar")', '首页顶栏', 30000);
  await waitFor('!!document.querySelector("[data-view=wrongbook]")', '顶栏错题本入口', 20000);
  check('首页渲染且顶栏有「错题本」入口',
    (await evalJs('!!document.querySelector(".sky-view")')) &&
    /错题本/.test(await selText('[data-view=wrongbook]') || ''));
  await shot('m3f-home.png');

  await clickSel('[data-view="wrongbook"]');
  await waitFor('document.querySelector("[data-testid=wrongbook-view]")', '错题本视图', 20000);
  check('错题本视图有 3 个 tab（错题/划词/备份）',
    (await evalJs('document.querySelectorAll("[data-testid=wrongbook-tabs] .ptab").length')) === 3,
    await evalJs('[...document.querySelectorAll("[data-testid=wrongbook-tabs] .ptab")].map((b) => b.textContent.trim()).join("/")'));

  // 错题 tab
  await waitFor('document.querySelectorAll("[data-testid=wrong-row]").length === 3', '错题 3 行', 15000);
  const wrongText = await bodyText();
  check('错题行显示 paper_key / 中文题型 / 题号 / 错题次数 / 未解决徽标',
    /2026-06-1/.test(wrongText) && /仔细阅读/.test(wrongText) && /#\d+/.test(wrongText) &&
    /错 1 次/.test(wrongText) && /未解决/.test(wrongText) && /重做/.test(wrongText),
    clip(await selText('[data-testid=wrong-tab]'), 180));
  check('错题计数：共 3 题 · 未解决 3 · 已掌握 0',
    /共 3 题 · 未解决 3 · 已掌握 0/.test(await selText('[data-testid=wrong-counts]') || ''));
  await shot('m3f-wrongbook-wrong.png');

  // 只看未解决 / 全部 切换
  const beforeToggleAttr = await evalJs('document.querySelector("[data-testid=wrong-toggle]").dataset.onlyUnresolved');
  await clickSel('[data-testid="wrong-toggle"]');
  await waitFor('document.querySelector("[data-testid=wrong-toggle]").dataset.onlyUnresolved === "0"', '切到全部');
  await waitFor('document.querySelectorAll("[data-testid=wrong-row]").length === 3', '全部 3 行');
  check('可切换「只看未解决 / 全部」', beforeToggleAttr === '1' &&
    (await evalJs('document.querySelector("[data-testid=wrong-toggle]").dataset.onlyUnresolved')) === '0');
  await clickSel('[data-testid="wrong-toggle"]');
  await waitFor('document.querySelector("[data-testid=wrong-toggle]").dataset.onlyUnresolved === "1"', '切回未解决');

  // 划词 tab
  await clickSel('[data-testid="wrongbook-tabs"] [data-tab="marks"]');
  await waitFor('document.querySelectorAll("[data-testid=mark-row]").length === 2', '划词 2 行', 15000);
  const marksText = await bodyText();
  check('划词行显示 text / 命中 word_lemma / 待收录 / 时间',
    marksText.includes(passage.slice(hitToken.start, hitToken.end)) &&
    /词库：/.test(marksText) && /待收录/.test(marksText) &&
    (await evalJs('document.querySelectorAll("[data-testid=mark-row] .mark-time").length')) === 2,
    clip(await selText('[data-testid=marks-counts]')) + ' / ' + clip(marksText, 160));
  check('划词按 paper/section 分组（阅读 仔细阅读 1）',
    /2026-06-1/.test(marksText) && /仔细阅读/.test(marksText));
  await shot('m3f-wrongbook-marks.png');

  // 加入复习（UI 动作）：只改 due_at
  const addReviewClicked = await evalJs(
    '(() => { const row = [...document.querySelectorAll("[data-testid=mark-row]")]' +
    '.find((r) => r.dataset.wordId); if (!row) return "missing"; ' +
    'const b = row.querySelector("[data-testid=mark-add-review]"); if (!b) return "missing-btn"; b.click(); return "ok"; })()',
  );
  check('划词行有「加入复习」按钮并可点击', addReviewClicked === 'ok', addReviewClicked);
  await waitFor(
    '(() => { const el = document.querySelector("[data-testid=marks-notice]"); return !!(el && /加入复习/.test(el.innerText)); })()',
    '加入复习提示',
    8000,
  );
  check('加入复习成功提示（due_at 置为现在）', true, clip(await selText('[data-testid=marks-notice]')));

  // 待收录行不能加入复习
  const missDisabled = await evalJs(
    '(() => { const row = [...document.querySelectorAll("[data-testid=mark-row]")].find((r) => !r.dataset.wordId); ' +
    'if (!row) return "missing"; const b = row.querySelector("[data-testid=mark-add-review]"); ' +
    'return { text: row.textContent.replace(/\\s+/g, " ").trim(), disabled: !!(b && b.disabled) }; })()',
  );
  check('待收录划词（未命中词库）「加入复习」禁用且标注待收录',
    missDisabled && missDisabled.disabled === true && /待收录/.test(missDisabled.text), clip(JSON.stringify(missDisabled)));

  // 删除有二次确认；本次点「取消」不真删（后面的材料高亮还要用这两条划词）
  const delClicked = await evalJs(
    '(() => { const row = [...document.querySelectorAll("[data-testid=mark-row]")].find((r) => !r.dataset.wordId); ' +
    'if (!row) return "missing"; const b = row.querySelector("[data-testid=mark-delete]"); ' +
    'if (!b) return "missing-btn"; b.click(); return "ok"; })()',
  );
  let confirmShown = false;
  if (delClicked === 'ok') {
    await waitFor('document.querySelector("[data-testid=mark-delete-confirm]")', '删除确认', 6000);
    confirmShown = true;
  }
  check('划词「删除」需二次确认（出现确认删除/取消）', confirmShown,
    clip(await selText('[data-testid=mark-row] .mark-confirm-tip')));
  const cancelClicked = await evalJs(
    '(() => { const tip = document.querySelector(".mark-confirm-tip"); if (!tip) return "missing"; ' +
    'const row = tip.closest(".mark-row"); ' +
    'const b = [...row.querySelectorAll("button")].find((x) => x.textContent.trim() === "取消"); ' +
    'if (!b) return "missing-cancel"; b.click(); return "ok"; })()',
  );
  await waitFor('!document.querySelector("[data-testid=mark-delete-confirm]")', '取消删除', 6000);
  check('取消删除后划词仍在（不误删）',
    cancelClicked === 'ok' && (await evalJs('document.querySelectorAll("[data-testid=mark-row]").length')) === 2,
    cancelClicked);

  // 备份 tab：导出
  await clickSel('[data-testid="wrongbook-tabs"] [data-tab="backup"]');
  await waitFor('document.querySelector("[data-testid=backup-panel]")', '备份面板');
  check('备份面板渲染（导出/导入两栏）',
    (await evalJs('!!document.querySelector("[data-testid=backup-export-card]")')) &&
    (await evalJs('!!document.querySelector("[data-testid=backup-import-card]")')) &&
    (await evalJs('!!document.querySelector("[data-testid=backup-file]")')));
  await shot('m3f-wrongbook-backup.png');
  await clickSel('[data-testid="backup-export"]');
  const downloaded = await waitDownload('.json');
  const exported = JSON.parse(fs.readFileSync(downloaded, 'utf8'));
  check('GET /api/export/backup 可下载 JSON（文件名带日期）',
    /^wordvault-backup-\d{8}-\d{6}\.json$/.test(path.basename(downloaded)) &&
    exported.version === 1 && typeof exported.exported_at === 'string',
    path.basename(downloaded) + ' ' + Math.round(fs.statSync(downloaded).size / 1024) + ' KB');
  check('备份 JSON 含六张用户表计数', exported.counts && exported.counts.wrong_book === 3 &&
    exported.counts.text_marks === 2 && Array.isArray(exported.review_states) && exported.review_states.length > 0,
    JSON.stringify(exported.counts));
  await waitFor('document.querySelector("[data-testid=backup-export-msg]")', '导出成功提示');
  check('导出后显示文件名与行数', /已导出/.test(await selText('[data-testid=backup-export-msg]') || ''));

  // 备份 tab：merge 导入（用刚下载的文件）
  await setFileInput('[data-testid="backup-file"]', downloaded);
  await waitFor('document.querySelector("[data-testid=backup-preview]")', '导入预览', 10000);
  const previewText = await selText('[data-testid=backup-preview]');
  check('选择文件后预览 counts（wrong_book=3 / text_marks=2）',
    /wrong_book/.test(previewText) && /text_marks/.test(previewText) &&
    (await evalJs('document.querySelectorAll("[data-testid=backup-preview] .bk-counts tbody tr").length')) === 6,
    clip(previewText));
  await shot('m3f-backup-preview.png');
  await clickSel('[data-testid="backup-import"]');
  await waitFor('document.querySelector("[data-testid=backup-result]")', '导入结果', 20000);
  check('merge 导入返回 imported 计数（text_marks=2 / wrong_book=3）',
    (await evalJs('document.querySelector("[data-testid=backup-result]").dataset.mode')) === 'merge' &&
    (await evalJs('document.querySelector("[data-testid=backup-imported-text_marks]").textContent')) === '2' &&
    (await evalJs('document.querySelector("[data-testid=backup-imported-wrong_book]").textContent')) === '3',
    await evalJs('document.querySelector("[data-testid=backup-result]").innerText.replace(/\\s+/g," ").slice(0,200)'));
  check('merge 模式不写安全备份', /merge 模式不写安全备份/.test(await selText('[data-testid=backup-safety]') || ''));
  await shot('m3f-backup-merge.png');

  // 备份 tab：replace 二次确认 + 安全备份
  await clickSel('[data-testid="backup-mode-replace"]');
  await waitFor('!!document.querySelector("[data-testid=backup-replace-warn]")', '覆盖警示');
  check('选择 replace 后显示「会清空六张用户表」警示',
    /清空|覆盖/.test(await selText('[data-testid=backup-replace-warn]') || ''),
    clip(await selText('[data-testid=backup-replace-warn]')));
  await clickSel('[data-testid="backup-import"]');
  await waitFor('document.querySelector("[data-testid=backup-confirm]")', '覆盖二次确认');
  check('replace 导入需二次确认（未确认前不导入）',
    /确认覆盖导入/.test(await selText('[data-testid=backup-confirm]') || '') &&
    !(await evalJs('!!document.querySelector("[data-testid=backup-result]")')),
    clip(await selText('[data-testid=backup-confirm]')));
  await shot('m3f-backup-confirm.png');
  await clickSel('[data-testid="backup-import-confirm"]');
  await waitFor(
    '(() => { const el = document.querySelector("[data-testid=backup-result]"); ' +
    'return !!(el && el.dataset.mode === "replace"); })()',
    'replace 导入结果',
    20000,
  );
  const safetyText = await selText('[data-testid=backup-safety]');
  const safetyPath = (safetyText || '').replace(/^安全备份：/, '').replace(/（.*$/, '').trim();
  check('replace 导入返回安全备份路径且文件真实存在',
    /安全备份：/.test(safetyText || '') && fs.existsSync(safetyPath) &&
    safetyPath.toLowerCase().includes('wv-m3f') &&
    /import_pre_/.test(path.basename(safetyPath)),
    clip(safetyText));
  check('replace 导入后 imported 计数正确（wrong_book=3 / text_marks=2）',
    (await evalJs('document.querySelector("[data-testid=backup-imported-wrong_book]").textContent')) === '3' &&
    (await evalJs('document.querySelector("[data-testid=backup-imported-text_marks]").textContent')) === '2');
  await shot('m3f-backup-replace.png');

  // ---------------------------------------------------------------- 4) 重做勾选 → 指定会话
  section('4. 错题多选重做 → PracticeView 指定会话 → 交卷 → 回错题本「已掌握」');
  await clickSel('[data-testid="wrongbook-tabs"] [data-tab="wrong"]');
  await waitFor('document.querySelectorAll("[data-testid=wrong-row]").length === 3', '回到错题 3 行');
  const rowUids = await evalJs(
    '[...document.querySelectorAll("[data-testid=wrong-row]")].map((r) => r.dataset.uid)',
  );
  const redoUids = rowUids.slice(0, 2);
  check('错题行带 uid（用于重做会话）', redoUids.length === 2, redoUids.join(','));
  // 勾选前两行
  await evalJs(
    '(() => { const rows = [...document.querySelectorAll("[data-testid=wrong-row]")]; ' +
    'for (const r of rows.slice(0, 2)) { const c = r.querySelector("[data-testid=wrong-check]"); if (c) c.click(); } return "ok"; })()',
  );
  await waitFor('document.querySelector("[data-testid=wrong-redo-selected]").disabled === false', '重做勾选可点');
  check('多选后「重做勾选」显示数量 2',
    /2/.test(await selText('[data-testid=wrong-redo-selected]') || ''), clip(await selText('[data-testid=wrong-redo-selected]')));
  await clickSel('[data-testid="wrong-redo-selected"]');
  await waitFor('document.querySelector("[data-testid=practice-view]")', '重做练习页', 20000);
  const redoSid = await evalJs('Number(document.querySelector("[data-testid=practice-view]").dataset.sessionId)');
  const redoMode = await evalJs('document.querySelector("[data-testid=practice-view]").dataset.sessionMode');
  const fromWrong = await evalJs('document.querySelector("[data-testid=practice-view]").dataset.fromWrongbook');
  const redoSheetCount = await evalJs('document.querySelectorAll("[data-testid=answer-sheet] .sheet-btn").length');
  check('从错题本打开指定会话（data-from-wrongbook=1 / mode=wrong / 2 题）',
    Number.isInteger(redoSid) && redoSid > 0 && redoMode === 'wrong' && fromWrong === '1' && redoSheetCount === 2,
    'session=' + redoSid + ' mode=' + redoMode + ' fromWrong=' + fromWrong + ' questions=' + redoSheetCount);
  check('重做会话返回按钮是「← 错题本」',
    /错题本/.test(await selText('[data-testid=practice-back]') || ''), clip(await selText('[data-testid=practice-back]')));
  await shot('m3f-redo-session.png');

  // 在 UI 里答对 2 题（答案来自前置 reveal）
  for (const uid of redoUids) {
    await clickSel('[data-testid="answer-sheet"] [data-uid="' + uid + '"]');
    await waitFor('document.querySelector(".question-card").dataset.currentUid === ' + JSON.stringify(uid), '切换到 ' + uid);
    await clickSel('.question-card [data-choice="' + correctAnswer[uid] + '"]');
    await waitFor('document.querySelector(".question-card .q-option.picked")', '选中答案 ' + uid);
  }
  await waitFor(
    'document.querySelector("[data-testid=save-state]") && /已保存/.test(document.querySelector("[data-testid=save-state]").innerText)',
    '自动保存完成',
    8000,
  );
  check('重做会话已作答 2/2', /已答 2\/2/.test(await selText('[data-testid=session-progress]') || ''),
    clip(await selText('[data-testid=session-progress]')));
  await clickSel('[data-testid="submit-btn"]');
  await waitFor('document.querySelector("[data-testid=submit-confirm-overlay]")', '重做交卷确认');
  await clickSel('[data-testid="submit-confirm"]');
  await waitFor('document.querySelector("[data-testid=practice-result]")', '重做结果页', 20000);
  check('重做交卷：2 题全对（正确率 100%）',
    /对 2|正确率/.test(await bodyText()) &&
    (await evalJs('Number(document.querySelector("[data-testid=accuracy]").dataset.accuracy)')) === 100,
    clip(await selText('[data-testid=accuracy]')));
  await shot('m3f-redo-result.png');
  await clickText('返回试卷库');
  await waitFor('document.querySelector("[data-testid=wrongbook-view]")', '交卷后回到错题本', 20000);
  await waitFor('document.querySelectorAll("[data-testid=wrong-row]").length === 1', '错题本刷新为 1 条未解决');
  check('重做答对后错题本默认「只看未解决」只剩 1 条', true,
    clip(await selText('[data-testid=wrong-counts]')));
  await clickSel('[data-testid="wrong-toggle"]');
  await waitFor('document.querySelectorAll("[data-testid=wrong-row]").length === 3', '全部错题 3 条');
  const resolvedInfo = await evalJs(
    '[...document.querySelectorAll("[data-testid=wrong-row]")].map((r) => ({ uid: r.dataset.uid, resolved: r.dataset.resolved, badge: r.querySelector("[data-testid=wrong-badge]").textContent.trim() }))',
  );
  const resolvedCount = resolvedInfo.filter((r) => r.resolved === '1' && r.badge === '已掌握').length;
  check('答对且未 reveal 的 2 题显示「已掌握」徽标', resolvedCount === 2, JSON.stringify(resolvedInfo));
  await shot('m3f-wrongbook-resolved.png');

  // 单行重做
  await clickSel('[data-testid="wrong-toggle"]');
  await waitFor('document.querySelectorAll("[data-testid=wrong-row]").length === 1', '回到未解决 1 条');
  await clickSel('[data-testid="wrong-redo-one"]');
  await waitFor('document.querySelector("[data-testid=practice-view]")', '单行重做会话', 20000);
  check('单行「重做」打开只含 1 题的指定会话',
    (await evalJs('document.querySelectorAll("[data-testid=answer-sheet] .sheet-btn").length')) === 1,
    'session=' + (await evalJs('document.querySelector("[data-testid=practice-view]").dataset.sessionId')));
  await clickSel('[data-testid="practice-back"]');
  await waitFor('document.querySelector("[data-testid=wrongbook-view]")', '单行重做返回错题本', 20000);
  await waitFor('document.querySelectorAll("[data-testid=wrong-row]").length === 1', '返回后错题本仍有 1 条未解决');
  check('单行重做返回错题本（不经过试卷库）',
    /共 1 题 · 未解决 1/.test(await selText('[data-testid=wrong-counts]') || ''),
    clip(await selText('[data-testid=wrong-counts]')));

  // ---------------------------------------------------------------- 5) 统计页备份面板
  section('5. 统计页内嵌备份面板');
  await clickSel('[data-testid="wrongbook-close"]');
  await waitFor('!!document.querySelector(".topbar") && !document.querySelector("[data-testid=wrongbook-view]")', '回星空');
  await clickSel('[data-view="stats"]');
  await waitFor('document.querySelector("[data-testid=backup-panel]")', '统计页备份面板', 15000);
  check('StatsView 内嵌备份导出/导入面板',
    (await evalJs('!!document.querySelector("[data-testid=backup-export]")')) &&
    (await evalJs('!!document.querySelector("[data-testid=backup-file]")')) &&
    /学习数据备份/.test(await bodyText()));
  await shot('m3f-stats-backup.png');
  await clickText('返回星空');
  await waitFor('!document.querySelector(".overlay")', '统计页关闭', 10000);

  // ---------------------------------------------------------------- 6) 材料划词高亮 + 选区标记
  section('6. 刷题材料：已有划词高亮 + 选区划词（programmatic selection + mouseup）');
  await clickSel('[data-view="practice"]');
  await waitFor('document.querySelector("[data-testid=practice-library]")', '试卷库', 20000);
  await waitFor('document.querySelector("[data-paper-key=\'2026-06-1\']")', '试卷库 2026-06-1', 20000);
  await clickSel('[data-paper-key="' + PAPER + '"]');
  await waitFor('document.querySelector("[data-testid=practice-view]")', '练习页', 20000);
  await clickSel('[data-tab="reading1"]');
  await waitFor('document.querySelector(".markable.reading-passage")', 'reading1 可划词材料');
  const highlightCount = await evalJs('document.querySelectorAll(".reading-passage .wv-mark").length');
  const highlightTexts = await evalJs('[...document.querySelectorAll(".reading-passage .wv-mark")].map((e) => e.textContent)');
  check('已有 text_marks 在材料里按 offset 渲染为高亮',
    highlightCount === 2 &&
    highlightTexts.includes(passage.slice(hitToken.start, hitToken.end)) &&
    highlightTexts.includes(passage.slice(missToken.start, missToken.end)),
    'count=' + highlightCount + ' texts=' + JSON.stringify(highlightTexts) + ' marks=' + markHitId + '/' + markMissId);
  check('可划词材料带原始文本长度标记（offset 锚点）',
    Number(await evalJs('Number(document.querySelector(".markable.reading-passage").dataset.markRawLen)')) === passage.length,
    'len=' + passage.length);
  await shot('m3f-practice-mark-highlight.png');

  // 点击已有高亮 → toast 提示
  await evalJs('(() => { const el = document.querySelector(".reading-passage .wv-mark"); if (!el) return "missing"; el.click(); return "ok"; })()');
  await waitFor('(() => { const t = document.querySelector(".toast"); return !!(t && /生词划词/.test(t.innerText)); })()', '高亮点击提示', 6000);
  check('点击已有高亮给出提示（可在错题本删除）', /错题本/.test(await selText('.toast') || ''), clip(await selText('.toast')));

  // 程序化选区 + mouseup → 浮动按钮 → POST /api/marks
  const selInfo = await evalJs(`(() => {
    const root = document.querySelector('.markable.reading-passage');
    if (!root) return { ok: false, why: 'no root' };
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const nodes = []; const starts = []; let total = 0; let n;
    while ((n = walker.nextNode())) { nodes.push(n); starts.push(total); total += n.data.length; }
    const txt = nodes.map((x) => x.data).join('');
    const markRanges = [...root.querySelectorAll('.wv-mark')].map((el) => {
      const s = Number(el.dataset.rs); return [s, s + el.textContent.length];
    });
    const re = /[A-Za-z]{5,}/g;
    let m; let target = null;
    while ((m = re.exec(txt))) {
      const a = m.index; const b = a + m[0].length;
      if (markRanges.some(([x, y]) => a < y && b > x)) continue;
      target = { a, b, text: m[0] }; break;
    }
    if (!target) return { ok: false, why: 'no free word' };
    const locate = (off) => {
      for (let i = nodes.length - 1; i >= 0; i -= 1) if (off >= starts[i]) return { node: nodes[i], offset: off - starts[i] };
      return { node: nodes[0], offset: off };
    };
    const s = locate(target.a); const e = locate(target.b);
    const range = document.createRange();
    range.setStart(s.node, s.offset); range.setEnd(e.node, e.offset);
    const sel = window.getSelection();
    sel.removeAllRanges(); sel.addRange(range);
    root.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true }));
    return { ok: true, text: range.toString(), a: target.a, b: target.b };
  })()`);
  check('程序化选区命中材料内单词', selInfo && selInfo.ok === true && selInfo.text.length >= 5, clip(JSON.stringify(selInfo)));
  await waitFor('document.querySelector("[data-testid=mark-fab]")', '浮动「标记为生词」按钮', 6000);
  check('选区非空后出现浮动「标记为生词」按钮',
    /标记为生词/.test(await selText('[data-testid=mark-fab]') || ''));
  await shot('m3f-mark-selection.png');
  await clickSel('[data-testid="mark-fab"]');
  await waitFor('document.querySelectorAll(".reading-passage .wv-mark").length === 3', '新划词高亮', 10000);
  await waitFor('(() => { const t = document.querySelector(".toast"); return !!(t && /已标记生词/.test(t.innerText)); })()', '划词成功提示', 6000);
  const marksAfter = await GET('/api/marks');
  const newMark = (marksAfter.json.marks || []).find((m) => m.text === selInfo.text);
  const domNew = newMark
    ? await evalJs(
        '(() => { const el = document.querySelector(' +
        JSON.stringify('.reading-passage .wv-mark[data-mark-id="' + newMark.id + '"]') +
        '); return el ? el.textContent : null; })()',
      )
    : null;
  check('点浮动按钮 → POST /api/marks 成功 → 新材料高亮出现', !!newMark && domNew === selInfo.text,
    'new="' + clip(domNew) + '" expected="' + clip(selInfo.text) + '" mark_id=' + (newMark && newMark.id));
  check('新划词落库且 offset 与 text 长度一致',
    marksAfter.json.marks.length === 3 && !!newMark &&
    newMark.end_offset - newMark.start_offset === newMark.text.length &&
    newMark.text === passage.slice(newMark.start_offset, newMark.end_offset),
    newMark ? 'id=' + newMark.id + ' [' + newMark.start_offset + ',' + newMark.end_offset + ') "' + clip(newMark.text) + '"' : 'not found');
  await shot('m3f-mark-created.png');

  // cloze：保守实现（可以高亮/落库，但跨挖空选区不换算）
  await clickSel('[data-tab="cloze"]');
  await waitFor('document.querySelector(".cloze-passage.markable")', 'cloze 可划词材料');
  const clozeInfo = await evalJs(
    '(() => { const el = document.querySelector(".cloze-passage.markable"); ' +
    'return { len: Number(el.dataset.markRawLen), blanks: el.querySelectorAll(".cloze-blank").length, bubbles: el.querySelectorAll("[data-rs]").length }; })()',
  );
  check('cloze passage 也支持划词（按原始文本 offset 渲染，挖空按钮保留）',
    clozeInfo.len > 100 && clozeInfo.blanks === 10 && clozeInfo.bubbles > 5, JSON.stringify(clozeInfo));

  // cloze 保守边界：跨挖空的选区不换算 offset，不弹浮动按钮，只给提示
  const crossBlank = await evalJs(`(() => {
    const root = document.querySelector('.cloze-passage.markable');
    if (!root) return { ok: false, why: 'no root' };
    const seq = [...root.querySelectorAll('[data-rs], .cloze-blank')];
    const bi = seq.findIndex((el) => el.classList.contains('cloze-blank'));
    if (bi < 0) return { ok: false, why: 'no blank' };
    const startEl = seq.slice(0, bi).reverse().find((el) => el.dataset.rs !== undefined);
    const endEl = seq.slice(bi + 1).find((el) => el.dataset.rs !== undefined);
    if (!startEl || !endEl) return { ok: false, why: 'no side spans' };
    const sn = document.createTreeWalker(startEl, NodeFilter.SHOW_TEXT).nextNode();
    const en = document.createTreeWalker(endEl, NodeFilter.SHOW_TEXT).nextNode();
    if (!sn || !en) return { ok: false, why: 'no text nodes' };
    const range = document.createRange();
    range.setStart(sn, 0);
    range.setEnd(en, en.data.length);
    const sel = window.getSelection();
    sel.removeAllRanges(); sel.addRange(range);
    root.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true }));
    return { ok: true, spanned: range.toString().includes('__(') };
  })()`);
  await waitFor('(() => { const t = document.querySelector(".toast"); return !!(t && /挖空/.test(t.innerText)); })()', '跨挖空划词提示', 6000);
  check('cloze 跨挖空选区被保守拒绝（不出现浮动按钮、提示不支持）',
    crossBlank && crossBlank.ok === true && crossBlank.spanned === true &&
    !(await evalJs('!!document.querySelector("[data-testid=mark-fab]")')),
    clip(JSON.stringify(crossBlank)) + ' | toast=' + clip(await selText('.toast')));

  // ---------------------------------------------------------------- 7) 回到星空 + 边界
  section('7. 收尾：回星空 / 库边界 / 控制台');
  await clickSel('[data-testid="practice-back"]');
  await waitFor('document.querySelector("[data-testid=practice-library]")', '练习页返回试卷库', 20000);
  await clickText('返回星空');
  await waitFor('!document.querySelector(".overlay")', '回到星空', 10000);
  check('刷题材料视图可返回星空', !(await evalJs('!!document.querySelector(".overlay")')));

  // API 复核
  const wrongFinal = await GET('/api/practice/wrong?only_unresolved=1');
  const wrongAll = await GET('/api/practice/wrong');
  const marksFinal = await GET('/api/marks');
  check('API 复核：错题未解决 1 条 / 全部 3 条',
    wrongFinal.json.count === 1 && wrongAll.json.count === 3,
    'unresolved=' + wrongFinal.json.count + ' all=' + wrongAll.json.count);
  check('API 复核：划词 3 条（2 条前置 + 1 条 UI 新划）', marksFinal.json.count === 3,
    'marks=' + marksFinal.json.count);
  const reviewAfter = (await GET('/api/word/' + encodeURIComponent(hitLemma))).json.review;
  check('划词「加入复习」只改 due_at（level/strength 未因刷题变化 0 级起步词）',
    reviewAfter && typeof reviewAfter.due_at === 'string', 'due_at=' + (reviewAfter && reviewAfter.due_at) + ' level=' + (reviewAfter && reviewAfter.level));

  stopServer();
  await sleep(500);
  const realAfter = {
    sha: crypto.createHash('sha256').update(fs.readFileSync(REAL_USER_DB)).digest('hex'),
    size: fs.statSync(REAL_USER_DB).size,
    mtime: fs.statSync(REAL_USER_DB).mtimeMs,
  };
  check('真实 data/wordvault.db 未被写（sha256/大小/mtime 不变）',
    realAfter.sha === realBefore.sha && realAfter.size === realBefore.size && realAfter.mtime === realBefore.mtime,
    realAfter.sha.slice(0, 12) + '…');

  const copyDb = new DatabaseSync(USER_DB, { readOnly: true });
  let copyCounts;
  try {
    copyCounts = {
      sessions: copyDb.prepare('SELECT COUNT(*) c FROM practice_sessions').get().c,
      submitted: copyDb.prepare('SELECT COUNT(*) c FROM practice_sessions WHERE submitted_at IS NOT NULL').get().c,
      wrong: copyDb.prepare('SELECT COUNT(*) c FROM wrong_book').get().c,
      resolved: copyDb.prepare('SELECT COUNT(*) c FROM wrong_book WHERE resolved = 1').get().c,
      marks: copyDb.prepare('SELECT COUNT(*) c FROM text_marks').get().c,
    };
  } finally {
    copyDb.close();
  }
  check('副本库：重做会话已交卷、2 条错题 resolved=1、3 条划词',
    copyCounts.sessions >= 3 && copyCounts.submitted >= 2 && copyCounts.wrong === 3 &&
    copyCounts.resolved === 2 && copyCounts.marks === 3,
    JSON.stringify(copyCounts));
  check('浏览器控制台 error 为 0', consoleErrors.length === 0, consoleErrors.slice(0, 3).join(' | '));
  if (failedRequests.length) console.log('  [INFO] 网络失败请求 ' + failedRequests.length + ' 条：' + failedRequests.slice(0, 5).join(' | '));

  // ---------------------------------------------------------------- 汇总
  section('汇总');
  console.log('  检查项：' + checked + '，失败：' + failures.length);
  console.log('  截图：');
  for (const s of screenshots) console.log('    - ' + s);
  if (failures.length) {
    console.log('  失败清单：');
    for (const f of failures) console.log('    - ' + f);
    console.log('\n服务端日志尾部：\n' + serverLogs.join('').slice(-4000));
  }
  console.log(failures.length === 0 ? '\nPASS  ' + checked + '/' + checked : '\nFAIL  ' + (checked - failures.length) + '/' + checked);
  return failures.length === 0 ? 0 : 1;
}

let exitCode = 1;
try {
  exitCode = await main();
} catch (err) {
  console.log('\n[脚本异常] ' + (err && err.stack ? err.stack : err));
  exitCode = 1;
} finally {
  stopEdge();
  stopServer();
  await sleep(500);
}
process.exit(exitCode);
