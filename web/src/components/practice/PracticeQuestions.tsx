// 右侧题目区：答题卡 + 当前题作答。客观题（mcq/blank/match）点击即存；
// 写作/翻译用 textarea 存草稿、不判分；「看答案/解析」走 POST reveal。
import type { ExamQuestion, RevealData } from '../../types';
import { isObjectiveQType, ProvenanceLine, sectionZh } from './shared';

const QTYPE_ZH: Record<string, string> = {
  mcq: '单项选择',
  blank: '选词填空',
  match: '段落匹配',
  essay: '写作',
  translation: '翻译',
};

interface Props {
  section: string;
  questions: ExamQuestion[];
  answers: Record<string, string>;
  currentUid: string | null;
  /** 已看过答案的 uid（来自会话 revealed_uids，看答案不算掌握） */
  revealed: Record<string, boolean>;
  /** 本次页面里已取到的解析（刷新后为空，可重新点按钮获取） */
  revealData: Record<string, RevealData>;
  revealLoading: string | null;
  /** matching 的段落字母选项（来自材料 paragraphs） */
  matchingLabels: string[];
  onSelect: (uid: string) => void;
  onAnswer: (uid: string, value: string) => void;
  onReveal: (uid: string) => void;
}

function QuestionCard({
  section, question, answers, revealed, revealData, revealLoading, matchingLabels, onAnswer, onReveal,
}: {
  section: string;
  question: ExamQuestion;
  answers: Record<string, string>;
  revealed: Record<string, boolean>;
  revealData: Record<string, RevealData>;
  revealLoading: string | null;
  matchingLabels: string[];
  onAnswer: (uid: string, value: string) => void;
  onReveal: (uid: string) => void;
}) {
  const q = question;
  const own = answers[q.uid] || '';
  const isRevealed = !!revealed[q.uid];
  const rev = revealData[q.uid] || null;
  const objective = isObjectiveQType(q.qtype);
  const subjective = !objective;
  const qNo = q.q_no != null ? q.q_no : q.q_index + 1;

  return (
    <div className="question-card" data-current-uid={q.uid} data-qtype={q.qtype}>
      <div className="q-head">
        <b className="q-no">第 {qNo} 题</b>
        <span className="q-type">{QTYPE_ZH[q.qtype] || q.qtype}</span>
        <span className="q-section">{sectionZh(section)}</span>
        {subjective ? (
          <span className="badge dim">不评分</span>
        ) : own ? (
          <span className="badge ok">已答 {own}</span>
        ) : (
          <span className="badge dim">未答</span>
        )}
        {isRevealed ? <span className="badge warn">已看答案</span> : null}
      </div>

      {q.stem ? <div className="q-stem">{q.stem}</div> : null}
      {q.stem === null && q.section === 'listening' ? (
        <div className="q-note">听音频后选择正确答案（听力原文在左侧材料里，可折叠）。</div>
      ) : null}

      {q.qtype === 'mcq' ? (
        <div className="q-options">
          {q.options.map((o) => (
            <button
              key={o.key}
              className={'q-option' + (own === o.key ? ' picked' : '')}
              data-choice={o.key}
              onClick={() => onAnswer(q.uid, o.key)}
            >
              <b>{o.key}</b>
              <span>{o.text}</span>
            </button>
          ))}
        </div>
      ) : null}

      {q.qtype === 'blank' ? (
        <div className="q-wordbank" data-testid="cloze-wordbank">
          {q.options.map((o) => (
            <button
              key={o.key}
              className={'q-word' + (own === o.key ? ' picked' : '')}
              data-choice={o.key}
              onClick={() => onAnswer(q.uid, o.key)}
            >
              <b>{o.key}</b>
              {o.text}
            </button>
          ))}
        </div>
      ) : null}

      {q.qtype === 'match' ? (
        <div className="q-letters" data-testid="matching-letters">
          {matchingLabels.map((label) => (
            <button
              key={label}
              className={'q-letter' + (own === label ? ' picked' : '')}
              data-choice={label}
              onClick={() => onAnswer(q.uid, label)}
            >
              {label}
            </button>
          ))}
        </div>
      ) : null}

      {subjective ? (
        <div className="q-essay">
          <textarea
            className="q-textarea"
            data-testid="essay-input"
            value={own}
            placeholder={section === 'writing' ? '在此写作文草稿（自动保存，不判分）' : '在此写翻译草稿（自动保存，不判分）'}
            onChange={(e) => onAnswer(q.uid, e.target.value)}
            rows={8}
          />
          <div className="hint-line">写作/翻译不判分；交卷后显示参考范文/译文与解析。字数 {own.trim().length}</div>
        </div>
      ) : null}

      <div className="q-actions">
        {objective ? (
          <button
            className="btn btn-sm"
            data-testid="reveal-btn"
            disabled={revealLoading === q.uid}
            onClick={() => onReveal(q.uid)}
          >
            {revealLoading === q.uid ? '获取解析…' : rev ? '重新获取解析' : '看答案/解析'}
          </button>
        ) : (
          <span className="hint-line">主观题不判分，交卷后看范文/参考译文</span>
        )}
        {isRevealed ? <span className="q-warn">看过答案：即使答对也不算掌握（revealed）</span> : null}
      </div>

      {rev ? (
        <div className="reveal-box" data-testid="reveal-box">
          <div className="reveal-answer">
            参考答案：<b>{rev.answer || '（题库缺答案）'}</b>
            {own ? <span className="reveal-your">　你的答案：{own}</span> : null}
          </div>
          <ProvenanceLine provenance={rev.answer_provenance} sourceRef={rev.source_ref} />
          {rev.analysis_text ? <div className="pre reveal-analysis">{rev.analysis_text}</div> : null}
        </div>
      ) : isRevealed ? (
        <div className="reveal-box" data-testid="reveal-box">
          <div className="reveal-answer">本题在之前的会话里已看过答案（会话 revealed_uids 已记录）。</div>
          <div className="hint-line">刷新后解析文本不随会话存储，点「看答案/解析」可重新获取。</div>
        </div>
      ) : null}
    </div>
  );
}

