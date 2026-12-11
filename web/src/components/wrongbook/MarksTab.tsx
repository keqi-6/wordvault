// 划词 tab：GET /api/marks → 按 paper/section 分组展示；
// 「加入复习」走 POST /api/marks/:id/add-to-review（只改 due_at），「删除」走 DELETE 并二次确认；
// 顶部「复制/导出」把生词表拼成纯文本（前端拼，不再请求后端）。
import { useCallback, useEffect, useMemo, useState } from 'react';
import { api, errText } from '../../api';
import type { TextMark } from '../../types';
import { useWV } from '../../store';
import { fmtDateTime, sectionOrderIndex, sectionZh } from '../practice/shared';
import { copyText, downloadBlob, fileStamp } from './download';

interface Group {
  key: string;
  paperKey: string;
  section: string;
  marks: TextMark[];
}

/** 生词表纯文本（复制/导出共用） */
export function buildVocabText(marks: TextMark[]): string {
  const groups = new Map<string, TextMark[]>();
  for (const m of marks) {
    const key = m.paper_key + '|' + (m.section || '');
    const list = groups.get(key) || [];
    list.push(m);
    groups.set(key, list);
  }
  const lines: string[] = ['词穹 WordVault · 划词生词表', '导出时间：' + fmtDateTime(new Date().toISOString()), ''];
  for (const [key, list] of groups) {
    const [paperKey, section] = key.split('|');
    lines.push('[' + paperKey + ' · ' + sectionZh(section) + ']（' + list.length + ' 条）');
    for (const m of list) {
      lines.push('- ' + m.text + (m.word_lemma ? '  →  ' + m.word_lemma : '  （待收录）') + '    ' + m.created_at);
    }
    lines.push('');
  }
  if (!marks.length) lines.push('（暂无划词）');
  return lines.join('\n');
}

