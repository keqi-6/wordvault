// 复习闭环：一批 20 词，每个词 2-3 题（题序由后端按「错误类型补救 + level 基础池」决定）。
// 同一个词的 2-3 题全部答完后只调用一次 POST /api/review/round 结算：一轮最多升/降一级。
// 旧实现是逐题 POST /api/review/submit，同一词 3 题全对会连升 3 级（L0→L3），已废弃该路径。
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, errText } from '../api';
import { errZh, itemZh } from '../lib/format';
import { speak } from '../lib/speech';
import { useWV } from '../store';
import type { QuizItem, QueueWord, ReviewHint, ReviewQueue } from '../types';

// 后端已按「错误类型补救优先 + level 基础池」排好题序，前端只取前 3 题，不再重排
// （重排会把「上一轮拼错 → 下一轮首题拼写」的补救顺序打乱）。
function pickItems(items: QuizItem[]): QuizItem[] {
  return items.slice(0, 3);
}

/** 关系提示的中文标签：morphology=同源，semantic 按 kind 区分近义/反义 */
function hintLabel(h: ReviewHint): string {
  if (h.layer === 'morphology') return '同源';
  if (h.kind === 'antonym') return '反义';
  return '近义';
}

interface Feedback {
  correct: boolean;
  answer: string;
}

interface RoundAnswer {
  item_type: string;
  correct: boolean;
  hinted: boolean;
  elapsed_ms: number;
}

interface RoundResult {
  ok: boolean;
  word_id: number;
  levelBefore: number;
  levelAfter: number;
  correctCount: number;
  total: number;
  hinted: boolean;
  streak: number;
  strength: number;
  due_at: string;
  errorTypes: string[];
  /** M4：仅本轮答错的题型有提示；全对 / 无关系时为 [] */
  hints: ReviewHint[];
}

