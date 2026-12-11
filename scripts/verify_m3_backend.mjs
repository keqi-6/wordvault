#!/usr/bin/env node
// 词穹 WordVault —— M3「错题重做 + 划词生词本 + 备份/恢复」后端验证脚本（HTTP + node:sqlite）
//
// 目标：在**真实库副本**上把 M3 契约跑一遍，输出 PASS/FAIL 汇总；真实 data/wordvault.db 只读复制、绝不写。
//   - 用户库：%TEMP%\wv-m3\wordvault.db（从 data/wordvault.db 复制）+ %TEMP%\wv-m3\wordvault-empty.db（清空用户表，模拟重建库）
//   - 内容库：data/exam.db（只读）
//   - 安全备份目录：%TEMP%\wv-m3\backups（env WORDVAULT_BACKUP_DIR，避免写到项目 data/backups）
//   - 端口：8792（不占用开发用的 8787 / M2 的 8790）
//
// 运行：node scripts/verify_m3_backend.mjs
// 退出码 0 = 全部 PASS；1 = 有 FAIL（逐条打印，含服务端日志尾部）。
//
// 覆盖：
//   A. 错题重做 POST /api/practice/redo：uids 必须属于该套卷；新建 mode='wrong' 会话；
//      GET 会话只回 scope 内题目（按套卷题序）；同 paper+scope 未交卷复用（resumed=true）；
//      交卷只判 scope；答对且未 reveal → resolved=1，reveal 过的答对仍 0；重做不动 review_states。
//   B. 划词生词本 POST/GET/DELETE /api/marks：paper/section 存在性、text/offset 校验、去重、
//      lemma 命中 word_id、列表 exam 过滤与倒序；add-to-review 只改 due_at（level/strength/streak 不变、日志不增）、
//      未命中词返回 400。
//   C. POST /api/review/add：对 2 个词只改 due_at，review_logs 不增，added/skipped/missing 口径。
//   D. 备份/恢复 GET /api/export/backup + POST /api/import/backup：
//      计数与 DB 一致；空库 merge 往返一致且二次 merge 幂等；replace 先写安全备份再清空导入、往返一致；
//      非法输入 400 且六张用户表零变化；导入不写管线表（words/relations/examples/quiz_items 等）。
//   E. M2 既有接口回归（papers/paper/session/submit/result/wrong/stats + export/csv 不被新路由遮蔽）。
//   F. 真实库/真实 data/backups 未被写入（sha256 + mtime + 目录快照对比）。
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
const REAL_BACKUPS_DIR = path.join(ROOT, 'data', 'backups');
const TMP_DIR = path.join(process.env.TEMP || os.tmpdir(), 'wv-m3');
const TMP_DB = path.join(TMP_DIR, 'wordvault.db');
const EMPTY_DB = path.join(TMP_DIR, 'wordvault-empty.db');
const BACKUP_DIR = path.join(TMP_DIR, 'backups');
const PORT = Number(process.env.WORDVAULT_VERIFY_PORT || 8792);
const BASE = `http://127.0.0.1:${PORT}`;
const PAPER = '2026-06-1';
const OTHER_PAPER = '2015-06-1';
const EXPECT_PAPERS = 76;
const USER_TABLES = ['review_states', 'review_logs', 'error_stats', 'practice_sessions', 'wrong_book', 'text_marks'];
const PIPELINE_TABLES = ['words', 'relations', 'examples', 'quiz_items', 'senses', 'zh_gloss', 'layouts'];
const OBJECTIVE_QTYPES = new Set(['mcq', 'blank', 'match']);
const SUBJECTIVE_SECTIONS = new Set(['writing', 'translation']);

