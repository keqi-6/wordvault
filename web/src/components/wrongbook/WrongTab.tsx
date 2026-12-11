// 错题 tab：GET /api/practice/wrong（默认只看未解决）→ 多选/单行 → POST /api/practice/redo。
// 勾选的错题可能跨套卷：按 paper_key 分组多次请求，每个分组一个重做会话；多个时让用户逐个打开。
import { useCallback, useEffect, useMemo, useState } from 'react';
import { api, errText } from '../../api';
import type { WrongBookItem } from '../../types';
import { fmtDateTime, sectionOrderIndex, sectionZh } from '../practice/shared';

interface CreatedRedo {
  session_id: number;
  paper_key: string;
  count: number;
  resumed: boolean;
}

export default function WrongTab({ onOpenSession }: { onOpenSession: (id: number) => void }) {
  const [onlyUnresolved, setOnlyUnresolved] = useState(true);
  const [items, setItems] = useState<WrongBookItem[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [examAvailable, setExamAvailable] = useState(true);
  const [selected, setSelected] = useState<Record<string, boolean>>({});
  const [busy, setBusy] = useState(false);
  const [multi, setMulti] = useState<CreatedRedo[] | null>(null);
  const [actionMsg, setActionMsg] = useState('');

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const r = await api.practiceWrong(onlyUnresolved);
      setItems(r.wrong || []);
      setExamAvailable(!!r.exam_available);
    } catch (e) {
      setError(errText(e));
      setItems([]);
    } finally {
      setLoading(false);
    }
  }, [onlyUnresolved]);

  useEffect(() => {
    void load();
  }, [load]);

  // 重新拉取后把已不在列表里的选中项清掉
  useEffect(() => {
    if (!items) return;
    setSelected((prev) => {
      const next: Record<string, boolean> = {};
      for (const it of items) if (prev[it.uid]) next[it.uid] = true;
      return next;
    });
  }, [items]);

  const rows = useMemo(() => items || [], [items]);
  const unresolved = rows.filter((r) => !r.resolved).length;
  const selectedUids = rows.filter((r) => selected[r.uid]).map((r) => r.uid);
  const allSelected = rows.length > 0 && selectedUids.length === rows.length;

  const groups = useMemo(() => {
    const map = new Map<string, WrongBookItem[]>();
    for (const it of rows) {
      const list = map.get(it.paper_key) || [];
      list.push(it);
      map.set(it.paper_key, list);
    }
    for (const list of map.values()) {
      list.sort((a, b) => sectionOrderIndex(a.section) - sectionOrderIndex(b.section) || (a.q_no ?? 0) - (b.q_no ?? 0));
    }
    return [...map.entries()].sort((a, b) => (a[0] < b[0] ? 1 : a[0] > b[0] ? -1 : 0));
  }, [rows]);

  const redo = useCallback(async (uids: string[]) => {
    if (!uids.length || busy) return;
    setBusy(true);
    setActionMsg('');
    try {
      const byPaper = new Map<string, string[]>();
      for (const uid of uids) {
        const it = rows.find((r) => r.uid === uid);
        if (!it) continue;
        const list = byPaper.get(it.paper_key) || [];
        list.push(uid);
        byPaper.set(it.paper_key, list);
      }
      const created: CreatedRedo[] = [];
      for (const [paperKey, list] of byPaper) {
        const r = await api.practiceRedo(paperKey, list, 'wrong');
        created.push({ session_id: r.session_id, paper_key: paperKey, count: list.length, resumed: r.resumed });
      }
      if (!created.length) {
        setActionMsg('没有可重做的题目');
        return;
      }
      setSelected({});
      if (created.length === 1) {
        onOpenSession(created[0].session_id);
        return;
      }
      setMulti(created);
    } catch (e) {
      setActionMsg('重做失败：' + errText(e));
    } finally {
      setBusy(false);
    }
  }, [busy, onOpenSession, rows]);

  const toggleRow = (uid: string) => setSelected((prev) => ({ ...prev, [uid]: !prev[uid] }));

  return (
    <div data-testid="wrong-tab">
      <div className="wb-toolbar">
        <button
          className={'year-btn' + (onlyUnresolved ? ' active' : '')}
          data-testid="wrong-toggle"
          data-only-unresolved={onlyUnresolved ? '1' : '0'}
          onClick={() => setOnlyUnresolved((v) => !v)}
          title="切换：只看未解决 / 全部错题"
        >
          {onlyUnresolved ? '只看未解决' : '全部错题'}
        </button>
        <span className="wb-count" data-testid="wrong-counts">
          共 {rows.length} 题 · 未解决 {unresolved} · 已掌握 {rows.length - unresolved}
        </span>
        {!examAvailable ? <span className="badge warn">题库未就绪：只显示错题记录，暂看不到题面</span> : null}
        <span className="wb-spacer" />
        <button
          className="btn btn-sm"
          data-testid="wrong-select-all"
          disabled={!rows.length}
          onClick={() => {
            if (allSelected) {
              setSelected({});
              return;
            }
            const next: Record<string, boolean> = {};
            for (const it of rows) next[it.uid] = true;
            setSelected(next);
          }}
        >
          {allSelected ? '取消全选' : '全选'}
        </button>
        <button
          className="btn primary btn-sm"
          data-testid="wrong-redo-selected"
          disabled={!selectedUids.length || busy}
          onClick={() => void redo(selectedUids)}
        >
          {busy ? '建立重做会话…' : '重做勾选 (' + selectedUids.length + ')'}
        </button>
      </div>

      <p className="hint-line wb-hint">
        重做会按套卷把勾选的错题组成一个会话；交卷时只判这些题。答对且本题没看过答案 → 标记「已掌握」。
      </p>

      {actionMsg ? <div className="err-line" data-testid="wrong-action-msg">{actionMsg}</div> : null}

      {loading && !items ? <div className="loading-line">正在读取错题本…</div> : null}
      {error ? (
        <div className="err-box">
          <b>错题本读取失败</b>
          <p>{error}</p>
          <button className="btn" onClick={() => void load()}>重试</button>
        </div>
      ) : null}
      {!loading && !error && rows.length === 0 ? (
        <div className="wempty" data-testid="wrong-empty">
          {onlyUnresolved ? '没有未解决的错题。可在试卷库做一套卷，答错的题会自动进错题本。' : '错题本是空的。'}
        </div>
      ) : null}

      {groups.map(([paperKey, list]) => (
        <section key={paperKey} className="wb-group" data-paper={paperKey}>
          <div className="wb-group-head">
            <b>{paperKey}</b>
            <span className="pane-sub">
              {list.length} 题 · 未解决 {list.filter((r) => !r.resolved).length}
            </span>
          </div>
          {list.map((it) => (
            <div
              key={it.uid}
              className={'wb-row' + (it.resolved ? ' resolved' : '')}
              data-testid="wrong-row"
              data-uid={it.uid}
              data-paper={it.paper_key}
              data-section={it.section}
              data-resolved={it.resolved ? '1' : '0'}
            >
              <input
                type="checkbox"
                className="wb-check"
                data-testid="wrong-check"
                checked={!!selected[it.uid]}
                onChange={() => toggleRow(it.uid)}
                aria-label={'选择第 ' + (it.q_no ?? '?') + ' 题'}
              />
              <div className="wb-main">
                <div className="wb-line1">
                  <b className="wb-no">#{it.q_no ?? '?'}</b>
                  <span className="wb-sec">{sectionZh(it.section)}</span>
                  <span className="wb-paper">{it.paper_key}</span>
                  <span className="wb-wrong">错 {it.wrong_count} 次</span>
                  <span className={'badge ' + (it.resolved ? 'ok' : 'warn')} data-testid="wrong-badge">
                    {it.resolved ? '已掌握' : '未解决'}
                  </span>
                </div>
                {it.stem ? <div className="wb-stem">{it.stem}</div> : null}
                <div className="wb-meta">
                  首次 {fmtDateTime(it.first_wrong_at)} · 最近 {fmtDateTime(it.last_wrong_at)}
                </div>
              </div>
              <button
                className="btn btn-sm"
                data-testid="wrong-redo-one"
                disabled={busy}
                onClick={() => void redo([it.uid])}
              >
                重做
              </button>
            </div>
          ))}
        </section>
      ))}

      {multi ? (
        <div className="modal-overlay" data-testid="redo-multi">
          <div className="modal">
            <h3>已创建 {multi.length} 个重做会话</h3>
            <p className="modal-line">
              勾选的错题分布在 {multi.length} 套卷，已按套卷分别建立重做会话（只含勾选的题）。逐个打开：
            </p>
            <div className="redo-list">
              {multi.map((c) => (
                <button
                  key={c.session_id}
                  className="btn redo-open"
                  data-testid="redo-open"
                  data-session-id={c.session_id}
                  onClick={() => onOpenSession(c.session_id)}
                >
                  {c.paper_key} · {c.count} 题 · 会话 #{c.session_id}
                  {c.resumed ? '（复用未交卷会话）' : ''}
                </button>
              ))}
            </div>
            <div className="row">
              <button className="btn" onClick={() => setMulti(null)}>关闭</button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
