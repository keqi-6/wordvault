#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""题库导入：CET-Practice v1.5.0 -> WordVault data/exam.db

把 CET-Practice（Windows WithAudio 包）里的六级题库导入 WordVault 自有内容库：
  - 源库只读打开（sqlite3 URI mode=ro），任何情况下不写入源库；
  - 只取 papers.exam_type = 'cet6' 的 76 套卷；
  - 生成 data/exam.tmp.db，通过全部计数自检后原子替换 data/exam.db；
  - 幂等：每次从源库重建，重复运行内容一致（exam_meta.imported_at 除外，
    可用 --imported-at 固定时间戳得到逐字节一致的文件）；
  - cloze 答案词 -> data/wordvault.db words.id 高可信映射（含 exchange 屈折形归一）。

用法：
  python scripts/import_cetpractice.py
  python scripts/import_cetpractice.py --verify-only
  python scripts/import_cetpractice.py --copy-audio
  python scripts/import_cetpractice.py --imported-at 2026-12-11T10:00:00Z

只依赖 Python 3.12 标准库。输出 schema 与计数口径见 docs/题库导入报告.md。
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import sqlite3
import sys
import time
from collections import Counter
from datetime import datetime, timezone
from pathlib import Path

SCRIPT_VERSION = "1.0.0"
IMPORTER = "scripts/import_cetpractice.py"
SCHEMA_VERSION = "m1-1"

PROJECT_ROOT = Path(__file__).resolve().parent.parent
DEFAULT_SOURCE = (
    r"C:\Users\35190\Desktop\all\learn\英语"
    r"\CET-Practice-v1.5.0-Windows-x64-WithAudio\CET-Practice\data\cet6.db"
)
DEFAULT_OUT = str(PROJECT_ROOT / "data" / "exam.db")
DEFAULT_WORDVAULT_DB = str(PROJECT_ROOT / "data" / "wordvault.db")

# 源库声明的版本与公共种子（docs/实现蓝图.md §6 已核查值）
EXPECTED_QUESTION_BANK_VERSION = "1.4.0"
EXPECTED_SEED_SHA256 = (
    "fbd2a049f8846454cf1c5734a44c1a6be5df2f4f3aac5510af4e1f7e0bb9076c"
)

SECTIONS = [
    "listening",
    "cloze",
    "matching",
    "reading1",
    "reading2",
    "writing",
    "translation",
]

# 源库（cet6 子集）与产出库的计数基线：任一不匹配即以非 0 退出。
SOURCE_EXPECT = {
    "papers": 76,
    "questions": 3467,
    "answers_nonempty": 3315,
    "section_materials": 480,
    "audio_papers": 49,
    "import_issues_total": 10,
    "import_issues_cet6": 8,
    "import_issues_cet4": 2,
}

OUT_EXPECT = {
    "papers": 76,
    "questions": 3467,
    "answers_nonempty": 3315,
    "sections": 480,
    "audio_papers": 49,
    "listening_papers": 49,
    "cloze_papers": 69,
    "matching_papers": 70,
    "reading1_papers": 70,
    "reading2_papers": 70,
    "writing_papers": 76,
    "translation_papers": 76,
    "full_papers": 49,
    "missing_listening_papers": 27,
    "writing_translation_only_papers": 6,
    "questions_listening": 1225,
    "questions_cloze": 690,
    "questions_matching": 700,
    "questions_reading1": 350,
    "questions_reading2": 350,
    "questions_writing": 76,
    "questions_translation": 76,
    "issues_total": 10,
    "issues_cet6": 8,
    "issues_cet4": 2,
    "listening_groups": 343,
    "listening_lines": 2274,
    "listening_lines_missing_cn": 10,
}

# cloze -> words 映射基线（2026-12-08 对 data/wordvault.db 26,608 词只读核查）。
MAPPING_EXPECT = {
    "answer_word_unique": 615,
    "answer_word_lemma_direct": 437,          # 直接命中 words.lemma
    "answer_word_lemma_direct_in_cet6": 301,
    "answer_word_exchange_added": 160,         # exchange 屈折形归一新增
    "answer_word_exchange_in_cet6": 139,       # 其中映射到六级词
    "answer_word_mapped_total": 597,           # 437 + 160
    "answer_word_mapped_in_cet6": 440,         # 301 + 139
    "answer_word_unmapped": 18,
    "bank_word_unique": 910,
    "bank_word_lemma_direct": 628,
    "bank_word_exchange_added": 247,
    "bank_word_mapped_total": 875,
    "bank_word_unmapped": 35,
    "eqw_answer_rows": 671,                    # 映射成功的 cloze 题目行数
    "eqw_answer_match_lemma": 504,
    "eqw_answer_match_exchange": 167,
    "eqw_bank_rows": 998,                      # 每套卷词库映射成功的实例行数
    "eqw_bank_match_lemma": 738,
    "eqw_bank_match_exchange": 260,
    "eqw_total_rows": 1669,
}

SCHEMA_SQL = """
CREATE TABLE exam_meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE exam_papers (
  paper_key       TEXT PRIMARY KEY,
  exam_type       TEXT NOT NULL,
  year            INTEGER NOT NULL,
  month           INTEGER NOT NULL,
  set_no          INTEGER NOT NULL,
  has_listening   INTEGER NOT NULL,
  has_cloze       INTEGER NOT NULL,
  has_matching    INTEGER NOT NULL,
  has_reading1    INTEGER NOT NULL,
  has_reading2    INTEGER NOT NULL,
  has_writing     INTEGER NOT NULL,
  has_translation INTEGER NOT NULL,
  audio_path      TEXT,
  completeness    TEXT NOT NULL,
  import_version  TEXT
);

CREATE TABLE exam_sections (
  paper_key        TEXT NOT NULL,
  section          TEXT NOT NULL,
  group_key        TEXT NOT NULL DEFAULT '',
  directions       TEXT,
  content_json     TEXT,
  translation_json TEXT,
  analysis_text    TEXT,
  status           TEXT NOT NULL DEFAULT 'ok',
  PRIMARY KEY (paper_key, section, group_key)
);

CREATE TABLE exam_questions (
  uid               TEXT PRIMARY KEY,
  paper_key         TEXT NOT NULL,
  section           TEXT NOT NULL,
  q_no              INTEGER,
  q_index           INTEGER NOT NULL,
  qtype             TEXT NOT NULL,
  group_key         TEXT,
  stem              TEXT,
  options_json      TEXT,
  answer            TEXT,
  answer_provenance TEXT NOT NULL,
  source_ref        TEXT,
  analysis_text     TEXT,
  status            TEXT NOT NULL DEFAULT 'ok'
);

CREATE TABLE exam_issues (
  id         INTEGER PRIMARY KEY,
  paper_key  TEXT NOT NULL,
  section    TEXT,
  uid        TEXT,
  level      TEXT NOT NULL,
  message    TEXT NOT NULL,
  exam_type  TEXT,
  origin     TEXT NOT NULL DEFAULT 'source_import_issues',
  created_at TEXT
);

CREATE TABLE exam_question_words (
  uid        TEXT NOT NULL,
  word_id    INTEGER NOT NULL,
  role       TEXT NOT NULL,          -- cloze_answer / cloze_bank
  lemma_form TEXT NOT NULL,          -- 归一后的 words.lemma
  match_kind TEXT NOT NULL,          -- lemma / exchange
  PRIMARY KEY (uid, word_id, role)
);
"""

