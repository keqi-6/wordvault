// 词穹 WordVault · 视觉居中 / 拖拽保护 / 回归 验收脚本（headless Edge + CDP）
//
// 用法：
//   1) 复制真实库到临时目录（脚本只读校验真实库，不写它）：
//        $env:TEMP\wv-visual\wordvault.db  <- data\wordvault.db
//   2) 启动后端（用副本库）：
//        $env:WORDVAULT_DB="$env:TEMP\wv-visual\wordvault.db"; $env:PORT="8796"; node server/src/index.js
//   3) npm --prefix web run build   （脚本测的是后端伺服的 web/dist 构建产物）
//   4) node scripts/verify_visual_center.mjs [--url=http://127.0.0.1:8796/] [--shots=<dir>] [--strict]
//
// 验收口径（见 docs/接续说明.md §五/§六）：
//   - 路径 A：从 L0 搜索首词 → 在**画布**点它的一个联系星（标签/星点）→ 等 8.5s 读 HUD「选中词 x…（偏 …%）」
//   - 路径 B：同一首词 → 在**右侧面板**点同名联系词 chip → 等 8.5s 读同一字段
//   - 两条路径都必须 |偏| < 5%（要求：2 个词 × 2 次）
//   - 硬指标：关系连线「在框内 M」必须等于「连线 N」
//   - 拖拽保护：选中后拖拽相机，3s 后与再等 5s 的相机目标必须不变（wanted theta/phi/radius/target），
//     且 HUD 对齐判据显示「挡:userMoved」、偏移不回落（自动对齐没有抢相机）
//   - 回归：Esc / 点空白返回、双击复位、星相切换、选中→取消→重选幂等、到期/错词标记按钮
//   - 无 console error / 无未捕获异常；真实库 data/wordvault.db 的 SHA256 前后一致
//
// 说明：本脚本通过 React fiber 读取 SkyView 的调试 ctx（只读），用于取得星点投影坐标与相机状态，
// 不修改页面代码。若前端升级导致 hook 结构变化，脚本会明确报错而不是静默跳过。
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const args = new Map();
for (const a of process.argv.slice(2)) {
  const m = /^--([^=]+)(?:=(.*))?$/.exec(a);
  if (m) args.set(m[1], m[2] === undefined ? 'true' : m[2]);
}
const URL = args.get('url') || 'http://127.0.0.1:8796/';
const SHOTS = args.get('shots') || path.join(process.env.TEMP || '.', 'wv-visual');
const STRICT = args.get('strict') === 'true';
const EDGE = args.get('edge') || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const CDP_PORT = Number(args.get('port') || 9351);
const W = 1570;
const H = 758;
const WAIT_MS = 8500; // 每次选中后等相机收敛（8–10s，按 §五 复现序列）
const DB_REAL = path.resolve('data', 'wordvault.db');
const DB_TMP = path.join(process.env.TEMP || '.', 'wv-visual', 'wordvault.db');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
fs.mkdirSync(SHOTS, { recursive: true });

const checks = [];
function check(name, ok, detail) {
  checks.push({ name, ok, detail });
  console.log((ok ? 'PASS ' : 'FAIL ') + name + ' :: ' + detail);
}
function sha256(file) {
  try {
    const h = crypto.createHash('sha256');
    h.update(fs.readFileSync(file));
    return h.digest('hex');
  } catch {
    return '(missing)';
  }
}

const realDbHash0 = sha256(DB_REAL);
console.log('真实库 SHA256（前）: ' + realDbHash0);

// ---------------------------------------------------------------- 启动 headless Edge
if (!fs.existsSync(EDGE)) throw new Error('找不到 Edge: ' + EDGE);
const userDataDir = path.join(process.env.TEMP || '.', 'wv-vc-' + Date.now());
const proc = spawn(EDGE, [
  '--headless=new', '--no-sandbox', '--hide-scrollbars', '--window-size=1600,900',
  '--use-angle=default', '--remote-debugging-port=' + CDP_PORT, '--user-data-dir=' + userDataDir, 'about:blank',
], { stdio: 'ignore' });

const logs = [];
async function firstTarget() {
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch('http://127.0.0.1:' + CDP_PORT + '/json/list');
      const j = await r.json();
      const p = j.find((t) => t.type === 'page');
      if (p) return p;
    } catch (e) { /* 等 CDP 起来 */ }
    await sleep(500);
  }
  throw new Error('CDP 未就绪');
}
const page = await firstTarget();
const ws = new WebSocket(page.webSocketDebuggerUrl);
let msgId = 0;
const pending = new Map();
ws.addEventListener('message', (ev) => {
  const m = JSON.parse(ev.data);
  if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
  if (m.method === 'Runtime.exceptionThrown') {
    const d = m.params.exceptionDetails;
    logs.push('EXC: ' + ((d.exception && d.exception.description) || d.text));
  }
  if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') {
    logs.push('ERR: ' + m.params.args.map((a) => a.value || a.description || '').join(' '));
  }
});
await new Promise((r) => ws.addEventListener('open', r));
function send(method, params) {
  return new Promise((resolve) => {
    const id = ++msgId;
    pending.set(id, resolve);
    ws.send(JSON.stringify({ id, method, params: params || {} }));
  });
}
await send('Runtime.enable');
await send('Page.enable');
await send('Network.enable');
await send('Network.setCacheDisabled', { cacheDisabled: true });
// 固定精确视口：1570×758（--window-size 是外框，headless 内容区会小一圈，所以用 Emulation 覆盖）
await send('Emulation.setDeviceMetricsOverride', { width: W, height: H, deviceScaleFactor: 1, mobile: false });
await send('Page.navigate', { url: URL });

