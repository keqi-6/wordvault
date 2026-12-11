// 交卷结果页：正确率环 / 正确·错误·未答·无答案 / 分题型条 / 逐题 verdict+答案+解析+provenance。
// 结果数据来自 POST /submit（并再 GET /result 校准）；写作/翻译按设计不评分，提交后展示范文/参考译文。
import type { ExamQuestion, ExamSection, PracticeResult, PracticeSessionView } from '../../types';
import { fmtClock, isSubjectiveSection, pctText, ProvenanceLine, sectionZh } from './shared';

interface Props {
  view: PracticeSessionView;
  result: PracticeResult;
  elapsedSec: number;
  onRetry: () => void;
  onLibrary: () => void;
  onSky: () => void;
  retrying: boolean;
}

function AccuracyRing({ accuracy }: { accuracy: number }) {
  const pct = Math.max(0, Math.min(100, Math.round(accuracy * 100)));
  const r = 52;
  const c = 2 * Math.PI * r;
  return (
    <div className="ring" data-testid="accuracy" data-accuracy={pct}>
      <svg viewBox="0 0 120 120" aria-hidden="true">
        <circle cx="60" cy="60" r={r} className="ring-bg" />
        <circle
          cx="60"
          cy="60"
          r={r}
          className="ring-fg"
          strokeDasharray={c}
          strokeDashoffset={c * (1 - pct / 100)}
          transform="rotate(-90 60 60)"
        />
      </svg>
      <div className="ring-label">
        <b>{pct}%</b>
        <span>客观题正确率</span>
      </div>
    </div>
  );
}

const VERDICT_ZH: Record<string, { zh: string; cls: string }> = {
  correct: { zh: '正确', cls: 'ok' },
  wrong: { zh: '错误', cls: 'bad' },
  unanswered: { zh: '未答', cls: 'warn' },
};

function DetailRow({
  question, uid, result, section, sectionMaterial,
}: {
  question: ExamQuestion | null;
  uid: string;
  result: PracticeResult;
  section: string;
  sectionMaterial: ExamSection | null;
}) {
  const d = result.detail[uid];
  if (!d) return null;
  const qNo = question && question.q_no != null ? question.q_no : uid;
  let badge: { zh: string; cls: string };
  if (d.kind === 'subjective') badge = { zh: '不评分', cls: 'dim' };
  else if (d.kind === 'no_key') badge = { zh: '无答案', cls: 'dim' };
  else badge = VERDICT_ZH[d.verdict || ''] || { zh: '不判分', cls: 'dim' };

  const modelEssay = sectionMaterial && typeof sectionMaterial.content.model_essay === 'string'
    ? sectionMaterial.content.model_essay
    : '';
  const modelEssayCn = sectionMaterial && typeof sectionMaterial.content.model_essay_cn === 'string'
    ? sectionMaterial.content.model_essay_cn
    : '';
  const refTranslation = sectionMaterial && typeof sectionMaterial.content.reference_translation === 'string'
    ? sectionMaterial.content.reference_translation
    : '';
  const defaultOpen = d.kind !== 'objective' || d.verdict !== 'correct';

  return (
    <div className={'res-row kind-' + d.kind} data-uid={uid}>
      <div className="res-head">
        <b className="q-no">#{qNo}</b>
        <span className={'badge ' + badge.cls}>{badge.zh}</span>
        <span className="res-qtype">{sectionZh(section)}</span>
        {d.revealed ? <span className="badge warn">已看答案</span> : null}
        {d.kind === 'objective' ? <span className="res-your">你的答案：{d.choice || '未答'}</span> : null}
        {d.kind === 'objective' ? <span className="res-key">参考答案：{d.answer || '—'}</span> : null}
      </div>

      {question && question.stem ? <div className="res-stem">{question.stem}</div> : null}

      {d.kind === 'subjective' ? (
        <>
          <div className="res-ans">
            主观题，不评分。{d.choice ? '你已写 ' + d.choice.length + ' 字符。' : '本次未作答。'}
          </div>
          {d.choice ? (
            <details className="res-details">
              <summary>你的作答</summary>
              <div className="pre">{d.choice}</div>
            </details>
          ) : null}
          {modelEssay ? (
            <details className="res-details res-model" open>
              <summary>参考范文（非官方参考答案）</summary>
              <div className="pre">{modelEssay}</div>
              {modelEssayCn ? <div className="pre res-model-cn">{modelEssayCn}</div> : null}
            </details>
          ) : null}
          {refTranslation ? (
            <details className="res-details res-model" open>
              <summary>参考译文（非官方参考答案）</summary>
              <div className="pre">{refTranslation}</div>
            </details>
          ) : null}
        </>
      ) : null}

      {d.kind === 'no_key' ? <div className="res-ans">题库缺这道题的答案，不计入正确率。</div> : null}

      {d.kind === 'objective' && d.verdict === 'correct' && d.revealed ? (
        <div className="hint-line">这道题看过答案后才答对，按规则不计入「已掌握」（revealed）。</div>
      ) : null}

      {d.analysis_text ? (
        <details className="res-details" open={defaultOpen}>
          <summary>解析</summary>
          <div className="pre res-analysis">{d.analysis_text}</div>
        </details>
      ) : null}

      <ProvenanceLine provenance={d.answer_provenance} sourceRef={d.source_ref} />
    </div>
  );
}

