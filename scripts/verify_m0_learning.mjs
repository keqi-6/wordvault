#!/usr/bin/env node
// M0 学习闭环验收脚本（task-1 按词轮次结算 / 错误类型→题型；task-2 自评与队列）。
//
// 只操作数据库副本，绝不写真实库：
//   1) 复制 data/wordvault.db → %TEMP%\wv-m0\wordvault.db（每次运行前重置）
//   2) 副本上把 review_states 全部重置（level/strength 清零、due_at 推到 2099），保证断言可复现
//   3) 以 WORDVAULT_DB=<副本> PORT=8788 启动 server/src/index.js，用 HTTP + node:sqlite 断言
//   4) 最后杀掉服务，跑前端 tsc --noEmit
//
// 用法: node scripts/verify_m0_learning.mjs
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const SRC_DB = path.join(ROOT, 'data', 'wordvault.db');
const TMP_DIR = path.join(os.tmpdir(), 'wv-m0');
const DB_COPY = path.join(TMP_DIR, 'wordvault.db');
const SERVER_LOG = path.join(TMP_DIR, 'server.log');
const PORT = Number(process.env.WV_VERIFY_PORT || 8788);
const BASE = 'http://127.0.0.1:' + PORT;
const WEB_DIR = path.join(ROOT, 'web');
const SAME_DAY = 86400000;

let pass = 0;
let fail = 0;
const failLines = [];

function check(name, cond, detail = '') {
  if (cond) {
    pass += 1;
    console.log('PASS  ' + name + (detail ? '   [' + detail + ']' : ''));
  } else {
    fail += 1;
    failLines.push(name + (detail ? ' :: ' + detail : ''));
    console.log('FAIL  ' + name + (detail ? '   [' + detail + ']' : ''));
  }
}

const near = (a, b, eps = 0.002) => Math.abs(Number(a) - Number(b)) <= eps;
const daysFromNow = (iso) => (new Date(iso).getTime() - Date.now()) / SAME_DAY;

async function http(method, p, body) {
  const init = { method };
  if (body !== undefined) {
    init.headers = { 'Content-Type': 'application/json' };
    init.body = JSON.stringify(body);
  }
  const res = await fetch(BASE + p, init);
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* 非 JSON（CSV / HTML） */ }
  return { status: res.status, text, json };
}
const get = (p) => http('GET', p);
const post = (p, b) => http('POST', p, b);

function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let inQ = false;
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    if (inQ) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i += 1; } else { inQ = false; }
      } else field += c;
    } else if (c === '"') inQ = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n') { row.push(field); field = ''; rows.push(row); row = []; }
    else if (c !== '\r') field += c;
  }
  if (field.length || row.length) { row.push(field); rows.push(row); }
  return rows;
}

function startServer() {
  const out = fs.openSync(SERVER_LOG, 'w');
  const child = spawn(process.execPath, [path.join(ROOT, 'server', 'src', 'index.js')], {
    cwd: ROOT,
    env: { ...process.env, WORDVAULT_DB: DB_COPY, PORT: String(PORT), HOST: '127.0.0.1' },
    stdio: ['ignore', out, out],
  });
  fs.closeSync(out);
  return child;
}

function killServer(child) {
  if (!child || child.exitCode !== null) return;
  try { child.kill(); } catch { /* 已退出 */ }
  if (process.platform === 'win32') {
    try { spawnSync('taskkill', ['/pid', String(child.pid), '/t', '/f'], { stdio: 'ignore' }); } catch { /* 已退出 */ }
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitHealth(timeoutMs = 25000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(BASE + '/api/health');
      if (r.ok) return await r.json();
    } catch { /* 还没起来 */ }
    await sleep(400);
  }
  return null;
}

// ---------------------------------------------------------------- 准备副本
console.log('== M0 学习闭环验证 ==');
console.log('真实库（只读）: ' + SRC_DB);
console.log('副本          : ' + DB_COPY);

