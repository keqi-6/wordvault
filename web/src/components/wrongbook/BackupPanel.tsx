// 备份 tab（也内嵌在统计页）：GET /api/export/backup 下载 JSON；
// 选文件 → JSON.parse → 预览六张表计数 → merge/replace → POST /api/import/backup。
// replace 必须二次确认：后端会先把当前数据安全导出到 data/backups/ 再整体替换。
import { useCallback, useRef, useState } from 'react';
import type { ChangeEvent } from 'react';
import { api, errText } from '../../api';
import type { BackupCounts, BackupData, ImportResult } from '../../types';
import { useWV } from '../../store';
import { downloadBlob, fileStamp } from './download';

const TABLE_ZH: { key: keyof BackupCounts; zh: string }[] = [
  { key: 'review_states', zh: '复习状态 review_states' },
  { key: 'review_logs', zh: '复习日志 review_logs' },
  { key: 'error_stats', zh: '错因统计 error_stats' },
  { key: 'practice_sessions', zh: '刷题会话 practice_sessions' },
  { key: 'wrong_book', zh: '错题本 wrong_book' },
  { key: 'text_marks', zh: '划词 text_marks' },
];

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  v != null && typeof v === 'object' && !Array.isArray(v);

/** 校验备份结构并算出六张表行数；不是合法备份 → null */
function readCounts(data: unknown): BackupCounts | null {
  if (!isPlainObject(data)) return null;
  const counts = {} as BackupCounts;
  for (const t of TABLE_ZH) {
    const arr = data[t.key];
    if (!Array.isArray(arr)) return null;
    counts[t.key] = arr.length;
  }
  return counts;
}

interface Picked {
  name: string;
  size: number;
  data: BackupData;
  counts: BackupCounts;
  version: number | null;
  exportedAt: string | null;
}

