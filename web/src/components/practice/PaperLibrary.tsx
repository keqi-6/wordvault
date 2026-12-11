// 试卷库：GET /api/exam/papers 的套卷列表 + GET /api/practice/history 最近交卷。
// 支持按年份筛选；套卷按服务端顺序（year/month/set 倒序）展示。
import { useMemo, useState } from 'react';
import type { ExamPaper, PracticeHistoryItem } from '../../types';
import {
  completenessInfo, fmtDateTime, paperTitle, pctText, sectionsSummary,
} from './shared';

interface Props {
  papers: ExamPaper[] | null;
  loading: boolean;
  error: string;
  history: PracticeHistoryItem[] | null;
  historyError: string;
  /** 正在建立会话的 paper_key（按钮进入 loading 态） */
  starting: string | null;
  onStart: (paperKey: string) => void;
  onOpenHistory: (id: number) => void;
  onReload: () => void;
  onClose: () => void;
}

export default function PaperLibrary({
  papers, loading, error, history, historyError, starting, onStart, onOpenHistory, onReload, onClose,
}: Props) {
  const years = useMemo(() => {
    const set = new Set<number>();
    for (const p of papers || []) set.add(p.year);
    return [...set].sort((a, b) => b - a);
  }, [papers]);
  const [year, setYear] = useState<'all' | number>('all');
  const shown = useMemo(
    () => (papers || []).filter((p) => year === 'all' || p.year === year),
    [papers, year],
  );
  const fullCount = useMemo(() => (papers || []).filter((p) => p.completeness === 'full').length, [papers]);

  return (
    <div className="overlay" data-testid="practice-library">
      <div className="panel practice-panel library-panel">
        <div className="panel-head">
          <div>
            <b>真题刷题</b>
            <span className="panel-sub">
              试卷库 GET /api/exam/papers · 共 {papers ? papers.length : '…'} 套
              {papers ? '（完整 ' + fullCount + ' 套）' : ''} · 交卷只判客观题
            </span>
          </div>
          <div className="panel-actions">
            <button className="btn btn-sm" onClick={onReload} disabled={loading}>刷新</button>
            <button className="btn btn-sm" onClick={onClose}>返回星空</button>
          </div>
        </div>

        <div className="panel-body">
          {loading && !papers ? <div className="loading-line">正在读取试卷库…</div> : null}

          {error ? (
            <div className="err-box">
              <b>{error}</b>
              <p>试卷库来自 GET /api/exam/papers（内容库 data/exam.db 只读）。若题库未导入，该接口会返回 503。</p>
              <button className="btn" onClick={onReload}>重试</button>
            </div>
          ) : null}

          {papers ? (
            <>
              <div className="year-filter">
                <button
                  className={'year-btn' + (year === 'all' ? ' active' : '')}
                  onClick={() => setYear('all')}
                >
                  全部 <em>{papers.length}</em>
                </button>
                {years.map((y) => (
                  <button
                    key={y}
                    className={'year-btn' + (year === y ? ' active' : '')}
                    onClick={() => setYear(y)}
                  >
                    {y} <em>{papers.filter((p) => p.year === y).length}</em>
                  </button>
                ))}
              </div>

              <div className="paper-list">
                {shown.map((p) => {
                  const comp = completenessInfo(p.completeness);
                  const busy = starting === p.paper_key;
                  return (
                    <button
                      key={p.paper_key}
                      className="paper-row"
                      data-paper-key={p.paper_key}
                      disabled={!!starting}
                      onClick={() => onStart(p.paper_key)}
                    >
                      <span className="paper-main">
                        <span className="paper-title">{paperTitle(p)}</span>
                        <span className={'badge ' + comp.cls}>{comp.zh}</span>
                        <span className="paper-key">{p.paper_key}</span>
                      </span>
                      <span className="paper-secs">{sectionsSummary(p.sections)}</span>
                      <span className="paper-count">{p.total_questions} 题</span>
                      <span className="paper-go">{busy ? '建立会话…' : '开始练习 →'}</span>
                    </button>
                  );
                })}
                {shown.length === 0 ? <div className="wempty">该年份没有套卷</div> : null}
              </div>

              <h4 className="practice-h">最近交卷（GET /api/practice/history）</h4>
              {historyError ? <div className="hint-line">{historyError}</div> : null}
              {!history ? (
                <div className="wempty">{historyError ? '' : '读取历史…'}</div>
              ) : history.length === 0 ? (
                <div className="wempty">还没有交卷记录</div>
              ) : (
                <div className="history-list">
                  {history.map((h) => (
                    <button key={h.id} className="history-row" data-history-id={h.id} onClick={() => onOpenHistory(h.id)}>
                      <span className="history-paper">{h.paper_key}</span>
                      <span className="history-time">{fmtDateTime(h.submitted_at)}</span>
                      <span className="history-score">
                        对 {h.correct} · 错 {h.wrong} · {pctText(h.accuracy, 0)}
                      </span>
                      <span className="history-go">查看结果 →</span>
                    </button>
                  ))}
                </div>
              )}
            </>
          ) : null}
        </div>
      </div>
    </div>
  );
}