INDEX_SQL = """
CREATE INDEX idx_exam_questions_paper   ON exam_questions(paper_key, section, q_index);
CREATE INDEX idx_exam_questions_section ON exam_questions(section, paper_key);
CREATE INDEX idx_exam_questions_group   ON exam_questions(paper_key, section, group_key);
CREATE INDEX idx_exam_sections_paper    ON exam_sections(paper_key, section);
CREATE INDEX idx_exam_issues_paper      ON exam_issues(paper_key);
CREATE INDEX idx_exam_eqw_word          ON exam_question_words(word_id);
CREATE INDEX idx_exam_eqw_role          ON exam_question_words(role);
"""


# ---------------------------------------------------------------------------
# 基础工具
# ---------------------------------------------------------------------------

def log(msg: str = "") -> None:
    print(f"[{time.strftime('%H:%M:%S')}] {msg}", flush=True)


def die(msg: str, code: int = 2) -> None:
    print(f"[{time.strftime('%H:%M:%S')}] ERROR: {msg}", file=sys.stderr, flush=True)
    sys.exit(code)


def human_bytes(n: int) -> str:
    for unit in ("B", "KB", "MB", "GB"):
        if n < 1024 or unit == "GB":
            return f"{n:.1f} {unit}" if unit != "B" else f"{n} B"
        n /= 1024.0
    return f"{n:.1f} GB"


def sha256_file(path: Path, chunk_size: int = 8 * 1024 * 1024) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as fh:
        for chunk in iter(lambda: fh.read(chunk_size), b""):
            h.update(chunk)
    return h.hexdigest()


def fingerprint(path: Path) -> dict:
    st = path.stat()
    return {
        "path": str(path.resolve()),
        "size": st.st_size,
        "mtime_ns": st.st_mtime_ns,
        "sha256": sha256_file(path),
    }


def connect_ro(path: Path) -> sqlite3.Connection:
    if not path.is_file():
        die(f"数据库不存在：{path}")
    uri = "file:" + path.resolve().as_posix() + "?mode=ro"
    try:
        con = sqlite3.connect(uri, uri=True, timeout=30)
    except sqlite3.Error as exc:  # pragma: no cover - 环境相关
        die(f"无法只读打开数据库 {path}: {exc}")
    con.row_factory = sqlite3.Row
    return con


def json_compact(text: str | None) -> str | None:
    """把源库 JSON 文本规范化成紧凑形式（键序保持源顺序），保证逐字节可复现。"""
    if text is None:
        return None
    stripped = text.strip()
    if not stripped:
        return text
    try:
        return json.dumps(
            json.loads(stripped), ensure_ascii=False, separators=(",", ":")
        )
    except json.JSONDecodeError as exc:
        die(f"源库 JSON 无法解析：{text[:80]!r} ({exc})")
        return None


def utc_now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def normalize_imported_at(value: str | None) -> str:
    if not value:
        return utc_now_iso()
    try:
        dt = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        die(f"--imported-at 不是合法 ISO 8601 时间：{value!r}")
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc).isoformat(timespec="seconds")


def detect_package_version(source_path: Path) -> str:
    for parent in source_path.resolve().parents:
        m = re.search(r"[vV](\d+\.\d+\.\d+)", parent.name)
        if m:
            return m.group(1)
    return "unknown"


# ---------------------------------------------------------------------------
# 词库映射（data/wordvault.db 只读）
# ---------------------------------------------------------------------------

class WordMaps:
    """words.lemma 直接命中 + words.exchange 屈折形归一。"""

    def __init__(self, wordvault_db: Path):
        if not wordvault_db.is_file():
            die(f"词库不存在（cloze 映射需要）：{wordvault_db}")
        con = connect_ro(wordvault_db)
        self.lemma_map: dict[str, tuple[int, str, int]] = {}
        self.form_map: dict[str, tuple[int, str, int]] = {}
        self.total_words = 0
        self.total_cet6 = 0
        for wid, lemma, exchange, in_cet6 in con.execute(
            "SELECT id, lemma, exchange, in_cet6 FROM words ORDER BY id"
        ):
            self.total_words += 1
            self.total_cet6 += 1 if in_cet6 else 0
            rec = (int(wid), lemma, int(in_cet6))
            key = (lemma or "").strip().lower()
            if key:
                self.lemma_map.setdefault(key, rec)
            for part in (exchange or "").split("/"):
                if ":" not in part:
                    continue
                form = part.split(":", 1)[1].strip().lower()
                if form:
                    self.form_map.setdefault(form, rec)
        con.close()
        log(
            f"词库映射表：words={self.total_words}（in_cet6={self.total_cet6}）"
            f" lemma_key={len(self.lemma_map)} exchange_form={len(self.form_map)}"
        )

    def match(self, word: str) -> tuple[tuple[int, str, int] | None, str | None]:
        key = (word or "").strip().lower()
        if not key:
            return None, None
        if key in self.lemma_map:
            return self.lemma_map[key], "lemma"
        if key in self.form_map:
            return self.form_map[key], "exchange"
        return None, None


# ---------------------------------------------------------------------------
# 源库读取与校验
# ---------------------------------------------------------------------------

