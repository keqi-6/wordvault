// 词穹 WordVault —— 刷题会话 / 判分 / 错题本
//
// 红线（docs/实现蓝图.md D3 / §8）：本模块只写 practice_sessions / wrong_book，
// **绝不调用 srs.js 的 nextLevel / strengthOf，也不改 review_states**。
// 刷题是「检验」，不是「记忆维护」；把错题/得分回填进 SRS 是 M4 的显式动作。
//
// 会话内容存 wordvault.db（表由 migrate.js 启动时幂等创建）：
//   practice_sessions  会话（scope/答案/断点/用时/reveal/revision/结果）
//   wrong_book         题目级错题（uid 唯一；重做答对且未 reveal → resolved=1）
// 内容（题面/答案/解析）只从 exam.db 只读读取；提交前题面响应不含 answer/analysis_text。
import express from 'express';
import { OBJECTIVE_QTYPES, SECTION_ORDER, SECTION_SET, SUBJECTIVE_SECTIONS } from './exam.js';

export const SESSION_MODES = new Set(['full', 'section']);
// M3 错题重做：body.mode 只决定入口语义（勾选重做 / 全部重做），落库统一记为 mode='wrong'。
export const REDO_MODES = new Set(['wrong', 'wrong_redo']);
export const REDO_MAX_UIDS = 500;
export const RESULT_NOTE = '客观题正确率=正确/(正确+错误)，非官方答案';

