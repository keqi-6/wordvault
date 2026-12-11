// 左侧材料：按题型渲染 passage / 词库 / 段落 / 听力文本 / 写作翻译题面。
// 题面（stem/options）来自 GET /api/practice/sessions/:id，不含答案/解析；
// 写作/翻译的范文与参考译文只在交卷后的结果页展示（见 ResultView）。
import type { ExamPaper, ExamQuestion, ExamSection } from '../../types';
import { sectionZh } from './shared';

interface Props {
  paper: ExamPaper;
  section: ExamSection | null;
  sections: ExamSection[];
  questions: ExamQuestion[];
  answers: Record<string, string>;
  currentUid: string | null;
  audioUrl: string;
  onSelectQuestion: (uid: string) => void;
  onPickChoice: (uid: string, key: string) => void;
}

/** cloze 段落里的 __(26)__ 挖空 */
const BLANK_RE = /(__\(\d+\)__)/g;
const BLANK_ONE_RE = /^__\((\d+)\)__$/;

function ClozeMaterial({
  section, questions, answers, currentUid, onSelectQuestion, onPickChoice,
}: {
  section: ExamSection;
  questions: ExamQuestion[];
  answers: Record<string, string>;
  currentUid: string | null;
  onSelectQuestion: (uid: string) => void;
  onPickChoice: (uid: string, key: string) => void;
}) {
  const passage = typeof section.content.passage === 'string' ? section.content.passage : '';
  const bank = Array.isArray(section.content.word_bank) ? section.content.word_bank : [];
  const wordOf = (key: string) => bank.find((w) => w.key === key)?.text || '';
  const byNo = new Map<number, ExamQuestion>();
  for (const q of questions) if (q.q_no != null) byNo.set(q.q_no, q);
  const current = currentUid ? questions.find((q) => q.uid === currentUid) || null : null;
  const currentAnswer = current ? answers[current.uid] || '' : '';

  return (
    <>
      <div className="wordbank">
        {bank.map((w) => (
          <button
            key={w.key}
            className={'wordbank-btn' + (currentAnswer === w.key ? ' picked' : '')}
            disabled={!current}
            title={current ? '把 ' + w.key + ') ' + w.text + ' 填到第 ' + (current.q_no ?? '?') + ' 空' : '先选一个空'}
            onClick={() => current && onPickChoice(current.uid, w.key)}
          >
            <b>{w.key}</b>
            {w.text}
          </button>
        ))}
      </div>
      <div className="cloze-passage">
        {passage.split(BLANK_RE).map((part, i) => {
          const m = BLANK_ONE_RE.exec(part);
          if (!m) return <span key={i}>{part}</span>;
          const qNo = Number(m[1]);
          const q = byNo.get(qNo);
          if (!q) return <span key={i}>{part}</span>;
          const letter = answers[q.uid] || '';
          const cur = q.uid === currentUid;
          return (
            <button
              key={i}
              className={'cloze-blank' + (letter ? ' answered' : '') + (cur ? ' current' : '')}
              title={'第 ' + qNo + ' 题' + (letter ? '：' + letter + ') ' + wordOf(letter) : '')}
              onClick={() => onSelectQuestion(q.uid)}
            >
              {letter || '__(' + qNo + ')__'}
            </button>
          );
        })}
      </div>
    </>
  );
}

function MatchingMaterial({
  section, answers, currentUid, questions,
}: {
  section: ExamSection;
  answers: Record<string, string>;
  currentUid: string | null;
  questions: ExamQuestion[];
}) {
  const title = typeof section.content.title === 'string' ? section.content.title : '';
  const paragraphs = Array.isArray(section.content.paragraphs) ? section.content.paragraphs : [];
  const current = currentUid ? questions.find((q) => q.uid === currentUid) || null : null;
  const picked = current ? answers[current.uid] || '' : '';
  return (
    <>
      {title ? <h4 className="material-title">{title}</h4> : null}
      <div className="para-list">
        {paragraphs.map((p) => (
          <div key={p.label} className={'para-row' + (picked === p.label ? ' picked' : '')}>
            <span className="para-label">{p.label}</span>
            <span className="para-text">{p.text}</span>
          </div>
        ))}
      </div>
    </>
  );
}

