#!/usr/bin/env node
// M4 后端验收脚本（task-10）：复习解析 explanation、答错关系提示 hints、真题语境题（动态取句）。
//
// 只操作数据库副本，绝不写真实库：
//   1) 复制 data/wordvault.db → %TEMP%\wv-m4\wordvault.db（每次运行前重置）
//   2) 在副本上把 4 个测试词的状态固定下来（level=0、due 提前），挑词用 SQL 先找
//   3) 以 WORDVAULT_DB=<副本> PORT=8794 启动 server/src/index.js；
//      真题语境只读真实 data/exam.db（与生产一致，绝不复制/写入）
//   4) 用 HTTP 断言 a) explanation b) hints + 结算 c) exam-context 题 d) 回退 meaning
//      e) 既有接口回归 f) 真实库 sha256 不变、副本内容表未被写
//
// 用法: node scripts/verify_m4_backend.mjs
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { nextLevel, strengthOf, dueAt } from '../server/src/srs.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const SRC_DB = path.join(ROOT, 'data', 'wordvault.db');
const EXAM_DB = path.join(ROOT, 'data', 'exam.db');
const DATA_DIR = path.join(ROOT, 'data');
const TMP_DIR = path.join(os.tmpdir(), 'wv-m4');
const DB_COPY = path.join(TMP_DIR, 'wordvault.db');
const SERVER_LOG = path.join(TMP_DIR, 'server.log');
const PORT = Number(process.env.WV_VERIFY_PORT || 8794);
const BASE = 'http://127.0.0.1:' + PORT;
const EARLY_DUE = '2000-01-01T00:00:00Z';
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
const sameIso = (a, b, toleranceMs = 5000) => Math.abs(new Date(a).getTime() - new Date(b).getTime()) <= toleranceMs;
const daysFromNow = (iso) => (new Date(iso).getTime() - Date.now()) / SAME_DAY;
const firstLine = (s) => String(s == null ? '' : s).split('\n')[0].trim();
const round4 = (n) => Number(Number(n).toFixed(4));

function sha256File(file) {
  const h = crypto.createHash('sha256');
  h.update(fs.readFileSync(file));
  return h.digest('hex');
}

async function http(method, p, body) {
  const init = { method };
  if (body !== undefined) {
    init.headers = { 'Content-Type': 'application/json' };
    init.body = JSON.stringify(body);
  }
  const res = await fetch(BASE + p, init);
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* 非 JSON */ }
  return { status: res.status, text, json };
}
const get = (p) => http('GET', p);
const post = (p, b) => http('POST', p, b);

