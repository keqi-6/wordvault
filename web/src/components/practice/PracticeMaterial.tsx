// 左侧材料：按题型渲染 passage / 词库 / 段落 / 听力文本 / 写作翻译题面。
// 题面（stem/options）来自 GET /api/practice/sessions/:id，不含答案/解析；
// 写作/翻译的范文与参考译文只在交卷后的结果页展示（见 ResultView）。
//
// M3 划词：reading1/reading2 的 passage、matching 的每个段落、cloze passage 均可「选中文字 → 标记为生词」；
// 已保存的 text_marks 按 UTF-16 偏移渲染高亮。听力不划词（原文是逐句结构，不做偏移锚定）。
import type { ExamPaper, ExamQuestion, ExamSection, TextMark } from '../../types';
import { sectionZh } from './shared';
import MarkableText, { findClozeBlanks, marksFor } from '../wrongbook/markText';

interface Props {
  paper: ExamPaper;
  section: ExamSection | null;
  sections: ExamSection[];
  questions: ExamQuestion[];
  answers: Record<string, string>;
  currentUid: string | null;
  audioUrl: string;
  marks: TextMark[];
  onSelectQuestion: (uid: string) => void;
  onPickChoice: (uid: string, key: string) => void;
  onMarkCreated: (mark: TextMark) => void;
  onMarkClick: (mark: TextMark) => void;
  onMarkMessage: (msg: string) => void;
}

/** 材料里可划词的段落共用参数 */
interface MarkCtx {
  paperKey: string;
  marks: TextMark[];
  onMarkCreated: (mark: TextMark) => void;
  onMarkClick: (mark: TextMark) => void;
  onMarkMessage: (msg: string) => void;
}

function ClozeMaterial({
  paperKey, section, questions, answers, currentUid, marks, onSelectQuestion, onPickChoice,
  onMarkCreated, onMarkClick, onMarkMessage,
}: {
  paperKey: string;
  section: ExamSection;
  questions: ExamQuestion[];
  answers: Record<string, string>;
  currentUid: string | null;
  marks: TextMark[];
  onSelectQuestion: (uid: string) => void;
  onPickChoice: (uid: string, key: string) => void;
  onMarkCreated: (mark: TextMark) => void;
  onMarkClick: (mark: TextMark) => void;
  onMarkMessage: (msg: string) => void;
}) {
  const passage = typeof section.content.passage === 'string' ? section.content.passage : '';
  const bank = Array.isArray(section.content.word_bank) ? section.content.word_bank : [];
  const wordOf = (key: string) => bank.find((w) => w.key === key)?.text || '';
  const byNo = new Map<number, ExamQuestion>();
  for (const q of questions) if (q.q_no != null) byNo.set(q.q_no, q);
  const current = currentUid ? questions.find((q) => q.uid === currentUid) || null : null;
  const currentAnswer = current ? answers[current.uid] || '' : '';
  const blanks = findClozeBlanks(passage);

  const renderBlank = (blank: { start: number; end: number; qNo: number }) => {
    const q = byNo.get(blank.qNo);
    if (!q) return <span data-rs={blank.start}>{passage.slice(blank.start, blank.end)}</span>;
    const letter = answers[q.uid] || '';
    const cur = q.uid === currentUid;
    return (
      <button
        className={'cloze-blank' + (letter ? ' answered' : '') + (cur ? ' current' : '')}
        title={'第 ' + blank.qNo + ' 题' + (letter ? '：' + letter + ') ' + wordOf(letter) : '')}
        onClick={() => onSelectQuestion(q.uid)}
      >
        {letter || '__(' + blank.qNo + ')__'}
      </button>
    );
  };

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
      <MarkableText
        raw={passage}
        className="cloze-passage"
        paperKey={paperKey}
        section={section.section}
        passageIndex={0}
        marks={marksFor(marks, section.section, 0)}
        blanks={blanks}
        renderBlank={renderBlank}
        onCreated={onMarkCreated}
        onMarkClick={onMarkClick}
        onMessage={onMarkMessage}
      />
      <div className="hint-line mark-hint">选中 passage 里的文字可标记为生词（跨挖空的选择暂不支持）。</div>
    </>
  );
}