async function ev(expr) {
  const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
  if (r.result && r.result.exceptionDetails) throw new Error('页面求值异常: ' + JSON.stringify(r.result.exceptionDetails).slice(0, 300));
  return r.result && r.result.result && r.result.result.value;
}
async function waitFor(expr, timeoutMs, label) {
  const t0 = Date.now();
  let last = null;
  while (Date.now() - t0 < timeoutMs) {
    last = await ev(expr);
    if (last) return last;
    await sleep(200);
  }
  throw new Error('等待超时: ' + label + ' / 最后值=' + JSON.stringify(last));
}
async function shot(name) {
  const s = await send('Page.captureScreenshot', { format: 'png' });
  if (!s.result || !s.result.data) return null;
  const p = path.join(SHOTS, name);
  fs.writeFileSync(p, Buffer.from(s.result.data, 'base64'));
  return p;
}
async function click(x, y) {
  await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none', clickCount: 0 });
  await sleep(25);
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
  await sleep(35);
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
  await sleep(150);
}
async function dblclick(x, y) {
  await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none', clickCount: 0 });
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
  await sleep(80);
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 2 });
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 2 });
  await sleep(200);
}
/** 真实拖拽：按下 → 多帧移动（steps 帧，每帧>1px）→ 松开。用于验证「累计位移>6px 且持续>2帧」判据。 */
async function drag(x0, y0, dx, dy, steps = 8) {
  await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: x0, y: y0, button: 'none', clickCount: 0 });
  await sleep(30);
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: x0, y: y0, button: 'left', clickCount: 1 });
  await sleep(60);
  for (let i = 1; i <= steps; i++) {
    await send('Input.dispatchMouseEvent', {
      type: 'mouseMoved', x: x0 + (dx * i) / steps, y: y0 + (dy * i) / steps, button: 'left', buttons: 1,
    });
    await sleep(45);
  }
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: x0 + dx, y: y0 + dy, button: 'left', buttons: 0, clickCount: 1 });
  await sleep(120);
}
async function pressEscape() {
  await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 });
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 });
  await sleep(500);
}

