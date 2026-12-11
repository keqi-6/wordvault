"""M0 数据保护回归测试：build_db.dump_user_state / restore_user_state。

背景：build_db.py 重建库时会删掉 data/wordvault.db 并重灌数据，原实现会清空
review_states / review_logs / error_stats 和 examples.is_machine=1 的机器译文。
本测试用临时 SQLite 库验证「删库前快照 + 重建后按 lemma 写回」这条链路。

只依赖 stdlib + sqlite3。build_db.py 通过 importlib 按路径加载：它顶层只有
常量、函数与 import（`ensure_dirs()` 只在 main() 里调用），加载本身不建目录、
不碰真实库。快照目录全部指向 %TEMP%，不会写项目里的 data/backups/。

运行（Windows，DSH 自带 Python）：
    C:\\Users\\35190\\.dsh\\dsh-runtimes\\dsh-primary-runtime\\dependencies\\python\\python.exe ^
        scripts\\pipeline\\test_backup_restore.py
退出码 0 = 全部 PASS，1 = 有 FAIL（逐条打印）。

覆盖：
  1. dump：旧库存在 → 快照 JSON 落盘，四类数据按 lemma 读出；
  2. dump：旧库不存在 → 返回 {}，不报错；
  3. restore：id 漂移后按 lemma 映射写回，review_states 全字段恢复；
     新词表里新增的词保持默认状态，不被误改；
  4. review_logs 行数 / 字段 / word_id 映射恢复；
  5. error_stats 恢复；
  6. 机器译文按 (lemma, en) 恢复；同句已有人工译文时不重复恢复机器译文；
  7. 同一份快照重复 restore 幂等（不产生重复行）；
  8. 快照保留份数可配置（keep=2 → 只留 2 份）；
  9. backup_db_file：删库前整库 .db 快照可打开、含 review_states 与 practice_* 行、
     WAL 里已提交的数据也在、keep 份数可配置且不与 JSON 快照互相覆盖。
"""
from __future__ import annotations

import importlib.util
import json
import re
import shutil
import sqlite3
import sys
import tempfile
import traceback
from pathlib import Path

HERE = Path(__file__).resolve().parent
BUILD_DB_PATH = HERE / "build_db.py"

_CHECKED = 0
_FAILURES: list[str] = []


def check(name: str, cond: bool, detail: str = "") -> None:
    global _CHECKED
    _CHECKED += 1
    if cond:
        print(f"  [PASS] {name}" + (f"  ({detail})" if detail else ""))
    else:
        print(f"  [FAIL] {name}" + (f"  ({detail})" if detail else ""))
        _FAILURES.append(name)


def load_build_db():
    """按路径加载 build_db 模块，不依赖 cwd，也不执行 main()。"""
    spec = importlib.util.spec_from_file_location("build_db_under_test", BUILD_DB_PATH)
    if spec is None or spec.loader is None:
        raise RuntimeError(f"无法加载 {BUILD_DB_PATH}")
    mod = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = mod
    spec.loader.exec_module(mod)
    return mod


# 与 build_db.py SCHEMA 中的用户表定义保持一致（只建测试需要的列）
OLD_SCHEMA = """
CREATE TABLE words(id INTEGER PRIMARY KEY, lemma TEXT UNIQUE NOT NULL);
CREATE TABLE review_states(
  word_id INTEGER PRIMARY KEY,
  level INTEGER DEFAULT 0, streak INTEGER DEFAULT 0, due_at TEXT, last_review_at TEXT,
  total_reviews INTEGER DEFAULT 0, total_correct INTEGER DEFAULT 0,
  strength REAL DEFAULT 0, pre_known INTEGER DEFAULT 0, mastering INTEGER DEFAULT 0);
CREATE TABLE review_logs(
  id INTEGER PRIMARY KEY, word_id INTEGER NOT NULL, reviewed_at TEXT,
  item_type TEXT, correct INTEGER, elapsed_ms INTEGER DEFAULT 0, hinted INTEGER DEFAULT 0,
  error_type TEXT DEFAULT '', level_before INTEGER DEFAULT 0, level_after INTEGER DEFAULT 0);
CREATE TABLE error_stats(
  word_id INTEGER NOT NULL, error_type TEXT NOT NULL,
  cnt INTEGER DEFAULT 0, PRIMARY KEY(word_id, error_type));
CREATE TABLE examples(
  id INTEGER PRIMARY KEY, word_id INTEGER NOT NULL,
  en TEXT, zh TEXT DEFAULT '', source TEXT DEFAULT '', source_ref TEXT DEFAULT '',
  is_machine INTEGER DEFAULT 0);
"""


