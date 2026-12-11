#!/usr/bin/env node
// 词穹 WordVault —— M4「前端」验收（task-8 复习解析/关系提示 + task-10 星空标记/词条错题/加入复习）
//
// 覆盖：
//   0) 真实库复制到 %TEMP%\wv-m4f\wordvault.db（不写真实 data/wordvault.db），后端只用副本（8795），
//      真题库 data/exam.db 只读；测试全程只写 %TEMP%。
//   1) 造数据：副本里挑一个「有词素解析 + 有 morphology 关系」的 lit 词并把 due 提前（保证复习队列第一条），
//      用一套卷的 cloze 题型全部答错交卷 → wrong_book 里带 word_id 的错题（cloze 答案词），
//      再用 reading1 全部答错 → 带 word_id=null 的错题（验证「只覆盖 cloze 答案词」的说明）。
//      对某个错词 POST /api/review/add（模板要求的造数据），并核对只改 due_at。
//   2) headless Edge（CDP）：
//      首页 → TopBar「标记」切到期 → HUD/TopBar 计数 + 截图；切错词 → 计数 + 截图（断言没有重新请求 /api/sky）；
//      复习 → 第一条词全部答错 → 每题显示解析、结算后显示 round 的 hints（关系提示 chip）→ 截图；
//      点 hint chip → 回星空定位关系词；再开复习答对一题 → 正确反馈也有解析；
//      搜索错词 → 词条面板「真题错题」→ 点「加入复习」toast 已加入复习（due=now）→ 截图。
//   3) 回归/边界：26,608 星全量渲染、顶栏不折行、控制台 error 0、真实库 sha256 不变、副本库错题落库。
//
// 运行：node scripts/verify_m4_frontend.mjs
// 前置：web/dist 已构建（npm --prefix web run build）
// 退出码：0 = 全部 PASS；1 = 有 FAIL / 异常。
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
const TMP = path.join(process.env.TEMP || os.tmpdir(), 'wv-m4f');
const USER_DB = path.join(TMP, 'wordvault.db');
const PORT = Number(process.env.WORDVAULT_VERIFY_PORT || 8795);
const CDP_PORT = Number(process.env.WORDVAULT_VERIFY_CDP_PORT || 9341);
const BASE = 'http://127.0.0.1:' + PORT;
const EDGE = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const PAPER = '2026-06-1';
const EARLY_DUE = '1990-01-01T00:00:00Z';

let checked = 0;
const failures = [];
const screenshots = [];
const consoleErrors = [];
const failedRequests = [];
const requests = [];
const serverLogs = [];