function MatchingMaterial({
  paperKey, section, answers, currentUid, questions, marks, onMarkCreated, onMarkClick, onMarkMessage,
}: {
  paperKey: string;
  section: ExamSection;
  answers: Record<string, string>;
  currentUid: string | null;
  questions: ExamQuestion[];
  marks: TextMark[];
  onMarkCreated: (mark: TextMark) => void;
  onMarkClick: (mark: TextMark) => void;
  onMarkMessage: (msg: string) => void;
}) {
  const title = typeof section.content.title === 'string' ? section.content.title : '';
  const paragraphs = Array.isArray(section.content.paragraphs) ? section.content.paragraphs : [];
  const current = currentUid ? questions.find((q) => q.uid === currentUid) || null : null;
  const picked = current ? answers[current.uid] || '' : '';
  return (
    <>
      {title ? <h4 className="material-title">{title}</h4> : null}
      <div className="para-list">
        {paragraphs.map((p, i) => (
          <div key={p.label} className={'para-row' + (picked === p.label ? ' picked' : '')}>
            <span className="para-label">{p.label}</span>
            <MarkableText
              raw={p.text}
              className="para-text"
              paperKey={paperKey}
              section={section.section}
              passageIndex={i}
              marks={marksFor(marks, section.section, i)}
              onCreated={onMarkCreated}
              onMarkClick={onMarkClick}
              onMessage={onMarkMessage}
            />
          </div>
        ))}
      </div>
      <div className="hint-line mark-hint">选中段落文字可标记为生词（每个段落独立锚定偏移）。</div>
    </>
  );
}

function ReadingMaterial({
  paperKey, section, marks, onMarkCreated, onMarkClick, onMarkMessage,
}: {
  paperKey: string;
  section: ExamSection;
  marks: TextMark[];
  onMarkCreated: (mark: TextMark) => void;
  onMarkClick: (mark: TextMark) => void;
  onMarkMessage: (msg: string) => void;
}) {
  const p1 = typeof section.content.passage === 'string' ? section.content.passage : '';
  const p2 = typeof section.content.passage2 === 'string' ? section.content.passage2 : '';
  return (
    <>
      <MarkableText
        raw={p1}
        className="pre reading-passage"
        paperKey={paperKey}
        section={section.section}
        passageIndex={0}
        marks={marksFor(marks, section.section, 0)}
        onCreated={onMarkCreated}
        onMarkClick={onMarkClick}
        onMessage={onMarkMessage}
      />
      {p2 ? (
        <>
          <h4 className="material-title">Passage 2</h4>
          <MarkableText
            raw={p2}
            className="pre reading-passage"
            paperKey={paperKey}
            section={section.section}
            passageIndex={1}
            marks={marksFor(marks, section.section, 1)}
            onCreated={onMarkCreated}
            onMarkClick={onMarkClick}
            onMessage={onMarkMessage}
          />
        </>
      ) : null}
      <div className="hint-line mark-hint">选中 passage 里的文字可标记为生词；已标记的词显示为高亮。</div>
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
  paper, section, sections, questions, answers, currentUid, audioUrl, marks, onSelectQuestion, onPickChoice,
  onMarkCreated, onMarkClick, onMarkMessage,
}: Props) {
  const sec = section;
  const ctx: MarkCtx = {
    paperKey: paper.paper_key,
    marks,
    onMarkCreated,
    onMarkClick,
    onMarkMessage,
  };
  let body: JSX.Element;
  if (!sec) {
    body = <div className="wempty">本卷没有可显示的材料</div>;
  } else if (sec.section === 'cloze') {
    body = (
      <ClozeMaterial
        paperKey={ctx.paperKey}
        section={sec}
        questions={questions}
        answers={answers}
        currentUid={currentUid}
        marks={marks}
        onSelectQuestion={onSelectQuestion}
        onPickChoice={onPickChoice}
        onMarkCreated={onMarkCreated}
        onMarkClick={onMarkClick}
        onMarkMessage={onMarkMessage}
      />
    );
  } else if (sec.section === 'matching') {
    body = (
      <MatchingMaterial
        paperKey={ctx.paperKey}
        section={sec}
        answers={answers}
        currentUid={currentUid}
        questions={questions}
        marks={marks}
        onMarkCreated={onMarkCreated}
        onMarkClick={onMarkClick}
        onMarkMessage={onMarkMessage}
      />
    );
  } else if (sec.section === 'listening') {
    body = <ListeningMaterial paper={paper} section={sec} audioUrl={audioUrl} />;
  } else if (sec.section === 'writing' || sec.section === 'translation') {
    body = <PromptMaterial section={sec} />;
  } else {
    body = (
      <ReadingMaterial
        paperKey={ctx.paperKey}
        section={sec}
        marks={marks}
        onMarkCreated={onMarkCreated}
        onMarkClick={onMarkClick}
        onMarkMessage={onMarkMessage}
      />
    );
  }

  return (
    <div className="material-pane" data-testid="practice-material">
      <div className="pane-head">
        <b>材料</b>
        <span className="pane-sub">{sectionZh(sec ? sec.section : '')}</span>
        <span className="pane-sub">本卷 {sections.length} 个题型</span>
        {sec && sec.section !== 'listening' && sec.section !== 'writing' && sec.section !== 'translation' ? (
          <span className="pane-sub mark-hint" data-testid="mark-hint">可划词生词</span>
        ) : null}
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
