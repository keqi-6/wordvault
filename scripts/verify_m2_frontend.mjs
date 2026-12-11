#!/usr/bin/env node
// 词穹 WordVault —— M2「刷题前端」验收脚本（headless Edge + CDP + HTTP）
//
// 动线：首页 → 顶栏「刷题」→ 试卷库（2026-06-1）→ 练习页（选词填空选词）
//        → 800ms 自动保存 → 刷新后重进确认答案恢复 → 看答案/解析 → 交卷 → 结果页。
//
// 安全边界：
//   - 用户库只用副本 %TEMP%\wv-m2f\wordvault.db；真实 data/wordvault.db 前后 sha256 必须不变；
//   - 题库 data/exam.db 由后端以只读方式打开；
//   - 截图/临时文件只写 %TEMP%\wv-m2f\；
//   - 后端 8791、CDP 9337，结束后都杀掉。
//
// 运行：node scripts/verify_m2_frontend.mjs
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
const TMP = path.join(process.env.TEMP || os.tmpdir(), 'wv-m2f');
const USER_DB = path.join(TMP, 'wordvault.db');
const PORT = Number(process.env.WORDVAULT_VERIFY_PORT || 8791);
const CDP_PORT = Number(process.env.WORDVAULT_VERIFY_CDP_PORT || 9337);
const BASE = `http://127.0.0.1:${PORT}`;
const EDGE = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const PAPER = '2026-06-1'; // 用来走 UI（完整七题型）
const API_PAPER = '2026-06-2'; // 用来跑 API 契约（避免污染 UI 会话）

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
const clip = (s, n = 220) => String(s == null ? '' : s).slice(0, n).replace(/\s+/g, ' ');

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
let edgeProfile = '';

function startEdge() {
  edgeProfile = path.join(TMP, 'edge-profile-' + Date.now());
  edge = spawn(EDGE, [
    '--headless=new', '--no-sandbox', '--hide-scrollbars', '--window-size=1600,900',
    '--use-angle=default',
    '--remote-debugging-port=' + CDP_PORT,
    '--user-data-dir=' + edgeProfile,
    'about:blank',
  ], { stdio: 'ignore' });
  edge.on('exit', (code) => {
    if (code !== 0 && code != null) console.log('  [edge exit ' + code + ']');
  });
}
function stopEdge() {
  if (ws) { try { ws.close(); } catch { /* ignore */ } ws = null; }
  if (edge) { try { edge.kill(); } catch { /* ignore */ } edge = null; }
}
async function firstTarget() {
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch('http://127.0.0.1:' + CDP_PORT + '/json/list');
      const list = await r.json();
      const page = list.find((t) => t.type === 'page');
      if (page) return page;
    } catch { /* 还没起来 */ }
    await sleep(300);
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
}

async function evalJs(expression) {
  const r = await send('Runtime.evaluate', {
    expression, returnByValue: true, awaitPromise: true, userGesture: true,
  });
  if (r.error) throw new Error('CDP evaluate 失败: ' + JSON.stringify(r.error));
  if (r.result && r.result.exceptionDetails) {
    throw new Error('页面脚本异常: ' + clip(r.result.exceptionDetails.text || JSON.stringify(r.result.exceptionDetails)));
  }
  return r.result && r.result.result ? r.result.result.value : undefined;
}

/** 轮询直到 trueExpr 为真 */
async function waitFor(trueExpr, label, timeoutMs = 10000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const ok = await evalJs(`(() => { try { return !!(${trueExpr}); } catch (e) { return false; } })()`);
    if (ok) return true;
    await sleep(120);
  }
  throw new Error('等待超时: ' + label);
}
async function clickSel(sel) {
  const r = await evalJs(
    '(() => { const el = document.querySelector(' + JSON.stringify(sel) + '); ' +
    'if (!el) return "missing"; el.click(); return "ok"; })()',
  );
  if (r !== 'ok') throw new Error('点击失败，找不到 ' + sel);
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
  await sleep(350);
  const r = await send('Page.captureScreenshot', { format: 'png' });
  const file = path.join(TMP, name);
  fs.writeFileSync(file, Buffer.from(r.result.data, 'base64'));
  screenshots.push(file);
  console.log('  [SHOT] ' + file + ' (' + Math.round(fs.statSync(file).size / 1024) + ' KB)');
}

