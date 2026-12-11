// 词穹 WordVault —— M3 划词生词本 + 通用「加入复习」
//
// 职责（任务板 task-7 / 蓝图 §7）：
//   POST   /api/marks                     划词落库（锚定 paper/section/段落 + UTF-16 偏移）
//   GET    /api/marks?exam=cet6           划词列表（按 created_at 倒序）
//   DELETE /api/marks/:id                 删除标记
//   POST   /api/marks/:id/add-to-review   命中词库 → 只把 review_states.due_at 置 now
//   POST   /api/review/add                通用「加入复习」：只改 due_at，不碰 level/strength/streak
//
// 红线（蓝图 D3）：加入复习只把词排进当前到期队列，**不调用 srs.js 的 nextLevel / strengthOf**，
// 不写 review_logs、不改 level / strength / streak。是否复习、答得如何由 /api/review/round 决定。
//
// 归属：text_marks 由 server/src/migrate.js 启动时幂等创建，本模块只读写 text_marks 与
// review_states.due_at 一列；内容（paper/section/词库）全部只读。
import express from 'express';

/** UTC ISO 秒级（与 practice.js / index.js 同一格式）。 */
function isoUtc(d = new Date()) {
  return d.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

const isPlainObject = (v) => v != null && typeof v === 'object' && !Array.isArray(v);

/** 划词文本上限（trim 后字符数）。 */
export const MARK_TEXT_MAX = 200;
/** 单次 GET 最多返回的标记条数。 */
export const MARK_LIST_MAX = 500;

/**
 * 划词 → 词库查询键的归一化：小写 + 去掉首尾标点/空白。
 * 不做词形还原（exchange 归一），保持「用户划了什么就查什么」的可解释性：
 * 只有划词本身就是 words.lemma 时才命中，未命中留给「待收录」。
 */
export function normalizeMarkText(text) {
  return String(text == null ? '' : text)
    .trim()
    .toLowerCase()
    .replace(/^[^a-z0-9]+/, '')
    .replace(/[^a-z0-9]+$/, '');
}

/** 整数偏移解析：只接受 JSON 数字或纯数字字符串，返回 null 表示非法。 */
function toInt(v) {
  if (typeof v === 'number') return Number.isInteger(v) ? v : null;
  if (typeof v === 'string' && /^-?\d+$/.test(v.trim())) return Number(v.trim());
  return null;
}

function markRowToJson(row) {
  return {
    id: row.id,
    paper_key: row.paper_key,
    section: row.section == null ? null : row.section,
    passage_index: row.passage_index == null ? null : row.passage_index,
    start_offset: row.start_offset == null ? null : row.start_offset,
    end_offset: row.end_offset == null ? null : row.end_offset,
    text: row.text,
    word_id: row.word_id == null ? null : row.word_id,
    word_lemma: row.word_lemma == null ? null : row.word_lemma,
    created_at: row.created_at,
  };
}

/**
 * /api/marks 路由。
 * @param {{db:import('node:sqlite').DatabaseSync, exam:ReturnType<import('./exam.js').createExamService>, log?:Function}} deps
 */
export function createMarksRouter({ db, exam, log = console.log }) {
  const q = {
    insert: db.prepare(
      'INSERT INTO text_marks(paper_key, section, passage_index, start_offset, end_offset, text, word_id, created_at) ' +
        'VALUES(?,?,?,?,?,?,?,?)',
    ),
    // 去重键：同 paper/section/段落/偏移/文本。passage_index 可空，用 -1 哨兵避免 NULL 比较失效。
    dup: db.prepare(
      'SELECT * FROM text_marks WHERE paper_key = ? AND IFNULL(section, \'\') = IFNULL(?, \'\') ' +
        'AND IFNULL(passage_index, -1) = IFNULL(?, -1) AND IFNULL(start_offset, -1) = ? ' +
        'AND IFNULL(end_offset, -1) = ? AND text = ? ORDER BY id ASC LIMIT 1',
    ),
    one: db.prepare('SELECT * FROM text_marks WHERE id = ?'),
    all: db.prepare('SELECT * FROM text_marks ORDER BY created_at DESC, id DESC'),
    del: db.prepare('DELETE FROM text_marks WHERE id = ?'),
    wordByLemma: db.prepare('SELECT id, lemma FROM words WHERE lemma = ?'),
    lemmaById: db.prepare('SELECT lemma FROM words WHERE id = ?'),
    state: db.prepare('SELECT word_id FROM review_states WHERE word_id = ?'),
    touchDue: db.prepare('UPDATE review_states SET due_at = ? WHERE word_id = ?'),
  };

  const router = express.Router();

  /** 查 paper/section 是否存在于内容库；返回 {ok:true, detail} 或 {status, error}。 */
  function checkPaperSection(paperKey, section) {
    if (!exam.ensure()) {
      return { ok: false, status: 503, error: '题库未就绪（缺少 data/exam.db）', detail: exam.error };
    }
    const detail = exam.getPaperDetail(paperKey);
    if (!detail) return { ok: false, status: 404, error: 'paper not found: ' + paperKey };
    const sectionSet = new Set(detail.sections.map((s) => s.section));
    if (!section || !sectionSet.has(section)) {
      return {
        ok: false,
        status: 400,
        error: 'section 无效: ' + section,
        sections: [...sectionSet],
      };
    }
    return { ok: true, detail };
  }

  // ------------------------------------------------------------------ 新增划词
  // POST /api/marks {paper_key, section, passage_index, start_offset, end_offset, text}
  // 校验：paper/section 存在；text trim 非空且 ≤200；offset 为整数且 0≤start<end、end-start=text.length；
  // 去重：同 paper/section/passage/offset/text 已存在 → 返回已有行（deduped=true）。
  // word_id：text 小写去首尾标点后命中 words.lemma 才填，否则 NULL（前端归入「待收录」）。
  router.post('/', (req, res) => {
    try {
      const body = req.body || {};
      const paperKey = String(body.paper_key || '').trim();
      const section = String(body.section || '').trim();
      if (!paperKey) return res.status(400).json({ error: 'paper_key required' });
      if (!section) return res.status(400).json({ error: 'section required' });

      const rawText = typeof body.text === 'string' ? body.text : '';
      const textTrim = rawText.trim();
      if (!textTrim) return res.status(400).json({ error: 'text 不能为空' });
      if (textTrim.length > MARK_TEXT_MAX) {
        return res.status(400).json({ error: `text 过长（trim 后 ${textTrim.length} > ${MARK_TEXT_MAX} 字符）` });
      }
      const start = toInt(body.start_offset);
      const end = toInt(body.end_offset);
      if (start == null || end == null) return res.status(400).json({ error: 'start_offset/end_offset 必须是整数' });
      if (start < 0) return res.status(400).json({ error: 'start_offset 必须 ≥ 0' });
      if (end <= start) return res.status(400).json({ error: 'end_offset 必须大于 start_offset' });
      if (end - start !== rawText.length) {
        return res.status(400).json({
          error: `offset 与 text 长度不一致（end-start=${end - start}，text.length=${rawText.length}）`,
        });
      }
      let passageIndex = null;
      if (body.passage_index !== undefined && body.passage_index !== null && body.passage_index !== '') {
        passageIndex = toInt(body.passage_index);
        if (passageIndex == null || passageIndex < 0) {
          return res.status(400).json({ error: 'passage_index 必须是 ≥0 的整数' });
        }
      }

      const checked = checkPaperSection(paperKey, section);
      if (!checked.ok) return res.status(checked.status).json({ error: checked.error, sections: checked.sections });

      // 去重：同一个选区重复提交（前端连点/刷新）不产生第二条标记
      const dup = q.dup.get(paperKey, section, passageIndex, start, end, rawText);
      if (dup) {
        return res.json({ mark: markRowToJson(dup), deduped: true, created: false });
      }

      const normalized = normalizeMarkText(rawText);
      const word = normalized ? q.wordByLemma.get(normalized) : null;
      const wordId = word ? word.id : null;
      const now = isoUtc();
      const inserted = q.insert.run(
        paperKey, section, passageIndex, start, end, rawText, wordId, now,
      );
      const id = Number(inserted.lastInsertRowid);
      const row = q.one.get(id);
      log(`[marks] 新划词 #${id} ${paperKey}/${section}${passageIndex == null ? '' : '/p' + passageIndex} ` +
          `[${start},${end}) "${rawText.slice(0, 24)}" → ${word ? 'words#' + word.id + ' ' + word.lemma : '未命中'}`);
      res.status(201).json({ mark: markRowToJson({ ...row, word_lemma: word ? word.lemma : null }), deduped: false, created: true });
    } catch (err) {
      res.status(500).json({ error: String(err && err.message ? err.message : err) });
    }
  });

  // ------------------------------------------------------------------ 列表
  // GET /api/marks?exam=cet6&limit=200 → 按 created_at 倒序
  // exam 参数按 exam.db 的套卷集合过滤；缺题库时降级为不过滤并回报 exam_available=false。
  router.get('/', (req, res) => {
    try {
      const limit = Math.min(Math.max(Number(req.query.limit || 200) || 200, 1), MARK_LIST_MAX);
      const examType = req.query.exam == null || req.query.exam === '' ? '' : String(req.query.exam);
      let paperKeys = null;
      let examAvailable = false;
      if (examType) {
        if (exam.ensure()) {
          examAvailable = true;
          const papers = exam.listPapers(examType) || [];
          paperKeys = new Set(papers.map((p) => p.paper_key));
        }
      }
      const rows = q.all.all();
      const words = new Map();
      for (const r of rows) {
        if (r.word_id != null && !words.has(r.word_id)) {
          const w = q.lemmaById.get(r.word_id);
          words.set(r.word_id, w ? w.lemma : null);
        }
      }
      let marks = rows.map((r) => markRowToJson({ ...r, word_lemma: r.word_id == null ? null : words.get(r.word_id) }));
      if (paperKeys) marks = marks.filter((m) => paperKeys.has(m.paper_key));
      marks = marks.slice(0, limit);
      res.json({
        marks,
        items: marks,
        count: marks.length,
        exams: examType || null,
        exam_available: examAvailable,
      });
    } catch (err) {
      res.status(500).json({ error: String(err && err.message ? err.message : err) });
    }
  });

  // ------------------------------------------------------------------ 删除
  // DELETE /api/marks/:id
  router.delete('/:id', (req, res) => {
    try {
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id <= 0) return res.status(404).json({ error: 'mark not found: ' + req.params.id });
      const out = q.del.run(id);
      if (!out.changes) return res.status(404).json({ error: 'mark not found: ' + id });
      res.json({ ok: true, id });
    } catch (err) {
      res.status(500).json({ error: String(err && err.message ? err.message : err) });
    }
  });

  // ------------------------------------------------------------------ 加入复习
  // POST /api/marks/:id/add-to-review
  // 只 UPDATE review_states.due_at = now（严格一条 UPDATE），不动 level/strength/streak，不写 review_logs。
  router.post('/:id/add-to-review', (req, res) => {
    try {
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id <= 0) return res.status(404).json({ error: 'mark not found: ' + req.params.id });
      const mark = q.one.get(id);
      if (!mark) return res.status(404).json({ error: 'mark not found: ' + id });
      if (mark.word_id == null) {
        return res.status(400).json({ error: '该划词未命中词库（word_id 为空），不能加入复习', mark_id: id });
      }
      const st = q.state.get(mark.word_id);
      if (!st) return res.status(404).json({ error: 'review state not found for word_id ' + mark.word_id });
      const now = isoUtc();
      q.touchDue.run(now, mark.word_id);
      res.json({ ok: true, mark_id: id, word_id: mark.word_id, due_at: now });
    } catch (err) {
      res.status(500).json({ error: String(err && err.message ? err.message : err) });
    }
  });

  return router;
}