def make_old_db(path: Path) -> None:
    """造一个「用户已经背过一段时间」的旧库：2 个词，带状态/日志/错因/机器译文。"""
    conn = sqlite3.connect(str(path))
    try:
        conn.executescript(OLD_SCHEMA)
        conn.executemany("INSERT INTO words(id, lemma) VALUES(?,?)",
                         [(1, "apple"), (2, "abandon")])
        conn.executemany(
            "INSERT INTO review_states(word_id,level,streak,due_at,last_review_at,"
            "total_reviews,total_correct,strength,pre_known,mastering) "
            "VALUES(?,?,?,?,?,?,?,?,?,?)",
            [
                (1, 3, 2, "2026-12-05T01:02:03Z", "2026-12-01T00:00:00Z", 7, 5, 0.5734, 1, 2),
                (2, 6, 3, "2026-12-09T18:00:00Z", "2026-12-02T18:00:00Z", 20, 18, 0.95, 0, 1),
            ])
        conn.executemany(
            "INSERT INTO review_logs(id,word_id,reviewed_at,item_type,correct,elapsed_ms,"
            "hinted,error_type,level_before,level_after) VALUES(?,?,?,?,?,?,?,?,?,?)",
            [
                (101, 1, "2026-11-20T10:00:00Z", "meaning_en2zh", 1, 3200, 0, "", 2, 3),
                (102, 1, "2026-11-25T09:30:00Z", "spelling", 0, 8000, 1, "spelling", 3, 2),
                (103, 2, "2026-11-26T20:15:00Z", "listening", 0, 5000, 0, "listening", 6, 5),
            ])
        conn.executemany("INSERT INTO error_stats(word_id,error_type,cnt) VALUES(?,?,?)",
                         [(1, "spelling", 2), (2, "listening", 1)])
        conn.executemany(
            "INSERT INTO examples(word_id,en,zh,source,source_ref,is_machine) VALUES(?,?,?,?,?,?)",
            [
                (1, "I eat an apple every day.", "我每天吃一个苹果。", "tatoeba", "", 0),
                (1, "The apple is red.", "苹果是红色的。", "mymemory", "", 1),
                (2, "They abandon the plan.", "他们放弃了这个计划。", "mymemory", "", 1),
            ])
        conn.commit()
    finally:
        conn.close()


def make_new_db(path: Path) -> None:
    """模拟重建后的新库：同 lemma 但 id 漂移（顺序反了），状态是默认行，
    例句只有人工译文、没有机器译文；另多一个重建后新增的词 zebra。"""
    conn = sqlite3.connect(str(path))
    try:
        conn.executescript(OLD_SCHEMA)
        conn.executemany("INSERT INTO words(id, lemma) VALUES(?,?)",
                         [(10, "abandon"), (20, "apple"), (30, "zebra")])
        defaults = [(10, 0, 0, "2027-01-11T00:00:00Z", None, 0, 0, 0.0, 0, 0),
                    (20, 0, 0, "2027-01-11T00:00:00Z", None, 0, 0, 0.0, 0, 0),
                    (30, 0, 0, "2027-01-11T00:00:00Z", None, 0, 0, 0.0, 0, 0)]
        conn.executemany(
            "INSERT INTO review_states(word_id,level,streak,due_at,last_review_at,"
            "total_reviews,total_correct,strength,pre_known,mastering) "
            "VALUES(?,?,?,?,?,?,?,?,?,?)", defaults)
        conn.executemany(
            "INSERT INTO examples(word_id,en,zh,source,source_ref,is_machine) VALUES(?,?,?,?,?,?)",
            [
                (20, "I eat an apple every day.", "我每天吃一个苹果。", "tatoeba", "", 0),
                (10, "They abandon the plan.", "他们放弃了这个计划（人工复查）", "tatoeba", "", 0),
            ])
        conn.commit()
    finally:
        conn.close()


