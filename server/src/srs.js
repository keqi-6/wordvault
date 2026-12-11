// 间隔规则表：阶梯 1/2/4/7/15/30 天，答对升一级，答错退一级。
export const LEVEL_DAYS = [0, 1, 2, 4, 7, 15, 30];
export const MAX_LEVEL = 6;

// 题型与错误类型的对应
export const ITEM_ERROR = {
  meaning_en2zh: "meaning",
  meaning_zh2en: "meaning",
  context: "meaning",
  spelling: "spelling",
  listening: "listening",
  collocation: "collocation",
  register: "register",
};

// 每种错误类型对应的补练题型
export const ERROR_REMEDY = {
  meaning: ["meaning_en2zh", "context", "meaning_zh2en"],
  spelling: ["spelling"],
  listening: ["listening"],
  collocation: ["collocation"],
  register: ["collocation"],
};

// 前端目前能渲染的题型。listening 的数据仍在 quiz_items 里（500 句），但本轮不接入：
// 前端还没有音频题设计（task-8 再定），所以它既不进基础池、也不作为补救题被抽出。
export const ENABLED_ITEM_TYPES = ["meaning_en2zh", "meaning_zh2en", "context", "spelling", "collocation"];

// 每种 level 的基础题型池（M0 task-1）。错误类型的补救题会插到池子前面，见 pickItemTypes。
// L0–1 先建立词义；L2–3 加拼写/搭配；L4–6 以输出为主，中译英才进池。
export const BASE_TYPES_BY_LEVEL = [
  ["meaning_en2zh", "context", "spelling"],
  ["meaning_en2zh", "context", "spelling"],
  ["meaning_en2zh", "spelling", "collocation", "context"],
  ["meaning_en2zh", "spelling", "collocation", "context"],
  ["spelling", "collocation", "context", "meaning_zh2en"],
  ["spelling", "collocation", "context", "meaning_zh2en"],
  ["spelling", "collocation", "context", "meaning_zh2en"],
];

export function baseTypesForLevel(level) {
  const lv = Math.max(0, Math.min(MAX_LEVEL, Number(level) || 0));
  return [...BASE_TYPES_BY_LEVEL[lv]];
}

export function nextLevel(level, correct) {
  const lv = Number(level) || 0;
  return correct ? Math.min(lv + 1, MAX_LEVEL) : Math.max(lv - 1, 0);
}

// 统一成 UTC 的 YYYY-MM-DDTHH:MM:SSZ（不带毫秒），否则和数据库里的字符串比较会错位
export function isoUtc(d = new Date()) {
  return d.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

export function dueAt(level, from = new Date()) {
  const days = LEVEL_DAYS[Math.max(0, Math.min(MAX_LEVEL, Number(level) || 0))];
  return isoUtc(new Date(from.getTime() + days * 86400000));
}

// 记忆强度 = 星光亮度（0..1）
export function strengthOf(level, streak, correct) {
  const lv = Math.max(0, Math.min(MAX_LEVEL, Number(level) || 0));
  const st = Math.max(0, Math.min(3, Number(streak) || 0));
  let s = (lv / MAX_LEVEL) * 0.75 + (st / 3) * 0.25;
  if (correct === false) s = Math.max(0.05, s * 0.6);
  return Math.max(0, Math.min(1, Number(s.toFixed(4))));
}

// 为某个词挑选本轮 2-3 道题（旧签名是 (weakest, base)，base 由调用方固定传入，
// 导致错误类型永远排在固定 base 之后又被 slice 掉；这里改成按 level 取基础池）。
// 顺序：
//   1) 错误类型优先 —— weakest 由 error_stats 按 cnt 降序传入，最常错的类型排到本轮首题；
//   2) 按 level 的基础题型池补足；
//   3) 只取前 3 道。
export function pickItemTypes(weakest = [], level = 0) {
  const types = [];
  for (const err of weakest || []) {
    for (const t of ERROR_REMEDY[err] || []) {
      if (ENABLED_ITEM_TYPES.includes(t) && !types.includes(t)) types.push(t);
    }
  }
  for (const t of baseTypesForLevel(level)) {
    if (!types.includes(t)) types.push(t);
  }
  return types.slice(0, 3);
}
