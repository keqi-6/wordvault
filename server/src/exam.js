// 词穹 WordVault —— 真题内容库（exam.db）只读访问层 + /api/exam 路由
//
// 约定（docs/实现蓝图.md D1 / docs/题库导入报告.md §10）：
//   - exam.db 是「导入生成的只读内容库」，本模块只 SELECT，不写任何内容库文件；
//   - 缺库时**不阻塞服务启动**：/api/exam/* 统一 503，/api/health 报 examDb.status='missing'；
//   - 题库路径可用 env WORDVAULT_EXAM_DB 覆盖（默认 <项目根>/data/exam.db）；
//   - 音频根取 exam_meta.audio_root，可用 env WORDVAULT_EXAM_AUDIO_ROOT 覆盖；
//     sendFile 前做目录穿越校验，缺文件 404 JSON。
import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..');
const DEFAULT_EXAM_DB = path.join(ROOT, 'data', 'exam.db');

// 固定学科顺序（蓝图 §4 / 导入报告 §10）：听力 → 选词填空 → 长篇匹配 → 仔细阅读 1/2 → 写作 → 翻译
export const SECTION_ORDER = ['listening', 'cloze', 'matching', 'reading1', 'reading2', 'writing', 'translation'];
export const SECTION_SET = new Set(SECTION_ORDER);

// 客观题 qtype（可判分）；essay/translation 是主观题，按设计无答案
export const OBJECTIVE_QTYPES = new Set(['mcq', 'blank', 'match']);
export const SUBJECTIVE_SECTIONS = new Set(['writing', 'translation']);

function parseJson(text, fallback) {
  if (text == null || text === '') return fallback;
  try {
    const v = JSON.parse(text);
    return v == null ? fallback : v;
  } catch {
    return fallback;
  }
}

// ---------------------------------------------------------------- 真题语境索引（M4 task-10）
// 复习时动态从 exam_sections 取含目标词的句子做 context 题（不写 quiz_items/examples）。
// 质量门槛（蓝图 §7 第 3 条）：只取 status='ok'、按 [.!?] 切句、长度 20–240、去重；
// 语境题优先 cloze 挖空句之外的原句，材料范围限定 passage / paragraphs / groups.lines。
const CONTEXT_SECTION_ORDER = ['cloze', 'reading1', 'reading2', 'matching', 'listening'];
const CONTEXT_SECTION_PRIORITY = new Map(CONTEXT_SECTION_ORDER.map((s, i) => [s, i]));
const CONTEXT_MIN_LEN = 20;
const CONTEXT_MAX_LEN = 240;