// ---------------------------------------------------------------- 页面探针（React fiber，只读）
const CTX = `(() => {
  const host = document.querySelector('.sky-view');
  if (!host) return null;
  const k = Object.keys(host).find((k) => k.startsWith('__reactFiber$'));
  if (!k) return null;
  let f = host[k].return;
  if (!f) return null;
  let h = f.memoizedState;
  for (let i = 0; i < 2 && h; i++) h = h.next; // mountRef / hudRef / ctxRef
  const cur = h && h.memoizedState && h.memoizedState.current;
  return cur && cur.cam && cur.sky ? cur : null;
})()`;
const HUD = `document.querySelector('.sky-hud')?.textContent || ''`;
const SELECTED = `document.querySelector('.wp-lemma')?.textContent || ''`;
const CAM = `(() => { const c = ${CTX}; return c ? c.cam.getState() : null; })()`;
const DIAG = `(() => {
  const c = ${CTX};
  if (!c) return null;
  const last = c.cam.lastUserInput();
  return {
    selOffPct: +c.selOffPct.toFixed(2), alignBlock: c.alignBlock, alignSinceSelect: c.alignSinceSelect,
    reassertCount: c.reassertCount, motionActive: c.motionActive, lastInput: Math.round(last),
    selectedAt: Math.round(c.selectedAt), clickOrDragCounted: last > c.selectedAt,
    panelW: Math.round(c.panelW), widthCss: Math.round(c.widthCss),
    selScreenX: Math.round(c.selScreenX), viewCenterX: Math.round(c.viewCenterX),
    panelLeft: Math.round(c.widthCss - c.panelW),
  };
})()`;
/** 把一组 lemma 的星点/标签投影到屏幕，返回可点击点（只读 ctx） */
const PROJECT = `(lemmas) => {
  const c = ${CTX};
  if (!c) return { error: 'no ctx' };
  const hm = c.camera.matrixWorldInverse.elements;
  const pm = c.camera.projectionMatrix.elements;
  const W = c.widthCss, H = c.heightCss;
  const proj = (v) => {
    const x = v.x, y = v.y, z = v.z;
    const vx = hm[0]*x+hm[4]*y+hm[8]*z+hm[12], vy = hm[1]*x+hm[5]*y+hm[9]*z+hm[13];
    const vz = hm[2]*x+hm[6]*y+hm[10]*z+hm[14], vw = hm[3]*x+hm[7]*y+hm[11]*z+hm[15];
    const cx = pm[0]*vx+pm[4]*vy+pm[8]*vz+pm[12]*vw, cy = pm[1]*vx+pm[5]*vy+pm[9]*vz+pm[13]*vw;
    const cw = pm[3]*vx+pm[7]*vy+pm[11]*vz+pm[15]*vw;
    if (!cw || cw <= 0) return null;
    return { x: (cx/cw*0.5+0.5)*W, y: (-cy/cw*0.5+0.5)*H };
  };
  const byLemma = new Map();
  for (const s of c.stars) byLemma.set(s.lemma, s);
  const out = [];
  for (const lemma of lemmas) {
    const st = byLemma.get(lemma);
    const p = st && c.sky.posById.get(st.id);
    if (!p) continue;
    const s = proj(p);
    if (!s) continue;
    // 命中点：优先用该词的可见标签中心（pickLabel 会先命中标签），否则用星点本身
    let hit = { x: s.x, y: s.y, via: 'star' };
    for (const it of c.labels) {
      if (it.kind !== 'word' || it.key !== lemma || !it.sprite.visible) continue;
      const top = it.centerY === 0 ? s.y - it.h : s.y - it.h / 2;
      hit = { x: s.x, y: top + it.h / 2, via: 'label' };
      break;
    }
    out.push({ lemma, starX: Math.round(s.x), starY: Math.round(s.y), hitX: Math.round(hit.x), hitY: Math.round(hit.y), via: hit.via });
  }
  return { W, H, panelW: c.panelW, panelLeft: c.widthCss - c.panelW, points: out };
}`;
/** 在可见画布内找一个「附近没有星点、也没有可见标签」的空白点（点空白返回用） */
const BLANK = `(() => {
  const c = ${CTX};
  if (!c) return null;
  const hm = c.camera.matrixWorldInverse.elements;
  const pm = c.camera.projectionMatrix.elements;
  const W = c.widthCss, H = c.heightCss;
  const proj = (v) => {
    const x = v.x, y = v.y, z = v.z;
    const vx = hm[0]*x+hm[4]*y+hm[8]*z+hm[12], vy = hm[1]*x+hm[5]*y+hm[9]*z+hm[13];
    const vz = hm[2]*x+hm[6]*y+hm[10]*z+hm[14], vw = hm[3]*x+hm[7]*y+hm[11]*z+hm[15];
    const cx = pm[0]*vx+pm[4]*vy+pm[8]*vz+pm[12]*vw, cy = pm[1]*vx+pm[5]*vy+pm[9]*vz+pm[13]*vw;
    const cw = pm[3]*vx+pm[7]*vy+pm[11]*vz+pm[15]*vw;
    if (!cw || cw <= 0) return null;
    return { x: (cx/cw*0.5+0.5)*W, y: (-cy/cw*0.5+0.5)*H };
  };
  const stars = [];
  for (const s of c.stars) { const p = c.sky.posById.get(s.id); if (p) { const q = proj(p); if (q) stars.push(q); } }
  const labels = c.labels.filter((it) => it.sprite.visible).map((it) => { const q = proj(it.pos); return q ? { x: q.x, y: q.y, w: it.w, h: it.h } : null; }).filter(Boolean);
  const limit = c.widthCss - c.panelW;
  const step = 26;
  for (let y = 130; y < H - 70; y += step) {
    for (let x = 24; x < limit - 24; x += step) {
      let ok = true;
      for (const q of stars) { if (Math.abs(q.x - x) < 18 && Math.abs(q.y - y) < 18) { ok = false; break; } }
      if (!ok) continue;
      for (const l of labels) { if (Math.abs(l.x - x) < l.w / 2 + 8 && Math.abs(l.y - y) < l.h / 2 + 8) { ok = false; break; } }
      if (ok) return { x, y, panelLeft: limit };
    }
  }
  return null;
})()`;

// ---------------------------------------------------------------- 基础等待
await waitFor(`document.querySelector('.sky-hud') && /星点 全库 \\d+/.test(${HUD})`, 60000, 'HUD 星点出现');
await sleep(2500);
let hud0 = await ev(HUD);
console.log('HUD(L0): ' + hud0.slice(0, 220));
const ctxOk = await ev(`!!(${CTX})`);
check('调试探针可读取 SkyView ctx', ctxOk === true, 'React fiber 只读探针');
const health = await (await fetch(URL.replace(/\/$/, '') + '/api/health')).json();
check('后端使用临时副本库（不写真实库）', String(health.db || '').toLowerCase().includes('wv-visual'), 'db=' + health.db);
check('后端题库可用', !!(health.examDb && health.examDb.status === 'ok'), 'exam=' + (health.examDb && health.examDb.status));
const vis = await ev('({w:innerWidth,h:innerHeight})');
check('视口 = 1570×758', vis.w === W && vis.h === H, JSON.stringify(vis));

