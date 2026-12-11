// 词穹 WordVault —— M2 启动迁移
//
// 用途：在 server 启动、挂路由之前，把「刷题」相关的用户表建到 wordvault.db 里。
// 这些表**故意不写进 scripts/pipeline/build_db.py 的 SCHEMA**（蓝图 §4 / D3）：
// build_db 是「删库重建」的管线，若把这些表写进 SCHEMA，重建时会被连带清空；
// 它们的所有者是服务端，生命周期跟着用户走，而不是跟着词库快照走。
//
// 幂等约定：
//   - 每次启动都执行 CREATE TABLE/INDEX IF NOT EXISTS（无副作用，自愈被手工删掉的表）；
//   - 用 PRAGMA user_version 记录 practice schema 版本（0 → 1），重复启动版本不变；
//   - 不写 settings 行（避免每次启动产生一次无意义写入）。
//
// 注意：PRAGMA user_version 是整库级标记。build_db.py 重建库时会重置为 0，
// 下次启动本迁移会重新建表并置 1 —— 这是预期行为（重建库本来就没有 practice 表）。

export const PRACTICE_SCHEMA_VERSION = 1;

// 迁移负责的 3 张表（M3 划词也读 text_marks，但写入由 task-7 做）
export const PRACTICE_TABLES = ['practice_sessions', 'wrong_book', 'text_marks'];

const DDL = `
CREATE TABLE IF NOT EXISTS practice_sessions(
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  paper_key       TEXT    NOT NULL,
  mode            TEXT    NOT NULL,              -- full / section
  section         TEXT,                          -- full 为 NULL；section 为题型名
  scope_json      TEXT    NOT NULL,              -- 本次会话的题目 uid 数组（固定顺序）
  answers_json    TEXT    NOT NULL DEFAULT '{}', -- {uid: 用户答案}
  current_uid     TEXT,                          -- 断点续做：最后停留的题
  elapsed_sec     INTEGER NOT NULL DEFAULT 0,    -- 累计用时（秒，前端上报）
  revealed_uids   TEXT    NOT NULL DEFAULT '[]', -- 主动看过答案/解析的 uid（看答案不算掌握）
  result_json     TEXT,                          -- 交卷后的判分结果（未交卷为 NULL）
  state_revision  INTEGER NOT NULL DEFAULT 1,    -- 乐观并发：每次 PUT +1
  started_at      TEXT    NOT NULL,
  submitted_at    TEXT
);
CREATE INDEX IF NOT EXISTS idx_practice_active
  ON practice_sessions(paper_key, mode, section, submitted_at);
CREATE INDEX IF NOT EXISTS idx_practice_history
  ON practice_sessions(submitted_at, id);

CREATE TABLE IF NOT EXISTS wrong_book(
  uid            TEXT    PRIMARY KEY,            -- exam_questions.uid（跨卷唯一）
  paper_key      TEXT    NOT NULL,
  section        TEXT    NOT NULL,
  q_no           INTEGER,
  word_id        INTEGER,                        -- 仅 cloze_answer 有高可信词映射，其余 NULL
  wrong_count    INTEGER NOT NULL DEFAULT 0,
  resolved       INTEGER NOT NULL DEFAULT 0,     -- 重做答对且未 reveal → 1
  first_wrong_at TEXT,
  last_wrong_at  TEXT,
  updated_at     TEXT
);
CREATE INDEX IF NOT EXISTS idx_wrong_open
  ON wrong_book(resolved, last_wrong_at);
CREATE INDEX IF NOT EXISTS idx_wrong_paper
  ON wrong_book(paper_key, section);

CREATE TABLE IF NOT EXISTS text_marks(
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  paper_key     TEXT    NOT NULL,
  section       TEXT,
  passage_index INTEGER,                         -- 材料内第几段（0 起）
  start_offset  INTEGER,                         -- UTF-16 偏移，与前端选区一致
  end_offset    INTEGER,
  text          TEXT    NOT NULL,
  word_id       INTEGER,                         -- 命中词库时的 words.id，未命中为 NULL
  created_at    TEXT    NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_text_marks_paper
  ON text_marks(paper_key, section);
`;

function tableNames(db) {
  return db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name);
}

export function readSchemaVersion(db) {
  const row = db.prepare('PRAGMA user_version').get();
  return Number((row && row.user_version) || 0);
}

/**
 * 幂等执行练习相关迁移。
 * @param {import('node:sqlite').DatabaseSync} db 已打开的 wordvault.db
 * @returns {{version:number, previousVersion:number, created:string[], tables:string[], ok:boolean}}
 */
export function runMigrations(db, { log = console.log } = {}) {
  const previousVersion = readSchemaVersion(db);
  const existing = new Set(tableNames(db));
  const missingBefore = PRACTICE_TABLES.filter((t) => !existing.has(t));

  db.exec(DDL);

  if (readSchemaVersion(db) < PRACTICE_SCHEMA_VERSION) {
    db.exec(`PRAGMA user_version = ${PRACTICE_SCHEMA_VERSION}`);
  }

  const after = new Set(tableNames(db));
  const missingAfter = PRACTICE_TABLES.filter((t) => !after.has(t));
  const version = readSchemaVersion(db);

  const created = [...missingBefore];
  if (log) {
    if (created.length) log(`[migrate] 建表 ${created.join('/')}（user_version ${previousVersion} → ${version}）`);
    else if (previousVersion < PRACTICE_SCHEMA_VERSION) log(`[migrate] 表已存在，仅更新 user_version ${previousVersion} → ${version}`);
    else log(`[migrate] practice schema v${version} 已就绪（幂等，无变更）`);
    if (missingAfter.length) log(`[migrate] ⚠️ 仍有表缺失: ${missingAfter.join('/')}`);
  }

  return {
    version,
    previousVersion,
    created,
    tables: PRACTICE_TABLES.filter((t) => after.has(t)),
    ok: missingAfter.length === 0,
  };
}
