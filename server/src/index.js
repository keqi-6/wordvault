// 词穹 WordVault —— 本地后端
import express from 'express';
// Node 22.5+ 自带 sqlite，省掉 better-sqlite3 的原生编译依赖（本机 Node 24 上 gyp 编译失败）
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  LEVEL_DAYS, MAX_LEVEL, ITEM_ERROR,
  nextLevel, dueAt, strengthOf, pickItemTypes, isoUtc,
} from './srs.js';
// M2 刷题：内容库只读（exam.db）+ 练习会话/错题本（practice_* 建在 wordvault.db）
import { runMigrations } from './migrate.js';
import { createExamService, createExamRouter } from './exam.js';
import { createExplainService } from './explain.js';
import { createPracticeRouter, countPracticeStats } from './practice.js';
// M3：划词生词本（text_marks）+ 通用「加入复习」+ 学习数据备份/恢复（只导出个人记录）
import { createMarksRouter, createReviewAddHandler, countMarks } from './marks.js';
import { createBackupRouter } from './backup.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..');
const DB_PATH = process.env.WORDVAULT_DB || path.join(ROOT, 'data', 'wordvault.db');
const WEB_DIST = path.join(ROOT, 'web', 'dist');
const PORT = Number(process.env.PORT || 8787);
const HOST = process.env.HOST || '127.0.0.1';

if (!fs.existsSync(DB_PATH)) {
  console.error('[wordvault] 找不到数据库: ' + DB_PATH);
  console.error('           请先运行 scripts\\run_pipeline.ps1 生成数据。');
  process.exit(1);
}

const db = new DatabaseSync(DB_PATH);
db.exec('PRAGMA journal_mode = WAL');
// M2：学习写入（review_*）与练习写入（practice_*）可能并发，统一等锁 5s，
// 避免瞬时 SQLITE_BUSY 直接变成 500。题库连接在 exam.js 里同样设 busy_timeout。
db.exec('PRAGMA busy_timeout = 5000');

// node:sqlite 没有 better-sqlite3 的 transaction() 包装，自己实现一个
function tx(fn) {
  db.exec('BEGIN');
  try {
    const out = fn();
    db.exec('COMMIT');
    return out;
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw err;
  }
}

// M2 启动迁移：在 DB 打开后、注册路由前幂等建 practice_sessions / wrong_book / text_marks。
// 重复启动无副作用（IF NOT EXISTS + PRAGMA user_version 标记）；这些表不写进 build_db.py 的 SCHEMA。
const migration = runMigrations(db);

const app = express();
// M3 备份导入：一份完整备份含 review_states 全量（~2.6 万行），体积可达数 MB，
// 只为 /api/import/backup 放宽 JSON 上限；其余接口维持 2mb 不放宽。
app.use('/api/import/backup', express.json({ limit: '32mb' }));
app.use(express.json({ limit: '2mb' }));
app.use((req, res, next) => { res.setHeader('Access-Control-Allow-Origin', '*'); next(); });

// M2 刷题路由：/api/exam/* 只读内容库（缺 data/exam.db 时 503，不阻塞本服务启动）；
// /api/practice/* 读写 wordvault.db 的 practice_* 表；练习提交不碰 review_states。
const exam = createExamService();
app.use('/api/exam', createExamRouter(exam));
// M4：复习解析（morphemes 拆解）与答错关系提示（relations），只读 wordvault.db
const explain = createExplainService(db);
app.use('/api/practice', createPracticeRouter({ db, exam, tx }));
// M3：划词生词本（/api/marks）、通用「加入复习」（/api/review/add）、备份恢复（/api/export|import/backup）
app.use('/api/marks', createMarksRouter({ db, exam, tx }));
app.post('/api/review/add', createReviewAddHandler({ db, tx }));
app.use('/api', createBackupRouter({ db, tx }));

const firstLine = (s) => String(s || '').split('\n')[0];

const q = {
  word: db.prepare('SELECT * FROM words WHERE lemma = ?'),
  senses: db.prepare('SELECT * FROM senses WHERE word_id = ? ORDER BY ordinal'),
  phrases: db.prepare('SELECT * FROM phrases WHERE word_id = ? LIMIT 40'),
  examples: db.prepare('SELECT * FROM examples WHERE word_id = ? LIMIT 6'),
  rel: db.prepare('SELECT r.kind, r.layer, r.weight, r.note, w.id, w.lemma, w.translation, ' +
                  'w.scenario_major, w.scenario_minor, rs.strength, rs.level, w.lit ' +
                  'FROM relations r JOIN words w ON w.id = r.dst_id ' +
                  'LEFT JOIN review_states rs ON rs.word_id = w.id ' +
                  'WHERE r.src_id = ? ORDER BY r.layer, r.weight DESC LIMIT 200'),
  state: db.prepare('SELECT * FROM review_states WHERE word_id = ?'),
  errors: db.prepare('SELECT error_type, cnt FROM error_stats WHERE word_id = ? ORDER BY cnt DESC'),
  zhGloss: db.prepare('SELECT zh, src FROM zh_gloss WHERE word_id = ? LIMIT 12'),
  skyAll: db.prepare('SELECT w.id, w.lemma, w.x, w.y, w.z, w.scenario_major, w.scenario_minor, ' +
                     'w.frq, w.lit, w.is_satellite, w.translation, ' +
                     'rs.strength, rs.level, rs.due_at ' +
                     'FROM words w LEFT JOIN review_states rs ON rs.word_id = w.id'),
};