def load_source(source_path: Path, args) -> dict:
    """读取并校验源库，返回内存中的 cet6 子集（只读）。"""
    if not source_path.is_file():
        die(f"源库不存在：{source_path}")
    src_root = source_path.resolve().parent.parent
    resources = src_root / "resources"
    log(f"源库：{source_path.resolve()}")
    log(f"源包根目录：{src_root}")

    t0 = time.perf_counter()
    before = fingerprint(source_path)
    log(
        f"源库指纹（导入前）：size={before['size']:,} B "
        f"mtime_ns={before['mtime_ns']} sha256={before['sha256']}"
    )

    con = connect_ro(source_path)
    try:
        quick = con.execute("PRAGMA quick_check").fetchone()[0]
        meta = {row["key"]: row["value"] for row in con.execute("SELECT key, value FROM meta")}
        version = meta.get("question_bank_version")
        seed = meta.get("public_seed_sha256")
        if version != args.expect_version:
            die(f"源库 question_bank_version={version!r}，期望 {args.expect_version!r}")
        if seed != args.expect_seed:
            die(f"源库 public_seed_sha256 不匹配：{seed!r} != {args.expect_seed!r}")

        counts = {
            "papers": con.execute(
                "SELECT count(*) FROM papers WHERE exam_type='cet6'"
            ).fetchone()[0],
            "questions": con.execute(
                "SELECT count(*) FROM questions q JOIN papers p ON p.id=q.paper_id "
                "WHERE p.exam_type='cet6'"
            ).fetchone()[0],
            "answers_nonempty": con.execute(
                "SELECT count(*) FROM questions q JOIN papers p ON p.id=q.paper_id "
                "WHERE p.exam_type='cet6' AND q.answer IS NOT NULL AND q.answer<>''"
            ).fetchone()[0],
            "section_materials": con.execute(
                "SELECT count(*) FROM section_materials sm JOIN papers p ON p.id=sm.paper_id "
                "WHERE p.exam_type='cet6'"
            ).fetchone()[0],
            "audio_papers": con.execute(
                "SELECT count(*) FROM papers WHERE exam_type='cet6' "
                "AND audio_path IS NOT NULL AND audio_path<>''"
            ).fetchone()[0],
            "import_issues_total": con.execute("SELECT count(*) FROM import_issues").fetchone()[0],
        }
        for key, expected in SOURCE_EXPECT.items():
            if key in counts and counts[key] != expected:
                die(f"源库计数不符：{key} 期望 {expected} 实际 {counts[key]}")
        if quick != "ok":
            die(f"源库 PRAGMA quick_check={quick!r}，不继续导入")

        # 读取 import_issues 并标注 exam_type
        issues = []
        for row in con.execute(
            """
            SELECT ii.id, ii.paper_key, ii.section, ii.uid, ii.level, ii.message,
                   ii.created_at, COALESCE(p.exam_type, 'unknown') AS exam_type
            FROM import_issues ii
            LEFT JOIN papers p ON p.paper_key = ii.paper_key
            ORDER BY ii.id
            """
        ):
            issues.append(dict(row))
        issue_by_type = Counter(issue["exam_type"] for issue in issues)
        if issue_by_type.get("cet6", 0) != SOURCE_EXPECT["import_issues_cet6"]:
            die(f"源库六级 import_issues 期望 8 条，实际 {issue_by_type.get('cet6', 0)}")
        counts["import_issues_cet6"] = issue_by_type.get("cet6", 0)
        counts["import_issues_cet4"] = issue_by_type.get("cet4", 0)

        # papers
        papers = []
        for row in con.execute(
            """
            SELECT paper_key, year, month, set_no,
                   has_listening, has_cloze, has_matching, has_reading1,
                   has_reading2, has_writing, has_translation,
                   audio_path, import_version
            FROM papers WHERE exam_type='cet6' ORDER BY paper_key
            """
        ):
            papers.append(dict(row))

        # section_materials
        sections = []
        for row in con.execute(
            """
            SELECT p.paper_key, sm.section, sm.group_key, sm.directions,
                   sm.content_json, sm.translation_json, sm.analysis_text, sm.status
            FROM section_materials sm
            JOIN papers p ON p.id = sm.paper_id
            WHERE p.exam_type='cet6'
            """
        ):
            sections.append(dict(row))
        sections.sort(
            key=lambda r: (r["paper_key"], SECTIONS.index(r["section"]), r["group_key"] or "")
        )

        # questions
        questions = []
        for row in con.execute(
            """
            SELECT q.uid, p.paper_key, q.section, q.q_no, q.q_index, q.qtype,
                   q.group_key, q.stem, q.options_json, q.answer, q.analysis_json,
                   q.analysis_text, q.answer_source, q.status, q.section_order
            FROM questions q
            JOIN papers p ON p.id = q.paper_id
            WHERE p.exam_type='cet6'
            """
        ):
            questions.append(dict(row))
        questions.sort(
            key=lambda r: (r["paper_key"], r["section_order"], r["q_index"], r["uid"])
        )

        # 源库中 writing/translation 之外的 analysis_json 仅有 {"answer_word": ""}，
        # 因此只在 cloze 映射时读取，不落库。
        listening = {"groups": 0, "lines": 0, "lines_missing_cn": 0}
        for sec in sections:
            if sec["section"] != "listening":
                continue
            content = json.loads(sec["content_json"] or "{}")
            for group in content.get("groups", []):
                listening["groups"] += 1
                for line in group.get("lines", []):
                    listening["lines"] += 1
                    if not (line.get("cn") or "").strip():
                        listening["lines_missing_cn"] += 1
    finally:
        con.close()

    after = fingerprint(source_path)
    if after["sha256"] != before["sha256"] or after["mtime_ns"] != before["mtime_ns"]:
        die("读取源库期间源库指纹发生变化，中止导入（源库被其他进程写入？）")
    log(f"源库 quick_check=ok，读取耗时 {time.perf_counter() - t0:.2f}s")

    return {
        "source_path": source_path.resolve(),
        "source_root": src_root,
        "resources": resources,
        "before": before,
        "meta": meta,
        "version": version,
        "seed": seed,
        "package_version": detect_package_version(source_path),
        "counts": counts,
        "issues": issues,
        "papers": papers,
        "sections": sections,
        "questions": questions,
        "listening": listening,
    }


# ---------------------------------------------------------------------------
# cloze 词映射分析
# ---------------------------------------------------------------------------

def analyze_word_mapping(src: dict, wordmaps: WordMaps) -> dict:
    """计算 cloze answer_word / 词库词到 words 的高可信映射，返回统计与待写入行。"""
    eqw_rows: list[tuple[str, int, str, str, str]] = []

    answer_words: dict[str, tuple] = {}
    answer_rows_by_kind = Counter()
    answer_questions = 0
    missing_answer_word = 0
    for q in src["questions"]:
        if q["section"] != "cloze":
            continue
        answer_questions += 1
        try:
            word = (json.loads(q["analysis_json"] or "{}").get("answer_word") or "").strip()
        except (json.JSONDecodeError, AttributeError):
            word = ""
        if not word:
            missing_answer_word += 1
            continue
        key = word.lower()
        if key not in answer_words:
            match, kind = wordmaps.match(key)
            answer_words[key] = (match, kind)
        match, kind = answer_words[key]
        if match:
            eqw_rows.append((q["uid"], match[0], "cloze_answer", match[1], kind))
            answer_rows_by_kind[kind] += 1

    answer_stats = {
        "answer_word_unique": len(answer_words),
        "answer_word_lemma_direct": 0,
        "answer_word_lemma_direct_in_cet6": 0,
        "answer_word_exchange_added": 0,
        "answer_word_exchange_in_cet6": 0,
        "answer_word_mapped_total": 0,
        "answer_word_mapped_in_cet6": 0,
        "answer_word_unmapped": 0,
        "answer_word_unmapped_list": [],
    }
    for word, (match, kind) in sorted(answer_words.items()):
        if not match:
            answer_stats["answer_word_unmapped"] += 1
            answer_stats["answer_word_unmapped_list"].append(word)
            continue
        answer_stats["answer_word_mapped_total"] += 1
        answer_stats["answer_word_mapped_in_cet6"] += match[2]
        if kind == "lemma":
            answer_stats["answer_word_lemma_direct"] += 1
            answer_stats["answer_word_lemma_direct_in_cet6"] += match[2]
        else:
            answer_stats["answer_word_exchange_added"] += 1
            answer_stats["answer_word_exchange_in_cet6"] += match[2]

    # 每套卷的 cloze 词库（A-O 15 词），按 paper_key 记录；bank 是卷级共享材料，
    # 因此 role='cloze_bank' 的 uid 采用合成键 "<paper_key>:cloze:bank"（详见导入报告）。
    bank_unique: dict[str, tuple] = {}
    bank_instances = 0
    bank_rows_by_kind = Counter()
    seen_bank_rows: set[tuple[str, int, str]] = set()
    for sec in src["sections"]:
        if sec["section"] != "cloze":
            continue
        paper_key = sec["paper_key"]
        content = json.loads(sec["content_json"] or "{}")
        bank_uid = f"{paper_key}:cloze:bank"
        for item in content.get("word_bank", []):
            word = (item.get("text") or "").strip()
            if not word:
                continue
            bank_instances += 1
            key = word.lower()
            if key not in bank_unique:
                match, kind = wordmaps.match(key)
                bank_unique[key] = (match, kind)
            match, kind = bank_unique[key]
            if not match:
                continue
            bank_rows_by_kind[kind] += 1
            row_key = (bank_uid, match[0], "cloze_bank")
            if row_key in seen_bank_rows:
                continue
            seen_bank_rows.add(row_key)
            eqw_rows.append((bank_uid, match[0], "cloze_bank", match[1], kind))

    bank_stats = {
        "bank_word_unique": len(bank_unique),
        "bank_word_lemma_direct": 0,
        "bank_word_exchange_added": 0,
        "bank_word_mapped_total": 0,
        "bank_word_unmapped": 0,
        "bank_word_unmapped_list": [],
        "bank_instances": bank_instances,
    }
    for word, (match, kind) in sorted(bank_unique.items()):
        if not match:
            bank_stats["bank_word_unmapped"] += 1
            bank_stats["bank_word_unmapped_list"].append(word)
            continue
        bank_stats["bank_word_mapped_total"] += 1
        if kind == "lemma":
            bank_stats["bank_word_lemma_direct"] += 1
        else:
            bank_stats["bank_word_exchange_added"] += 1

    eqw_rows.sort(key=lambda r: (r[0], r[2], r[1]))
    eqw_by_role = Counter(row[2] for row in eqw_rows)
    eqw_by_role_kind = Counter((row[2], row[4]) for row in eqw_rows)

    stats = {
        **answer_stats,
        **bank_stats,
        "answer_questions": answer_questions,
        "answer_word_missing": missing_answer_word,
        "answer_rows_mapped": answer_rows_by_kind.get("lemma", 0)
        + answer_rows_by_kind.get("exchange", 0),
        "answer_rows_match_lemma": answer_rows_by_kind.get("lemma", 0),
        "answer_rows_match_exchange": answer_rows_by_kind.get("exchange", 0),
        "eqw_answer_rows": eqw_by_role.get("cloze_answer", 0),
        "eqw_answer_match_lemma": eqw_by_role_kind.get(("cloze_answer", "lemma"), 0),
        "eqw_answer_match_exchange": eqw_by_role_kind.get(("cloze_answer", "exchange"), 0),
        "eqw_bank_rows": eqw_by_role.get("cloze_bank", 0),
        "eqw_bank_match_lemma": eqw_by_role_kind.get(("cloze_bank", "lemma"), 0),
        "eqw_bank_match_exchange": eqw_by_role_kind.get(("cloze_bank", "exchange"), 0),
        "eqw_total_rows": len(eqw_rows),
    }
    return {"stats": stats, "eqw_rows": eqw_rows}


