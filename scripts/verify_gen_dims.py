"""校验「语法行为 / 语域与语用 / 概念与指代」机器生成维度是否已对齐现行 lit 500 词。

检查项：
  1) gen_dims.json 结构：generated 与 items 一致；每条三字段非空；词条 key 已规范化、无重复；
  2) exam.json 的 lit 词表覆盖：缺哪些词；
  3) DB words：行数、lit 数、gen_* 全库/lit 非空数；lit 中仍缺的词；「不确定」计数（只报告不判失败）；
  4) JSON ↔ DB 一致性：每个 JSON 词条的三字段是否已原样写入 words；
  5) 备份对照（自动找 data/backups/pre_gen_dims_*.db 最新一份）：
     - 行数一致；
     - 除 gen_* 外的所有列逐行一致（证明 apply 只改这三列）；
     - 原有 lit 且有内容的词（68 个那批）内容不变；
  6) 幂等性：在 %TEMP% 的库副本上连跑两次 apply_gen_dims.py，第二次 updated 必须为 0 且 words 数据哈希不变。

用法：
  python scripts/verify_gen_dims.py
  python scripts/verify_gen_dims.py --db data/wordvault.db --json data/build/gen_dims.json
  python scripts/verify_gen_dims.py --skip-idempotent
退出码：0 = 全部 PASS；1 = 有 FAIL。
"""
from __future__ import annotations

import argparse
import hashlib
import shutil
import sqlite3
import subprocess
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent / "pipeline"))
from common import DB_PATH, EXAM_JSON, GEN_JSON, ROOT  # noqa: E402

FIELDS = ("gen_syntax", "gen_register", "gen_concept")
JSON_KEYS = ("syntax", "register", "concept")
BACKUP_GLOB = "pre_gen_dims_*.db"

checked = 0
failures: list[str] = []


def check(name: str, cond: bool, detail: str = "") -> None:
    global checked
    checked += 1
    if cond:
        print(f"  [PASS] {name}" + (f"  ({detail})" if detail else ""))
    else:
        print(f"  [FAIL] {name}" + (f"  ({detail})" if detail else ""))
        failures.append(name + (f" :: {detail}" if detail else ""))


def read_json(path: Path) -> dict:
    import json
    with open(path, "r", encoding="utf-8") as f:
        return json.load(f)


def table_hash_path(path: Path, table: str = "words") -> str:
    conn = sqlite3.connect(str(path))
    try:
        cols = [r[1] for r in conn.execute(f"PRAGMA table_info({table})")]
        h = hashlib.sha256()
        for row in conn.execute(f"SELECT {','.join(cols)} FROM {table} ORDER BY id"):
            h.update(repr(tuple(row)).encode("utf-8"))
        return h.hexdigest()
    finally:
        conn.close()


def copy_db(src: Path, dst: Path) -> None:
    s = sqlite3.connect(str(src))
    d = sqlite3.connect(str(dst))
    try:
        s.backup(d)
        d.commit()
    finally:
        d.close()
        s.close()


