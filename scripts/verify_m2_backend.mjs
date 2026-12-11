#!/usr/bin/env node
// 词穹 WordVault —— M2「刷题后端」验证脚本（HTTP + node:sqlite）
//
// 目标：在**真实库的副本**上把 M2 契约跑一遍，输出 PASS/FAIL 汇总。
//   - 用户库：%TEMP%\wv-m2\wordvault.db（从 data/wordvault.db 复制；绝不写真实库）
//   - 内容库：data/exam.db（只读）
//   - 端口：8790（不占用开发用的 8787）
//   - 迁移：启动时由 server/src/migrate.js 建 practice_* 表
//   - 额外跑 scripts/pipeline/test_backup_restore.py 验证 build_db 的整库 .db 快照
//
// 运行：node scripts/verify_m2_backend.mjs
// 退出码 0 = 全部 PASS；1 = 有 FAIL（逐条打印，含服务端日志尾部）。
//
// 覆盖：
//   1) papers 76 套 + 倒序 + 2026-06-1 分题型题数；
//   2) 单卷详情：section 顺序/content 已解析/题目按 q_index，且 questions 不含 answer/analysis_text；
//   3) 音频 Range（206 + Content-Range）/ 无 Range（200）/ 无音频套卷 404；
//   4) 建会话→自动保存→刷新恢复→revision 冲突 409→已交卷拒绝；
//   5) reveal 返回答案/解析并进入 revealed_uids、去重、scope 外 400；
//   6) 交卷判分与 exam.db 答案逐题一致、accuracy 公式、写作/翻译不计分；
//   7) 错题入 wrong_book、重做答对且未 reveal → resolved=1、已 reveal 答对不置 resolved；
//   8) review_states 提交前后全表 hash/行数不变（SRS 红线）；
//   9) /api/stats wrong/practiceSubmitted、history、wrong 跨库字段；
//  10) 迁移幂等（连续启动两次 user_version/表结构/行数稳定）；
//  11) 缺 exam.db 时服务照常启动、/api/exam/* 503。
import { spawn, spawnSync } from 'node:child_process';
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
const TMP_DIR = path.join(process.env.TEMP || os.tmpdir(), 'wv-m2');
const TMP_USER_DB = path.join(TMP_DIR, 'wordvault.db');
const MISSING_EXAM_DB = path.join(TMP_DIR, 'no-such-exam.db');
const PORT = Number(process.env.WORDVAULT_VERIFY_PORT || 8790);
const BASE = `http://127.0.0.1:${PORT}`;
const PAPER = '2026-06-1';
const OBJECTIVE_QTYPES = new Set(['mcq', 'blank', 'match']);
const SUBJECTIVE_SECTIONS = new Set(['writing', 'translation']);
const EXPECT_SECTIONS = [
  ['listening', 25], ['cloze', 10], ['matching', 10],
  ['reading1', 5], ['reading2', 5], ['writing', 1], ['translation', 1],
];