// ---------------------------------------------------------------- 小工具：选择/读数
function parseSelOff(t) {
  const m = /选中词 x(-?\d+)（偏 (-?\d+(?:\.\d+)?)%）/.exec(t || '');
  return m ? { x: Number(m[1]), off: Number(m[2]) } : null;
}
function parseEdges(t) {
  const m = /关系 连线 (\d+)（在框内 (\d+)）/.exec(t || '');
  return m ? { n: Number(m[1]), inFrame: Number(m[2]) } : null;
}
async function selectBySearch(lemma) {
  const box = await ev(`(() => {
    const i = document.querySelector('.search-input');
    const r = i.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  })()`);
  await click(box.x, box.y);
  await ev(`document.querySelector('.search-input').select()`);
  await send('Input.insertText', { text: lemma });
  const row = await waitFor(`(() => {
    const rows = [...document.querySelectorAll('.search-row')];
    const r = rows.find((r) => r.querySelector('.search-lemma')?.textContent === '${lemma}');
    if (!r) return null;
    const b = r.getBoundingClientRect();
    return { x: b.x + b.width / 2, y: b.y + b.height / 2 };
  })()`, 9000, '搜索行 ' + lemma);
  await click(row.x, row.y);
  await sleep(600);
}
async function resetL0() {
  const b = await ev(`(() => {
    const e = document.querySelector('.brand');
    const r = e.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  })()`);
  await click(b.x, b.y);
  await sleep(2200);
  const hud = await ev(HUD);
  return hud.includes('选中词') ? null : hud;
}
async function readState(tag) {
  const hud = await ev(HUD);
  const diag = await ev(DIAG);
  return { tag, hud, off: parseSelOff(hud), edges: parseEdges(hud), diag, fps: (() => { const m = /(\d+) fps/.exec(hud || ''); return m ? Number(m[1]) : null; })() };
}
/** 只取联系词 chip 列表（右侧面板） */
async function relChips() {
  return await ev("[...document.querySelectorAll('.wordpanel .chip.rel .chip-lemma')].map((e) => e.textContent)");
}
async function selectedLemma() {
  return await ev(SELECTED);
}