function ReadingMaterial({ section }: { section: ExamSection }) {
  const p1 = typeof section.content.passage === 'string' ? section.content.passage : '';
  const p2 = typeof section.content.passage2 === 'string' ? section.content.passage2 : '';
  return (
    <>
      <div className="pre reading-passage">{p1}</div>
      {p2 ? (
        <>
          <h4 className="material-title">Passage 2</h4>
          <div className="pre reading-passage">{p2}</div>
        </>
      ) : null}
    </>
  );
}

function ListeningMaterial({ paper, section, audioUrl }: { paper: ExamPaper; section: ExamSection; audioUrl: string }) {
  const groups = Array.isArray(section.content.groups) ? section.content.groups : [];
  const hasAudio = paper.has_listening && !!paper.audio_path;
  return (
    <>
      {hasAudio ? (
        <audio className="listen-audio" data-testid="practice-audio" controls preload="none" src={audioUrl} />
      ) : (
        <div className="audio-missing" data-testid="practice-audio-missing">
          无音频：该套卷没有听力音频（{paper.paper_key}）
        </div>
      )}
      <div className="hint-line">听力原文可折叠；音频接口 /api/exam/audio/{paper.paper_key} 支持 Range 拖动。</div>
      {groups.map((g) => (
        <details key={g.key} className="listen-group">
          <summary>
            第 {g.from}–{g.to} 题 · {g.lines.length} 句
          </summary>
          <div className="listen-lines">
            {g.lines.map((ln, i) => (
              <div key={i} className="listen-line">
                <div className="listen-en">
                  {ln.speaker ? <span className="listen-speaker">{ln.speaker}:</span> : null}
                  {ln.en}
                </div>
                {ln.cn ? <div className="listen-cn">{ln.cn}</div> : null}
              </div>
            ))}
          </div>
        </details>
      ))}
      {groups.length === 0 ? <div className="wempty">该套卷没有听力原文文本</div> : null}
    </>
  );
}

function PromptMaterial({ section }: { section: ExamSection }) {
  const prompt = typeof section.content.prompt === 'string' ? section.content.prompt : '';
  const isWriting = section.section === 'writing';
  return (
    <>
      <div className="pre prompt-text">{prompt}</div>
      <div className="wp-notice">
        {isWriting
          ? '提交后显示参考范文与逐段解析（提前看范文会削弱练习效果）。'
          : '提交后显示参考译文与逐句解析（提前看译文会削弱练习效果）。'}
      </div>
    </>
  );
}

export default function PracticeMaterial({
  paper, section, sections, questions, answers, currentUid, audioUrl, onSelectQuestion, onPickChoice,
}: Props) {
  const sec = section;
  let body: JSX.Element;
  if (!sec) {
    body = <div className="wempty">本卷没有可显示的材料</div>;
  } else if (sec.section === 'cloze') {
    body = (
      <ClozeMaterial
        section={sec}
        questions={questions}
        answers={answers}
        currentUid={currentUid}
        onSelectQuestion={onSelectQuestion}
        onPickChoice={onPickChoice}
      />
    );
  } else if (sec.section === 'matching') {
    body = <MatchingMaterial section={sec} answers={answers} currentUid={currentUid} questions={questions} />;
  } else if (sec.section === 'listening') {
    body = <ListeningMaterial paper={paper} section={sec} audioUrl={audioUrl} />;
  } else if (sec.section === 'writing' || sec.section === 'translation') {
    body = <PromptMaterial section={sec} />;
  } else {
    body = <ReadingMaterial section={sec} />;
  }

  return (
    <div className="material-pane" data-testid="practice-material">
      <div className="pane-head">
        <b>材料</b>
        <span className="pane-sub">{sectionZh(sec ? sec.section : '')}</span>
        <span className="pane-sub">本卷 {sections.length} 个题型</span>
      </div>
      {sec && sec.directions ? (
        <details className="material-details">
          <summary>题目说明（Directions）</summary>
          <div className="pre">{sec.directions}</div>
        </details>
      ) : null}
      {body}
    </div>
  );
}