function check(name, cond, detail = '') {
  checked += 1;
  if (cond) console.log(`  [PASS] ${name}${detail ? `  (${detail})` : ''}`);
  else {
    console.log(`  [FAIL] ${name}${detail ? `  (${detail})` : ''}`);
    failures.push(name + (detail ? ' :: ' + detail : ''));
  }
}
function section(title) {
  console.log(`\n[${title}]`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clip = (s, n = 220) => String(s == null ? '' : s).replace(/\s+/g, ' ').slice(0, n);
const sha256 = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const sameIso = (a, b, tol = 180000) => Number.isFinite(Date.parse(a)) && Math.abs(Date.parse(a) - Date.parse(b)) <= tol;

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

// ------------------------------------------------------------------ 后端
let server = null;
function startServer() {
  const out = fs.openSync(path.join(TMP, 'server.log'), 'w');
  server = spawn(process.execPath, [path.join(ROOT, 'server', 'src', 'index.js')], {
    cwd: ROOT,
    env: { ...process.env, WORDVAULT_DB: USER_DB, PORT: String(PORT), HOST: '127.0.0.1', WORDVAULT_EXAM_DB: REAL_EXAM_DB },
    stdio: ['ignore', out, out],
  });
  fs.closeSync(out);
}
async function waitForHealth(timeoutMs = 30000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try {
      const r = await fetch(BASE + '/api/health');
      if (r.ok) return await r.json();
    } catch { /* 还没起来 */ }
    await sleep(200);
  }
  return null;
}
function stopServer() {
  if (!server) return;
  try { server.kill(); } catch { /* ignore */ }
  server = null;
}
function serverLogTail() {
  try {
    return fs.readFileSync(path.join(TMP, 'server.log'), 'utf8').split('\n').filter(Boolean).slice(-8).join(' | ');
  } catch { return '(无日志)'; }
}

// ------------------------------------------------------------------ Edge / CDP
let edge = null;
let ws = null;
let msgId = 0;
const pending = new Map();

function startEdge() {
  const profile = path.join(TMP, 'edge-profile-' + Date.now());
  edge = spawn(EDGE, [
    '--headless=new', '--no-sandbox', '--hide-scrollbars', '--window-size=1600,900',
    '--use-angle=default',
    '--remote-debugging-port=' + CDP_PORT,
    '--user-data-dir=' + profile,
    'about:blank',
  ], { stdio: 'ignore' });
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
    if (m.method === 'Network.requestWillBeSent') requests.push(m.params.request.url);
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
  const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, userGesture: true });
  if (r.error) throw new Error('CDP evaluate 失败: ' + JSON.stringify(r.error));
  const res = r.result;
  if (res && res.exceptionDetails) throw new Error('页面脚本异常: ' + clip(res.exceptionDetails.text || JSON.stringify(res.exceptionDetails)));
  return res && res.result ? res.result.value : undefined;
}
async function waitFor(trueExpr, label, timeoutMs = 12000) {
  const t0 = Date.now();
  let last = null;
  while (Date.now() - t0 < timeoutMs) {
    try {
      const ok = await evalJs(`(() => { try { return !!(${trueExpr}); } catch (e) { return false; } })()`);
      if (ok) return true;
    } catch (e) { last = e; }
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
  return evalJs('(() => { const el = document.querySelector(' + JSON.stringify(sel) + '); return el ? el.innerText : null; })()');
}
async function bodyText() {
  return evalJs('document.body.innerText');
}
async function setInputValue(sel, value) {
  return evalJs(`(() => {
    const el = document.querySelector(${JSON.stringify(sel)});
    if (!el) return 'missing';
    const proto = el instanceof HTMLTextAreaElement ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
    const desc = Object.getOwnPropertyDescriptor(proto, 'value');
    if (!desc || !desc.set) return 'no-setter';
    desc.set.call(el, ${JSON.stringify(value)});
    el.dispatchEvent(new Event('input', { bubbles: true }));
    return 'ok';
  })()`);
}
async function shot(name) {
  await sleep(420);
  const r = await send('Page.captureScreenshot', { format: 'png' });
  const file = path.join(TMP, name);
  fs.writeFileSync(file, Buffer.from(r.result.data, 'base64'));
  screenshots.push(file);
  console.log('  [SHOT] ' + file + ' (' + Math.round(fs.statSync(file).size / 1024) + ' KB)');
}

// 选项题：按正确/错误挑一个按钮点（options 每次请求都会洗牌，所以用"答案文本"判定，不靠位置）
async function clickReviewOption(mode, answer) {
  const want = mode === 'correct' ? 'isAnswer' : '!isAnswer';
  return evalJs(`(() => {
    const btns = [...document.querySelectorAll('.options .option')];
    if (!btns.length) return { ok: false, why: 'no options' };
    const answer = ${JSON.stringify(answer)};
    const target = btns.find((b) => {
      const isAnswer = b.textContent.trim() === answer;
      return ${want};
    });
    if (!target) return { ok: false, why: 'no candidate', texts: btns.map((b) => b.textContent.trim()) };
    target.click();
    return { ok: true, clicked: target.textContent.trim() };
  })()`);
}

// ------------------------------------------------------------------ 词素/测试词（验收方独立实现，不用被测代码）
function normMorpheme(v) {
  return String(v == null ? '' : v).toLowerCase().replace(/[^a-z]/g, '');
}
function splitMorphemeField(v) {
  return String(v == null ? '' : v).split(/[,;/]+/).map(normMorpheme).filter(Boolean);
}
function loadMorphemes(con) {
  const map = { prefix: new Map(), root: new Map(), suffix: new Map() };
  for (const row of con.prepare('SELECT morpheme, kind FROM morphemes').all()) {
    const kind = String(row.kind || '');
    if (!map[kind]) continue;
    const key = normMorpheme(row.morpheme);
    if (!key) continue;
    if (!map[kind].has(key)) map[kind].set(key, []);
    map[kind].get(key).push(String(row.morpheme || ''));
  }
  return map;
}
function morphemeHits(row, morphemes) {
  const out = [];
  for (const kind of ['prefix', 'root', 'suffix']) {
    for (const part of splitMorphemeField(row[kind])) {
      const hits = morphemes[kind].get(part);
      if (hits) for (const h of hits) out.push({ kind, morpheme: h });
    }
  }
  return out;
}

// ------------------------------------------------------------------ 主流程
async function main() {
  fs.rmSync(TMP, { recursive: true, force: true });
  fs.mkdirSync(TMP, { recursive: true });

  section('0. 前置检查');
  for (const [name, p] of [
    ['真实用户库', REAL_USER_DB], ['题库 exam.db', REAL_EXAM_DB],
    ['前端构建 web/dist/index.html', path.join(WEB_DIST, 'index.html')], ['Edge', EDGE],
  ]) check('存在 ' + name, fs.existsSync(p), p);
  if (failures.length) throw new Error('前置文件缺失，终止');

  const realBefore = { sha: sha256(REAL_USER_DB), size: fs.statSync(REAL_USER_DB).size, mtime: fs.statSync(REAL_USER_DB).mtimeMs };
  const examBefore = sha256(REAL_EXAM_DB);
  fs.copyFileSync(REAL_USER_DB, USER_DB);
  for (const suffix of ['-wal', '-shm']) {
    const f = USER_DB + suffix;
    if (fs.existsSync(f)) fs.rmSync(f);
  }
  check('用户库已复制到 %TEMP%\\wv-m4f\\wordvault.db', fs.existsSync(USER_DB),
    Math.round(fs.statSync(USER_DB).size / 1024 / 1024) + ' MB');

  // ---------------------------------------------------------------- 1) 副本里挑复习测试词并提前 due（服务启动前）
  section('1. 挑选复习测试词（有词素解析 + 有 morphology 关系）并提前 due');
  let target = null;
  {
    const con = new DatabaseSync(USER_DB);
    con.exec('PRAGMA journal_mode = WAL');
    con.exec('PRAGMA busy_timeout = 5000');
    const morphemes = loadMorphemes(con);
    const rows = con.prepare("SELECT * FROM words WHERE lit = 1 AND translation != '' ORDER BY id").all();
    for (const row of rows) {
      const hits = morphemeHits(row, morphemes).filter((h) => h.kind === 'prefix' || h.kind === 'root');
      if (!hits.length) continue;
      const rels = con.prepare(
        "SELECT w.lemma, w.translation, r.kind FROM relations r JOIN words w ON w.id = r.dst_id " +
        "WHERE r.src_id = ? AND r.layer = 'morphology' AND w.translation != '' LIMIT 3",
      ).all(row.id);
      if (!rels.length) continue;
      target = { id: row.id, lemma: row.lemma, hits, rels };
      break;
    }
    if (!target) throw new Error('找不到「有词素 + 有 morphology 关系」的 lit 词');
    con.prepare(
      'UPDATE review_states SET level = 3, streak = 2, strength = 0.6, total_reviews = 0, total_correct = 0, ' +
      'pre_known = 0, mastering = 0, due_at = ?, last_review_at = NULL WHERE word_id = ?',
    ).run(EARLY_DUE, target.id);
    con.prepare('DELETE FROM error_stats WHERE word_id = ?').run(target.id);
    con.prepare('DELETE FROM review_logs WHERE word_id = ?').run(target.id);
    con.close();
  }
  console.log('  复习测试词: id=' + target.id + ' ' + target.lemma +
    '  词素=' + target.hits.map((h) => h.kind + ':' + h.morpheme).join(',') +
    '  关系=' + target.rels.map((r) => r.lemma).join(','));

  // ---------------------------------------------------------------- 2) 启动后端
  section('2. 启动后端（副本库 + 只读 exam.db，端口 ' + PORT + '）');
  startServer();
  const health = await waitForHealth();
  if (!health) throw new Error('后端未就绪；server.log: ' + serverLogTail());
  check('后端 /api/health 就绪且连的是副本库',
    health.ok === true && String(health.db || '').toLowerCase().includes('wv-m4f') && health.words > 0,
    'db=' + clip(health.db, 80) + ' words=' + health.words);
  check('题库 examDb 只读可用', !!(health.examDb && health.examDb.status === 'ok'),
    'status=' + (health.examDb && health.examDb.status) + ' papers=' + (health.examDb && health.examDb.papers));

  // ---------------------------------------------------------------- 3) API 造数据：真题错题
  section('3. API 造数据（cloze 全错 → 带 word_id 错题；reading1 全错 → 无 word_id 错题）');
  const paperRes = await GET('/api/exam/paper/' + PAPER);
  check('GET /api/exam/paper/' + PAPER + ' 200', paperRes.status === 200, 'status=' + paperRes.status);

  async function wrongSectionSession(sectionKey, wantWrong) {
    const created = await POST('/api/practice/sessions', { paper_key: PAPER, mode: 'section', section: sectionKey });
    if (created.status !== 201 && created.status !== 200) throw new Error('建会话失败 ' + created.status + ' ' + clip(created.text));
    const sid = created.json.session_id;
    const view = await GET('/api/practice/sessions/' + sid);
    const questions = (view.json.questions || []).filter((q) => q.section === sectionKey && (q.qtype === 'mcq' || q.qtype === 'blank' || q.qtype === 'match'));
    const answers = {};
    let n = 0;
    for (const q of questions) {
      if (n >= wantWrong) break;
      const rev = await POST('/api/practice/sessions/' + sid + '/reveal', { uid: q.uid });
      const correct = rev.json && rev.json.answer;
      const keys = (q.options || []).map((o) => o.key);
      let wrong = keys.find((k) => k !== correct);
      if (!wrong) wrong = correct === 'A' ? 'B' : 'A';
      answers[q.uid] = wrong;
      n += 1;
    }
    const save = await PUT('/api/practice/sessions/' + sid, {
      answers, current_uid: questions[0] ? questions[0].uid : null, elapsed_sec: 30,
      state_revision: view.json.session.state_revision,
    });
    if (save.status !== 200) throw new Error('保存答案失败 ' + save.status + ' ' + clip(save.text));
    const submit = await POST('/api/practice/sessions/' + sid + '/submit', {});
    if (submit.status !== 200) throw new Error('交卷失败 ' + submit.status + ' ' + clip(submit.text));
    return { sid, answered: n, result: submit.json };
  }

  const clozeRun = await wrongSectionSession('cloze', 10);
  check('cloze 题型交卷：答错 10 题', clozeRun.result.wrong === 10,
    'wrong=' + clozeRun.result.wrong + ' correct=' + clozeRun.result.correct + ' session=' + clozeRun.sid);
  const readingRun = await wrongSectionSession('reading1', 2);
  check('reading1 题型交卷：答错 2 题（用于无 word_id 错题）', readingRun.result.wrong === 2,
    'wrong=' + readingRun.result.wrong + ' session=' + readingRun.sid);

  const wrongOpenRes = await GET('/api/practice/wrong?only_unresolved=1');
  const wrongOpen = (wrongOpenRes.json && wrongOpenRes.json.wrong) || [];
  const mappedWrong = wrongOpen.filter((it) => typeof it.word_id === 'number' && it.word_id > 0);
  const unmappedWrong = wrongOpen.filter((it) => it.word_id == null);
  const wrongWordIdSet = [...new Set(mappedWrong.map((it) => it.word_id))];
  check('GET /api/practice/wrong?only_unresolved=1 共 12 条', wrongOpen.length === 12, 'count=' + wrongOpen.length);
  check('cloze 错题带回 word_id（至少 1 个词）', wrongWordIdSet.length >= 1, '词数=' + wrongWordIdSet.length + ' 带词错题=' + mappedWrong.length);
  check('reading1 错题 word_id=null（标记只覆盖 cloze 答案词的前提）', unmappedWrong.length === 2,
    'unmapped=' + unmappedWrong.map((it) => it.paper_key + '/' + it.section + '#' + it.q_no).join(','));

  // 错词 id → lemma（副本库只读连接；服务在 WAL 下可并发短读）
  let wrongWord = null;
  {
    const con = new DatabaseSync(USER_DB, { readOnly: true });
    const row = con.prepare('SELECT id, lemma FROM words WHERE id = ?').get(wrongWordIdSet[0]);
    if (row) wrongWord = { id: row.id, lemma: row.lemma };
    con.close();
  }
  check('错词映射到词库（词条面板可按 word_id 过滤）', !!wrongWord, wrongWord ? wrongWord.id + ' ' + wrongWord.lemma : '');
  const detailBefore = await GET('/api/word/' + encodeURIComponent(wrongWord.lemma));
  const reviewBeforeAdd = detailBefore.json && detailBefore.json.review;
  const addRes = await POST('/api/review/add', { word_ids: [wrongWord.id] });
  check('POST /api/review/add 200 且 added=1', addRes.status === 200 && addRes.json.added === 1,
    JSON.stringify(addRes.json && { added: addRes.json.added, missing: addRes.json.missing }));
  const detailAfterAdd = await GET('/api/word/' + encodeURIComponent(wrongWord.lemma));
  const reviewAfterAdd = detailAfterAdd.json && detailAfterAdd.json.review;
  check('review/add 只改 due_at（level/strength/streak 不变）',
    !!reviewAfterAdd && sameIso(reviewAfterAdd.due_at, new Date().toISOString()) &&
    reviewAfterAdd.level === reviewBeforeAdd.level && reviewAfterAdd.strength === reviewBeforeAdd.strength &&
    reviewAfterAdd.streak === reviewBeforeAdd.streak,
    JSON.stringify({ due: reviewAfterAdd && reviewAfterAdd.due_at, level: reviewAfterAdd && reviewAfterAdd.level, strength: reviewAfterAdd && reviewAfterAdd.strength }));

  // 复习队列：第一条必须是测试词，且 item 带 explanation
  const queueRes = await GET('/api/review/queue?size=20');
  const queue = queueRes.json || {};
  const queueWords = queue.words || [];
  check('复习队列第一条是测试词（due 提前生效）', queueWords[0] && queueWords[0].id === target.id,
    (queueWords[0] && queueWords[0].id + ' ' + queueWords[0].lemma) + ' / 期望 ' + target.id + ' ' + target.lemma);
  const targetItems = (queueWords[0] && queueWords[0].items || []).slice(0, 3);
  check('测试词 2–3 题', targetItems.length >= 2 && targetItems.length <= 3, 'items=' + targetItems.length);
  check('每个 item 都带 explanation（string）', targetItems.every((it) => typeof it.explanation === 'string'),
    targetItems.map((it) => it.item_type + ':' + (it.explanation ? '有' : '空')).join(','));
  const targetExplanation = targetItems.find((it) => it.explanation) ? targetItems.find((it) => it.explanation).explanation : '';
  check('测试词 explanation 非空且含中文（前缀/词根）', targetExplanation.length > 0 && /[\u4e00-\u9fff]/.test(targetExplanation),
    clip(targetExplanation, 120));
  check('queue 旧字段保留（dueTotal/batchSize/items/level/strength）',
    typeof queue.dueTotal === 'number' && typeof queue.batchSize === 'number' && queueWords.length > 0 &&
    typeof queueWords[0].level === 'number' && typeof queueWords[0].strength === 'number',
    'dueTotal=' + queue.dueTotal);

  const skyRes = await GET('/api/sky?layout=scenario');
  const sky = skyRes.json || {};
  const dueMarkExpected = (sky.stars || []).filter((s) => s.due && Date.parse(s.due) <= Date.now()).length;
  check('/api/sky?layout=scenario 返回 26,608 星', skyRes.status === 200 && (sky.stars || []).length === 26608,
    'stars=' + (sky.stars || []).length + ' 到期标记预期=' + dueMarkExpected);

  // ---------------------------------------------------------------- 4) 首页 + 星空标记（到期 / 错词）
  section('4. headless Edge：首页 → TopBar「标记」到期/错词 → HUD 计数与截图');
  startEdge();
  await connectCdp();
  await send('Page.navigate', { url: BASE + '/' });
  await waitFor('document.querySelector(".topbar")', '首页顶栏', 40000);
  await waitFor('document.querySelector("[data-testid=mark-toggle]")', 'TopBar 标记按钮', 20000);
  await waitFor(
    '(() => { const h = document.querySelector(".sky-hud"); return !!h && /星点 全库 26608/.test(h.textContent); })()',
    '星空 26,608 星渲染完成', 60000,
  );
  check('首页渲染：WebGL 画布 + 26,608 星 + 26,608 星 HUD',
    !!(await evalJs('!!document.querySelector(".sky-view canvas")')) &&
    /星点 全库 26608/.test(await selText('.sky-hud') || ''),
    clip(await selText('.sky-hud'), 80));

  const skyRequestsBefore = requests.filter((u) => /\/api\/sky(\?|$)/.test(u)).length;
  // 等 init 里的 /api/sky + /api/stats + /api/practice/wrong 全部回填（不能只等星空渲染）
  await waitFor(
    '(() => { const w = document.querySelector("[data-testid=mark-wrong-count]"); return !!w && Number(w.textContent) === ' + wrongWordIdSet.length + '; })()',
    'TopBar 错词计数回填 = ' + wrongWordIdSet.length, 20000,
  );
  await waitFor(
    '(() => { const d = document.querySelector("[data-testid=mark-due-count]"); return !!d && Number(d.textContent) === ' + dueMarkExpected + '; })()',
    'TopBar 到期计数回填 = ' + dueMarkExpected, 20000,
  );
  const markSel = await evalJs(
    '(() => { const b = document.querySelector("[data-testid=mark-toggle]"); ' +
    'const n = document.querySelector("[data-testid=mark-due-count]"); const w = document.querySelector("[data-testid=mark-wrong-count]"); ' +
    'return { mode: b.dataset.markMode, due: Number(n.textContent), wrong: Number(w.textContent), label: b.innerText.replace(/\\s+/g," ").trim() }; })()',
  );
  check('标记模式默认「无」，TopBar 显示到期/错词计数',
    markSel.mode === 'none' && /标记：无/.test(markSel.label),
    JSON.stringify(markSel));
  check('TopBar 到期计数 = /api/sky due 字段按 now 判断的数量', markSel.due === dueMarkExpected,
    'topbar=' + markSel.due + ' sky=' + dueMarkExpected);
  check('TopBar 错词计数 = 未解决错题去重 word_id 数', markSel.wrong === wrongWordIdSet.length,
    'topbar=' + markSel.wrong + ' api=' + wrongWordIdSet.length);
  const topbarFit = await evalJs(
    '(() => { const bar = document.querySelector(".topbar"); const last = document.querySelector("[data-view=assessment]"); ' +
    'const st = document.querySelector(".status"); return { scroll: bar.scrollWidth, client: bar.clientWidth, navRight: last.getBoundingClientRect().right, statusRight: st.getBoundingClientRect().right, inner: window.innerWidth }; })()',
  );
  check('顶栏不折行（1600px 下导航与连接状态都在视口内）',
    topbarFit.scroll <= topbarFit.client + 2 && topbarFit.navRight <= topbarFit.inner + 1 && topbarFit.statusRight <= topbarFit.inner + 1,
    JSON.stringify(topbarFit));
  check('标记关闭时无 HUD 标记提示', !(await evalJs('!!document.querySelector("[data-testid=sky-mark-hud]")')));
  await shot('m4f-home-none.png');

  // 切到「到期」
  await clickSel('[data-testid="mark-toggle"]');
  await waitFor('document.querySelector("[data-testid=mark-toggle]").dataset.markMode === "due"', '切到到期标记');
  await waitFor('document.querySelector("[data-testid=sky-mark-hud]")', '到期标记 HUD');
  await waitFor(
    '(() => { const h = document.querySelector(".sky-hud"); return !!h && /标记 到期/.test(h.textContent); })()',
    'fps HUD 显示到期标记', 5000,
  );
  const dueHud = await evalJs(
    '(() => { const el = document.querySelector("[data-testid=sky-mark-hud]"); return { text: el.innerText.replace(/\\s+/g," ").trim(), mode: el.dataset.markMode, count: Number(el.dataset.markCount) }; })()',
  );
  check('到期标记：HUD 显示模式+计数（金色环说明）',
    dueHud.mode === 'due' && dueHud.count === dueMarkExpected && /到期标记/.test(dueHud.text) && /金色环/.test(dueHud.text),
    clip(dueHud.text));
  check('到期标记：fps HUD 也显示「标记 到期 N」', /标记 到期 \d+/.test(await selText('.sky-hud') || ''),
    clip(await selText('.sky-hud'), 90));
  await shot('m4f-mark-due.png');

  // 切到「错词」
  await clickSel('[data-testid="mark-toggle"]');
  await waitFor('document.querySelector("[data-testid=mark-toggle]").dataset.markMode === "wrong"', '切到错词标记');
  await waitFor('(() => { const el = document.querySelector("[data-testid=sky-mark-hud]"); return !!el && el.dataset.markMode === "wrong"; })()', '错词标记 HUD');
  const wrongHud = await evalJs(
    '(() => { const el = document.querySelector("[data-testid=sky-mark-hud]"); return { text: el.innerText.replace(/\\s+/g," ").trim(), count: Number(el.dataset.markCount), topbar: Number(document.querySelector("[data-testid=mark-wrong-count]").textContent) }; })()',
  );
  check('错词标记：HUD 计数 = TopBar 错词计数 = 未解决错题去重词数',
    wrongHud.count === wrongWordIdSet.length && wrongHud.count === wrongHud.topbar && /错词标记/.test(wrongHud.text) && /玫红环/.test(wrongHud.text),
    JSON.stringify(wrongHud));
  check('错词标记：UI 说明只覆盖 cloze 答案词（无 word_id 的错题不参与）',
    /cloze/.test(wrongHud.text) && /2 道错题无词形映射/.test(wrongHud.text),
    clip(wrongHud.text));
  await waitFor(
    '(() => { const h = document.querySelector(".sky-hud"); return !!h && /标记 错词/.test(h.textContent); })()',
    'fps HUD 显示错词标记', 8000,
  );
  check('错词标记：fps HUD 显示「标记 错词 N」', /标记 错词 \d+/.test(await selText('.sky-hud') || ''),
    clip(await selText('.sky-hud'), 90));
  const skyRequestsAfter = requests.filter((u) => /\/api\/sky(\?|$)/.test(u)).length;
  check('切换标记不重新请求整张星图（/api/sky 次数不变）', skyRequestsAfter === skyRequestsBefore,
    'before=' + skyRequestsBefore + ' after=' + skyRequestsAfter);
  await shot('m4f-mark-wrong.png');

  // 关掉标记 → 恢复原样（HUD 消失、模式回 none）
  await clickSel('[data-testid="mark-toggle"]');
  await waitFor('document.querySelector("[data-testid=mark-toggle]").dataset.markMode === "none"', '切回无标记');
  await waitFor('!document.querySelector("[data-testid=sky-mark-hud]")', '关闭标记后 HUD 消失');
  check('关闭标记：模式回「无」且不残留标记 HUD', !(await evalJs('!!document.querySelector("[data-testid=sky-mark-hud]")')));
  await shot('m4f-home-mark-off.png');

  // ---------------------------------------------------------------- 5) 复习：解析 + 关系提示
  section('5. 复习：答错显示解析；结算后显示 round hints（关系提示 chip）');
  const skyRequestsBeforeReview = requests.filter((u) => /\/api\/sky(\?|$)/.test(u)).length;
  await clickSel('[data-view="review"]');
  await waitFor('document.querySelector(".review-panel")', '复习面板', 30000);
  await waitFor('document.querySelector(".quiz-text") || document.querySelector(".spell-row")', '复习题目', 20000);
  const firstPrompt = targetItems[0].prompt.trim();
  await waitFor(
    '(() => { const el = document.querySelector(".quiz-text"); return !!el && el.textContent.trim() === ' + JSON.stringify(firstPrompt) + '; })()',
    '复习第一题题面 = API 队列第一条', 20000,
  );
  check('复习第一条词 = 提前 due 的测试词（题面与 API 一致）', true, clip(firstPrompt, 60));

  for (let i = 0; i < targetItems.length; i += 1) {
    const item = targetItems[i];
    if (i > 0) {
      await waitFor('!document.querySelector(".verdict")', '第 ' + (i + 1) + ' 题出现', 15000);
      await waitFor(
        '(() => { const el = document.querySelector(".quiz-text"); return !!el && el.textContent.trim() === ' + JSON.stringify(item.prompt.trim()) + '; })()',
        '第 ' + (i + 1) + ' 题题面', 15000,
      );
    }
    let clicked = null;
    if (item.options.length > 0) clicked = await clickReviewOption('wrong', item.answer);
    else {
      await setInputValue('.spell-input', 'zzzzwrong');
      await clickSel('.spell-row .btn.primary');
      clicked = { ok: true, clicked: '（拼写输入 zzzzwrong）' };
    }
    check('第 ' + (i + 1) + ' 题可答（' + item.item_type + '）', clicked && clicked.ok === true,
      clip(clicked ? clicked.clicked : JSON.stringify(clicked)));
    await waitFor('document.querySelector(".verdict")', '第 ' + (i + 1) + ' 题反馈');
    check('第 ' + (i + 1) + ' 题答错：显示「回答错误」', !!(await evalJs('!!document.querySelector(".verdict.bad")')));
    const exp = await evalJs(
      '(() => { const el = document.querySelector("[data-testid=review-explanation]"); return el ? { text: el.innerText.replace(/\\s+/g," ").trim(), has: el.dataset.hasExplanation } : null; })()',
    );
    check('第 ' + (i + 1) + ' 题显示解析（有则显示服务端 explanation）',
      !!exp && /解析/.test(exp.text) && exp.has === '1' && exp.text.length > 4,
      clip(exp && exp.text, 100));
    if (i === 0) await shot('m4f-review-explanation.png');
    if (i < targetItems.length - 1) {
      await clickSel('.verdict .btn.primary');
    }
  }

  // 最后一题结算后：round 响应 hints → 关系提示 chips
  await waitFor('document.querySelector("[data-testid=review-hints][data-source=round]")', 'round 关系提示', 20000);
  const hintInfo = await evalJs(
    '(() => { const box = document.querySelector("[data-testid=review-hints]"); ' +
    'const chips = [...box.querySelectorAll("[data-testid=review-hint-chip]")].map((c) => ({ text: c.innerText.replace(/\\s+/g," ").trim(), layer: c.dataset.layer })); ' +
    'const meta = document.querySelector(".verdict .verdict-meta"); ' +
    'return { source: box.dataset.source, count: Number(box.dataset.count), chips, meta: meta ? meta.innerText.replace(/\\s+/g," ").trim() : "" }; })()',
  );
  check('答错后显示 round 响应的关系提示（1–2 条 chip）',
    hintInfo.source === 'round' && hintInfo.count >= 1 && hintInfo.count <= 2 && hintInfo.chips.length === hintInfo.count,
    JSON.stringify(hintInfo.chips) + ' ' + clip(hintInfo.meta));
  check('关系提示优先 morphology（同源）且带中文释义',
    hintInfo.chips[0] && hintInfo.chips[0].layer === 'morphology' && /同源/.test(hintInfo.chips[0].text) && /[\u4e00-\u9fff]/.test(hintInfo.chips[0].text),
    clip(hintInfo.chips[0] && hintInfo.chips[0].text));
  check('轮次结算 UI 未被破坏（本轮 x/y 对 · 强度 · Lx→Ly · 错误类型）',
    /本轮 \d+\/\d+ 对 · 强度 \d+\.\d+ · L\d+→L\d+/.test(hintInfo.meta) && /错误类型/.test(hintInfo.meta),
    clip(hintInfo.meta));
  await shot('m4f-review-hints.png');

  // 点 hint chip → 回星空定位关系词（复用 store.select；toast 断言）
  const firstHintLemma = await evalJs(
    '(() => { const c = document.querySelector("[data-testid=review-hint-chip]"); if (!c) return null; ' +
    'const t = c.querySelector(".chip-lemma"); return t ? t.textContent.replace(/^(同源|近义|反义)\\s*/, "").trim() : null; })()',
  );
  await clickSel('[data-testid="review-hint-chip"]');
  await waitFor('!document.querySelector(".review-panel")', '点 chip 后回到星空', 15000);
  await waitFor('(() => { const t = document.querySelector(".toast"); return !!(t && /已在星空定位关系词/.test(t.innerText)); })()', '定位关系词 toast', 8000);
  check('点关系提示 chip → 回星空并定位关系词（toast + 选中）',
    !!(await evalJs('!!document.querySelector(".toast")')) &&
    (await evalJs('(() => { const el = document.querySelector(".status-lemma"); return !!el; })()')),
    'lemma=' + firstHintLemma + ' toast=' + clip(await selText('.toast')));

  // 正确路径也有解析：重新开复习，答对下一词第一题
  const queue2Res = await GET('/api/review/queue?size=20');
  const queue2 = queue2Res.json || {};
  const queue2Words = queue2.words || [];
  check('测试词结算后不再在队列首位（due 已按轮次重排）',
    queue2Words.length === 0 || queue2Words[0].id !== target.id,
    'first=' + (queue2Words[0] && queue2Words[0].id + ' ' + queue2Words[0].lemma));
  await clickSel('[data-view="review"]');
  await waitFor('document.querySelector(".quiz-text") || document.querySelector(".spell-row")', '复习再次打开', 20000);
  const nextItem = (queue2Words[0] && queue2Words[0].items || [])[0];
  if (nextItem) {
    await waitFor(
      '(() => { const el = document.querySelector(".quiz-text"); return !!el && el.textContent.trim() === ' + JSON.stringify(nextItem.prompt.trim()) + '; })()',
      '下一词题面', 20000,
    );
    if (nextItem.options.length > 0) await clickReviewOption('correct', nextItem.answer);
    else {
      await setInputValue('.spell-input', nextItem.answer);
      await clickSel('.spell-row .btn.primary');
    }
    await waitFor('document.querySelector(".verdict")', '正确反馈');
    check('答对：显示「回答正确」', !!(await evalJs('!!document.querySelector(".verdict.ok")')));
    const okExp = await evalJs(
      '(() => { const el = document.querySelector("[data-testid=review-explanation]"); return el ? el.innerText.replace(/\\s+/g," ").trim() : null; })()',
    );
    check('答对时也显示解析区（无数据时显示「暂无解析」，不编造）',
      !!okExp && /解析/.test(okExp) && (/暂无解析/.test(okExp) || okExp.length > 4), clip(okExp, 90));
    await shot('m4f-review-correct.png');
  }
  await clickText('返回星空');
  await waitFor('!document.querySelector(".review-panel")', '复习关闭', 15000);
  check('复习关闭后回星空（既有流程不破坏）', !(await evalJs('!!document.querySelector(".review-panel")')));
  check('复习期间未重新请求整张星图（patchStrength/patchDue 只改本地星状态）',
    requests.filter((u) => /\/api\/sky(\?|$)/.test(u)).length === skyRequestsBeforeReview,
    'sky 请求数=' + requests.filter((u) => /\/api\/sky(\?|$)/.test(u)).length + '（复习前 ' + skyRequestsBeforeReview + '）');

  // ---------------------------------------------------------------- 6) 词条面板：真题错题 + 加入复习
  section('6. 词条面板：搜索错词 → 「真题错题」→「加入复习」');
  const searchOk = await setInputValue('.search-input', wrongWord.lemma);
  check('搜索框可输入错词', searchOk === 'ok', String(searchOk));
  // 等其他词的旧结果被替换掉：必须出现 .search-lemma === 目标词的结果行
  const rowPresentExpr = `(() => {
    const rows = [...document.querySelectorAll('.search-row')];
    return rows.some((r) => { const el = r.querySelector('.search-lemma'); return !!el && el.textContent.trim() === ${JSON.stringify(wrongWord.lemma)}; });
  })()`;
  await waitFor(rowPresentExpr, '搜索结果包含 ' + wrongWord.lemma, 15000);
  const picked = await evalJs(`(() => {
    const rows = [...document.querySelectorAll('.search-row')];
    const row = rows.find((r) => { const el = r.querySelector('.search-lemma'); return el && el.textContent.trim() === ${JSON.stringify(wrongWord.lemma)}; });
    if (!row) return 'missing';
    row.click();
    return 'ok';
  })()`);
  check('搜索结果点开错词词条', picked === 'ok', String(picked));
  await waitFor('document.querySelector(".wordpanel .wp-body")', '词条面板加载', 20000);
  await waitFor('document.querySelector(".wordpanel .wp-lemma").textContent.trim() === ' + JSON.stringify(wrongWord.lemma), '词条标题 = 错词');
  await waitFor(
    '[...document.querySelectorAll(".wsec-title")].some((t) => t.textContent.includes("真题错题"))',
    '「真题错题」区', 12000,
  );

  const wrongPanel = await evalJs(`(() => {
    const items = [...document.querySelectorAll('[data-testid=word-wrong-item]')];
    const texts = items.map((el) => el.innerText.replace(/\\s+/g, ' ').trim());
    const sectionNode = [...document.querySelectorAll('.wsec')].find((s) => {
      const t = s.querySelector('.wsec-title'); return t && t.textContent.includes('真题错题');
    });
    return { count: items.length, texts, sectionText: sectionNode ? sectionNode.innerText.replace(/\\s+/g, ' ').trim() : '' };
  })()`);
  check('「真题错题」区过滤出该词的错题（word_id 命中）', wrongPanel.count >= 1, 'count=' + wrongPanel.count);
  check('错题行显示 paper_key / 中文题型 / 题号 / 错误次数 / 未解决徽标',
    wrongPanel.count >= 1 && /2026-06-1/.test(wrongPanel.texts[0]) && /选词填空/.test(wrongPanel.texts[0]) &&
    /#\d+/.test(wrongPanel.texts[0]) && /错 \d+ 次/.test(wrongPanel.texts[0]) && /未解决/.test(wrongPanel.texts[0]),
    clip(wrongPanel.texts[0]));
  check('「真题错题」区说明只覆盖 cloze 答案词', /cloze/.test(wrongPanel.sectionText),
    clip(wrongPanel.sectionText, 160));
  // 截图证据：把「真题错题」滚到面板可视区（否则它在折叠区域下方，截图看不到）
  await evalJs('(() => { const t = document.querySelector(".toast"); if (t) t.click(); return "ok"; })()');
  await evalJs(`(() => {
    const sec = [...document.querySelectorAll('.wsec')].find((s) => { const t = s.querySelector('.wsec-title'); return t && t.textContent.includes('真题错题'); });
    if (!sec) return 'missing';
    sec.scrollIntoView({ block: 'center' });
    return 'ok';
  })()`);
  await sleep(300);
  await shot('m4f-wordpanel-wrong.png');

  // 加入复习：toast + 只改 due_at
  const detailForAdd = await GET('/api/word/' + encodeURIComponent(wrongWord.lemma));
  const rvBefore = detailForAdd.json.review;
  await clickSel('[data-testid="word-add-review"]');
  await waitFor('(() => { const t = document.querySelector(".toast"); return !!(t && /已加入复习（due=now）/.test(t.innerText)); })()', '加入复习 toast', 8000);
  check('点「加入复习」→ toast「已加入复习（due=now）」', true, clip(await selText('.toast')));
  const detailForAdd2 = await GET('/api/word/' + encodeURIComponent(wrongWord.lemma));
  const rvAfter = detailForAdd2.json.review;
  check('加入复习后 due_at≈now 且 level/strength 不变（D3 红线）',
    rvAfter && sameIso(rvAfter.due_at, new Date().toISOString()) && rvAfter.level === rvBefore.level &&
    rvAfter.strength === rvBefore.strength,
    JSON.stringify({ due: rvAfter && rvAfter.due_at, level: rvAfter && rvAfter.level, strength: rvAfter && rvAfter.strength }));
  await shot('m4f-wordpanel-add-review.png');

  // 点错题行 → 错题本视图
  await clickSel('[data-testid="word-wrong-item"]');
  await waitFor('document.querySelector("[data-testid=wrongbook-view]")', '错题本视图', 20000);
  check('点错题行 → 打开错题本（view=wrongbook）', true, clip(await selText('[data-testid=wrongbook-view]'), 80));
  await clickSel('[data-testid="wrongbook-close"]');
  await waitFor('!document.querySelector("[data-testid=wrongbook-view]")', '错题本关闭', 15000);

  // ---------------------------------------------------------------- 7) 回归 / 边界
  section('7. 回归与写库边界');
  check('既有导航入口齐全（星空/复习/刷题/错题本/统计/初始自评）',
    (await evalJs('document.querySelectorAll(".nav [data-view]").length')) === 6,
    await evalJs('[...document.querySelectorAll(".nav [data-view]")].map((b) => b.textContent.trim()).join("/")'));
  check('浏览器控制台 error 为 0', consoleErrors.length === 0, consoleErrors.slice(0, 4).join(' | '));
  if (failedRequests.length) console.log('  [INFO] 网络失败请求 ' + failedRequests.length + ' 条：' + failedRequests.slice(0, 5).join(' | '));

  stopServer();
  await sleep(600);
  const realAfter = { sha: sha256(REAL_USER_DB), size: fs.statSync(REAL_USER_DB).size, mtime: fs.statSync(REAL_USER_DB).mtimeMs };
  check('真实 data/wordvault.db sha256/大小/mtime 不变（只写副本）',
    realAfter.sha === realBefore.sha && realAfter.size === realBefore.size && realAfter.mtime === realBefore.mtime,
    realAfter.sha.slice(0, 12) + '…');
  check('真实 data/exam.db sha256 不变（题库只读）', sha256(REAL_EXAM_DB) === examBefore, 'sha 一致');

  const conAfter = new DatabaseSync(USER_DB, { readOnly: true });
  let copyStats = null;
  try {
    copyStats = {
      wrong: conAfter.prepare('SELECT COUNT(*) c FROM wrong_book').get().c,
      mapped: conAfter.prepare('SELECT COUNT(*) c FROM wrong_book WHERE word_id IS NOT NULL').get().c,
      unmapped: conAfter.prepare('SELECT COUNT(*) c FROM wrong_book WHERE word_id IS NULL').get().c,
      sessions: conAfter.prepare('SELECT COUNT(*) c FROM practice_sessions').get().c,
      submitted: conAfter.prepare('SELECT COUNT(*) c FROM practice_sessions WHERE submitted_at IS NOT NULL').get().c,
    };
  } finally { conAfter.close(); }
  check('副本库：12 道错题（10 条带 word_id + 2 条无）且 2 个会话已交卷',
    copyStats.wrong === 12 && copyStats.mapped + copyStats.unmapped === 12 && copyStats.submitted >= 2,
    JSON.stringify(copyStats));
  check('浏览器截图目录与数量', screenshots.length >= 9, screenshots.length + ' 张');

  // ---------------------------------------------------------------- 汇总
  section('汇总');
  console.log('  检查项：' + checked + '，失败：' + failures.length);
  console.log('  截图：');
  for (const s of screenshots) console.log('    - ' + s);
  if (failures.length) {
    console.log('  失败清单：');
    for (const f of failures) console.log('    - ' + f);
    console.log('\n服务端日志尾部：\n' + serverLogTail());
  }
  console.log(failures.length === 0 ? '\nPASS  ' + checked + '/' + checked : '\nFAIL  ' + (checked - failures.length) + '/' + checked);
  return failures.length === 0 ? 0 : 1;
}

let exitCode = 1;
try {
  exitCode = await main();
} catch (err) {
  console.log('\n[脚本异常] ' + (err && err.stack ? err.stack : err));
  console.log('服务端日志尾部：\n' + serverLogTail());
  exitCode = 1;
} finally {
  stopEdge();
  stopServer();
  await sleep(600);
}
process.exit(exitCode);