/**
 * POST /api/review/add {word_ids:[...]}
 *
 * 通用「加入复习」（星空/词条/划词都走它）：对存在的词**只**把 due_at 置 now。
 * 不写 review_logs、不改 level/strength/streak/total_*（蓝图 D3 红线）。
 *
 * 返回：
 *   added   实际存在并已置 due 的去重词数
 *   skipped 同一请求内重复出现的 word_id 数（每词只处理一次）
 *   missing 词库/复习状态里不存在的 id（含非法值）数量
 */
export function createReviewAddHandler({ db, tx, log = console.log }) {
  const runTx = tx || ((fn) => fn());
  const q = {
    state: db.prepare('SELECT word_id FROM review_states WHERE word_id = ?'),
    touchDue: db.prepare('UPDATE review_states SET due_at = ? WHERE word_id = ?'),
  };
  const MAX_BATCH = 2000;

  return (req, res) => {
    try {
      const body = req.body || {};
      if (!Array.isArray(body.word_ids)) return res.status(400).json({ error: 'word_ids 必须是数组' });
      if (body.word_ids.length > MAX_BATCH) {
        return res.status(400).json({ error: `word_ids 一次最多 ${MAX_BATCH} 个` });
      }
      const now = isoUtc();
      let added = 0;
      let skipped = 0;
      const missingIds = [];
      const addedIds = [];
      const seen = new Set();
      runTx(() => {
        for (const raw of body.word_ids) {
          const id = toInt(raw);
          if (id == null || id <= 0) { missingIds.push(raw); continue; }
          if (seen.has(id)) { skipped += 1; continue; }
          seen.add(id);
          if (!q.state.get(id)) { missingIds.push(id); continue; }
          q.touchDue.run(now, id);
          added += 1;
          addedIds.push(id);
        }
      });
      log(`[review] 加入复习 ${added} 个词（skipped ${skipped}，missing ${missingIds.length}）`);
      res.json({
        ok: true,
        due_at: now,
        added,
        skipped,
        missing: missingIds.length,
        added_ids: addedIds,
        missing_ids: missingIds.slice(0, 50),
      });
    } catch (err) {
      res.status(500).json({ error: String(err && err.message ? err.message : err) });
    }
  };
}

/** /api/stats 用：text_marks 行数（表由启动迁移创建，旧库兜底）。 */
export function countMarks(db) {
  try {
    return Number(db.prepare('SELECT COUNT(*) c FROM text_marks').get().c) || 0;
  } catch {
    return 0;
  }
}
