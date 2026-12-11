// 词穹 WordVault —— 复习题的「词素拆解 + 关系提示」动态生成（M4 task-10）
//
// 设计约束（docs/实现蓝图.md §7 / §7.2，docs/实现说明与偏差记录.md §11）：
//   - 只读：仅 SELECT wordvault.db 的 morphemes / relations / words，不建表、不改 schema、不写库；
//   - explanation 由服务端即时生成，不落库：morphemes 匹配 words.prefix/root/suffix（大小写不敏感、
//     去连字符、支持 'ate,ion' 这样的逗号复合后缀），命中多少写多少；morphemes 没有的字段**省略**，
//     绝不按字母猜词素含义；
//   - 关系提示只取 relations 的 morphology（同源/派生）与 semantic（近义/反义）两层，
//     scenario（搭配/情景）留给星空，不进复习提示；
//   - 每个 review item 都带 explanation（无数据时为空串）与可选 relations；
//   - 答错提示 hints 的契约：{lemma, layer, kind, translation, error_type}，最多 2 条，
//     morphology 优先、semantic 次之；没有关系时返回 []。
//
// 词素数据来自 data/build/morphemes.json（530 条：prefix/root/suffix），关系边 121,612 条。
const RELATION_LAYERS = new Set(['morphology', 'semantic']);

const MORPHEME_KINDS = ['prefix', 'root', 'suffix'];

// 词素/词缀字段的可能写法：'im' / 'IM' / 'in-' / '-tion' / 'a,es' / 'al,ly'。
// 统一小写 + 去掉非 a-z 字符后按逗号/分号/斜杠/空白切开，逐段查 morphemes。
function normalizeMorpheme(value) {
  return String(value == null ? '' : value).toLowerCase().replace(/[^a-z]/g, '');
}

function splitField(value) {
  return String(value == null ? '' : value)
    .split(/[,;/]+/)
    .map(normalizeMorpheme)
    .filter(Boolean);
}

// 每条释义只取第一行、第一个义项，避免解析里塞进整段词典释义。
function shortTranslation(translation, maxLen = 24) {
  const first = String(translation == null ? '' : translation).split('\n')[0].trim();
  if (!first) return '';
  const firstSense = first.split(/[；;]/)[0].split(', ')[0].trim() || first;
  return firstSense.length > maxLen ? firstSense.slice(0, maxLen) + '…' : firstSense;
}

function relationLabel(rel) {
  if (rel.layer === 'morphology') return '同源';
  if (rel.kind === 'antonym') return '反义';
  return '近义';
}

/**
 * 复习解析服务。创建时只 catch 一次 morphemes 全表（530 行，内存驻留）；
 * 每词查询一次 relations（走 (src_id) 索引，queue 一批 20 词即 20 次查询）。
 */