// ---------------------------------------------------------------- 基础
app.get('/api/health', (req, res) => {
  const words = db.prepare('SELECT COUNT(*) c FROM words').get().c;
  const lit = db.prepare('SELECT COUNT(*) c FROM words WHERE lit = 1').get().c;
  const builtAt = db.prepare("SELECT value FROM settings WHERE key='built_at'").get();
  // examDb：题库（内容库）状态，ok/missing + 版本；缺库时其他既有字段照常返回
  res.json({ ok: true, words, lit, builtAt: builtAt ? builtAt.value : '', db: DB_PATH,
             examDb: exam.health() });
});

app.get('/api/settings', (req, res) => {
  const rows = db.prepare('SELECT key, value FROM settings').all();
  res.json({ levelDays: LEVEL_DAYS, settings: Object.fromEntries(rows.map(r => [r.key, r.value])) });
});

// ---------------------------------------------------------------- 星空
// 所有星相（布局）：情景分区 / 词根家族 / 前缀家族 / 后缀家族 / 语义场
app.get('/api/layouts', (req, res) => {
  const metas = db.prepare('SELECT * FROM layout_meta').all();
  const out = metas.map(m => ({
    key: m.layout, zh: m.zh, desc: m.descr, depth: m.depth, edgesLayer: m.edges_layer,
    clusterCount: m.cluster_count, wordCount: m.word_count,
    clusters: db.prepare('SELECT cluster, zh, cnt, cx, cy, cz, kind FROM layout_clusters WHERE layout = ? ORDER BY cnt DESC')
      .all(m.layout).map(c => ({ key: c.cluster, zh: c.zh, count: c.cnt, kind: c.kind, center: [c.cx, c.cy, c.cz] })),
  }));
  res.json({ layouts: out });
});

// stars 支持按星相取不同坐标：/api/sky?layout=root
app.get('/api/sky', (req, res) => {
  const layout = String(req.query.layout || 'scenario');
  const major = req.query.major, minor = req.query.minor, litOnly = req.query.litOnly;
  const metaRow = db.prepare('SELECT * FROM layout_meta WHERE layout = ?').get(layout);
  if (!metaRow) return res.status(404).json({ error: 'unknown layout: ' + layout });

  let stars;
  if (layout === 'scenario') {
    let rows = q.skyAll.all();
    if (major) rows = rows.filter(r => r.scenario_major === major);
    if (minor) rows = rows.filter(r => r.scenario_minor === minor);
    if (litOnly === '1') rows = rows.filter(r => r.lit === 1);
    stars = rows.map(r => ({
      id: r.id, lemma: r.lemma, x: r.x, y: r.y, z: r.z,
      group: r.scenario_major, groupZh: '', major: r.scenario_major, minor: r.scenario_minor,
      frq: r.frq, lit: r.lit, satellite: r.is_satellite,
      strength: r.strength == null ? 0 : r.strength, level: r.level == null ? 0 : r.level,
      due: r.due_at, translation: firstLine(r.translation),
    }));
    const zhOf = {};
    for (const m of db.prepare('SELECT DISTINCT major, major_zh FROM scenarios').all()) zhOf[m.major] = m.major_zh;
    for (const s of stars) s.groupZh = zhOf[s.group] || s.group;
  } else {
    let rows = db.prepare(
      'SELECT w.id, w.lemma, l.x AS x, l.y AS y, l.z AS z, l.cluster AS cluster, l.cluster_zh AS cluster_zh, ' +
      'w.frq, w.lit, w.is_satellite, w.translation, w.scenario_major, w.scenario_minor, ' +
      'rs.strength, rs.level, rs.due_at ' +
      'FROM layouts l JOIN words w ON w.id = l.word_id ' +
      'LEFT JOIN review_states rs ON rs.word_id = w.id WHERE l.layout = ?').all(layout);
    if (major) rows = rows.filter(r => r.cluster === major);
    if (litOnly === '1') rows = rows.filter(r => r.lit === 1);
    stars = rows.map(r => ({
      id: r.id, lemma: r.lemma, x: r.x, y: r.y, z: r.z,
      group: r.cluster, groupZh: r.cluster_zh, major: r.cluster, minor: '',
      frq: r.frq, lit: r.lit, satellite: r.is_satellite,
      strength: r.strength == null ? 0 : r.strength, level: r.level == null ? 0 : r.level,
      due: r.due_at, translation: firstLine(r.translation),
    }));
  }

  const clusters = db.prepare('SELECT cluster, zh, cnt, cx, cy, cz, kind FROM layout_clusters WHERE layout = ? ORDER BY cnt DESC')
    .all(layout).map(c => ({ key: c.cluster, zh: c.zh, count: c.cnt, kind: c.kind, center: [c.cx, c.cy, c.cz] }));
  const kindOf = Object.fromEntries(clusters.map(c => [c.key, c.kind]));
  for (const s of stars) s.groupKind = kindOf[s.group] || 'family';

  const scRows = db.prepare('SELECT * FROM scenarios').all();
  const majors = {};
  for (const m of scRows) {
    if (!majors[m.major]) majors[m.major] = { key: m.major, zh: m.major_zh, center: [m.cx, m.cy, m.cz], minors: [] };
    majors[m.major].minors.push({ key: m.minor, zh: m.minor_zh, center: [m.cx, m.cy, m.cz], count: m.cnt });
  }

  res.json({
    layout,
    meta: { key: layout, zh: metaRow.zh, desc: metaRow.descr, depth: metaRow.depth, edgesLayer: metaRow.edges_layer },
    clusters,
    majors: Object.values(majors),
    stars,
    litCount: stars.filter(s => s.lit).length,
  });
});

