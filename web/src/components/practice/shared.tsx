// 刷题视图共用：题型中文名、完整度徽标、时间/百分比格式化与小组件。
// 只放无状态工具与纯展示件，业务状态统一在 PracticeView 里。
import type { Completeness } from '../../types';

/** 后端 SECTION_ORDER 对应的中文名（server/src/exam.js） */
export const SECTION_ZH: Record<string, string> = {
  listening: '听力',
  cloze: '选词填空',
  matching: '长篇匹配',
  reading1: '仔细阅读 1',
  reading2: '仔细阅读 2',
  writing: '写作',
  translation: '翻译',
};

/** 与后端一致的学科顺序 */
export const SECTION_ORDER = ['listening', 'cloze', 'matching', 'reading1', 'reading2', 'writing', 'translation'];

export function sectionZh(section: string): string {
  return SECTION_ZH[section] || section || '未知题型';
}

export function sectionOrderIndex(section: string): number {
  const i = SECTION_ORDER.indexOf(section);
  return i < 0 ? SECTION_ORDER.length : i;
}

/** 客观题（可判分）类型；writing/translation 是 essay/translation 主观题 */
export function isObjectiveQType(qtype: string): boolean {
  return qtype === 'mcq' || qtype === 'blank' || qtype === 'match';
}

export function isSubjectiveSection(section: string): boolean {
  return section === 'writing' || section === 'translation';
}

/** 完整度徽标文案与配色（docs/实现蓝图.md §8：套卷不完整要标注） */
const COMPLETENESS: Record<string, { zh: string; cls: string }> = {
  full: { zh: '完整', cls: 'ok' },
  no_listening: { zh: '缺听力', cls: 'warn' },
  no_listening_and_cloze: { zh: '缺听力/选词', cls: 'warn' },
  writing_translation_only: { zh: '仅写作翻译', cls: 'bad' },
};

export function completenessInfo(raw: Completeness): { zh: string; cls: string } {
  return COMPLETENESS[String(raw)] || { zh: String(raw || '未知'), cls: 'dim' };
}

export function paperTitle(p: { year: number; month: number; set_no: number }): string {
  return p.year + ' 年 ' + p.month + ' 月 · 第 ' + p.set_no + ' 套';
}

/** 秒 → 本地计时文本（不足 1 小时用 mm:ss） */
export function fmtClock(sec: number): string {
  const s = Math.max(0, Math.floor(sec || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = s % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  return h > 0 ? h + ':' + pad(m) + ':' + pad(ss) : pad(m) + ':' + pad(ss);
}

export function fmtDateTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toLocaleString('zh-CN', { hour12: false });
}

export function pctText(x: number, digits = 1): string {
  if (!Number.isFinite(x)) return '—';
  return (x * 100).toFixed(digits) + '%';
}

/** 答案/解析的来源说明（蓝图 §8：不以「标准答案」措辞） */
export function ProvenanceLine({ provenance, sourceRef }: { provenance: string | null; sourceRef: string | null }) {
  return (
    <div className="prov-line">
      非官方参考答案
      {provenance ? ' · ' + provenance : ''}
      {sourceRef ? ' · 来源：' + sourceRef : ''}
    </div>
  );
}

/** 试卷各题型题量摘要（列表/标题里用） */
export function sectionsSummary(sections: { section: string; question_count: number }[]): string {
  return sections.map((s) => sectionZh(s.section) + ' ' + s.question_count).join(' · ');
}