export default function MarksTab() {
  const setToast = useWV((s) => s.setToast);
  const [marks, setMarks] = useState<TextMark[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [busyId, setBusyId] = useState<number | null>(null);
  const [confirmId, setConfirmId] = useState<number | null>(null);
  const [notice, setNotice] = useState('');

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const r = await api.marksList(500);
      setMarks(r.marks || []);
    } catch (e) {
      setError(errText(e));
      setMarks([]);
    } finally {
      setLoading(false);
    }
  }, []);

  // 首次挂载拉一次（tab 切换会卸载重挂载，等价于自动刷新）
  useEffect(() => {
    void load();
  }, [load]);

  const groups = useMemo<Group[]>(() => {
    const map = new Map<string, Group>();
    for (const m of marks || []) {
      const section = m.section || '';
      const key = m.paper_key + '|' + section;
      let g = map.get(key);
      if (!g) {
        g = { key, paperKey: m.paper_key, section, marks: [] };
        map.set(key, g);
      }
      g.marks.push(m);
    }
    const list = [...map.values()];
    for (const g of list) g.marks.sort((a, b) => (a.created_at < b.created_at ? 1 : -1));
    list.sort((a, b) => {
      if (a.paperKey !== b.paperKey) return a.paperKey < b.paperKey ? 1 : -1;
      return sectionOrderIndex(a.section) - sectionOrderIndex(b.section);
    });
    return list;
  }, [marks]);

  const rows = marks || [];
  const hitCount = rows.filter((m) => m.word_id != null).length;
  const missCount = rows.length - hitCount;

  const addToReview = useCallback(async (m: TextMark) => {
    if (m.word_id == null) {
      setToast('「' + m.text + '」未命中词库，暂时不能加入复习（待收录）');
      return;
    }
    setBusyId(m.id);
    try {
      const r = await api.markAddToReview(m.id);
      const msg = '已将「' + (m.word_lemma || m.text) + '」加入复习：due_at 置为现在（不改 level/strength）';
      setNotice(msg + ' · word_id=' + r.word_id);
      setToast(msg);
    } catch (e) {
      const msg = '加入复习失败：' + errText(e);
      setNotice(msg);
      setToast(msg);
    } finally {
      setBusyId(null);
    }
  }, [setToast]);

  const doDelete = useCallback(async (m: TextMark) => {
    setConfirmId(null);
    setBusyId(m.id);
    try {
      await api.markDelete(m.id);
      setMarks((prev) => (prev ? prev.filter((x) => x.id !== m.id) : prev));
      setNotice('已删除划词「' + m.text + '」');
      setToast('已删除划词「' + m.text + '」');
    } catch (e) {
      setNotice('删除失败：' + errText(e));
    } finally {
      setBusyId(null);
    }
  }, [setToast]);

  const copyAll = useCallback(async () => {
    const ok = await copyText(buildVocabText(rows));
    const msg = ok ? '生词表已复制到剪贴板（' + rows.length + ' 条）' : '复制失败：浏览器不允许访问剪贴板，可改用「导出 .txt」';
    setNotice(msg);
    setToast(msg);
  }, [rows, setToast]);

  const exportTxt = useCallback(() => {
    const name = downloadBlob('wordvault-vocab-' + fileStamp() + '.txt', buildVocabText(rows), 'text/plain;charset=utf-8');
    const msg = '已导出 ' + name + '（' + rows.length + ' 条）';
    setNotice(msg);
    setToast(msg);
  }, [rows, setToast]);

  return (
    <div data-testid="marks-tab">
      <div className="wb-toolbar">
        <button className="btn btn-sm" data-testid="marks-refresh" onClick={() => void load()}>刷新</button>
        <button className="btn btn-sm" data-testid="marks-copy" disabled={!rows.length} onClick={() => void copyAll()}>
          复制生词表
        </button>
        <button className="btn btn-sm" data-testid="marks-export" disabled={!rows.length} onClick={exportTxt}>
          导出 .txt
        </button>
        <span className="wb-spacer" />
        <span className="wb-count" data-testid="marks-counts">
          共 {rows.length} 条 · 命中词库 {hitCount} · 待收录 {missCount}
        </span>
      </div>
      <p className="hint-line wb-hint">
        在刷题的阅读/匹配/cloze 材料里选中文字 → 「标记为生词」。命中词库的划词才能「加入复习」（只排进到期队列，不改记忆强度）。
      </p>

      {notice ? <div className="ok-line" data-testid="marks-notice">{notice}</div> : null}
      {loading && !marks ? <div className="loading-line">正在读取划词生词本…</div> : null}
      {error ? (
        <div className="err-box">
          <b>划词读取失败</b>
          <p>{error}</p>
          <button className="btn" onClick={() => void load()}>重试</button>
        </div>
      ) : null}
      {!loading && !error && rows.length === 0 ? (
        <div className="wempty" data-testid="marks-empty">还没有划词。去刷题材料的 passage 里选中一个词试试。</div>
      ) : null}

      {groups.map((g) => (
        <section key={g.key} className="wg-group" data-paper={g.paperKey} data-section={g.section}>
          <div className="wb-group-head">
            <b>{g.paperKey}</b>
            <span className="wb-sec">{sectionZh(g.section)}</span>
            <span className="pane-sub">{g.marks.length} 条</span>
          </div>
          {g.marks.map((m) => (
            <div
              key={m.id}
              className="mark-row"
              data-testid="mark-row"
              data-mark-id={m.id}
              data-word-id={m.word_id == null ? '' : String(m.word_id)}
            >
              <div className="mark-main">
                <span className="mark-text">{m.text}</span>
                <span className={'mark-lemma' + (m.word_lemma ? '' : ' miss')} data-testid="mark-lemma">
                  {m.word_lemma ? '词库：' + m.word_lemma : '待收录'}
                </span>
                {m.passage_index != null ? <span className="mark-loc">段落 {m.passage_index + 1}</span> : null}
                <span className="mark-time">{fmtDateTime(m.created_at)}</span>
              </div>
              <div className="mark-actions">
                {confirmId === m.id ? (
                  <>
                    <span className="mark-confirm-tip">删除「{m.text}」？</span>
                    <button
                      className="btn btn-xs danger"
                      data-testid="mark-delete-confirm"
                      disabled={busyId === m.id}
                      onClick={() => void doDelete(m)}
                    >
                      确认删除
                    </button>
                    <button className="btn btn-xs" onClick={() => setConfirmId(null)}>取消</button>
                  </>
                ) : (
                  <>
                    <button
                      className="btn btn-xs"
                      data-testid="mark-add-review"
                      disabled={m.word_id == null || busyId === m.id}
                      title={m.word_id == null ? '未命中词库，不能加入复习' : '只把该词 due_at 置为现在'}
                      onClick={() => void addToReview(m)}
                    >
                      {busyId === m.id ? '加入中…' : '加入复习'}
                    </button>
                    <button
                      className="btn btn-xs"
                      data-testid="mark-delete"
                      disabled={busyId === m.id}
                      onClick={() => setConfirmId(m.id)}
                    >
                      删除
                    </button>
                  </>
                )}
              </div>
            </div>
          ))}
        </section>
      ))}
    </div>
  );
}