// ---------------------------------------------------------------- 路径 A/B 测量
const plan = [
  { first: 'biological', target: 'biology', reps: 2 },
  { first: 'emit', target: '', reps: 2 }, // 目标自动选：第一个「画布上可点」的联系词
];
const caseResults = [];
const fpsSamples = [];
function noteFps(st) {
  if (st && typeof st.fps === 'number') fpsSamples.push(st.fps);
}
for (const item of plan) {
  // 先解析实际目标（同一目标用于 A / B，保证两条路径可比）：
  // 只选「标签可见」的联系词（pickLabel 优先命中标签，点击最稳），并实测点击一次确认能选中。
  await resetL0();
  await selectBySearch(item.first);
  await sleep(WAIT_MS);
  const chips = (await relChips()) || [];
  const cand = item.target && chips.includes(item.target)
    ? [item.target, ...chips.filter((c) => c !== item.target)]
    : chips.filter((c) => c && c !== item.first);
  let target = null;
  for (let attempt = 0; attempt < 3 && !target; attempt++) {
    const proj = await ev(`(${PROJECT})(${JSON.stringify(cand)})`);
    const limit = proj ? proj.panelLeft : W;
    const selPt = await ev(`(() => {
      const c = ${CTX}; const hm = c.camera.matrixWorldInverse.elements, pm = c.camera.projectionMatrix.elements;
      const st = c.stars.find((s) => s.lemma === ${JSON.stringify(item.first)});
      if (!st) return null;
      const p = c.sky.posById.get(st.id); if (!p) return null;
      const x = p.x, y = p.y, z = p.z;
      const vx = hm[0]*x+hm[4]*y+hm[8]*z+hm[12], vy = hm[1]*x+hm[5]*y+hm[9]*z+hm[13], vz = hm[2]*x+hm[6]*y+hm[10]*z+hm[14], vw = hm[3]*x+hm[7]*y+hm[11]*z+hm[15];
      const cx = pm[0]*vx+pm[4]*vy+pm[8]*vz+pm[12]*vw, cy = pm[1]*vx+pm[5]*vy+pm[9]*vz+pm[13]*vw, cw = pm[3]*vx+pm[7]*vy+pm[11]*vz+pm[15]*vw;
      return { x: (cx/cw*0.5+0.5)*c.widthCss, y: (-cy/cw*0.5+0.5)*c.heightCss };
    })()`);
    const usable = ((proj && proj.points) || [])
      .filter((p) => p.hitX > 6 && p.hitX < limit - 10 && p.hitY > 112 && p.hitY < H - 12)
      .filter((p) => !selPt || Math.hypot(p.hitX - selPt.x, p.hitY - selPt.y) > 60);
    // 优先标签点（pickLabel 先命中标签，不会被旁边星点/标签抢走）
    usable.sort((a, b) => (b.via === 'label' ? 1 : 0) - (a.via === 'label' ? 1 : 0));
    if (!usable.length) break;
    const candTarget = usable[0];
    await click(candTarget.hitX, candTarget.hitY);
    await sleep(700);
    const selNow = await selectedLemma();
    if (selNow === candTarget.lemma) {
      target = candTarget.lemma;
      console.log(`  [${item.first}] 尝试 #${attempt + 1}: 点 ${candTarget.lemma}(${candTarget.via}) → 命中 ✓`);
      break;
    }
    console.log(`  [${item.first}] 尝试 #${attempt + 1}: 点 ${candTarget.lemma}(${candTarget.via}) → 实际选中 ${selNow}，换目标重试`);
    cand.splice(cand.indexOf(candTarget.lemma), 1);
    await resetL0();
    await selectBySearch(item.first);
    await sleep(WAIT_MS);
  }
  if (!target) {
    check(item.first + ' 有可点中的联系星（路径 A 前提）', false, '连续 3 个候选都没点中');
    continue;
  }
  console.log(`\n[${item.first}] 联系词 ${chips.length} 个；路径 A/B 目标 = ${target}`);

  for (let rep = 1; rep <= item.reps; rep++) {
    // ---- 路径 A：干净 L0 → 搜索首词 → 画布点联系星
    await resetL0();
    await selectBySearch(item.first);
    await sleep(WAIT_MS);
    const aBefore = await readState('A-before');
    noteFps(aBefore);
    check(`A/${item.first}/${rep} 首词搜索后居中`, !!aBefore.off && Math.abs(aBefore.off.off) < 5, JSON.stringify(aBefore.off));
    // 点击前重新取一次坐标（相机可能又微调过）
    const pj = await ev(`(${PROJECT})(${JSON.stringify([target])})`);
    const hit = pj && pj.points && pj.points[0];
    if (!hit) throw new Error('路径 A 目标投影失败: ' + target);
    await click(hit.hitX, hit.hitY);
    await sleep(700);
    let selNow = await selectedLemma();
    if (selNow !== target) {
      // 标签中心没命中时退到星点中心再试一次
      await click(hit.starX, hit.starY);
      await sleep(700);
      selNow = await selectedLemma();
    }
    check(`A/${item.first}/${rep} 画布点击命中联系词`, selNow === target, 'selected=' + selNow + ' want=' + target);
    await sleep(WAIT_MS);
    const aAfter = await readState('A-after');
    noteFps(aAfter);
    const file = await shot(`vc-A-${item.first}-${rep}.png`);
    caseResults.push({ path: 'A', word: item.first, target, rep, off: aAfter.off, edges: aAfter.edges, diag: aAfter.diag, file, fps: aAfter.fps });
    check(`A/${item.first}/${rep} 选中词偏移 <5%`, !!aAfter.off && Math.abs(aAfter.off.off) < 5, JSON.stringify(aAfter.off) + ' 挡:' + (aAfter.diag && aAfter.diag.alignBlock));
    check(`A/${item.first}/${rep} 关系端点全在框内`, !!aAfter.edges && aAfter.edges.n === aAfter.edges.inFrame, JSON.stringify(aAfter.edges));

    // ---- 路径 B：干净 L0 → 搜索首词 → 右侧面板点 chip
    await resetL0();
    await selectBySearch(item.first);
    await sleep(WAIT_MS);
    const bBefore = await readState('B-before');
    noteFps(bBefore);
    check(`B/${item.first}/${rep} 首词搜索后居中`, !!bBefore.off && Math.abs(bBefore.off.off) < 5, JSON.stringify(bBefore.off));
    const chip = await waitFor(`(() => {
      const cs = [...document.querySelectorAll('.wordpanel .chip.rel')];
      const c = cs.find((c) => c.querySelector('.chip-lemma')?.textContent === '${target}');
      if (!c) return null;
      c.scrollIntoView({ block: 'center' });
      const b = c.getBoundingClientRect();
      return { x: b.x + b.width / 2, y: b.y + b.height / 2 };
    })()`, 7000, '面板 chip ' + target);
    await click(chip.x, chip.y);
    await sleep(700);
    const bSel = await selectedLemma();
    check(`B/${item.first}/${rep} 面板 chip 命中`, bSel === target, 'selected=' + bSel + ' want=' + target);
    await sleep(WAIT_MS);
    const bAfter = await readState('B-after');
    noteFps(bAfter);
    const fileB = await shot(`vc-B-${item.first}-${rep}.png`);
    caseResults.push({ path: 'B', word: item.first, target, rep, off: bAfter.off, edges: bAfter.edges, diag: bAfter.diag, file: fileB, fps: bAfter.fps });
    check(`B/${item.first}/${rep} 选中词偏移 <5%`, !!bAfter.off && Math.abs(bAfter.off.off) < 5, JSON.stringify(bAfter.off) + ' 挡:' + (bAfter.diag && bAfter.diag.alignBlock));
    check(`B/${item.first}/${rep} 关系端点全在框内`, !!bAfter.edges && bAfter.edges.n === bAfter.edges.inFrame, JSON.stringify(bAfter.edges));
  }
}

