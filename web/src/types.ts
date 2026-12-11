// 词穹 WordVault —— 后端接口数据模型
// 注意：所有字段名严格对应 server/src/index.js 中实际返回的 JSON，不做任何前端臆造。

export type ClusterKind = 'family' | 'other' | 'none';

export interface ClusterInfo {
  key: string;
  zh: string;
  count: number;
  center: [number, number, number];
  /** family=命名家族；other=有归类但家族太小；none=该维度下没有归类（后两者是兜底星云） */
  kind?: ClusterKind;
}

export interface LayoutInfo {
  key: string;
  zh: string;
  desc: string;
  depth: 1 | 2;
  edgesLayer: 'semantic' | 'morphology' | 'scenario';
  clusterCount: number;
  wordCount: number;
  clusters: ClusterInfo[];
}

export interface LayoutMeta {
  key: string;
  zh: string;
  desc: string;
  depth: 1 | 2;
  edgesLayer: 'semantic' | 'morphology' | 'scenario';
}

export interface Star {
  id: number;
  lemma: string;
  x: number;
  y: number;
  z: number;
  /** 当前星相下的星团（情景布局 = 大区 key） */
  group: string;
  groupZh: string;
  groupKind?: ClusterKind;
  major: string;
  minor: string;
  frq: number;
  lit: 0 | 1;
  satellite: 0 | 1;
  strength: number;
  level: number;
  due: string | null;
  translation: string;
}

export interface Minor {
  key: string;
  zh: string;
  center: [number, number, number];
  count: number;
}

export interface Major {
  key: string;
  zh: string;
  center: [number, number, number];
  minors: Minor[];
}

export interface SkyData {
  layout: string;
  meta: LayoutMeta;
  clusters: ClusterInfo[];
  stars: Star[];
  majors: Major[];
  litCount: number;
}

export interface Health {
  ok: boolean;
  words: number;
  lit: number;
  builtAt: string;
}

export interface WordRow {
  id: number;
  lemma: string;
  phonetic: string | null;
  definition: string | null;
  translation: string | null;
  pos: string | null;
  collins: number | null;
  oxford: number | null;
  tag: string | null;
  bnc: number | null;
  frq: number | null;
  exchange: string | null;
  detail: string | null;
  audio: string | null;
  in_cet6: number | null;
  lit: number | null;
  exam_freq: number | null;
  is_satellite: number | null;
  scenario_major: string | null;
  scenario_minor: string | null;
  x: number | null;
  y: number | null;
  z: number | null;
  prefix: string | null;
  root: string | null;
  suffix: string | null;
  gen_syntax: string | null;
  gen_register: string | null;
  gen_concept: string | null;
}

export interface Sense {
  id: number;
  word_id: number;
  ordinal: number;
  pos: string | null;
  translation: string | null;
  definition: string | null;
}

export interface Phrase {
  id: number;
  word_id: number;
  phrase: string;
  translation: string | null;
  source: string | null;
}

export interface Example {
  id: number;
  word_id: number;
  en: string;
  zh: string | null;
  source: string | null;
  source_ref: string | null;
  is_machine: number | null;
}

export type RelLayer = 'semantic' | 'morphology' | 'scenario';

// GET /api/graph 返回的全图边表（a/b 是 words.id，与 /api/sky 的 star.id 同一套）
export interface GraphEdge {
  a: number;
  b: number;
  layer: RelLayer;
  kind: string;
  weight: number;
  note: string | null;
}

export interface GraphData {
  count: number;
  byLayer: Record<string, number>;
  edges: GraphEdge[];
}

export interface Rel {
  id: number;
  lemma: string;
  translation: string;
  kind: string;
  weight: number;
  note: string | null;
  strength: number;
  level: number;
  lit: number;
}

export interface ReviewState {
  word_id: number;
  level: number;
  streak: number;
  due_at: string | null;
  last_review_at: string | null;
  total_reviews: number;
  total_correct: number;
  strength: number;
  pre_known: number;
  mastering: number;
}

export interface ErrorStat {
  error_type: string;
  cnt: number;
}

export interface WordDetail {
  word: WordRow;
  senses: Sense[];
  phrases: Phrase[];
  examples: Example[];
  relations: Record<RelLayer, Rel[]>;
  review: ReviewState | null;
  errors: ErrorStat[];
}

export interface SearchResult {
  id: number;
  lemma: string;
  translation: string;
  scenario_major: string;
  scenario_minor: string;
  lit: number;
  frq: number;
  strength: number | null;
  level: number | null;
  rank: number;
}