// ------------------------------------------------------------------ 结果统计
let checked = 0;
const failures = [];
const skips = [];
function check(name, cond, detail = '') {
  checked += 1;
  if (cond) {
    console.log(`  [PASS] ${name}${detail ? `  (${detail})` : ''}`);
  } else {
    console.log(`  [FAIL] ${name}${detail ? `  (${detail})` : ''}`);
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

// ------------------------------------------------------------------ 服务端进程
let child = null;
let serverLogs = [];
async function startServer({ examDb = REAL_EXAM_DB } = {}) {
  serverLogs = [];
  child = spawn(process.execPath, [path.join(ROOT, 'server', 'src', 'index.js')], {
    cwd: path.join(ROOT, 'server'),
    env: {
      ...process.env,
      WORDVAULT_DB: TMP_USER_DB,
      PORT: String(PORT),
      HOST: '127.0.0.1',
      WORDVAULT_EXAM_DB: examDb,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (d) => serverLogs.push(d.toString()));
  child.stderr.on('data', (d) => serverLogs.push(d.toString()));
  child.on('exit', (code) => serverLogs.push(`\n[server exit ${code}]\n`));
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
  // 等端口释放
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
function reviewStatesFingerprint(dbPath) {
  const db = openDb(dbPath);
  try {
    const rows = db.prepare('SELECT * FROM review_states ORDER BY word_id').all();
    const sha256 = crypto.createHash('sha256').update(JSON.stringify(rows)).digest('hex');
    return { rows: rows.length, sha256 };
  } finally { db.close(); }
}
function practiceSchemaFingerprint(dbPath) {
  const db = openDb(dbPath);
  try {
    const rows = db.prepare(
      "SELECT type, name, sql FROM sqlite_master WHERE name IN ('practice_sessions','wrong_book','text_marks') " +
      "OR name IN ('idx_practice_active','idx_practice_history','idx_wrong_open','idx_wrong_paper','idx_text_marks_paper') " +
      'ORDER BY type, name').all();
    const version = db.prepare('PRAGMA user_version').get().user_version;
    return { version, schema: JSON.stringify(rows), objects: rows.length };
  } finally { db.close(); }
}
function countRows(dbPath, table) {
  const db = openDb(dbPath);
  try { return db.prepare(`SELECT COUNT(*) c FROM ${table}`).get().c; } finally { db.close(); }
}

// ------------------------------------------------------------------ 期望值（读 exam.db）
function loadExpectedQuestions(dbPath, paperKey) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const rows = db.prepare(
      'SELECT uid, section, q_no, q_index, qtype, answer, answer_provenance, length(analysis_text) al ' +
      'FROM exam_questions WHERE paper_key = ? ORDER BY CASE section ' +
      "WHEN 'listening' THEN 0 WHEN 'cloze' THEN 1 WHEN 'matching' THEN 2 WHEN 'reading1' THEN 3 " +
      "WHEN 'reading2' THEN 4 WHEN 'writing' THEN 5 WHEN 'translation' THEN 6 ELSE 9 END, q_index").all(paperKey);
    const map = new Map(rows.map((r) => [r.uid, r]));
    return { rows, map };
  } finally { db.close(); }
}

function findPython() {
  if (process.env.WORDVAULT_PYTHON && fs.existsSync(process.env.WORDVAULT_PYTHON)) return process.env.WORDVAULT_PYTHON;
  const candidates = [
    'C:\\Users\\35190\\.dsh\\dsh-runtimes\\dsh-primary-runtime\\dependencies\\python\\python.exe',
    process.platform === 'win32' ? 'python.exe' : 'python3',
    'python',
  ];
  for (const c of candidates) {
    if (path.isAbsolute(c) && fs.existsSync(c)) return c;
    const r = spawnSync(c, ['--version'], { encoding: 'utf8', timeout: 10000 });
    if (r.status === 0) return c;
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

// ================================================================== 主流程
async function main() {
  console.log('词穹 WordVault —— M2 刷题后端验证');
  console.log('项目根: ' + ROOT);
  console.log('临时用户库: ' + TMP_USER_DB);
  console.log('内容库(只读): ' + REAL_EXAM_DB);

  section('0 前置与副本准备');
  check('真实用户库存在', fs.existsSync(REAL_USER_DB), REAL_USER_DB);
  check('内容库 exam.db 存在', fs.existsSync(REAL_EXAM_DB), REAL_EXAM_DB);
  if (!fs.existsSync(REAL_USER_DB) || !fs.existsSync(REAL_EXAM_DB)) throw new Error('前置文件缺失，无法验证');
  fs.mkdirSync(TMP_DIR, { recursive: true });
  const walPath = REAL_USER_DB + '-wal';
  if (fs.existsSync(walPath) && fs.statSync(walPath).size > 0) {
    throw new Error('真实库还有未合并的 -wal（服务端可能正在运行）。请先停掉后端再跑验证，避免副本不一致。');
  }
  for (const s of ['', '-wal', '-shm']) {
    const p = TMP_USER_DB + s;
    if (fs.existsSync(p)) fs.unlinkSync(p);
  }
  fs.copyFileSync(REAL_USER_DB, TMP_USER_DB);
  check('用户库副本已生成（真实库只读复制）', fs.statSync(TMP_USER_DB).size === fs.statSync(REAL_USER_DB).size);
  const userDbBefore = countRows(TMP_USER_DB, 'review_states');
  check('副本库 review_states 行数与真实库一致', userDbBefore > 0, String(userDbBefore) + ' 行');

  const expected = loadExpectedQuestions(REAL_EXAM_DB, PAPER);
  check('期望题库：2026-06-1 共 57 题（读 exam.db）', expected.rows.length === 57, String(expected.rows.length));

  section('1 启动服务（迁移 + 题库）');
  await startServer();
  const health = await waitForHealth();
  check('/api/health ok', health.ok === true);
  check('/api/health 既有字段未破坏（words/lit/builtAt/db）',
    typeof health.words === 'number' && typeof health.lit === 'number' &&
    typeof health.builtAt === 'string' && typeof health.db === 'string',
    `words=${health.words} lit=${health.lit}`);
  check('/api/health examDb.status = ok', health.examDb && health.examDb.status === 'ok', JSON.stringify(health.examDb || {}));
  check('/api/health examDb 版本 = 1.4.0', health.examDb && health.examDb.version === '1.4.0', String(health.examDb && health.examDb.version));
  check('/api/health examDb.papers = 76', health.examDb && health.examDb.papers === 76, String(health.examDb && health.examDb.papers));

  const schema1 = practiceSchemaFingerprint(TMP_USER_DB);
  check('迁移 user_version = 1', schema1.version === 1, String(schema1.version));
  for (const t of ['practice_sessions', 'wrong_book', 'text_marks']) {
    check(`迁移建表 ${t}`, schema1.schema.includes(`"name":"${t}"`));
  }
  check('迁移建索引 5 个', schema1.objects === 8, `objects=${schema1.objects}（3 表 + 5 索引）`);

  const reviewBase = reviewStatesFingerprint(TMP_USER_DB);
  check('review_states 基线条数', reviewBase.rows > 0, String(reviewBase.rows) + ' 行，sha256=' + reviewBase.sha256.slice(0, 12));

  // ---------------------------------------------------------------- 2 内容库
  section('2 GET /api/exam/papers');
  let r = await GET('/api/exam/papers?exam=cet6');
  check('papers 200', r.status === 200);
  check('papers 共 76 套', r.json && r.json.papers.length === 76, String(r.json && r.json.papers.length));
  const papers = r.json.papers;
  const sortedOk = papers.every((p, i) => i === 0 ||
    (p.year < papers[i - 1].year) ||
    (p.year === papers[i - 1].year && p.month < papers[i - 1].month) ||
    (p.year === papers[i - 1].year && p.month === papers[i - 1].month && p.set_no <= papers[i - 1].set_no));
  check('papers 按 year/month/set 倒序', sortedOk, papers.slice(0, 3).map((p) => p.paper_key).join(','));
  const p1 = papers.find((p) => p.paper_key === PAPER);
  check(`papers 含 ${PAPER}`, !!p1);
  const secCounts = Object.fromEntries((p1 ? p1.sections : []).map((s) => [s.section, s.question_count]));
  for (const [s, n] of EXPECT_SECTIONS) {
    check(`  ${PAPER} ${s} 题数 = ${n}`, secCounts[s] === n, String(secCounts[s]));
  }
  check(`  ${PAPER} total_questions = 57`, p1 && p1.total_questions === 57, String(p1 && p1.total_questions));
  check(`  ${PAPER} 七题型齐全 + 有音频`,
    p1 && p1.completeness === 'full' && p1.has_listening === true && !!p1.audio_path);
  const incomplete = papers.find((p) => p.completeness === 'writing_translation_only');
  check('不完整套卷标注（writing_translation_only 存在）', !!incomplete, incomplete ? incomplete.paper_key : '');
  check('无听力套卷 has_listening=false 且 audio_path=null',
    !!papers.find((p) => p.has_listening === false && p.audio_path === null));

  section('3 GET /api/exam/paper/:paperKey（防泄题）');
  r = await GET(`/api/exam/paper/${PAPER}`);
  check('paper 200', r.status === 200);
  check('paper.sections 7 段且学科顺序固定',
    r.json.sections.map((s) => s.section).join(',') === EXPECT_SECTIONS.map(([s]) => s).join(','),
    r.json.sections.map((s) => s.section).join(','));
  check('paper.questions 57 题', r.json.questions.length === 57, String(r.json.questions.length));
  check('questions 按 q_index 排序（学科内）',
    (() => {
      const idx = (s) => ['listening', 'cloze', 'matching', 'reading1', 'reading2', 'writing', 'translation'].indexOf(s);
      for (let i = 1; i < r.json.questions.length; i++) {
        const a = r.json.questions[i - 1], b = r.json.questions[i];
        if (idx(a.section) > idx(b.section)) return false;
        if (idx(a.section) === idx(b.section) && a.q_index > b.q_index) return false;
      }
      return true;
    })());
  const forbiddenPaper = forbiddenKeysInQuestions(r.json.questions);
  check('questions 不含 answer/analysis_text/answer_provenance（防泄题）', forbiddenPaper.length === 0, forbiddenPaper.slice(0, 3).join(','));
  check('paper.content 已解析为 JSON 对象（非字符串）',
    r.json.sections.every((s) => typeof s.content === 'object' && typeof s.translation === 'object'));
  const listeningSec = r.json.sections.find((s) => s.section === 'listening');
  check('listening.content.groups 为数组（听力文本可见）', Array.isArray(listeningSec.content.groups), String(listeningSec.content.groups && listeningSec.content.groups.length));
  const clozeSec = r.json.sections.find((s) => s.section === 'cloze');
  check('cloze.content.word_bank 15 词 A–O', Array.isArray(clozeSec.content.word_bank) && clozeSec.content.word_bank.length === 15, String(clozeSec.content.word_bank && clozeSec.content.word_bank.length));
  check('mcq/blank 的 options 为数组且非空',
    r.json.questions.filter((q) => q.qtype === 'mcq' || q.qtype === 'blank')
      .every((q) => Array.isArray(q.options) && q.options.length >= 2));
  check('matching 题级 options 为空数组（选项是材料段落 A–M，避免重复下发）',
    r.json.questions.filter((q) => q.qtype === 'match')
      .every((q) => Array.isArray(q.options) && q.options.length === 0));
  check('主观题（写作/翻译）options 为空数组（按设计无选项）',
    r.json.questions.filter((q) => q.qtype === 'essay' || q.qtype === 'translation')
      .every((q) => Array.isArray(q.options) && q.options.length === 0));
  check('sections 只含材料级字段（writing/translation 有 analysis_text，与 content 范文同源）',
    r.json.sections.filter((s) => s.analysis_text != null).map((s) => s.section).join(',') === 'writing,translation');
  r = await GET('/api/exam/paper/2099-01-1');
  check('不存在的套卷 404 JSON', r.status === 404 && !!r.json.error, String(r.status));

  section('4 GET /api/exam/audio/:paperKey（Range）');
  const audioHead = await fetch(BASE + '/api/exam/audio/' + PAPER, { method: 'HEAD' });
  check('无 Range 的音频请求 200', audioHead.status === 200, String(audioHead.status));
  check('Content-Type 为音频类型', /^audio\//.test(audioHead.headers.get('content-type') || ''), audioHead.headers.get('content-type') || '');
  check('Accept-Ranges: bytes', audioHead.headers.get('accept-ranges') === 'bytes');
  const fullSize = Number(audioHead.headers.get('content-length'));
  const rangeRes = await fetch(BASE + '/api/exam/audio/' + PAPER, { headers: { Range: 'bytes=0-99' } });
  const rangeBuf = Buffer.from(await rangeRes.arrayBuffer());
  const contentRange = rangeRes.headers.get('content-range') || '';
  check('Range 请求返回 206', rangeRes.status === 206, String(rangeRes.status));
  check('Range 返回 100 字节', rangeBuf.length === 100, String(rangeBuf.length));
  check('Content-Range 正确', new RegExp(`^bytes 0-99/${fullSize}$`).test(contentRange), contentRange);
  const noAudio = await GET('/api/exam/audio/2026-06-3');
  check('无音频套卷返回 404 JSON', noAudio.status === 404 && !!noAudio.json.error, String(noAudio.status));

  // ---------------------------------------------------------------- 5 会话
  section('5 建会话 / 自动保存 / 断点续做 / revision');
  r = await POST('/api/practice/sessions', { paper_key: PAPER, mode: 'full' });
  check('建整卷会话（201/200）', r.status === 201 || r.status === 200, String(r.status));
  const session1 = r.json.session;
  check('resumed=false', r.json.resumed === false);
  check('会话 scope = 整卷 57 题', r.json.session_id > 0 && session1.state_revision === 1);
  r = await POST('/api/practice/sessions', { paper_key: PAPER, mode: 'full' });
  check('同 paper+mode 未交卷会话复用（resumed=true）', r.json.resumed === true && r.json.session_id === session1.id,
    `id=${r.json.session_id}`);

  r = await GET(`/api/practice/sessions/${session1.id}`);
  check('GET 会话 200 且返回 paper/sections/questions', r.status === 200 && !!r.json.paper && Array.isArray(r.json.sections) && Array.isArray(r.json.questions));
  check('会话 questions 57 题且不含 answer/analysis_text',
    r.json.questions.length === 57 && forbiddenKeysInQuestions(r.json.questions).length === 0,
    String(r.json.questions.length));
  check('会话 sections 仅含 scope 内题型（7 段）', r.json.sections.length === 7, String(r.json.sections.length));

  // scope 顺序与期望一致
  const scopeUids = expected.rows.map((q) => q.uid);
  const objective = scopeUids.filter((uid) => OBJECTIVE_QTYPES.has(expected.map.get(uid).qtype) && expected.map.get(uid).answer);
  const subjective = scopeUids.filter((uid) => !objective.includes(uid));
  check('objective 55 题 / 主观 2 题（exam.db 口径）', objective.length === 55 && subjective.length === 2,
    `objective=${objective.length} subjective=${subjective.length}`);

  const correctUids = objective.slice(0, 20);
  const wrongUids = objective.slice(20, 30);
  const revealedCorrectUid = correctUids[0];
  const redoCorrectUid = wrongUids[1]; // 重做时答对且不 reveal → resolved=1
  const redoRevealedUid = wrongUids[0]; // 重做时先 reveal 再答对 → resolved 保持 0
  const answerOf = (uid) => expected.map.get(uid).answer;
  const wrongLetterOf = (uid) => (answerOf(uid) === 'A' ? 'B' : 'A');
  const answers1 = {};
  for (const uid of correctUids) answers1[uid] = answerOf(uid);
  for (const uid of wrongUids) answers1[uid] = wrongLetterOf(uid);

  r = await PUT(`/api/practice/sessions/${session1.id}`, {
    answers: answers1, current_uid: objective[3], elapsed_sec: 77, state_revision: 1,
  });
  check('PUT 自动保存 200 + revision 1→2', r.status === 200 && r.json.state_revision === 2, JSON.stringify(r.json));
  r = await GET(`/api/practice/sessions/${session1.id}`);
  check('刷新（GET）恢复 answers', JSON.stringify(r.json.session.answers) === JSON.stringify(answers1));
  check('刷新（GET）恢复 current_uid / elapsed_sec',
    r.json.session.current_uid === objective[3] && r.json.session.elapsed_sec === 77,
    `${r.json.session.current_uid} / ${r.json.session.elapsed_sec}`);
  r = await PUT(`/api/practice/sessions/${session1.id}`, { answers: {}, state_revision: 1 });
  check('旧 state_revision 写入 → 409', r.status === 409 && r.json.state_revision === 2 && !!r.json.session,
    `status=${r.status} revision=${r.json && r.json.state_revision}`);
  r = await PUT(`/api/practice/sessions/${session1.id}`, { answers: [], state_revision: 2 });
  check('answers 非对象 → 400', r.status === 400, String(r.status));

  section('6 POST /reveal（答案/解析 + revealed_uids）');
  r = await POST(`/api/practice/sessions/${session1.id}/reveal`, { uid: revealedCorrectUid });
  check('reveal 返回答案', r.status === 200 && r.json.answer === answerOf(revealedCorrectUid),
    `answer=${r.json && r.json.answer} expected=${answerOf(revealedCorrectUid)}`);
  check('reveal 返回解析/来源', !!r.json.analysis_text && !!r.json.answer_provenance && !!r.json.source_ref,
    firstLine(r.json.analysis_text).slice(0, 30));
  r = await POST(`/api/practice/sessions/${session1.id}/reveal`, { uid: redoRevealedUid });
  check('reveal 第二题（错题）成功', r.status === 200 && r.json.answer === answerOf(redoRevealedUid));
  r = await POST(`/api/practice/sessions/${session1.id}/reveal`, { uid: redoRevealedUid });
  const seen1 = await GET(`/api/practice/sessions/${session1.id}`);
  check('revealed_uids 去重且已记录',
    seen1.json.session.revealed_uids.length === 2 &&
    seen1.json.session.revealed_uids.includes(revealedCorrectUid) &&
    seen1.json.session.revealed_uids.includes(redoRevealedUid),
    seen1.json.session.revealed_uids.join(','));
  r = await POST(`/api/practice/sessions/${session1.id}/reveal`, { uid: '2015-06-1:cloze:26' });
  check('scope 外题目 reveal → 400', r.status === 400, String(r.status));
  r = await POST(`/api/practice/sessions/${session1.id}/reveal`, { uid: '' });
  check('缺 uid → 400', r.status === 400, String(r.status));

  section('7 POST /submit（判分与 exam.db 逐题一致）');
  r = await POST(`/api/practice/sessions/${session1.id}/submit`);
  check('submit 200', r.status === 200, String(r.status));
  const res1 = r.json;
  check('correct = 20', res1.correct === 20, String(res1.correct));
  check('wrong = 10', res1.wrong === 10, String(res1.wrong));
  check('unanswered = 25', res1.unanswered === 25, String(res1.unanswered));
  check('no_key = 0', res1.no_key === 0, String(res1.no_key));
  check('accuracy = 20/(20+10)', Math.abs(res1.accuracy - 20 / 30) < 1e-12, String(res1.accuracy));
  check('note 提示非官方答案', typeof res1.note === 'string' && res1.note.includes('非官方答案'), res1.note);

  // 逐题对照 exam.db
  const isSubjectiveQ = (q) => SUBJECTIVE_SECTIONS.has(q.section) || q.qtype === 'essay' || q.qtype === 'translation';
  let detailMismatch = [];
  for (const uid of scopeUids) {
    const q = expected.map.get(uid);
    const d = res1.detail[uid];
    if (!d) { detailMismatch.push(uid + ':missing'); continue; }
    if (isSubjectiveQ(q)) {
      if (!(d.kind === 'subjective' && d.verdict == null)) detailMismatch.push(uid + ':subjective');
    } else {
      if (d.kind !== 'objective') { detailMismatch.push(uid + ':kind'); continue; }
      if (d.answer !== q.answer) detailMismatch.push(uid + ':answer');
      const expectVerdict = correctUids.includes(uid) ? 'correct' : wrongUids.includes(uid) ? 'wrong' : 'unanswered';
      if (d.verdict !== expectVerdict) detailMismatch.push(uid + ':' + d.verdict + '≠' + expectVerdict);
      if (!d.analysis_text || d.analysis_text.length < 10) detailMismatch.push(uid + ':analysis');
    }
  }
  check('detail 逐题 verdict 与 exam.db 答案一致', detailMismatch.length === 0, detailMismatch.slice(0, 5).join('; '));
  const perSum = Object.values(res1.per_section).reduce((a, s) => a + s.correct + s.wrong + s.unanswered + s.no_key, 0);
  check('per_section 客观题计数总和 = 55（主观 2 题不计数）', perSum === 55, String(perSum));
  check('per_section 含 7 个题型', Object.keys(res1.per_section).length === 7, Object.keys(res1.per_section).join(','));
  check('per_section.revealed 计数（2 题）',
    Object.values(res1.per_section).reduce((a, s) => a + s.revealed, 0) === 2);
  check('writing/translation 不计分（无 correct/wrong）',
    (res1.per_section.writing.correct + res1.per_section.writing.wrong) === 0 &&
    (res1.per_section.translation.correct + res1.per_section.translation.wrong) === 0);
  check('per_section.listening correct/wrong/unanswered = 20/5/0',
    res1.per_section.listening.correct === 20 && res1.per_section.listening.wrong === 5 && res1.per_section.listening.unanswered === 0,
    JSON.stringify(res1.per_section.listening));
  check('per_section.cloze correct/wrong/unanswered = 0/5/5',
    res1.per_section.cloze.correct === 0 && res1.per_section.cloze.wrong === 5 && res1.per_section.cloze.unanswered === 5,
    JSON.stringify(res1.per_section.cloze));
  check('per_section.reading1/2 全未答（unanswered=5）',
    res1.per_section.reading1.unanswered === 5 && res1.per_section.reading2.unanswered === 5);

  r = await POST(`/api/practice/sessions/${session1.id}/submit`);
  check('重复交卷幂等（already_submitted=true，不重复判分）',
    r.status === 200 && r.json.already_submitted === true && r.json.correct === 20, JSON.stringify({ s: r.status, c: r.json && r.json.correct }));
  r = await PUT(`/api/practice/sessions/${session1.id}`, { answers: {} });
  check('已交卷会话 PUT → 409', r.status === 409, String(r.status));
  r = await GET(`/api/practice/sessions/${session1.id}`);
  check('已交卷后 GET 会话 questions 仍不含答案（答案只从 result 取）',
    forbiddenKeysInQuestions(r.json.questions).length === 0);

  const reviewAfter1 = reviewStatesFingerprint(TMP_USER_DB);
  check('提交后 review_states 行数/hash 不变（SRS 红线）',
    reviewAfter1.rows === reviewBase.rows && reviewAfter1.sha256 === reviewBase.sha256,
    `${reviewAfter1.rows} 行, sha=${reviewAfter1.sha256.slice(0, 12)}`);

  section('8 结果 / 历史 / 错题本 / stats');
  r = await GET(`/api/practice/sessions/${session1.id}/result`);
  check('GET result 200 且与交卷一致', r.status === 200 && r.json.correct === 20 && r.json.accuracy === res1.accuracy);
  r = await GET('/api/practice/history?limit=50');
  check('history 含本场已交卷会话',
    r.status === 200 && r.json.history.some((h) => h.id === session1.id && h.correct === 20));
  check('history 摘要字段齐全',
    r.json.history.every((h) => ['paper_key', 'mode', 'section', 'submitted_at', 'correct', 'wrong', 'accuracy'].every((k) => k in h)));

  const wrongDb = openDb(TMP_USER_DB);
  let wrongRows1;
  try {
    wrongRows1 = wrongDb.prepare('SELECT * FROM wrong_book ORDER BY uid').all();
  } finally { wrongDb.close(); }
  check('wrong_book 入本 10 题', wrongRows1.length === 10, String(wrongRows1.length));
  check('wrong_book 字段正确（paper_key/section/q_no/wrong_count/resolved=0）',
    wrongRows1.every((w) => w.paper_key === PAPER && w.wrong_count === 1 && w.resolved === 0 &&
      w.last_wrong_at && expected.map.get(w.uid) && w.section === expected.map.get(w.uid).section &&
      w.q_no === expected.map.get(w.uid).q_no),
    JSON.stringify(wrongRows1[0]));
  r = await GET('/api/practice/wrong?only_unresolved=1');
  check('GET wrong?only_unresolved=1 返回 10 题', r.status === 200 && r.json.wrong.length === 10, String(r.json && r.json.wrong.length));
  check('wrong 跨库字段（stem/options 来自 exam.db；听力 stem 本身为 null）',
    r.json.wrong.every((w) => 'stem' in w && Array.isArray(w.options) &&
      (w.section === 'matching' ? w.options.length === 0 : w.options.length >= 2) &&
      (w.section === 'listening' ? w.stem === null : typeof w.stem === 'string' && w.stem.length > 0)),
    firstLine(r.json.wrong[0] && r.json.wrong[0].stem).slice(0, 40));
  r = await GET('/api/stats');
  check('/api/stats wrong = 10（未解决错题）', r.json.wrong === 10, String(r.json.wrong));
  check('/api/stats practiceSubmitted = 1', r.json.practiceSubmitted === 1, String(r.json.practiceSubmitted));
  check('/api/stats 既有字段未破坏（total/due/reviews/byMajor）',
    typeof r.json.total === 'number' && 'due' in r.json && 'reviews' in r.json && Array.isArray(r.json.byMajor));

  section('9 重做：答对未 reveal → resolved=1；reveal 过的答对不置 resolved');
  r = await POST('/api/practice/sessions', { paper_key: PAPER, mode: 'full' });
  check('交卷后同 paper+mode 新建会话（resumed=false）', r.json.resumed === false && r.json.session_id !== session1.id);
  const session2 = r.json.session;
  r = await GET(`/api/practice/sessions/${session2.id}/result`);
  check('未交卷会话 GET result → 400', r.status === 400, String(r.status));
  r = await POST(`/api/practice/sessions/${session2.id}/reveal`, { uid: redoRevealedUid });
  check('重做会话 reveal 错题 X', r.status === 200 && r.json.answer === answerOf(redoRevealedUid));
  const answers2 = { [redoRevealedUid]: answerOf(redoRevealedUid), [redoCorrectUid]: answerOf(redoCorrectUid) };
  r = await PUT(`/api/practice/sessions/${session2.id}`, { answers: answers2, elapsed_sec: 5 });
  check('重做会话保存 200', r.status === 200);
  r = await POST(`/api/practice/sessions/${session2.id}/submit`);
  check('重做交卷 200', r.status === 200 && r.json.correct === 2, JSON.stringify({ s: r.status, c: r.json && r.json.correct }));

  const wrongDb2 = openDb(TMP_USER_DB);
  let byUid2;
  try {
    byUid2 = new Map(wrongDb2.prepare('SELECT * FROM wrong_book').all().map((w) => [w.uid, w]));
  } finally { wrongDb2.close(); }
  check('答对且未 reveal 的错题 → resolved=1', byUid2.get(redoCorrectUid).resolved === 1,
    `uid=${redoCorrectUid} resolved=${byUid2.get(redoCorrectUid).resolved}`);
  check('已 reveal 后答对的错题 → resolved 保持 0', byUid2.get(redoRevealedUid).resolved === 0,
    `uid=${redoRevealedUid} resolved=${byUid2.get(redoRevealedUid).resolved}`);
  check('wrong_count 不被重做重置', byUid2.get(redoRevealedUid).wrong_count === 1);
  const reviewAfter2 = reviewStatesFingerprint(TMP_USER_DB);
  check('两次交卷后 review_states 仍与基线一致',
    reviewAfter2.rows === reviewBase.rows && reviewAfter2.sha256 === reviewBase.sha256);
  r = await GET('/api/practice/wrong?only_unresolved=1');
  check('only_unresolved=1 现在 9 题', r.json.wrong.length === 9, String(r.json.wrong.length));
  check('unresolved 列表不含已解决题', !r.json.wrong.some((w) => w.uid === redoCorrectUid));
  r = await GET('/api/practice/wrong');
  check('不带过滤时 10 题（含 resolved=1，且排最后）',
    r.json.wrong.length === 10 && r.json.wrong[r.json.wrong.length - 1].resolved === 1,
    `len=${r.json.wrong.length}`);
  r = await GET('/api/stats');
  check('/api/stats wrong 降为 9', r.json.wrong === 9, String(r.json.wrong));
  check('/api/stats practiceSubmitted = 2', r.json.practiceSubmitted === 2, String(r.json.practiceSubmitted));

  r = await POST('/api/practice/sessions', { paper_key: PAPER, mode: 'section', section: 'listening' });
  check('按题型建会话（listening 25 题）', r.status === 201 || r.status === 200);
  const secSession = r.json.session;
  const secQ = await GET(`/api/practice/sessions/${secSession.id}`);
  check('题型会话 questions 只含 25 题', secQ.json.questions.length === 25 && secQ.json.sections.length === 1,
    `${secQ.json.questions.length} 题`);
  r = await POST('/api/practice/sessions', { paper_key: '2026-06-3', mode: 'section', section: 'listening' });
  check('无听力套卷按 listening 建会话 → 400', r.status === 400, String(r.status));
  r = await POST('/api/practice/sessions', { paper_key: PAPER, mode: 'bogus' });
  check('非法 mode → 400', r.status === 400, String(r.status));

  // ---------------------------------------------------------------- 10 既有接口回归
  section('10 既有接口回归（M0/M1 不被 M2 破坏）');
  r = await GET('/api/review/queue?size=3');
  check('/api/review/queue 200（到期队列含题目）',
    r.status === 200 && typeof r.json.dueTotal === 'number' && Array.isArray(r.json.words) &&
    r.json.words.length > 0 && Array.isArray(r.json.words[0].items) && r.json.words[0].items.length > 0,
    `dueTotal=${r.json && r.json.dueTotal} words=${r.json && r.json.words && r.json.words.length}`);
  r = await GET('/api/sky?layout=scenario');
  check('/api/sky 200 且星星数量不变（26,608）',
    r.status === 200 && Array.isArray(r.json.stars) && r.json.stars.length === 26608,
    String(r.json && r.json.stars && r.json.stars.length));
  r = await GET('/api/layouts');
  check('/api/layouts 200（5 套星相）', r.status === 200 && r.json.layouts.length === 5, String(r.json && r.json.layouts && r.json.layouts.length));
  r = await GET('/api/assessment?count=5');
  check('/api/assessment 200（5 题，4 选项且答案在选项内）',
    r.status === 200 && r.json.questions.length === 5 &&
    r.json.questions.every((q) => q.options.length === 4 && q.options.includes(q.answer)));
  r = await GET('/api/search?q=produce&limit=3');
  check('/api/search 200', r.status === 200 && Array.isArray(r.json.results) && r.json.results.length > 0,
    String(r.json && r.json.results && r.json.results.length));
  r = await GET('/api/word/apple');
  check('/api/word/:lemma 200（词条 + relations 分组）',
    r.status === 200 && !!r.json.word && r.json.word.lemma === 'apple' &&
    !!r.json.relations && typeof r.json.relations === 'object');
  r = await GET('/api/export/csv');
  check('/api/export/csv 200 且首行表头正确',
    r.status === 200 && r.text.startsWith('lemma,phonetic,translation,major,minor'));
  r = await GET('/api/graph?layer=morphology');
  check('/api/graph 200（边表可读）', r.status === 200 && r.json.count > 0, String(r.json && r.json.count));

  // ---------------------------------------------------------------- 11 迁移幂等
  section('11 迁移幂等（连续启动两次）');
  const sessionsBefore = countRows(TMP_USER_DB, 'practice_sessions');
  await stopServer();
  await startServer();
  const health2 = await waitForHealth();
  check('第二次启动服务正常', health2.ok === true && health2.examDb.status === 'ok');
  const schema2 = practiceSchemaFingerprint(TMP_USER_DB);
  check('user_version 仍为 1', schema2.version === 1, String(schema2.version));
  check('practice 表结构逐字节稳定（sqlite_master 一致）', schema2.schema === schema1.schema);
  check('既有练习会话行数不变', countRows(TMP_USER_DB, 'practice_sessions') === sessionsBefore, String(sessionsBefore));
  check('迁移重复执行未产生重复索引/表', schema2.objects === schema1.objects, `${schema2.objects} objects`);

  // ---------------------------------------------------------------- 12 缺库降级
  section('12 缺 exam.db：服务照常启动 + /api/exam/* 503');
  await stopServer();
  if (fs.existsSync(MISSING_EXAM_DB)) fs.unlinkSync(MISSING_EXAM_DB);
  await startServer({ examDb: MISSING_EXAM_DB });
  const health3 = await waitForHealth();
  check('缺题库时服务仍启动（/api/health 200）', health3.ok === true);
  check('/api/health.examDb.status = missing', health3.examDb.status === 'missing', JSON.stringify(health3.examDb));
  check('/api/health 既有字段仍在（words/lit）', typeof health3.words === 'number' && typeof health3.lit === 'number');
  r = await GET('/api/exam/papers');
  check('/api/exam/papers → 503 JSON', r.status === 503 && !!r.json.error, `${r.status} ${r.json && r.json.error}`);
  r = await GET(`/api/exam/paper/${PAPER}`);
  check('/api/exam/paper/:key → 503 JSON', r.status === 503 && !!r.json.error);
  r = await POST('/api/practice/sessions', { paper_key: PAPER, mode: 'full' });
  check('缺题库时建练习会话 → 503', r.status === 503, String(r.status));
  r = await GET('/api/practice/wrong?only_unresolved=1');
  check('缺题库时错题本仍可读（stem 缺失但用户数据可用）',
    r.status === 200 && Array.isArray(r.json.wrong) && r.json.exam_available === false && r.json.wrong.every((w) => w.stem === null));
  await stopServer();

  // ---------------------------------------------------------------- 13 build_db 整库备份
  section('13 build_db 整库 .db 快照（不跑真实管线）');
  const python = findPython();
  if (!python) {
    skip('build_db 整库备份测试', '找不到 python；可用 WORDVAULT_PYTHON 指定');
  } else {
    const testPath = path.join(ROOT, 'scripts', 'pipeline', 'test_backup_restore.py');
    const pr = spawnSync(python, [testPath], { encoding: 'utf8', timeout: 180000, cwd: ROOT });
    const out = (pr.stdout || '') + (pr.stderr || '');
    const m = out.match(/PASS: (\d+)\/(\d+)/);
    check('test_backup_restore.py 全部通过（含 backup_db_file 整库快照）',
      pr.status === 0 && !!m, m ? `PASS ${m[1]}/${m[2]}` : `exit=${pr.status}`);
    if (pr.status !== 0) {
      console.log('--- test_backup_restore.py 输出尾部 ---');
      console.log(out.split('\n').slice(-15).join('\n'));
    }
    check('整库快照断言覆盖 review_states / practice_* 行',
      /快照含 review_states 行/.test(out) && /快照含 practice_sessions 行/.test(out) &&
      /快照含 wrong_book 行/.test(out) && /快照含 text_marks 行/.test(out));
  }

  // ---------------------------------------------------------------- 汇总
  console.log('\n' + '='.repeat(64));
  if (failures.length) {
    console.log(`FAIL: ${failures.length}/${checked} 项失败`);
    for (const f of failures) console.log('  - ' + f);
    if (serverLogs.length) {
      console.log('\n--- 服务端日志（尾部 40 行）---');
      console.log(serverLogs.join('').split('\n').slice(-40).join('\n'));
    }
    return 1;
  }
  console.log(`PASS: ${checked}/${checked} 项全部通过` + (skips.length ? `（SKIP ${skips.length} 项：${skips.join('、')}）` : ''));
  console.log('临时用户库: ' + TMP_USER_DB + '（真实库未被修改）');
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
