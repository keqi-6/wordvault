// 划词渲染与选区换算（M3）：把段落原文按 text_marks 的 offset 切成可高亮片段，
// 并把浏览器 DOM 选区换算成「相对段落原文的 UTF-16 偏移」——这个偏移与后端
// POST /api/marks 校验的 (end - start === text.length) 完全一致。
//
// 锚点约定（与后端只校验长度、不校验材料内容一致，但前端必须自洽）：
//   reading1 / reading2 : passage_index 0 → content.passage；1 → content.passage2
//   matching            : passage_index i  → content.paragraphs[i].text
//   cloze               : passage_index 0  → content.passage（含 __(n)__ 挖空标记）
// listening 不做划词。
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { api, errText } from '../../api';
import type { TextMark } from '../../types';

/** 挖空区间（cloze 的 __(26)__）：不参与划词，选区跨过它时无法换算，直接拒绝。 */
export interface SegmentBlank {
  start: number;
  end: number;
  qNo: number;
}

export interface Segment {
  start: number;
  end: number;
  text: string;
  kind: 'text' | 'mark' | 'blank';
  mark?: TextMark;
  blank?: SegmentBlank;
}

type MarkWithOffset = TextMark & { start_offset: number; end_offset: number };

function hasOffset(m: TextMark, len: number): m is MarkWithOffset {
  return (
    m.start_offset != null && m.end_offset != null &&
    m.start_offset >= 0 && m.end_offset > m.start_offset && m.end_offset <= len
  );
}

/**
 * 把原文切成首尾相接的片段：普通文本 / 已标记生词 / cloze 挖空。
 * - 重叠的划词只渲染前一条（避免嵌套 span 造成选区映射歧义）；
 * - 片段边界取所有 mark 与 blank 的端点，保证每个片段只属于一种类型。
 */
export function buildSegments(raw: string, marks: TextMark[], blanks: SegmentBlank[] = []): Segment[] {
  const len = raw.length;
  if (!len) return [];
  const markList: MarkWithOffset[] = [];
  let lastEnd = 0;
  for (const m of [...marks].filter((x) => hasOffset(x, len)).sort((a, b) => (a.start_offset as number) - (b.start_offset as number))) {
    const item = m as MarkWithOffset;
    if (item.start_offset < lastEnd) continue;
    markList.push(item);
    lastEnd = item.end_offset;
  }
  const blankList = blanks
    .filter((b) => b.start >= 0 && b.end > b.start && b.end <= len)
    .sort((a, b) => a.start - b.start);

  const bounds = new Set<number>([0, len]);
  for (const m of markList) {
    bounds.add(m.start_offset);
    bounds.add(m.end_offset);
  }
  for (const b of blankList) {
    bounds.add(b.start);
    bounds.add(b.end);
  }
  const sorted = [...bounds].filter((n) => n >= 0 && n <= len).sort((a, b) => a - b);

  const out: Segment[] = [];
  for (let i = 0; i < sorted.length - 1; i += 1) {
    const start = sorted[i];
    const end = sorted[i + 1];
    if (end <= start) continue;
    const blank = blankList.find((b) => start >= b.start && end <= b.end);
    if (blank) {
      out.push({ start, end, text: raw.slice(start, end), kind: 'blank', blank });
      continue;
    }
    const mark = markList.find((m) => start >= m.start_offset && end <= m.end_offset);
    out.push({ start, end, text: raw.slice(start, end), kind: mark ? 'mark' : 'text', mark });
  }
  return out;
}

/** 从 cloze 原文里找出 __(n)__ 挖空区间（与 PracticeMaterial 的 BLANK_RE 同一口径）。 */
export function findClozeBlanks(raw: string): SegmentBlank[] {
  const out: SegmentBlank[] = [];
  const re = /__\((\d+)\)__/g;
  let m: RegExpExecArray | null = re.exec(raw);
  while (m) {
    out.push({ start: m.index, end: m.index + m[0].length, qNo: Number(m[1]) });
    m = re.exec(raw);
  }
  return out;
}