export interface Stats {
  total: number;
  touched: number;
  mastering: number;
  due: number;
  reviews: number;
  correct: number;
  accuracy: number;
  byError: { error_type: string; c: number }[];
  byMajor: { m: string; n: number; touched: number; avg_strength: number }[];
}

export interface AssessmentQuestion {
  word_id: number;
  lemma: string;
  item_type: string;
  prompt: string;
  options: string[];
  answer: string;
}

export interface AssessmentData {
  questions: AssessmentQuestion[];
  count: number;
}

export type ItemType =
  | 'meaning_en2zh'
  | 'meaning_zh2en'
  | 'spelling'
  | 'listening'
  | 'collocation'
  | 'context';

/**
 * M4：复习题的关系提示词条（server/src/explain.js）。
 * - GET /api/review/queue 的 item.relations 是「该词的关系」（morphology 优先、semantic 次之）；
 * - POST /api/review/round 的 hints 是同结构 + error_type（标明这条提示对应本轮哪类错题）。
 * 只有 morphology / semantic 两层，不含 scenario（搭配留给星空）。
 */
export interface ReviewHint {
  lemma: string;
  layer: 'morphology' | 'semantic' | (string & {});
  kind: string;
  translation: string;
  /** 仅 round 响应的 hints 带：本轮答错题型的错误类型 */
  error_type?: string;
}

export interface QuizItem {
  item_type: ItemType | string;
  prompt: string;
  options: string[];
  answer: string;
  source: string | null;
  source_ref: string | null;
  /** M4：服务端即时生成的解析（无 morphemes/relations 数据时为空串，不编造） */
  explanation?: string;
  /** M4：可选的关系提示（无关系时不附该字段） */
  relations?: ReviewHint[];
}

export interface QueueWord {
  id: number;
  lemma: string;
  phonetic: string | null;
  translation: string | null;
  scenario_major: string | null;
  scenario_minor: string | null;
  x: number | null;
  y: number | null;
  z: number | null;
  strength: number;
  level: number;
  examples: Example[];
  items: QuizItem[];
}

export interface ReviewQueue {
  dueTotal: number;
  batchSize: number;
  words: QueueWord[];
}

export interface ReviewResult {
  ok: boolean;
  level: number;
  levelBefore: number;
  streak: number;
  strength: number;
  due_at: string;
  errorType: string;
}

// ---------------------------------------------------------------- M2 刷题
// 字段严格对应 server/src/exam.js 与 server/src/practice.js 实际下发的 JSON。

/** 完整度：full 七题型齐全 / no_listening 缺听力 / no_listening_and_cloze 缺听力与选词 / writing_translation_only 仅写作翻译 */
export type Completeness =
  | 'full'
  | 'no_listening'
  | 'no_listening_and_cloze'
  | 'writing_translation_only'
  | (string & {});

export interface PaperSectionRef {
  section: string;
  question_count: number;
}

/** GET /api/exam/papers 的一项（也是 session.paper 的形态） */
export interface ExamPaper {
  paper_key: string;
  exam_type: string;
  year: number;
  month: number;
  set_no: number;
  completeness: Completeness;
  has_listening: boolean;
  has_cloze: boolean;
  has_matching: boolean;
  has_reading1: boolean;
  has_reading2: boolean;
  has_writing: boolean;
  has_translation: boolean;
  audio_path: string | null;
  sections: PaperSectionRef[];
  total_questions: number;
}

export interface ExamOption {
  key: string;
  text: string;
}

/** 题面（不含答案/解析；答案只在 submit/reveal 后出现） */
export interface ExamQuestion {
  uid: string;
  section: string;
  q_no: number | null;
  q_index: number;
  qtype: string;
  group_key: string | null;
  stem: string | null;
  options: ExamOption[];
}

export interface WordBankItem {
  key: string;
  text: string;
}

export interface MatchingParagraph {
  label: string;
  text: string;
}

export interface ListeningLine {
  speaker?: string | null;
  en: string;
  cn?: string | null;
}

export interface ListeningGroup {
  key: string;
  from: number;
  to: number;
  lines: ListeningLine[];
}

/** exam_sections.content_json 的已知键（其余键如 sentence_insights 不展示） */
export interface ExamSectionContent {
  // cloze
  passage?: string;
  word_bank?: WordBankItem[];
  // matching
  title?: string;
  paragraphs?: MatchingParagraph[];
  // reading1 / reading2
  passage2?: string;
  // listening
  groups?: ListeningGroup[];
  // writing
  model_essay?: string;
  model_essay_cn?: string;
  // translation
  reference_translation?: string;
  // writing / translation 共用
  prompt?: string;
  [key: string]: unknown;
}