app.get('/api/scenarios', (req, res) => {
  const rows = db.prepare('SELECT * FROM scenarios ORDER BY major, minor').all();
  const majors = {};
  for (const r of rows) {
    if (!majors[r.major]) majors[r.major] = { key: r.major, zh: r.major_zh, minors: [] };
    majors[r.major].minors.push({ key: r.minor, zh: r.minor_zh, count: r.cnt, center: [r.cx, r.cy, r.cz] });
  }
  res.json({ majors: Object.values(majors) });
});

// 全图边表：给前端「按层全量显示边」用，避免逐词请求
app.get('/api/graph', (req, res) => {
  const layer = req.query.layer;
  const major = req.query.major;
  const clauses = [];
  const params = [];
  if (layer) { clauses.push('r.layer = ?'); params.push(layer); }
  if (major) { clauses.push('ws.scenario_major = ?'); params.push(major); }
  const where = clauses.length ? ' WHERE ' + clauses.join(' AND ') : '';
  const rows = db.prepare(
    'SELECT r.src_id AS a, r.dst_id AS b, r.layer, r.kind, r.weight, r.note ' +
    'FROM relations r JOIN words ws ON ws.id = r.src_id' + where).all(...params);
  const byLayer = {};
  for (const r of rows) byLayer[r.layer] = (byLayer[r.layer] || 0) + 1;
  res.json({ count: rows.length, byLayer, edges: rows });
});

// ---------------------------------------------------------------- 词条
app.get('/api/word/:lemma', (req, res) => {
  const w = q.word.get(String(req.params.lemma || '').toLowerCase());
  if (!w) return res.status(404).json({ error: 'not found' });
  const sides = { semantic: [], morphology: [], scenario: [] };
  for (const r of q.rel.all(w.id)) {
    const bucket = sides[r.layer] || (sides[r.layer] = []);
    bucket.push({
      id: r.id, lemma: r.lemma, translation: firstLine(r.translation),
      kind: r.kind, weight: r.weight, note: r.note,
      strength: r.strength == null ? 0 : r.strength, level: r.level == null ? 0 : r.level, lit: r.lit,
    });
  }
  res.json({
    word: w,
    senses: q.senses.all(w.id),
    phrases: q.phrases.all(w.id),
    examples: q.examples.all(w.id),
    relations: sides,
    review: q.state.get(w.id) || null,
    errors: q.errors.all(w.id),
    zhGloss: q.zhGloss.all(w.id),
  });
});

app.get('/api/search', (req, res) => {
  const qq = String(req.query.q || '').trim().toLowerCase();
  const limit = Math.min(Number(req.query.limit || 30), 200);
  if (!qq) return res.json({ results: [] });
  const like = '%' + qq + '%';
  const rows = db.prepare(
    'SELECT w.id, w.lemma, w.translation, w.scenario_major, w.scenario_minor, w.lit, w.frq, ' +
    '       rs.strength, rs.level, ' +
    '       CASE WHEN w.lemma = ? THEN 0 WHEN w.lemma LIKE ? THEN 1 ELSE 2 END AS rank ' +
    '  FROM words w LEFT JOIN review_states rs ON rs.word_id = w.id ' +
    ' WHERE w.lemma LIKE ? OR w.translation LIKE ? ' +
    '    OR EXISTS (SELECT 1 FROM zh_gloss z WHERE z.word_id = w.id AND z.zh LIKE ?) ' +
    ' ORDER BY rank, CASE WHEN w.frq = 0 THEN 999999 ELSE w.frq END LIMIT ?')
    .all(qq, qq + '%', like, like, like, limit);
  res.json({ results: rows.map(r => ({ ...r, translation: firstLine(r.translation) })) });
});

