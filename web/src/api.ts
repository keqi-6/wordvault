// 词穹 WordVault —— 接口封装。失败一律抛错，由调用方渲染「后端未启动」等提示，绝不返回假数据。
import type {
  AssessmentData, BackupData, ExamPaper, ExamQuestion, ExamSection, GraphData, Health, ImportResult, LayoutInfo,
  MarksResponse, PracticeHistoryItem, PracticeResult, PracticeSessionCreate, PracticeSessionView, RedoSessionCreate,
  RevealData, ReviewQueue, ReviewResult, SearchResult, SkyData, Stats, TextMark, WordDetail, WrongBookResponse,
} from './types';

export const API_BASE = '/api';

export class BackendDownError extends Error {
  constructor(message = '无法连接到后端（http://127.0.0.1:8787）') {
    super(message);
    this.name = 'BackendDownError';
  }
}

export class HttpError extends Error {
  status: number;
  /** 错误响应体（若可解析为 JSON）：409 时含 state_revision 与当前 session，供前端按服务端为准恢复 */
  payload: unknown;
  constructor(status: number, message: string, payload?: unknown) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.payload = payload;
  }
}

const TIMEOUT_MS = 20000;

async function req<T>(path: string, init?: RequestInit): Promise<T> {
  const ctrl = new AbortController();
  const timer = window.setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  let res: Response;
  try {
    const headers: Record<string, string> = { ...(init && init.headers ? (init.headers as Record<string, string>) : {}) };
    if (init && init.body) headers['Content-Type'] = 'application/json';
    res = await fetch(API_BASE + path, { ...init, headers, signal: ctrl.signal });
  } catch (err) {
    window.clearTimeout(timer);
    throw new BackendDownError();
  }
  window.clearTimeout(timer);
  if (!res.ok) {
    let msg = res.status + ' ' + res.statusText;
    let payload: unknown = null;
    try {
      const j = (await res.json()) as { error?: string };
      if (j && typeof j === 'object') payload = j;
      if (j && j.error) msg = j.error;
    } catch {
      /* 非 JSON 错误体，沿用状态码文本 */
    }
    throw new HttpError(res.status, msg, payload);
  }
  try {
    return (await res.json()) as T;
  } catch {
    throw new HttpError(res.status, '接口返回的不是 JSON（可能被开发服务器的 SPA 回退吃掉了 /api 请求）');
  }
}