export interface ExamSection {
  section: string;
  group_key: string;
  directions: string | null;
  content: ExamSectionContent;
  translation: { passage_translation?: string; [key: string]: unknown };
  analysis_text: string | null;
  status: string;
}

/** practice_sessions 的服务端会话形态；mode='wrong' 是 M3 错题重做会话 */
export interface PracticeSession {
  id: number;
  paper_key: string;
  mode: 'full' | 'section' | 'wrong' | (string & {});
  section: string | null;
  answers: Record<string, string>;
  revealed_uids: string[];
  current_uid: string | null;
  elapsed_sec: number;
  state_revision: number;
  started_at: string;
  submitted_at: string | null;
}

/** GET /api/practice/sessions/:id */
export interface PracticeSessionView {
  session: PracticeSession;
  paper: ExamPaper;
  sections: ExamSection[];
  questions: ExamQuestion[];
}

/** POST /api/practice/sessions */
export interface PracticeSessionCreate {
  session_id: number;
  resumed: boolean;
  session: PracticeSession;
}

/** POST /api/practice/sessions/:id/reveal */
export interface RevealData {
  uid: string;
  answer: string | null;
  answer_provenance: string | null;
  source_ref: string | null;
  analysis_text: string | null;
}

export interface SectionResult {
  correct: number;
  wrong: number;
  unanswered: number;
  no_key: number;
  revealed: number;
}

export interface ResultDetail {
  kind: 'objective' | 'subjective' | 'no_key';
  verdict: 'correct' | 'wrong' | 'unanswered' | null;
  choice: string | null;
  answer: string | null;
  analysis_text: string | null;
  answer_provenance: string | null;
  source_ref: string | null;
  revealed: boolean;
}

/** POST /submit 与 GET /result 的结果体 */
export interface PracticeResult {
  correct: number;
  wrong: number;
  unanswered: number;
  no_key: number;
  accuracy: number;
  per_section: Record<string, SectionResult>;
  detail: Record<string, ResultDetail>;
  note: string;
}

export interface PracticeHistoryItem {
  id: number;
  paper_key: string;
  mode: string;
  section: string | null;
  submitted_at: string;
  correct: number;
  wrong: number;
  accuracy: number;
}

// ---------------------------------------------------------------- M3 错题本 / 划词 / 备份
// 字段严格对应 server/src/practice.js（/wrong、/redo）、marks.js（/api/marks）与 backup.js。

/** 错题本一行：wrong_book ⨝ exam_questions（跨库在服务端 JS 层合并） */
export interface WrongBookItem {
  uid: string;
  paper_key: string;
  section: string;
  q_no: number | null;
  stem: string | null;
  options: ExamOption[];
  wrong_count: number;
  resolved: number;
  last_wrong_at: string | null;
  first_wrong_at: string | null;
  word_id: number | null;
}

/** GET /api/practice/wrong */
export interface WrongBookResponse {
  wrong: WrongBookItem[];
  items: WrongBookItem[];
  count: number;
  only_unresolved: boolean;
  exam_available: boolean;
}

/** POST /api/practice/redo */
export interface RedoSessionCreate {
  session_id: number;
  resumed: boolean;
  session: PracticeSession;
}

/** 一条划词（text_marks）：offset 是相对「段落原文」的 UTF-16 半开区间 [start, end) */
export interface TextMark {
  id: number;
  paper_key: string;
  section: string | null;
  passage_index: number | null;
  start_offset: number | null;
  end_offset: number | null;
  text: string;
  word_id: number | null;
  word_lemma: string | null;
  created_at: string;
}

/** GET /api/marks */
export interface MarksResponse {
  marks: TextMark[];
  items: TextMark[];
  count: number;
  exams: string | null;
  exam_available: boolean;
}

/** 备份里的六张用户表计数（backup.js counts） */
export interface BackupCounts {
  review_states: number;
  review_logs: number;
  error_stats: number;
  practice_sessions: number;
  wrong_book: number;
  text_marks: number;
}

/** GET /api/export/backup 的响应体，同时也是 POST /api/import/backup 的 data */
export interface BackupData {
  version: number;
  exported_at: string;
  counts: BackupCounts;
  review_states: unknown[];
  review_logs: unknown[];
  error_stats: unknown[];
  practice_sessions: unknown[];
  wrong_book: unknown[];
  text_marks: unknown[];
}

/** POST /api/import/backup */
export interface ImportResult {
  ok: boolean;
  mode: 'merge' | 'replace';
  imported: BackupCounts;
  skipped: Record<string, number>;
  safety_backup: string | null;
  safety_backup_bytes: number;
  backup_dir: string;
}