export default function PracticeQuestions({
  section, questions, answers, currentUid, revealed, revealData, revealLoading, matchingLabels,
  onSelect, onAnswer, onReveal,
}: Props) {
  const current = questions.find((q) => q.uid === currentUid) || questions[0] || null;
  const answered = questions.filter((q) => (answers[q.uid] || '').trim() !== '').length;
  const idx = current ? questions.findIndex((q) => q.uid === current.uid) : -1;

  return (
    <div className="question-pane" data-testid="practice-questions">
      <div className="pane-head">
        <b>答题卡</b>
        <span className="pane-sub">
          本题型 <span data-testid="section-progress">{answered}/{questions.length}</span> 已答
        </span>
        {idx >= 0 ? <span className="pane-sub">当前第 {idx + 1}/{questions.length} 题</span> : null}
      </div>

      <div className="sheet" data-testid="answer-sheet">
        {questions.map((q) => {
          const a = (answers[q.uid] || '').trim();
          const cur = current != null && q.uid === current.uid;
          const rev = !!revealed[q.uid];
          const cls = 'sheet-btn' + (a ? ' answered' : '') + (cur ? ' current' : '') + (rev ? ' revealed' : '');
          return (
            <button key={q.uid} className={cls} data-uid={q.uid} title={q.q_no != null ? '第 ' + q.q_no + ' 题' : undefined} onClick={() => onSelect(q.uid)}>
              {q.q_no != null ? q.q_no : q.q_index + 1}
            </button>
          );
        })}
      </div>

      {current ? (
        <QuestionCard
          section={section}
          question={current}
          answers={answers}
          revealed={revealed}
          revealData={revealData}
          revealLoading={revealLoading}
          matchingLabels={matchingLabels}
          onAnswer={onAnswer}
          onReveal={onReveal}
        />
      ) : (
        <div className="wempty">该题型没有题目</div>
      )}
    </div>
  );
}