// ---------------------------------------------------------------- 单击不被当成用户干预（修复前 latent race 的差分测试）
// 场景：选中词后，在画布上再点一次「当前选中的那颗星」（选中态不变）。修复前 controls.ts 在任意
// pointerdown 写 lastUserInput → HUD「动过1」且对齐判据永久变成「挡:userMoved」直到下次选中；
// 修复后单击不算用户输入 →「动过0」、判据不出现 userMoved。
console.log('\n== 单击 vs 拖拽判据（latent race 差分） ==');
const hudFlag = (t) => {
  const m = /动过(\d+)/.exec(t || '');
  return m ? Number(m[1]) : null;
};
await resetL0();
await selectBySearch('biological');
await sleep(WAIT_MS);
const strayBefore = await readState('stray-before');
noteFps(strayBefore);
const strayPt = await ev(`(${PROJECT})(['biological'])`);
const strayHit = strayPt && strayPt.points && strayPt.points[0];
if (strayHit) {
  await click(strayHit.hitX, strayHit.hitY); // 只点一下当前选中词（选中态不变）
  await sleep(1200);
  const straySel = await selectedLemma();
  const strayAfter = await readState('stray-after');
  noteFps(strayAfter);
  check('单击选中词本身不应改变选中态', straySel === 'biological', 'selected=' + straySel);
  check('画布单击不再被当成用户干预（动过=0）', hudFlag(strayAfter.hud) === 0, '动过=' + hudFlag(strayAfter.hud) + ' / HUD=' + (strayAfter.hud.match(/动过\d+/) || [''])[0]);
  check('画布单击后对齐判据不是 userMoved', !(strayAfter.diag && /userMoved/.test(strayAfter.diag.alignBlock || '')), '挡:' + (strayAfter.diag && strayAfter.diag.alignBlock));
} else {
  check('单击判据测试取到选中词坐标', false, '投影失败');
}

// ---------------------------------------------------------------- 拖拽保护
console.log('\n== 拖拽保护 ==');
await resetL0();
await selectBySearch('biological');
await sleep(WAIT_MS);
const dragBefore = await readState('drag-before');
noteFps(dragBefore);
const camBeforeDrag = await ev(CAM);
const selPtDrag = await ev(`(() => {
  const c = ${CTX}; const hm = c.camera.matrixWorldInverse.elements, pm = c.camera.projectionMatrix.elements;
  const st = c.stars.find((s) => s.lemma === 'biological'); if (!st) return null;
  const p = c.sky.posById.get(st.id); const x = p.x, y = p.y, z = p.z;
  const vx = hm[0]*x+hm[4]*y+hm[8]*z+hm[12], vy = hm[1]*x+hm[5]*y+hm[9]*z+hm[13], vz = hm[2]*x+hm[6]*y+hm[10]*z+hm[14], vw = hm[3]*x+hm[7]*y+hm[11]*z+hm[15];
  const cx = pm[0]*vx+pm[4]*vy+pm[8]*vz+pm[12]*vw, cy = pm[1]*vx+pm[5]*vy+pm[9]*vz+pm[13]*vw, cw = pm[3]*vx+pm[7]*vy+pm[11]*vz+pm[15]*vw;
  return { x: (cx/cw*0.5+0.5)*c.widthCss, y: (-cy/cw*0.5+0.5)*c.heightCss };
})()`);
const dragFromX = selPtDrag ? Math.min(selPtDrag.x + 160, W - 500) : 700;
const dragFromY = selPtDrag ? Math.min(selPtDrag.y + 60, H - 150) : 500;
await drag(dragFromX, dragFromY, 170, 40, 9);
await sleep(3000);
const dragAfter = await readState('drag-after');
noteFps(dragAfter);
const cam1 = await ev(CAM);
await sleep(5000);
const dragAfter5 = await readState('drag-after-5s');
noteFps(dragAfter5);
const cam2 = await ev(CAM);
const camEq = (a, b) => !!a && !!b
  && Math.abs(a.theta - b.theta) < 0.004 && Math.abs(a.phi - b.phi) < 0.004
  && Math.abs(a.radius - b.radius) < 0.02
  && a.target.every((v, i) => Math.abs(v - b.target[i]) < 0.01);
