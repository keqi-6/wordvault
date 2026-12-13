"""用模型补齐三个无开源数据的维度：语法行为 / 语域与语用 / 概念与指代。

这三个维度没有开源数据源（见 docs/需求基线.md 第 3 节），因此全部标注为机器生成。
默认目标：`data/build/exam.json` 的 `lit` 词表（首期点亮 500 词）中**缺** gen_dims 的词；
已有结果一律 merge 保留，不覆盖。可断点续跑（每批落盘）。

用法：
  python scripts/pipeline/gen_dims.py                 # 补现行 lit 词表的缺失词（旧行为：只补缺）
  python scripts/pipeline/gen_dims.py --limit 5       # 只做 5 词（测 key / 网络 / JSON 解析）
  python scripts/pipeline/gen_dims.py --dry-run       # 只打印目标与已覆盖数，不调用 API
  python scripts/pipeline/gen_dims.py --all           # 对当前 lit 全量重生成（会覆盖已存在目标词）
  python scripts/pipeline/gen_dims.py --all --resume  # 全量目标但跳过已有（等价默认的断点续跑）
  python scripts/pipeline/gen_dims.py --out data/build/gen_dims.json

输入: data/build/dictionary.json, data/build/exam.json
输出: data/build/gen_dims.json（结构 {generated, items:{lemma:{syntax,register,concept,machine}}, model}）
"""
from __future__ import annotations

import argparse
import json
import re
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from common import (  # noqa: E402
    BUILD, DICT_JSON, EXAM_JSON, ensure_dirs, log, read_json, write_json,
)

KEY_FILE = Path("D:/AI/api_key/api_key.txt")
OUT = BUILD / "gen_dims.json"
BATCH = 15
ENDPOINT = "https://api.deepseek.com/v1/chat/completions"
MODEL = "deepseek-chat"

SYSTEM = (
    "你是英语词汇教学助手。对每个给定单词，用简体中文给出三项信息，每项不超过 40 字："
    "syntax（常见语法行为：接什么成分、常用句型）、"
    "register（语域与语用：正式度、礼貌度、常见使用场合）、"
    "concept（概念与指代：所指对象的确切范围或容易混淆的相近概念）。"
    "只输出 JSON 数组，每个元素形如 {\"word\":\"...\",\"syntax\":\"...\",\"register\":\"...\",\"concept\":\"...\"}。"
    "不确定就写「不确定」，不要编造。"
)


def utcnow() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat()


def load_key() -> str:
    if not KEY_FILE.exists():
        return ""
    for line in KEY_FILE.read_text(encoding="utf-8", errors="replace").splitlines():
        if line.strip().lower().startswith("deepseek") and not line.strip().lower().startswith("deepseek code"):
            m = re.search(r"(sk-[A-Za-z0-9_\-]+)", line)
            if m:
                return m.group(1)
    m = re.search(r"(sk-[A-Za-z0-9_\-]+)", KEY_FILE.read_text(encoding="utf-8", errors="replace"))
    return m.group(1) if m else ""


def _extract_items(content: str) -> list:
    """把模型返回的 content 解析成 list（兼容裸数组、{key:[...]}、```json 围栏）。"""
    text = (content or "").strip()
    if text.startswith("```"):
        text = re.sub(r"^```[a-zA-Z]*\s*", "", text)
        text = re.sub(r"\s*```$", "", text).strip()
    parsed = json.loads(text)
    if isinstance(parsed, list):
        return parsed
    if isinstance(parsed, dict):
        for v in parsed.values():
            if isinstance(v, list):
                return v
    return []


def call(api_key: str, words: list[str], retries: int = 3) -> tuple[list[dict], dict]:
    """请求一批词，返回 (合法条目列表, usage)。失败返回 ([], {})，不抛错。"""
    payload = {
        "model": MODEL,
        "messages": [
            {"role": "system", "content": SYSTEM},
            {"role": "user", "content": "单词列表：" + ", ".join(words)},
        ],
        "temperature": 0.2,
        "response_format": {"type": "json_object"},
    }
    data = json.dumps(payload).encode("utf-8")
    req = urllib.request.Request(
        ENDPOINT, data=data,
        headers={"Content-Type": "application/json", "Authorization": "Bearer " + api_key},
    )
    last = None
    for i in range(retries):
        try:
            with urllib.request.urlopen(req, timeout=120) as resp:
                body = json.loads(resp.read().decode("utf-8"))
            content = body["choices"][0]["message"]["content"]
            usage = body.get("usage") or {}
            parsed = _extract_items(content)
            # 只接受本批请求过的词，防止模型幻觉出额外词条污染 JSON
            wanted = {w.strip().lower() for w in words}
            out = [x for x in parsed if isinstance(x, dict)
                   and str(x.get("word", "")).strip().lower() in wanted]
            if len(out) < len(wanted):
                log(f"    批次返回 {len(out)}/{len(wanted)} 词")
            return out, usage
        except Exception as exc:  # noqa: BLE001
            last = exc
            if i + 1 < retries:
                time.sleep(2 + i * 3)
    log(f"    批次失败（重试 {retries} 次）: {last}")
    return [], {}