app.get('/api/stats', (req, res) => {
  const total = db.prepare('SELECT COUNT(*) c FROM words WHERE lit = 1').get().c;
  const touched = db.prepare('SELECT COUNT(*) c FROM review_states WHERE total_reviews > 0').get().c;
  const mastering = db.prepare('SELECT COUNT(*) c FROM review_states WHERE level >= 5').get().c;
  const nowISO = isoUtc();
  const due = db.prepare('SELECT COUNT(*) c FROM review_states s JOIN words w ON w.id = s.word_id ' +
                         'WHERE s.due_at <= ? AND w.lit = 1').get(nowISO).c;
  const reviews = db.prepare('SELECT COUNT(*) c FROM review_logs').get().c;
  const correct = db.prepare('SELECT COUNT(*) c FROM review_logs WHERE correct = 1').get().c;
  const byError = db.prepare('SELECT error_type, SUM(cnt) c FROM error_stats GROUP BY error_type ORDER BY c DESC').all();
  const byMajor = db.prepare('SELECT w.scenario_major m, COUNT(*) n, ' +
    'SUM(CASE WHEN s.total_reviews > 0 THEN 1 ELSE 0 END) touched, ' +
    'AVG(COALESCE(s.strength,0)) avg_strength ' +
    'FROM words w JOIN review_states s ON s.word_id = w.id WHERE w.lit = 1 GROUP BY w.scenario_major').all();
  // M2：错题本未解决数 + 已交卷练习场次。表由启动迁移创建，正常路径一定存在；
  // 仍用 try 兜底，保证 /api/stats 在旧库（未迁移）上不会整体 500。
  let practice = { wrong: 0, practiceSubmitted: 0 };
  try { practice = countPracticeStats(db); } catch { /* ignore */ }
  // M3：划词标记数（WrongBookView 顶栏/统计用；表由启动迁移创建，旧库兜底为 0）
  const marks = countMarks(db);
  res.json({ total, touched, mastering, due, reviews, correct,
             accuracy: reviews ? correct / reviews : 0, byError, byMajor,
             wrong: practice.wrong, practiceSubmitted: practice.practiceSubmitted, marks });
});

// ---------------------------------------------------------------- 初始自评
const BANDS = [[1, 1000], [1001, 2000], [2001, 3000], [3001, 5000], [5001, 8000], [8001, 999999]];

// 干扰项要挑得像：同词性优先、释义长度接近、同情景优先。
// 纯随机挑会给出「学术的」对「性别」这种一眼就能排除的选项。
function distractorTranslations(wordRow, n) {
  const want = n || 3;
  const correct = firstLine(wordRow.translation);
  const len = correct.length;
  const lo = Math.max(2, Math.floor(len * 0.55));
  const hi = Math.max(lo + 2, Math.ceil(len * 1.7));
  const out = [];
  const pick = (sql, params) => {
    for (const row of db.prepare(sql).all(...params)) {
      const t = firstLine(row.translation);
      if (t && t !== correct && !out.includes(t)) out.push(t);
      if (out.length >= want) return;
    }
  };
  pick('SELECT translation FROM words WHERE id != ? AND translation != \'\' AND scenario_major = ? ' +
       'AND pos = ? AND LENGTH(translation) BETWEEN ? AND ? ' +
       'ORDER BY ABS(LENGTH(translation) - ?), RANDOM() LIMIT 12',
       [wordRow.id, wordRow.scenario_major, wordRow.pos || '', lo, hi, len]);
  pick('SELECT translation FROM words WHERE id != ? AND translation != \'\' AND scenario_major = ? ' +
       'AND LENGTH(translation) BETWEEN ? AND ? ' +
       'ORDER BY ABS(LENGTH(translation) - ?), RANDOM() LIMIT 12',
       [wordRow.id, wordRow.scenario_major, lo, hi, len]);
  pick('SELECT translation FROM words WHERE id != ? AND translation != \'\' AND pos = ? ' +
       'ORDER BY ABS(LENGTH(translation) - ?), RANDOM() LIMIT 12',
       [wordRow.id, wordRow.pos || '', len]);
  let guard = 0;
  while (out.length < want && guard++ < 12) {
    const r = db.prepare('SELECT translation FROM words WHERE id != ? AND translation != \'\' ORDER BY RANDOM() LIMIT 1').get(wordRow.id);
    if (!r) break;
    const t = firstLine(r.translation);
    if (t && t !== correct && !out.includes(t)) out.push(t);
  }
  return out.slice(0, want);
}

