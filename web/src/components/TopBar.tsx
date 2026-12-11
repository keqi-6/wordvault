import { useMemo } from 'react';
import { dueStarIds, useWV } from '../store';
import SearchBox from './SearchBox';
import LayerToggles from './LayerToggles';
import LayoutSwitcher from './LayoutSwitcher';

const MARK_LABEL: Record<string, string> = { none: '无', due: '到期', wrong: '错词' };

export default function TopBar() {
  const view = useWV((s) => s.view);
  const setView = useWV((s) => s.setView);
  const enterPractice = useWV((s) => s.enterPractice);
  const due = useWV((s) => s.dueCount);
  const backend = useWV((s) => s.backend);
  const reloadAll = useWV((s) => s.reloadAll);
  const selected = useWV((s) => s.selected);
  const goTo = useWV((s) => s.goTo);
  const displayMode = useWV((s) => s.displayMode);
  const setDisplayMode = useWV((s) => s.setDisplayMode);
  const stars = useWV((s) => s.stars);
  // M4 星空标记：无/到期/错词（按钮循环）。到期集合按 /api/sky 的 due 字段与 now 判断，
  // 错词集合来自错题本未解决错题的 word_id；标记只是渲染层视觉，不改 strength。
  const markMode = useWV((s) => s.markMode);
  const cycleMarkMode = useWV((s) => s.cycleMarkMode);
  const wrongWordIds = useWV((s) => s.wrongWordIds);
  const wrongOpenItems = useWV((s) => s.wrongOpenItems);
  const dueMarkCount = useMemo(() => dueStarIds(stars).size, [stars]);
  const wrongMarkCount = wrongWordIds.length;
  const wrongUnmapped = useMemo(() => wrongOpenItems.filter((it) => it.word_id == null).length, [wrongOpenItems]);
  // 有记忆强度数据的词数。全新库里是 0 → 两种显示模式本来就一样，明确告诉用户不是点错了。
  const learned = useMemo(() => stars.reduce((n, s) => n + ((s.strength || 0) > 0 ? 1 : 0), 0), [stars]);

  return (
    <header className="topbar">
      <div className="brand" onClick={() => goTo(0)} title="回到全景">
        <span className="brand-cn">词穹</span>
        <span className="brand-en">WordVault</span>
        <span className="brand-sub">六级词汇关系词典</span>
      </div>

      <SearchBox />

      <LayoutSwitcher />

      <button
        className={'due-badge' + (due > 0 ? ' hot' : '')}
        onClick={() => setView('review')}
        title={'今日到期 ' + due + ' 个 · 点击进入复习'}
      >
        到期 <b>{due}</b>
      </button>

      <button
        className={'mode-btn mark-btn' + (markMode !== 'none' ? ' on mark-' + markMode : '')}
        data-testid="mark-toggle"
        data-mark-mode={markMode}
        onClick={() => cycleMarkMode()}
        title={
          '星空标记（只影响显示，不改变记忆强度）：点击循环 无 → 到期 → 错词\n' +
          '到期 ' + dueMarkCount + ' 词（金色环，按 /api/sky 的 due 字段与当前时间判断）\n' +
          '错词 ' + wrongMarkCount + ' 词（玫红环；错题里 ' + wrongUnmapped + ' 道没有词形映射，只覆盖 cloze 答案词）'
        }
      >
        <span className="mark-label">标记：{MARK_LABEL[markMode] || '无'}</span>
        <span className="mark-counts">
          到期 <b data-testid="mark-due-count">{dueMarkCount}</b> · 错词 <b data-testid="mark-wrong-count">{wrongMarkCount}</b>
        </span>
      </button>

      <button
        className="mode-btn"
        title={
          displayMode === 'bright'
            ? '当前：全亮（所有词一样亮，和"背没背过"无关）· 点击切到记忆强度'
            : '当前：记忆强度（亮度随掌握程度变化，但有高下限）· 点击切回全亮'
        }
        onClick={() => setDisplayMode(displayMode === 'bright' ? 'strength' : 'bright')}
      >
        显示：{displayMode === 'bright' ? '全亮' : '记忆强度'}
      </button>

      {displayMode === 'strength' && learned < 100 ? (
        <span className="mode-hint" title={'当前只有 ' + learned + ' 个词有记忆强度数据'}>
          学习记录还少（{learned} 词），两种模式差异很小
        </span>
      ) : null}

      <LayerToggles />

      <nav className="nav">
        <button className={'btn' + (view === 'sky' ? ' active' : '')} data-view="sky" onClick={() => setView('sky')}>
          星空
        </button>
        <button className={'btn' + (view === 'review' ? ' active' : '')} data-view="review" onClick={() => setView('review')}>
          复习
        </button>
        <button className={'btn' + (view === 'practice' ? ' active' : '')} data-view="practice" onClick={() => enterPractice()}>
          刷题
        </button>
        <button
          className={'btn' + (view === 'wrongbook' ? ' active' : '')}
          data-view="wrongbook"
          onClick={() => setView('wrongbook')}
          title="错题本 / 划词生词本 / 学习数据备份"
        >
          错题本
        </button>
        <button className={'btn' + (view === 'stats' ? ' active' : '')} data-view="stats" onClick={() => setView('stats')}>
          统计
        </button>
        <button className={'btn' + (view === 'assessment' ? ' active' : '')} data-view="assessment" onClick={() => setView('assessment')}>
          初始自评
        </button>
      </nav>

      <div className="status" title={backend === 'up' ? '后端已连接' : '后端未连接'}>
        <span className={'status-dot ' + backend} />
        {selected ? <span className="status-lemma">{selected}</span> : null}
        <button className="btn btn-sm" onClick={() => void reloadAll()} title="重新拉取 /api/health 与 /api/sky">
          重连
        </button>
      </div>
    </header>
  );
}