// ------------------------------------------------------------------ 结果统计
let checked = 0;
const failures = [];
const skips = [];
function check(name, cond, detail = '') {
  checked += 1;
  const d = String(detail == null ? '' : detail).slice(0, 220);
  if (cond) {
    console.log(`  [PASS] ${name}${d ? `  (${d})` : ''}`);
  } else {
    console.log(`  [FAIL] ${name}${d ? `  (${d})` : ''}`);
    failures.push(name);
  }
}
function skip(name, why) {
  skips.push(name);
  console.log(`  [SKIP] ${name}  (${why})`);
}
function section(title) { console.log(`\n[${title}]`); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const firstLine = (s) => String(s == null ? '' : s).split('\n')[0];

// ------------------------------------------------------------------ HTTP
async function http(method, p, body, headers = {}) {
  const init = { method, headers: { ...headers } };
  if (body !== undefined) {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const res = await fetch(BASE + p, init);
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* 非 JSON */ }
  return { status: res.status, headers: res.headers, json, text };
}
const GET = (p, h) => http('GET', p, undefined, h);
const POST = (p, b) => http('POST', p, b === undefined ? {} : b);
const PUT = (p, b) => http('PUT', p, b);
const DELETE = (p) => http('DELETE', p);

// ------------------------------------------------------------------ 服务端进程
let child = null;
let serverLogs = [];
async function startServer({ dbPath, examDb = REAL_EXAM_DB }) {
  serverLogs = [];
  child = spawn(process.execPath, [path.join(ROOT, 'server', 'src', 'index.js')], {
    cwd: path.join(ROOT, 'server'),
    env: {
      ...process.env,
      WORDVAULT_DB: dbPath,
      PORT: String(PORT),
      HOST: '127.0.0.1',
      WORDVAULT_EXAM_DB: examDb,
      WORDVAULT_BACKUP_DIR: BACKUP_DIR,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (d) => serverLogs.push(d.toString()));
  child.stderr.on('data', (d) => serverLogs.push(d.toString()));
  child.on('exit', (code) => serverLogs.push(`\n[server exit ${code}]\n`));
}
async function waitForHealth(timeoutMs = 30000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try {
      const r = await fetch(BASE + '/api/health');
      if (r.ok) return await r.json();
    } catch { /* 还没起来 */ }
    await sleep(150);
  }
  throw new Error('服务端在 ' + timeoutMs + 'ms 内没有就绪；日志：\n' + serverLogs.join(''));
}
async function stopServer() {
  if (!child) return;
  const proc = child;
  child = null;
  await new Promise((resolve) => {
    let done = false;
    const finish = () => { if (!done) { done = true; resolve(); } };
    proc.once('exit', finish);
    try { proc.kill(); } catch { finish(); }
    setTimeout(() => { try { proc.kill('SIGKILL'); } catch { /* ignore */ } finish(); }, 4000);
  });
  for (let i = 0; i < 40; i++) {
    try { await fetch(BASE + '/api/health'); await sleep(100); } catch { return; }
  }
}

// ------------------------------------------------------------------ SQLite 辅助
function openDb(p, readOnly = false) {
  const db = new DatabaseSync(p, readOnly ? { readOnly: true } : {});
  db.exec('PRAGMA busy_timeout = 5000');
  return db;
}
function countRows(dbPath, table) {
  const db = openDb(dbPath);
  try { return db.prepare(`SELECT COUNT(*) c FROM ${table}`).get().c; } finally { db.close(); }
}
function userCounts(dbPath) {
  const db = openDb(dbPath);
  try {
    const present = new Set(
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name),
    );
    return Object.fromEntries(USER_TABLES.map((t) => [
      t,
      present.has(t) ? db.prepare(`SELECT COUNT(*) c FROM ${t}`).get().c : null,
    ]));
  } finally { db.close(); }
}
function sha256Json(rows) {
  const h = crypto.createHash('sha256');
  for (const r of rows) h.update(JSON.stringify(r));
  return h.digest('hex');
}
/** review_states 全表指纹（M2 口径：行数 + 全字段 sha256）。 */
function reviewStatesFingerprint(dbPath) {
  const db = openDb(dbPath);
  try {
    const rows = db.prepare('SELECT * FROM review_states ORDER BY word_id').all();
    return { rows: rows.length, sha256: sha256Json(rows) };
  } finally { db.close(); }
}
/** 六张用户表全量指纹：导入失败/幂等断言用。 */
function userDataFingerprint(dbPath) {
  const db = openDb(dbPath);
  try {
    const out = {};
    out.review_states = sha256Json(db.prepare('SELECT * FROM review_states ORDER BY word_id').all());
    out.review_logs = sha256Json(db.prepare('SELECT * FROM review_logs ORDER BY id').all());
    out.error_stats = sha256Json(db.prepare('SELECT * FROM error_stats ORDER BY word_id, error_type').all());
    out.practice_sessions = sha256Json(db.prepare('SELECT * FROM practice_sessions ORDER BY id').all());
    out.wrong_book = sha256Json(db.prepare('SELECT * FROM wrong_book ORDER BY uid').all());
    out.text_marks = sha256Json(db.prepare('SELECT * FROM text_marks ORDER BY id').all());
    out.counts = Object.fromEntries(USER_TABLES.map((t) => [t, db.prepare(`SELECT COUNT(*) c FROM ${t}`).get().c]));
    return out;
  } finally { db.close(); }
}
/** 管线表指纹（导入不得写 words/relations/examples/quiz_items 等）。 */
function pipelineFingerprint(dbPath) {
  const db = openDb(dbPath);
  try {
    const counts = Object.fromEntries(PIPELINE_TABLES.map((t) => [t, db.prepare(`SELECT COUNT(*) c FROM ${t}`).get().c]));
    const wordsSha = sha256Json(db.prepare('SELECT * FROM words ORDER BY id').all());
    const quizSha = sha256Json(db.prepare('SELECT * FROM quiz_items ORDER BY id').all());
    return { counts, wordsSha, quizSha };
  } finally { db.close(); }
}
function sha256File(p) {
  return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
}
function fileStat(p) {
  const st = fs.statSync(p);
  return { size: st.size, mtimeMs: st.mtimeMs };
}
/** 目录快照：名字+大小+mtime；目录不存在返回 null。 */
function dirSnapshot(p) {
  if (!fs.existsSync(p)) return null;
  return fs.readdirSync(p).sort().map((name) => {
    const full = path.join(p, name);
    const st = fs.statSync(full);
    return { name, size: st.size, mtimeMs: st.mtimeMs };
  });
}

// ------------------------------------------------------------------ 期望值（读 exam.db / 副本）
function loadExpectedQuestions(dbPath, paperKey) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const rows = db.prepare(
      'SELECT uid, section, q_no, q_index, qtype, answer FROM exam_questions WHERE paper_key = ? ' +
      'ORDER BY CASE section ' +
      "WHEN 'listening' THEN 0 WHEN 'cloze' THEN 1 WHEN 'matching' THEN 2 WHEN 'reading1' THEN 3 " +
      "WHEN 'reading2' THEN 4 WHEN 'writing' THEN 5 WHEN 'translation' THEN 6 ELSE 9 END, q_index",
    ).all(paperKey);
    return { rows, map: new Map(rows.map((r) => [r.uid, r])) };
  } finally { db.close(); }
}
function loadSectionContent(dbPath, paperKey, section) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const row = db.prepare('SELECT content_json FROM exam_sections WHERE paper_key = ? AND section = ? LIMIT 1')
      .get(paperKey, section);
    if (!row) return null;
    try { return JSON.parse(row.content_json || '{}'); } catch { return null; }
  } finally { db.close(); }
}
/** 在 passage 里找「归一化后能命中词库」的英文 token（含 offset）。 */
function findTokenWithWord(passage, wordsDb) {
  const re = /[A-Za-z]+(?:['\u2019-][A-Za-z]+)*/g;
  let m;
  while ((m = re.exec(passage))) {
    const text = m[0];
    const normalized = text.trim().toLowerCase().replace(/^[^a-z0-9]+/, '').replace(/[^a-z0-9]+$/, '');
    if (!normalized || normalized.length < 3) continue;
    const row = wordsDb.prepare('SELECT id, lemma FROM words WHERE lemma = ?').get(normalized);
    if (row) return { text, start: m.index, end: m.index + text.length, normalized, word: row };
  }
  return null;
}
/** 在 passage 里找「归一化后不命中词库」的英文 token（用于 400 用例）。 */
function findTokenWithoutWord(passage, wordsDb) {
  const re = /[A-Za-z]+(?:['\u2019-][A-Za-z]+)*/g;
  let m;
  while ((m = re.exec(passage))) {
    const text = m[0];
    const normalized = text.trim().toLowerCase().replace(/^[^a-z0-9]+/, '').replace(/[^a-z0-9]+$/, '');
    if (!normalized || normalized.length < 4) continue;
    const row = wordsDb.prepare('SELECT id FROM words WHERE lemma = ?').get(normalized);
    if (!row) return { text, start: m.index, end: m.index + text.length, normalized };
  }
  return null;
}
function forbiddenKeysInQuestions(questions) {
  const bad = [];
  for (const q of questions || []) {
    if (Object.prototype.hasOwnProperty.call(q, 'answer')) bad.push(q.uid + '.answer');
    if (Object.prototype.hasOwnProperty.call(q, 'analysis_text')) bad.push(q.uid + '.analysis_text');
    if (Object.prototype.hasOwnProperty.call(q, 'answer_provenance')) bad.push(q.uid + '.answer_provenance');
  }
  return bad;
}
/** 备份对象去掉易变字段后做语义比较（导出两次 exported_at 必然不同）。 */
function backupComparable(b) {
  return {
    version: b.version,
    counts: b.counts,
    review_states: b.review_states,
    review_logs: b.review_logs,
    error_stats: b.error_stats,
    practice_sessions: b.practice_sessions,
    wrong_book: b.wrong_book,
    text_marks: b.text_marks,
  };
}
function backupEquals(a, b) {
  return JSON.stringify(backupComparable(a)) === JSON.stringify(backupComparable(b));
}

// ================================================================== 主流程
async function main() {
  console.log('词穹 WordVault —— M3 错题重做 / 划词生词本 / 备份恢复 后端验证');
  console.log('项目根: ' + ROOT);
  console.log('临时用户库: ' + TMP_DB);
  console.log('空库(模拟重建): ' + EMPTY_DB);
  console.log('安全备份目录: ' + BACKUP_DIR);
  console.log('内容库(只读): ' + REAL_EXAM_DB);

  // ---------------------------------------------------------------- 0 前置
  section('0 前置检查与副本准备');
  check('真实用户库存在', fs.existsSync(REAL_USER_DB), REAL_USER_DB);
  check('内容库 exam.db 存在', fs.existsSync(REAL_EXAM_DB), REAL_EXAM_DB);
  if (!fs.existsSync(REAL_USER_DB) || !fs.existsSync(REAL_EXAM_DB)) throw new Error('前置文件缺失，无法验证');
  const walPath = REAL_USER_DB + '-wal';
  if (fs.existsSync(walPath) && fs.statSync(walPath).size > 0) {
    throw new Error('真实库还有未合并的 -wal（服务端可能正在运行）。请先停掉后端再跑验证，避免副本不一致。');
  }
  const realDbHashBefore = sha256File(REAL_USER_DB);
  const realDbStatBefore = fileStat(REAL_USER_DB);
  const realWalStatBefore = fs.existsSync(walPath) ? fileStat(walPath) : null;
  const realBackupsBefore = dirSnapshot(REAL_BACKUPS_DIR);

  if (fs.existsSync(TMP_DIR)) fs.rmSync(TMP_DIR, { recursive: true, force: true });
  fs.mkdirSync(TMP_DIR, { recursive: true });
  fs.mkdirSync(BACKUP_DIR, { recursive: true });
  for (const s of ['', '-wal', '-shm']) {
    for (const base of [TMP_DB, EMPTY_DB]) {
      const p = base + s;
      if (fs.existsSync(p)) fs.unlinkSync(p);
    }
  }
  fs.copyFileSync(REAL_USER_DB, TMP_DB);
  fs.copyFileSync(REAL_USER_DB, EMPTY_DB);
  check('用户库副本已生成', fs.statSync(TMP_DB).size === fs.statSync(REAL_USER_DB).size);

  const expected = loadExpectedQuestions(REAL_EXAM_DB, PAPER);
  check(`期望题库：${PAPER} 共 57 题`, expected.rows.length === 57, String(expected.rows.length));
  const scopeUids = expected.rows.map((q) => q.uid);
  const objective = scopeUids.filter((uid) => {
    const q = expected.map.get(uid);
    return OBJECTIVE_QTYPES.has(q.qtype) && q.answer;
  });
  check('objective 55 题 / 主观 2 题（exam.db 口径）',
    objective.length === 55 && scopeUids.length - objective.length === 2,
    `objective=${objective.length}`);
  const answerOf = (uid) => expected.map.get(uid).answer;
  const wrongLetterOf = (uid) => (answerOf(uid) === 'A' ? 'B' : 'A');
  const otherPaperQ = loadExpectedQuestions(REAL_EXAM_DB, OTHER_PAPER);
  const foreignUid = otherPaperQ.rows.length ? otherPaperQ.rows[0].uid : `${OTHER_PAPER}:listening:1`;

  // ---------------------------------------------------------------- 副本预置（只写副本）
  // 1) 选出划词用的真实 passage token；2) 给「划词加入复习」的命中词预置一条已学习状态；
  // 3) 把空库副本的六张用户表清空（review_* 等已存在；practice_* 由启动迁移新建）。
  const reading1 = loadSectionContent(REAL_EXAM_DB, PAPER, 'reading1');
  const reading2 = loadSectionContent(REAL_EXAM_DB, PAPER, 'reading2');
  check('reading1/reading2 passage 可读', !!(reading1 && reading1.passage && reading2 && reading2.passage));

  const setupDb = openDb(TMP_DB);
  let markHit1;
  let markHit2;
  let markMiss;
  let reviewA;
  let reviewB;
  try {
    markHit1 = findTokenWithWord(reading1.passage, setupDb);
    markHit2 = findTokenWithWord(reading2.passage, setupDb);
    markMiss = findTokenWithoutWord(reading1.passage, setupDb);
    reviewA = setupDb.prepare('SELECT id, lemma FROM words WHERE lemma = ?').get('abandon');
    reviewB = setupDb.prepare('SELECT id, lemma FROM words WHERE lemma = ?').get('impose');
    check('划词命中 sample 1 存在', !!markHit1, markHit1 && `"${markHit1.text}" → ${markHit1.normalized}#${markHit1.word.id}`);
    check('划词命中 sample 2 存在（reading2）', !!markHit2, markHit2 && `"${markHit2.text}" → ${markHit2.normalized}#${markHit2.word.id}`);
    check('划词未命中 sample 存在', !!markMiss, markMiss && `"${markMiss.text}"`);
    check('review/add 用词存在（abandon/impose）', !!(reviewA && reviewB),
      `${reviewA && reviewA.id}/${reviewB && reviewB.id}`);
    if (!markHit1 || !markHit2 || !markMiss || !reviewA || !reviewB) {
      throw new Error('副本预置所需的样本不足，无法继续');
    }
    // 让「划词加入复习」的断言有意义：该词预置成已学习状态（level 4 / streak 3 / strength 0.62）
    setupDb.prepare(
      'UPDATE review_states SET level = 4, streak = 3, strength = 0.62, total_reviews = 5, ' +
      'total_correct = 3, due_at = ? WHERE word_id = ?',
    ).run('2030-01-01T00:00:00Z', markHit2.word.id);
  } finally {
    setupDb.close();
  }

  const emptySetup = openDb(EMPTY_DB);
  try {
    const hadStates = emptySetup.prepare('SELECT COUNT(*) c FROM review_states').get().c;
    emptySetup.prepare('DELETE FROM review_states').run();
    emptySetup.prepare('DELETE FROM review_logs').run();
    emptySetup.prepare('DELETE FROM error_stats').run();
    check('空库副本已清空 review_states/review_logs/error_stats',
      hadStates > 0 && emptySetup.prepare('SELECT COUNT(*) c FROM review_states').get().c === 0,
      `原 ${hadStates} 行`);
  } finally {
    emptySetup.close();
  }

  const tmpCountsBefore = userCounts(TMP_DB); // practice_* 此时还不存在，只查已有三表
  console.log('  副本现有用户记录: ' + JSON.stringify(tmpCountsBefore));

  // ================================================================ 阶段 A：有数据的副本
  section('A0 启动服务（启动迁移 + 题库）');
  await startServer({ dbPath: TMP_DB });
  const health = await waitForHealth();
  check('/api/health ok', health.ok === true);
  check('/api/health examDb.status = ok 且 papers = 76',
    health.examDb && health.examDb.status === 'ok' && health.examDb.papers === EXPECT_PAPERS,
    JSON.stringify(health.examDb || {}));
  check('/api/health 既有字段未破坏（words/lit/builtAt/db）',
    typeof health.words === 'number' && typeof health.lit === 'number' &&
    typeof health.builtAt === 'string' && typeof health.db === 'string',
    `words=${health.words} lit=${health.lit}`);
  const afterMigrate = openDb(TMP_DB);
  let userVersion;
  let practiceTables;
  try {
    userVersion = afterMigrate.prepare('PRAGMA user_version').get().user_version;
    practiceTables = ['practice_sessions', 'wrong_book', 'text_marks'].every((t) =>
      !!afterMigrate.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name = ?").get(t));
  } finally { afterMigrate.close(); }
  check('启动迁移 user_version = 1', userVersion === 1, String(userVersion));
  check('启动迁移建 practice_sessions/wrong_book/text_marks', practiceTables);

  // ---------------------------------------------------------------- A1 基础练习产生错题
  section('A1 整卷练习交卷 → wrong_book（重做前置）');
  let r = await POST('/api/practice/sessions', { paper_key: PAPER, mode: 'full' });
  check('建整卷会话（201/200）', r.status === 201 || r.status === 200, `status=${r.status}`);
  const fullSession = r.json.session;
  const correctUids = objective.slice(0, 20);
  const wrongUids = objective.slice(20, 30);
  const answersFull = {};
  for (const uid of correctUids) answersFull[uid] = answerOf(uid);
  for (const uid of wrongUids) answersFull[uid] = wrongLetterOf(uid);
  r = await PUT(`/api/practice/sessions/${fullSession.id}`, { answers: answersFull, elapsed_sec: 42, state_revision: 1 });
  check('自动保存 200', r.status === 200, `status=${r.status}`);
  const reviewBaseline = reviewStatesFingerprint(TMP_DB);
  r = await POST(`/api/practice/sessions/${fullSession.id}/submit`);
  check('交卷 200 且 correct=20 / wrong=10',
    r.status === 200 && r.json.correct === 20 && r.json.wrong === 10,
    JSON.stringify({ s: r.status, c: r.json && r.json.correct, w: r.json && r.json.wrong }));
  check('wrong_book 入本 10 题', countRows(TMP_DB, 'wrong_book') === 10, String(countRows(TMP_DB, 'wrong_book')));
  const reviewAfterFull = reviewStatesFingerprint(TMP_DB);
  check('整卷交卷后 review_states 未变（SRS 红线）',
    reviewAfterFull.rows === reviewBaseline.rows && reviewAfterFull.sha256 === reviewBaseline.sha256);

  // ---------------------------------------------------------------- A2 错题重做
  section('A2 POST /api/practice/redo（错题重做会话）');
  const redoRevealedUid = wrongUids[0]; // 先 reveal 再答对 → resolved 保持 0
  const redoCleanUid = wrongUids[1];    // 答对且未 reveal → resolved=1
  r = await POST('/api/practice/redo', { paper_key: PAPER, uids: [redoCleanUid, redoRevealedUid], mode: 'wrong' });
  check('redo 201 且返回 session_id', (r.status === 201 || r.status === 200) && r.json.session_id > 0,
    `status=${r.status} id=${r.json && r.json.session_id}`);
  const redoSessionId = r.json.session_id;
  check('redo 会话 mode = wrong 且 resumed = false',
    r.json.session.mode === 'wrong' && r.json.resumed === false,
    `mode=${r.json.session.mode} resumed=${r.json.resumed}`);
  const redoScope = [redoRevealedUid, redoCleanUid]; // 套卷题序（wrongUids 本身就是题序）
  r = await GET(`/api/practice/sessions/${redoSessionId}`);
  check('GET redo 会话 200 且只含 scope 内 2 题',
    r.status === 200 && r.json.questions.length === 2 && r.json.session.mode === 'wrong',
    `questions=${r.json && r.json.questions && r.json.questions.length} mode=${r.json && r.json.session && r.json.session.mode}`);
  check('redo 会话题目严格等于 uids 且按套卷题序',
    r.json.questions.map((q) => q.uid).join(',') === redoScope.join(','),
    r.json.questions.map((q) => q.uid).join(','));
  check('redo 会话 sections 只含 scope 内题型', r.json.sections.length === 1, `sections=${r.json.sections.length}`);
  check('redo 会话题面不含答案/解析（防泄题）', forbiddenKeysInQuestions(r.json.questions).length === 0);
  r = await POST('/api/practice/redo', { paper_key: PAPER, uids: [redoCleanUid, redoRevealedUid], mode: 'wrong_redo' });
  check('同 paper+同 scope 未交卷重做会话复用（resumed=true）',
    r.json.resumed === true && r.json.session_id === redoSessionId, `id=${r.json.session_id}`);
  r = await POST('/api/practice/redo', { paper_key: PAPER, uids: [redoCleanUid, redoCleanUid, redoRevealedUid], mode: 'wrong' });
  check('重复 uid 去重后仍复用同一会话', r.json.resumed === true && r.json.session_id === redoSessionId);

  r = await POST('/api/practice/redo', { paper_key: PAPER, uids: [foreignUid], mode: 'wrong' });
  check('跨套卷 uid → 400', r.status === 400 && !!r.json.error, `status=${r.status} ${r.json && r.json.error}`);
  r = await POST('/api/practice/redo', { paper_key: '2099-01-1', uids: [redoCleanUid], mode: 'wrong' });
  check('不存在套卷 → 404', r.status === 404, String(r.status));
  r = await POST('/api/practice/redo', { paper_key: PAPER, uids: [], mode: 'wrong' });
  check('空 uids → 400', r.status === 400, String(r.status));
  r = await POST('/api/practice/redo', { paper_key: PAPER, uids: 'x', mode: 'wrong' });
  check('uids 非数组 → 400', r.status === 400, String(r.status));
  r = await POST('/api/practice/redo', { paper_key: PAPER, uids: [redoCleanUid], mode: 'full' });
  check("非法 mode（非 wrong/wrong_redo）→ 400", r.status === 400, String(r.status));

  r = await POST(`/api/practice/sessions/${redoSessionId}/reveal`, { uid: redoRevealedUid });
  check('重做会话 reveal 返回答案', r.status === 200 && r.json.answer === answerOf(redoRevealedUid),
    `answer=${r.json && r.json.answer}`);
  r = await PUT(`/api/practice/sessions/${redoSessionId}`, {
    answers: { [redoRevealedUid]: answerOf(redoRevealedUid), [redoCleanUid]: answerOf(redoCleanUid) }, elapsed_sec: 9,
  });
  check('重做会话保存答案 200', r.status === 200, String(r.status));
  r = await POST(`/api/practice/sessions/${redoSessionId}/submit`);
  check('重做交卷只判 scope 内 2 题（correct=2 / wrong=0 / unanswered=0）',
    r.status === 200 && r.json.correct === 2 && r.json.wrong === 0 && r.json.unanswered === 0,
    JSON.stringify({ s: r.status, c: r.json && r.json.correct, w: r.json && r.json.wrong, u: r.json && r.json.unanswered }));
  check('result.detail 仅含 scope 内 2 题', r.json && r.json.detail && Object.keys(r.json.detail).length === 2,
    String(r.json && r.json.detail && Object.keys(r.json.detail).length));

  const wrongDb = openDb(TMP_DB);
  let wrongMap;
  try {
    wrongMap = new Map(wrongDb.prepare('SELECT * FROM wrong_book').all().map((w) => [w.uid, w]));
  } finally { wrongDb.close(); }
  check('答对且未 reveal 的错题 → resolved=1', wrongMap.get(redoCleanUid).resolved === 1,
    `uid=${redoCleanUid} resolved=${wrongMap.get(redoCleanUid).resolved}`);
  check('已 reveal 后答对的错题 → resolved 保持 0', wrongMap.get(redoRevealedUid).resolved === 0,
    `uid=${redoRevealedUid} resolved=${wrongMap.get(redoRevealedUid).resolved}`);
  check('重做不重置 wrong_count（两题仍为 1）',
    wrongMap.get(redoCleanUid).wrong_count === 1 && wrongMap.get(redoRevealedUid).wrong_count === 1);
  const reviewAfterRedo = reviewStatesFingerprint(TMP_DB);
  check('重做交卷后 review_states 仍未变（SRS 红线）',
    reviewAfterRedo.rows === reviewBaseline.rows && reviewAfterRedo.sha256 === reviewBaseline.sha256,
    `sha=${reviewAfterRedo.sha256.slice(0, 12)}`);
  r = await GET(`/api/practice/sessions/${redoSessionId}`);
  check('已交卷 redo 会话 GET 仍只回 2 题且不含答案',
    r.json.questions.length === 2 && forbiddenKeysInQuestions(r.json.questions).length === 0);
  r = await POST('/api/practice/redo', { paper_key: PAPER, uids: [redoCleanUid, redoRevealedUid], mode: 'wrong' });
  check('已交卷后同 selection 重做 → 新建会话（resumed=false）',
    r.json.resumed === false && r.json.session_id !== redoSessionId, `id=${r.json.session_id}`);
  r = await GET('/api/practice/wrong?only_unresolved=1');
  check('only_unresolved=1 降为 9 题', r.json.wrong.length === 9, String(r.json && r.json.wrong && r.json.wrong.length));

  // ---------------------------------------------------------------- A3 划词生词本
  section('A3 POST/GET/DELETE /api/marks（划词生词本）');
  const mark1Body = {
    paper_key: PAPER, section: 'reading1', passage_index: 0,
    start_offset: markHit1.start, end_offset: markHit1.end, text: markHit1.text,
  };
  r = await POST('/api/marks', mark1Body);
  check('新增划词 201 且字段回显',
    r.status === 201 && r.json.mark && r.json.mark.paper_key === PAPER &&
    r.json.mark.section === 'reading1' && r.json.mark.passage_index === 0 &&
    r.json.mark.start_offset === markHit1.start && r.json.mark.end_offset === markHit1.end &&
    r.json.mark.text === markHit1.text && typeof r.json.mark.created_at === 'string',
    JSON.stringify(r.json && r.json.mark));
  const mark1Id = r.json.mark.id;
  check('划词归一化命中 words.lemma → word_id / word_lemma',
    r.json.mark.word_id === markHit1.word.id && r.json.mark.word_lemma === markHit1.normalized,
    `word_id=${r.json.mark.word_id} lemma=${r.json.mark.word_lemma}`);
  r = await POST('/api/marks', mark1Body);
  check('重复 POST 去重（deduped=true、同 id、created=false）',
    r.status === 200 && r.json.deduped === true && r.json.mark.id === mark1Id && r.json.created === false,
    JSON.stringify({ s: r.status, d: r.json && r.json.deduped }));
  r = await GET('/api/marks?exam=cet6');
  check('GET /api/marks?exam=cet6 200 且含该标记',
    r.status === 200 && r.json.marks.some((m) => m.id === mark1Id),
    `count=${r.json && r.json.marks && r.json.marks.length}`);
  const markView = r.json.marks.find((m) => m.id === mark1Id);
  check('mark 列表字段齐全（id/paper_key/section/offset/text/word_id/word_lemma/created_at）',
    ['id', 'paper_key', 'section', 'passage_index', 'start_offset', 'end_offset', 'text', 'word_id', 'word_lemma', 'created_at']
      .every((k) => markView && k in markView));
  r = await GET('/api/marks?exam=cet4');
  check('exam 过滤生效（cet4 无套卷 → 0 条）', r.status === 200 && r.json.marks.length === 0,
    `count=${r.json && r.json.marks && r.json.marks.length}`);
  r = await GET('/api/marks');
  check('GET /api/marks（不带 exam）200', r.status === 200 && Array.isArray(r.json.marks));

  // 校验失败用例：全部 400/404，且不产生新标记
  const markCountBeforeInvalid = countRows(TMP_DB, 'text_marks');
  r = await POST('/api/marks', { ...mark1Body, text: '   ' });
  check('text 全空白 → 400', r.status === 400, String(r.status));
  r = await POST('/api/marks', { ...mark1Body, text: 'a'.repeat(201), start_offset: 0, end_offset: 201 });
  check('text trim 后 >200 字符 → 400', r.status === 400, String(r.status));
  r = await POST('/api/marks', { ...mark1Body, end_offset: markHit1.start + markHit1.text.length + 1 });
  check('offset 与 text 长度不一致 → 400', r.status === 400, String(r.status));
  r = await POST('/api/marks', { ...mark1Body, start_offset: -1, end_offset: markHit1.end });
  check('start_offset < 0 → 400', r.status === 400, String(r.status));
  r = await POST('/api/marks', { ...mark1Body, text: '', start_offset: 5, end_offset: 5 });
  check('start ≥ end / 空 text → 400', r.status === 400, String(r.status));
  r = await POST('/api/marks', { ...mark1Body, section: 'bogus' });
  check('section 不存在 → 400', r.status === 400, String(r.status));
  r = await POST('/api/marks', { ...mark1Body, paper_key: '2099-01-1' });
  check('paper 不存在 → 404', r.status === 404, String(r.status));
  check('非法划词未落库', countRows(TMP_DB, 'text_marks') === markCountBeforeInvalid,
    `${countRows(TMP_DB, 'text_marks')}`);

  r = await DELETE(`/api/marks/${mark1Id}`);
  check('DELETE /api/marks/:id → ok:true', r.status === 200 && r.json.ok === true, String(r.status));
  r = await DELETE(`/api/marks/${mark1Id}`);
  check('删除不存在的标记 → 404', r.status === 404, String(r.status));
  r = await GET('/api/marks');
  check('删除后列表不再包含该标记', !r.json.marks.some((m) => m.id === mark1Id));

  // 命中词 + 未命中词
  r = await POST('/api/marks', {
    paper_key: PAPER, section: 'reading2', passage_index: 0,
    start_offset: markHit2.start, end_offset: markHit2.end, text: markHit2.text,
  });
  check('reading2 划词 201 且命中词库', r.status === 201 && r.json.mark.word_id === markHit2.word.id,
    `word_id=${r.json && r.json.mark && r.json.mark.word_id}`);
  const mark2Id = r.json.mark.id;
  r = await POST('/api/marks', {
    paper_key: PAPER, section: 'reading1', passage_index: 0,
    start_offset: markMiss.start, end_offset: markMiss.end, text: markMiss.text,
  });
  check('未命中词库的划词 201 且 word_id=null', r.status === 201 && r.json.mark.word_id === null,
    `"${r.json && r.json.mark && r.json.mark.text}" word_id=${r.json && r.json.mark && r.json.mark.word_id}`);
  const markMissId = r.json.mark.id;

  // add-to-review：只改 due_at
  const stateBefore = (() => {
    const db = openDb(TMP_DB);
    try { return db.prepare('SELECT * FROM review_states WHERE word_id = ?').get(markHit2.word.id); } finally { db.close(); }
  })();
  const logsBeforeMarkReview = countRows(TMP_DB, 'review_logs');
  r = await POST(`/api/marks/${mark2Id}/add-to-review`);
  check('划词 add-to-review 200', r.status === 200 && r.json.ok === true && r.json.word_id === markHit2.word.id,
    JSON.stringify(r.json));
  const stateAfter = (() => {
    const db = openDb(TMP_DB);
    try { return db.prepare('SELECT * FROM review_states WHERE word_id = ?').get(markHit2.word.id); } finally { db.close(); }
  })();
  check('add-to-review 只改 due_at（level/streak/strength/total_reviews 不变）',
    stateAfter.level === stateBefore.level && stateAfter.streak === stateBefore.streak &&
    stateAfter.strength === stateBefore.strength && stateAfter.total_reviews === stateBefore.total_reviews &&
    stateAfter.total_correct === stateBefore.total_correct && stateAfter.due_at !== stateBefore.due_at,
    `due ${stateBefore.due_at} → ${stateAfter.due_at}`);
  const dueDelta = Math.abs(Date.parse(stateAfter.due_at) - Date.now());
  check('add-to-review 后 due_at ≈ now（±120s）', dueDelta < 120000, `${Math.round(dueDelta / 1000)}s`);
  check('add-to-review 不写 review_logs', countRows(TMP_DB, 'review_logs') === logsBeforeMarkReview,
    `${logsBeforeMarkReview} → ${countRows(TMP_DB, 'review_logs')}`);
  r = await POST(`/api/marks/${markMissId}/add-to-review`);
  check('未命中词库的划词 add-to-review → 400', r.status === 400, `status=${r.status} ${r.json && r.json.error}`);
  r = await POST('/api/marks/999999/add-to-review');
  check('不存在的标记 add-to-review → 404', r.status === 404, String(r.status));

  // ---------------------------------------------------------------- A4 review/add
  section('A4 POST /api/review/add（通用加入复习）');
  r = await POST('/api/review/round', {
    word_id: reviewA.id,
    answers: [{ item_type: 'meaning_en2zh', correct: true }, { item_type: 'spelling', correct: true }],
  });
  check('先为词 A 结算一轮（产生 review_logs）', r.status === 200, `status=${r.status}`);
  r = await POST('/api/review/round', {
    word_id: reviewB.id,
    answers: [{ item_type: 'meaning_en2zh', correct: true }, { item_type: 'spelling', correct: true }],
  });
  check('先为词 B 结算一轮（产生 review_logs，且 due_at 不在现在）', r.status === 200, `status=${r.status}`);
  const logsBeforeAdd = countRows(TMP_DB, 'review_logs');
  const errorsBeforeAdd = countRows(TMP_DB, 'error_stats');
  check('review_logs 基线 4 条', logsBeforeAdd === 4, String(logsBeforeAdd));
  const statesBeforeAdd = (() => {
    const db = openDb(TMP_DB);
    try {
      return {
        A: db.prepare('SELECT * FROM review_states WHERE word_id = ?').get(reviewA.id),
        B: db.prepare('SELECT * FROM review_states WHERE word_id = ?').get(reviewB.id),
        C: db.prepare('SELECT * FROM review_states WHERE word_id = 1').get(),
      };
    } finally { db.close(); }
  })();
  r = await POST('/api/review/add', { word_ids: [reviewA.id, reviewB.id, reviewA.id, 99999999] });
  check('review/add 200 且 added=2 / skipped=1 / missing=1',
    r.status === 200 && r.json.added === 2 && r.json.skipped === 1 && r.json.missing === 1,
    JSON.stringify(r.json));
  const statesAfterAdd = (() => {
    const db = openDb(TMP_DB);
    try {
      return {
        A: db.prepare('SELECT * FROM review_states WHERE word_id = ?').get(reviewA.id),
        B: db.prepare('SELECT * FROM review_states WHERE word_id = ?').get(reviewB.id),
        C: db.prepare('SELECT * FROM review_states WHERE word_id = 1').get(),
      };
    } finally { db.close(); }
  })();
  const invariantOk = (a, b) => a.level === b.level && a.streak === b.streak && a.strength === b.strength &&
    a.total_reviews === b.total_reviews && a.total_correct === b.total_correct && a.mastering === b.mastering;
  check('review/add 对 A/B 只改 due_at（level/streak/strength/total_* 不变）',
    invariantOk(statesBeforeAdd.A, statesAfterAdd.A) && invariantOk(statesBeforeAdd.B, statesAfterAdd.B) &&
    statesAfterAdd.A.due_at !== statesBeforeAdd.A.due_at && statesAfterAdd.B.due_at !== statesBeforeAdd.B.due_at,
    `A ${statesBeforeAdd.A.due_at}→${statesAfterAdd.A.due_at}`);
  check('review/add 后 due_at ≈ now（±120s）',
    Math.abs(Date.parse(statesAfterAdd.A.due_at) - Date.now()) < 120000 &&
    Math.abs(Date.parse(statesAfterAdd.B.due_at) - Date.now()) < 120000);
  check('review/add 未改无关词（word_id=1）',
    JSON.stringify(statesBeforeAdd.C) === JSON.stringify(statesAfterAdd.C));
  check('review/add 不增 review_logs', countRows(TMP_DB, 'review_logs') === logsBeforeAdd,
    `${logsBeforeAdd} → ${countRows(TMP_DB, 'review_logs')}`);
  check('review/add 不写 error_stats', countRows(TMP_DB, 'error_stats') === errorsBeforeAdd);
  r = await POST('/api/review/add', { word_ids: 'x' });
  check('word_ids 非数组 → 400', r.status === 400, String(r.status));
  r = await POST('/api/review/add', { word_ids: [] });
  check('空数组 → 200 且 added=0', r.status === 200 && r.json.added === 0, String(r.status));
  r = await POST('/api/review/add', { word_ids: ['abc', null] });
  check('非法 id 计入 missing', r.status === 200 && r.json.added === 0 && r.json.missing === 2,
    JSON.stringify(r.json));
  r = await POST('/api/review/add', { word_ids: [reviewA.id] });
  check('再次加入同一词幂等（added=1，不写日志）',
    r.status === 200 && r.json.added === 1 && countRows(TMP_DB, 'review_logs') === logsBeforeAdd);

  // ---------------------------------------------------------------- A5 备份导出
  section('A5 GET /api/export/backup（只导出个人记录）');
  const countsBeforeExport = userCounts(TMP_DB);
  r = await GET('/api/export/backup');
  check('GET backup 200 且 version = 1',
    r.status === 200 && r.json.version === 1 && typeof r.json.exported_at === 'string',
    `version=${r.json && r.json.version} bytes=${Buffer.byteLength(r.text)}`);
  const backup = r.json;
  check('backup 不含词库/题库字段（无 words/exam 顶层键）',
    !('words' in backup) && !('exam_questions' in backup) && !('relations' in backup));
  let countsOk = true;
  const countMismatch = [];
  for (const t of USER_TABLES) {
    const dbCount = countsBeforeExport[t];
    const arrLen = Array.isArray(backup[t]) ? backup[t].length : -1;
    if (backup.counts[t] !== dbCount || arrLen !== dbCount) {
      countsOk = false;
      countMismatch.push(`${t}: db=${dbCount} counts=${backup.counts[t]} arr=${arrLen}`);
    }
  }
  check('backup.counts / 数组长度与 DB 逐表一致', countsOk, countMismatch.join('; '));
  check('review_states 按 lemma 导出（无 word_id）',
    backup.review_states.length === countsBeforeExport.review_states &&
    backup.review_states.every((s) => typeof s.lemma === 'string' && !('word_id' in s)),
    `rows=${backup.review_states.length}`);
  check('review_logs/error_stats 按 lemma 导出（无 word_id）',
    backup.review_logs.every((l) => 'word_lemma' in l && !('word_id' in l)) &&
    backup.error_stats.every((e) => 'word_lemma' in e && !('word_id' in e)));
  check('practice_sessions 保留 paper_key / scope 数组',
    backup.practice_sessions.length === countsBeforeExport.practice_sessions &&
    backup.practice_sessions.every((s) => typeof s.paper_key === 'string' && Array.isArray(s.scope) && s.scope.length > 0),
    `sessions=${backup.practice_sessions.length}`);
  check('wrong_book 以 uid 为键且字段完整',
    backup.wrong_book.length === countsBeforeExport.wrong_book &&
    backup.wrong_book.every((w) => typeof w.uid === 'string' && typeof w.paper_key === 'string' && 'resolved' in w));
  check('text_marks 保留 id/text/word_lemma',
    backup.text_marks.length === countsBeforeExport.text_marks &&
    backup.text_marks.every((m) => Number.isInteger(m.id) && typeof m.text === 'string' && 'word_lemma' in m));
  const backupBytes = Buffer.byteLength(r.text);
  check('备份响应体积合理（< 32MB）', backupBytes > 0 && backupBytes < 32 * 1024 * 1024, `${(backupBytes / 1024 / 1024).toFixed(2)} MB`);
  const SAVED_BACKUP = path.join(TMP_DIR, 'backup-export.json');
  fs.writeFileSync(SAVED_BACKUP, JSON.stringify(backup), 'utf8');
  check('备份已落盘到临时目录（供导入相位使用）', fs.existsSync(SAVED_BACKUP));
  r = await GET('/api/stats');
  check('/api/stats 增 marks 且既有字段未破坏',
    r.status === 200 && r.json.marks === countsBeforeExport.text_marks && typeof r.json.wrong === 'number' &&
    typeof r.json.practiceSubmitted === 'number' && typeof r.json.due === 'number',
    `marks=${r.json && r.json.marks} wrong=${r.json && r.json.wrong}`);
  check('/api/stats practiceSubmitted = 2（整卷 + 重做）', r.json.practiceSubmitted === 2, String(r.json.practiceSubmitted));

  // ---------------------------------------------------------------- A6 M2 回归
  section('A6 既有 M2 接口回归（papers/paper/session/submit/result/wrong/stats）');
  r = await GET('/api/exam/papers?exam=cet6');
  check('GET /api/exam/papers 200 且 76 套', r.status === 200 && r.json.papers.length === EXPECT_PAPERS,
    String(r.json && r.json.papers && r.json.papers.length));
  r = await GET(`/api/exam/paper/${PAPER}`);
  check('GET /api/exam/paper/:key 200 且 57 题、不含答案',
    r.status === 200 && r.json.questions.length === 57 && forbiddenKeysInQuestions(r.json.questions).length === 0,
    `questions=${r.json && r.json.questions && r.json.questions.length}`);
  r = await POST('/api/practice/sessions', { paper_key: PAPER, mode: 'full' });
  check('POST /api/practice/sessions 200/201', r.status === 201 || r.status === 200, String(r.status));
  const regressSessionId = r.json.session_id;
  r = await GET(`/api/practice/sessions/${regressSessionId}`);
  check('GET practice session 200（57 题）', r.status === 200 && r.json.questions.length === 57);
  const regressAnswerUid = correctUids[0];
  r = await PUT(`/api/practice/sessions/${regressSessionId}`, { answers: { [regressAnswerUid]: answerOf(regressAnswerUid) } });
  check('PUT practice session 200', r.status === 200, String(r.status));
  r = await POST(`/api/practice/sessions/${regressSessionId}/submit`);
  check('POST submit 200 且 correct=1', r.status === 200 && r.json.correct === 1,
    JSON.stringify({ s: r.status, c: r.json && r.json.correct }));
  r = await GET(`/api/practice/sessions/${regressSessionId}/result`);
  check('GET result 200', r.status === 200 && r.json.correct === 1, String(r.status));
  r = await GET('/api/practice/wrong');
  check('GET /api/practice/wrong 200', r.status === 200 && Array.isArray(r.json.wrong) && r.json.wrong.length === 10,
    String(r.json && r.json.wrong && r.json.wrong.length));
  r = await GET('/api/review/queue?size=3');
  check('GET /api/review/queue 200（M0 回归）', r.status === 200 && Array.isArray(r.json.words));
  r = await GET('/api/export/csv');
  check('GET /api/export/csv 未被新路由遮蔽（200 + 表头）',
    r.status === 200 && r.text.startsWith('lemma,phonetic,translation,major,minor'));
  r = await GET('/api/export/json');
  check('GET /api/export/json 200（既有导出未被遮蔽）', r.status === 200 && Array.isArray(r.json.rows));
  r = await GET('/api/settings');
  check('GET /api/settings 200（既有接口回归）', r.status === 200 && !!r.json.settings);
  r = await GET('/api/sky?layout=scenario');
  check('GET /api/sky 200 且 26,608 星（既有接口回归）',
    r.status === 200 && r.json.stars.length === 26608, String(r.json && r.json.stars && r.json.stars.length));

  // ---------------------------------------------------------------- A7 真实库只读
  section('A7 真实库 / 真实备份目录未被写入');
  await stopServer();
  check('真实 data/wordvault.db sha256 未变',
    sha256File(REAL_USER_DB) === realDbHashBefore, sha256File(REAL_USER_DB).slice(0, 12));
  const realDbStatAfter = fileStat(REAL_USER_DB);
  check('真实库文件大小/mtime 未变',
    realDbStatAfter.size === realDbStatBefore.size && realDbStatAfter.mtimeMs === realDbStatBefore.mtimeMs,
    `${realDbStatAfter.size}B`);
  const realWalStatAfter = fs.existsSync(walPath) ? fileStat(walPath) : null;
  check('真实库 -wal 状态未变（未产生新写入）',
    (realWalStatAfter && realWalStatAfter.size) === (realWalStatBefore && realWalStatBefore.size),
    `wal=${realWalStatAfter ? realWalStatAfter.size : 'absent'}`);
  check('真实 data/backups 目录未被写入',
    JSON.stringify(dirSnapshot(REAL_BACKUPS_DIR)) === JSON.stringify(realBackupsBefore));

  // ================================================================ 阶段 B：空库（模拟重建后恢复）
  section('B0 空库启动 + 空备份');
  await startServer({ dbPath: EMPTY_DB });
  const healthEmpty = await waitForHealth();
  check('空库服务启动 ok', healthEmpty.ok === true && healthEmpty.examDb.status === 'ok');
  const emptyCounts = userCounts(EMPTY_DB);
  check('空库六张用户表全为 0',
    USER_TABLES.every((t) => emptyCounts[t] === 0), JSON.stringify(emptyCounts));
  r = await GET('/api/export/backup');
  check('空库导出 counts 全 0', r.status === 200 && Object.values(r.json.counts).every((n) => n === 0),
    JSON.stringify(r.json && r.json.counts));

  section('B1 merge 导入到空库（往返一致 + 幂等）');
  r = await POST('/api/import/backup', { data: backup, mode: 'merge' });
  check('merge 导入 200', r.status === 200 && r.json.ok === true && r.json.mode === 'merge',
    `status=${r.status} ${r.json && r.json.error}`);
  let importCountsOk = true;
  const importMismatch = [];
  for (const t of USER_TABLES) {
    const want = backup.counts[t];
    const got = r.json.imported[t];
    const dbCount = userCounts(EMPTY_DB)[t];
    if (got !== want || dbCount !== want) { importCountsOk = false; importMismatch.push(`${t}: want=${want} imported=${got} db=${dbCount}`); }
  }
  check('merge 后逐表 imported 计数 = 导出行数 = DB 行数', importCountsOk, importMismatch.join('; '));
  check('merge 无未解析 lemma 被跳过',
    Object.entries(r.json.skipped).every(([k, v]) => k === 'duplicates' || v === 0),
    JSON.stringify(r.json.skipped));
  r = await GET('/api/export/backup');
  check('merge 后重新导出与导入前备份语义一致（逐表逐字段）',
    backupEquals(r.json, backup), 'exported_at 除外');
  const fingerprintAfterMerge = userDataFingerprint(EMPTY_DB);
  const pipelineBeforeImports = pipelineFingerprint(EMPTY_DB);
  r = await POST('/api/import/backup', { data: backup, mode: 'merge' });
  check('二次 merge 200 且 review_logs 全部按自然键去重',
    r.status === 200 && r.json.skipped.duplicates === backup.counts.review_logs,
    JSON.stringify(r.json && r.json.skipped));
  check('二次 merge 后用户表指纹不变（幂等）',
    JSON.stringify(userDataFingerprint(EMPTY_DB)) === JSON.stringify(fingerprintAfterMerge));
  r = await GET('/api/export/backup');
  check('二次 merge 后导出仍与备份一致', backupEquals(r.json, backup));

  section('B2 非法导入 → 400 且不改任何表');
  const invalidCases = [
    ['空 body', {}],
    ['mode 非法', { data: backup, mode: 'bogus' }],
    ['版本不支持', { data: { ...backup, version: 2 }, mode: 'merge' }],
    ['data 缺失', { mode: 'merge' }],
    ['数组字段缺失', { data: (() => { const d = { ...backup }; delete d.wrong_book; return d; })(), mode: 'merge' }],
    ['数组字段类型错误', { data: { ...backup, review_states: 'x' }, mode: 'merge' }],
    ['practice_sessions 项结构错误', { data: { ...backup, practice_sessions: [{ paper_key: 'x' }] }, mode: 'merge' }],
    ['text_marks 项缺 created_at', { data: { ...backup, text_marks: [{ id: 1, text: 'x' }] }, mode: 'merge' }],
    ['review_states 项缺 lemma', { data: { ...backup, review_states: [{ level: 0 }] }, mode: 'merge' }],
  ];
  const fpBeforeInvalid = userDataFingerprint(EMPTY_DB);
  let all400 = true;
  const badStatuses = [];
  for (const [label, body] of invalidCases) {
    const resp = await POST('/api/import/backup', body);
    if (resp.status !== 400) { all400 = false; badStatuses.push(`${label}:${resp.status}`); }
  }
  check('9 类非法输入全部 400', all400, badStatuses.join(', '));
  check('非法导入后六张用户表指纹不变',
    JSON.stringify(userDataFingerprint(EMPTY_DB)) === JSON.stringify(fpBeforeInvalid));
  check('非法导入不写管线表',
    JSON.stringify(pipelineFingerprint(EMPTY_DB)) === JSON.stringify(pipelineBeforeImports));

  section('B3 replace 导入（先安全备份再清空导入）');
  // 先制造一条「备份里没有」的标记，replace 后应被清掉，且安全备份应包含它
  r = await POST('/api/marks', {
    paper_key: PAPER, section: 'reading1', passage_index: 0,
    start_offset: markHit1.start, end_offset: markHit1.end, text: markHit1.text,
  });
  check('replace 前新增一条额外标记', r.status === 201, String(r.status));
  const extraMarkId = r.json.mark.id;
  const marksBeforeReplace = countRows(EMPTY_DB, 'text_marks');
  const backupsBeforeReplace = fs.readdirSync(BACKUP_DIR).length;
  r = await POST('/api/import/backup', { data: backup, mode: 'replace' });
  check('replace 导入 200 且 mode=replace', r.status === 200 && r.json.ok === true && r.json.mode === 'replace',
    `status=${r.status} ${r.json && r.json.error}`);
  check('replace 返回安全备份路径', typeof r.json.safety_backup === 'string' && r.json.safety_backup.length > 0,
    String(r.json && r.json.safety_backup));
  check('安全备份文件存在且位于临时备份目录（不写项目 data/backups）',
    !!r.json.safety_backup && fs.existsSync(r.json.safety_backup) &&
    path.resolve(r.json.safety_backup).startsWith(path.resolve(BACKUP_DIR)),
    String(r.json && r.json.safety_backup));
  let safetyJson = null;
  if (r.json.safety_backup && fs.existsSync(r.json.safety_backup)) {
    safetyJson = JSON.parse(fs.readFileSync(r.json.safety_backup, 'utf8'));
  }
  check('安全备份内容 = 导入前状态（含额外标记）',
    !!safetyJson && safetyJson.version === 1 && safetyJson.counts.text_marks === marksBeforeReplace &&
    safetyJson.text_marks.some((m) => m.id === extraMarkId),
    JSON.stringify(safetyJson && safetyJson.counts));
  check('安全备份文件数 +1', fs.readdirSync(BACKUP_DIR).length === backupsBeforeReplace + 1,
    `${backupsBeforeReplace} → ${fs.readdirSync(BACKUP_DIR).length}`);
  let replaceCountsOk = true;
  const replaceMismatch = [];
  for (const t of USER_TABLES) {
    const want = backup.counts[t];
    const got = r.json.imported[t];
    const dbCount = userCounts(EMPTY_DB)[t];
    if (got !== want || dbCount !== want) { replaceCountsOk = false; replaceMismatch.push(`${t}: want=${want} imported=${got} db=${dbCount}`); }
  }
  check('replace 后逐表 imported 计数 = 导出行数 = DB 行数', replaceCountsOk, replaceMismatch.join('; '));
  const dbAfterReplace = openDb(EMPTY_DB);
  let extraGone;
  try {
    extraGone = !dbAfterReplace.prepare('SELECT 1 FROM text_marks WHERE id = ?').get(extraMarkId);
  } finally { dbAfterReplace.close(); }
  check('replace 清掉了备份外的额外标记（按 id 查询为空）', extraGone === true, `id=${extraMarkId}`);
  r = await GET('/api/export/backup');
  check('replace 后重新导出与备份语义一致（逐表逐字段）', backupEquals(r.json, backup));
  check('replace 不写管线表',
    JSON.stringify(pipelineFingerprint(EMPTY_DB)) === JSON.stringify(pipelineBeforeImports));
  const fingerprintAfterReplace = userDataFingerprint(EMPTY_DB);
  const backupsBeforeInvalidReplace = fs.readdirSync(BACKUP_DIR).length;
  r = await POST('/api/import/backup', { data: { ...backup, version: 9 }, mode: 'replace' });
  check('replace 模式非法输入 → 400', r.status === 400, String(r.status));
  check('replace 校验失败不写安全备份、不改表',
    fs.readdirSync(BACKUP_DIR).length === backupsBeforeInvalidReplace &&
    JSON.stringify(userDataFingerprint(EMPTY_DB)) === JSON.stringify(fingerprintAfterReplace));
  await stopServer();

  // ---------------------------------------------------------------- 阶段 C：真实库最终校验
  section('C 最终校验：真实库未写 / 临时库可用');
  check('真实 data/wordvault.db sha256 最终未变（第二次）',
    sha256File(REAL_USER_DB) === realDbHashBefore);
  check('真实 data/backups 目录最终未被写入',
    JSON.stringify(dirSnapshot(REAL_BACKUPS_DIR)) === JSON.stringify(realBackupsBefore));
  check('临时副本库与空库均可打开（quick_check）',
    (() => {
      for (const p of [TMP_DB, EMPTY_DB]) {
        const db = openDb(p);
        try { const row = db.prepare('PRAGMA quick_check').get(); if (!row || row.quick_check !== 'ok') return false; } finally { db.close(); }
      }
      return true;
    })());

  // ---------------------------------------------------------------- 汇总
  console.log('\n' + '='.repeat(72));
  if (failures.length) {
    console.log(`FAIL: ${failures.length}/${checked} 项失败`);
    for (const f of failures) console.log('  - ' + f);
    if (serverLogs.length) {
      console.log('\n--- 服务端日志（尾部 60 行）---');
      console.log(serverLogs.join('').split('\n').slice(-60).join('\n'));
    }
    return 1;
  }
  console.log(`PASS: ${checked}/${checked} 项全部通过` + (skips.length ? `（SKIP ${skips.length} 项：${skips.join('、')}）` : ''));
  console.log(`临时用户库: ${TMP_DB} / 空库: ${EMPTY_DB}（真实库未修改）`);
  console.log(`备份文件: ${SAVED_BACKUP}（${(backupBytes / 1024 / 1024).toFixed(2)} MB）`);
  return 0;
}

let code = 1;
try {
  code = await main();
} catch (err) {
  console.error('\n验证脚本自身出错: ' + (err && err.stack ? err.stack : err));
  if (serverLogs.length) {
    console.error('\n--- 服务端日志 ---');
    console.error(serverLogs.join(''));
  }
  code = 1;
} finally {
  await stopServer();
}
process.exitCode = code;