app.get('/api/assessment', (req, res) => {
  const count = Math.min(Number(req.query.count || 60), 200);
  const per = Math.max(1, Math.ceil(count / BANDS.length));
  const picked = [];
  const seen = new Set();
  const addRows = (rows) => {
    for (const r of rows) {
      if (picked.length >= count) break;
      if (seen.has(r.id)) continue;
      seen.add(r.id);
      picked.push(r);
    }
  };
  // 分档抽样：每档只取 frq 落在该档内的词。原来写成 `frq = 0 OR (frq BETWEEN ...)`，
  // 害得 90 个「无词频」词被塞进每一个档；现在 frq=0 不参与分档，分档后单独兜底。
  for (const band of BANDS) {
    if (picked.length >= count) break;
    addRows(db.prepare('SELECT * FROM words WHERE in_cet6 = 1 AND translation != \'\' ' +
                       'AND frq >= ? AND frq <= ? ORDER BY RANDOM() LIMIT ?')
      .all(band[0], band[1], per * 4));
  }
  // frq=0 的词单独兜底（共 90 个），不影响 60 题总数
  if (picked.length < count) {
    addRows(db.prepare('SELECT * FROM words WHERE in_cet6 = 1 AND translation != \'\' ' +
                       'AND frq = 0 ORDER BY RANDOM() LIMIT ?').all(count * 2));
  }
  let guard = 0;
  while (picked.length < count && guard++ < 12) {
    const rows = db.prepare('SELECT * FROM words WHERE in_cet6 = 1 AND translation != \'\' ORDER BY RANDOM() LIMIT ?')
      .all(count * 2);
    for (const r of rows) {
      if (picked.length >= count) break;
      if (seen.has(r.id)) continue;
      seen.add(r.id);
      picked.push(r);
    }
  }
  const questions = picked.map(w => {
    const correct = firstLine(w.translation);
    const opts = [correct].concat(distractorTranslations(w, 3));
    for (let i = opts.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [opts[i], opts[j]] = [opts[j], opts[i]];
    }
    return { word_id: w.id, lemma: w.lemma, item_type: 'meaning_en2zh',
             prompt: w.lemma, options: opts, answer: correct };
  });
  res.json({ questions, count: questions.length });
});

app.post('/api/assessment/submit', (req, res) => {
  const answers = Array.isArray(req.body && req.body.answers) ? req.body.answers : [];
  const upd = db.prepare('UPDATE review_states SET pre_known = ?, level = ?, strength = ?, streak = 0, ' +
                         'due_at = ?, last_review_at = ? WHERE word_id = ?');
  const nowISO = isoUtc();
  let known = 0;
  let skipped = 0;
  let correctTotal = 0;
  tx(() => {
    for (const a of answers) {
      const st = q.state.get(a.word_id);
      if (a.correct) correctTotal += 1;
      // 已进入复习的词（有复习记录或 level>0）不再被自评静默降级：整条状态写入跳过。
      // 选「跳过」而不是「取 max 合并」：自评只负责给新词定初始水平；
      // 已复习词的 level/strength/due 只由复习（round/submit）决定。
      if (st && (st.total_reviews > 0 || Number(st.level) > 0)) { skipped += 1; continue; }
      const lv = a.correct ? 2 : 0;
      if (a.correct) known += 1;
      upd.run(a.correct ? 1 : 0, lv, a.correct ? 0.55 : 0.05,
              a.correct ? dueAt(2) : nowISO, nowISO, a.word_id);
    }
  });
  // preKnown = 本轮「新词」答对的个数（写进 pre_known 的那些）；
  // correctTotal = 本轮答对总数（含已复习词的作答，用于前端展示，不改这些词的状态）。
  res.json({ ok: true, total: answers.length, preKnown: known, skipped, correctTotal });
});

// ---------------------------------------------------------------- 复习
function shuffled(arr) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

// 「中译英选词」的英文干扰项：同情景优先、词长接近的其他词；没有题库时也能生成题目。
function distractorLemmas(wordRow, n) {
  const want = n || 3;
  const correct = String(wordRow.lemma || '');
  const len = correct.length;
  const lo = Math.max(2, Math.floor(len * 0.6));
  const hi = Math.max(lo + 2, Math.ceil(len * 1.6));
  const out = [];
  const pick = (sql, params) => {
    for (const row of db.prepare(sql).all(...params)) {
      if (row.lemma && row.lemma !== correct && !out.includes(row.lemma)) out.push(row.lemma);
      if (out.length >= want) return;
    }
  };
  pick('SELECT lemma FROM words WHERE id != ? AND lemma != \'\' AND scenario_major = ? ' +
       'AND LENGTH(lemma) BETWEEN ? AND ? ORDER BY ABS(LENGTH(lemma) - ?), RANDOM() LIMIT 12',
       [wordRow.id, wordRow.scenario_major, lo, hi, len]);
  pick('SELECT lemma FROM words WHERE id != ? AND lemma != \'\' AND LENGTH(lemma) BETWEEN ? AND ? ' +
       'ORDER BY ABS(LENGTH(lemma) - ?), RANDOM() LIMIT 12', [wordRow.id, lo, hi, len]);
  let guard = 0;
  while (out.length < want && guard++ < 12) {
    const r = db.prepare('SELECT lemma FROM words WHERE id != ? AND lemma != \'\' ORDER BY RANDOM() LIMIT 1').get(wordRow.id);
    if (!r || !r.lemma || out.includes(r.lemma)) continue;
    out.push(r.lemma);
  }
  return out.slice(0, want);
}

// 无题库时的「英译中选义」题
function meaningEn2ZhItem(w) {
  const correct = firstLine(w.translation);
  if (!correct) return null;
  return { item_type: 'meaning_en2zh', prompt: w.lemma,
           options: shuffled([correct].concat(distractorTranslations(w, 3))),
           answer: correct, source: 'glossary', source_ref: '' };
}