def latest_backup() -> Path | None:
    files = sorted((ROOT / "data" / "backups").glob(BACKUP_GLOB))
    return files[-1] if files else None


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="校验 gen_dims 与现行 lit 词表 / DB 的对齐情况")
    parser.add_argument("--json", default=str(GEN_JSON))
    parser.add_argument("--db", default=str(DB_PATH))
    parser.add_argument("--expect-rows", type=int, default=26608, help="words 期望行数（默认 26608）")
    parser.add_argument("--expect-lit", type=int, default=500, help="lit 期望词数（默认 500）")
    parser.add_argument("--skip-idempotent", action="store_true", help="跳过临时副本上的 apply 幂等性复跑")
    args = parser.parse_args(argv)

    json_path = Path(args.json)
    db_path = Path(args.db)
    exam_path = EXAM_JSON
    print(f"JSON: {json_path}")
    print(f"DB  : {db_path}")
    print()

    # ---------------- 1. JSON ----------------
    print("[1] gen_dims.json 结构")
    payload = read_json(json_path)
    raw = payload.get("items") or {}
    items: dict[str, dict] = {}
    dup_keys = 0
    for k, v in raw.items():
        lemma = str(k).strip().lower()
        if lemma != k:
            dup_keys += 1
        items[lemma] = v
    check("items 非空", bool(items), f"{len(items)} 词")
    gen = payload.get("generated")
    check("generated 与 items 数一致", gen == len(raw), f"generated={gen} items={len(raw)}")
    check("model 已记录", bool(payload.get("model")), str(payload.get("model")))
    bad = []
    for lemma, it in items.items():
        vals = [str(it.get(k) or "").strip() for k in JSON_KEYS]
        if not all(vals):
            bad.append(lemma)
    check("每条三字段非空", not bad, f"缺字段 {len(bad)}" + (f"：{bad[:10]}" if bad else ""))
    check("词条 key 均为规范化小写", dup_keys == 0, f"异常 key {dup_keys} 个")
    machine = sum(1 for it in items.values() if it.get("machine") is True)
    check("machine=True 标记齐全", machine == len(items), f"{machine}/{len(items)}")
    uncertain = {f: sum(1 for it in items.values() if "不确定" in str(it.get(k) or "")) for f, k in zip(FIELDS, JSON_KEYS)}
    print(f"  [INFO] 含「不确定」：{uncertain}")

    # ---------------- 2. lit 覆盖 ----------------
    print("\n[2] exam.json lit 词表覆盖")
    exam = read_json(exam_path)
    lit = [str(w).strip().lower() for w in (exam.get("lit") or [])]
    check("lit 词数", len(lit) == args.expect_lit, f"{len(lit)}（期望 {args.expect_lit}）")
    missing_json = [w for w in lit if w not in items]
    check("lit 全部有生成结果", not missing_json, f"缺 {len(missing_json)}" + (f"：{missing_json[:15]}" if missing_json else ""))

    # ---------------- 3/4. DB ----------------
    print("\n[3] DB words 字段覆盖与一致性")
    conn = sqlite3.connect(str(db_path))
    conn.row_factory = sqlite3.Row
    try:
        cols = [r["name"] for r in conn.execute("PRAGMA table_info(words)")]
        check("gen_* 三列存在", all(f in cols for f in FIELDS), ", ".join(f for f in FIELDS if f in cols))
        rows = conn.execute("SELECT COUNT(*) FROM words").fetchone()[0]
        check("words 行数不变", rows == args.expect_rows, f"{rows}（期望 {args.expect_rows}）")
        lit_n = conn.execute("SELECT COUNT(*) FROM words WHERE lit=1").fetchone()[0]
        check("DB lit 词数", lit_n == args.expect_lit, f"{lit_n}（期望 {args.expect_lit}）")
        for f in FIELDS:
            all_n = conn.execute(
                f"SELECT COUNT(*) FROM words WHERE {f} IS NOT NULL AND {f} != ''").fetchone()[0]
            lit_c = conn.execute(
                f"SELECT COUNT(*) FROM words WHERE lit=1 AND {f} IS NOT NULL AND {f} != ''").fetchone()[0]
            check(f"lit 中 {f} 非空", lit_c == args.expect_lit, f"{lit_c}/{args.expect_lit}")
            print(f"  [INFO] {f} 全库非空 {all_n}")
        lit_missing = [
            r[0] for r in conn.execute(
                "SELECT lemma FROM words WHERE lit=1 AND (gen_syntax IS NULL OR gen_syntax='' "
                "OR gen_register IS NULL OR gen_register='' OR gen_concept IS NULL OR gen_concept='') "
                "ORDER BY lemma")
        ]
        check("lit 无三字段缺失的词", not lit_missing,
              f"缺 {len(lit_missing)}" + (f"：{lit_missing[:15]}" if lit_missing else ""))
        lit_empty = [
            r[0] for r in conn.execute(
                "SELECT lemma FROM words WHERE lit=1 AND (gen_syntax='' OR gen_register='' OR gen_concept='') "
                "ORDER BY lemma")
        ]
        print(f"  [INFO] lit 中三字段有空串的词：{len(lit_empty)}")
        uncertain_lit = {}
        for f in FIELDS:
            uncertain_lit[f] = conn.execute(
                f"SELECT COUNT(*) FROM words WHERE lit=1 AND {f} LIKE '%不确定%'").fetchone()[0]
        print(f"  [INFO] lit 中含「不确定」：{uncertain_lit}")

        # JSON ↔ DB
        mism: list[str] = []
        for lemma, it in items.items():
            row = conn.execute(
                "SELECT gen_syntax, gen_register, gen_concept FROM words WHERE lemma=?", (lemma,)).fetchone()
            if row is None:
                mism.append(lemma + "（DB 无此词）")
                continue
            want = tuple(str(it.get(k) or "").strip() for k in JSON_KEYS)
            got = tuple(row[f] or "" for f in FIELDS)
            if want != got:
                mism.append(lemma)
        check("JSON 已原样写入 DB", not mism, f"不一致 {len(mism)}" + (f"：{mism[:10]}" if mism else ""))

        # ---------------- 5. 备份对照 ----------------
        print("\n[4] 备份对照（除 gen_* 外不改动）")
        backup = latest_backup()
        if not backup:
            print("  [INFO] 未找到 data/backups/pre_gen_dims_*.db，跳过备份对照")
        else:
            print(f"  [INFO] 使用备份: {backup}")
            conn.execute("ATTACH DATABASE ? AS old", (str(backup),))
            try:
                old_rows = conn.execute("SELECT COUNT(*) FROM old.words").fetchone()[0]
                check("备份可打开且行数一致", old_rows == rows, f"backup={old_rows} now={rows}")
                non_gen = [c for c in cols if c not in FIELDS]
                ident = " AND ".join(f"w.{c} IS o.{c}" for c in non_gen)
                join_diffs = conn.execute(
                    f"SELECT COUNT(*) FROM words w JOIN old.words o ON w.id=o.id WHERE NOT ({ident})"
                ).fetchone()[0]
                check("除 gen_* 外所有列逐行一致", join_diffs == 0, f"不一致行 {join_diffs}")
                id_check = conn.execute(
                    "SELECT COUNT(*) FROM words w LEFT JOIN old.words o ON w.id=o.id WHERE o.id IS NULL"
                ).fetchone()[0]
                check("words.id 集合一致", id_check == 0, f"新增 id {id_check}")
                # 原有 lit 且已有 gen 内容的词（旧 68 词那批）：三字段与备份一致
                old_lit_gen = [
                    r[0] for r in conn.execute(
                        "SELECT w.lemma FROM words w JOIN old.words o ON w.id=o.id "
                        "WHERE w.lit=1 AND o.gen_syntax IS NOT NULL AND o.gen_syntax != '' ORDER BY w.lemma")
                ]
                changed = conn.execute(
                    "SELECT COUNT(*) FROM words w JOIN old.words o ON w.id=o.id "
                    "WHERE w.lit=1 AND o.gen_syntax IS NOT NULL AND o.gen_syntax != '' "
                    "AND NOT (w.gen_syntax IS o.gen_syntax AND w.gen_register IS o.gen_register "
                    "AND w.gen_concept IS o.gen_concept)"
                ).fetchone()[0]
                check("原有 lit 生成内容不变", changed == 0,
                      f"原有 {len(old_lit_gen)} 词，被改 {changed}")
            finally:
                conn.execute("DETACH DATABASE old")
        db_hash_before = table_hash_path(db_path)
    finally:
        conn.close()

    # ---------------- 6. 幂等性 ----------------
    if not args.skip_idempotent:
        print("\n[5] apply_gen_dims.py 幂等性（%TEMP% 副本，不写真实库）")
        apply_py = ROOT / "scripts" / "pipeline" / "apply_gen_dims.py"
        tmpdir = Path(tempfile.mkdtemp(prefix="wv_gen_dims_verify_"))
        tmp_db = tmpdir / "wordvault.db"
        try:
            copy_db(db_path, tmp_db)
            reports = []
            first_rc = None
            for i in (1, 2):
                proc = subprocess.run(
                    [sys.executable, str(apply_py), "--json", str(json_path),
                     "--db", str(tmp_db), "--no-backup"],
                    capture_output=True, text=True, cwd=str(ROOT),
                )
                if i == 1:
                    first_rc = proc.returncode
                    hash_after_first = table_hash_path(tmp_db)
                reports.append((proc.stdout or "") + (proc.stderr or ""))
            second_line = next((ln for ln in reports[1].splitlines() if "JSON 词条" in ln), "")
            hash_after_second = table_hash_path(tmp_db)
            check("副本 apply 首次退出码 0", first_rc == 0, f"exit={first_rc}")
            first_upd = next((int(ln.split("更新 ")[1].split("（")[0])
                              for ln in reports[0].splitlines() if "更新 " in ln and "JSON 词条" in ln), None)
            if first_upd is not None:
                print(f"  [INFO] 副本首次 apply 更新 {first_upd} 行（真实库已 apply 时应为 0）")
            check("第二次 apply 更新 0 行", "更新 0" in second_line, second_line.strip() or "未解析到统计行")
            check("两次 apply 后 words 数据哈希相同", hash_after_first == hash_after_second)
            check("副本 apply 未改变真实库", table_hash_path(db_path) == db_hash_before)
        finally:
            shutil.rmtree(tmpdir, ignore_errors=True)

    # ---------------- 汇总 ----------------
    print()
    if failures:
        print(f"结果：FAIL（{len(failures)}/{checked} 项失败）")
        for f in failures:
            print("  - " + f)
        return 1
    print(f"结果：全部 PASS（{checked} 项）")
    return 0


if __name__ == "__main__":
    sys.exit(main())