function isoUtc(d = new Date()) {
  return d.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function parseJson(text, fallback) {
  if (text == null || text === '') return fallback;
  try {
    const v = JSON.parse(text);
    return v == null ? fallback : v;
  } catch {
    return fallback;
  }
}

const isPlainObject = (v) => v != null && typeof v === 'object' && !Array.isArray(v);

/** 判分归一化：去空白 + 大写（题库客观题答案都是单字母 A–O）。 */
function normalizeAnswer(v) {
  if (v == null) return '';
  return String(v).trim().toUpperCase();
}

function sameAnswer(a, b) {
  const na = normalizeAnswer(a);
  const nb = normalizeAnswer(b);
  return !!na && !!nb && na === nb;
}

function sessionJson(row) {
  return {
    id: row.id,
    paper_key: row.paper_key,
    mode: row.mode,
    section: row.section == null ? null : row.section,
    answers: parseJson(row.answers_json, {}),
    revealed_uids: parseJson(row.revealed_uids, []),
    current_uid: row.current_uid == null ? null : row.current_uid,
    elapsed_sec: Number(row.elapsed_sec) || 0,
    state_revision: Number(row.state_revision) || 1,
    started_at: row.started_at,
    submitted_at: row.submitted_at || null,
  };
}

/**
 * @param {{db:import('node:sqlite').DatabaseSync, exam:ReturnType<import('./exam.js').createExamService>, tx?:Function, log?:Function}} deps
 */
export function createPracticeRouter({ db, exam, tx, log = console.log }) {
  const runTx = tx || ((fn) => {
    db.exec('BEGIN');
    try {
      const out = fn();
      db.exec('COMMIT');
      return out;
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
  });

  const q = {
    session: db.prepare('SELECT * FROM practice_sessions WHERE id = ?'),
    active: db.prepare(
      "SELECT * FROM practice_sessions WHERE paper_key = ? AND mode = ? AND IFNULL(section, '') = ? " +
        'AND submitted_at IS NULL ORDER BY id DESC LIMIT 1',
    ),
    activeWrong: db.prepare(
      "SELECT * FROM practice_sessions WHERE paper_key = ? AND mode = 'wrong' " +
        'AND submitted_at IS NULL ORDER BY id DESC',
    ),
    insert: db.prepare(
      'INSERT INTO practice_sessions(paper_key, mode, section, scope_json, answers_json, current_uid, ' +
        'elapsed_sec, revealed_uids, state_revision, started_at) VALUES(?,?,?,?,?,?,?,?,?,?)',
    ),
    update: db.prepare(
      'UPDATE practice_sessions SET answers_json = ?, current_uid = ?, elapsed_sec = ?, ' +
        'state_revision = state_revision + 1 WHERE id = ? AND submitted_at IS NULL AND state_revision = ?',
    ),
    reveal: db.prepare('UPDATE practice_sessions SET revealed_uids = ? WHERE id = ? AND submitted_at IS NULL'),
    submit: db.prepare(
      'UPDATE practice_sessions SET result_json = ?, submitted_at = ? WHERE id = ? AND submitted_at IS NULL',
    ),
    history: db.prepare(
      'SELECT id, paper_key, mode, section, submitted_at, result_json FROM practice_sessions ' +
        'WHERE submitted_at IS NOT NULL ORDER BY submitted_at DESC, id DESC LIMIT ?',
    ),
    wrongAll: db.prepare('SELECT * FROM wrong_book ORDER BY resolved ASC, last_wrong_at DESC, uid ASC'),
    wrongOpen: db.prepare(
      'SELECT * FROM wrong_book WHERE resolved = 0 ORDER BY last_wrong_at DESC, uid ASC',
    ),
    wrongUpsert: db.prepare(
      'INSERT INTO wrong_book(uid, paper_key, section, q_no, word_id, wrong_count, resolved, ' +
        'first_wrong_at, last_wrong_at, updated_at) VALUES(?,?,?,?,?,1,0,?,?,?) ' +
        'ON CONFLICT(uid) DO UPDATE SET wrong_count = wrong_count + 1, resolved = 0, ' +
        'paper_key = excluded.paper_key, section = excluded.section, q_no = excluded.q_no, ' +
        'last_wrong_at = excluded.last_wrong_at, updated_at = excluded.updated_at',
    ),
    wrongResolve: db.prepare(
      'UPDATE wrong_book SET resolved = 1, updated_at = ? WHERE uid = ? AND resolved = 0',
    ),
  };

  const router = express.Router();

  const getSession = (req) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) return null;
    return q.session.get(id) || null;
  };
  const notFound = (res, id) => res.status(404).json({ error: 'session not found: ' + id });

  /** 会话题面视图：paper + 会话 scope 内的 sections/questions（不含答案/解析）。 */
  function sessionView(row) {
    const detail = exam.getPaperDetail(row.paper_key);
    if (!detail) return null;
    const scope = parseJson(row.scope_json, []);
    const byUid = new Map(detail.questions.map((it) => [it.uid, it]));
    const scopeSections = new Set();
    const questions = [];
    for (const uid of scope) {
      const it = byUid.get(uid);
      if (!it) continue;
      scopeSections.add(it.section);
      questions.push(it);
    }
    const sections = detail.sections.filter((s) => scopeSections.has(s.section));
    return { session: sessionJson(row), paper: detail.paper, sections, questions };
  }

  // ------------------------------------------------------------------ 建会话
  // POST /api/practice/sessions {paper_key, mode:'full'|'section', section?}
  // 同一 paper+mode+section 若已有未交卷会话 → 复用（resumed=true），实现断点续做。
  router.post('/sessions', (req, res) => {
    try {
      const body = req.body || {};
      const paperKey = String(body.paper_key || '').trim();
      const mode = String(body.mode || '');
      if (!paperKey) return res.status(400).json({ error: 'paper_key required' });
      if (!SESSION_MODES.has(mode)) return res.status(400).json({ error: "mode 必须是 'full' 或 'section'" });
      let section = null;
      if (mode === 'section') {
        section = String(body.section || '');
        if (!SECTION_SET.has(section)) return res.status(400).json({ error: 'section 无效: ' + section });
      }
      if (!exam.ensure()) {
        return res.status(503).json({ error: '题库未就绪（缺少 data/exam.db）', detail: exam.error });
      }
      const detail = exam.getPaperDetail(paperKey);
      if (!detail) return res.status(404).json({ error: 'paper not found: ' + paperKey });
      const scope = exam.getScope(paperKey, mode, section);
      if (!scope || !scope.length) {
        return res.status(400).json({ error: mode === 'section' ? `该套卷没有 ${section} 题目` : '该套卷没有题目' });
      }

      const existing = q.active.get(paperKey, mode, section == null ? '' : section);
      if (existing) {
        return res.json({ session_id: existing.id, resumed: true, session: sessionJson(existing) });
      }

      const now = isoUtc();
      const inserted = q.insert.run(
        paperKey, mode, section, JSON.stringify(scope), '{}', null, 0, '[]', 1, now,
      );
      const id = Number(inserted.lastInsertRowid);
      const row = q.session.get(id);
      log(`[practice] 新建会话 #${id} ${paperKey} ${mode}${section ? '/' + section : ''}（${scope.length} 题）`);
      res.status(201).json({ session_id: id, resumed: false, session: sessionJson(row) });
    } catch (err) {
      res.status(500).json({ error: String(err && err.message ? err.message : err) });
    }
  });

  // ------------------------------------------------------------------ 错题重做
  // POST /api/practice/redo {paper_key, uids:[...], mode:'wrong'|'wrong_redo'}
  // 从 wrong_book 勾选/全部重做：新建 mode='wrong' 会话，scope_json 就是 uids（按套卷题序固定）。
  // 校验 uids 全部属于该 paper_key 的题目；同 paper_key + 同 scope 的未交卷 wrong 会话直接复用（resumed=true）。
  // 判分/交卷沿用通用逻辑：只判 scope 内题目；答对且未 reveal → wrong_book.resolved=1。
  router.post('/redo', (req, res) => {
    try {
      const body = req.body || {};
      const paperKey = String(body.paper_key || '').trim();
      const redoMode = String(body.mode || 'wrong');
      if (!paperKey) return res.status(400).json({ error: 'paper_key required' });
      if (!REDO_MODES.has(redoMode)) {
        return res.status(400).json({ error: "mode 必须是 'wrong' 或 'wrong_redo'" });
      }
      if (!Array.isArray(body.uids)) return res.status(400).json({ error: 'uids 必须是数组' });
      if (!body.uids.length) return res.status(400).json({ error: 'uids 不能为空' });
      if (body.uids.length > REDO_MAX_UIDS) {
        return res.status(400).json({ error: `uids 一次最多 ${REDO_MAX_UIDS} 个` });
      }
      const rawUids = body.uids.map((v) => String(v == null ? '' : v).trim());
      if (rawUids.some((u) => !u)) return res.status(400).json({ error: 'uids 含空值' });
      const requested = [...new Set(rawUids)];

      if (!exam.ensure()) {
        return res.status(503).json({ error: '题库未就绪（缺少 data/exam.db）', detail: exam.error });
      }
      const detail = exam.getPaperDetail(paperKey);
      if (!detail) return res.status(404).json({ error: 'paper not found: ' + paperKey });
      // 按套卷题序固定 scope 顺序（学科顺序 + q_index），与整卷/题型会话一致
      const orderOf = new Map(detail.questions.map((it, i) => [it.uid, i]));
      const notInPaper = requested.filter((uid) => !orderOf.has(uid));
      if (notInPaper.length) {
        return res.status(400).json({
          error: 'uids 中存在不属于该套卷的题目: ' + notInPaper.slice(0, 5).join(','),
          invalid_uids: notInPaper.slice(0, 50),
        });
      }
      const scope = requested.slice().sort((a, b) => orderOf.get(a) - orderOf.get(b));
      const scopeJson = JSON.stringify(scope);

      const existing = q.activeWrong.all(paperKey).find((row) => row.scope_json === scopeJson);
      if (existing) {
        return res.json({ session_id: existing.id, resumed: true, session: sessionJson(existing) });
      }

      const now = isoUtc();
      const inserted = q.insert.run(paperKey, 'wrong', null, scopeJson, '{}', null, 0, '[]', 1, now);
      const id = Number(inserted.lastInsertRowid);
      const row = q.session.get(id);
      log(`[practice] 新建错题重做会话 #${id} ${paperKey}（${scope.length} 题，入口 ${redoMode}）`);
      res.status(201).json({ session_id: id, resumed: false, session: sessionJson(row) });
    } catch (err) {
      res.status(500).json({ error: String(err && err.message ? err.message : err) });
    }
  });

  // ------------------------------------------------------------------ 读会话
  // GET /api/practice/sessions/:id → {session, paper, sections, questions}
  router.get('/sessions/:id', (req, res) => {
    try {
      const row = getSession(req);
      if (!row) return notFound(res, req.params.id);
      if (!exam.ensure()) {
        return res.status(503).json({ error: '题库未就绪（缺少 data/exam.db）', detail: exam.error });
      }
      const view = sessionView(row);
      if (!view) return res.status(404).json({ error: '题库中找不到该套卷: ' + row.paper_key });
      res.json(view);
    } catch (err) {
      res.status(500).json({ error: String(err && err.message ? err.message : err) });
    }
  });

  // ------------------------------------------------------------------ 自动保存
  // PUT /api/practice/sessions/:id {answers,current_uid,elapsed_sec,state_revision?}
  router.put('/sessions/:id', (req, res) => {
    try {
      const row = getSession(req);
      if (!row) return notFound(res, req.params.id);
      const body = req.body || {};
      if (row.submitted_at) {
        return res.status(409).json({
          error: '会话已交卷，不能修改',
          state_revision: Number(row.state_revision) || 1,
          session: sessionJson(row),
        });
      }
      if (body.state_revision !== undefined && body.state_revision !== null &&
          Number(body.state_revision) !== Number(row.state_revision)) {
        // 乐观并发：前端拿着旧 revision 来写，返回当前 revision 与当前会话供其合并
        return res.status(409).json({
          error: 'state_revision 冲突',
          state_revision: Number(row.state_revision) || 1,
          session: sessionJson(row),
        });
      }

      let answersJson = row.answers_json;
      if (body.answers !== undefined) {
        if (!isPlainObject(body.answers)) return res.status(400).json({ error: 'answers 必须是对象' });
        answersJson = JSON.stringify(body.answers);
      }
      let currentUid = row.current_uid;
      if (Object.prototype.hasOwnProperty.call(body, 'current_uid')) {
        currentUid = body.current_uid == null ? null : String(body.current_uid);
      }
      let elapsed = Number(row.elapsed_sec) || 0;
      if (body.elapsed_sec !== undefined) {
        const n = Number(body.elapsed_sec);
        if (!Number.isFinite(n)) return res.status(400).json({ error: 'elapsed_sec 必须是数字' });
        elapsed = Math.max(0, Math.round(n));
      }

      const upd = q.update.run(answersJson, currentUid, elapsed, row.id, Number(row.state_revision) || 1);
      if (!upd.changes) {
        // 并发写入/刚被交卷：重新读取后按 409 处理
        const now = q.session.get(row.id);
        return res.status(409).json({
          error: 'state_revision 冲突',
          state_revision: now ? Number(now.state_revision) : Number(row.state_revision),
          session: now ? sessionJson(now) : sessionJson(row),
        });
      }
      const fresh = q.session.get(row.id);
      res.json({ ok: true, state_revision: Number(fresh.state_revision) });
    } catch (err) {
      res.status(500).json({ error: String(err && err.message ? err.message : err) });
    }
  });

  // ------------------------------------------------------------------ 看答案/解析
  // POST /api/practice/sessions/:id/reveal {uid}
  // 只允许本会话 scope 内的题；记录 revealed_uids（去重，看答案不算掌握）。
  router.post('/sessions/:id/reveal', (req, res) => {
    try {
      const row = getSession(req);
      if (!row) return notFound(res, req.params.id);
      const uid = String((req.body || {}).uid || '');
      if (!uid) return res.status(400).json({ error: 'uid required' });
      const scope = parseJson(row.scope_json, []);
      if (!scope.includes(uid)) return res.status(400).json({ error: '该题不在本次练习范围内: ' + uid });
      if (!exam.ensure()) {
        return res.status(503).json({ error: '题库未就绪（缺少 data/exam.db）', detail: exam.error });
      }
      const question = exam.getQuestionRow(uid);
      if (!question) return res.status(404).json({ error: '题目不存在: ' + uid });

      const revealed = new Set(parseJson(row.revealed_uids, []));
      if (!row.submitted_at && !revealed.has(uid)) {
        revealed.add(uid);
        q.reveal.run(JSON.stringify([...revealed]), row.id);
      }
      res.json({
        uid,
        answer: question.answer == null ? null : question.answer,
        answer_provenance: question.answer_provenance,
        source_ref: question.source_ref,
        analysis_text: question.analysis_text,
      });
    } catch (err) {
      res.status(500).json({ error: String(err && err.message ? err.message : err) });
    }
  });

  // ------------------------------------------------------------------ 交卷判分
  // POST /api/practice/sessions/:id/submit
  // 只判 answer 非空的客观题（mcq/blank/match）；writing/translation 不计分；缺答案 kind=no_key。
  router.post('/sessions/:id/submit', (req, res) => {
    try {
      const row = getSession(req);
      if (!row) return notFound(res, req.params.id);
      if (row.submitted_at) {
        // 幂等：重复交卷返回已存结果，不重复写 wrong_book
        const stored = parseJson(row.result_json, {});
        return res.json({ ok: true, already_submitted: true, submitted_at: row.submitted_at, ...stored });
      }
      if (!exam.ensure()) {
        return res.status(503).json({ error: '题库未就绪（缺少 data/exam.db）', detail: exam.error });
      }
      const scope = parseJson(row.scope_json, []);
      const answers = parseJson(row.answers_json, {});
      const revealed = new Set(parseJson(row.revealed_uids, []));
      const rows = exam.getQuestionRows(scope);
      if (!rows) return res.status(503).json({ error: '题库未就绪（缺少 data/exam.db）' });

      const detail = {};
      const perSection = {};
      let correct = 0;
      let wrong = 0;
      let unanswered = 0;
      let noKey = 0;

      const ensureSection = (section) => {
        const s = section || 'unknown';
        if (!perSection[s]) perSection[s] = { correct: 0, wrong: 0, unanswered: 0, no_key: 0, revealed: 0 };
        return perSection[s];
      };

      for (const uid of scope) {
        const question = rows.get(uid);
        if (!question) {
          // 题库与 scope 不一致（理论不会发生）：按缺答案处理，不判分
          noKey += 1;
          detail[uid] = {
            kind: 'no_key', verdict: null, choice: normalizeAnswer(answers[uid]) || null, answer: null,
            analysis_text: null, answer_provenance: null, source_ref: null, revealed: revealed.has(uid),
          };
          continue;
        }
        const section = question.section;
        const stat = ensureSection(section);
        if (revealed.has(uid)) stat.revealed += 1;

        const answer = normalizeAnswer(question.answer);
        const choice = normalizeAnswer(answers[uid]);
        const isObjective = OBJECTIVE_QTYPES.has(question.qtype) && !!answer;
        const isSubjective = SUBJECTIVE_SECTIONS.has(section) || question.qtype === 'essay' || question.qtype === 'translation';

        if (!isObjective) {
          if (isSubjective) {
            // 写作/翻译按设计无客观答案：不判分、不计入正确率
            detail[uid] = {
              kind: 'subjective', verdict: null, choice: choice || null,
              answer: question.answer == null ? null : question.answer,
              analysis_text: question.analysis_text,
              answer_provenance: question.answer_provenance,
              source_ref: question.source_ref, revealed: revealed.has(uid),
            };
          } else {
            // 客观题但题库缺答案（本次数据 3,315/3,315 齐全，防御性分支）
            noKey += 1;
            stat.no_key += 1;
            detail[uid] = {
              kind: 'no_key', verdict: null, choice: choice || null, answer: null,
              analysis_text: question.analysis_text,
              answer_provenance: question.answer_provenance,
              source_ref: question.source_ref, revealed: revealed.has(uid),
            };
          }
          continue;
        }

        let verdict;
        if (!choice) {
          verdict = 'unanswered';
          unanswered += 1;
          stat.unanswered += 1;
        } else if (sameAnswer(choice, answer)) {
          verdict = 'correct';
          correct += 1;
          stat.correct += 1;
        } else {
          verdict = 'wrong';
          wrong += 1;
          stat.wrong += 1;
        }
        detail[uid] = {
          kind: 'objective',
          verdict,
          choice: choice || null,
          answer: question.answer == null ? null : question.answer,
          analysis_text: question.analysis_text,
          answer_provenance: question.answer_provenance,
          source_ref: question.source_ref,
          revealed: revealed.has(uid),
        };
      }

      // 分题型固定按学科顺序输出（只含本会话 scope 里出现的题型）
      const orderedPerSection = {};
      for (const s of SECTION_ORDER) if (perSection[s]) orderedPerSection[s] = perSection[s];
      for (const s of Object.keys(perSection)) if (!orderedPerSection[s]) orderedPerSection[s] = perSection[s];

      const graded = correct + wrong;
      const result = {
        correct,
        wrong,
        unanswered,
        no_key: noKey,
        accuracy: graded > 0 ? correct / graded : 0,
        per_section: orderedPerSection,
        detail,
        note: RESULT_NOTE,
      };
      const submittedAt = isoUtc();

      runTx(() => {
        const upd = q.submit.run(JSON.stringify(result), submittedAt, row.id);
        if (!upd.changes) throw new Error('会话已被交卷（并发写）');
        for (const uid of scope) {
          const d = detail[uid];
          if (!d || d.kind !== 'objective') continue; // 主观题/缺答案题不进错题本
          const question = rows.get(uid);
          const section = question ? question.section : '';
          const qNo = question && question.q_no != null ? question.q_no : null;
          if (d.verdict === 'wrong') {
            const wordId = exam.getClozeWordId(uid);
            q.wrongUpsert.run(uid, row.paper_key, section, qNo, wordId, submittedAt, submittedAt, submittedAt);
          } else if (d.verdict === 'correct' && !revealed.has(uid)) {
            // 答对且此前没有 reveal →「已掌握」。reveal 过的答对不算掌握。
            q.wrongResolve.run(submittedAt, uid);
          }
        }
      });

      log(`[practice] 交卷 #${row.id} ${row.paper_key}：对 ${correct} 错 ${wrong} 未答 ${unanswered} ` +
          `缺答案 ${noKey}，accuracy=${result.accuracy.toFixed(4)}`);
      res.json({ ok: true, submitted_at: submittedAt, ...result });
    } catch (err) {
      res.status(500).json({ error: String(err && err.message ? err.message : err) });
    }
  });

  // ------------------------------------------------------------------ 结果
  // GET /api/practice/sessions/:id/result → result_json；未交卷 400
  router.get('/sessions/:id/result', (req, res) => {
    try {
      const row = getSession(req);
      if (!row) return notFound(res, req.params.id);
      if (!row.submitted_at || !row.result_json) {
        return res.status(400).json({ error: '尚未交卷，没有判分结果' });
      }
      res.json(parseJson(row.result_json, {}));
    } catch (err) {
      res.status(500).json({ error: String(err && err.message ? err.message : err) });
    }
  });

  // ------------------------------------------------------------------ 历史
  // GET /api/practice/history?limit=50 → 已交卷会话摘要
  router.get('/history', (req, res) => {
    try {
      const limit = Math.min(Math.max(Number(req.query.limit || 50) || 50, 1), 500);
      const items = q.history.all(limit).map((row) => {
        const r = parseJson(row.result_json, {});
        return {
          id: row.id,
          paper_key: row.paper_key,
          mode: row.mode,
          section: row.section == null ? null : row.section,
          submitted_at: row.submitted_at,
          correct: Number(r.correct) || 0,
          wrong: Number(r.wrong) || 0,
          accuracy: Number(r.accuracy) || 0,
        };
      });
      res.json({ history: items, items, count: items.length });
    } catch (err) {
      res.status(500).json({ error: String(err && err.message ? err.message : err) });
    }
  });

  // ------------------------------------------------------------------ 错题本
  // GET /api/practice/wrong?only_unresolved=1 → wrong_book ⨝ exam_questions
  // （跨库：wordvault.db 的 wrong_book 与 exam.db 的题目在 JS 层合并，不做 ATTACH）
  router.get('/wrong', (req, res) => {
    try {
      const onlyUnresolved = String(req.query.only_unresolved || '') === '1';
      const rows = onlyUnresolved ? q.wrongOpen.all() : q.wrongAll.all();
      const questions = exam.ensure() ? exam.getQuestionRows(rows.map((r) => r.uid)) || new Map() : new Map();
      const items = rows.map((r) => {
        const question = questions.get(r.uid) || null;
        return {
          uid: r.uid,
          paper_key: r.paper_key,
          section: r.section,
          q_no: r.q_no,
          stem: question ? question.stem : null,
          options: question ? parseJson(question.options_json, []) : [],
          wrong_count: Number(r.wrong_count) || 0,
          resolved: Number(r.resolved) || 0,
          last_wrong_at: r.last_wrong_at,
          first_wrong_at: r.first_wrong_at,
          word_id: r.word_id == null ? null : r.word_id,
        };
      });
      res.json({
        wrong: items,
        items,
        count: items.length,
        only_unresolved: onlyUnresolved,
        exam_available: exam.available,
      });
    } catch (err) {
      res.status(500).json({ error: String(err && err.message ? err.message : err) });
    }
  });

  return router;
}

export function countPracticeStats(db) {
  const wrong = db.prepare('SELECT COUNT(*) AS c FROM wrong_book WHERE resolved = 0').get().c;
  const submitted = db.prepare('SELECT COUNT(*) AS c FROM practice_sessions WHERE submitted_at IS NOT NULL').get().c;
  return { wrong: Number(wrong) || 0, practiceSubmitted: Number(submitted) || 0 };
}