// 无题库时的「中译英选词」题（L4–6 基础池与 meaning 错题补救会用到）
function meaningZh2EnItem(w) {
  const prompt = firstLine(w.translation);
  if (!prompt || !w.lemma) return null;
  return { item_type: 'meaning_zh2en', prompt,
           options: shuffled([w.lemma].concat(distractorLemmas(w, 3))),
           answer: w.lemma, source: 'glossary', source_ref: '' };
}

// 把句中目标词（词边界、大小写不敏感）替换成 ____，供真题语境题使用；未命中返回 ''。
// 用 lookaround 而不是 \b：lemma 可能带连字符，\b 在词尾/连字符处的行为不可靠。
function blankWordInSentence(sentence, lemma) {
  const target = String(lemma || '').trim();
  if (!target || !sentence) return '';
  const escaped = target.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp('(?<![A-Za-z])' + escaped + '(?![A-Za-z])', 'gi');
  const blanked = String(sentence).replace(re, '____');
  return blanked === sentence ? '' : blanked;
}

// 本轮为一个词生成 2–3 道题。顺序由 pickItemTypes 决定：错误类型补练在前，level 基础池补足。
// listening 的数据保留在 quiz_items（500 句），但本轮不接入：前端还没有音频题设计，task-8 再定。
function itemsForWord(w) {
  const st = q.state.get(w.id) || {};
  const weak = q.errors.all(w.id).map(e => e.error_type);
  const chosen = pickItemTypes(weak, st.level || 0);
  const out = [];
  for (const t of chosen) {
    if (t === 'context') {
      // 语境题优先级（M4 task-10）：
      //   1) quiz_items 里现成的真题挖空句（479 条）；
      //   2) 动态从 exam.db 取一句含该词的真题原句，挖空后作语境题（不写 quiz_items/examples）；
      //   3) 都没有 → 回退词义题，不把单词本身冒充语境。
      const row = db.prepare("SELECT * FROM quiz_items WHERE word_id = ? AND item_type = 'context' LIMIT 1").get(w.id);
      const correct = firstLine(w.translation);
      if (row && row.prompt && correct) {
        out.push({ item_type: 'context', prompt: row.prompt,
                   options: shuffled([correct].concat(distractorTranslations(w, 3))),
                   answer: correct, source: row.source || 'exam', source_ref: row.source_ref || '' });
        continue;
      }
      if (correct) {
        const hit = exam.findContextSentence(w.lemma);
        const blanked = hit ? blankWordInSentence(hit.sentence, w.lemma) : '';
        if (hit && blanked) {
          out.push({ item_type: 'context', prompt: blanked,
                     options: shuffled([correct].concat(distractorTranslations(w, 3))),
                     answer: correct, source: 'exam-context',
                     source_ref: (hit.paper_key || '') + '/' + (hit.section || '') });
          continue;
        }
      }
      // 该词既无现成语境题、真题句里也找不到 → 回退到词义题
      const fallback = meaningEn2ZhItem(w);
      if (fallback) out.push(fallback);
      continue;
    }
    const row = db.prepare('SELECT * FROM quiz_items WHERE word_id = ? AND item_type = ? LIMIT 1').get(w.id, t);
    if (row) {
      out.push({ item_type: row.item_type, prompt: row.prompt,
                 options: JSON.parse(row.options || '[]'), answer: row.answer,
                 source: row.source, source_ref: row.source_ref });
      continue;
    }
    if (t === 'meaning_en2zh') {
      const it = meaningEn2ZhItem(w);
      if (it) out.push(it);
    } else if (t === 'meaning_zh2en') {
      const it = meaningZh2EnItem(w);
      if (it) out.push(it);
    } else if (t === 'spelling') {
      if (!firstLine(w.translation)) continue;
      out.push({ item_type: 'spelling', prompt: firstLine(w.translation), options: [],
                 answer: w.lemma, source: 'glossary', source_ref: w.phonetic || '' });
    }
    // collocation 没有题库/搭配数据时不出题，不编造搭配
  }
  // M4：每个 review item 都带 explanation（无数据时为空串），有关系时附 relations。
  if (!out.length) return out;
  const info = explain.explainWord(w);
  return out.map((item) => {
    const next = { ...item, explanation: info.explanation };
    if (info.relations.length) next.relations = info.relations;
    return next;
  });
}

// 到期队列条件：lit 词、复习过的词、自评认识过的词，以及自评答错（strength 0.05、due=now）的词。
// 最后一项 OR s.strength > 0 是 M0 补的：旧条件让 5,535 个非 lit 六级词自评答错后永远进不了队列。
const QUEUE_WHERE = 's.due_at <= ? AND (w.lit = 1 OR s.total_reviews > 0 OR s.pre_known = 1 OR s.strength > 0)';