/** 按句末标点 [.!?] 切句；合并连续空白，去掉首尾空白。 */
function splitContextSentences(text) {
  const normalized = String(text == null ? '' : text).replace(/\s+/g, ' ').trim();
  if (!normalized) return [];
  return normalized
    .split(/(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * 从一节材料的 content 里抽取可当语境的英文文本：
 *   cloze      → passage
 *   reading1/2 → passage / passage2（导入层都是字符串，兼容少数数组/对象写法）
 *   matching   → paragraphs[].text
 *   listening  → groups[].lines[].en
 * writing/translation 的中文提示词与范文不参与（避免生成中文提示）。
 */
function extractContextTexts(section, content) {
  const texts = [];
  const pushString = (v) => {
    if (typeof v === 'string' && v.trim()) texts.push(v);
  };
  const pushPassage = (v) => {
    if (typeof v === 'string') pushString(v);
    else if (Array.isArray(v)) for (const item of v) pushString(item && (item.text || item.en));
  };
  if (!content || typeof content !== 'object') return texts;
  if (section === 'cloze') {
    pushPassage(content.passage);
  } else if (section === 'reading1' || section === 'reading2') {
    pushPassage(content.passage);
    pushPassage(content.passage2);
  } else if (section === 'matching') {
    if (Array.isArray(content.paragraphs)) {
      for (const p of content.paragraphs) if (p && typeof p.text === 'string') pushString(p.text);
    }
  } else if (section === 'listening') {
    if (Array.isArray(content.groups)) {
      for (const g of content.groups) {
        if (!g || !Array.isArray(g.lines)) continue;
        for (const line of g.lines) if (line && typeof line.en === 'string') pushString(line.en);
      }
    }
  }
  return texts;
}

function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** 词边界、大小写不敏感的整词正则（lemmas 都是单个单词/短语，不用 \b 以兼容连字符）。 */
function wordBoundaryRegex(word) {
  return new RegExp('(?<![A-Za-z])' + escapeRegExp(word) + '(?![A-Za-z])', 'i');
}

const sectionIndex = (s) => {
  const i = SECTION_ORDER.indexOf(s);
  return i < 0 ? SECTION_ORDER.length : i;
};

/** 把 exam_questions 行转成**不含答案/解析**的题面（防泄题）。 */
function toQuestion(row) {
  if (!row) return null;
  return {
    uid: row.uid,
    section: row.section,
    q_no: row.q_no,
    q_index: row.q_index,
    qtype: row.qtype,
    group_key: row.group_key,
    stem: row.stem,
    options: parseJson(row.options_json, []),
  };
}

function toSection(row) {
  return {
    section: row.section,
    group_key: row.group_key,
    directions: row.directions,
    content: parseJson(row.content_json, {}),
    translation: parseJson(row.translation_json, {}),
    // 材料级解析只出现在 writing/translation（范文/参考译文说明），与 content 里的
    // model_essay / reference_translation 同源；题目级 analysis_text 一律不下发（见 toQuestion）。
    analysis_text: row.analysis_text,
    status: row.status,
  };
}

export function createExamService({ dbPath = process.env.WORDVAULT_EXAM_DB || DEFAULT_EXAM_DB, log = console.log } = {}) {
  const state = {
    dbPath,
    db: null,
    meta: {},
    version: '',
    papers: 0,
    error: '',
    lastOpenAttempt: 0,
    audioRoot: '',
    // 真题语境索引：首次 findContextSentence 时构建，之后只在内存查（不重复遍历 480 节材料）
    contextIndex: null,
    contextCache: new Map(),
  };
  let stmts = null;

  function loadMeta() {
    const rows = state.db.prepare('SELECT key, value FROM exam_meta').all();
    state.meta = Object.fromEntries(rows.map((r) => [r.key, r.value]));
    state.version = state.meta.question_bank_version || state.meta.schema_version || '';
    state.papers = state.db.prepare('SELECT COUNT(*) AS c FROM exam_papers').get().c;
    state.audioRoot = state.meta.audio_root || '';
  }

  function open() {
    state.error = '';
    if (!fs.existsSync(dbPath)) {
      state.error = 'missing: 找不到题库文件 ' + dbPath;
      return false;
    }
    try {
      const db = new DatabaseSync(dbPath, { readOnly: true });
      db.exec('PRAGMA busy_timeout = 5000');
      // 校验表结构，避免把别的 db 当题库（只读打开，不会写坏文件）
      const tables = new Set(
        db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name),
      );
      const need = ['exam_meta', 'exam_papers', 'exam_sections', 'exam_questions'];
      const missing = need.filter((t) => !tables.has(t));
      if (missing.length) {
        db.close();
        state.error = `题库缺少表: ${missing.join('/')}（${dbPath}）`;
        return false;
      }
      state.db = db;
      loadMeta();
      // 重新打开题库后旧的语境索引/查询缓存作废（例如题库晚于服务导入完成）
      state.contextIndex = null;
      state.contextCache.clear();
      stmts = {
        paperList: db.prepare(
          'SELECT * FROM exam_papers WHERE exam_type = ? ORDER BY year DESC, month DESC, set_no DESC',
        ),
        paperOne: db.prepare('SELECT * FROM exam_papers WHERE paper_key = ?'),
        paperCounts: db.prepare('SELECT paper_key, section, COUNT(*) AS c FROM exam_questions GROUP BY paper_key, section'),
        sections: db.prepare('SELECT * FROM exam_sections WHERE paper_key = ?'),
        questions: db.prepare(
          'SELECT uid, section, q_no, q_index, qtype, group_key, stem, options_json ' +
            'FROM exam_questions WHERE paper_key = ?',
        ),
        questionOne: db.prepare('SELECT * FROM exam_questions WHERE uid = ?'),
        questionWord: db.prepare(
          "SELECT word_id FROM exam_question_words WHERE uid = ? AND role = 'cloze_answer' LIMIT 1",
        ),
        audioPaper: db.prepare('SELECT paper_key, audio_path FROM exam_papers WHERE paper_key = ?'),
        // 语境索引的原料：只读 status='ok' 的材料行；首查时才真正扫描/构建
        contextSections: db.prepare(
          "SELECT paper_key, section, group_key, content_json FROM exam_sections WHERE status = 'ok'",
        ),
      };
      return true;
    } catch (err) {
      state.db = null;
      stmts = null;
      state.error = '打开题库失败: ' + (err && err.message ? err.message : String(err));
      return false;
    }
  }

  /** 缺库时允许后续每次请求重试（题库可能在服务启动后才导入完成）。 */
  function ensure() {
    if (state.db) return true;
    return open();
  }

  function getMeta() {
    return { ...state.meta };
  }

  function health() {
    const ok = ensure();
    if (!ok) return { status: 'missing', path: dbPath, error: state.error };
    return {
      status: 'ok',
      path: dbPath,
      version: state.version,
      schemaVersion: state.meta.schema_version || '',
      sourceVersion: state.meta.source_version || '',
      importedAt: state.meta.imported_at || '',
      papers: state.papers,
      audioRoot: state.audioRoot || null,
      audioRootExists: state.audioRoot ? fs.existsSync(state.audioRoot) : false,
    };
  }

  function countsOf(paperKey) {
    const out = {};
    for (const r of stmts.paperCounts.all()) {
      if (r.paper_key !== paperKey) continue;
      out[r.section] = r.c;
    }
    return out;
  }

  function paperToJson(row, counts) {
    const sections = SECTION_ORDER.filter((s) => (counts[s] || 0) > 0).map((s) => ({
      section: s,
      question_count: counts[s],
    }));
    return {
      paper_key: row.paper_key,
      exam_type: row.exam_type,
      year: row.year,
      month: row.month,
      set_no: row.set_no,
      completeness: row.completeness,
      has_listening: !!row.has_listening,
      has_cloze: !!row.has_cloze,
      has_matching: !!row.has_matching,
      has_reading1: !!row.has_reading1,
      has_reading2: !!row.has_reading2,
      has_writing: !!row.has_writing,
      has_translation: !!row.has_translation,
      audio_path: row.audio_path || null,
      sections,
      total_questions: sections.reduce((n, s) => n + s.question_count, 0),
    };
  }

  /** GET /api/exam/papers 的数据体；按 year/month/set 倒序。 */
  function listPapers(examType = 'cet6') {
    if (!ensure()) return null;
    const countsByPaper = {};
    for (const r of stmts.paperCounts.all()) {
      (countsByPaper[r.paper_key] || (countsByPaper[r.paper_key] = {}))[r.section] = r.c;
    }
    return stmts.paperList
      .all(examType)
      .map((row) => paperToJson(row, countsByPaper[row.paper_key] || {}));
  }

  function listSectionRows(paperKey) {
    return stmts.sections
      .all(paperKey)
      .sort((a, b) => sectionIndex(a.section) - sectionIndex(b.section) || String(a.group_key).localeCompare(String(b.group_key)));
  }

  function listQuestionRows(paperKey) {
    return stmts.questions
      .all(paperKey)
      .sort((a, b) => sectionIndex(a.section) - sectionIndex(b.section) || a.q_index - b.q_index);
  }

  /**
   * 单卷详情：paper（同列表字段）+ sections（材料）+ questions（题面，不含答案/解析）。
   * 返回 null 表示套卷不存在。
   */
  function getPaperDetail(paperKey) {
    if (!ensure()) return null;
    const row = stmts.paperOne.get(paperKey);
    if (!row) return null;
    return {
      paper: paperToJson(row, countsOf(paperKey)),
      sections: listSectionRows(paperKey).map(toSection),
      questions: listQuestionRows(paperKey).map(toQuestion),
    };
  }

  /** 会话 scope：full = 整卷全部题；section = 某题型全部题。顺序固定（学科顺序 + q_index）。 */
  function getScope(paperKey, mode = 'full', section = null) {
    if (!ensure()) return null;
    const rows = listQuestionRows(paperKey);
    if (mode === 'section') return rows.filter((r) => r.section === section).map((r) => r.uid);
    return rows.map((r) => r.uid);
  }

  function getSectionQuestionCounts(paperKey) {
    return countsOf(paperKey);
  }

  /** 取一批 uid 的完整题目行（含答案，仅供服务端判分/reveal 使用，绝不下发题面）。 */
  function getQuestionRows(uids) {
    if (!ensure()) return null;
    const out = new Map();
    const list = [...new Set(uids)].filter(Boolean);
    // node:sqlite 参数上限 32766；套卷最多 57 题，按 500 分批保守处理
    for (let i = 0; i < list.length; i += 500) {
      const chunk = list.slice(i, i + 500);
      const sql = 'SELECT * FROM exam_questions WHERE uid IN (' + chunk.map(() => '?').join(',') + ')';
      for (const row of state.db.prepare(sql).all(...chunk)) out.set(row.uid, row);
    }
    return out;
  }

  function getQuestionRow(uid) {
    if (!ensure()) return null;
    return stmts.questionOne.get(uid) || null;
  }

  /** cloze 答案词 → words.id（高可信映射，仅 cloze_answer；M3 错题本/词级回流用）。 */
  function getClozeWordId(uid) {
    if (!ensure()) return null;
    const row = stmts.questionWord.get(uid);
    return row ? row.word_id : null;
  }

  /**
   * 懒加载真题语境句子索引（首次调用构建，之后查内存）。
   * 返回数组，元素 { sentence, paper_key, section }；
   * 排序 = 材料优先级（cloze → reading1/2 → matching → listening）+ paper_key + 句子长度，
   * 同句只保留第一次出现（去重），保证同一词每次返回同一句（可测试、可缓存）。
   */
  function buildContextIndex() {
    if (state.contextIndex) return state.contextIndex;
    const entries = [];
    const seen = new Set();
    // 题库尚未就绪/查询失败时不缓存空索引，等题库导入后下一次调用自动重建
    if (!ensure()) return entries;
    let rows = [];
    try {
      rows = stmts.contextSections.all();
    } catch (err) {
      return entries;
    }
    const raw = [];
    for (const row of rows) {
      const section = String(row.section || '');
      const priority = CONTEXT_SECTION_PRIORITY.has(section) ? CONTEXT_SECTION_PRIORITY.get(section) : 99;
      if (priority === 99) continue;
      const content = parseJson(row.content_json, null);
      if (!content) continue;
      for (const text of extractContextTexts(section, content)) {
        for (const sentence of splitContextSentences(text)) {
          if (sentence.length < CONTEXT_MIN_LEN || sentence.length > CONTEXT_MAX_LEN) continue;
          // cloze 挖空句带 __(26)__ 占位：既没法再挖一次，也容易和答案撞车，直接跳过
          if (sentence.includes('__')) continue;
          raw.push({
            sentence,
            paper_key: String(row.paper_key || ''),
            section,
            priority,
          });
        }
      }
    }
    raw.sort((a, b) => (
      a.priority - b.priority
      || String(a.paper_key).localeCompare(String(b.paper_key))
      || a.sentence.length - b.sentence.length
    ));
    for (const item of raw) {
      const lower = item.sentence.toLowerCase();
      if (seen.has(lower)) continue;
      seen.add(lower);
      entries.push({ sentence: item.sentence, paper_key: item.paper_key, section: item.section });
    }
    state.contextIndex = entries;
    return entries;
  }

  /**
   * 取一句含该词的真题原句：{ sentence, paper_key, section }（zh 目前题库没有句级中文，缺省）。
   * 匹配规则：大小写不敏感、词边界、整词；找不到返回 null（调用方回退词义题）。
   * 同一词可能有多个候选句：优先句首大写、无中文夹注、长度适中的句子（同分时按索引顺序，
   * 即材料优先级 cloze → 阅读 → 匹配 → 听力）。结果按词缓存。
   */
  function findContextSentence(word) {
    const target = String(word == null ? '' : word).trim();
    if (!target || /[^\x00-\x7F]/.test(target)) return null;
    if (state.contextCache.has(target)) return state.contextCache.get(target);
    const index = buildContextIndex();
    let found = null;
    if (index.length) {
      const re = wordBoundaryRegex(target);
      const globalRe = new RegExp(re.source, 'gi');
      const lowerTarget = target.toLowerCase();
      let bestScore = -1;
      for (const entry of index) {
        if (!re.test(entry.sentence)) continue;
        const sentence = entry.sentence;
        let score = 0;
        // 句首大写/数字：过滤掉段落抽取导致的半句小写开头
        if (/^["'(]?[A-Z0-9]/.test(sentence)) score += 3;
        // 无中文夹注（cloze 原文会带 (灵丹妙药) 这类注释）
        if (!/[\u3400-\u9fff]/.test(sentence)) score += 2;
        // 长度适中：太短缺语境，太长读着累（已限定 20–240）
        if (sentence.length >= 60 && sentence.length <= 160) score += 1;
        // 句里还有该词的变形（emissions/emitted…）时挖空会漏答案，扣分避开
        const lowerSentence = sentence.toLowerCase();
        const exactCount = (sentence.match(globalRe) || []).length;
        let formCount = 0;
        for (let i = lowerSentence.indexOf(lowerTarget); i >= 0; i = lowerSentence.indexOf(lowerTarget, i + 1)) formCount += 1;
        if (formCount > exactCount) score -= 2;
        if (score > bestScore) {
          bestScore = score;
          found = { sentence, paper_key: entry.paper_key, section: entry.section };
        }
      }
    }
    // 命中/未命中都缓存；题库重新打开时 open() 会清空缓存，避免缺库期间的 null 固化
    if (state.contextCache.size > 20000) state.contextCache.clear();
    state.contextCache.set(target, found);
    return found;
  }

  /** 语境索引规模（调试用；构建前为 0，不触发构建）。 */
  function contextIndexSize() {
    return state.contextIndex ? state.contextIndex.length : 0;
  }

  /**
   * 音频定位：paper.audio_path 相对 audio_root。
   * 返回 { ok, path?, size?, error?, status? }；status 用于路由层选 404/400。
   */
  function resolveAudio(paperKey) {
    if (!ensure()) return { ok: false, status: 503, error: '题库未就绪' };
    const paper = stmts.audioPaper.get(paperKey);
    if (!paper) return { ok: false, status: 404, error: 'paper not found: ' + paperKey };
    const audioPath = paper.audio_path || '';
    if (!audioPath) return { ok: false, status: 404, error: '该套卷没有听力音频' };
    const root = process.env.WORDVAULT_EXAM_AUDIO_ROOT || state.audioRoot || '';
    if (!root) return { ok: false, status: 404, error: 'exam_meta 缺少 audio_root，请重跑题库导入' };
    if (!fs.existsSync(root)) return { ok: false, status: 404, error: '音频根目录不存在: ' + root };

    const rootAbs = path.resolve(root);
    const abs = path.resolve(rootAbs, audioPath);
    const rel = path.relative(rootAbs, abs);
    // 目录穿越校验：必须落在 audio_root 之内（同时挡住绝对路径与 .. 逃逸）
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
      return { ok: false, status: 400, error: 'audio_path 越界（目录穿越校验失败）' };
    }
    let stat;
    try {
      stat = fs.statSync(abs);
    } catch {
      return { ok: false, status: 404, error: '音频文件不存在: ' + audioPath };
    }
    if (!stat.isFile()) return { ok: false, status: 404, error: '音频路径不是文件: ' + audioPath };
    return { ok: true, path: abs, size: stat.size };
  }

  function close() {
    if (state.db) {
      try { state.db.close(); } catch { /* ignore */ }
    }
    state.db = null;
    stmts = null;
    state.contextIndex = null;
    state.contextCache.clear();
  }

  // 启动时尝试打开一次：缺库只 log 警告，不退出（不阻塞服务启动）
  if (!open()) log('[exam] ⚠️ ' + state.error + ' → /api/exam/* 将返回 503（可稍后导入题库后重试）');
  else log(`[exam] 题库就绪: ${dbPath}（version ${state.version || '?'}，${state.papers} 套）`);

  return {
    get available() { return !!state.db; },
    get path() { return dbPath; },
    get error() { return state.error; },
    get meta() { return getMeta(); },
    ensure,
    health,
    listPapers,
    getPaperDetail,
    getScope,
    getSectionQuestionCounts,
    getQuestionRows,
    getQuestionRow,
    getClozeWordId,
    findContextSentence,
    contextIndexSize,
    resolveAudio,
    close,
  };
}

/** /api/exam 路由：内容库缺失时统一 503，不阻塞其他接口。 */
export function createExamRouter(exam) {
  const router = express.Router();

  router.use((req, res, next) => {
    if (!exam.ensure()) {
      return res.status(503).json({ error: '题库未就绪（缺少 data/exam.db）', detail: exam.error });
    }
    next();
  });

  // 1) 套卷列表
  router.get('/papers', (req, res) => {
    try {
      const examType = String(req.query.exam || 'cet6');
      const papers = exam.listPapers(examType);
      res.json({ exam: examType, papers });
    } catch (err) {
      res.status(500).json({ error: String(err && err.message ? err.message : err) });
    }
  });

  // 2) 单卷详情（不含题目答案/解析）
  router.get('/paper/:paperKey', (req, res) => {
    try {
      const detail = exam.getPaperDetail(String(req.params.paperKey || ''));
      if (!detail) return res.status(404).json({ error: 'paper not found: ' + req.params.paperKey });
      res.json(detail);
    } catch (err) {
      res.status(500).json({ error: String(err && err.message ? err.message : err) });
    }
  });

  // 3) 听力音频（res.sendFile 自带 Range/206 支持；缺文件 404 JSON）
  router.get('/audio/:paperKey', (req, res) => {
    let info;
    try {
      info = exam.resolveAudio(String(req.params.paperKey || ''));
    } catch (err) {
      return res.status(500).json({ error: String(err && err.message ? err.message : err) });
    }
    if (!info.ok) return res.status(info.status || 404).json({ error: info.error });
    // Content-Type 由 sendFile 按扩展名自动设置；Range/206 也由 send 模块处理
    res.sendFile(info.path, (err) => {
      if (err) {
        if (res.headersSent) return;
        res.status(404).json({ error: '音频读取失败: ' + (err.message || err) });
      }
    });
  });

  return router;
}