const dragShot = await shot('vc-drag-protect.png');
check('拖拽真的转动了相机（theta 变化 >0.1 rad）', !!camBeforeDrag && !!cam1 && Math.abs(cam1.theta - camBeforeDrag.theta) > 0.1, 'dTheta=' + (camBeforeDrag && cam1 ? (cam1.theta - camBeforeDrag.theta).toFixed(3) : 'n/a'));
check('拖拽后相机未被自动重定位（3s→8s wanted 相机不变）', camEq(cam1, cam2), 'cam1=' + JSON.stringify(cam1) + ' cam2=' + JSON.stringify(cam2));
check('拖拽后自动对齐没有执行（alignSinceSelect 不增长）', !!dragAfter.diag && !!dragAfter5.diag && dragAfter.diag.alignSinceSelect === dragAfter5.diag.alignSinceSelect, JSON.stringify({ at3s: dragAfter.diag && dragAfter.diag.alignSinceSelect, at8s: dragAfter5.diag && dragAfter5.diag.alignSinceSelect }));
check('拖拽后 HUD 判据为「挡:userMoved」', !!(dragAfter5.diag && /userMoved/.test(dragAfter5.diag.alignBlock || '')), '挡:' + (dragAfter5.diag && dragAfter5.diag.alignBlock));
check('拖拽保护期间画面偏移稳定（自动对齐没有抢相机）', !!dragAfter.off && !!dragAfter5.off && Math.abs(dragAfter.off.off - dragAfter5.off.off) <= 1.5, JSON.stringify({ at3s: dragAfter.off, at8s: dragAfter5.off, hud: (dragAfter5.hud.match(/动过\d+/) || [''])[0] }));

// ---------------------------------------------------------------- 双击复位（用户显式复位要生效）
// 注意：双击前两次单击本身也会走 tap 逻辑，所以要对准「当前选中词」双击，避免第一下点空白把选中取消。
const recenterPt = await ev(`(${PROJECT})(['biological'])`);
const recenterHit = recenterPt && recenterPt.points && recenterPt.points[0];
if (recenterHit) {
  await dblclick(recenterHit.hitX, recenterHit.hitY);
  await sleep(3000);
  const afterRecenter = await readState('dblclick-recenter');
  noteFps(afterRecenter);
  const recenterShot = await shot('vc-dblclick-recenter.png');
  check('双击画布复位到选中词居中', !!afterRecenter.off && Math.abs(afterRecenter.off.off) < 5, JSON.stringify(afterRecenter.off) + ' 截图=' + recenterShot);
} else {
  check('双击画布复位到选中词居中', false, '选中词投影失败');
}

// ---------------------------------------------------------------- 回归：Esc / 点空白
console.log('\n== 回归 ==');
await pressEscape();
const afterEsc = await readState('esc');
check('Esc 返回上一级（选中被取消）', !afterEsc.off, '选中词字段=' + JSON.stringify(afterEsc.off));
await selectBySearch('biological');
await sleep(3500);
const crumbCountBefore = await ev("document.querySelectorAll('.crum').length");
check('点空白前处于单词层（4 段面包屑：星空/大区/子类/选中词）', crumbCountBefore === 4, 'crumbs=' + crumbCountBefore);
let blank = await ev(BLANK);
if (!blank) blank = { x: 40, y: 180 };
await click(blank.x, blank.y);
await sleep(900);
const afterBlank1 = await readState('blank1');
check('点空白取消选中', !afterBlank1.off && !(await selectedLemma()), 'blank=' + JSON.stringify(blank));
blank = (await ev(BLANK)) || blank;
const crumbsMid = await ev("document.querySelector('.crums')?.textContent || ''");
await click(blank.x, blank.y);
await sleep(900);
const crumbCountAfter = await ev("document.querySelectorAll('.crum').length");
const crumbsAfter = await ev("document.querySelector('.crums')?.textContent || ''");
check('再点空白返回上一级（面包屑少 2 段：选中词+子类）', crumbCountAfter === crumbCountBefore - 2, 'before=' + crumbCountBefore + ' mid=' + JSON.stringify(crumbsMid) + ' after=' + crumbCountAfter + ' / ' + JSON.stringify(crumbsAfter));

