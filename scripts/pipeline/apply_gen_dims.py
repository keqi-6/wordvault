"""把 data/build/gen_dims.json 的三项机器生成维度写入 data/wordvault.db 的 words.gen_* 字段。

只写这三列：gen_syntax / gen_register / gen_concept，不碰其它列，也不改行数。
写前用 SQLite backup API 把整库备份到 data/backups/pre_gen_dims_<时间戳>.db。

安全规则：
  - 事务提交；中途失败整体回滚。
  - 幂等：值相同不写，重复运行 updated=0。
  - JSON 里的空串不覆盖 DB 里已有的非空值（补空字段用；已有值只有 JSON 非空才会改）。

用法：
  python scripts/pipeline/apply_gen_dims.py                # 写真实库（先自动备份）
  python scripts/pipeline/apply_gen_dims.py --dry-run      # 只统计将改/不变/未命中，不写不备份
  python scripts/pipeline/apply_gen_dims.py --db <副本.db>  # 对副本执行（验证用）
  python scripts/pipeline/apply_gen_dims.py --lit-only     # 只更新 lit=1 的词
  python scripts/pipeline/apply_gen_dims.py --no-backup    # 跳过备份（仅副本上使用）
"""
from __future__ import annotations

import argparse
import sqlite3
import sys
from datetime import datetime
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from common import DB_PATH, GEN_JSON, ROOT, ensure_dirs, log, read_json  # noqa: E402

FIELDS = ("gen_syntax", "gen_register", "gen_concept")
JSON_KEYS = ("syntax", "register", "concept")


def backup_db(db_path: Path, backup_dir: Path) -> Path:
    """用 sqlite3 backup API 备份整库（含 WAL），并校验备份可打开、行数一致。"""
    backup_dir.mkdir(parents=True, exist_ok=True)
    stamp = datetime.now().strftime("%Y%m%d_%H%M%S")
    dst_path = backup_dir / f"pre_gen_dims_{stamp}.db"
    src = sqlite3.connect(str(db_path))
    dst = sqlite3.connect(str(dst_path))
    try:
        src.backup(dst)
        dst.commit()
    finally:
        dst.close()
        src.close()
    src_n = sqlite3.connect(str(db_path)).execute("SELECT COUNT(*) FROM words").fetchone()[0]
    chk = sqlite3.connect(str(dst_path))
    try:
        ok = chk.execute("PRAGMA integrity_check").fetchone()[0]
        n = chk.execute("SELECT COUNT(*) FROM words").fetchone()[0]
    finally:
        chk.close()
    if ok != "ok":
        raise RuntimeError(f"备份文件 integrity_check 失败: {ok}")
    if n != src_n:
        raise RuntimeError(f"备份行数不一致: backup={n} src={src_n}")
    log(f"  备份: {dst_path}（words {n} 行，integrity_check ok）")
    return dst_path


def nonempty(conn: sqlite3.Connection, field: str, lit_only: bool = False) -> int:
    where = f"{field} IS NOT NULL AND {field} != ''"
    if lit_only:
        where += " AND lit=1"
    return conn.execute(f"SELECT COUNT(*) FROM words WHERE {where}").fetchone()[0]