if (!fs.existsSync(SRC_DB)) {
  console.error('找不到真实库，先跑数据管线：' + SRC_DB);
  process.exit(1);
}
const srcWal = SRC_DB + '-wal';
if (fs.existsSync(srcWal) && fs.statSync(srcWal).size > 0) {
  console.log('WARN  真实库 -wal 非空（可能正有服务在用）；本脚本只复制主库文件，测试前会重置全部学习状态');
}
fs.rmSync(TMP_DIR, { recursive: true, force: true });
fs.mkdirSync(TMP_DIR, { recursive: true });
fs.copyFileSync(SRC_DB, DB_COPY);
for (const suffix of ['-wal', '-shm']) {
  const f = DB_COPY + suffix;
  if (fs.existsSync(f)) fs.rmSync(f);
}
console.log('副本已就绪: ' + (fs.statSync(DB_COPY).size / 1024 / 1024).toFixed(1) + ' MB\n');

const con = new DatabaseSync(DB_COPY);
con.exec('PRAGMA journal_mode = WAL');
con.exec('PRAGMA busy_timeout = 5000');
con.exec('DELETE FROM review_logs');
con.exec('DELETE FROM error_stats');
con.exec("UPDATE review_states SET level=0, streak=0, strength=0, total_reviews=0, total_correct=0, " +
         "pre_known=0, mastering=0, due_at='2099-01-01T00:00:00Z', last_review_at=NULL");

const wordInfo = (id) => con.prepare('SELECT id, lemma, lit, translation FROM words WHERE id = ?').get(id);
const stateOf = (id) => con.prepare('SELECT * FROM review_states WHERE word_id = ?').get(id);
const setDue = (id, iso) => con.prepare('UPDATE review_states SET due_at = ? WHERE word_id = ?').run(iso, id);

// 选测试词：lit 词带题库；另选一个带 context 题的词、两个非 lit 六级词
const ctxWord = con.prepare(
  "SELECT w.id, w.lemma FROM words w JOIN quiz_items q ON q.word_id = w.id " +
  "WHERE q.item_type = 'context' AND w.lit = 1 ORDER BY w.id LIMIT 1").get();
const litIds = con.prepare(
  'SELECT DISTINCT w.id FROM words w JOIN quiz_items q ON q.word_id = w.id ' +
  "WHERE w.lit = 1 AND q.item_type = 'spelling' ORDER BY w.id").all()
  .map((r) => r.id).filter((id) => id !== ctxWord.id);
const W1 = litIds[0];
const W2 = litIds[1];
const W3 = litIds[2];
const W4 = litIds[3];
const W6 = litIds[4];
const W7 = litIds[5];
const nonLit = con.prepare(
  "SELECT id, lemma FROM words WHERE in_cet6 = 1 AND lit = 0 AND translation != '' ORDER BY id LIMIT 2").all();
const W5 = nonLit[0].id;
const WA = nonLit[1].id;

console.log('测试词: W1=' + W1 + '(' + wordInfo(W1).lemma + ') W2=' + W2 + '(' + wordInfo(W2).lemma + ')');
console.log('        W3=' + W3 + '(' + wordInfo(W3).lemma + ') W4=' + W4 + '(' + wordInfo(W4).lemma + ')');
console.log('        W6=' + W6 + '(' + wordInfo(W6).lemma + ') W7=' + W7 + '(' + wordInfo(W7).lemma + ') 语境词=' + ctxWord.id + '(' + ctxWord.lemma + ')');
console.log('        非lit: W5=' + W5 + '(' + wordInfo(W5).lemma + ') WA=' + WA + '(' + wordInfo(WA).lemma + ')\n');