// ---------------------------------------------------------------- 回归：星相切换
const layoutSel = await ev("document.querySelector('.layout-switch select') ? true : false");
if (layoutSel) {
  const setLayout = async (key) => {
    await ev(`(() => {
      const s = document.querySelector('.layout-switch select');
      s.value = '${key}';
      s.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await waitFor(`/星相 (root|scenario)/.test(${HUD})`, 30000, '星相切换 ' + key);
    await sleep(4500);
  };
  await setLayout('root');
  const layoutRoot = await readState('layout-root');
  await shot('vc-layout-root.png');
  check('星相切换到 root 后星图仍正常', /星点 全库 \d+/.test(layoutRoot.hud), layoutRoot.hud.slice(0, 120));
  await setLayout('scenario');
  await selectBySearch('biological');
  await sleep(WAIT_MS);
  const afterLayout = await readState('layout-back');
  await shot('vc-layout-back.png');
  check('切回 scenario 后重选仍居中 <5%', !!afterLayout.off && Math.abs(afterLayout.off.off) < 5, JSON.stringify(afterLayout.off));
} else {
  check('星相切换器存在', false, '未找到 .layout-switch select');
}

// ---------------------------------------------------------------- 回归：选中→取消→重选幂等
await resetL0();
await selectBySearch('emit');
await sleep(WAIT_MS);
const idem1 = await readState('idem-1');
await pressEscape();
await selectBySearch('emit');
await sleep(WAIT_MS);
const idem2 = await readState('idem-2');
check('选中→取消→重选 幂等（偏移差 ≤1%）',
  !!idem1.off && !!idem2.off && Math.abs(idem1.off.off - idem2.off.off) <= 1,
  JSON.stringify({ first: idem1.off, again: idem2.off }));

// ---------------------------------------------------------------- 回归：到期/错词标记按钮
const markStates = [];
for (let i = 0; i < 3; i++) {
  await ev("document.querySelector('button.mark-btn')?.click()");
  await sleep(900);
  const st = await ev(`(() => {
    const b = document.querySelector('button.mark-btn');
    const h = document.querySelector('[data-testid="sky-mark-hud"]');
    return { mode: b && b.getAttribute('data-mark-mode'), hud: h ? h.textContent.slice(0, 60) : null };
  })()`);
  markStates.push(st);
  if (st.mode === 'wrong') await shot('vc-mark-wrong.png');
}
check('到期/错词标记按钮循环可用',
  markStates.map((s) => s.mode).join('>') === 'due>wrong>none',
  JSON.stringify(markStates.map((s) => ({ mode: s.mode, hud: s.hud }))));

// ---------------------------------------------------------------- 统计与断言
const aVals = caseResults.filter((r) => r.path === 'A' && r.off).map((r) => r.off.off);
const bVals = caseResults.filter((r) => r.path === 'B' && r.off).map((r) => r.off.off);
const fpsList = fpsSamples.slice();
const allFps = await ev(`(document.querySelector('.sky-hud')?.textContent.match(/(\\d+) fps/) || [])[1]`);
const fpsNow = allFps ? Number(allFps) : null;
const maxA = aVals.length ? Math.max(...aVals.map(Math.abs)) : null;
const maxB = bVals.length ? Math.max(...bVals.map(Math.abs)) : null;
check('路径 A 全部 <5%（2 词 × 2 次）', aVals.length >= 4 && maxA !== null && maxA < 5, 'A=' + JSON.stringify(aVals) + ' max=' + maxA);
check('路径 B 全部 <5%（2 词 × 2 次）', bVals.length >= 4 && maxB !== null && maxB < 5, 'B=' + JSON.stringify(bVals) + ' max=' + maxB);
check('帧率有采样（HUD fps）', fpsList.length > 0, '样本数=' + fpsList.length);
check('console error / 未捕获异常 = 0', logs.length === 0, JSON.stringify(logs.slice(0, 5)));

const realDbHash1 = sha256(DB_REAL);
check('真实库 data/wordvault.db 未被写入', realDbHash0 === realDbHash1, realDbHash0.slice(0, 16) + ' -> ' + realDbHash1.slice(0, 16));
const tmpDbChanged = sha256(DB_TMP) !== realDbHash0;
console.log('临时库（允许被后端迁移/练习写入）: ' + DB_TMP + ' 变化=' + tmpDbChanged);

console.log('\n===== 结果汇总 =====');
for (const r of caseResults) {
  console.log(`${r.path}  ${r.word} -> ${r.target}  #${r.rep}  偏移=${r.off ? r.off.off + '%' : 'n/a'}  连线=${r.edges ? r.edges.inFrame + '/' + r.edges.n : 'n/a'}  挡:${r.diag ? r.diag.alignBlock : 'n/a'}  截图=${r.file}`);
}
const fpsMed = fpsList.length ? fpsList.slice().sort((a, b) => a - b)[Math.floor(fpsList.length / 2)] : null;
const fpsMin = fpsList.length ? Math.min(...fpsList) : null;
const fpsMax = fpsList.length ? Math.max(...fpsList) : null;
console.log(`fps: 采样=${JSON.stringify(fpsList)} 中位数=${fpsMed} 最低=${fpsMin} 最高=${fpsMax} 当前=${fpsNow}`);
console.log('截图目录: ' + SHOTS);
const failed = checks.filter((c) => !c.ok);
console.log(`\n断言：${checks.length - failed.length}/${checks.length} 通过`);
if (failed.length) {
  console.log('失败项:\n' + failed.map((f) => ' - ' + f.name + ' :: ' + f.detail).join('\n'));
  console.log('RESULT: FAIL');
} else {
  console.log('RESULT: PASS');
}

ws.close();
proc.kill();
await sleep(300);
process.exit(STRICT && failed.length ? 1 : 0);