def pick_targets(exam: dict, doc: dict) -> list[str]:
    """目标词表：现行 exam.json 的 lit；缺失时回退旧行为（in_cet6 前 500）。"""
    lit = exam.get("lit") or []
    if not lit:
        lit = [w["lemma"] for w in doc["words"] if w.get("in_cet6")][:500]
    seen: set[str] = set()
    targets: list[str] = []
    for w in lit:
        lemma = str(w).strip().lower()
        if lemma and lemma not in seen:
            seen.add(lemma)
            targets.append(lemma)
    return targets


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="生成「语法行为/语域与语用/概念与指代」三项机器生成维度（DeepSeek）。",
    )
    parser.add_argument("--all", action="store_true",
                        help="对当前 lit 全量重生成（会覆盖已存在目标词的三项内容；未返回的词仍保留原值）")
    parser.add_argument("--resume", action="store_true",
                        help="跳过已有结果的词（默认模式本来就只补缺；与 --all 搭配表示全量目标下断点续跑）")
    parser.add_argument("--limit", type=int, default=0, metavar="N",
                        help="本次最多生成 N 个词（测试/断点用；0=不限）")
    parser.add_argument("--out", default=str(OUT), metavar="PATH",
                        help=f"输出 JSON 路径（默认 {OUT}）")
    parser.add_argument("--dry-run", action="store_true", help="只打印目标清单与覆盖情况，不调用 API、不写文件")
    args = parser.parse_args(argv)

    ensure_dirs()
    out_path = Path(args.out)
    doc = read_json(DICT_JSON)
    exam = read_json(EXAM_JSON, {"lit": []})
    if not doc:
        raise SystemExit("请先运行 parse_dict.py")

    targets = pick_targets(exam, doc)
    existing = read_json(out_path, {"items": {}}).get("items", {}) or {}
    existing = {
        str(k).strip().lower(): v for k, v in existing.items() if isinstance(v, dict)
    }
    if args.all and not args.resume:
        todo = list(targets)
    else:
        todo = [w for w in targets if w not in existing]
    total_todo = len(todo)
    if args.limit and args.limit < len(todo):
        todo = todo[:args.limit]

    covered = sum(1 for w in targets if w in existing)
    log(f"目标词表 {len(targets)} 词；已有结果覆盖 {covered}；本次待生成 {total_todo}"
        + (f"，--limit 取前 {len(todo)}" if len(todo) < total_todo else ""))
    if args.dry_run:
        log("--dry-run：未调用 API，未写文件。")
        missing = [w for w in targets if w not in existing]
        log(f"缺 {len(missing)} 词（最多列 40）：{', '.join(missing[:40])}")
        return 0
    if not todo:
        log("没有待生成的词，无需调用 API。")
        return 0

    api_key = load_key()
    if not api_key:
        log("未找到可用的 DeepSeek key；保留现有结果不变，退出。")
        log(f"（key 文件: {KEY_FILE}）")
        return 1
    log(f"使用模型 {MODEL}，BATCH={BATCH}，待发 {((len(todo) + BATCH - 1) // BATCH)} 批")

    done: dict[str, dict] = dict(existing)   # merge：已有条目一律保留
    api_calls = 0
    usage_total = {"prompt_tokens": 0, "completion_tokens": 0, "total_tokens": 0}
    started = time.time()
    new_count = 0

    def run_batches(words: list[str], tag: str = "") -> int:
        nonlocal api_calls, new_count
        for i in range(0, len(words), BATCH):
            chunk = words[i:i + BATCH]
            t0 = time.time()
            log(f"  批次 {i // BATCH + 1}/{((len(words) + BATCH - 1) // BATCH)}{tag}：{len(chunk)} 词 "
                f"（{', '.join(chunk[:5])}{'…' if len(chunk) > 5 else ''}）")
            items, usage = call(api_key, chunk)
            api_calls += 1
            for k in usage_total:
                usage_total[k] += int(usage.get(k) or 0)
            for item in items:
                w = str(item.get("word", "")).strip().lower()
                if not w:
                    continue
                before = done.get(w)
                new = {
                    "syntax": str(item.get("syntax", "")).strip()[:200],
                    "register": str(item.get("register", "")).strip()[:200],
                    "concept": str(item.get("concept", "")).strip()[:200],
                    "machine": True,
                }
                if before is None or any(new[k] for k in ("syntax", "register", "concept")):
                    done[w] = new
                    if before is None:
                        new_count += 1
            # 每批落盘 → 崩溃/中断后可 --resume 续跑
            write_json(out_path, {
                "generated": len(done),
                "items": done,
                "model": MODEL,
                "updated_at": utcnow(),
                "usage": usage_total,
            })
            log(f"    完成 {len(items)}/{len(chunk)} 词，用时 {time.time() - t0:.1f}s，"
                f"累计新生成 {new_count}，累计 tokens {usage_total['total_tokens']}")
            time.sleep(0.5)
        return 0

    run_batches(todo)

    # 一次补偿重试：只针对主循环后仍缺的目标词（模型漏词 / 整批失败）
    missing = [w for w in todo if w not in done]
    if missing:
        log(f"主循环后仍缺 {len(missing)} 词，补跑一轮")
        run_batches(missing, tag="（补偿）")

    still = [w for w in todo if w not in done]
    elapsed = time.time() - started
    log("")
    log(f"完成：本次新生成 {new_count} 词；JSON 共 {len(done)} 词（目标词表 {len(targets)}）")
    log(f"本批目标剩余缺失 {len(still)} 词" + (f"（{', '.join(still[:20])}）" if still else ""))
    log(f"API 调用 {api_calls} 次，耗时 {elapsed / 60:.1f} 分钟，tokens {usage_total['total_tokens']}"
        f"（prompt {usage_total['prompt_tokens']} / completion {usage_total['completion_tokens']}）")
    log(f"输出 -> {out_path}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