let server = null;
try {
  server = startServer();
  const health = await waitHealth();
  if (!health) {
    throw new Error('服务未在端口 ' + PORT + ' 就绪；server.log 末尾：' +
      fs.readFileSync(SERVER_LOG, 'utf8').split('\n').slice(-5).join(' | '));
  }
  const healthDb = path.resolve(String(health.db || '')).toLowerCase();
  check('服务启动且连的是副本库', healthDb === path.resolve(DB_COPY).toLowerCase(),
        'db=' + health.db + ' words=' + health.words);

  const threeCorrect = [
    { item_type: 'meaning_en2zh', correct: true },
    { item_type: 'spelling', correct: true },
    { item_type: 'context', correct: true },
  ];

  // ---------------------------------------------------------------- 1) 按词轮次结算
  console.log('--- 1) 同一词 3 题全对：一轮只升一级');
  let r = await post('/api/review/round', { word_id: W1, answers: threeCorrect });
  check('round HTTP 200', r.status === 200, 'status=' + r.status + ' ' + r.text.slice(0, 120));
  check('第一轮 L0→L1（一轮只 +1）', r.json && r.json.levelBefore === 0 && r.json.levelAfter === 1,
        JSON.stringify({ before: r.json && r.json.levelBefore, after: r.json && r.json.levelAfter }));
  check('第一轮 strength≈0.2083', r.json && near(r.json.strength, 0.2083), 'strength=' + (r.json && r.json.strength));
  check('第一轮 due≈+1 天', r.json && Math.abs(daysFromNow(r.json.due_at) - 1) < 0.02,
        'due=' + (r.json && r.json.due_at) + ' Δ天=' + (r.json ? daysFromNow(r.json.due_at).toFixed(3) : '?'));
  const logs1 = con.prepare('SELECT item_type, correct, hinted, level_before, level_after FROM review_logs ' +
    'WHERE word_id = ? ORDER BY id').all(W1);
  check('逐题写 3 条 review_logs，level_before/after 用本轮值',
        logs1.length === 3 && logs1.every((l) => l.level_before === 0 && l.level_after === 1),
        'rows=' + logs1.length);
  const st1 = stateOf(W1);
  check('状态落库：level=1 streak=1 total_reviews=1（按轮） total_correct=3',
        st1.level === 1 && st1.streak === 1 && st1.total_reviews === 1 && st1.total_correct === 3,
        JSON.stringify({ level: st1.level, streak: st1.streak, total_reviews: st1.total_reviews, total_correct: st1.total_correct }));

  r = await post('/api/review/round', { word_id: W1, answers: threeCorrect });
  check('第二轮 L1→L2（每轮一级）', r.json && r.json.levelBefore === 1 && r.json.levelAfter === 2,
        JSON.stringify({ before: r.json && r.json.levelBefore, after: r.json && r.json.levelAfter }));
  check('第二轮 strength≈0.4167', r.json && near(r.json.strength, 0.4167), 'strength=' + (r.json && r.json.strength));
  check('第二轮 due≈+2 天', r.json && Math.abs(daysFromNow(r.json.due_at) - 2) < 0.02,
        'due=' + (r.json && r.json.due_at));

  // 反向规则：错多于对 → 降一级（用独立词，避免影响 W1 的后续断言）
  await post('/api/review/round', { word_id: W7, answers: threeCorrect }); // L1
  r = await post('/api/review/round', {
    word_id: W7,
    answers: [
      { item_type: 'meaning_en2zh', correct: false },
      { item_type: 'spelling', correct: false },
      { item_type: 'context', correct: true },
    ],
  });
  check('错多于对：L1→L0（降一级）', r.json && r.json.levelBefore === 1 && r.json.levelAfter === 0,
        JSON.stringify({ before: r.json && r.json.levelBefore, after: r.json && r.json.levelAfter }));
  check('错多于对时 strength 按非全对下降', r.json && near(r.json.strength, 0.05), 'strength=' + (r.json && r.json.strength));

  // ---------------------------------------------------------------- 2) hinted 不升级
  console.log('--- 2) 本轮含提示/看答案：level 不变');
  await post('/api/review/round', { word_id: W2, answers: threeCorrect }); // 先到 L1
  r = await post('/api/review/round', {
    word_id: W2,
    answers: [
      { item_type: 'meaning_en2zh', correct: true },
      { item_type: 'spelling', correct: true, hinted: true },
      { item_type: 'context', correct: true },
    ],
  });
  check('hinted 轮 L1→L1（不升级）', r.json && r.json.levelBefore === 1 && r.json.levelAfter === 1,
        JSON.stringify({ before: r.json && r.json.levelBefore, after: r.json && r.json.levelAfter, hinted: r.json && r.json.hinted }));
  check('hinted 轮 hinted=true 且 streak 清零', r.json && r.json.hinted === true && r.json.streak === 0,
        JSON.stringify({ hinted: r.json && r.json.hinted, streak: r.json && r.json.streak }));
  check('hinted 轮 strength 按非全对 ≈0.075', r.json && near(r.json.strength, 0.075), 'strength=' + (r.json && r.json.strength));
  const hintedLogs = con.prepare('SELECT COUNT(*) c FROM review_logs WHERE word_id = ? AND hinted = 1').get(W2).c;
  check('review_logs 保留 hinted 字段', hintedLogs === 1, 'hinted 行数=' + hintedLogs);

  // ---------------------------------------------------------------- 3) 错误类型 → 题型
  console.log('--- 3) 上一轮拼写错 → 下一轮首题是拼写');
  r = await post('/api/review/round', {
    word_id: W3,
    answers: [
      { item_type: 'spelling', correct: false },
      { item_type: 'meaning_en2zh', correct: true },
    ],
  });
  check('拼写错（1 错 1 对）level 不变', r.json && r.json.levelBefore === 0 && r.json.levelAfter === 0,
        JSON.stringify({ before: r.json && r.json.levelBefore, after: r.json && r.json.levelAfter }));
  check('响应 errorTypes 含 spelling', r.json && Array.isArray(r.json.errorTypes) && r.json.errorTypes.includes('spelling'),
        JSON.stringify(r.json && r.json.errorTypes));
  const errCnt = con.prepare('SELECT cnt FROM error_stats WHERE word_id = ? AND error_type = ?').get(W3, 'spelling');
  check('error_stats 写入 spelling=1', !!errCnt && errCnt.cnt === 1, 'cnt=' + (errCnt && errCnt.cnt));
  setDue(W3, '2000-01-01T00:00:00Z'); // 让该词排到队首，便于检查题序
  let q = await get('/api/review/queue?size=20');
  let w3q = q.json && q.json.words.find((w) => w.id === W3);
  check('到期队列包含该词（total_reviews>0）', !!w3q);
  check('该词下一轮首题 item_type=spelling',
        !!w3q && w3q.items[0] && w3q.items[0].item_type === 'spelling',
        'items=' + JSON.stringify((w3q && w3q.items || []).map((i) => i.item_type)));

  // ---------------------------------------------------------------- 4) context / meaning_zh2en 可达
  console.log('--- 4) context 用真题挖空句；meaning_zh2en 可被抽到');
  r = await post('/api/review/round', {
    word_id: ctxWord.id,
    answers: [{ item_type: 'meaning_en2zh', correct: false }],
  });
  check('语境词 meaning 错写入 errorTypes', r.json && r.json.errorTypes.includes('meaning'),
        JSON.stringify(r.json && r.json.errorTypes));
  setDue(ctxWord.id, '2000-01-02T00:00:00Z');
  q = await get('/api/review/queue?size=20');
  const wc = q.json && q.json.words.find((w) => w.id === ctxWord.id);
  const wcTypes = ((wc && wc.items) || []).map((i) => i.item_type);
  check('meaning 错后补救池同时抽出 context 与 meaning_zh2en',
        wcTypes.includes('context') && wcTypes.includes('meaning_zh2en'), 'items=' + JSON.stringify(wcTypes));
  const ctxItem = ((wc && wc.items) || []).find((i) => i.item_type === 'context');
  check('context 题使用 quiz_items 挖空句（含 ____）',
        !!ctxItem && typeof ctxItem.prompt === 'string' && ctxItem.prompt.includes('____'),
        'prompt=' + (ctxItem && ctxItem.prompt));
  check('context 题选项/答案是中文释义（不是单词本身）',
        !!ctxItem && Array.isArray(ctxItem.options) && ctxItem.options.length >= 2 &&
        ctxItem.options.includes(ctxItem.answer) && ctxItem.answer !== wordInfo(ctxWord.id).lemma,
        'answer=' + (ctxItem && ctxItem.answer));
  const zh2enItem = ((wc && wc.items) || []).find((i) => i.item_type === 'meaning_zh2en');
  check('meaning_zh2en 题有英文选项且答案为该词',
        !!zh2enItem && Array.isArray(zh2enItem.options) && zh2enItem.options.length >= 2 &&
        zh2enItem.options.includes(wordInfo(ctxWord.id).lemma),
        'answer=' + (zh2enItem && zh2enItem.answer));

  // ---------------------------------------------------------------- 5) 自评不降级 + 队列
  console.log('--- 5) 自评：已复习词不降级；非 lit 新词答错能进队列');
  for (let i = 0; i < 3; i += 1) await post('/api/review/round', { word_id: W4, answers: threeCorrect });
  let st4 = stateOf(W4);
  check('W4 经 3 轮全对到达 L3', st4.level === 3 && near(st4.strength, 0.625),
        JSON.stringify({ level: st4.level, strength: st4.strength }));
  const strengthBefore = st4.strength;
  r = await post('/api/assessment/submit', { answers: [{ word_id: W4, correct: false }] });
  st4 = stateOf(W4);
  check('已复习词自评答错不降级（level 仍 3）', st4.level === 3, 'level=' + st4.level);
  check('已复习词自评答错不改 strength', near(st4.strength, strengthBefore),
        'before=' + strengthBefore + ' after=' + st4.strength);
  check('assessment/submit 响应 skipped>=1', r.json && Number(r.json.skipped) >= 1,
        'skipped=' + (r.json && r.json.skipped));

  const w5Before = stateOf(W5);
  check('W5 是非 lit 且无复习记录的词',
        wordInfo(W5).lit === 0 && w5Before.total_reviews === 0 && w5Before.level === 0 && w5Before.pre_known === 0,
        JSON.stringify({ lit: wordInfo(W5).lit, total_reviews: w5Before.total_reviews, level: w5Before.level }));
  const w5Resp = await post('/api/assessment/submit', { answers: [{ word_id: W5, correct: false }] });
  const w5After = stateOf(W5);
  check('自评答错新词：level=0 strength=0.05 pre_known=0 due<=now',
        w5After.level === 0 && near(w5After.strength, 0.05) && w5After.pre_known === 0 &&
        new Date(w5After.due_at).getTime() <= Date.now() + 1000,
        JSON.stringify({ level: w5After.level, strength: w5After.strength, pre_known: w5After.pre_known, due_at: w5After.due_at }));
  check('自评响应 preKnown/correctTotal/skipped 口径正确（答错新词）',
        w5Resp.json && w5Resp.json.preKnown === 0 && w5Resp.json.correctTotal === 0 && w5Resp.json.skipped === 0,
        JSON.stringify(w5Resp.json));
  q = await get('/api/review/queue?size=20');
  check('自评答错的非 lit 词进入 /api/review/queue（OR strength>0）',
        !!q.json && q.json.words.some((w) => w.id === W5), 'dueTotal=' + (q.json && q.json.dueTotal));
  const qTypes = new Set();
  for (const w of (q.json && q.json.words) || []) for (const it of w.items) qTypes.add(it.item_type);
  check('队列中不出现 listening（数据保留、本轮未接入）', !qTypes.has('listening'),
        'types=' + JSON.stringify([...qTypes]));

  r = await post('/api/assessment/submit', { answers: [{ word_id: WA, correct: true }] });
  const waAfter = stateOf(WA);
  check('自评答对新词：level=2 strength=0.55 pre_known=1 due≈+2 天',
        waAfter.level === 2 && near(waAfter.strength, 0.55) && waAfter.pre_known === 1 &&
        Math.abs(daysFromNow(waAfter.due_at) - 2) < 0.02,
        JSON.stringify({ level: waAfter.level, strength: waAfter.strength, pre_known: waAfter.pre_known, due_at: waAfter.due_at }));
  check('自评响应 preKnown/correctTotal/skipped 口径正确（答对新词）',
        r.json && r.json.preKnown === 1 && r.json.correctTotal === 1 && r.json.skipped === 0,
        JSON.stringify(r.json));

  // 自评抽样：按词频分档；frq=0 只兜底，不再被塞进每一档（旧写法 `frq = 0 OR (frq BETWEEN ...)`）
  const asm = await get('/api/assessment?count=60');
  const questions = (asm.json && asm.json.questions) || [];
  const frqOf = (id) => {
    const row = con.prepare('SELECT frq FROM words WHERE id = ?').get(id);
    return row ? row.frq : -1;
  };
  const bandOf = (f) => {
    if (f >= 1 && f <= 1000) return 0;
    if (f <= 2000) return 1;
    if (f <= 3000) return 2;
    if (f <= 5000) return 3;
    if (f <= 8000) return 4;
    return f >= 8001 ? 5 : 6; // 6 = frq 缺失/0（兜底档）
  };
  const bandCounts = new Array(7).fill(0);
  for (const q of questions) bandCounts[bandOf(frqOf(q.word_id))] += 1;
  check('自评 60 题、词不重复', asm.status === 200 && questions.length === 60 &&
        new Set(questions.map((q) => q.word_id)).size === 60, 'count=' + questions.length);
  check('自评每题 4 个选项、答案在选项中、题干为单词',
        questions.length > 0 && questions.every((q) =>
          Array.isArray(q.options) && q.options.length === 4 && q.options.includes(q.answer) &&
          q.answer !== '' && q.item_type === 'meaning_en2zh' && q.prompt === wordInfo(q.word_id).lemma));
  // 注意：现有分档填充顺序是「第一档先取满 per*4=40 题，再下一档补足」，不是每档固定 10 题；
  // 本任务只修「frq=0 被塞进每一档」，不扩大改动到配额分配，所以这里断言的是 frq 归属正确。
  check('自评题目全部来自有词频的档内（无 frq=0 混入）', bandCounts[6] === 0,
        'bands=' + JSON.stringify(bandCounts));
  check('自评题目均为 in_cet6 词',
        questions.length > 0 && questions.every((q) => {
          const row = con.prepare('SELECT in_cet6 FROM words WHERE id = ?').get(q.word_id);
          return row && row.in_cet6 === 1;
        }));

  // ---------------------------------------------------------------- 6) 旧接口与回归
  console.log('--- 6) 旧 /api/review/submit 兼容 + 基础接口回归 + CSV');
  r = await post('/api/review/submit', {
    word_id: W6, item_type: 'meaning_en2zh', correct: true, elapsed_ms: 1200, hinted: false,
  });
  check('旧 /api/review/submit 仍工作（单题 L0→L1）',
        r.status === 200 && r.json && r.json.levelBefore === 0 && r.json.level === 1 && near(r.json.strength, 0.2083),
        JSON.stringify(r.json || r.text.slice(0, 120)));
  const w6Logs = con.prepare('SELECT COUNT(*) c FROM review_logs WHERE word_id = ?').get(W6).c;
  check('旧接口仍逐题写 review_logs', w6Logs === 1, 'rows=' + w6Logs);

  let h = await get('/api/health');
  check('/api/health 200 且词条数正常', h.status === 200 && h.json && h.json.words > 20000,
        'words=' + (h.json && h.json.words));
  let sky = await get('/api/sky');
  check('/api/sky 200 且有星点', sky.status === 200 && sky.json && Array.isArray(sky.json.stars) && sky.json.stars.length > 0,
        'stars=' + (sky.json && sky.json.stars && sky.json.stars.length));
  const w1Info = wordInfo(W1);
  let wd = await get('/api/word/' + encodeURIComponent(w1Info.lemma));
  check('/api/word 200 且返回词条与 review 状态',
        wd.status === 200 && wd.json && wd.json.word && wd.json.word.lemma === w1Info.lemma && wd.json.review &&
        wd.json.review.level === 2,
        'lemma=' + (wd.json && wd.json.word && wd.json.word.lemma));
  let se = await get('/api/search?q=' + encodeURIComponent(w1Info.lemma.slice(0, 4)));
  check('/api/search 200 且有结果', se.status === 200 && se.json && Array.isArray(se.json.results) && se.json.results.length > 0,
        'hits=' + (se.json && se.json.results && se.json.results.length));
  let stt = await get('/api/stats');
  check('/api/stats 200 且 reviews>0', stt.status === 200 && stt.json && stt.json.reviews > 0,
        'reviews=' + (stt.json && stt.json.reviews));

  let csv = await get('/api/export/csv');
  const csvRows = csv.status === 200 ? parseCsv(csv.text.replace(/^\ufeff/, '')) : [];
  const head = csvRows[0] || [];
  const iMajor = head.indexOf('major');
  const iMinor = head.indexOf('minor');
  const dataRows = csvRows.slice(1).filter((row) => row.length === head.length);
  check('CSV 200 且表头含 major/minor', csv.status === 200 && iMajor >= 0 && iMinor >= 0,
        'status=' + csv.status + ' header=' + JSON.stringify(head.slice(0, 6)));
  check('CSV major/minor 两列非空（逐行）',
        dataRows.length > 0 && dataRows.every((row) => String(row[iMajor] || '').trim() !== '' && String(row[iMinor] || '').trim() !== ''),
        'rows=' + dataRows.length + ' sample=' + JSON.stringify(dataRows[0] ? [dataRows[0][0], dataRows[0][iMajor], dataRows[0][iMinor]] : []));
  check('CSV 含本轮复习过的词', dataRows.some((row) => row[0] === w1Info.lemma), 'lemma=' + w1Info.lemma);

  killServer(server);
  server = null;
  await sleep(300);
} catch (e) {
  check('脚本主体未抛异常', false, e && e.message ? e.message : String(e));
} finally {
  killServer(server);
  try { con.close(); } catch { /* 忽略 */ }
}

// ---------------------------------------------------------------- 7) 前端类型检查
console.log('--- 7) 前端 TypeScript 类型检查');
const tscBin = path.join(WEB_DIR, 'node_modules', 'typescript', 'bin', 'tsc');
let tscStatus = -1;
if (fs.existsSync(tscBin)) {
  const res = spawnSync(process.execPath, [tscBin, '--noEmit'], { cwd: WEB_DIR, stdio: 'ignore', timeout: 240000 });
  tscStatus = res.status === null ? -1 : res.status;
}
check('cd web && node node_modules/typescript/bin/tsc --noEmit 通过', tscStatus === 0,
      tscStatus === -1 ? '未找到 tsc 或执行失败' : 'exit=' + tscStatus);

// ---------------------------------------------------------------- 汇总
console.log('\n==== 汇总 ====');
console.log('PASS ' + pass + ' / FAIL ' + fail + ' / 共 ' + (pass + fail));
if (fail) {
  console.log('失败项：');
  for (const line of failLines) console.log('  - ' + line);
}
console.log('DB 副本（可安全删除）: ' + DB_COPY);
process.exit(fail ? 1 : 0);