// api.ts 不在本次允许修改的文件内：这里直接调 /api/review/round，错误处理与 api.ts 的 req 一致。
async function postRound(body: { word_id: number; answers: RoundAnswer[] }): Promise<RoundResult> {
  let res: Response;
  try {
    res = await fetch('/api/review/round', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  } catch {
    throw new Error('无法连接到后端（POST /api/review/round）');
  }
  if (!res.ok) {
    let msg = res.status + ' ' + res.statusText;
    try {
      const j = (await res.json()) as { error?: string };
      if (j && j.error) msg = j.error;
    } catch {
      /* 非 JSON 错误体，沿用状态码文本 */
    }
    throw new Error('接口错误 ' + res.status + '：' + msg);
  }
  return (await res.json()) as RoundResult;
}

export default function ReviewView({ onClose }: { onClose: () => void }) {
  const [queue, setQueue] = useState<ReviewQueue | null>(null);
  const [phase, setPhase] = useState<'loading' | 'error' | 'quiz' | 'batchDone'>('loading');
  const [error, setError] = useState('');
  const [wi, setWi] = useState(0);
  const [qi, setQi] = useState(0);
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  const [choice, setChoice] = useState<string | null>(null);
  const [typed, setTyped] = useState('');
  const [hinted, setHinted] = useState(false);
  const [settling, setSettling] = useState(false);
  const [roundResult, setRoundResult] = useState<RoundResult | null>(null);
  const [roundError, setRoundError] = useState('');
  const [tally, setTally] = useState({ n: 0, ok: 0 });
  const [remaining, setRemaining] = useState<number | null>(null);
  const startedAt = useRef(Date.now());
  const inputRef = useRef<HTMLInputElement | null>(null);
  // 一个词的作答先攒在本地，全部答完再一次性提交 /api/review/round
  const answersRef = useRef<RoundAnswer[]>([]);

  const resetAnswer = useCallback(() => {
    setFeedback(null);
    setChoice(null);
    setTyped('');
    setHinted(false);
    startedAt.current = Date.now();
  }, []);

  const resetWord = useCallback(() => {
    answersRef.current = [];
    setRoundResult(null);
    setRoundError('');
    resetAnswer();
  }, [resetAnswer]);

  const load = useCallback(async () => {
    setPhase('loading');
    setError('');
    setFeedback(null);
    setRoundResult(null);
    setRoundError('');
    setTally({ n: 0, ok: 0 });
    answersRef.current = [];
    try {
      const q = await api.reviewQueue(20);
      // 防御：后端每个到期词都应有题；万一某词 0 题，直接过滤掉，避免面板空白卡死
      const words = q.words.filter((w) => pickItems(w.items).length > 0);
      setQueue({ ...q, words, batchSize: words.length });
      setWi(0);
      setQi(0);
      resetAnswer();
      setPhase('quiz');
    } catch (e) {
      setError(errText(e));
      setPhase('error');
    }
  }, [resetAnswer]);

  useEffect(() => {
    void load();
  }, [load]);

  const words = queue ? queue.words : [];
  const word = words[wi];
  const items = useMemo(() => (word ? pickItems(word.items) : []), [word]);
  const item: QuizItem | undefined = items[qi];
  const isLast = !!item && qi + 1 >= items.length;

  // 听音题：进入题目自动朗读（listening 数据本轮后端不抽，保留兼容）
  useEffect(() => {
    if (item && item.item_type === 'listening') speak(item.prompt);
  }, [item]);

  useEffect(() => {
    if (item && item.item_type === 'spelling' && !feedback) inputRef.current?.focus();
  }, [item, feedback]);

  // 一轮结算：一个词的全部题目答完后只调一次；失败时保留本地答案，可重试
  const settleRound = useCallback(
    async (target: QueueWord, answers: RoundAnswer[]) => {
      setSettling(true);
      setRoundError('');
      try {
        const r = await postRound({ word_id: target.id, answers });
        setRoundResult(r);
        // 即时把新强度写回星空；同时更新本地队列里的这个词，供后续展示
        useWV.getState().patchStrength(target.id, r.strength, r.levelAfter);
        // M4：due 也一起回写星空（不重新拉整图），这样「到期」标记在复习后马上准确
        if (r.due_at) useWV.getState().patchDue(target.id, r.due_at);
        setQueue((q) =>
          q ? { ...q, words: q.words.map((x, i) => (i === wi ? { ...x, strength: r.strength, level: r.levelAfter } : x)) } : q,
        );
        void useWV.getState().loadStats();
      } catch (e) {
        setRoundError(errText(e));
      } finally {
        setSettling(false);
      }
    },
    [wi],
  );

  const answer = useCallback(
    (correct: boolean) => {
      if (!item || !word || feedback || settling) return;
      const elapsed = Date.now() - startedAt.current;
      setFeedback({ correct, answer: item.answer });
      setTally((t) => ({ n: t.n + 1, ok: t.ok + (correct ? 1 : 0) }));
      answersRef.current = answersRef.current.concat([
        { item_type: item.item_type, correct, hinted, elapsed_ms: elapsed },
      ]);
      // 最后一题答完 → 这一轮结束，提交结算（前面各题都只在本地记录）
      if (qi + 1 >= items.length) void settleRound(word, answersRef.current);
    },
    [item, word, feedback, settling, hinted, qi, items.length, settleRound],
  );

  const retrySettle = useCallback(() => {
    if (word) void settleRound(word, answersRef.current);
  }, [word, settleRound]);

  const next = useCallback(() => {
    if (!word) return;
    if (qi + 1 < items.length) {
      setQi(qi + 1);
      resetAnswer();
      return;
    }
    if (roundError) return; // 结算没成功时只能「重试结算」，不能把这一轮当成已提交
    if (settling || !roundResult) return;
    let nwi = wi + 1;
    while (nwi < words.length && pickItems(words[nwi].items).length === 0) nwi += 1;
    if (nwi < words.length) {
      setWi(nwi);
      setQi(0);
      resetWord();
      return;
    }
    setPhase('batchDone');
    setRemaining(null);
    void (async () => {
      try {
        const q = await api.reviewQueue(1);
        setRemaining(q.dueTotal);
      } catch {
        setRemaining(0);
      }
      void useWV.getState().loadStats();
    })();
  }, [word, words, wi, qi, items.length, roundResult, roundError, settling, resetAnswer, resetWord]);

  // 键盘：答完后回车/空格进入下一题；结算失败时回车重试结算
  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      if (!feedback) return;
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        if (roundError) void retrySettle();
        else next();
      }
    };
    window.addEventListener('keydown', h);
    return () => window.removeEventListener('keydown', h);
  }, [feedback, roundError, retrySettle, next]);

  const isSpelling = !!item && (item.options.length === 0 || item.item_type === 'spelling');
  const isListening = !!item && item.item_type === 'listening';
  const totalQ = words.length;
  const progress = totalQ ? ((wi + (feedback ? 1 : 0)) / totalQ) * 100 : 0;
  const shownStrength = roundResult ? roundResult.strength : word ? word.strength : 0;
  const shownLevel = roundResult ? roundResult.levelAfter : word ? word.level : 0;

  // ---- M4 解析与关系提示 ----
  // 解析：每个 item 自带 explanation（服务端动态生成；无 morphemes/relations 时为空串）。
  // 关系提示：优先用 round 响应的 hints（只在本轮有错题时给出，带 error_type）；
  // 本轮还没结算时，先用该 item 自带的 relations 预览（同一套服务端数据，不编造）。
  const explanation = item && item.explanation ? item.explanation.trim() : '';
  const roundHints: ReviewHint[] = feedback && !feedback.correct && roundResult ? roundResult.hints || [] : [];
  const itemHints: ReviewHint[] = feedback && !feedback.correct && !roundHints.length && item && item.relations ? item.relations : [];
  const hints = roundHints.length ? roundHints : itemHints;
  const hintsFromRound = roundHints.length > 0;
  // 点关系提示 → 回星空并定位到该词（复用 store.select 的统一入口；目标词不在布局里时由 store 给提示）
  const openHint = useCallback((lemma: string) => {
    const st = useWV.getState();
    st.setView('sky');
    st.setToast('已在星空定位关系词「' + lemma + '」');
    st.select(lemma, true);
  }, []);

  return (
    <div className="overlay">
      <div className="panel review-panel">
        <div className="panel-head">
          <div>
            <b>复习</b>
            <span className="panel-sub">
              第 {Math.min(wi + 1, Math.max(totalQ, 1))}/{totalQ} 个词 · 本批已答 {tally.n} 题 · 正确 {tally.ok} · 每个词一轮结算
            </span>
          </div>
          <div className="panel-actions">
            <button className="btn btn-sm" onClick={() => void load()}>重新取题</button>
            <button className="btn btn-sm" onClick={onClose}>返回星空</button>
          </div>
        </div>

        <div className="progress"><i style={{ width: progress + '%' }} /></div>

        {phase === 'loading' ? <div className="panel-body">正在读取复习队列…</div> : null}

        {phase === 'error' ? (
          <div className="panel-body">
            <div className="err-box">
              <b>{error}</b>
              <p>复习队列来自 GET /api/review/queue，需要后端与数据库就绪。</p>
              <button className="btn" onClick={() => void load()}>重试</button>
            </div>
          </div>
        ) : null}

        {phase === 'quiz' && totalQ === 0 ? (
          <div className="panel-body">
            <div className="err-box">
              <b>本批没有到期的单词</b>
              <p>dueTotal = {queue ? queue.dueTotal : 0}。可以先做一次「初始自评」，或明天再来。</p>
              <button className="btn" onClick={onClose}>返回星空</button>
            </div>
          </div>
        ) : null}

        {phase === 'quiz' && word && item ? (
          <div className="panel-body quiz">
            <div className="quiz-word-line">
              <span className="quiz-major">{word.scenario_major || '未分类'}{word.scenario_minor ? ' / ' + word.scenario_minor : ''}</span>
              <span className="quiz-type">{itemZh(item.item_type)}</span>
              <span className="quiz-idx">第 {qi + 1}/{items.length} 题</span>
              <span className="quiz-strength">强度 {shownStrength.toFixed(2)} · L{shownLevel}</span>
            </div>

            {isListening ? (
              <div className="quiz-prompt listen">
                <button className="btn" onClick={() => speak(item.prompt)}>🔊 再播一次</button>
                <div className="quiz-hint">听发音，选出正确的单词</div>
              </div>
            ) : (
              <div className="quiz-prompt">
                {item.item_type === 'spelling' ? <div className="quiz-hint">看释义，拼出单词</div> : null}
                <div className="quiz-text">{item.prompt}</div>
              </div>
            )}

            {!isSpelling ? (
              <div className="options">
                {item.options.map((opt) => {
                  let cls = 'option';
                  if (feedback) {
                    if (opt === item.answer) cls += ' correct';
                    else if (opt === choice) cls += ' wrong';
                    else cls += ' dim';
                  }
                  return (
                    <button
                      key={opt}
                      className={cls}
                      disabled={!!feedback || settling}
                      onClick={() => {
                        setChoice(opt);
                        answer(opt === item.answer);
                      }}
                    >
                      {opt}
                    </button>
                  );
                })}
              </div>
            ) : (
              <form
                className="spell-row"
                onSubmit={(e) => {
                  e.preventDefault();
                  if (!feedback && typed.trim()) {
                    answer(typed.trim().toLowerCase() === item.answer.trim().toLowerCase());
                  }
                }}
              >
                <input
                  ref={inputRef}
                  className="spell-input"
                  value={typed}
                  placeholder="输入英文单词后回车"
                  autoComplete="off"
                  autoCapitalize="off"
                  autoCorrect="off"
                  spellCheck={false}
                  disabled={!!feedback}
                  onChange={(e) => setTyped(e.target.value)}
                />
                <button className="btn" type="button" disabled={!!feedback} onClick={() => setHinted(true)}>
                  提示（音标）
                </button>
                <button className="btn primary" type="submit" disabled={!!feedback || !typed.trim()}>
                  提交
                </button>
              </form>
            )}

            {isSpelling && hinted && !feedback ? (
              <div className="hint-line">音标：{item.source_ref || '（该词无音标数据）'}　（本次记为「使用提示」，本轮不升级）</div>
            ) : null}

            {feedback ? (
              <div className={'verdict ' + (feedback.correct ? 'ok' : 'bad')}>
                <b>{feedback.correct ? '回答正确' : '回答错误'}</b>
                {!feedback.correct ? <span>　正确答案：<em>{feedback.answer}</em></span> : null}
                {isLast ? (
                  settling ? (
                    <span className="verdict-meta">本轮结算中…</span>
                  ) : roundError ? (
                    <span className="verdict-meta">结算失败：{roundError}</span>
                  ) : roundResult ? (
                    <span className="verdict-meta">
                      本轮 {roundResult.correctCount}/{roundResult.total} 对 · 强度 {roundResult.strength.toFixed(2)} · L
                      {roundResult.levelBefore}→L{roundResult.levelAfter}
                      {roundResult.hinted ? ' · 用过提示/看过答案，本轮不升级' : ''}
                      {roundResult.errorTypes.length
                        ? ' · 错误类型 ' + roundResult.errorTypes.map(errZh).join('、')
                        : ''}
                    </span>
                  ) : (
                    <span className="verdict-meta">正在结算本轮…</span>
                  )
                ) : (
                  <span className="verdict-meta">已记录，这个词答完后统一结算一轮</span>
                )}
                {word.examples && word.examples.length > 0 ? (
                  <div className="verdict-example">
                    <div className="ex-en">{word.examples[0].en}</div>
                    {word.examples[0].zh ? <div className="ex-zh">{word.examples[0].zh}</div> : null}
                  </div>
                ) : null}
                {/* M4：解析（服务端动态生成；无数据时明确写「暂无解析」，不编造） */}
                <div className="review-explain" data-testid="review-explanation" data-has-explanation={explanation ? '1' : '0'}>
                  <b>解析：</b>
                  <span className="review-explain-text">{explanation || '暂无解析'}</span>
                </div>
                {hints.length ? (
                  <div
                    className="review-hints"
                    data-testid="review-hints"
                    data-source={hintsFromRound ? 'round' : 'item'}
                    data-count={hints.length}
                  >
                    <b>关系提示：</b>
                    <div className="chips">
                      {hints.map((h, i) => (
                        <button
                          key={h.layer + h.lemma + i}
                          className={'chip rel ' + h.layer + ' ' + h.kind}
                          data-testid="review-hint-chip"
                          data-layer={h.layer}
                          title={
                            hintLabel(h) + ' ' + h.lemma + '（' + h.translation + '）' +
                            (h.error_type ? ' · 对应错题类型 ' + errZh(h.error_type) : '') +
                            ' · 点击在星空定位'
                          }
                          onClick={() => openHint(h.lemma)}
                        >
                          <span className="chip-lemma">{hintLabel(h)} {h.lemma}</span>
                          <span className="chip-zh">{h.translation}</span>
                        </button>
                      ))}
                    </div>
                  </div>
                ) : null}
                {isLast ? (
                  roundError ? (
                    <button className="btn primary" onClick={retrySettle}>重试结算</button>
                  ) : (
                    <button className="btn primary" disabled={settling || !roundResult} onClick={next}>
                      {wi + 1 < words.length ? '下一个词（回车）' : '完成本批（回车）'}
                    </button>
                  )
                ) : (
                  <button className="btn primary" onClick={next}>下一题（回车）</button>
                )}
              </div>
            ) : null}

            {item.source ? (
              <div className="quiz-source">
                题源：{item.source}
                {item.source_ref && item.item_type !== 'spelling' ? ' · ' + item.source_ref : ''}
              </div>
            ) : null}
          </div>
        ) : null}

        {phase === 'batchDone' ? (
          <div className="panel-body">
            <div className="done-box">
              <h3>本批完成</h3>
              <p>
                本批 {tally.n} 题，正确 {tally.ok} 题
                {tally.n ? '（正确率 ' + Math.round((tally.ok / tally.n) * 100) + '%）' : ''}。
              </p>
              <p>按词结算：全对升一级、错多于对退一级，用过提示/看过答案本轮不升级。</p>
              <p>
                {remaining === null ? '正在查询剩余到期数量…' : '还剩 ' + remaining + ' 个到期，继续吗？'}
              </p>
              <div className="row">
                <button className="btn primary" disabled={remaining === null} onClick={() => void load()}>
                  继续复习
                </button>
                <button className="btn" onClick={onClose}>返回星空</button>
              </div>
            </div>
          </div>
        ) : null}
      </div>
    </div>
  );
}