# ---------------------------------------------------------------------------
# 音频
# ---------------------------------------------------------------------------

def prepare_audio(args, src: dict, source_path: Path) -> dict:
    source_resources = src["resources"]
    if not source_resources.is_dir():
        die(f"源音频目录不存在：{source_resources}")

    audio_papers = [
        (paper["paper_key"], paper["audio_path"])
        for paper in src["papers"]
        if paper["audio_path"]
    ]

    if args.copy_audio:
        out_parent = Path(args.out).resolve().parent
        dest_root = out_parent / "exam_audio"
        dest_root.mkdir(parents=True, exist_ok=True)
        log(f"--copy-audio：复制 {len(audio_papers)} 个音频到 {dest_root}")
        copied = 0
        for index, (paper_key, rel_path) in enumerate(audio_papers, 1):
            src_file = source_resources / rel_path
            if not src_file.is_file():
                die(f"音频缺失，无法复制：{src_file}")
            dst_file = dest_root / rel_path
            dst_file.parent.mkdir(parents=True, exist_ok=True)
            with open(src_file, "rb") as fsrc, open(dst_file, "wb") as fdst:
                for chunk in iter(lambda: fsrc.read(8 * 1024 * 1024), b""):
                    fdst.write(chunk)
            shutil_copystat(src_file, dst_file)
            if dst_file.stat().st_size != src_file.stat().st_size:
                die(f"音频复制大小不一致：{dst_file}")
            copied += 1
            if index % 10 == 0 or index == len(audio_papers):
                log(f"  已复制 {index}/{len(audio_papers)}")
    else:
        dest_root = None
        log("默认不复制音频，audio_root 指向源包 resources（--copy-audio 可复制）")

    audio_root = dest_root if args.copy_audio else source_resources
    missing = []
    total_bytes = 0
    for paper_key, rel_path in audio_papers:
        candidate = audio_root / rel_path
        if candidate.is_file():
            total_bytes += candidate.stat().st_size
        else:
            missing.append({"paper_key": paper_key, "audio_path": rel_path})
    log(
        f"音频检查：{len(audio_papers)} 条 audio_path，"
        f"存在 {len(audio_papers) - len(missing)} 个，合计 {human_bytes(total_bytes)}"
    )
    if missing:
        log(f"WARNING: {len(missing)} 个音频文件不存在")
    return {
        "audio_root": str(audio_root.resolve()),
        "audio_mode": "copied" if args.copy_audio else "external",
        "source_resources_root": str(source_resources.resolve()),
        "audio_papers": audio_papers,
        "missing": missing,
        "total_bytes": total_bytes,
        "existing": len(audio_papers) - len(missing),
    }


def shutil_copystat(src_file: Path, dst_file: Path) -> None:
    """保留 mtime（不引入 shutil 顶层导入，保持最小依赖）。"""
    try:
        stat = src_file.stat()
        os.utime(dst_file, ns=(stat.st_atime_ns, stat.st_mtime_ns))
    except OSError:
        pass


# ---------------------------------------------------------------------------
# 建库
# ---------------------------------------------------------------------------

def classify_completeness(has: dict[str, bool]) -> str:
    missing = [section for section in SECTIONS if not has[section]]
    if not missing:
        return "full"
    if missing == ["listening"]:
        return "no_listening"
    if missing == ["listening", "cloze"]:
        return "no_listening_and_cloze"
    if set(missing) == {"listening", "cloze", "matching", "reading1", "reading2"}:
        return "writing_translation_only"
    return "partial:" + "+".join(missing)


def classify_provenance(answer: str | None, answer_source: str | None) -> str:
    if answer is None or str(answer).strip() == "":
        return "no_objective_answer"
    source = answer_source or ""
    if "修正" in source or "纠正" in source:
        return "third_party_corrected"
    return "third_party_pdf"