def summarize(conn: sqlite3.Connection, label: str) -> None:
    lit_n = conn.execute("SELECT COUNT(*) FROM words WHERE lit=1").fetchone()[0]
    log(f"{label}：全库 " + "，".join(f"{f}={nonempty(conn, f)}" for f in FIELDS)
        + "；lit " + "，".join(f"{f}={nonempty(conn, f, True)}/{lit_n}" for f in FIELDS))


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="把 gen_dims.json 的机器生成三维度写入 words.gen_*（幂等、事务、写前备份）",
    )
    parser.add_argument("--json", default=str(GEN_JSON), help=f"输入 JSON（默认 {GEN_JSON}）")
    parser.add_argument("--db", default=str(DB_PATH), help=f"目标数据库（默认 {DB_PATH}）")
    parser.add_argument("--backup-dir", default=str(ROOT / "data" / "backups"),
                        help="备份目录（默认 data/backups）")
    parser.add_argument("--no-backup", action="store_true", help="不备份（仅建议在副本上使用）")
    parser.add_argument("--lit-only", action="store_true", help="只更新 lit=1 的词")
    parser.add_argument("--dry-run", action="store_true", help="只统计，不写库、不备份")
    args = parser.parse_args(argv)

    json_path = Path(args.json)
    db_path = Path(args.db)
    if not json_path.exists():
        log(f"找不到 JSON: {json_path}")
        return 1
    if not db_path.exists():
        log(f"找不到数据库: {db_path}")
        return 1

    payload = read_json(json_path, {}) or {}
    raw_items = payload.get("items") or {}
    items: dict[str, dict] = {}
    for k, v in raw_items.items():
        if not isinstance(v, dict):
            continue
        lemma = str(k).strip().lower()
        if lemma:
            items[lemma] = v
    if not items:
        log(f"{json_path} 里没有可用条目，退出。")
        return 1
    log(f"JSON: {json_path}（{len(items)} 词，model={payload.get('model', '?')}，"
        f"generated={payload.get('generated', '?')}）")
    log(f"DB: {db_path}" + ("（--dry-run，不写入）" if args.dry_run else ""))

    ensure_dirs()
    conn = sqlite3.connect(str(db_path))
    conn.row_factory = sqlite3.Row
    backup_path: Path | None = None
    try:
        cols = {r["name"] for r in conn.execute("PRAGMA table_info(words)")}
        missing_cols = [f for f in FIELDS if f not in cols]
        if missing_cols:
            log(f"words 表缺少字段 {missing_cols}，退出。")
            return 1
        summarize(conn, "写前覆盖")

        if not args.dry_run and not args.no_backup:
            backup_path = backup_db(db_path, Path(args.backup_dir))

        updated = unchanged = not_matched = empty_skipped = 0
        lit_updated = 0
        changed_lemmas: list[str] = []
        conn.execute("BEGIN IMMEDIATE")
        try:
            for lemma in sorted(items):
                it = items[lemma]
                row = conn.execute(
                    "SELECT id, lit, gen_syntax, gen_register, gen_concept FROM words WHERE lemma=?",
                    (lemma,),
                ).fetchone()
                if row is None or (args.lit_only and not row["lit"]):
                    not_matched += 1
                    continue
                cur_vals = tuple(row[f] or "" for f in FIELDS)
                new_vals = tuple(str(it.get(k) or "").strip() for k in JSON_KEYS)
                merged = tuple(nv if nv else cv for nv, cv in zip(new_vals, cur_vals))
                if not any(merged):
                    empty_skipped += 1
                    continue
                if merged == cur_vals:
                    unchanged += 1
                    continue
                conn.execute(
                    "UPDATE words SET gen_syntax=?, gen_register=?, gen_concept=? WHERE id=?",
                    (*merged, row["id"]),
                )
                updated += 1
                if row["lit"]:
                    lit_updated += 1
                changed_lemmas.append(lemma)
            if args.dry_run:
                conn.rollback()
            else:
                conn.commit()
        except Exception:
            conn.rollback()
            raise

        log("")
        log(f"JSON 词条 {len(items)}：更新 {updated}（其中 lit {lit_updated}）、"
            f"值未变 {unchanged}、未命中 words/被 --lit-only 跳过 {not_matched}、三项全空跳过 {empty_skipped}")
        if changed_lemmas:
            log(f"实际改动样例（最多 10）：{', '.join(changed_lemmas[:10])}")
        summarize(conn, "写后覆盖")
        if args.dry_run:
            log("（--dry-run：已回滚，未写入）")
        else:
            log("已提交事务。")
            if backup_path:
                log(f"备份文件: {backup_path}")
        return 0
    finally:
        conn.close()


if __name__ == "__main__":
    sys.exit(main())
