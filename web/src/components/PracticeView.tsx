// 刷题主视图（M2）：试卷库 → 会话练习（材料 + 答题卡 + 自动保存/断点续做）→ 交卷结果。
// 数据契约见 server/src/exam.js 与 server/src/practice.js：
//   GET  /api/exam/papers、GET /api/exam/paper/:key、GET /api/exam/audio/:key
//   POST /api/practice/sessions、GET/PUT /api/practice/sessions/:id、
//   POST /api/practice/sessions/:id/reveal、POST /submit、GET /result、GET /history
// 红线：刷题不写 review_states（前端也不调用复习结算相关接口）。
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, errText, HttpError } from '../api';
import { useWV } from '../store';
import type {
  ExamPaper, PracticeHistoryItem, PracticeResult, PracticeSessionView, RevealData, TextMark,
} from '../types';
import PaperLibrary from './practice/PaperLibrary';
import PracticeMaterial from './practice/PracticeMaterial';
import PracticeQuestions from './practice/PracticeQuestions';
import ResultView from './practice/ResultView';
import { fmtClock, paperTitle, sectionZh } from './practice/shared';

type Phase = 'loading' | 'library' | 'session' | 'result' | 'error';
type SaveState = 'idle' | 'dirty' | 'saving' | 'saved' | 'conflict' | 'error';

const isAnswered = (v: string | undefined): boolean => !!(v && v.trim() !== '');
const revealedMap = (uids: string[] | undefined): Record<string, boolean> => {
  const out: Record<string, boolean> = {};
  for (const u of uids || []) out[u] = true;
  return out;
};

interface Props {
  onClose: () => void;
  /** 从错题本重做进入时，直接打开该会话（GET /api/practice/sessions/:id） */
  initialSessionId?: number | null;
  /** 由错题本打开：返回按钮回错题本（交卷后也回错题本刷新「已掌握」） */
  fromWrongBook?: boolean;
}