# M2 起 wordvault.db 里还有服务端迁移建的 practice_* 表（不在 build_db.SCHEMA 里）。
# 整库快照必须把它们一起带走，所以测试库也建这三张表（列取最小集，只验证「表与行都在」）。
PRACTICE_SCHEMA = """
CREATE TABLE practice_sessions(
  id INTEGER PRIMARY KEY AUTOINCREMENT, paper_key TEXT NOT NULL, mode TEXT NOT NULL,
  section TEXT, scope_json TEXT, answers_json TEXT, current_uid TEXT,
  elapsed_sec INTEGER DEFAULT 0, revealed_uids TEXT DEFAULT '[]', result_json TEXT,
  state_revision INTEGER DEFAULT 1, started_at TEXT, submitted_at TEXT);
CREATE TABLE wrong_book(
  uid TEXT PRIMARY KEY, paper_key TEXT, section TEXT, q_no INTEGER, word_id INTEGER,
  wrong_count INTEGER DEFAULT 0, resolved INTEGER DEFAULT 0,
  first_wrong_at TEXT, last_wrong_at TEXT, updated_at TEXT);
CREATE TABLE text_marks(
  id INTEGER PRIMARY KEY AUTOINCREMENT, paper_key TEXT, section TEXT,
  passage_index INTEGER, start_offset INTEGER, end_offset INTEGER,
  text TEXT, word_id INTEGER, created_at TEXT);
"""


def make_practice_db(path: Path) -> sqlite3.Connection:
    """造一个「用户已经在刷题」的库，并**保持连接打开**返回。

    连接保持打开是为了让已提交的数据留在 -wal 里（未 checkpoint）——
    这样能真正验证 backup_db_file 用的是 sqlite backup API，而不是只复制主文件
    （复制主文件会漏掉 WAL 里的行）。
    """
    conn = sqlite3.connect(str(path))
    conn.execute("PRAGMA journal_mode = WAL")
    conn.executescript(OLD_SCHEMA + PRACTICE_SCHEMA)
    conn.executemany("INSERT INTO words(id, lemma) VALUES(?,?)", [(1, "apple"), (2, "abandon")])
    conn.executemany(
        "INSERT INTO review_states(word_id,level,streak,due_at,last_review_at,"
        "total_reviews,total_correct,strength,pre_known,mastering) VALUES(?,?,?,?,?,?,?,?,?,?)",
        [
            (1, 3, 2, "2026-12-05T01:02:03Z", "2026-12-01T00:00:00Z", 7, 5, 0.5734, 1, 2),
            (2, 2, 1, "2026-12-09T18:00:00Z", "2026-12-02T18:00:00Z", 4, 3, 0.4, 0, 1),
        ])
    conn.execute(
        "INSERT INTO practice_sessions(paper_key,mode,section,scope_json,answers_json,"
        "current_uid,elapsed_sec,revealed_uids,state_revision,started_at,submitted_at) "
        "VALUES('2026-06-1','full',NULL,'[\"a:b\"]','{}',NULL,120,'[]',3,"
        "'2026-12-11T00:00:00Z','2026-12-11T00:10:00Z')")
    conn.execute(
        "INSERT INTO practice_sessions(paper_key,mode,section,scope_json,answers_json,"
        "current_uid,elapsed_sec,revealed_uids,state_revision,started_at,submitted_at) "
        "VALUES('2026-06-1','section','cloze','[]','{}',NULL,10,'[]',1,"
        "'2026-12-11T01:00:00Z',NULL)")
    conn.execute("INSERT INTO wrong_book(uid,paper_key,section,q_no,wrong_count,resolved) "
                 "VALUES('2026-06-1:cloze:26','2026-06-1','cloze',26,2,0)")
    conn.execute("INSERT INTO text_marks(paper_key,section,passage_index,start_offset,end_offset,"
                 "text,created_at) VALUES('2026-06-1','cloze',0,10,20,'impose',"
                 "'2026-12-11T02:00:00Z')")
    conn.commit()
    return conn