// ---------------------------------------------------------------- 独立实现：真题句子索引
// 与 exam.js 的 findContextSentence 规则对齐（只取 status='ok'、按 [.!?] 切句、20–240、去重），
// 但这里是验收方自己的实现，用来挑「真题里确实出现/确实不出现」的词，不调用被测代码。
function splitSentences(text) {
  return String(text == null ? '' : text)
    .replace(/\s+/g, ' ')
    .trim()
    .split(/(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function extractSectionTexts(section, content) {
  const out = [];
  const add = (v) => { if (typeof v === 'string' && v.trim()) out.push(v); };
  if (!content || typeof content !== 'object') return out;
  if (section === 'cloze') {
    add(content.passage);
  } else if (section === 'reading1' || section === 'reading2') {
    add(content.passage);
    add(content.passage2);
  } else if (section === 'matching') {
    if (Array.isArray(content.paragraphs)) for (const p of content.paragraphs) if (p && typeof p.text === 'string') add(p.text);
  } else if (section === 'listening') {
    if (Array.isArray(content.groups)) {
      for (const g of content.groups) {
        if (!g || !Array.isArray(g.lines)) continue;
        for (const line of g.lines) if (line && typeof line.en === 'string') add(line.en);
      }
    }
  }
  return out;
}

/** 返回 { sentences: [{sentence, paper_key, section}], tokens:Set<小写单词> } */
function buildVerifierSentenceIndex() {
  const db = new DatabaseSync(EXAM_DB, { readOnly: true });
  const rows = db.prepare("SELECT paper_key, section, content_json FROM exam_sections WHERE status = 'ok'").all();
  const sentences = [];
  const seen = new Set();
  for (const row of rows) {
    let content = null;
    try { content = JSON.parse(row.content_json || '{}'); } catch { continue; }
    for (const text of extractSectionTexts(String(row.section || ''), content)) {
      for (const sentence of splitSentences(text)) {
        if (sentence.length < 20 || sentence.length > 240) continue;
        if (sentence.includes('__')) continue;
        const key = sentence.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        sentences.push({ sentence, paper_key: String(row.paper_key || ''), section: String(row.section || '') });
      }
    }
  }
  const tokens = new Set();
  for (const item of sentences) for (const t of item.sentence.toLowerCase().match(/[a-z]+/g) || []) tokens.add(t);
  db.close();
  return { sentences, tokens };
}

function wordRegex(word) {
  return new RegExp('(?<![A-Za-z])' + String(word).replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(?![A-Za-z])', 'i');
}
const lowerWords = (text) => String(text).toLowerCase().match(/[a-z]+/g) || [];

// ---------------------------------------------------------------- 词素匹配（验收方独立实现）
function normalizeMorphemeText(value) {
  return String(value == null ? '' : value).toLowerCase().replace(/[^a-z]/g, '');
}
function splitMorphemeField(value) {
  return String(value == null ? '' : value).split(/[,;/]+/).map(normalizeMorphemeText).filter(Boolean);
}
function loadMorphemeIndex(con) {
  const map = { prefix: new Map(), root: new Map(), suffix: new Map() };
  for (const row of con.prepare('SELECT morpheme, kind, meaning FROM morphemes').all()) {
    const kind = String(row.kind || '');
    if (!map[kind]) continue;
    const key = normalizeMorphemeText(row.morpheme);
    if (!key) continue;
    if (!map[kind].has(key)) map[kind].set(key, []);
    map[kind].get(key).push({ morpheme: row.morpheme, meaning: String(row.meaning || '').trim() });
  }
  return map;
}
function morphemeHits(wordRow, morphemes) {
  const out = [];
  for (const kind of ['prefix', 'root', 'suffix']) {
    for (const part of splitMorphemeField(wordRow[kind])) {
      const hits = morphemes[kind].get(part);
      if (!hits) continue;
      for (const h of hits) out.push({ kind, morpheme: h.morpheme, meaning: h.meaning });
    }
  }
  return out;
}

// ---------------------------------------------------------------- 服务进程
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
async function waitHealth(timeoutMs = 30000) {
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
function serverLogTail() {
  try {
    return fs.readFileSync(SERVER_LOG, 'utf8').split('\n').filter(Boolean).slice(-6).join(' | ');
  } catch { return '(无日志)'; }
}

const CONTENT_TABLES = ['words', 'senses', 'phrases', 'examples', 'quiz_items', 'relations',
  'morphemes', 'zh_gloss', 'layouts', 'layout_meta', 'layout_clusters', 'scenarios', 'settings'];

function contentCounts(con) {
  const out = {};
  for (const t of CONTENT_TABLES) {
    try { out[t] = con.prepare(`SELECT COUNT(*) c FROM ${t}`).get().c; } catch { out[t] = -1; }
  }
  return out;
}

// ---------------------------------------------------------------- 主流程
console.log('== M4 后端验证（解析 / 错题关系提示 / 真题语境题） ==');
console.log('真实库（只读）: ' + SRC_DB);
console.log('真题库（只读）: ' + EXAM_DB);
console.log('副本          : ' + DB_COPY + '\n');

for (const file of [SRC_DB, EXAM_DB]) {
  if (!fs.existsSync(file)) {
    console.error('缺少文件: ' + file);
    process.exit(1);
  }
}
const realHashBefore = { wordvault: sha256File(SRC_DB), exam: sha256File(EXAM_DB) };
const dataFilesBefore = fs.readdirSync(DATA_DIR).sort().join('\n');

// 1) 复制副本 + 挑测试词
fs.rmSync(TMP_DIR, { recursive: true, force: true });
fs.mkdirSync(TMP_DIR, { recursive: true });
fs.copyFileSync(SRC_DB, DB_COPY);
for (const suffix of ['-wal', '-shm']) {
  const f = DB_COPY + suffix;
  if (fs.existsSync(f)) fs.rmSync(f);
}
console.log('副本已就绪: ' + (fs.statSync(DB_COPY).size / 1024 / 1024).toFixed(1) + ' MB');

const sentenceIndex = buildVerifierSentenceIndex();
console.log('验收方独立句子索引: ' + sentenceIndex.sentences.length + ' 句，词形集合 ' + sentenceIndex.tokens.size + ' 个\n');

const con = new DatabaseSync(DB_COPY);
con.exec('PRAGMA journal_mode = WAL');
con.exec('PRAGMA busy_timeout = 5000');
const morphemes = loadMorphemeIndex(con);

const stateRow = (id) => con.prepare('SELECT * FROM review_states WHERE word_id = ?').get(id);

// (a) 有 prefix/root 词素匹配的 lit 词
const litRows = con.prepare("SELECT * FROM words WHERE lit = 1 AND translation != '' ORDER BY id").all();
let wordA = null;
let wordAHits = [];
for (const row of litRows) {
  const hits = morphemeHits(row, morphemes).filter((h) => h.kind === 'prefix' || h.kind === 'root');
  if (!hits.length) continue;
  wordA = row;
  wordAHits = hits;
  if (hits.length >= 2) break;
}
if (!wordA) throw new Error('找不到可用于 explanation 的 lit 词（prefix/root 有 morphemes）');

// (c) 真题里出现、但没有 quiz_items context 的 lit 词（用独立索引找）
const noCtxRows = con.prepare(
  "SELECT * FROM words w WHERE w.lit = 1 AND w.translation != '' " +
  "AND NOT EXISTS (SELECT 1 FROM quiz_items q WHERE q.word_id = w.id AND q.item_type = 'context') " +
  'ORDER BY w.id').all();
let wordC = null;
let sentenceC = null;
for (const row of noCtxRows) {
  if (row.id === wordA.id) continue;
  const re = wordRegex(row.lemma);
  const hit = sentenceIndex.sentences.find((item) => re.test(item.sentence));
  if (hit) { wordC = row; sentenceC = hit; break; }
}
if (!wordC) throw new Error('找不到可用于真题语境题的 lit 词（真题出现且无 context 题）');

// (d) 真题里不出现、也没有 quiz_items context 的 lit 词 → 回退 meaning
const wordD = noCtxRows.find((row) => row.id !== wordA.id && row.id !== wordC.id
  && row.lemma.length >= 3 && !sentenceIndex.tokens.has(row.lemma.toLowerCase()));
if (!wordD) throw new Error('找不到可用于回退断言的无真题句 lit 词');

// (b) 有关系词的词：优先 emit/emission 这一组
const preferredB = con.prepare("SELECT * FROM words WHERE lemma = 'emission' AND lit = 1").get()
  || con.prepare("SELECT * FROM words WHERE lemma = 'emit'").get();
const wordB = preferredB || litRows.find((row) => con.prepare(
  "SELECT COUNT(*) c FROM relations WHERE src_id = ? AND layer = 'morphology'").get(row.id).c > 0);
if (!wordB) throw new Error('找不到有关系边的测试词');

const testWords = [wordA, wordB, wordC, wordD];
const testIds = testWords.map((w) => w.id);
const qmarks = testIds.map(() => '?').join(',');
con.exec('BEGIN');
try {
  con.prepare(`DELETE FROM error_stats WHERE word_id IN (${qmarks})`).run(...testIds);
  con.prepare(`DELETE FROM review_logs WHERE word_id IN (${qmarks})`).run(...testIds);
  con.prepare(
    'UPDATE review_states SET level = 0, streak = 0, strength = 0, total_reviews = 0, total_correct = 0, ' +
    `pre_known = 0, mastering = 0, due_at = ?, last_review_at = NULL WHERE word_id IN (${qmarks})`,
  ).run(EARLY_DUE, ...testIds);
  // 关系提示断言需要一个非 0 起点，才能验证「答错退一级」
  con.prepare('UPDATE review_states SET level = 3, streak = 2, strength = 0.6 WHERE word_id = ?').run(wordB.id);
  con.exec('COMMIT');
} catch (err) {
  con.exec('ROLLBACK');
  throw err;
}
const baselineCounts = contentCounts(con);
const beforeB = stateRow(wordB.id);
const wordBRelations = con.prepare(
  "SELECT r.layer, r.kind, w.lemma FROM relations r JOIN words w ON w.id = r.dst_id " +
  "WHERE r.src_id = ? AND r.layer IN ('morphology','semantic') AND w.translation != '' ORDER BY r.layer LIMIT 5").all(wordB.id);

console.log('测试词:');
console.log('  A explanation : ' + wordA.id + ' ' + wordA.lemma +
  '  p/r/s=' + JSON.stringify([wordA.prefix, wordA.root, wordA.suffix]) +
  '  morpheme=' + wordAHits.map((h) => h.kind + ':' + h.morpheme).join(','));
console.log('  B hints       : ' + wordB.id + ' ' + wordB.lemma + '  relations=' + wordBRelations.map((r) => r.layer + '/' + r.kind + ':' + r.lemma).join(','));
console.log('  C exam-context: ' + wordC.id + ' ' + wordC.lemma + '  候选句来源=' + sentenceC.paper_key + '/' + sentenceC.section);
console.log('  D fallback    : ' + wordD.id + ' ' + wordD.lemma + '（真题句索引里没有该词）\n');
con.close();

// 服务运行期间另开只读连接查副本（不干扰服务写锁）
const readCopy = (fn) => {
  const c = new DatabaseSync(DB_COPY, { readOnly: true });
  try { return fn(c); } finally { c.close(); }
};

// 2) 启动服务并断言
let server = null;
try {
  server = startServer();
  const health = await waitHealth();
  if (!health) throw new Error('服务未在端口 ' + PORT + ' 就绪；server.log 末尾：' + serverLogTail());
  check('服务启动且连的是副本库', path.resolve(String(health.db || '')).toLowerCase() === path.resolve(DB_COPY).toLowerCase(),
    'db=' + health.db + ' words=' + health.words);
  check('/api/health: examDb.status=ok（真题库只读可用）', health.examDb && health.examDb.status === 'ok',
    'examDb=' + JSON.stringify(health.examDb && health.examDb.status));

  // ---------------------------------------------------------------- a) explanation
  console.log('--- a) 复习队列：explanation 由 morphemes/relations 动态生成');
  const tQueue = Date.now();
  const queueRes = await get('/api/review/queue?size=20');
  const queueMs = Date.now() - tQueue;
  check('GET /api/review/queue 200', queueRes.status === 200, 'status=' + queueRes.status);
  const queue = queueRes.json || {};
  const words = Array.isArray(queue.words) ? queue.words : [];
  const byId = new Map(words.map((w) => [w.id, w]));
  check('队列包含 4 个测试词（due 已提前）', testIds.every((id) => byId.has(id)),
    'batchSize=' + queue.batchSize + ' 缺失=' + testIds.filter((id) => !byId.has(id)).join(','));
  check('queue 响应耗时 < 5s（20 词，含真题索引首次构建）', queueMs < 5000, queueMs + 'ms');

  const qWordA = byId.get(wordA.id);
  const itemsA = (qWordA && qWordA.items) || [];
  check('A 的 items 非空（2–3 题）', itemsA.length >= 2 && itemsA.length <= 3, 'items=' + itemsA.length);
  check('A 的每个 item 都有 explanation: string',
    itemsA.every((it) => typeof it.explanation === 'string'),
    itemsA.map((it) => typeof it.explanation).join(','));
  const explanationA = (itemsA.find((it) => it.explanation) || {}).explanation || '';
  check('A explanation 非空', explanationA.length > 0, JSON.stringify(explanationA).slice(0, 120));
  check('A explanation 含中文', /[\u4e00-\u9fff]/.test(explanationA), '');
  check('A explanation 含词素标签（前缀/词根/后缀）', /前缀|词根|后缀/.test(explanationA), '');
  const hitMeanings = wordAHits.map((h) => h.meaning);
  check('A explanation 含 morphemes 库里的词素含义（不编造）',
    hitMeanings.some((m) => m && explanationA.includes(m)),
    '期望之一=' + JSON.stringify(hitMeanings[0] || '').slice(0, 80));
  const expectLabel = wordAHits[0].kind === 'prefix' ? '前缀' : wordAHits[0].kind === 'root' ? '词根' : '后缀';
  check('A explanation 的标签与词素类型一致', explanationA.includes(expectLabel), 'label=' + expectLabel);
  const relA = itemsA.find((it) => Array.isArray(it.relations) && it.relations.length);
  if (relA) {
    check('A relations 结构合法（lemma/layer/kind/translation）', relA.relations.every((r) =>
      typeof r.lemma === 'string' && typeof r.layer === 'string' && typeof r.kind === 'string' && typeof r.translation === 'string'));
    check('A relations 只含 morphology/semantic', relA.relations.every((r) => r.layer === 'morphology' || r.layer === 'semantic'),
      relA.relations.map((r) => r.layer).join(','));
  } else {
    check('A relations 可选（无关系时不附）', true, '（该词无 morphology/semantic 关系）');
  }

  // ---------------------------------------------------------------- b) hints + 结算
  console.log('--- b) 答错 round：hints 关系提示 + level/strength 结算');
  const answersB = [
    { item_type: 'meaning_en2zh', correct: false },
    { item_type: 'spelling', correct: false },
    { item_type: 'context', correct: true },
  ];
  const tRound = Date.now();
  const roundB = await post('/api/review/round', { word_id: wordB.id, answers: answersB });
  const roundMs = Date.now() - tRound;
  check('POST /api/review/round 200', roundB.status === 200, 'status=' + roundB.status + ' ' + roundB.text.slice(0, 120));
  const rB = roundB.json || {};
  check('hints 字段存在且为数组', Array.isArray(rB.hints), 'hints=' + JSON.stringify(rB.hints));
  check('答错 → hints 非空（1–2 条）', rB.hints.length >= 1 && rB.hints.length <= 2, 'len=' + rB.hints.length);
  check('hints 每条含 lemma/layer/kind/translation',
    rB.hints.every((h) => typeof h.lemma === 'string' && h.lemma
      && typeof h.translation === 'string' && h.translation
      && (h.layer === 'morphology' || h.layer === 'semantic')
      && typeof h.kind === 'string'),
    JSON.stringify(rB.hints).slice(0, 200));
  check('hints 优先 morphology（首条为 morphology）', rB.hints[0] && rB.hints[0].layer === 'morphology',
    'layers=' + rB.hints.map((h) => h.layer).join(','));
  check('hints 带 error_type（对应本轮答错题型）', rB.hints.every((h) => h.error_type === 'meaning' || h.error_type === 'spelling'),
    'errorTypes=' + JSON.stringify(rB.errorTypes));
  check('round 耗时 < 2s', roundMs < 2000, roundMs + 'ms');

  const expLevelB = nextLevel(Number(beforeB.level), false);
  const expStrengthB = round4(strengthOf(expLevelB, 0, false));
  const expDueB = dueAt(expLevelB);
  check('结算仍正确：level 3→2（错多于对退一级）', rB.levelBefore === 3 && rB.levelAfter === 2,
    JSON.stringify({ before: rB.levelBefore, after: rB.levelAfter }));
  check('结算仍正确：strength=' + expStrengthB, near(rB.strength, expStrengthB), 'strength=' + rB.strength);
  check('结算仍正确：due_at≈+2 天', sameIso(rB.due_at, expDueB), 'due=' + rB.due_at + ' Δ天=' + daysFromNow(rB.due_at).toFixed(3));
  check('旧字段保留：ok/word_id/correctCount/total/hinted/streak/errorTypes',
    rB.ok === true && rB.word_id === wordB.id && rB.correctCount === 1 && rB.total === 3
      && rB.hinted === false && rB.streak === 0 && Array.isArray(rB.errorTypes)
      && rB.errorTypes.includes('meaning') && rB.errorTypes.includes('spelling'),
    JSON.stringify({ ok: rB.ok, correctCount: rB.correctCount, total: rB.total, hinted: rB.hinted, streak: rB.streak, errorTypes: rB.errorTypes }));
  const stateB = readCopy((c) => c.prepare('SELECT * FROM review_states WHERE word_id = ?').get(wordB.id));
  check('流水落库：review_states level=2 streak=0 total_reviews=1 total_correct=1',
    stateB.level === 2 && stateB.streak === 0 && stateB.total_reviews === 1 && stateB.total_correct === 1,
    JSON.stringify({ level: stateB.level, streak: stateB.streak, total_reviews: stateB.total_reviews, total_correct: stateB.total_correct }));
  check('流水落库：3 条 review_logs + 2 条 error_stats（meaning/spelling）',
    (() => readCopy((c) => {
      const logs = c.prepare('SELECT COUNT(*) c FROM review_logs WHERE word_id = ?').get(wordB.id).c;
      const errs = c.prepare('SELECT error_type, cnt FROM error_stats WHERE word_id = ? ORDER BY error_type').all(wordB.id);
      return logs === 3 && errs.length === 2 && errs[0].cnt === 1 && errs[1].cnt === 1;
    }))(), '见 SQL 复查');

  // 全对 round → hints 为空
  const roundA = await post('/api/review/round', {
    word_id: wordA.id,
    answers: [
      { item_type: 'meaning_en2zh', correct: true },
      { item_type: 'context', correct: true },
      { item_type: 'spelling', correct: true },
    ],
  });
  const rA = roundA.json || {};
  check('全对 round 200 且 level 0→1', roundA.status === 200 && rA.levelBefore === 0 && rA.levelAfter === 1,
    JSON.stringify({ status: roundA.status, before: rA.levelBefore, after: rA.levelAfter }));
  check('全对 round：hints=[]（只针对答错题型）', Array.isArray(rA.hints) && rA.hints.length === 0,
    'hints=' + JSON.stringify(rA.hints));

  // ---------------------------------------------------------------- c) exam-context
  console.log('--- c) 真题语境题：动态取句、挖空、source=exam-context');
  const qWordC = byId.get(wordC.id);
  const itemsC = (qWordC && qWordC.items) || [];
  const ctxItem = itemsC.find((it) => it.item_type === 'context' && it.source === 'exam-context');
  check('C 的 items 含 context 题', !!ctxItem, 'items=' + JSON.stringify(itemsC.map((it) => it.item_type + '/' + it.source)));
  if (ctxItem) {
    check('context 题 prompt 含 ____', typeof ctxItem.prompt === 'string' && ctxItem.prompt.includes('____'),
      JSON.stringify(String(ctxItem.prompt).slice(0, 140)));
    check('context 题 prompt 不再含目标词整词（已挖空）',
      typeof ctxItem.prompt === 'string' && !wordRegex(wordC.lemma).test(ctxItem.prompt));
    check('context 题 source_ref=paper_key/section', /^\d{4}-\d{2}-\d+\/(cloze|reading1|reading2|matching|listening)$/.test(String(ctxItem.source_ref || '')),
      'source_ref=' + ctxItem.source_ref);
    const [paperKey, section] = String(ctxItem.source_ref || '').split('/');
    const examCon = new DatabaseSync(EXAM_DB, { readOnly: true });
    const paper = examCon.prepare('SELECT COUNT(*) c FROM exam_sections WHERE paper_key = ? AND section = ?').get(paperKey, section).c;
    examCon.close();
    check('source_ref 指向真实存在的真题材料', paper > 0, paperKey + '/' + section);
    check('context 题 options 为 4 选 1', Array.isArray(ctxItem.options) && ctxItem.options.length === 4
      && ctxItem.options.includes(firstLine(wordC.translation)),
      'options=' + JSON.stringify(ctxItem.options).slice(0, 160));
    check('context 题 answer=该词中文释义', ctxItem.answer === firstLine(wordC.translation),
      'answer=' + ctxItem.answer);
    check('context 题带 explanation', typeof ctxItem.explanation === 'string', JSON.stringify(String(ctxItem.explanation).slice(0, 80)));
    // 强校验：该句确实来自 source_ref 指向的真题材料（用独立句子抽取 + 同样的挖空规则对比）
    const examCon2 = new DatabaseSync(EXAM_DB, { readOnly: true });
    const secRow = examCon2.prepare('SELECT content_json FROM exam_sections WHERE paper_key = ? AND section = ? LIMIT 1').get(paperKey, section);
    examCon2.close();
    const secContent = secRow ? JSON.parse(secRow.content_json || '{}') : {};
    const blankIn = (sentence) => String(sentence).replace(
      new RegExp('(?<![A-Za-z])' + String(wordC.lemma).replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(?![A-Za-z])', 'gi'),
      '____',
    );
    const sectionSentences = [];
    for (const text of extractSectionTexts(section, secContent)) for (const s of splitSentences(text)) if (s.length >= 20 && s.length <= 240) sectionSentences.push(s);
    check('context 题 prompt 确实来自该真题材料的原句（挖空后一致）',
      sectionSentences.some((s) => blankIn(s) === ctxItem.prompt), 'section 句数=' + sectionSentences.length);

    // 语境索引只构建一次：第二次 queue 直接查内存，仍能生成 exam-context 题
    const tQueue2 = Date.now();
    const queueRes2 = await get('/api/review/queue?size=20');
    const queueMs2 = Date.now() - tQueue2;
    const wordC2 = ((queueRes2.json && queueRes2.json.words) || []).find((w) => w.id === wordC.id);
    check('第二次 queue 命中语境索引缓存（< 2s）', queueMs2 < 2000, queueMs2 + 'ms');
    check('缓存后仍生成同一道 exam-context 题',
      Array.isArray(wordC2 && wordC2.items) && wordC2.items.some((it) => it.source === 'exam-context' && it.prompt === ctxItem.prompt),
      'prompt=' + JSON.stringify(ctxItem.prompt).slice(0, 80));
  }

  // ---------------------------------------------------------------- d) 回退 meaning
  console.log('--- d) 无真题句：回退 meaning 题，不报错');
  const qWordD = byId.get(wordD.id);
  const itemsD = (qWordD && qWordD.items) || [];
  check('D 的 items 非空（回退成功）', itemsD.length > 0, 'items=' + itemsD.length);
  check('D 没有 exam-context 题', !itemsD.some((it) => it.source === 'exam-context'),
    'items=' + JSON.stringify(itemsD.map((it) => it.item_type + '/' + it.source)));
  check('D 回退为词义题（meaning_en2zh，source=glossary）',
    itemsD.some((it) => it.item_type === 'meaning_en2zh' && it.source === 'glossary'),
    'items=' + JSON.stringify(itemsD.map((it) => it.item_type + '/' + it.source)));

  // ---------------------------------------------------------------- e) 既有接口回归
  console.log('--- e) 既有接口回归');
  const healthRes = await get('/api/health');
  check('/api/health 200 且字段齐全', healthRes.status === 200 && healthRes.json
    && healthRes.json.ok === true && healthRes.json.words > 0 && typeof healthRes.json.lit === 'number'
    && typeof healthRes.json.builtAt === 'string' && healthRes.json.examDb
    && typeof healthRes.json.examDb.status === 'string',
    JSON.stringify({ status: healthRes.status, words: healthRes.json && healthRes.json.words }));
  const skyRes = await get('/api/sky?layout=scenario');
  const sky = skyRes.json || {};
  check('/api/sky?layout=scenario 200 且 stars 非空',
    skyRes.status === 200 && Array.isArray(sky.stars) && sky.stars.length > 0,
    'stars=' + (sky.stars ? sky.stars.length : '?'));
  const skyStar = (sky.stars || [])[0] || {};
  check('/api/sky 星字段保留（id/lemma/strength/level/due）',
    typeof skyStar.id === 'number' && typeof skyStar.lemma === 'string'
      && typeof skyStar.strength === 'number' && typeof skyStar.level === 'number' && 'due' in skyStar,
    JSON.stringify({ id: skyStar.id, lemma: skyStar.lemma, strength: skyStar.strength, level: skyStar.level }));
  const wordRes = await get('/api/word/' + encodeURIComponent(wordB.lemma));
  const wordJson = wordRes.json || {};
  check('/api/word/:lemma 200 且词条/关系字段保留',
    wordRes.status === 200 && wordJson.word && wordJson.word.lemma === wordB.lemma
      && wordJson.relations && Array.isArray(wordJson.relations.morphology)
      && Array.isArray(wordJson.relations.semantic) && Array.isArray(wordJson.examples),
    'status=' + wordRes.status + ' lemma=' + (wordJson.word && wordJson.word.lemma));
  check('queue 旧字段保留（dueTotal/batchSize/words/items/level）',
    typeof queue.dueTotal === 'number' && typeof queue.batchSize === 'number'
      && Array.isArray(queue.words) && typeof qWordA.level === 'number'
      && typeof qWordA.strength === 'number' && Array.isArray(qWordA.items),
    'dueTotal=' + queue.dueTotal + ' batchSize=' + queue.batchSize);

  // 批量兜底：100 词一批也能稳定生成 explanation/context，不因个别词缺数据 500
  const bigRes = await get('/api/review/queue?size=100');
  const bigWords = (bigRes.json && bigRes.json.words) || [];
  const bigItems = bigWords.flatMap((w) => (Array.isArray(w.items) ? w.items : []));
  check('queue size=100 200 且全部 item 带 string 类型 explanation',
    bigRes.status === 200 && bigItems.length > 0 && bigItems.every((it) => typeof it.explanation === 'string'),
    'words=' + bigWords.length + ' items=' + bigItems.length);
  check('批量中所有 context 题 prompt 都含 ____（quiz_items 挖空句或真题句挖空）',
    bigItems.filter((it) => it.item_type === 'context').every((it) => typeof it.prompt === 'string' && it.prompt.includes('____')),
    'context 题=' + bigItems.filter((it) => it.item_type === 'context').length);
  check('exam-context 题的 source_ref 都是 paper_key/section 形态',
    bigItems.filter((it) => it.source === 'exam-context')
      .every((it) => /^\d{4}-\d{2}-\d+\/(cloze|reading1|reading2|matching|listening)$/.test(String(it.source_ref || ''))),
    'exam-context 题=' + bigItems.filter((it) => it.source === 'exam-context').length);

  // ---------------------------------------------------------------- f) 只读/不写真实库
  console.log('--- f) 写库边界：真实库 sha256 不变，副本内容表未被写');
} catch (err) {
  fail += 1;
  failLines.push('执行异常: ' + (err && err.stack ? err.stack : err));
  console.log('FAIL  执行异常: ' + (err && err.message ? err.message : err));
  console.log('      server.log 末尾: ' + serverLogTail());
} finally {
  if (server) {
    killServer(server);
    await sleep(500);
  }
}

// 3) 停服后复查：真实库哈希、副本内容表行数
try {
  const realHashAfter = { wordvault: sha256File(SRC_DB), exam: sha256File(EXAM_DB) };
  check('真实 data/wordvault.db sha256 不变（没被当作工作库）',
    realHashAfter.wordvault === realHashBefore.wordvault,
    realHashBefore.wordvault.slice(0, 16) + '…');
  check('真实 data/exam.db sha256 不变（语境题只读）',
    realHashAfter.exam === realHashBefore.exam,
    realHashBefore.exam.slice(0, 16) + '…');
  const dataFilesAfter = fs.readdirSync(DATA_DIR).sort().join('\n');
  check('data/ 目录文件集合不变（无新增 -wal/-shm 等）', dataFilesAfter === dataFilesBefore,
    dataFilesAfter === dataFilesBefore ? '' : '新增=' + dataFilesAfter.split('\n').filter((f) => !dataFilesBefore.split('\n').includes(f)).join(','));

  const conAfter = new DatabaseSync(DB_COPY, { readOnly: true });
  const afterCounts = contentCounts(conAfter);
  const changed = CONTENT_TABLES.filter((t) => baselineCounts[t] !== afterCounts[t]);
  check('副本内容表（words/quiz_items/relations/morphemes/examples…）行数不变', changed.length === 0,
    changed.length ? changed.map((t) => t + ':' + baselineCounts[t] + '→' + afterCounts[t]).join(',') : '13 张表一致');
  const stateBAfter = conAfter.prepare('SELECT * FROM review_states WHERE word_id = ?').get(wordB.id);
  check('副本学习表按预期变化（B level=2）', stateBAfter && stateBAfter.level === 2,
    JSON.stringify({ level: stateBAfter && stateBAfter.level, total_reviews: stateBAfter && stateBAfter.total_reviews }));
  conAfter.close();
} catch (err) {
  fail += 1;
  failLines.push('停服后复查异常: ' + (err && err.message ? err.message : err));
  console.log('FAIL  停服后复查异常: ' + (err && err.message ? err.message : err));
}

// ---------------------------------------------------------------- 汇总
console.log('\n==================================================');
console.log('PASS ' + pass + '   FAIL ' + fail + '   （共 ' + (pass + fail) + ' 项）');
if (fail) {
  console.log('\n失败项：');
  for (const line of failLines) console.log('  - ' + line);
}
console.log('==================================================');
process.exit(fail ? 1 : 0);