export default function PracticeView({ onClose, initialSessionId = null, fromWrongBook = false }: Props) {
  const setToast = useWV((s) => s.setToast);
  const loadStats = useWV((s) => s.loadStats);

  const [phase, setPhase] = useState<Phase>(initialSessionId != null ? 'loading' : 'library');
  const [fatal, setFatal] = useState('');

  // 试卷库 + 历史
  const [papers, setPapers] = useState<ExamPaper[] | null>(null);
  const [papersLoading, setPapersLoading] = useState(false);
  const [papersError, setPapersError] = useState('');
  const [history, setHistory] = useState<PracticeHistoryItem[] | null>(null);
  const [historyError, setHistoryError] = useState('');
  const [starting, setStarting] = useState<string | null>(null);

  // 会话
  const [view, setView] = useState<PracticeSessionView | null>(null);
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [revealed, setRevealed] = useState<Record<string, boolean>>({});
  const [revealData, setRevealData] = useState<Record<string, RevealData>>({});
  const [revealLoading, setRevealLoading] = useState<string | null>(null);
  const [currentUid, setCurrentUid] = useState<string | null>(null);
  const [tab, setTab] = useState('');
  const [seconds, setSeconds] = useState(0);
  const [saveState, setSaveState] = useState<SaveState>('idle');
  const [saveMsg, setSaveMsg] = useState('');
  /** 409 冲突提示单独存放：成功保存后清空，避免被「未保存」状态覆盖 */
  const [conflictMsg, setConflictMsg] = useState('');
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState('');
  const [result, setResult] = useState<PracticeResult | null>(null);
  const [retrying, setRetrying] = useState(false);
  /** 本卷划词（M3）：进入会话时从 GET /api/marks 拉取并按 paper_key 过滤 */
  const [marks, setMarks] = useState<TextMark[]>([]);

  // 自动保存需要用 ref 拿到「最新值」，避免 800ms 防抖闭包读到旧答案
  const sidRef = useRef<number | null>(null);
  const answersRef = useRef<Record<string, string>>({});
  const currentUidRef = useRef<string | null>(null);
  const secondsRef = useRef(0);
  const revisionRef = useRef(1);
  const phaseRef = useRef<Phase>('library');
  const tabTimer = useRef<number | null>(null);
  /** 刚进入会话时服务端状态就是最新的，跳过首次自动保存（避免凭空多一次 PUT） */
  const skipAutoSaveRef = useRef(false);
  /** 已交卷 / 已显式保存后再卸载时不再补发 keepalive PUT */
  const noFlushRef = useRef(false);

  useEffect(() => {
    phaseRef.current = phase;
  }, [phase]);
  useEffect(() => {
    answersRef.current = answers;
  }, [answers]);
  useEffect(() => {
    currentUidRef.current = currentUid;
  }, [currentUid]);
  useEffect(() => {
    secondsRef.current = seconds;
  }, [seconds]);

  // ------------------------------------------------------------ 试卷库
  const loadHistory = useCallback(async () => {
    try {
      const h = await api.practiceHistory(10);
      setHistory(h.history || []);
      setHistoryError('');
    } catch (e) {
      setHistoryError('历史读取失败：' + errText(e));
      setHistory([]);
    }
  }, []);

  const loadLibrary = useCallback(async () => {
    setPapersLoading(true);
    setPapersError('');
    try {
      const r = await api.examPapers();
      setPapers(r.papers || []);
    } catch (e) {
      setPapersError(errText(e));
    } finally {
      setPapersLoading(false);
    }
    void loadHistory();
  }, [loadHistory]);

  /** 拉取划词列表，只保留本卷（GET /api/marks 不支持按卷过滤，返回最多 500 条） */
  const loadMarks = useCallback(async (paperKey: string) => {
    try {
      const r = await api.marksList(500);
      setMarks((r.marks || []).filter((m) => m.paper_key === paperKey));
    } catch {
      // 划词是增强功能：失败不阻塞刷题，只清空高亮
      setMarks([]);
    }
  }, []);

  useEffect(() => {
    if (initialSessionId == null) void loadLibrary();
  }, [loadLibrary, initialSessionId]);

  // ------------------------------------------------------------ 会话装载
  const enterView = useCallback((v: PracticeSessionView, resumedNote?: string) => {
    sidRef.current = v.session.id;
    revisionRef.current = v.session.state_revision || 1;
    answersRef.current = v.session.answers || {};
    const cur = v.session.current_uid && v.questions.some((q) => q.uid === v.session.current_uid)
      ? v.session.current_uid
      : (v.questions[0] ? v.questions[0].uid : null);
    setView(v);
    setAnswers(v.session.answers || {});
    setRevealed(revealedMap(v.session.revealed_uids));
    setRevealData({});
    setSeconds(v.session.elapsed_sec || 0);
    setCurrentUid(cur);
    setTab(cur ? (v.questions.find((q) => q.uid === cur)?.section || v.sections[0]?.section || '') : (v.sections[0]?.section || ''));
    setSaveState('idle');
    setSaveMsg('');
    setConflictMsg('');
    setSubmitError('');
    setConfirmOpen(false);
    setFatal('');
    setResult(null);
    setPhase('session');
    skipAutoSaveRef.current = true;
    noFlushRef.current = false;
    void loadMarks(v.paper.paper_key);
    if (resumedNote) setToast(resumedNote);
  }, [loadMarks, setToast]);

  const startPaper = useCallback(async (paperKey: string) => {
    setStarting(paperKey);
    try {
      const created = await api.practiceCreate(paperKey, 'full');
      const v = await api.practiceSession(created.session_id);
      enterView(v, created.resumed ? '已恢复该套卷未完成的会话：答案/当前题/用时已还原' : undefined);
      if (!created.resumed) setToast('已建立新会话：' + paperTitle(v.paper));
    } catch (e) {
      setFatal(errText(e));
      setPhase('error');
    } finally {
      setStarting(null);
    }
  }, [enterView, setToast]);

  const openHistory = useCallback(async (id: number) => {
    setStarting('history-' + id);
    try {
      const v = await api.practiceSession(id);
      enterView(v);
      if (v.session.submitted_at) {
        const r = await api.practiceResult(id);
        setResult(r);
        setPhase('result');
      }
    } catch (e) {
      setFatal(errText(e));
      setPhase('error');
    } finally {
      setStarting(null);
    }
  }, [enterView]);

  // 从错题本打开指定会话：不建新会话，直接 GET /api/practice/sessions/:id 进入
  useEffect(() => {
    if (initialSessionId == null) return;
    void openHistory(initialSessionId);
  }, [initialSessionId, openHistory]);

  // ------------------------------------------------------------ 划词（M3）
  const onMarkCreated = useCallback((m: TextMark) => {
    setMarks((prev) => (prev.some((x) => x.id === m.id) ? prev : prev.concat([m])));
  }, []);
  const onMarkClick = useCallback((m: TextMark) => {
    setToast(
      '生词划词：「' + m.text + '」' +
        (m.word_lemma ? '（词库：' + m.word_lemma + '）' : '（待收录：词库无此词）') +
        ' · 可在「错题本 → 划词」里加入复习或删除',
    );
  }, [setToast]);
  const onMarkMessage = useCallback((msg: string) => setToast(msg), [setToast]);

  // ------------------------------------------------------------ 自动保存 / 冲突
  const resyncFromServer = useCallback(async (msg: string) => {
    const sid = sidRef.current;
    if (sid == null) return;
    try {
      const v = await api.practiceSession(sid);
      revisionRef.current = v.session.state_revision || 1;
      const serverAnswers = v.session.answers || {};
      // 服务端答案与本地一致时不再 setAnswers：避免无意义的「未保存」闪动，也保住冲突提示
      if (JSON.stringify(serverAnswers) !== JSON.stringify(answersRef.current)) {
        answersRef.current = serverAnswers;
        setAnswers(serverAnswers);
      }
      setView(v);
      setRevealed(revealedMap(v.session.revealed_uids));
      setSeconds(v.session.elapsed_sec || 0);
      setCurrentUid(v.session.current_uid);
      setSaveState('conflict');
      setSaveMsg('以服务端为准');
      setConflictMsg(msg);
      setToast(msg);
      if (v.session.submitted_at) {
        const r = await api.practiceResult(sid);
        setResult(r);
        setPhase('result');
        void loadHistory();
      }
    } catch (e) {
      setSaveState('error');
      setSaveMsg('恢复服务端状态失败：' + errText(e));
    }
  }, [loadHistory, setToast]);

  const doSave = useCallback(async (): Promise<boolean> => {
    const sid = sidRef.current;
    if (sid == null || phaseRef.current !== 'session') return true;
    if (tabTimer.current != null) {
      window.clearTimeout(tabTimer.current);
      tabTimer.current = null;
    }
    setSaveState('saving');
    setSaveMsg('保存中…');
    try {
      const r = await api.practiceSave(sid, {
        answers: answersRef.current,
        current_uid: currentUidRef.current,
        elapsed_sec: Math.max(0, Math.round(secondsRef.current)),
        state_revision: revisionRef.current,
      });
      revisionRef.current = r.state_revision;
      setSaveState('saved');
      setSaveMsg('已保存 ' + new Date().toLocaleTimeString('zh-CN', { hour12: false }));
      setConflictMsg('');
      return true;
    } catch (e) {
      if (e instanceof HttpError && e.status === 409) {
        await resyncFromServer('已在别处更新：已按服务端保存的状态恢复，请重新确认答案');
        return false;
      }
      setSaveState('error');
      setSaveMsg('保存失败：' + errText(e));
      return false;
    }
  }, [resyncFromServer]);

  // 答题/切题后 800ms 防抖保存
  useEffect(() => {
    if (phase !== 'session') return;
    if (skipAutoSaveRef.current) {
      skipAutoSaveRef.current = false;
      setSaveState('idle');
      setSaveMsg('自动保存就绪（800ms 防抖）');
      return;
    }
    setSaveState('dirty');
    setSaveMsg('未保存（800ms 防抖）');
    if (tabTimer.current != null) window.clearTimeout(tabTimer.current);
    tabTimer.current = window.setTimeout(() => {
      tabTimer.current = null;
      void doSave();
    }, 800);
    return () => {
      if (tabTimer.current != null) {
        window.clearTimeout(tabTimer.current);
        tabTimer.current = null;
      }
    };
  }, [answers, currentUid, phase, doSave]);

  // 关闭/切后台时用 keepalive 直接 PUT（与后端 PUT 兼容）
  useEffect(() => {
    if (phase !== 'session') return;
    const flush = () => {
      const sid = sidRef.current;
      if (sid == null) return;
      try {
        const body = JSON.stringify({
          answers: answersRef.current,
          current_uid: currentUidRef.current,
          elapsed_sec: Math.max(0, Math.round(secondsRef.current)),
        });
        void fetch('/api/practice/sessions/' + sid, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body,
          keepalive: true,
        });
      } catch {
        /* 页面卸载阶段尽力而为 */
      }
    };
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') flush();
    };
    window.addEventListener('beforeunload', flush);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('beforeunload', flush);
      document.removeEventListener('visibilitychange', onVisibility);
      // SPA 内切走视图时组件卸载（不触发 beforeunload）：补发一次 keepalive PUT，避免丢最后 800ms 内的作答
      if (!noFlushRef.current) flush();
    };
  }, [phase]);

  // 本地计时：只在答题阶段累计
  useEffect(() => {
    if (phase !== 'session') return;
    const timer = window.setInterval(() => {
      setSeconds((prev) => {
        const next = prev + 1;
        secondsRef.current = next;
        return next;
      });
    }, 1000);
    return () => window.clearInterval(timer);
  }, [phase]);

  // ------------------------------------------------------------ 作答/揭示
  const onAnswer = useCallback((uid: string, value: string) => {
    setAnswers((prev) => ({ ...prev, [uid]: value }));
    setCurrentUid(uid);
  }, []);

  const onReveal = useCallback(async (uid: string) => {
    const sid = sidRef.current;
    if (sid == null) return;
    setRevealLoading(uid);
    try {
      const d = await api.practiceReveal(sid, uid);
      setRevealData((prev) => ({ ...prev, [uid]: d }));
      setRevealed((prev) => ({ ...prev, [uid]: true }));
    } catch (e) {
      setToast('获取答案/解析失败：' + errText(e));
    } finally {
      setRevealLoading(null);
    }
  }, [setToast]);

  // ------------------------------------------------------------ 交卷
  const doSubmit = useCallback(async () => {
    const sid = sidRef.current;
    if (sid == null) return;
    setConfirmOpen(false);
    setSubmitting(true);
    setSubmitError('');
    try {
      await doSave(); // 先把用时与最后答案落盘
      const sub = await api.practiceSubmit(sid);
      let final: PracticeResult;
      try {
        final = await api.practiceResult(sid);
      } catch {
        final = sub;
      }
      setResult(final);
      noFlushRef.current = true;
      setPhase('result');
      setToast('已交卷：对 ' + sub.correct + ' · 错 ' + sub.wrong + ' · 未答 ' + sub.unanswered);
      void loadHistory();
      void loadStats();
    } catch (e) {
      setSubmitError(errText(e));
      setToast('交卷失败：' + errText(e));
      setConfirmOpen(true);
    } finally {
      setSubmitting(false);
    }
  }, [doSave, loadHistory, loadStats, setToast]);

  const backToLibrary = useCallback(() => {
    if (phaseRef.current === 'session') void doSave();
    setConfirmOpen(false);
    setResult(null);
    setView(null);
    setPhase('library');
    setSaveState('idle');
    setSaveMsg('');
    setConflictMsg('');
    void loadHistory();
  }, [doSave, loadHistory]);

  const retryPaper = useCallback(async () => {
    const paperKey = view ? view.paper.paper_key : '';
    if (!paperKey) return;
    setRetrying(true);
    try {
      await startPaper(paperKey);
    } finally {
      setRetrying(false);
    }
  }, [startPaper, view]);

  // 重做会话的「再练一次」：用同一个 uid scope 再建一个 wrong_redo 会话（后端不复用已交卷会话）
  const retryRedo = useCallback(async () => {
    if (!view) return;
    const uids = view.questions.map((q) => q.uid);
    if (!uids.length) return;
    setRetrying(true);
    try {
      const created = await api.practiceRedo(view.paper.paper_key, uids, 'wrong_redo');
      const v = await api.practiceSession(created.session_id);
      enterView(v, created.resumed ? '已恢复同范围的重做会话' : '已新建重做会话（同范围）');
    } catch (e) {
      setToast('再练一次失败：' + errText(e));
    } finally {
      setRetrying(false);
    }
  }, [enterView, setToast, view]);

  // ------------------------------------------------------------ 派生数据
  const questions = view ? view.questions : [];
  const sections = view ? view.sections : [];
  const sectionKeys = useMemo(() => {
    const present = new Set(questions.map((q) => q.section));
    const list = sections.filter((s) => present.has(s.section)).map((s) => s.section);
    for (const q of questions) if (!list.includes(q.section)) list.push(q.section);
    return list;
  }, [questions, sections]);
  const activeSection = tab && sectionKeys.includes(tab) ? tab : (sectionKeys[0] || '');
  const sectionQuestions = useMemo(
    () => questions.filter((q) => q.section === activeSection),
    [questions, activeSection],
  );
  const sectionMaterial = useMemo(
    () => sections.find((s) => s.section === activeSection) || null,
    [sections, activeSection],
  );
  const matchingLabels = useMemo(() => {
    const paras = sectionMaterial ? sectionMaterial.content.paragraphs : undefined;
    return Array.isArray(paras) ? paras.map((p) => p.label) : [];
  }, [sectionMaterial]);
  const answeredTotal = questions.filter((q) => isAnswered(answers[q.uid])).length;

  const switchTab = useCallback((sec: string) => {
    setTab(sec);
    const list = questions.filter((q) => q.section === sec);
    if (!list.some((q) => q.uid === currentUidRef.current)) {
      const first = list.find((q) => !isAnswered(answersRef.current[q.uid])) || list[0];
      setCurrentUid(first ? first.uid : null);
    }
  }, [questions]);

  // ------------------------------------------------------------ 渲染
  if (phase === 'loading') {
    return (
      <div className="overlay" data-testid="practice-loading">
        <div className="panel review-panel">
          <div className="panel-body">
            <div className="loading-line">正在打开错题重做会话 #{initialSessionId} …</div>
            <div className="row">
              <button className="btn" onClick={onClose}>
                {fromWrongBook ? '返回错题本' : '返回星空'}
              </button>
            </div>
          </div>
        </div>
      </div>
    );
  }

  if (phase === 'library') {
    return (
      <PaperLibrary
        papers={papers}
        loading={papersLoading}
        error={papersError}
        history={history}
        historyError={historyError}
        starting={starting}
        onStart={(key) => void startPaper(key)}
        onOpenHistory={(id) => void openHistory(id)}
        onReload={() => void loadLibrary()}
        onClose={onClose}
      />
    );
  }

  if (phase === 'error' || !view) {
    return (
      <div className="overlay" data-testid="practice-error">
        <div className="panel review-panel">
          <div className="panel-head">
            <div>
              <b>刷题</b>
              <span className="panel-sub">会话建立失败</span>
            </div>
            <div className="panel-actions">
              <button className="btn btn-sm" onClick={onClose}>返回星空</button>
            </div>
          </div>
          <div className="panel-body">
            <div className="err-box">
              <b>{fatal || '无法进入练习'}</b>
              <p>刷题需要后端、用户库（practice_* 迁移）与题库 data/exam.db 都就绪。</p>
              <div className="row">
                <button className="btn" onClick={() => { setPhase('library'); if (!papers) void loadLibrary(); }}>
                  返回试卷库
                </button>
                <button className="btn primary" onClick={() => void loadLibrary()}>重试</button>
              </div>
            </div>
          </div>
        </div>
      </div>
    );
  }

  if (phase === 'result' && result) {
    return (
      <ResultView
        view={view}
        result={result}
        elapsedSec={view.session.elapsed_sec || seconds}
        onRetry={() => void (view.session.mode === 'wrong' ? retryRedo() : retryPaper())}
        onLibrary={fromWrongBook ? onClose : backToLibrary}
        onSky={onClose}
        retrying={retrying}
      />
    );
  }

  const saveCls = 'save-state ' + saveState;
  return (
    <>
      <div
        className="overlay"
        data-testid="practice-view"
        data-session-id={view.session.id}
        data-session-mode={view.session.mode}
        data-from-wrongbook={fromWrongBook ? '1' : '0'}
      >
        <div className="panel practice-panel session-panel">
          <div className="panel-head practice-head">
            <div className="ph-left">
              <button
                className="btn btn-sm"
                data-testid="practice-back"
                onClick={fromWrongBook ? onClose : backToLibrary}
              >
                {fromWrongBook ? '← 错题本' : '← 试卷库'}
              </button>
              <div className="ph-title">
                <b>{paperTitle(view.paper)}</b>
                <span className="panel-sub">
                  {view.paper.paper_key} · 整卷 {questions.length} 题 · {sectionKeys.length} 个题型
                </span>
              </div>
            </div>
            <div className="panel-actions ph-right">
              <span className="timer" data-testid="timer">⏱ {fmtClock(seconds)}</span>
              <span className={saveCls} data-testid="save-state">{saveMsg || '自动保存就绪'}</span>
              {conflictMsg ? <span className="conflict-msg" data-testid="conflict-msg">⚠ {conflictMsg}</span> : null}
              <span className="answered-all" data-testid="session-progress">
                已答 {answeredTotal}/{questions.length}
              </span>
              <button
                className="btn primary btn-sm"
                data-testid="submit-btn"
                disabled={submitting}
                onClick={() => {
                  setSubmitError('');
                  setConfirmOpen(true);
                }}
              >
                {submitting ? '交卷中…' : '交卷'}
              </button>
            </div>
          </div>

          <div className="ptabs" data-testid="section-tabs">
            {sectionKeys.map((sec) => {
              const list = questions.filter((q) => q.section === sec);
              const n = list.filter((q) => isAnswered(answers[q.uid])).length;
              return (
                <button
                  key={sec}
                  className={'ptab' + (sec === activeSection ? ' active' : '')}
                  data-tab={sec}
                  onClick={() => switchTab(sec)}
                >
                  {sectionZh(sec)} <em>{n}/{list.length}</em>
                </button>
              );
            })}
          </div>

          <div className="practice-main">
            <PracticeMaterial
              paper={view.paper}
              section={sectionMaterial}
              sections={sections}
              questions={sectionQuestions}
              answers={answers}
              currentUid={currentUid}
              audioUrl={api.examAudioUrl(view.paper.paper_key)}
              marks={marks}
              onSelectQuestion={(uid) => setCurrentUid(uid)}
              onPickChoice={onAnswer}
              onMarkCreated={onMarkCreated}
              onMarkClick={onMarkClick}
              onMarkMessage={onMarkMessage}
            />
            <PracticeQuestions
              section={activeSection}
              questions={sectionQuestions}
              answers={answers}
              currentUid={currentUid}
              revealed={revealed}
              revealData={revealData}
              revealLoading={revealLoading}
              matchingLabels={matchingLabels}
              onSelect={(uid) => setCurrentUid(uid)}
              onAnswer={onAnswer}
              onReveal={(uid) => void onReveal(uid)}
            />
          </div>
        </div>
      </div>

      {confirmOpen ? (
        <div className="modal-overlay" data-testid="submit-confirm-overlay">
          <div className="modal">
            <h3>确认交卷？</h3>
            <p className="modal-line" data-testid="submit-confirm-counts">
              已答 <b>{answeredTotal}</b>/{questions.length} 题 · 未答 <b>{questions.length - answeredTotal}</b> 题 · 用时{' '}
              <b>{fmtClock(seconds)}</b>
            </p>
            <p className="hint-line">
              交卷后只判客观题（写作/翻译不评分），答案将不能再修改；看过的答案不会因此算掌握。
            </p>
            {submitError ? <p className="hint-line">上次交卷失败：{submitError}</p> : null}
            <div className="row">
              <button className="btn" onClick={() => setConfirmOpen(false)} disabled={submitting}>继续检查</button>
              <button
                className="btn primary"
                data-testid="submit-confirm"
                disabled={submitting}
                onClick={() => void doSubmit()}
              >
                {submitting ? '交卷中…' : '确认交卷'}
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </>
  );
}
