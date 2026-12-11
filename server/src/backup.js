// 词穹 WordVault —— M3 学习数据备份 / 恢复
//
// 只导出「个人学习记录」，**不含词库 / 题库**：
//   review_states  按 words.lemma 导出（不含 word_id，避免 build_db 重建后 id 漂移）
//   review_logs    按 words.lemma 导出（同上；id 不导出，日志是追加语义）
//   error_stats    按 words.lemma 导出（同上）
//   practice_sessions  保留 id / paper_key / scope / answers / revealed / result
//   wrong_book     按 uid（exam_questions.uid，跨卷稳定）
//   text_marks     按 id（附 word_lemma 供恢复时重映射）
//
// 安全边界：
//   - 导入只允许写上面 6 张用户表；words / examples / quiz_items / relations 等管线表一律不碰
//     （见下 IMPORT_TABLES，SQL 语句是写死的白名单）。
//   - 结构/版本校验全部通过后才允许第一次写入；校验失败 400 且不改任何表。
//   - replace 模式在清空前先写一份安全导出 data/backups/import_pre_<UTC>.json（目录可用
//     WORDVAULT_BACKUP_DIR 覆盖，测试/独立部署用），再在**单个事务**里 DELETE + INSERT，
//     任一步失败整体回滚。
//
// 合并冲突策略（merge，幂等优先）：
//   review_states  按 lemma→word_id upsert，备份值覆盖现有值（备份是用户记录的事实源）
//   review_logs    按 (word_id, reviewed_at, item_type, correct) 去重后追加；重复导入不翻倍
//   error_stats    按 (word_id, error_type) upsert，cnt 取 MAX(现有, 导入)，重复导入不累加
//   practice_sessions / text_marks  按 id upsert，备份行覆盖
//   wrong_book     按 uid upsert，备份行覆盖（wrong_count/resolved 以备份为准）
import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..');
const DEFAULT_BACKUP_DIR = path.join(ROOT, 'data', 'backups');

export const BACKUP_VERSION = 1;

/** 导入允许写入的表白名单（顺序即 replace 的清空/导入顺序）。 */
export const IMPORT_TABLES = [
  'review_states',
  'review_logs',
  'error_stats',
  'practice_sessions',
  'wrong_book',
  'text_marks',
];

/** 单个数组的入库上限（防误传全库/恶意大包把内存与事务拖死）。 */
const MAX_ROWS = {
  review_states: 300000,
  review_logs: 1000000,
  error_stats: 500000,
  practice_sessions: 20000,
  wrong_book: 100000,
  text_marks: 100000,
};

const isPlainObject = (v) => v != null && typeof v === 'object' && !Array.isArray(v);

function parseJson(text, fallback) {
  if (text == null || text === '') return fallback;
  try {
    const v = JSON.parse(text);
    return v == null ? fallback : v;
  } catch {
    return fallback;
  }
}

const num = (v, d = 0) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : d;
};
const int = (v, d = 0) => Math.trunc(num(v, d));
const strOrNull = (v) => (v == null ? null : String(v));

/** 备份目录：默认 <项目根>/data/backups；env WORDVAULT_BACKUP_DIR 可覆盖。 */
export function backupDir() {
  return process.env.WORDVAULT_BACKUP_DIR
    ? path.resolve(process.env.WORDVAULT_BACKUP_DIR)
    : DEFAULT_BACKUP_DIR;
}

/** 20261211T105000Z 形式的秒级 UTC 时间戳（用于文件名）。 */
function fileStamp(d = new Date()) {
  return d.toISOString().replace(/\.\d{3}Z$/, 'Z').replace(/[-:]/g, '');
}

// ---------------------------------------------------------------- 导出
/**
 * 生成备份对象（纯读）。返回结构即 GET /api/export/backup 的响应体。
 * @param {import('node:sqlite').DatabaseSync} db
 */