export function createExplainService(db, { log = console.log } = {}) {
  const state = {
    morphemes: null,        // { prefix: Map<key, [{morpheme, meaning}]>, root:..., suffix:... }
    morphemeError: '',
    relStmt: null,
    relError: '',
  };

  function morphemeMap() {
    if (state.morphemes) return state.morphemes;
    const map = { prefix: new Map(), root: new Map(), suffix: new Map() };
    try {
      const rows = db.prepare('SELECT morpheme, kind, meaning FROM morphemes').all();
      for (const row of rows) {
        const kind = String(row.kind || '');
        if (!map[kind]) continue;
        const key = normalizeMorpheme(row.morpheme);
        if (!key) continue;
        const meaning = String(row.meaning == null ? '' : row.meaning).trim();
        if (!meaning) continue;
        if (!map[kind].has(key)) map[kind].set(key, []);
        map[kind].get(key).push({ morpheme: String(row.morpheme || '').trim(), meaning });
      }
    } catch (err) {
      // 旧库/精简库没有 morphemes：解析整体降级为空串，不阻塞复习
      state.morphemeError = String(err && err.message ? err.message : err);
      log('[explain] ⚠️ 读取 morphemes 失败，explanation 降级为空: ' + state.morphemeError);
    }
    state.morphemes = map;
    return map;
  }

  /** 按 words.prefix/root/suffix 匹配 morphemes，返回 [{kind, morpheme, meaning}]。 */
  function decomposition(wordRow) {
    if (!wordRow) return [];
    const map = morphemeMap();
    const out = [];
    const seen = new Set();
    for (const kind of MORPHEME_KINDS) {
      for (const part of splitField(wordRow[kind])) {
        const hits = map[kind] && map[kind].get(part);
        if (!hits) continue;
        for (const hit of hits) {
          const key = kind + ':' + hit.morpheme.toLowerCase();
          if (seen.has(key)) continue;
          seen.add(key);
          out.push({ kind, morpheme: hit.morpheme, meaning: hit.meaning });
        }
      }
    }
    return out;
  }

  function relStatement() {
    if (state.relStmt) return state.relStmt;
    try {
      state.relStmt = db.prepare(
        'SELECT r.layer, r.kind, r.weight, w.lemma, w.translation ' +
        'FROM relations r JOIN words w ON w.id = r.dst_id ' +
        "WHERE r.src_id = ? AND r.layer IN ('morphology', 'semantic') " +
        "  AND w.translation != '' " +
        'ORDER BY CASE r.layer WHEN \'morphology\' THEN 0 ELSE 1 END, ' +
        "  CASE r.kind WHEN 'root_family' THEN 0 WHEN 'derivational' THEN 1 " +
        "            WHEN 'synonym' THEN 2 WHEN 'near' THEN 3 ELSE 4 END, " +
        '  r.weight DESC, w.lemma LIMIT 40',
      );
    } catch (err) {
      state.relError = String(err && err.message ? err.message : err);
      log('[explain] ⚠️ 关系查询不可用: ' + state.relError);
      state.relStmt = null;
    }
    return state.relStmt;
  }

  /**
   * 取该词的关系词：形态优先、语义次之，尽量各取一条组成 1–2 条。
   * 返回 [{lemma, layer, kind, translation}]；没有可用关系时 []。
   */
  function relationsOf(wordRow, limit = 2) {
    const max = Math.max(1, Number(limit) || 2);
    const stmt = relStatement();
    if (!stmt || !wordRow || !wordRow.id) return [];
    let rows = [];
    try {
      rows = stmt.all(wordRow.id);
    } catch (err) {
      return [];
    }
    const morphology = [];
    const semantic = [];
    const seen = new Set([String(wordRow.lemma || '').toLowerCase()]);
    for (const row of rows) {
      const lemma = String(row.lemma || '').trim();
      if (!lemma) continue;
      const key = lemma.toLowerCase();
      if (seen.has(key)) continue;
      const translation = shortTranslation(row.translation);
      if (!translation) continue;
      seen.add(key);
      const rel = { lemma, layer: row.layer, kind: row.kind, translation };
      if (row.layer === 'morphology') morphology.push(rel);
      else if (RELATION_LAYERS.has(row.layer)) semantic.push(rel);
    }
    // morphology 优先，其次 semantic；不足时用同层第二条补足
    const out = [];
    if (morphology[0]) out.push(morphology[0]);
    if (semantic[0]) out.push(semantic[0]);
    for (const rel of [...morphology.slice(1), ...semantic.slice(1)]) {
      if (out.length >= max) break;
      out.push(rel);
    }
    return out.slice(0, max);
  }

  function morphemeText(parts) {
    return parts.map((p) => {
      if (p.kind === 'prefix') return `前缀 ${p.morpheme}-（${p.meaning}）`;
      if (p.kind === 'suffix') return `后缀 -${p.morpheme}（${p.meaning}）`;
      return `词根 ${p.morpheme}（${p.meaning}）`;
    });
  }

  /**
   * 生成一个词的解析：
   *   { explanation: string, relations: [{lemma, layer, kind, translation}] }
   * explanation 例：'前缀 in-（不；进入…）；词根 volve（卷、转）。同源：involvement（n. 参与）'
   */
  function explainWord(wordRow) {
    if (!wordRow) return { explanation: '', relations: [] };
    const parts = morphemeText(decomposition(wordRow));
    const relations = relationsOf(wordRow, 2);
    const sentences = [];
    if (parts.length) sentences.push(parts.join('；'));
    if (relations.length) sentences.push(relations.map((r) => `${relationLabel(r)}：${r.lemma}（${r.translation}）`).join('；'));
    return { explanation: sentences.join('。'), relations };
  }

  /**
   * 答错的关系提示：只在该词本轮确实有错题时调用。
   * errorTypes 为本轮错题对应的错误类型（meaning/spelling/...），写进每条 hints 的 error_type，
   * 让前端知道这条提示是给哪类错题看的。
   */
  function hintsForWord(wordRowOrId, errorTypes = []) {
    const wordRow = typeof wordRowOrId === 'object' && wordRowOrId
      ? wordRowOrId
      : db.prepare('SELECT id, lemma FROM words WHERE id = ?').get(wordRowOrId);
    if (!wordRow) return [];
    const errorType = String((errorTypes && errorTypes[0]) || '');
    return relationsOf(wordRow, 2).map((rel) => ({
      lemma: rel.lemma,
      layer: rel.layer,
      kind: rel.kind,
      translation: rel.translation,
      error_type: errorType,
    }));
  }

  return {
    explainWord,
    hintsForWord,
    relationsOf,
    decomposition,
    // 供调试/验证观察词素表是否已加载（不参与业务逻辑）
    get morphemeCount() {
      const map = morphemeMap();
      return map.prefix.size + map.root.size + map.suffix.size;
    },
  };
}