function nodeRawOffset(root: HTMLElement, node: Node, offset: number): number | null {
  const el = node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement;
  const span = el ? (el.closest('[data-rs]') as HTMLElement | null) : null;
  if (!span || !root.contains(span)) return null;
  const base = Number(span.getAttribute('data-rs'));
  if (!Number.isFinite(base)) return null;
  if (node.nodeType === Node.TEXT_NODE) {
    return base + Math.min(offset, (node as Text).data.length);
  }
  // 选区端点落在元素边界上（Chrome 偶尔这样报）：只接受片段的首尾
  if (node.nodeType === Node.ELEMENT_NODE && node === span) {
    const textLen = (span.textContent || '').length;
    if (offset === 0) return base;
    if (offset >= span.childNodes.length) return base + textLen;
  }
  return null;
}

/** 当前 DOM 选区 → 段落内 UTF-16 偏移；不在本材料内 / 跨挖空 / 空选区 → null。 */
export function selectionOffsets(root: HTMLElement): { start: number; end: number } | null {
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) return null;
  const range = sel.getRangeAt(0);
  if (!root.contains(range.startContainer) || !root.contains(range.endContainer)) return null;
  const start = nodeRawOffset(root, range.startContainer, range.startOffset);
  const end = nodeRawOffset(root, range.endContainer, range.endOffset);
  if (start == null || end == null || end <= start) return null;
  return { start, end };
}

export interface MarkSelectionOpts {
  raw: string;
  paperKey: string;
  section: string;
  passageIndex: number | null;
  /** cloze 的挖空区间：选区跨过挖空时拒绝换算（保守实现，避免把 __(n)__ 标记也划进生词） */
  blanks?: SegmentBlank[];
  onCreated: (mark: TextMark) => void;
  onMessage: (msg: string) => void;
}

/**
 * 鼠标选区 → 浮动「标记为生词」按钮 → POST /api/marks。
 * 偏移在 mouseup 时就换算并缓存：点浮动按钮时浏览器选区可能已收起。
 */
export function useMarkSelection({
  raw, paperKey, section, passageIndex, blanks, onCreated, onMessage,
}: MarkSelectionOpts) {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const [draft, setDraft] = useState<{ start: number; end: number; text: string; x: number; y: number } | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!draft) return;
    const onDocDown = (e: MouseEvent) => {
      const t = e.target as Element | null;
      if (t && typeof t.closest === 'function' && t.closest('[data-testid=mark-fab]')) return;
      setDraft(null);
    };
    document.addEventListener('mousedown', onDocDown, true);
    return () => document.removeEventListener('mousedown', onDocDown, true);
  }, [draft]);

  const onMouseUp = useCallback(() => {
    const root = rootRef.current;
    if (!root) return;
    const sel = window.getSelection();
    const hasSelection = !!(
      sel && !sel.isCollapsed && sel.rangeCount > 0 && root.contains(sel.getRangeAt(0).commonAncestorContainer)
    );
    const off = selectionOffsets(root);
    if (!off) {
      setDraft(null);
      if (hasSelection) onMessage('无法换算选区偏移：请只在一个文字片段内选择（高亮/挖空边界处不支持）');
      return;
    }
    if (blanks && blanks.some((b) => b.start < off.end && b.end > off.start)) {
      setDraft(null);
      onMessage('划词不能跨挖空（cloze 的 __(n)__）：请在同一段文字内选择');
      return;
    }
    const text = raw.slice(off.start, off.end);
    if (!text.trim()) {
      setDraft(null);
      return;
    }
    if (text.trim().length > 200) {
      setDraft(null);
      onMessage('划词过长（>200 字符）：请选一个词组或单词');
      return;
    }
    const range = sel && sel.rangeCount ? sel.getRangeAt(0) : null;
    const rect = range ? range.getBoundingClientRect() : null;
    setDraft({
      ...off,
      text,
      x: rect ? rect.left + rect.width / 2 : 200,
      y: rect ? rect.top : 120,
    });
  }, [blanks, raw, onMessage]);

  const commit = useCallback(async () => {
    if (!draft || saving) return;
    setSaving(true);
    try {
      const r = await api.markCreate({
        paper_key: paperKey,
        section,
        passage_index: passageIndex,
        start_offset: draft.start,
        end_offset: draft.end,
        text: draft.text,
      });
      onCreated(r.mark);
      setDraft(null);
      window.getSelection()?.removeAllRanges();
      onMessage(
        r.deduped
          ? '该划词已存在：「' + r.mark.text + '」'
          : '已标记生词「' + r.mark.text + '」' +
              (r.mark.word_lemma ? '（命中词库：' + r.mark.word_lemma + '）' : '（待收录，词库无此词）'),
      );
    } catch (e) {
      onMessage('划词失败：' + errText(e));
    } finally {
      setSaving(false);
    }
  }, [draft, saving, paperKey, section, passageIndex, onCreated, onMessage]);

  const fab = draft ? (
    <button
      type="button"
      className="mark-fab"
      data-testid="mark-fab"
      style={{
        left: Math.max(8, Math.min(draft.x - 46, Math.max(8, window.innerWidth - 130))),
        top: Math.max(8, draft.y - 40),
      }}
      onMouseDown={(e) => e.preventDefault()}
      onClick={() => void commit()}
      disabled={saving}
      title={'把「' + draft.text.slice(0, 40) + '」标记为生词（POST /api/marks）'}
    >
      {saving ? '标记中…' : '标记为生词'}
    </button>
  ) : null;

  return { rootRef, onMouseUp, onMouseDown: () => setDraft(null), fab };
}