export const api = {
  health: () => req<Health>('/health'),
  sky: (layout?: string) => req<SkyData>('/sky' + (layout ? '?layout=' + encodeURIComponent(layout) : '')),
  layouts: () => req<{ layouts: LayoutInfo[] }>('/layouts'),
  word: (lemma: string) => req<WordDetail>('/word/' + encodeURIComponent(lemma)),
  // 全图边表；major 可选，用于按当前选中大区收窄
  graph: (major?: string | null) =>
    req<GraphData>('/graph' + (major ? '?major=' + encodeURIComponent(major) : '')),
  search: (q: string, limit = 30) =>
    req<{ results: SearchResult[] }>('/search?q=' + encodeURIComponent(q) + '&limit=' + limit),
  stats: () => req<Stats>('/stats'),
  assessment: (count = 60) => req<AssessmentData>('/assessment?count=' + count),
  submitAssessment: (answers: { word_id: number; correct: boolean }[]) =>
    req<{ ok: boolean; total: number; preKnown: number }>('/assessment/submit', {
      method: 'POST',
      body: JSON.stringify({ answers }),
    }),
  reviewQueue: (size = 20) => req<ReviewQueue>('/review/queue?size=' + size),
  submitReview: (body: {
    word_id: number;
    item_type: string;
    correct: boolean;
    elapsed_ms: number;
    hinted: boolean;
  }) => req<ReviewResult>('/review/submit', { method: 'POST', body: JSON.stringify(body) }),
  exportCsvUrl: () => API_BASE + '/export/csv',

  // -------------------------------------------------------------- M2 刷题
  /** GET /api/exam/papers：套卷列表（服务端已按 year/month/set 倒序） */
  examPapers: () => req<{ exam: string; papers: ExamPaper[] }>('/exam/papers'),
  /** GET /api/exam/paper/:paperKey：单卷材料 + 题面（不含答案/解析） */
  examPaper: (paperKey: string) =>
    req<{ paper: ExamPaper; sections: ExamSection[]; questions: ExamQuestion[] }>(
      '/exam/paper/' + encodeURIComponent(paperKey),
    ),
  examAudioUrl: (paperKey: string) => API_BASE + '/exam/audio/' + encodeURIComponent(paperKey),
  practiceCreate: (paperKey: string, mode: 'full' | 'section' = 'full', section?: string) =>
    req<PracticeSessionCreate>('/practice/sessions', {
      method: 'POST',
      body: JSON.stringify({ paper_key: paperKey, mode, ...(section ? { section } : {}) }),
    }),
  practiceSession: (id: number) => req<PracticeSessionView>('/practice/sessions/' + id),
  /** PUT /api/practice/sessions/:id：答案/当前题/用时自动保存（带 state_revision 做乐观并发） */
  practiceSave: (
    id: number,
    body: { answers: Record<string, string>; current_uid: string | null; elapsed_sec: number; state_revision?: number },
  ) => req<{ ok: boolean; state_revision: number }>('/practice/sessions/' + id, {
    method: 'PUT',
    body: JSON.stringify(body),
  }),
  practiceReveal: (id: number, uid: string) =>
    req<RevealData>('/practice/sessions/' + id + '/reveal', {
      method: 'POST',
      body: JSON.stringify({ uid }),
    }),
  practiceSubmit: (id: number) =>
    req<PracticeResult & { ok: boolean; submitted_at: string; already_submitted?: boolean }>(
      '/practice/sessions/' + id + '/submit',
      { method: 'POST', body: '{}' },
    ),
  practiceResult: (id: number) => req<PracticeResult>('/practice/sessions/' + id + '/result'),
  practiceHistory: (limit = 10) =>
    req<{ history: PracticeHistoryItem[]; items: PracticeHistoryItem[]; count: number }>(
      '/practice/history?limit=' + limit,
    ),

  // -------------------------------------------------------------- M3 错题本 / 划词 / 备份
  /** GET /api/practice/wrong：错题本（only_unresolved=1 只看未掌握） */
  practiceWrong: (onlyUnresolved = true) =>
    req<WrongBookResponse>('/practice/wrong' + (onlyUnresolved ? '?only_unresolved=1' : '')),
  /** POST /api/practice/redo：按 paper_key + uids 建重做会话（同 scope 未交卷会复用） */
  practiceRedo: (paperKey: string, uids: string[], mode: 'wrong' | 'wrong_redo' = 'wrong') =>
    req<RedoSessionCreate>('/practice/redo', {
      method: 'POST',
      body: JSON.stringify({ paper_key: paperKey, uids, mode }),
    }),
  /** GET /api/marks：划词生词本（按 created_at 倒序，最多 500 条） */
  marksList: (limit = 500) => req<MarksResponse>('/marks?limit=' + limit),
  /** POST /api/marks：划词落库（text 必须与 [start,end) 等长） */
  markCreate: (body: {
    paper_key: string;
    section: string;
    passage_index?: number | null;
    start_offset: number;
    end_offset: number;
    text: string;
  }) => req<{ mark: TextMark; deduped: boolean; created: boolean }>('/marks', {
    method: 'POST',
    body: JSON.stringify(body),
  }),
  markDelete: (id: number) => req<{ ok: boolean; id: number }>('/marks/' + id, { method: 'DELETE' }),
  /** POST /api/marks/:id/add-to-review：只把命中词的 due_at 置 now（不改 level/strength） */
  markAddToReview: (id: number) =>
    req<{ ok: boolean; mark_id: number; word_id: number; due_at: string }>('/marks/' + id + '/add-to-review', {
      method: 'POST',
      body: '{}',
    }),
  /** POST /api/review/add：通用「加入复习」，只改 due_at */
  reviewAdd: (wordIds: number[]) =>
    req<{ ok: boolean; due_at: string; added: number; skipped: number; missing: number }>('/review/add', {
      method: 'POST',
      body: JSON.stringify({ word_ids: wordIds }),
    }),
  /** GET /api/export/backup：个人学习记录（不含词库/题库） */
  exportBackup: () => req<BackupData>('/export/backup'),
  /** POST /api/import/backup {data, mode}：merge=按 upsert 合并，replace=先安全导出再整体替换 */
  importBackup: (data: unknown, mode: 'merge' | 'replace') =>
    req<ImportResult>('/import/backup', {
      method: 'POST',
      body: JSON.stringify({ data, mode }),
    }),
};

export function errText(err: unknown): string {
  // BackendDownError 用自己的文案（更具体）；外层会再加「后端未启动」标题
  if (err instanceof BackendDownError) return err.message;
  if (err instanceof HttpError) return '接口错误 ' + err.status + '：' + err.message;
  if (err instanceof Error) return err.message;
  return String(err);
}