def write_exam_db(out_path: Path, src: dict, mapping: dict, audio: dict, imported_at: str,
                  package_version: str) -> dict:
    out_path.parent.mkdir(parents=True, exist_ok=True)
    if out_path.exists():
        out_path.unlink()
    con = sqlite3.connect(str(out_path))
    con.execute("PRAGMA page_size=4096")
    con.execute("PRAGMA journal_mode=DELETE")
    con.execute("PRAGMA synchronous=OFF")
    con.execute("PRAGMA foreign_keys=OFF")
    con.execute("PRAGMA auto_vacuum=NONE")
    con.executescript(SCHEMA_SQL)

    try:
        # ---- papers ----
        completeness = Counter()
        paper_params = []
        for paper in src["papers"]:
            has = {section: bool(paper["has_" + section]) for section in SECTIONS}
            label = classify_completeness(has)
            completeness[label] += 1
            paper_params.append(
                (
                    paper["paper_key"],
                    "cet6",
                    paper["year"],
                    paper["month"],
                    paper["set_no"],
                    *[int(has[s]) for s in SECTIONS],
                    paper["audio_path"],
                    label,
                    paper["import_version"],
                )
            )
        con.executemany(
            """
            INSERT INTO exam_papers (
              paper_key, exam_type, year, month, set_no,
              has_listening, has_cloze, has_matching, has_reading1,
              has_reading2, has_writing, has_translation,
              audio_path, completeness, import_version
            ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
            """,
            paper_params,
        )
        log(f"已写入 exam_papers：{len(paper_params)} 行")

        # ---- sections ----
        section_params = []
        for sec in src["sections"]:
            section_params.append(
                (
                    sec["paper_key"],
                    sec["section"],
                    sec["group_key"] or "",
                    sec["directions"],
                    json_compact(sec["content_json"]),
                    json_compact(sec["translation_json"]),
                    sec["analysis_text"],
                    sec["status"] or "ok",
                )
            )
        con.executemany(
            """
            INSERT INTO exam_sections (
              paper_key, section, group_key, directions,
              content_json, translation_json, analysis_text, status
            ) VALUES (?,?,?,?,?,?,?,?)
            """,
            section_params,
        )
        log(f"已写入 exam_sections：{len(section_params)} 行")

        # ---- questions ----
        question_params = []
        provenance_counts = Counter()
        for q in src["questions"]:
            provenance = classify_provenance(q["answer"], q["answer_source"])
            provenance_counts[provenance] += 1
            question_params.append(
                (
                    q["uid"],
                    q["paper_key"],
                    q["section"],
                    q["q_no"],
                    q["q_index"],
                    q["qtype"],
                    q["group_key"],
                    q["stem"],
                    json_compact(q["options_json"]),
                    q["answer"],
                    provenance,
                    q["answer_source"],
                    q["analysis_text"],
                    q["status"] or "ok",
                )
            )
        con.executemany(
            """
            INSERT INTO exam_questions (
              uid, paper_key, section, q_no, q_index, qtype, group_key,
              stem, options_json, answer, answer_provenance, source_ref,
              analysis_text, status
            ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
            """,
            question_params,
        )
        log(f"已写入 exam_questions：{len(question_params)} 行")

        # ---- issues（源 import_issues 全量 + 导入期校验问题） ----
        issue_params = []
        next_issue_id = 1
        for issue in src["issues"]:
            issue_params.append(
                (
                    next_issue_id,
                    issue["paper_key"],
                    issue["section"],
                    issue["uid"],
                    issue["level"],
                    issue["message"],
                    issue["exam_type"],
                    "source_import_issues",
                    issue["created_at"],
                )
            )
            next_issue_id += 1
        for miss in audio["missing"]:
            issue_params.append(
                (
                    next_issue_id,
                    miss["paper_key"],
                    "listening",
                    None,
                    "error",
                    f"音频文件缺失：{miss['audio_path']}（audio_root={audio['audio_root']}）",
                    "cet6",
                    "importer",
                    imported_at,
                )
            )
            next_issue_id += 1
        con.executemany(
            """
            INSERT INTO exam_issues (
              id, paper_key, section, uid, level, message, exam_type, origin, created_at
            ) VALUES (?,?,?,?,?,?,?,?,?)
            """,
            issue_params,
        )
        log(f"已写入 exam_issues：{len(issue_params)} 行（含导入期问题 {len(audio['missing'])} 条）")

        # ---- exam_question_words ----
        con.executemany(
            """
            INSERT INTO exam_question_words (uid, word_id, role, lemma_form, match_kind)
            VALUES (?,?,?,?,?)
            """,
            mapping["eqw_rows"],
        )
        log(f"已写入 exam_question_words：{len(mapping['eqw_rows'])} 行")

        con.executescript(INDEX_SQL)
        con.commit()

        # ---- 计数 & 内容摘要（exam_meta 之外的所有表） ----
        db_counts = collect_db_counts(con, src, mapping["stats"], audio)
        content_sha = content_digest(con)
        log(f"内容摘要 content_sha256={content_sha}")

        counts_json = {
            "papers": db_counts["papers"],
            "questions": db_counts["questions"],
            "answers_nonempty": db_counts["answers_nonempty"],
            "sections": db_counts["sections"],
            "audio_papers": db_counts["audio_papers"],
            "papers_with_section": db_counts["papers_with_section"],
            "questions_by_section": db_counts["questions_by_section"],
            "qtypes": db_counts["qtypes"],
            "completeness": db_counts["completeness"],
            "issues": db_counts["issues"],
            "listening": src["listening"],
            "completeness_label_counts": {
                "full": completeness.get("full", 0),
                "no_listening": completeness.get("no_listening", 0),
                "no_listening_and_cloze": completeness.get("no_listening_and_cloze", 0),
                "writing_translation_only": completeness.get("writing_translation_only", 0),
            },
            "mapping": {
                **mapping["stats"],
                "eqw_rows_by_role": {
                    "cloze_answer": db_counts["eqw_by_role"].get("cloze_answer", 0),
                    "cloze_bank": db_counts["eqw_by_role"].get("cloze_bank", 0),
                },
            },
            "provenance": db_counts["provenance"],
            "audio": {
                "mode": audio["audio_mode"],
                "root": audio["audio_root"],
                "papers": len(audio["audio_papers"]),
                "files_existing": audio["existing"],
                "total_bytes": audio["total_bytes"],
                "missing": audio["missing"],
            },
        }

        meta_rows = [
            ("schema_version", SCHEMA_VERSION),
            ("importer", IMPORTER),
            ("importer_version", SCRIPT_VERSION),
            ("source_path", str(src["source_path"])),
            ("source_version", package_version),
            ("question_bank_version", src["version"]),
            ("seed_sha256", src["seed"]),
            ("source_db_size", str(src["before"]["size"])),
            ("source_db_mtime_ns", str(src["before"]["mtime_ns"])),
            ("source_db_sha256", src["before"]["sha256"]),
            ("source_quick_check", "ok"),
            ("source_resources_root", audio["source_resources_root"]),
            ("imported_at", imported_at),
            ("audio_root", audio["audio_root"]),
            ("audio_mode", audio["audio_mode"]),
            ("content_sha256", content_sha),
            ("counts_json", json.dumps(counts_json, ensure_ascii=False, sort_keys=True)),
        ]
        con.executemany("INSERT INTO exam_meta (key, value) VALUES (?,?)", meta_rows)
        con.commit()
    finally:
        con.close()

    return {"content_sha256": content_sha, "counts": counts_json}