export interface MarkableTextProps {
  raw: string;
  paperKey: string;
  section: string;
  passageIndex: number | null;
  marks: TextMark[];
  className?: string;
  /** cloze：把 __(n)__ 挖空渲染成可点击按钮 */
  blanks?: SegmentBlank[];
  renderBlank?: (blank: SegmentBlank) => ReactNode;
  onCreated: (mark: TextMark) => void;
  onMarkClick: (mark: TextMark) => void;
  onMessage: (msg: string) => void;
}

/** 可划词段落：按 offset 渲染已标记高亮 + 选区浮动按钮。 */
export default function MarkableText({
  raw, paperKey, section, passageIndex, marks, className, blanks, renderBlank, onCreated, onMarkClick, onMessage,
}: MarkableTextProps) {
  const { rootRef, onMouseUp, onMouseDown, fab } = useMarkSelection({
    raw, paperKey, section, passageIndex, blanks, onCreated, onMessage,
  });
  const segments = useMemo(() => buildSegments(raw, marks, blanks || []), [raw, marks, blanks]);
  return (
    <div
      className={'markable' + (className ? ' ' + className : '')}
      ref={rootRef}
      onMouseUp={onMouseUp}
      onMouseDown={onMouseDown}
      data-mark-raw-len={raw.length}
    >
      {segments.map((seg) => {
        if (seg.kind === 'blank' && seg.blank && renderBlank) {
          return <Fragment key={seg.start}>{renderBlank(seg.blank)}</Fragment>;
        }
        if (seg.kind === 'mark' && seg.mark) {
          const m = seg.mark;
          return (
            <span
              key={seg.start}
              className="wv-mark"
              data-rs={seg.start}
              data-mark-id={m.id}
              title={'生词划词：' + m.text + (m.word_lemma ? '（' + m.word_lemma + '）' : '（待收录）') + ' · 点击查看'}
              onClick={() => onMarkClick(m)}
            >
              {seg.text}
            </span>
          );
        }
        return (
          <span key={seg.start} data-rs={seg.start}>
            {seg.text}
          </span>
        );
      })}
      {fab}
    </div>
  );
}

/** 取某段落已存在的划词（paper → 材料两段过滤）。 */
export function marksFor(marks: TextMark[], section: string, passageIndex: number | null): TextMark[] {
  return marks.filter((m) => m.section === section && (m.passage_index == null ? 0 : m.passage_index) === (passageIndex == null ? 0 : passageIndex));
}