export function buildBackup(db, { now = new Date() } = {}) {
  // 词级记录统一按 lemma 导出：跨库/重建后 id 会漂移，lemma 是稳定键。
  // 用 INNER JOIN 而不是 LEFT：word_id 在 words 里不存在的孤儿行无法按 lemma 恢复，
  // 排除它们才能保证「导出的备份一定能被本模块导入」（孤儿行只可能来自数据损坏）。
  const reviewStates = db.prepare(
    'SELECT w.lemma AS lemma, s.level, s.streak, s.due_at, s.last_review_at, s.total_reviews, ' +
      's.total_correct, s.strength, s.pre_known, s.mastering ' +
      'FROM review_states s JOIN words w ON w.id = s.word_id ORDER BY w.lemma, s.word_id',
  ).all().map((r) => ({
    lemma: r.lemma,
    level: int(r.level),
    streak: int(r.streak),
    due_at: strOrNull(r.due_at),
    last_review_at: strOrNull(r.last_review_at),
    total_reviews: int(r.total_reviews),
    total_correct: int(r.total_correct),
    strength: num(r.strength),
    pre_known: int(r.pre_known),
    mastering: int(r.mastering),
  }));

  const reviewLogs = db.prepare(
    'SELECT w.lemma AS word_lemma, l.reviewed_at, l.item_type, l.correct, l.elapsed_ms, ' +
      'l.hinted, l.error_type, l.level_before, l.level_after ' +
      'FROM review_logs l JOIN words w ON w.id = l.word_id ORDER BY l.id',
  ).all().map((r) => ({
    word_lemma: strOrNull(r.word_lemma),
    reviewed_at: strOrNull(r.reviewed_at),
    item_type: strOrNull(r.item_type),
    correct: r.correct == null ? null : int(r.correct),
    elapsed_ms: int(r.elapsed_ms),
    hinted: int(r.hinted),
    error_type: strOrNull(r.error_type),
    level_before: int(r.level_before),
    level_after: int(r.level_after),
  }));

  const errorStats = db.prepare(
    'SELECT w.lemma AS word_lemma, e.error_type, e.cnt ' +
      'FROM error_stats e JOIN words w ON w.id = e.word_id ORDER BY w.lemma, e.error_type',
  ).all().map((r) => ({
    word_lemma: strOrNull(r.word_lemma),
    error_type: strOrNull(r.error_type),
    cnt: int(r.cnt),
  }));

  const practiceSessions = db.prepare('SELECT * FROM practice_sessions ORDER BY id').all().map((r) => ({
    id: int(r.id),
    paper_key: r.paper_key,
    mode: r.mode,
    section: r.section == null ? null : r.section,
    scope: parseJson(r.scope_json, []),
    answers: parseJson(r.answers_json, {}),
    current_uid: r.current_uid == null ? null : r.current_uid,
    elapsed_sec: int(r.elapsed_sec),
    revealed_uids: parseJson(r.revealed_uids, []),
    result: r.result_json == null ? null : parseJson(r.result_json, null),
    state_revision: int(r.state_revision, 1) || 1,
    started_at: r.started_at,
    submitted_at: r.submitted_at == null ? null : r.submitted_at,
  }));

  const wrongBook = db.prepare(
    'SELECT b.uid, b.paper_key, b.section, b.q_no, b.word_id, w.lemma AS word_lemma, ' +
      'b.wrong_count, b.resolved, b.first_wrong_at, b.last_wrong_at, b.updated_at ' +
      'FROM wrong_book b LEFT JOIN words w ON w.id = b.word_id ORDER BY b.uid',
  ).all().map((r) => ({
    uid: r.uid,
    paper_key: r.paper_key,
    section: r.section,
    q_no: r.q_no == null ? null : int(r.q_no),
    word_id: r.word_id == null ? null : int(r.word_id),
    word_lemma: strOrNull(r.word_lemma),
    wrong_count: int(r.wrong_count),
    resolved: int(r.resolved),
    first_wrong_at: strOrNull(r.first_wrong_at),
    last_wrong_at: strOrNull(r.last_wrong_at),
    updated_at: strOrNull(r.updated_at),
  }));

  const textMarks = db.prepare(
    'SELECT m.id, m.paper_key, m.section, m.passage_index, m.start_offset, m.end_offset, m.text, ' +
      'm.word_id, w.lemma AS word_lemma, m.created_at ' +
      'FROM text_marks m LEFT JOIN words w ON w.id = m.word_id ORDER BY m.id',
  ).all().map((r) => ({
    id: int(r.id),
    paper_key: r.paper_key,
    section: strOrNull(r.section),
    passage_index: r.passage_index == null ? null : int(r.passage_index),
    start_offset: r.start_offset == null ? null : int(r.start_offset),
    end_offset: r.end_offset == null ? null : int(r.end_offset),
    text: r.text,
    word_id: r.word_id == null ? null : int(r.word_id),
    word_lemma: strOrNull(r.word_lemma),
    created_at: r.created_at,
  }));

  const counts = {
    review_states: reviewStates.length,
    review_logs: reviewLogs.length,
    error_stats: errorStats.length,
    practice_sessions: practiceSessions.length,
    wrong_book: wrongBook.length,
    text_marks: textMarks.length,
  };
  return {
    version: BACKUP_VERSION,
    exported_at: now.toISOString().replace(/\.\d{3}Z$/, 'Z'),
    counts,
    review_states: reviewStates,
    review_logs: reviewLogs,
    error_stats: errorStats,
    practice_sessions: practiceSessions,
    wrong_book: wrongBook,
    text_marks: textMarks,
  };
}