export default function BackupPanel({ compact }: { compact?: boolean }) {
  const setToast = useWV((s) => s.setToast);
  const loadStats = useWV((s) => s.loadStats);
  const fileRef = useRef<HTMLInputElement | null>(null);

  const [exporting, setExporting] = useState(false);
  const [exportMsg, setExportMsg] = useState('');
  const [exportCounts, setExportCounts] = useState<BackupCounts | null>(null);
  const [exportFile, setExportFile] = useState('');

  const [picked, setPicked] = useState<Picked | null>(null);
  const [parseError, setParseError] = useState('');
  const [mode, setMode] = useState<'merge' | 'replace'>('merge');
  const [confirming, setConfirming] = useState(false);
  const [importing, setImporting] = useState(false);
  const [importError, setImportError] = useState('');
  const [result, setResult] = useState<ImportResult | null>(null);

  const doExport = useCallback(async () => {
    setExporting(true);
    setExportMsg('');
    try {
      const data = await api.exportBackup();
      const name = 'wordvault-backup-' + fileStamp() + '.json';
      downloadBlob(name, JSON.stringify(data, null, 2), 'application/json');
      setExportFile(name);
      setExportCounts(data.counts || null);
      const total = data.counts
        ? TABLE_ZH.reduce((n, t) => n + (data.counts[t.key] || 0), 0)
        : 0;
      const msg = '已导出 ' + name + '（六张表共 ' + total + ' 行）';
      setExportMsg(msg);
      setToast(msg);
    } catch (e) {
      const msg = '导出失败：' + errText(e);
      setExportMsg(msg);
      setToast(msg);
    } finally {
      setExporting(false);
    }
  }, [setToast]);

  const onFile = useCallback(async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files && e.target.files[0];
    setResult(null);
    setImportError('');
    setConfirming(false);
    if (!file) {
      setPicked(null);
      return;
    }
    try {
      const text = await file.text();
      const parsed: unknown = JSON.parse(text);
      // 兼容两种文件：直接的备份对象，或包了一层 { data: 备份对象 }
      const data = isPlainObject(parsed) && isPlainObject(parsed.data) ? parsed.data : parsed;
      const counts = readCounts(data);
      if (!counts || !isPlainObject(data)) {
        setPicked(null);
        setParseError('不是 WordVault 备份 JSON：缺少 review_states / wrong_book / text_marks 等六张表数组');
        return;
      }
      setParseError('');
      setPicked({
        name: file.name,
        size: file.size,
        data: data as unknown as BackupData,
        counts,
        version: typeof data.version === 'number' ? data.version : null,
        exportedAt: typeof data.exported_at === 'string' ? data.exported_at : null,
      });
    } catch (err) {
      setPicked(null);
      setParseError('JSON 解析失败：' + errText(err));
    }
  }, []);

  const doImport = useCallback(async () => {
    if (!picked || importing) return;
    if (mode === 'replace' && !confirming) {
      setConfirming(true);
      return;
    }
    setImporting(true);
    setImportError('');
    try {
      const r = await api.importBackup(picked.data, mode);
      setResult(r);
      setConfirming(false);
      const total = TABLE_ZH.reduce((n, t) => n + (r.imported[t.key] || 0), 0);
      const msg = '导入完成（' + r.mode + '）：六张表共写入 ' + total + ' 行';
      setToast(msg);
      void loadStats();
    } catch (e) {
      const msg = '导入失败：' + errText(e);
      setImportError(msg);
      setToast(msg);
      setConfirming(false);
    } finally {
      setImporting(false);
    }
  }, [confirming, importing, loadStats, mode, picked, setToast]);

  const countTable = (counts: BackupCounts) => (
    <table className="tbl bk-counts">
      <thead>
        <tr>
          <th>表</th>
          <th>行数</th>
        </tr>
      </thead>
      <tbody>
        {TABLE_ZH.map((t) => (
          <tr key={t.key}>
            <td>{t.zh}</td>
            <td>{counts[t.key]}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );

  return (
    <div className={'backup-grid' + (compact ? ' compact' : '')} data-testid="backup-panel">
      <section className="backup-card" data-testid="backup-export-card">
        <h4 className="stats-h">导出学习数据</h4>
        <p className="bk-desc">
          调 GET <code>/api/export/backup</code>，导出六张用户表（复习状态 / 复习日志 / 错因 / 刷题会话 / 错题本 / 划词），
          不含词库与题库；JSON 可直接作为导入文件。
        </p>
        <div className="bk-actions">
          <button className="btn primary" data-testid="backup-export" disabled={exporting} onClick={() => void doExport()}>
            {exporting ? '导出中…' : '下载备份 JSON'}
          </button>
          {exportFile ? <span className="pane-sub" data-testid="backup-export-file">{exportFile}</span> : null}
        </div>
        {exportMsg ? <div className="ok-line" data-testid="backup-export-msg">{exportMsg}</div> : null}
        {exportCounts ? <div className="bk-counts-wrap">{countTable(exportCounts)}</div> : null}
      </section>

      <section className="backup-card" data-testid="backup-import-card">
        <h4 className="stats-h">导入学习数据</h4>
        <p className="bk-desc">
          选择上一步导出的 JSON → 预览各表行数 → 选择「合并」或「覆盖」→ 导入。 覆盖（replace）前后端会先把当前数据
          安全导出到 <code>data/backups/</code>，然后整体替换六张用户表。
        </p>
        <div className="bk-file-row">
          <input
            ref={fileRef}
            type="file"
            accept=".json,application/json"
            data-testid="backup-file"
            onChange={(e) => void onFile(e)}
          />
          <button className="btn btn-sm" data-testid="backup-file-clear" onClick={() => { setPicked(null); setParseError(''); setResult(null); if (fileRef.current) fileRef.current.value = ''; }}>
            清除
          </button>
        </div>
        {parseError ? <div className="err-line" data-testid="backup-parse-error">{parseError}</div> : null}

        {picked ? (
          <div className="bk-preview" data-testid="backup-preview">
            <div className="bk-file-meta">
              文件：<b>{picked.name}</b>（{Math.round(picked.size / 1024)} KB）
              {picked.version != null ? ' · version ' + picked.version : ''}
              {picked.exportedAt ? ' · 导出时间 ' + picked.exportedAt : ''}
            </div>
            {countTable(picked.counts)}
          </div>
        ) : null}

        <div className="bk-modes">
          <label className="bk-mode">
            <input
              type="radio"
              name="backup-mode"
              data-testid="backup-mode-merge"
              checked={mode === 'merge'}
              onChange={() => { setMode('merge'); setConfirming(false); setResult(null); }}
            />
            <span>合并 merge（按主键 upsert，保留本地多出来的记录）</span>
          </label>
          <label className="bk-mode">
            <input
              type="radio"
              name="backup-mode"
              data-testid="backup-mode-replace"
              checked={mode === 'replace'}
              onChange={() => { setMode('replace'); setConfirming(false); setResult(null); }}
            />
            <span className="danger-text">覆盖 replace（清空六张用户表后导入，可回滚到安全备份）</span>
          </label>
        </div>

        {mode === 'replace' ? (
          <div className="hint-line" data-testid="backup-replace-warn">
            ⚠ 覆盖会删除当前全部复习记录、刷题会话、错题本与划词，然后写入文件内容；导入前会自动生成安全备份。
          </div>
        ) : null}

        {confirming ? (
          <div className="bk-confirm" data-testid="backup-confirm">
            <b>确认覆盖导入？</b>
            <p>这会清空当前六张用户表并替换为所选文件的内容。后端会先写一份安全备份（路径随结果返回）。</p>
            <div className="row bk-confirm-row">
              <button className="btn" onClick={() => setConfirming(false)} disabled={importing}>
                取消
              </button>
              <button
                className="btn danger"
                data-testid="backup-import-confirm"
                disabled={importing}
                onClick={() => void doImport()}
              >
                {importing ? '导入中…' : '确认覆盖导入'}
              </button>
            </div>
          </div>
        ) : (
          <div className="bk-actions">
            <button
              className="btn primary"
              data-testid="backup-import"
              disabled={!picked || importing}
              onClick={() => void doImport()}
            >
              {importing ? '导入中…' : mode === 'replace' ? '导入（覆盖）' : '导入（合并）'}
            </button>
          </div>
        )}

        {importError ? <div className="err-line" data-testid="backup-import-error">{importError}</div> : null}

        {result ? (
          <div className="bk-result" data-testid="backup-result" data-mode={result.mode}>
            <b>导入完成（{result.mode}）</b>
            <div className="bk-imported">
              {TABLE_ZH.map((t) => (
                <span key={t.key} className="bk-imported-item">
                  {t.key} <b data-testid={'backup-imported-' + t.key}>{result.imported[t.key] || 0}</b>
                </span>
              ))}
            </div>
            <div className="bk-safety" data-testid="backup-safety">
              {result.safety_backup
                ? '安全备份：' + result.safety_backup + '（' + Math.round(result.safety_backup_bytes / 1024) + ' KB）'
                : 'merge 模式不写安全备份（只做 upsert）'}
            </div>
            <div className="bk-dir">备份目录：{result.backup_dir}</div>
          </div>
        ) : null}
      </section>
    </div>
  );
}