app.get('/api/review/queue', (req, res) => {
  const size = Math.min(Number(req.query.size || 20), 100);
  const nowISO = isoUtc();
  const rows = db.prepare('SELECT w.* FROM words w JOIN review_states s ON s.word_id = w.id ' +
                          'WHERE ' + QUEUE_WHERE + ' ORDER BY s.due_at ASC LIMIT ?').all(nowISO, size);
  const dueTotal = db.prepare('SELECT COUNT(*) c FROM words w JOIN review_states s ON s.word_id = w.id ' +
                              'WHERE ' + QUEUE_WHERE).get(nowISO).c;
  const words = rows.map(w => {
    const st = q.state.get(w.id) || {};
    return {
      id: w.id, lemma: w.lemma, phonetic: w.phonetic, translation: w.translation,
      scenario_major: w.scenario_major, scenario_minor: w.scenario_minor,
      x: w.x, y: w.y, z: w.z,
      strength: st.strength == null ? 0 : st.strength,
      level: st.level == null ? 0 : st.level,
      examples: q.examples.all(w.id).slice(0, 1),
      items: itemsForWord(w),
    };
  });
  res.json({ dueTotal, batchSize: words.length, words });
});

app.post('/api/review/submit', (req, res) => {
  const body = req.body || {};
  const wordId = body.word_id;
  const itemType = body.item_type || '';
  const correct = !!body.correct;
  const elapsed = Number(body.elapsed_ms || 0);
  const hinted = body.hinted ? 1 : 0;
  if (!wordId) return res.status(400).json({ error: 'word_id required' });
  const st = q.state.get(wordId);
  if (!st) return res.status(404).json({ error: 'state not found' });
  const lvBefore = st.level;
  const lv = nextLevel(st.level, correct);
  const streak = correct ? (st.streak || 0) + 1 : 0;
  const strength = strengthOf(lv, streak, correct);
  const due = dueAt(lv);
  const nowISO = isoUtc();
  const errType = correct ? '' : (ITEM_ERROR[itemType] || 'meaning');
  tx(() => {
    db.prepare('UPDATE review_states SET level=?, streak=?, due_at=?, last_review_at=?, ' +
               'total_reviews=total_reviews+1, total_correct=total_correct+?, strength=?, ' +
               'mastering=CASE WHEN ?>=5 THEN 1 ELSE mastering END WHERE word_id=?')
      .run(lv, streak, due, nowISO, correct ? 1 : 0, strength, lv, wordId);
    db.prepare('INSERT INTO review_logs(word_id, reviewed_at, item_type, correct, elapsed_ms, ' +
               'hinted, error_type, level_before, level_after) VALUES(?,?,?,?,?,?,?,?,?)')
      .run(wordId, nowISO, itemType, correct ? 1 : 0, elapsed, hinted, errType, lvBefore, lv);
    if (!correct) {
      db.prepare('INSERT INTO error_stats(word_id, error_type, cnt) VALUES(?,?,1) ' +
                 'ON CONFLICT(word_id, error_type) DO UPDATE SET cnt = cnt + 1').run(wordId, errType);
    }
  });
  res.json({ ok: true, level: lv, levelBefore: lvBefore, streak, strength, due_at: due, errorType: errType });
});

// 按「词」结算一轮：一个词 2–3 题全部答完后调用一次（ReviewView 使用）。
// 旧 /api/review/submit 是单题接口，保留以兼容；但它每题都会 nextLevel+dueAt，同一词 3 题全对会连升 3 级，
// 所以复习闭环必须按轮结算。
//
// 结算规则：
//   - 本轮任一题 hinted（看过提示/答案）→ level 不变（不升级也不降级）；
//   - 否则全对 → nextLevel(+1)；错多于对 → nextLevel(-1)；其余不变；
//   - streak：全对 +1，否则清零；
//   - strength：全对按 correct=true，其余按 correct=false（沿用旧接口「答错降强度」的语义）；
//   - due_at：按新 level 的间隔重排。
// 统计口径：total_reviews 按「轮」+1（不按题），total_correct 按本轮答对题数累加。
app.post('/api/review/round', (req, res) => {
  const body = req.body || {};
  const wordId = body.word_id;
  const answers = Array.isArray(body.answers) ? body.answers : [];
  if (!wordId) return res.status(400).json({ error: 'word_id required' });
  if (!answers.length) return res.status(400).json({ error: 'answers required' });
  const st = q.state.get(wordId);
  if (!st) return res.status(404).json({ error: 'state not found' });

  const total = answers.length;
  const correctCount = answers.filter(a => a && a.correct).length;
  const anyHinted = answers.some(a => a && a.hinted);
  const levelBefore = Number(st.level) || 0;
  const allCorrect = correctCount === total && !anyHinted;
  let levelAfter = levelBefore;
  if (!anyHinted) {
    if (allCorrect) levelAfter = nextLevel(levelBefore, true);
    else if (total - correctCount > correctCount) levelAfter = nextLevel(levelBefore, false);
  }
  const streak = allCorrect ? (Number(st.streak) || 0) + 1 : 0;
  const strength = strengthOf(levelAfter, streak, allCorrect);
  const due = dueAt(levelAfter);
  const nowISO = isoUtc();
  const errorTypes = [];
  tx(() => {
    db.prepare('UPDATE review_states SET level=?, streak=?, due_at=?, last_review_at=?, ' +
               'total_reviews=total_reviews+1, total_correct=total_correct+?, strength=?, ' +
               'mastering=CASE WHEN ?>=5 THEN 1 ELSE mastering END WHERE word_id=?')
      .run(levelAfter, streak, due, nowISO, correctCount, strength, levelAfter, wordId);
    for (const a of answers) {
      const itemType = String((a && a.item_type) || '');
      const correct = !!(a && a.correct);
      const hinted = a && a.hinted ? 1 : 0;
      const elapsed = Number((a && a.elapsed_ms) || 0);
      const errType = correct ? '' : (ITEM_ERROR[itemType] || 'meaning');
      // 逐题写日志：hinted 保留；level_before/after 用「本轮」的结算值（不是每题推进后的值）
      db.prepare('INSERT INTO review_logs(word_id, reviewed_at, item_type, correct, elapsed_ms, ' +
                 'hinted, error_type, level_before, level_after) VALUES(?,?,?,?,?,?,?,?,?)')
        .run(wordId, nowISO, itemType, correct ? 1 : 0, elapsed, hinted, errType, levelBefore, levelAfter);
      if (!correct) {
        // 错题才写错误类型，驱动下一轮首题；hinted 但答对不计错（但会阻止升级）
        errorTypes.push(errType);
        db.prepare('INSERT INTO error_stats(word_id, error_type, cnt) VALUES(?,?,1) ' +
                   'ON CONFLICT(word_id, error_type) DO UPDATE SET cnt = cnt + 1').run(wordId, errType);
      }
    }
  });
  // M4：仅针对本轮答错的题型给关系提示（morphology 优先、semantic 次之）。
  // hints 契约：[{lemma, layer, kind, translation, error_type}]，最多 2 条；无关系/全对 → []。
  const hintErrorTypes = [...new Set(errorTypes)];
  const hints = hintErrorTypes.length ? explain.hintsForWord(wordId, hintErrorTypes) : [];
  res.json({ ok: true, word_id: wordId, levelBefore, levelAfter, correctCount, total,
             hinted: anyHinted, streak, strength, due_at: due,
             errorTypes: hintErrorTypes, hints });
});