// ------------------------------------------------------------------ 主流程
async function main() {
  fs.mkdirSync(TMP, { recursive: true });

  // ---------------------------------------------------------------- 0) 前置
  section('0. 前置检查与副本库');
  for (const [name, p] of [['真实用户库', REAL_USER_DB], ['题库 exam.db', REAL_EXAM_DB], ['前端构建', path.join(WEB_DIST, 'index.html')], ['Edge', EDGE]]) {
    check('存在 ' + name, fs.existsSync(p), p);
  }
  if (failures.length) throw new Error('前置文件缺失，终止');

  // 清掉旧副本/旧 WAL，复制真实库（绝不写真实库）
  for (const f of [USER_DB, USER_DB + '-wal', USER_DB + '-shm']) {
    try { fs.rmSync(f, { force: true }); } catch { /* ignore */ }
  }
  fs.copyFileSync(REAL_USER_DB, USER_DB);
  const realBefore = {
    sha: crypto.createHash('sha256').update(fs.readFileSync(REAL_USER_DB)).digest('hex'),
    size: fs.statSync(REAL_USER_DB).size,
    mtime: fs.statSync(REAL_USER_DB).mtimeMs,
  };
  check('用户库已复制到 %TEMP%\\wv-m2f', fs.existsSync(USER_DB), Math.round(fs.statSync(USER_DB).size / 1024 / 1024) + ' MB');

  // ---------------------------------------------------------------- 1) 启动后端
  section('1. 启动后端（副本库 + 只读 exam.db，端口 ' + PORT + '）');
  startServer();
  const health = await waitForHealth();
  check('后端 /api/health 就绪', health && health.ok === true);
  check('题库 examDb 状态 ok（76 套）', !!(health && health.examDb && health.examDb.status === 'ok' && health.examDb.papers === 76),
    health && health.examDb ? 'papers=' + health.examDb.papers : '');
  check('服务端数据库指向副本', String(health && health.db || '').toLowerCase().includes('wv-m2f'), clip(health && health.db));

  // ---------------------------------------------------------------- 2) API 契约
  section('2. API 契约（试卷库 / 会话 / PUT / reveal / 交卷 / 结果）');
  const papers = await GET('/api/exam/papers');
  check('GET /api/exam/papers 200', papers.status === 200);
  const paperList = (papers.json && papers.json.papers) || [];
  check('试卷 76 套且按时间倒序', paperList.length === 76 && paperList[0].paper_key === '2026-06-3',
    paperList.length + ' 套，首套 ' + (paperList[0] && paperList[0].paper_key));
  const target = paperList.find((p) => p.paper_key === PAPER);
  check('2026-06-1 在列表中且为完整卷', !!target && target.completeness === 'full' && target.total_questions === 57,
    target ? 'completeness=' + target.completeness + ' total=' + target.total_questions : 'missing');

  const created = await POST('/api/practice/sessions', { paper_key: API_PAPER, mode: 'full' });
  check('POST /api/practice/sessions 建会话', created.status === 201 && !!created.json && created.json.session_id > 0,
    'status=' + created.status + ' id=' + (created.json && created.json.session_id));
  const apiSid = created.json.session_id;
  const apiView = await GET('/api/practice/sessions/' + apiSid);
  check('GET /api/practice/sessions/:id 200', apiView.status === 200);
  check('会话含 57 题 / 7 题型且题面不含答案', apiView.json && apiView.json.questions.length === 57 &&
    apiView.json.sections.length === 7 && !('answer' in apiView.json.questions[0]),
    'questions=' + (apiView.json && apiView.json.questions.length));
  const apiCloze = apiView.json.questions.find((q) => q.section === 'cloze');
  const saveRes = await PUT('/api/practice/sessions/' + apiSid, {
    answers: { [apiCloze.uid]: 'J' }, current_uid: apiCloze.uid, elapsed_sec: 5,
    state_revision: apiView.json.session.state_revision,
  });
  check('PUT /api/practice/sessions/:id 自动保存', saveRes.status === 200 && saveRes.json && saveRes.json.ok === true,
    'status=' + saveRes.status + ' rev=' + (saveRes.json && saveRes.json.state_revision));
  const apiView2 = await GET('/api/practice/sessions/' + apiSid);
  check('PUT 后 GET 能读回答案与用时', apiView2.json.session.answers[apiCloze.uid] === 'J' && apiView2.json.session.elapsed_sec === 5,
    JSON.stringify(apiView2.json.session.answers));
  const apiReveal = await POST('/api/practice/sessions/' + apiSid + '/reveal', { uid: apiCloze.uid });
  check('POST reveal 返回答案+解析+provenance', apiReveal.status === 200 &&
    /^[A-O]$/.test(String(apiReveal.json.answer || '')) &&
    !!apiReveal.json.analysis_text && !!apiReveal.json.answer_provenance,
    'answer=' + (apiReveal.json && apiReveal.json.answer) + ' prov=' + (apiReveal.json && apiReveal.json.answer_provenance));
  const apiSubmit = await POST('/api/practice/sessions/' + apiSid + '/submit', {});
  check('POST submit 判分（客观题 55 题全部有结论，写作/翻译不评分）', apiSubmit.status === 200 &&
    apiSubmit.json.correct + apiSubmit.json.wrong + apiSubmit.json.unanswered === 55 &&
    apiSubmit.json.no_key === 0 && apiSubmit.json.correct + apiSubmit.json.wrong === 1,
    apiSubmit.json ? '对 ' + apiSubmit.json.correct + ' 错 ' + apiSubmit.json.wrong + ' 未答 ' + apiSubmit.json.unanswered + ' 缺答案 ' + apiSubmit.json.no_key : '');
  const apiResult = await GET('/api/practice/sessions/' + apiSid + '/result');
  check('GET result 与交卷一致、写作/翻译不评分', apiResult.status === 200 &&
    Object.keys(apiResult.json.detail).length === 57 &&
    apiResult.json.detail[apiCloze.uid].revealed === true &&
    Object.values(apiResult.json.detail).some((d) => d.kind === 'subjective') &&
    /非官方/.test(apiResult.json.note || ''),
    'acc=' + (apiResult.json && apiResult.json.accuracy));
  const hist1 = await GET('/api/practice/history?limit=10');
  check('GET /api/practice/history 有记录', hist1.status === 200 && hist1.json.history.length >= 1,
    'count=' + (hist1.json && hist1.json.count));

  // ---------------------------------------------------------------- 3) 浏览器
  section('3. headless Edge 动线（首页 → 刷题 → 2026-06-1 → 答题 → 刷新恢复 → reveal → 交卷）');
  startEdge();
  await connectCdp();
  await send('Page.navigate', { url: BASE + '/' });
  await waitFor('document.querySelector(".topbar")', '首页顶栏', 30000);
  await waitFor('document.querySelector("[data-view=practice]")', '刷题入口', 20000);
  check('首页已渲染（顶栏 + 星空视图）', await evalJs('!!document.querySelector(".sky-view")'));

  await clickSel('[data-view="practice"]');
  await waitFor('document.querySelector("[data-testid=practice-library]")', '试卷库面板', 20000);
  await waitFor('document.querySelector("[data-paper-key=\'2026-06-1\']")', '试卷库数据（2026-06-1 行）', 20000);
  await sleep(300);
  const libraryText = await bodyText();
  check('试卷库显示 2026-06-1 与完整度/题量', /2026 年 6 月 · 第 1 套/.test(libraryText) &&
    /2026-06-1/.test(libraryText) && /57 题/.test(libraryText) && /完整/.test(libraryText));
  check('试卷库显示历史交卷（2026-06-2）', /2026-06-2/.test(libraryText) && /查看结果/.test(libraryText));
  await shot('m2f-library.png');

  await clickSel('[data-paper-key="' + PAPER + '"]');
  await waitFor('document.querySelector("[data-testid=practice-view]")', '练习页', 20000);
  const sessionId = await evalJs('Number(document.querySelector("[data-testid=practice-view]").dataset.sessionId)');
  check('练习页带会话 id 且题型 tab 为 7 个',
    Number.isInteger(sessionId) && sessionId > 0 &&
    (await evalJs('document.querySelectorAll("[data-testid=section-tabs] .ptab").length')) === 7,
    'session=' + sessionId);
  check('练习页有计时/保存状态/已答计数/交卷按钮',
    (await evalJs('!!document.querySelector("[data-testid=timer]")')) &&
    (await evalJs('!!document.querySelector("[data-testid=save-state]")')) &&
    /已答 0\/57/.test(await selText('[data-testid=session-progress]') || '') &&
    (await evalJs('!!document.querySelector("[data-testid=submit-btn]")')));
  await shot('m2f-practice.png');

  // 切到选词填空：材料显示 __(26)__ 挖空与 A–O 词库
  await clickSel('[data-tab="cloze"]');
  await waitFor('document.querySelector("[data-testid=material-title], .cloze-passage")', '选词填空材料');
  const clozeText = await selText('[data-testid=practice-material]');
  check('选词填空材料含 passage 挖空与 A–O 词库', /__\(26\)__/.test(clozeText || '') && /notwithstanding/i.test(clozeText || ''));
  check('选词填空当前题提供 A–O 词库按钮（10 空共用）',
    (await evalJs('document.querySelectorAll("[data-testid=cloze-wordbank] [data-choice]").length')) === 15);

  // 答 1 道 cloze：点词库 J
  await clickSel('[data-testid=cloze-wordbank] [data-choice="J"]');
  await waitFor('document.querySelector(".cloze-blank.answered")', '材料挖空回填');
  await waitFor('document.querySelector("[data-testid=save-state]") && /已保存/.test(document.querySelector("[data-testid=save-state]").innerText)', '自动保存完成', 8000);
  check('答题后 800ms 防抖 PUT 自动保存', true, clip(await selText('[data-testid=save-state]')));
  const progress1 = await selText('[data-testid=session-progress]');
  check('已答计数变为 1/57', /已答 1\/57/.test(progress1 || ''), clip(progress1));
  check('材料挖空显示所选字母 J', (await selText('.cloze-blank.answered')) === 'J');
  await shot('m2f-cloze-answered.png');

  // 后端核对：答案/用时已落盘
  const sessionAfterSave = await GET('/api/practice/sessions/' + sessionId);
  const savedUid = Object.keys(sessionAfterSave.json.session.answers)[0];
  check('GET 会话确认答案已由前端自动保存', !!savedUid && sessionAfterSave.json.session.answers[savedUid] === 'J' &&
    sessionAfterSave.json.session.elapsed_sec >= 1,
    'uid=' + savedUid + ' answers=' + JSON.stringify(sessionAfterSave.json.session.answers) +
    ' elapsed=' + sessionAfterSave.json.session.elapsed_sec);

  // 刷新/重开页面：PracticeView 重置回试卷库，再进同一套卷应走 POST resumed。
  // 先埋旧文档标记，避免 Page.reload 后 waitFor 撞上旧 DOM（reload 是异步的）。
  const revBeforeReload = (await GET('/api/practice/sessions/' + sessionId)).json.session.state_revision;
  await evalJs('window.__wvM2fMarker = 1');
  await send('Page.reload');
  await waitFor(
    '!window.__wvM2fMarker && document.readyState === "complete" && !!document.querySelector("[data-view=practice]")',
    '刷新后首页',
    30000,
  );
  await clickSel('[data-view="practice"]');
  await waitFor('document.querySelector("[data-testid=practice-library]")', '刷新后试卷库', 20000);
  await waitFor('document.querySelector("[data-paper-key=\'2026-06-1\']")', '刷新后试卷库数据', 20000);
  await clickSel('[data-paper-key="' + PAPER + '"]');
  await waitFor('document.querySelector("[data-testid=practice-view]")', '重进练习页', 20000);
  const restoredSid = await evalJs('Number(document.querySelector("[data-testid=practice-view]").dataset.sessionId)');
  const restoredProgress = await selText('[data-testid=session-progress]');
  check('刷新重进恢复同一会话且答案恢复（已答 1/57）',
    restoredSid === sessionId && /已答 1\/57/.test(restoredProgress || ''),
    'session=' + restoredSid + ' progress=' + clip(restoredProgress));
  const revAfterReload = (await GET('/api/practice/sessions/' + sessionId)).json.session.state_revision;
  check('刷新时 beforeunload keepalive PUT 已落盘（state_revision 增加）', revAfterReload > revBeforeReload,
    revBeforeReload + ' → ' + revAfterReload);
  await clickSel('[data-tab="cloze"]');
  await waitFor('document.querySelector(".cloze-blank.answered")', '恢复后材料回填');
  check('恢复后材料挖空仍显示 J', (await selText('.cloze-blank.answered')) === 'J');
  await shot('m2f-restored.png');

  // 各题型材料/作答形态
  await clickSel('[data-tab="matching"]');
  await waitFor('document.querySelector("[data-testid=matching-letters]")', '长篇匹配段落字母按钮');
  const letterCount = await evalJs('document.querySelectorAll("[data-testid=matching-letters] [data-choice]").length');
  const paraCount = await evalJs('document.querySelectorAll(".para-row").length');
  check('长篇匹配：材料段落 + 段落字母按钮（A–O）', letterCount >= 10 && paraCount === letterCount,
    '段落 ' + paraCount + ' / 字母 ' + letterCount);

  await clickSel('[data-tab="reading1"]');
  await waitFor('document.querySelector(".reading-passage")', '仔细阅读材料');
  const readingLen = await evalJs('document.querySelector(".reading-passage").innerText.length');
  check('仔细阅读 1 显示 passage', readingLen > 500, readingLen + ' 字符');

  await clickSel('[data-tab="writing"]');
  await waitFor('document.querySelector("[data-testid=essay-input]")', '写作 textarea');
  const writingMaterial = await selText('[data-testid=practice-material]');
  check('写作：题面 + textarea，提交前不泄露范文',
    /trend of Urbanization/.test(writingMaterial || '') &&
    !/concrete forests expand/.test(writingMaterial || ''),
    clip(writingMaterial, 120));

  await clickSel('[data-tab="translation"]');
  await waitFor('document.querySelector("[data-testid=essay-input]")', '翻译 textarea');
  const transMaterial = await selText('[data-testid=practice-material]');
  check('翻译：题面 + textarea，提交前不泄露参考译文',
    /科技进步/.test(transMaterial || '') &&
    !/Advances in science and technology/.test(transMaterial || ''));

  // 看答案/解析
  await clickSel('[data-tab="cloze"]');
  await waitFor('document.querySelector("[data-testid=reveal-btn]")', '选词填空当前题');
  await clickSel('[data-testid=reveal-btn]');
  await waitFor('document.querySelector("[data-testid=reveal-box]")', '解析面板', 8000);
  const revealText = await selText('[data-testid=reveal-box]');
  check('看答案显示参考答案与解析', /参考答案/.test(revealText || '') && (revealText || '').length > 120, clip(revealText));
  check('解析标注非官方参考答案 + provenance', /非官方参考答案/.test(revealText || '') && /third_party_pdf/.test(revealText || ''));
  const revealedUid = await evalJs('document.querySelector(".question-card").dataset.currentUid');
  check('看答案后当前题标记 revealed（已看答案）',
    /已看答案/.test(await selText('.question-card .q-head') || '') && !!revealedUid, 'uid=' + revealedUid);
  await shot('m2f-reveal.png');

  // 409 乐观并发：外部 PUT 先把 revision 推高，UI 再用旧 revision 保存 → 冲突后以服务端为准
  const beforeConflict = await GET('/api/practice/sessions/' + sessionId);
  const bump = await PUT('/api/practice/sessions/' + sessionId, {
    answers: beforeConflict.json.session.answers,
    current_uid: beforeConflict.json.session.current_uid,
    elapsed_sec: 60,
    state_revision: beforeConflict.json.session.state_revision,
  });
  check('测试前置：外部 PUT 推高 revision', bump.status === 200 && bump.json.ok === true,
    'rev=' + (bump.json && bump.json.state_revision));
  await clickSel('[data-testid=cloze-wordbank] [data-choice="K"]');
  await waitFor(
    '(() => { const el = document.querySelector("[data-testid=conflict-msg]"); return !!(el && /已在别处更新/.test(el.innerText)); })()',
    '409 冲突提示',
    10000,
  );
  check('409 冲突：提示「已在别处更新」并按服务端状态恢复', true, clip(await selText('[data-testid=conflict-msg]')));
  await waitFor('document.querySelector("[data-testid=save-state]") && /已保存/.test(document.querySelector("[data-testid=save-state]").innerText)', '冲突后重新保存', 8000);
  check('冲突后 UI 采用服务端答案（仍已答 1/57、挖空 J）',
    /已答 1\/57/.test(await selText('[data-testid=session-progress]') || '') &&
    (await selText('.cloze-blank.answered')) === 'J');

  // 听力材料：2026-06-1 有音频 → audio 控件；无音频卷应禁用
  await clickSel('[data-tab="listening"]');
  await waitFor('document.querySelector("[data-testid=practice-audio]")', '听力 audio 控件');
  const audioSrc = await evalJs('document.querySelector("[data-testid=practice-audio]").getAttribute("src")');
  check('听力 audio src 指向 /api/exam/audio/2026-06-1', /\/api\/exam\/audio\/2026-06-1/.test(audioSrc || ''), clip(audioSrc));
  check('听力 groups 文本可折叠', (await evalJs('document.querySelectorAll(".listen-group").length')) === 7,
    (await evalJs('document.querySelectorAll(".listen-group").length')) + ' 组');

  // 交卷：确认弹窗 → 结果页
  const answeredBeforeSubmit = await selText('[data-testid=session-progress]');
  await clickSel('[data-testid=submit-btn]');
  await waitFor('document.querySelector("[data-testid=submit-confirm-overlay]")', '交卷确认弹窗');
  const confirmText = await selText('[data-testid=submit-confirm-overlay]');
  check('交卷确认弹窗显示已答/未答/用时', /已答 1\/57/.test(confirmText || '') && /未答/.test(confirmText || '') && /用时/.test(confirmText || ''),
    clip(confirmText) + ' ｜ 交卷前：' + clip(answeredBeforeSubmit));
  await shot('m2f-confirm.png');
  await clickSel('[data-testid=submit-confirm]');
  await waitFor('document.querySelector("[data-testid=practice-result]")', '结果页', 20000);
  await waitFor('document.querySelector("[data-testid=accuracy]")', '正确率环');
  const resultText = await bodyText();
  const accuracy = await evalJs('Number(document.querySelector("[data-testid=accuracy]").dataset.accuracy)');
  check('结果页显示正确率环/正确·错误·未答/无答案', Number.isFinite(accuracy) &&
    /正确率/.test(resultText) && /正确/.test(resultText) && /错误/.test(resultText) &&
    /未答/.test(resultText) && /无答案/.test(resultText),
    'accuracy=' + accuracy + '%');
  check('结果页有分题型条', (await evalJs('document.querySelectorAll(".secbar").length')) >= 6);
  check('分题型条中写作/翻译标注不评分（各 1 题）', /不评分 · 1 题/.test(resultText));
  check('结果页逐题结果 57 条', (await evalJs('document.querySelectorAll(".res-row").length')) === 57);
  check('结果页显示「已看答案」标记', /已看答案/.test(resultText));
  check('结果页标注非官方参考答案与写作/翻译不评分',
    /非官方参考答案/.test(resultText) && /不评分/.test(resultText) &&
    /参考范文/.test(resultText) && /参考译文/.test(resultText));
  check('结果页按钮：再练一次 / 返回试卷库 / 去星空',
    /再练一次/.test(resultText) && /返回试卷库/.test(resultText) && /去星空/.test(resultText));
  await shot('m2f-result.png');

  // 「再练一次」= 对同一套卷新建会话（已交卷会话不会被复用）
  const clickedRetry = await evalJs(
    '(() => { const b = [...document.querySelectorAll("button")].find((x) => x.textContent.trim() === "再练一次"); ' +
    'if (!b) return "missing"; b.click(); return "ok"; })()',
  );
  await waitFor('document.querySelector("[data-testid=practice-view]")', '再练一次后的练习页', 20000);
  const retrySid = await evalJs('Number(document.querySelector("[data-testid=practice-view]").dataset.sessionId)');
  const retryProgress = await selText('[data-testid=session-progress]');
  check('再练一次：新建会话且清空作答（0/57）',
    clickedRetry === 'ok' && Number.isInteger(retrySid) && retrySid !== sessionId && /已答 0\/57/.test(retryProgress || ''),
    '新 session=' + retrySid + ' progress=' + clip(retryProgress));

  // 历史 → 查看结果：从试卷库点历史行应直接打开该已交卷会话的结果页
  await evalJs('document.querySelector(".ph-left .btn").click()'); // ← 试卷库
  await waitFor('document.querySelector("[data-testid=practice-library]")', '回到试卷库');
  await waitFor('document.querySelectorAll("[data-history-id]").length > 0', '历史列表');
  await evalJs(
    '(() => { const row = [...document.querySelectorAll("[data-history-id]")]' +
    '.find((r) => r.textContent.includes("2026-06-1")); if (!row) return "missing"; row.click(); return "ok"; })()',
  );
  await waitFor('document.querySelector("[data-testid=practice-result]")', '历史结果页', 20000);
  check('历史记录可打开结果页', /交卷结果/.test(await bodyText()), 'history → result');

  // ---------------------------------------------------------------- 4) 交卷后 API 核对
  section('4. 交卷后 API 核对（GET session / GET result）');
  const finalSession = await GET('/api/practice/sessions/' + sessionId);
  check('交卷后 GET 会话 submitted_at 非空', finalSession.status === 200 && !!finalSession.json.session.submitted_at);
  const finalResult = await GET('/api/practice/sessions/' + sessionId + '/result');
  const detail = finalResult.json && finalResult.json.detail ? finalResult.json.detail : {};
  const kinds = Object.values(detail).reduce((acc, d) => { acc[d.kind] = (acc[d.kind] || 0) + 1; return acc; }, {});
  check('交卷后 GET result 与页面一致（57 题、含主观题）',
    finalResult.status === 200 && Object.keys(detail).length === 57 && kinds.subjective === 2 &&
    kinds.objective + kinds.subjective + (kinds.no_key || 0) === 57,
    'objective=' + (kinds.objective || 0) + ' subjective=' + (kinds.subjective || 0));
  check('结果 accuracy = correct/(correct+wrong)', finalResult.json.correct + finalResult.json.wrong === 0
    ? finalResult.json.accuracy === 0
    : Math.abs(finalResult.json.accuracy - finalResult.json.correct / (finalResult.json.correct + finalResult.json.wrong)) < 1e-9,
    'correct=' + finalResult.json.correct + ' wrong=' + finalResult.json.wrong + ' acc=' + finalResult.json.accuracy);
  check('已看答案的题在结果中标 revealed（看答案不算掌握）',
    !!detail[revealedUid] && detail[revealedUid].revealed === true, 'revealed uid=' + revealedUid);
  const hist2 = await GET('/api/practice/history?limit=10');
  check('结果写入历史（含 2026-06-1）', hist2.json.history.some((h) => h.paper_key === PAPER),
    'count=' + hist2.json.count);

  // ---------------------------------------------------------------- 5) 库边界
  section('5. 库边界（真实库未写 / 副本有会话 / 控制台 0 错误）');
  stopServer();
  await sleep(400);
  const realAfter = {
    sha: crypto.createHash('sha256').update(fs.readFileSync(REAL_USER_DB)).digest('hex'),
    size: fs.statSync(REAL_USER_DB).size,
    mtime: fs.statSync(REAL_USER_DB).mtimeMs,
  };
  check('真实 data/wordvault.db 未被写（sha256/大小/mtime 不变）',
    realAfter.sha === realBefore.sha && realAfter.size === realBefore.size && realAfter.mtime === realBefore.mtime,
    realAfter.sha.slice(0, 12) + '…');

  const copyDb = new DatabaseSync(USER_DB);
  const sessions = copyDb.prepare('SELECT COUNT(*) AS c FROM practice_sessions').get().c;
  const submitted = copyDb.prepare('SELECT COUNT(*) AS c FROM practice_sessions WHERE submitted_at IS NOT NULL').get().c;
  const wrong = copyDb.prepare('SELECT COUNT(*) AS c FROM wrong_book').get().c;
  copyDb.close();
  check('副本库写入了练习会话（≥2 个，其中 ≥2 个已交卷）', sessions >= 2 && submitted >= 2,
    'sessions=' + sessions + ' submitted=' + submitted + ' wrong_book=' + wrong);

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
  // 等待子进程退出，避免 Windows 上句柄占用导致下次复制失败
  await sleep(500);
}
process.exit(exitCode);
