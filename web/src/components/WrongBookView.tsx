// 错题本（M3）：错题重做 / 划词生词本 / 学习数据备份恢复。
// 数据来自 GET /api/practice/wrong、GET /api/marks、GET /api/export/backup；
// 动作走 POST /api/practice/redo、POST /api/marks/:id/add-to-review、DELETE /api/marks/:id、
// POST /api/import/backup。重做会话通过 store.enterPractice(sessionId,'wrongbook') 进入 PracticeView。
import { useState } from 'react';
import { useWV } from '../store';
import WrongTab from './wrongbook/WrongTab';
import MarksTab from './wrongbook/MarksTab';
import BackupPanel from './wrongbook/BackupPanel';

type Tab = 'wrong' | 'marks' | 'backup';

const TABS: { key: Tab; zh: string; sub: string }[] = [
  { key: 'wrong', zh: '错题', sub: '答错自动入本，答对且未看答案才算掌握' },
  { key: 'marks', zh: '划词', sub: '真题材料里划出的生词' },
  { key: 'backup', zh: '备份', sub: '学习数据导出/导入' },
];

export default function WrongBookView({ onClose }: { onClose: () => void }) {
  const [tab, setTab] = useState<Tab>('wrong');
  const enterPractice = useWV((s) => s.enterPractice);
  const openSession = (sessionId: number) => enterPractice(sessionId, 'wrongbook');

  return (
    <div className="overlay" data-testid="wrongbook-view">
      <div className="panel wrongbook-panel">
        <div className="panel-head">
          <div>
            <b>错题本</b>
            <span className="panel-sub">错题重做 · 划词生词本 · 学习数据备份</span>
          </div>
          <div className="panel-actions">
            <button className="btn btn-sm" data-testid="wrongbook-close" onClick={onClose}>
              返回星空
            </button>
          </div>
        </div>

        <div className="ptabs wrongbook-tabs" data-testid="wrongbook-tabs">
          {TABS.map((t) => (
            <button
              key={t.key}
              className={'ptab' + (tab === t.key ? ' active' : '')}
              data-tab={t.key}
              title={t.sub}
              onClick={() => setTab(t.key)}
            >
              {t.zh}
            </button>
          ))}
          <span className="pane-sub wb-tab-sub">{TABS.find((t) => t.key === tab)?.sub}</span>
        </div>

        <div className="panel-body wrongbook-body">
          {tab === 'wrong' ? <WrongTab onOpenSession={openSession} /> : null}
          {tab === 'marks' ? <MarksTab /> : null}
          {tab === 'backup' ? <BackupPanel /> : null}
        </div>
      </div>
    </div>
  );
}