// ---------------------------------------------------------------- 校验
/**
 * 导入请求体校验：版本 / 结构 / 六个数组 / 行数与关键字段。
 * 只做「能否安全导入」的判断，不写库。
 * @returns {{ok:true, data:object, mode:'merge'|'replace'} | {ok:false, error:string}}
 */
export function validateImportBody(body) {
  if (!isPlainObject(body)) return { ok: false, error: 'body 必须是 JSON 对象' };
  const mode = String(body.mode || '');
  if (mode !== 'merge' && mode !== 'replace') {
    return { ok: false, error: "mode 必须是 'merge' 或 'replace'" };
  }
  if (!isPlainObject(body.data)) return { ok: false, error: 'data 必须是对象' };
  const data = body.data;
  if (Number(data.version) !== BACKUP_VERSION) {
    return { ok: false, error: `不支持的备份版本: ${data.version}（当前支持 ${BACKUP_VERSION}）` };
  }
  for (const key of IMPORT_TABLES) {
    if (!Array.isArray(data[key])) return { ok: false, error: `data.${key} 必须是数组` };
    if (data[key].length > MAX_ROWS[key]) {
      return { ok: false, error: `data.${key} 行数超限（${data[key].length} > ${MAX_ROWS[key]}）` };
    }
    const bad = data[key].findIndex((it) => !isPlainObject(it));
    if (bad >= 0) return { ok: false, error: `data.${key}[${bad}] 不是对象` };
  }

  const stateBad = data.review_states.findIndex((it) => typeof it.lemma !== 'string' || !it.lemma.trim());
  if (stateBad >= 0) return { ok: false, error: `data.review_states[${stateBad}].lemma 缺失或非法` };

  const sessionBad = data.practice_sessions.findIndex((it) =>
    !Number.isInteger(it.id) || it.id <= 0 ||
    typeof it.paper_key !== 'string' || !it.paper_key ||
    typeof it.started_at !== 'string' || !it.started_at ||
    !Array.isArray(it.scope) ||
    (it.answers !== undefined && !isPlainObject(it.answers)) ||
    (it.revealed_uids !== undefined && !Array.isArray(it.revealed_uids)));
  if (sessionBad >= 0) {
    return { ok: false, error: `data.practice_sessions[${sessionBad}] 结构非法（需 id/paper_key/scope/started_at）` };
  }

  const wrongBad = data.wrong_book.findIndex((it) =>
    typeof it.uid !== 'string' || !it.uid ||
    typeof it.paper_key !== 'string' || !it.paper_key ||
    typeof it.section !== 'string');
  if (wrongBad >= 0) return { ok: false, error: `data.wrong_book[${wrongBad}] 结构非法（需 uid/paper_key/section）` };

  const markBad = data.text_marks.findIndex((it) =>
    !Number.isInteger(it.id) || it.id <= 0 ||
    typeof it.text !== 'string' ||
    typeof it.created_at !== 'string' || !it.created_at);
  if (markBad >= 0) return { ok: false, error: `data.text_marks[${markBad}] 结构非法（需 id/text/created_at）` };

  const errBad = data.error_stats.findIndex((it) =>
    typeof it.error_type !== 'string' || !it.error_type);
  if (errBad >= 0) return { ok: false, error: `data.error_stats[${errBad}].error_type 缺失或非法` };

  return { ok: true, data, mode };
}