def collect_db_counts(con: sqlite3.Connection, src: dict, mapping_stats: dict,
                      audio: dict) -> dict:
    def scalar(sql: str) -> int:
        return int(con.execute(sql).fetchone()[0])

    counts = {
        "papers": scalar("SELECT count(*) FROM exam_papers"),
        "questions": scalar("SELECT count(*) FROM exam_questions"),
        "answers_nonempty": scalar(
            "SELECT count(*) FROM exam_questions WHERE answer IS NOT NULL AND answer<>''"
        ),
        "sections": scalar("SELECT count(*) FROM exam_sections"),
        "audio_papers": scalar(
            "SELECT count(*) FROM exam_papers WHERE audio_path IS NOT NULL AND audio_path<>''"
        ),
        "papers_with_section": {},
        "questions_by_section": {},
        "qtypes": {},
        "completeness": {},
        "issues": {},
        "provenance": {},
        "eqw_by_role": {},
    }
    for section in SECTIONS:
        counts["papers_with_section"][section] = scalar(
            f"SELECT count(*) FROM exam_papers WHERE has_{section}=1"
        )
        counts["questions_by_section"][section] = scalar(
            f"SELECT count(*) FROM exam_questions WHERE section='{section}'"
        )
    for row in con.execute("SELECT qtype, count(*) FROM exam_questions GROUP BY qtype ORDER BY qtype"):
        counts["qtypes"][row[0]] = int(row[1])
    for row in con.execute(
        "SELECT completeness, count(*) FROM exam_papers GROUP BY completeness ORDER BY completeness"
    ):
        counts["completeness"][row[0]] = int(row[1])
    for row in con.execute(
        "SELECT exam_type, origin, level, count(*) FROM exam_issues "
        "GROUP BY exam_type, origin, level ORDER BY exam_type, origin, level"
    ):
        counts["issues"].setdefault(row[0], {})[f"{row[1]}:{row[2]}"] = int(row[3])
    for row in con.execute(
        "SELECT answer_provenance, count(*) FROM exam_questions "
        "GROUP BY answer_provenance ORDER BY answer_provenance"
    ):
        counts["provenance"][row[0]] = int(row[1])
    for row in con.execute(
        "SELECT role, match_kind, count(*) FROM exam_question_words "
        "GROUP BY role, match_kind ORDER BY role, match_kind"
    ):
        counts["eqw_by_role"].setdefault(row[0], {})[row[1]] = int(row[2])
    return counts


def content_digest(con: sqlite3.Connection) -> str:
    """对 exam_meta 以外的内容表做确定性摘要，用于复算导入结果。"""
    digest = hashlib.sha256()
    specs = [
        (
            "exam_papers",
            "SELECT paper_key, exam_type, year, month, set_no, has_listening, has_cloze, "
            "has_matching, has_reading1, has_reading2, has_writing, has_translation, "
            "IFNULL(audio_path,''), completeness, IFNULL(import_version,'') "
            "FROM exam_papers ORDER BY paper_key",
        ),
        (
            "exam_sections",
            "SELECT paper_key, section, group_key, IFNULL(directions,''), IFNULL(content_json,''), "
            "IFNULL(translation_json,''), IFNULL(analysis_text,''), status "
            "FROM exam_sections ORDER BY paper_key, section, group_key",
        ),
        (
            "exam_questions",
            "SELECT uid, paper_key, section, IFNULL(q_no,-1), q_index, qtype, IFNULL(group_key,''), "
            "IFNULL(stem,''), IFNULL(options_json,''), IFNULL(answer,''), answer_provenance, "
            "IFNULL(source_ref,''), IFNULL(analysis_text,''), status "
            "FROM exam_questions ORDER BY uid",
        ),
        (
            "exam_issues",
            "SELECT id, paper_key, IFNULL(section,''), IFNULL(uid,''), level, message, "
            "IFNULL(exam_type,''), origin, IFNULL(created_at,'') FROM exam_issues ORDER BY id",
        ),
        (
            "exam_question_words",
            "SELECT uid, word_id, role, lemma_form, match_kind "
            "FROM exam_question_words ORDER BY uid, word_id, role",
        ),
    ]
    for table, sql in specs:
        digest.update(table.encode("utf-8") + b"\n")
        for row in con.execute(sql):
            digest.update(
                json.dumps([value for value in row], ensure_ascii=False,
                           separators=(",", ":")).encode("utf-8")
            )
            digest.update(b"\n")
    return digest.hexdigest()


# ---------------------------------------------------------------------------
# 校验
# ---------------------------------------------------------------------------

def add_check(checks: list[dict], name: str, expected, actual, tolerance: int = 0) -> None:
    if isinstance(expected, (int, float)) and isinstance(actual, (int, float)) and tolerance:
        ok = abs(expected - actual) <= tolerance
    else:
        ok = expected == actual
    checks.append(
        {"name": name, "expected": expected, "actual": actual, "tolerance": tolerance,
         "ok": ok}
    )