export default function ResultView({ view, result, elapsedSec, onRetry, onLibrary, onSky, retrying }: Props) {
  const qByUid = new Map<string, ExamQuestion>();
  for (const q of view.questions) qByUid.set(q.uid, q);
  const materialBySection = new Map<string, ExamSection>();
  for (const s of view.sections) materialBySection.set(s.section, s);
  const detailEntries = Object.entries(result.detail);
  let lastSection = '';

  const sectionRows = Object.entries(result.per_section);
  // 分题型条：看该题型实际题数（主观题 per_section 不计分，四个计数都是 0，需从 detail 数）
  const sectionQuestionCount = new Map<string, number>();
  for (const [uid] of detailEntries) {
    const q = qByUid.get(uid);
    const sec = q ? q.section : '';
    sectionQuestionCount.set(sec, (sectionQuestionCount.get(sec) || 0) + 1);
  }
  const maxTotal = sectionRows.reduce((n, [sec, s]) => {
    const total = sectionQuestionCount.get(sec) || (s.correct + s.wrong + s.unanswered + s.no_key);
    return Math.max(n, total);
  }, 0);

  return (
    <div className="overlay" data-testid="practice-result">
      <div className="panel practice-panel result-panel" data-session-id={view.session.id}>
        <div className="panel-head">
          <div>
            <b>交卷结果</b>
            <span className="panel-sub">
              {view.paper.year} 年 {view.paper.month} 月 · 第 {view.paper.set_no} 套 · 用时 {fmtClock(elapsedSec)}
            </span>
          </div>
          <div className="panel-actions">
            <button className="btn btn-sm" onClick={onRetry} disabled={retrying}>
              {retrying ? '建立新会话…' : '再练一次'}
            </button>
            <button className="btn btn-sm" onClick={onLibrary}>返回试卷库</button>
            <button className="btn btn-sm" onClick={onSky}>去星空</button>
          </div>
        </div>

        <div className="panel-body">
          <div className="res-summary">
            <AccuracyRing accuracy={result.accuracy} />
            <div className="res-counts">
              <div className="res-count ok">
                <span>正确</span>
                <b>{result.correct}</b>
              </div>
              <div className="res-count bad">
                <span>错误</span>
                <b>{result.wrong}</b>
              </div>
              <div className="res-count warn">
                <span>未答</span>
                <b>{result.unanswered}</b>
              </div>
              <div className="res-count dim">
                <span>无答案</span>
                <b>{result.no_key}</b>
              </div>
            </div>
            <div className="res-note">
              <div>{result.note}</div>
              <div className="hint-line">
                写作/翻译按设计不评分；本页答案与解析均为<b>非官方参考答案</b>，以 provenance 标注来源。
              </div>
              <div className="hint-line">
                客观题已答 {result.correct + result.wrong} 题
                {result.unanswered ? ' · 未答 ' + result.unanswered : ''}
                {result.unanswered + result.correct + result.wrong > 0
                  ? '（正确率 ' + result.correct + '/' + (result.correct + result.wrong) + '）'
                  : ''}
              </div>
            </div>
          </div>

          <h4 className="practice-h">分题型</h4>
          <div className="secbars">
            {sectionRows.length === 0 ? <div className="wempty">没有分题型数据</div> : null}
            {sectionRows.map(([sec, s]) => {
              const subjective = isSubjectiveSection(sec);
              const total = sectionQuestionCount.get(sec) || (s.correct + s.wrong + s.unanswered + s.no_key);
              const graded = s.correct + s.wrong;
              return (
                <div className="secbar" key={sec}>
                  <span className="secbar-name">{sectionZh(sec)}</span>
                  <span className="secbar-track">
                    <i style={{ width: (maxTotal ? Math.round((total / maxTotal) * 100) : 0) + '%' }} />
                    {subjective ? null : (
                      <em style={{ width: (total ? Math.round((s.correct / total) * 100) : 0) + '%' }} />
                    )}
                  </span>
                  <span className="secbar-num">
                    {subjective
                      ? '不评分 · ' + total + ' 题'
                      : '对 ' + s.correct + ' · 错 ' + s.wrong + ' · 未答 ' + s.unanswered + ' · ' + pctText(graded ? s.correct / graded : 0, 0)}
                    {s.no_key ? ' · 缺答案 ' + s.no_key : ''}
                    {s.revealed ? ' · 看答案 ' + s.revealed : ''}
                  </span>
                </div>
              );
            })}
          </div>

          <h4 className="practice-h">逐题结果</h4>
          <div className="res-list">
            {detailEntries.map(([uid]) => {
              const q = qByUid.get(uid) || null;
              const sec = q ? q.section : '';
              const heading = sec && sec !== lastSection ? <h5 className="res-sec" key={'h-' + sec}>{sectionZh(sec)}</h5> : null;
              lastSection = sec;
              return (
                <div key={uid}>
                  {heading}
                  <DetailRow
                    question={q}
                    uid={uid}
                    result={result}
                    section={sec}
                    sectionMaterial={materialBySection.get(sec) || null}
                  />
                </div>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
}