// ---------------------------------------------------------------- 导出
app.get('/api/export/csv', (req, res) => {
  // 表头写的是 major/minor，SQL 也必须用同名 alias 返回，否则 r[h] 取不到 → 两列全空
  const rows = db.prepare('SELECT w.lemma, w.phonetic, w.translation, ' +
    'w.scenario_major AS major, w.scenario_minor AS minor, ' +
    's.level, s.streak, s.strength, s.due_at, s.last_review_at, s.total_reviews, s.total_correct, s.pre_known, ' +
    '(SELECT GROUP_CONCAT(error_type || \':\' || cnt, \'|\') FROM error_stats e WHERE e.word_id = w.id) AS errors ' +
    'FROM words w JOIN review_states s ON s.word_id = w.id ' +
    'WHERE s.total_reviews > 0 OR s.pre_known = 1 ORDER BY w.lemma').all();
  const head = ['lemma', 'phonetic', 'translation', 'major', 'minor', 'level', 'streak', 'strength',
                'due_at', 'last_review_at', 'total_reviews', 'total_correct', 'pre_known', 'errors'];
  const esc = (v) => '"' + String(v == null ? '' : v).replace(/"/g, '""').replace(/\r?\n/g, ' ') + '"';
  const lines = [head.join(',')];
  for (const r of rows) lines.push(head.map(h => esc(r[h])).join(','));
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="wordvault-progress.csv"');
  res.send('\ufeff' + lines.join('\n'));
});

app.get('/api/export/json', (req, res) => {
  const rows = db.prepare('SELECT w.lemma, s.* FROM words w JOIN review_states s ON s.word_id = w.id ' +
                          'WHERE s.total_reviews > 0 OR s.pre_known = 1').all();
  res.setHeader('Content-Disposition', 'attachment; filename="wordvault-progress.json"');
  res.json({ exportedAt: new Date().toISOString(), count: rows.length, rows });
});

// ---------------------------------------------------------------- 静态前端
if (fs.existsSync(WEB_DIST)) {
  app.use(express.static(WEB_DIST));
  app.get(/^\/(?!api\/).*/, (req, res) => res.sendFile(path.join(WEB_DIST, 'index.html')));
} else {
  app.get('/', (req, res) => res.type('html').send(
    '<meta charset="utf-8"><body style="font-family:system-ui;background:#05060c;color:#dfe7ff;padding:40px">' +
    '<h2>词穹 WordVault 后端已启动</h2><p>前端还没构建：在 <code>web/</code> 下运行 <code>npm install</code> 后 <code>npm run build</code>。</p>' +
    '<p>健康检查：<a style="color:#8ab4ff" href="/api/health">/api/health</a></p></body>'));
}

app.listen(PORT, HOST, () => {
  const words = db.prepare('SELECT COUNT(*) c FROM words').get().c;
  console.log('[wordvault] http://' + HOST + ':' + PORT + '  词条 ' + words + '  数据库 ' + DB_PATH);
});