def run_checks(db_path: Path, wordvault_db: Path, args, src: dict | None,
               mapping: dict | None, audio: dict | None) -> list[dict]:
    """对 exam.db 做完整自检；src/mapping/audio 为 None 时只做库内检查。"""
    checks: list[dict] = []
    if not db_path.is_file():
        die(f"exam.db 不存在：{db_path}")
    con = connect_ro(db_path)
    try:
        meta = {row["key"]: row["value"] for row in con.execute("SELECT key, value FROM exam_meta")}
        add_check(checks, "meta.question_bank_version", EXPECTED_QUESTION_BANK_VERSION,
                  meta.get("question_bank_version"))
        add_check(checks, "meta.seed_sha256", EXPECTED_SEED_SHA256, meta.get("seed_sha256"))
        for key in ("source_path", "source_db_sha256", "source_db_size", "imported_at",
                    "audio_root", "counts_json", "content_sha256", "schema_version"):
            add_check(checks, f"meta.{key} 存在", True, key in meta and bool(meta.get(key)))

        counts_json = json.loads(meta["counts_json"])

        def scalar(sql: str, params=()) -> int:
            return int(con.execute(sql, params).fetchone()[0])

        # 核心计数（精确）
        db_counts = {
            "papers": scalar("SELECT count(*) FROM exam_papers"),
            "questions": scalar("SELECT count(*) FROM exam_questions"),
            "answers_nonempty": scalar(
                "SELECT count(*) FROM exam_questions WHERE answer IS NOT NULL AND answer<>''"
            ),
            "sections": scalar("SELECT count(*) FROM exam_sections"),
            "audio_papers": scalar(
                "SELECT count(*) FROM exam_papers WHERE audio_path IS NOT NULL AND audio_path<>''"
            ),
        }
        for key, expected in OUT_EXPECT.items():
            if key in db_counts:
                add_check(checks, f"counts.{key}", expected, db_counts[key])

        for section in SECTIONS:
            add_check(
                checks,
                f"papers.has_{section}",
                OUT_EXPECT[f"{section}_papers"],
                scalar(f"SELECT count(*) FROM exam_papers WHERE has_{section}=1"),
            )
            add_check(
                checks,
                f"questions.section={section}",
                OUT_EXPECT[f"questions_{section}"],
                scalar("SELECT count(*) FROM exam_questions WHERE section=?", (section,)),
            )

        completeness = dict(
            con.execute("SELECT completeness, count(*) FROM exam_papers GROUP BY completeness")
        )
        add_check(checks, "completeness.full", OUT_EXPECT["full_papers"],
                  int(completeness.get("full", 0)))
        missing_listening = scalar("SELECT count(*) FROM exam_papers WHERE has_listening=0")
        add_check(checks, "completeness.missing_listening", OUT_EXPECT["missing_listening_papers"],
                  missing_listening)
        add_check(
            checks, "completeness.writing_translation_only",
            OUT_EXPECT["writing_translation_only_papers"],
            int(completeness.get("writing_translation_only", 0)),
        )

        issues_total = scalar("SELECT count(*) FROM exam_issues")
        add_check(checks, "issues.total", OUT_EXPECT["issues_total"], issues_total)
        add_check(
            checks, "issues.cet6", OUT_EXPECT["issues_cet6"],
            scalar("SELECT count(*) FROM exam_issues WHERE exam_type='cet6'"),
        )
        add_check(
            checks, "issues.cet4", OUT_EXPECT["issues_cet4"],
            scalar("SELECT count(*) FROM exam_issues WHERE exam_type='cet4'"),
        )

        # 题型/状态/答案来源
        add_check(checks, "questions.status=ok",
                  scalar("SELECT count(*) FROM exam_questions"), 
                  scalar("SELECT count(*) FROM exam_questions WHERE status='ok'"))
        add_check(checks, "provenance.no_objective_answer", 152,
                  scalar("SELECT count(*) FROM exam_questions "
                         "WHERE answer_provenance='no_objective_answer'"))
        add_check(checks, "provenance.third_party_corrected", 2,
                  scalar("SELECT count(*) FROM exam_questions "
                         "WHERE answer_provenance='third_party_corrected'"))

        # 映射行（容差）
        tol = args.tolerance
        eqw_by_role = {
            row[0]: int(row[1])
            for row in con.execute(
                "SELECT role, count(*) FROM exam_question_words GROUP BY role"
            )
        }
        add_check(checks, "eqw.cloze_answer_rows", MAPPING_EXPECT["eqw_answer_rows"],
                  eqw_by_role.get("cloze_answer", 0), tol)
        add_check(checks, "eqw.cloze_bank_rows", MAPPING_EXPECT["eqw_bank_rows"],
                  eqw_by_role.get("cloze_bank", 0), tol)
        add_check(checks, "eqw.total_rows", MAPPING_EXPECT["eqw_total_rows"],
                  scalar("SELECT count(*) FROM exam_question_words"), tol)
        for role, label, expect_prefix in (
            ("cloze_answer", "eqw.answer", "eqw_answer"),
            ("cloze_bank", "eqw.bank", "eqw_bank"),
        ):
            for kind in ("lemma", "exchange"):
                add_check(
                    checks,
                    f"{label}.match_{kind}",
                    MAPPING_EXPECT[f"{expect_prefix}_match_{kind}"],
                    scalar(
                        "SELECT count(*) FROM exam_question_words "
                        "WHERE role=? AND match_kind=?", (role, kind)
                    ),
                    tol,
                )

        # 映射声明统计（与快照对账）
        mapping_json = counts_json.get("mapping", {})
        for key in (
            "answer_word_unique",
            "answer_word_lemma_direct",
            "answer_word_lemma_direct_in_cet6",
            "answer_word_exchange_added",
            "answer_word_exchange_in_cet6",
            "answer_word_mapped_total",
            "answer_word_mapped_in_cet6",
            "answer_word_unmapped",
            "bank_word_unique",
            "bank_word_lemma_direct",
            "bank_word_exchange_added",
            "bank_word_mapped_total",
            "bank_word_unmapped",
        ):
            add_check(checks, f"mapping.{key}", MAPPING_EXPECT[key],
                      mapping_json.get(key), tol if "in_cet6" not in key else tol)

        # 记录词映射 -> words 引用完整性
        if wordvault_db.is_file():
            wcon = connect_ro(wordvault_db)
            try:
                words = {int(r[0]): (r[1], int(r[2])) for r in wcon.execute(
                    "SELECT id, lemma, in_cet6 FROM words")}
            finally:
                wcon.close()
            broken_word = 0
            mismatch_lemma = 0
            for word_id, lemma_form in con.execute(
                "SELECT word_id, lemma_form FROM exam_question_words"
            ):
                rec = words.get(int(word_id))
                if rec is None:
                    broken_word += 1
                elif rec[0] != lemma_form:
                    mismatch_lemma += 1
            add_check(checks, "eqw.word_id 均存在于 words", 0, broken_word)
            add_check(checks, "eqw.lemma_form == words.lemma", 0, mismatch_lemma)
        else:
            add_check(checks, "wordvault.db 可用", True, False)

        # 音频存在性
        audio_root = Path(meta.get("audio_root", ""))
        audio_rows = con.execute(
            "SELECT paper_key, audio_path FROM exam_papers "
            "WHERE audio_path IS NOT NULL AND audio_path<>'' ORDER BY paper_key"
        ).fetchall()
        missing_audio = [
            row["audio_path"] for row in audio_rows
            if not (audio_root / row["audio_path"]).is_file()
        ]
        add_check(checks, "audio.rows", OUT_EXPECT["audio_papers"], len(audio_rows))
        add_check(checks, "audio.files_existing", len(audio_rows), len(audio_rows) - len(missing_audio))
        add_check(checks, "audio.missing_files", 0, len(missing_audio))

        # 内容摘要复算
        recomputed = content_digest(con)
        add_check(checks, "content_sha256", meta.get("content_sha256"), recomputed)

        # 源库与映射交叉核对（源库可用时）
        if src is not None and mapping is not None:
            add_check(checks, "source.sha256", src["before"]["sha256"],
                      meta.get("source_db_sha256"))
            add_check(checks, "source.size", src["before"]["size"],
                      int(meta.get("source_db_size", -1)))
            for key, value in (
                ("answer_word_unique", mapping["stats"]["answer_word_unique"]),
                ("answer_word_lemma_direct", mapping["stats"]["answer_word_lemma_direct"]),
                ("answer_word_lemma_direct_in_cet6",
                 mapping["stats"]["answer_word_lemma_direct_in_cet6"]),
                ("bank_word_unique", mapping["stats"]["bank_word_unique"]),
                ("bank_word_mapped_total", mapping["stats"]["bank_word_mapped_total"]),
            ):
                add_check(checks, f"source_mapping.{key}", MAPPING_EXPECT[key], value,
                          tol)
            for section, expected in (
                ("listening", OUT_EXPECT["questions_listening"]),
                ("cloze", OUT_EXPECT["questions_cloze"]),
                ("matching", OUT_EXPECT["questions_matching"]),
                ("reading1", OUT_EXPECT["questions_reading1"]),
                ("reading2", OUT_EXPECT["questions_reading2"]),
                ("writing", OUT_EXPECT["questions_writing"]),
                ("translation", OUT_EXPECT["questions_translation"]),
            ):
                add_check(
                    checks, f"source.questions.{section}", expected,
                    sum(1 for q in src["questions"] if q["section"] == section),
                )
            add_check(checks, "source.listening.lines", OUT_EXPECT["listening_lines"],
                      src["listening"]["lines"])
            add_check(checks, "source.listening.lines_missing_cn",
                      OUT_EXPECT["listening_lines_missing_cn"],
                      src["listening"]["lines_missing_cn"])
    finally:
        con.close()
    return checks


def print_checks(checks: list[dict]) -> bool:
    failed = 0
    for check in checks:
        if check["ok"]:
            log(f"  PASS {check['name']}: {check['actual']}")
        else:
            failed += 1
            log(
                f"  FAIL {check['name']}: 期望 {check['expected']} 实际 {check['actual']}"
                + (f"（容差 {check['tolerance']}）" if check.get("tolerance") else "")
            )
    log(f"自检结果：{len(checks) - failed}/{len(checks)} 通过，{failed} 失败")
    return failed == 0