// ---------------------------------------------------------------- 写入
/**
 * 执行导入（调用方保证已校验、replace 已写安全备份）。内部一个事务。
 * @returns {{imported:object, skipped:object}}
 */
export function importBackup({ db, tx, data, mode, log = console.log }) {
  const runTx = tx || ((fn) => fn());
  const a = {
    review_states: Array.isArray(data.review_states) ? data.review_states : [],
    review_logs: Array.isArray(data.review_logs) ? data.review_logs : [],
    error_stats: Array.isArray(data.error_stats) ? data.error_stats : [],
    practice_sessions: Array.isArray(data.practice_sessions) ? data.practice_sessions : [],
    wrong_book: Array.isArray(data.wrong_book) ? data.wrong_book : [],
    text_marks: Array.isArray(data.text_marks) ? data.text_marks : [],
  };

  const wordByLemma = db.prepare('SELECT id FROM words WHERE lemma = ?');
  /** lemma→word_id；优先用 lemma（跨库稳定），老备份没有 lemma 时才退回数值 word_id。 */
  const resolveWordId = (lemma, fallback) => {
    if (typeof lemma === 'string' && lemma) {
      const row = wordByLemma.get(lemma);
      return row ? row.id : null; // 词库里没有 → NULL，不写可能已指向别的词的旧 id
    }
    return Number.isInteger(fallback) && fallback > 0 ? fallback : null;
  };

  const stmts = {
    stateUpsert: db.prepare(
      'INSERT INTO review_states(word_id, level, streak, due_at, last_review_at, total_reviews, ' +
        'total_correct, strength, pre_known, mastering) VALUES(?,?,?,?,?,?,?,?,?,?) ' +
        'ON CONFLICT(word_id) DO UPDATE SET level = excluded.level, streak = excluded.streak, ' +
        'due_at = excluded.due_at, last_review_at = excluded.last_review_at, ' +
        'total_reviews = excluded.total_reviews, total_correct = excluded.total_correct, ' +
        'strength = excluded.strength, pre_known = excluded.pre_known, mastering = excluded.mastering',
    ),
    logExists: db.prepare(
      'SELECT 1 FROM review_logs WHERE word_id = ? AND reviewed_at IS ? ' +
        "AND IFNULL(item_type, '') = ? AND IFNULL(correct, -1) = ? LIMIT 1",
    ),
    logInsert: db.prepare(
      'INSERT INTO review_logs(word_id, reviewed_at, item_type, correct, elapsed_ms, hinted, ' +
        'error_type, level_before, level_after) VALUES(?,?,?,?,?,?,?,?,?)',
    ),
    errorUpsert: db.prepare(
      'INSERT INTO error_stats(word_id, error_type, cnt) VALUES(?,?,?) ' +
        'ON CONFLICT(word_id, error_type) DO UPDATE SET ' +
        'cnt = MAX(IFNULL(cnt, 0), IFNULL(excluded.cnt, 0))',
    ),
    sessionUpsert: db.prepare(
      'INSERT INTO practice_sessions(id, paper_key, mode, section, scope_json, answers_json, ' +
        'current_uid, elapsed_sec, revealed_uids, result_json, state_revision, started_at, submitted_at) ' +
        'VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?) ' +
        'ON CONFLICT(id) DO UPDATE SET paper_key = excluded.paper_key, mode = excluded.mode, ' +
        'section = excluded.section, scope_json = excluded.scope_json, answers_json = excluded.answers_json, ' +
        'current_uid = excluded.current_uid, elapsed_sec = excluded.elapsed_sec, ' +
        'revealed_uids = excluded.revealed_uids, result_json = excluded.result_json, ' +
        'state_revision = excluded.state_revision, started_at = excluded.started_at, ' +
        'submitted_at = excluded.submitted_at',
    ),
    wrongUpsert: db.prepare(
      'INSERT INTO wrong_book(uid, paper_key, section, q_no, word_id, wrong_count, resolved, ' +
        'first_wrong_at, last_wrong_at, updated_at) VALUES(?,?,?,?,?,?,?,?,?,?) ' +
        'ON CONFLICT(uid) DO UPDATE SET paper_key = excluded.paper_key, section = excluded.section, ' +
        'q_no = excluded.q_no, word_id = excluded.word_id, wrong_count = excluded.wrong_count, ' +
        'resolved = excluded.resolved, first_wrong_at = excluded.first_wrong_at, ' +
        'last_wrong_at = excluded.last_wrong_at, updated_at = excluded.updated_at',
    ),
    markUpsert: db.prepare(
      'INSERT INTO text_marks(id, paper_key, section, passage_index, start_offset, end_offset, ' +
        'text, word_id, created_at) VALUES(?,?,?,?,?,?,?,?,?) ' +
        'ON CONFLICT(id) DO UPDATE SET paper_key = excluded.paper_key, section = excluded.section, ' +
        'passage_index = excluded.passage_index, start_offset = excluded.start_offset, ' +
        'end_offset = excluded.end_offset, text = excluded.text, word_id = excluded.word_id, ' +
        'created_at = excluded.created_at',
    ),
  };

  const imported = {
    review_states: 0,
    review_logs: 0,
    error_stats: 0,
    practice_sessions: 0,
    wrong_book: 0,
    text_marks: 0,
  };
  const skipped = {
    review_states: 0,
    review_logs: 0,
    error_stats: 0,
    practice_sessions: 0,
    wrong_book: 0,
    text_marks: 0,
    duplicates: 0,
  };

  runTx(() => {
    if (mode === 'replace') {
      for (const t of IMPORT_TABLES) db.prepare(`DELETE FROM ${t}`).run();
    }

    for (const it of a.review_states) {
      const wordId = resolveWordId(it.lemma, null);
      if (wordId == null) { skipped.review_states += 1; continue; }
      stmts.stateUpsert.run(
        wordId, int(it.level), int(it.streak), strOrNull(it.due_at), strOrNull(it.last_review_at),
        int(it.total_reviews), int(it.total_correct), num(it.strength), int(it.pre_known), int(it.mastering),
      );
      imported.review_states += 1;
    }

    for (const it of a.review_logs) {
      const wordId = resolveWordId(it.word_lemma, it.word_id);
      if (wordId == null) { skipped.review_logs += 1; continue; }
      const reviewedAt = strOrNull(it.reviewed_at);
      const itemType = strOrNull(it.item_type);
      const correct = it.correct == null ? null : int(it.correct);
      if (mode === 'merge' && stmts.logExists.get(wordId, reviewedAt, itemType == null ? '' : itemType, correct == null ? -1 : correct)) {
        skipped.duplicates += 1;
        continue;
      }
      stmts.logInsert.run(
        wordId, reviewedAt, itemType, correct, int(it.elapsed_ms), int(it.hinted),
        strOrNull(it.error_type), int(it.level_before), int(it.level_after),
      );
      imported.review_logs += 1;
    }

    for (const it of a.error_stats) {
      const wordId = resolveWordId(it.word_lemma, it.word_id);
      if (wordId == null) { skipped.error_stats += 1; continue; }
      stmts.errorUpsert.run(wordId, String(it.error_type), int(it.cnt));
      imported.error_stats += 1;
    }

    for (const it of a.practice_sessions) {
      const scope = Array.isArray(it.scope) ? it.scope.map((u) => String(u)).filter(Boolean) : [];
      if (!scope.length || typeof it.paper_key !== 'string' || !it.paper_key) { skipped.practice_sessions += 1; continue; }
      const answers = isPlainObject(it.answers) ? it.answers : {};
      const revealed = Array.isArray(it.revealed_uids) ? it.revealed_uids.map((u) => String(u)) : [];
      stmts.sessionUpsert.run(
        int(it.id), String(it.paper_key), String(it.mode || 'full'),
        it.section == null || it.section === '' ? null : String(it.section),
        JSON.stringify(scope), JSON.stringify(answers),
        it.current_uid == null ? null : String(it.current_uid),
        Math.max(0, int(it.elapsed_sec)), JSON.stringify(revealed),
        it.result == null ? null : JSON.stringify(it.result),
        Math.max(1, int(it.state_revision, 1)),
        String(it.started_at), strOrNull(it.submitted_at),
      );
      imported.practice_sessions += 1;
    }

    for (const it of a.wrong_book) {
      const uid = String(it.uid || '');
      if (!uid) { skipped.wrong_book += 1; continue; }
      stmts.wrongUpsert.run(
        uid, String(it.paper_key || ''), String(it.section || ''),
        it.q_no == null ? null : int(it.q_no),
        resolveWordId(it.word_lemma, it.word_id),
        int(it.wrong_count), int(it.resolved),
        strOrNull(it.first_wrong_at), strOrNull(it.last_wrong_at), strOrNull(it.updated_at),
      );
      imported.wrong_book += 1;
    }

    for (const it of a.text_marks) {
      stmts.markUpsert.run(
        int(it.id), String(it.paper_key || ''), strOrNull(it.section),
        it.passage_index == null ? null : int(it.passage_index),
        it.start_offset == null ? null : int(it.start_offset),
        it.end_offset == null ? null : int(it.end_offset),
        String(it.text), resolveWordId(it.word_lemma, it.word_id), String(it.created_at),
      );
      imported.text_marks += 1;
    }
  });

  log(`[backup] 导入完成（${mode}）：` + Object.entries(imported).map(([k, v]) => `${k}=${v}`).join(' ') +
      (skipped.duplicates ? `，去重跳过日志 ${skipped.duplicates} 条` : ''));
  return { imported, skipped };
}