def state_row(conn, wid: int):
    return conn.execute(
        "SELECT level,streak,due_at,last_review_at,total_reviews,total_correct,"
        "strength,pre_known,mastering FROM review_states WHERE word_id=?", (wid,)).fetchone()


def main() -> int:
    print(f"build_db: {BUILD_DB_PATH}")
    build_db = load_build_db()
    for fn in ("dump_user_state", "restore_user_state"):
        check(f"build_db 暴露 {fn}()", callable(getattr(build_db, fn, None)))

    tmp = Path(tempfile.mkdtemp(prefix="wv_backup_restore_"))
    print(f"临时目录: {tmp}")
    try:
        old_db = tmp / "old.db"
        make_old_db(old_db)

        # ---------- 1) dump ----------
        print("\n[1] dump_user_state（旧库存在）")
        backups = tmp / "backups"
        snap = build_db.dump_user_state(old_db, backup_dir=backups, keep=5)
        snap_path = Path(snap["_meta"]["backup_path"])
        check("返回快照且落盘 JSON", snap_path.exists() and snap_path.parent == backups,
              str(snap_path))
        with open(snap_path, encoding="utf-8") as f:
            on_disk = json.load(f)
        check("落盘 JSON 与返回值一致", on_disk == snap)
        check("_meta.counts 正确",
              snap["_meta"]["counts"] == {"review_states": 2, "review_logs": 3,
                                          "error_stats": 2, "machine_examples": 2},
              str(snap["_meta"]["counts"]))
        check("review_states 按 lemma 读出（含全字段）",
              [s["lemma"] for s in snap["review_states"]] == ["abandon", "apple"]
              and snap["review_states"][1]["level"] == 3
              and snap["review_states"][1]["due_at"] == "2026-12-05T01:02:03Z")
        check("review_logs 带旧 id，按 id 排序",
              [lg["id"] for lg in snap["review_logs"]] == [101, 102, 103])
        check("error_stats 按 lemma 读出",
              {(e["lemma"], e["error_type"], e["cnt"]) for e in snap["error_stats"]}
              == {("apple", "spelling", 2), ("abandon", "listening", 1)})
        check("仅 is_machine=1 的例句进快照",
              {(e["lemma"], e["en"]) for e in snap["machine_examples"]}
              == {("apple", "The apple is red."), ("abandon", "They abandon the plan.")})

        # ---------- 2) dump：旧库不存在 ----------
        print("\n[2] dump_user_state（旧库不存在）")
        missing_dir = tmp / "no_such_backups"
        empty = build_db.dump_user_state(tmp / "nope.db", backup_dir=missing_dir)
        check("旧库不存在返回空 dict 且不报错", empty == {})
        check("旧库不存在时不创建备份目录", not missing_dir.exists())

        # ---------- 3~6) restore ----------
        print("\n[3] restore_user_state（id 漂移 + 默认行覆盖）")
        new_db = tmp / "new.db"
        make_new_db(new_db)
        wid_map = {"abandon": 10, "apple": 20}   # 新库 id 与旧库 1/2 完全不同
        conn = sqlite3.connect(str(new_db))
        try:
            stats = build_db.restore_user_state(conn, snap, wid_map)
            conn.commit()

            check("stats.review_states == 2", stats["review_states"] == 2, str(stats))
            apple = state_row(conn, 20)
            check("apple 状态全字段恢复（按 lemma→新 id 20）",
                  apple == (3, 2, "2026-12-05T01:02:03Z", "2026-12-01T00:00:00Z",
                            7, 5, 0.5734, 1, 2), str(apple))
            abandon = state_row(conn, 10)
            check("abandon 状态全字段恢复（按 lemma→新 id 10）",
                  abandon == (6, 3, "2026-12-09T18:00:00Z", "2026-12-02T18:00:00Z",
                              20, 18, 0.95, 0, 1), str(abandon))
            check("旧 word_id（1/2）不再被引用",
                  conn.execute("SELECT COUNT(*) FROM review_states WHERE word_id IN (1,2)"
                               ).fetchone()[0] == 0)
            zebra = state_row(conn, 30)
            check("重建后新增词 zebra 保持默认状态",
                  zebra == (0, 0, "2027-01-11T00:00:00Z", None, 0, 0, 0.0, 0, 0), str(zebra))

            # ---- review_logs ----
            logs = conn.execute(
                "SELECT id,word_id,reviewed_at,item_type,correct,elapsed_ms,hinted,"
                "error_type,level_before,level_after FROM review_logs ORDER BY id").fetchall()
            check("review_logs 行数 == 3", len(logs) == 3, str(len(logs)))
            check("review_logs 字段与 word_id 映射恢复",
                  logs == [
                      (101, 20, "2026-11-20T10:00:00Z", "meaning_en2zh", 1, 3200, 0, "", 2, 3),
                      (102, 20, "2026-11-25T09:30:00Z", "spelling", 0, 8000, 1, "spelling", 3, 2),
                      (103, 10, "2026-11-26T20:15:00Z", "listening", 0, 5000, 0, "listening", 6, 5),
                  ], str(logs))

            # ---- error_stats ----
            errs = set(conn.execute("SELECT word_id,error_type,cnt FROM error_stats").fetchall())
            check("error_stats 恢复（word_id 已映射）",
                  errs == {(20, "spelling", 2), (10, "listening", 1)}, str(errs))

            # ---- 机器译文 ----
            machine = conn.execute(
                "SELECT word_id,en,zh,source FROM examples WHERE is_machine=1").fetchall()
            check("机器译文按 (lemma,en) 恢复", len(machine) == 1, str(machine))
            check("机器译文内容/映射正确",
                  machine == [(20, "The apple is red.", "苹果是红色的。", "mymemory")], str(machine))
            check("同句已有人工译文时不重复恢复机器译文",
                  conn.execute("SELECT COUNT(*) FROM examples WHERE word_id=10 AND en=?",
                               ("They abandon the plan.",)).fetchone()[0] == 1)
            check("人工译文未被改写",
                  conn.execute("SELECT is_machine FROM examples WHERE word_id=20 AND en=?",
                               ("I eat an apple every day.",)).fetchone()[0] == 0)

            # ---------- 7) 重复 restore 幂等 ----------
            print("\n[4] 同一份快照重复 restore（幂等）")
            stats2 = build_db.restore_user_state(conn, snap, wid_map)
            conn.commit()
            counts = (
                conn.execute("SELECT COUNT(*) FROM review_states").fetchone()[0],
                conn.execute("SELECT COUNT(*) FROM review_logs").fetchone()[0],
                conn.execute("SELECT COUNT(*) FROM error_stats").fetchone()[0],
                conn.execute("SELECT COUNT(*) FROM examples WHERE is_machine=1").fetchone()[0],
            )
            check("重复 restore 不产生重复行", counts == (3, 3, 2, 1), str(counts))
            check("重复 restore 后状态不变", state_row(conn, 20) == apple)
            check("重复 restore 计入已存在而跳过",
                  stats2["skipped_examples"] == 2, str(stats2))
        finally:
            conn.close()

        # ---------- 8) 保留份数可配置 ----------
        print("\n[5] 快照保留份数（keep 可配置）")
        for _ in range(3):
            build_db.dump_user_state(old_db, backup_dir=backups, keep=2)
        kept = sorted(backups.glob("pre_rebuild_*.json"))
        check("keep=2 时只保留最近 2 份", len(kept) == 2,
              ", ".join(p.name for p in kept))

        # ---------- 9) 整库快照（M2 practice_* 兜底） ----------
        print("\n[6] backup_db_file（删库前整库 .db 快照）")
        check("build_db 暴露 backup_db_file()", callable(getattr(build_db, "backup_db_file", None)))

        # 9a) 旧库不存在 → None，且不创建目录
        no_dir = tmp / "db_backups_missing"
        check("旧库不存在返回 None", build_db.backup_db_file(tmp / "nope.db", backup_dir=no_dir) is None)
        check("旧库不存在时不创建备份目录", not no_dir.exists())

        # 9b) 带 practice_* 的 WAL 库：快照可打开、行/表齐全
        wal_db = tmp / "wal.db"
        wal_backups = tmp / "db_backups"
        wal_conn = make_practice_db(wal_db)
        try:
            snap_db = build_db.backup_db_file(wal_db, backup_dir=wal_backups, keep=5)
        finally:
            wal_conn.close()
        check("返回 .db 快照且落在备份目录",
              snap_db is not None and Path(snap_db).exists()
              and Path(snap_db).parent == wal_backups and Path(snap_db).suffix == ".db",
              str(snap_db))
        check("命名符合 pre_rebuild_<ts>.db",
              bool(re.fullmatch(r"pre_rebuild_\d{8}T\d{6}Z(_\d+)?\.db", Path(snap_db).name)),
              Path(snap_db).name)

        snap_conn = sqlite3.connect(str(snap_db))
        try:
            check("快照 quick_check=ok",
                  snap_conn.execute("PRAGMA quick_check").fetchone()[0] == "ok")
            tables = {r[0] for r in snap_conn.execute(
                "SELECT name FROM sqlite_master WHERE type='table'")}
            check("快照含 review_states/practice_* 全部表",
                  {"review_states", "practice_sessions", "wrong_book", "text_marks"} <= tables,
                  ",".join(sorted(tables)))
            check("快照含 review_states 行（2 行）",
                  snap_conn.execute("SELECT COUNT(*) FROM review_states").fetchone()[0] == 2)
            check("快照含 practice_sessions 行（WAL 内已提交数据也在，2 行）",
                  snap_conn.execute("SELECT COUNT(*) FROM practice_sessions").fetchone()[0] == 2)
            check("快照含 wrong_book 行（1 行，wrong_count=2）",
                  snap_conn.execute("SELECT wrong_count FROM wrong_book").fetchone()[0] == 2)
            check("快照含 text_marks 行（1 行）",
                  snap_conn.execute("SELECT COUNT(*) FROM text_marks").fetchone()[0] == 1)
        finally:
            snap_conn.close()

        # 9c) 同一秒内连续备份不覆盖（keep 足够大、不触发清理时文件名必不重复）
        dedupe_dir = tmp / "db_backups_dedupe"
        dedupe_names = set()
        for _ in range(4):
            dedupe_names.add(Path(build_db.backup_db_file(wal_db, backup_dir=dedupe_dir, keep=10)).name)
        check("同一秒内多次备份文件名互不覆盖", len(dedupe_names) == 4,
              ",".join(sorted(dedupe_names)))

        # 9d) keep 份数：整库快照按 keep 清理，且不影响 JSON 快照
        for _ in range(3):
            build_db.backup_db_file(wal_db, backup_dir=wal_backups, keep=2)
        kept_db = sorted(wal_backups.glob("pre_rebuild_*.db"))
        check("keep=2 时只保留最近 2 份整库快照", len(kept_db) == 2,
              ", ".join(p.name for p in kept_db))
        check("整库快照不删除 JSON 快照（同目录共存）",
              len(list(backups.glob("pre_rebuild_*.json"))) == 2)
        shared = build_db.backup_db_file(wal_db, backup_dir=backups, keep=5)
        check("整库快照与 JSON 快照同目录共存、命名不冲突",
              Path(shared).exists() and len(list(backups.glob("pre_rebuild_*.json"))) == 2
              and len(list(backups.glob("pre_rebuild_*.db"))) >= 1)
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
        print(f"\n临时目录已清理: {tmp}")

    print("\n" + "=" * 60)
    if _FAILURES:
        print(f"FAIL: {len(_FAILURES)}/{_CHECKED} 项失败")
        for name in _FAILURES:
            print(f"  - {name}")
        return 1
    print(f"PASS: {_CHECKED}/{_CHECKED} 项全部通过")
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except SystemExit:
        raise
    except Exception:  # noqa: BLE001  测试脚本自身出错也要以非 0 退出
        traceback.print_exc()
        raise SystemExit(1)