# ---------------------------------------------------------------------------
# 主流程
# ---------------------------------------------------------------------------

def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="把 CET-Practice v1.5.0 的六级题库导入 WordVault data/exam.db（源库只读）",
        formatter_class=argparse.ArgumentDefaultsHelpFormatter,
    )
    parser.add_argument("--source", default=DEFAULT_SOURCE, help="CET-Practice cet6.db 路径（只读）")
    parser.add_argument("--out", default=DEFAULT_OUT, help="输出 exam.db 路径")
    parser.add_argument("--wordvault-db", default=DEFAULT_WORDVAULT_DB,
                        help="WordVault 词库（cloze 词映射来源，只读）")
    parser.add_argument("--copy-audio", action="store_true",
                        help="把 49 个六级听力音频复制到 <out 目录>/exam_audio/（默认不复制）")
    parser.add_argument("--verify-only", action="store_true",
                        help="不导入，仅校验已有 exam.db")
    parser.add_argument("--imported-at", default=None,
                        help="固定导入时间（ISO 8601，UTC），用于逐字节可复现")
    parser.add_argument("--tolerance", type=int, default=0,
                        help="cloze 词映射计数的容差（核心计数始终精确）")
    parser.add_argument("--expect-version", default=EXPECTED_QUESTION_BANK_VERSION,
                        help="期望的源库 question_bank_version")
    parser.add_argument("--expect-seed", default=EXPECTED_SEED_SHA256,
                        help="期望的源库 public_seed_sha256")
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> None:
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
        sys.stderr.reconfigure(encoding="utf-8", errors="replace")
    except (AttributeError, OSError):  # pragma: no cover
        pass
    args = parse_args(argv)
    started = time.perf_counter()
    out_path = Path(args.out).resolve()
    wordvault_db = Path(args.wordvault_db).resolve()
    source_path = Path(args.source).resolve()

    log("=" * 72)
    log(f"WordVault 题库导入 {IMPORTER} v{SCRIPT_VERSION}")
    log("=" * 72)

    if args.verify_only:
        log(f"模式：--verify-only（只读校验 {out_path}）")
        src = None
        mapping = None
        audio = None
        if source_path.is_file():
            log("源库存在，执行源库交叉核对")
            src = load_source(source_path, args)
            wordmaps = WordMaps(wordvault_db)
            mapping = analyze_word_mapping(src, wordmaps)
        else:
            log(f"WARNING: 源库不存在，跳过源库交叉核对：{source_path}")
        checks = run_checks(out_path, wordvault_db, args, src, mapping, audio)
        ok = print_checks(checks)
        elapsed = time.perf_counter() - started
        if out_path.is_file():
            log(f"exam.db：{out_path}（{human_bytes(out_path.stat().st_size)}）")
        log(f"耗时 {elapsed:.2f}s；结果：{'PASS' if ok else 'FAIL'}")
        sys.exit(0 if ok else 2)

    # ---- 完整导入 ----
    imported_at = normalize_imported_at(args.imported_at)
    log(f"输出：{out_path}")
    log(f"imported_at={imported_at}")

    wordmaps = WordMaps(wordvault_db)
    src = load_source(source_path, args)
    package_version = src["package_version"] if src["package_version"] != "unknown" else "1.5.0"
    log(f"源包版本推断：{package_version} / 题库版本：{src['version']}")
    mapping = analyze_word_mapping(src, wordmaps)
    stats = mapping["stats"]
    log(
        "cloze 映射：answer_word 唯一 {answer_word_unique}，直接命中 {answer_word_lemma_direct}"
        "（六级 {answer_word_lemma_direct_in_cet6}），exchange 归一新增 "
        "{answer_word_exchange_added}，合计 {answer_word_mapped_total}，未命中 "
        "{answer_word_unmapped}".format(**stats)
    )
    audio = prepare_audio(args, src, source_path)

    tmp_path = out_path.with_name("exam.tmp.db")
    if tmp_path.exists():
        log(f"清理上次残留临时库：{tmp_path}")
        tmp_path.unlink()
    log(f"生成临时库：{tmp_path}")
    try:
        write_info = write_exam_db(
            tmp_path, src, mapping, audio, imported_at, package_version
        )

        # 先校验临时库，通过后再原子替换
        log("校验临时库 ...")
        checks = run_checks(tmp_path, wordvault_db, args, src, mapping, audio)
    except BaseException:
        tmp_path.unlink(missing_ok=True)
        raise
    ok = print_checks(checks)
    if not ok:
        tmp_path.unlink(missing_ok=True)
        die("临时库自检未通过，未替换 data/exam.db")

    # 源库指纹复核（导入全程只读）
    after = fingerprint(source_path)
    unchanged = (
        after["sha256"] == src["before"]["sha256"]
        and after["mtime_ns"] == src["before"]["mtime_ns"]
        and after["size"] == src["before"]["size"]
    )
    if not unchanged:
        tmp_path.unlink(missing_ok=True)
        die("源库在导入期间发生变化（sha256/mtime/size 不一致），未替换 data/exam.db")
    log(
        f"源库前后指纹一致：sha256={after['sha256']} mtime_ns={after['mtime_ns']} "
        f"size={after['size']}"
    )

    if out_path.exists():
        log(f"原子替换：{tmp_path.name} -> {out_path.name}")
    os.replace(tmp_path, out_path)
    # 清理可能残留的临时 journal
    for suffix in ("-journal", "-wal", "-shm"):
        leftover = Path(str(tmp_path) + suffix)
        if leftover.exists():
            leftover.unlink(missing_ok=True)

    out_hash = sha256_file(out_path)
    size = out_path.stat().st_size
    elapsed = time.perf_counter() - started
    log("-" * 72)
    log(f"exam.db 大小：{size:,} B（{human_bytes(size)}）")
    log(f"exam.db sha256：{out_hash}")
    log(f"内容摘要 content_sha256：{write_info['content_sha256']}")
    log(f"耗时：{elapsed:.2f}s")
    log(f"结果：PASS（{len(checks)} 项自检）")
    log("=" * 72)

    # 机器可读汇总（便于写报告/二次核对）
    summary = {
        "exam_db": str(out_path),
        "exam_db_size": size,
        "exam_db_sha256": out_hash,
        "content_sha256": write_info["content_sha256"],
        "elapsed_sec": round(elapsed, 2),
        "source": {
            "path": str(source_path),
            "sha256_before": src["before"]["sha256"],
            "sha256_after": after["sha256"],
            "size": src["before"]["size"],
            "mtime_ns": src["before"]["mtime_ns"],
            "unchanged": unchanged,
            "question_bank_version": src["version"],
            "seed_sha256": src["seed"],
            "package_version": package_version,
        },
        "counts": write_info["counts"],
        "mapping": stats,
        "checks_passed": sum(1 for check in checks if check["ok"]),
        "checks_total": len(checks),
    }
    print("SUMMARY_JSON " + json.dumps(summary, ensure_ascii=False, sort_keys=True), flush=True)
    sys.exit(0)


if __name__ == "__main__":
    main()