/**
 * replace 前的安全导出：写 data/backups/import_pre_<UTC>.json（同秒重名加 _1/_2 后缀）。
 * @returns {{path:string, dir:string, bytes:number}}
 */
export function writeSafetyBackup(db, { now = new Date() } = {}) {
  const dir = backupDir();
  fs.mkdirSync(dir, { recursive: true });
  const base = 'import_pre_' + fileStamp(now);
  let file = path.join(dir, base + '.json');
  let n = 1;
  while (fs.existsSync(file)) {
    file = path.join(dir, base + '_' + n + '.json');
    n += 1;
  }
  const backup = buildBackup(db, { now });
  const json = JSON.stringify(backup);
  fs.writeFileSync(file, json, 'utf8');
  return { path: file, dir, bytes: Buffer.byteLength(json) };
}

// ---------------------------------------------------------------- 路由
/**
 * 备份路由：挂在 /api 下 → GET /api/export/backup、POST /api/import/backup。
 * @param {{db:import('node:sqlite').DatabaseSync, tx?:Function, log?:Function}} deps
 */
export function createBackupRouter({ db, tx, log = console.log }) {
  const router = express.Router();

  // GET /api/export/backup → 个人学习记录（不含词库/题库），可直接作为导入的 data
  router.get('/export/backup', (req, res) => {
    try {
      const backup = buildBackup(db);
      res.setHeader('Content-Disposition', `attachment; filename="wordvault-backup-${fileStamp()}.json"`);
      res.json(backup);
    } catch (err) {
      res.status(500).json({ error: String(err && err.message ? err.message : err) });
    }
  });

  // POST /api/import/backup {data, mode:'merge'|'replace'}
  router.post('/import/backup', (req, res) => {
    try {
      const checked = validateImportBody(req.body);
      if (!checked.ok) return res.status(400).json({ error: checked.error });

      let safety = null;
      if (checked.mode === 'replace') {
        // 先落安全备份，再动表；备份写失败直接中止，绝不清空
        try {
          safety = writeSafetyBackup(db);
        } catch (err) {
          return res.status(500).json({
            error: '安全备份写入失败，已中止导入（未修改任何表）: ' + String(err && err.message ? err.message : err),
          });
        }
      }

      const out = importBackup({ db, tx, data: checked.data, mode: checked.mode, log });
      res.json({
        ok: true,
        mode: checked.mode,
        imported: out.imported,
        skipped: out.skipped,
        safety_backup: safety ? safety.path : null,
        safety_backup_bytes: safety ? safety.bytes : 0,
        backup_dir: backupDir(),
      });
    } catch (err) {
      res.status(500).json({ error: String(err && err.message ? err.message : err) });
    }
  });

  return router;
}
