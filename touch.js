'use strict';
// Телефоны и планшеты: жесты (режим «тачпад» и «прямой»), щипок-масштаб и сдвиг экрана, свой курсор поверх
// картинки (позицию шлёт хост: 0x06), экранная клавиатура и ряд спецклавиш с залипающими Ctrl/Alt/Shift/Win.
const TT = {
  mode: cfg.touchMode || (Math.min(screen.width, screen.height) < 700 ? 'pad' : 'direct'),
  pts: new Map(),          // активные касания: id → {x,y,x0,y0,t0}
  g: null,                 // текущий жест
  z: 1, px: 0, py: 0,      // масштаб и сдвиг картинки
  cur: { x: 32768, y: 32768 },  // курсор (0..65535) — свой в режиме тачпада
  host: null, localAt: 0,  // позиция от хоста и когда мы сами последний раз двигали
  used: false,             // было касание — показываем свой курсор
  mods: new Set(),         // залипшие модификаторы (скан-коды)
};
const rcur = el('img', { id: 'rcur', class: 'hid', alt: '' });
document.body.append(rcur);

// ---------- масштаб и сдвиг ----------
function baseRect() { return { l: view.offsetLeft, t: view.offsetTop, w: view.offsetWidth, h: view.offsetHeight }; }
function applyZoom() {
  const b = baseRect(), W = wrap.clientWidth, H = wrap.clientHeight;
  const cl = (p, base, size, scr) => size * TT.z <= scr ? (scr - size * TT.z) / 2 - base : Math.min(-base, Math.max(scr - base - size * TT.z, p));
  TT.px = cl(TT.px, b.l, b.w, W);
  TT.py = cl(TT.py, b.t, b.h, H);
  const tr = TT.z === 1 && Math.abs(TT.px) < 1 && Math.abs(TT.py) < 1 ? '' : `translate(${TT.px}px, ${TT.py}px) scale(${TT.z})`;
  cv.style.transformOrigin = vv.style.transformOrigin = '0 0';
  cv.style.transform = vv.style.transform = tr;
  drawCursor();
}
function resetZoom() { TT.z = 1; TT.px = TT.py = 0; applyZoom(); }
window.addEventListener('resize', () => setTimeout(applyZoom, 50));
// в режиме тачпада при увеличении экран «едет» за курсором
function follow() {
  if (TT.z <= 1) return;
  const r = view.getBoundingClientRect(), W = wrap.clientWidth, H = wrap.clientHeight, m = 40;
  const x = r.left + TT.cur.x / 65535 * r.width, y = r.top + TT.cur.y / 65535 * r.height;
  if (x < m) TT.px += m - x; else if (x > W - m) TT.px -= x - (W - m);
  if (y < m) TT.py += m - y; else if (y > H - m) TT.py -= y - (H - m);
  applyZoom();
}

// ---------- курсор поверх картинки ----------
let curShapeId = -1;
function touchCursorShape(id) {
  curShapeId = id;
  const css = S && S.cursors.get(id);
  const m = css && /url\("?([^")]+)"?\)\s+(\d+)\s+(\d+)/.exec(css);
  if (m) { rcur.src = m[1]; rcur.dataset.hx = m[2]; rcur.dataset.hy = m[3]; }
  drawCursor();
}
function drawCursor() {
  if (!TT.used || !S || curShapeId === 0 || !rcur.src || !RW) { rcur.classList.add('hid'); return; }
  const r = view.getBoundingClientRect(), k = r.width / RW;
  const p = TT.mode === 'pad' || !TT.host ? TT.cur : TT.host;
  const s = Math.max(k, 0.6);  // курсор не мельче 60% — иначе на телефоне не видно
  rcur.style.width = rcur.naturalWidth * s + 'px';
  rcur.style.left = (r.left + p.x / 65535 * r.width - (+rcur.dataset.hx || 0) * s) + 'px';
  rcur.style.top = (r.top + p.y / 65535 * r.height - (+rcur.dataset.hy || 0) * s) + 'px';
  rcur.classList.remove('hid');
}
function onCursorPos(dv) {
  TT.host = { x: dv.getUint16(1, true), y: dv.getUint16(3, true) };
  // хост сам сдвинул курсор (не мы) — подхватываем
  if (TT.mode === 'pad' && now() - TT.localAt > 700 && !TT.g) TT.cur = { ...TT.host };
  drawCursor();
}

// ---------- отправка мыши ----------
const clampN = v => Math.max(0, Math.min(65535, Math.round(v)));
function moveTo(x, y) { TT.cur = { x: clampN(x), y: clampN(y) }; TT.localAt = now(); queueMove(TT.cur.x, TT.cur.y); drawCursor(); }
function at(e) { const [x, y] = canvasXY(e); return { x, y }; }
function button(b, down, p) {
  if (p) { moveXY = [p.x, p.y]; TT.cur = { ...p }; TT.localAt = now(); }
  else moveXY = [TT.cur.x, TT.cur.y];
  sendEvent([2, b, down ? 1 : 0]);
}
function click(b, p) { button(b, true, p); button(b, false, p); }
function wheel(dy, dx) {
  const c = v => Math.max(-32768, Math.min(32767, Math.round(v))) & 0xFFFF;
  sendEvent([3, c(dy) & 255, c(dy) >> 8, c(dx) & 255, c(dx) >> 8], false);
}
const vibrate = ms => { try { navigator.vibrate && navigator.vibrate(ms); } catch (e) {} };

// ---------- жесты ----------
const MOVE_TOL = 9, LONG_MS = 480;
function tDown(e) {
  if (e.pointerType !== 'touch' || !S) return;
  e.preventDefault();
  TT.used = true;
  try { e.target.setPointerCapture(e.pointerId); } catch (x) {}
  TT.pts.set(e.pointerId, { x: e.clientX, y: e.clientY, x0: e.clientX, y0: e.clientY, t0: now() });
  const n = TT.pts.size;
  if (n === 1) {
    const p = at(e);
    TT.g = { k: 'one', t0: now(), start: p, moved: false, drag: false, lx: e.clientX, ly: e.clientY };
    TT.g.timer = setTimeout(() => {  // удержание: прямой — правый клик, тачпад — начать перетаскивание
      const g = TT.g;
      if (!g || g.k !== 'one' || g.moved) return;
      vibrate(25);
      if (TT.mode === 'direct') { click(2, g.start); g.done = true; }
      else { button(0, true); g.drag = true; }
    }, LONG_MS);
  } else if (n === 2) {
    if (TT.g && TT.g.timer) clearTimeout(TT.g.timer);
    if (TT.g && TT.g.drag) button(0, false);
    const [a, b] = [...TT.pts.values()];
    TT.g = { k: 'two', t0: now(), d0: Math.hypot(a.x - b.x, a.y - b.y), mx: (a.x + b.x) / 2, my: (a.y + b.y) / 2, z0: TT.z, px0: TT.px, py0: TT.py, mode: '', moved: false, wy: 0, wx: 0 };
    TT.g.lmx = TT.g.mx; TT.g.lmy = TT.g.my;
  } else if (n === 3) {
    if (TT.g && TT.g.timer) clearTimeout(TT.g.timer);
    TT.g = { k: 'three', t0: now() };
  }
}
function tMove(e) {
  const pt = TT.pts.get(e.pointerId);
  if (!pt) return;
  e.preventDefault();
  pt.x = e.clientX; pt.y = e.clientY;
  const g = TT.g;
  if (!g) return;
  if (g.k === 'one') {
    const dist = Math.hypot(pt.x - pt.x0, pt.y - pt.y0);
    if (!g.moved && dist > MOVE_TOL) { g.moved = true; clearTimeout(g.timer); if (TT.mode === 'direct' && !g.done) { button(0, true, g.start); g.drag = true; } }
    if (!g.moved) return;
    if (TT.mode === 'direct') { const p = at(e); moveTo(p.x, p.y); }
    else {
      // тачпад: относительное движение с ускорением; чувствительность — от размера картинки на экране
      const r = view.getBoundingClientRect(), dx = pt.x - g.lx, dy = pt.y - g.ly, sp = Math.hypot(dx, dy);
      const acc = 1.1 + Math.min(2.4, sp / 12);
      moveTo(TT.cur.x + dx * acc * 65535 / r.width * TT.z, TT.cur.y + dy * acc * 65535 / r.height * TT.z);
      follow();
    }
    g.lx = pt.x; g.ly = pt.y;
  } else if (g.k === 'two') {
    const [a, b] = [...TT.pts.values()];
    const d = Math.hypot(a.x - b.x, a.y - b.y), mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2;
    if (!g.mode) {
      const dd = Math.abs(d - g.d0), dm = Math.hypot(mx - g.mx, my - g.my);
      if (dd > 24) g.mode = 'pinch';
      else if (dm > 12) g.mode = TT.z > 1.01 && TT.mode === 'direct' ? 'pan' : 'scroll';
      if (g.mode) g.moved = true;
    }
    if (g.mode === 'pinch' || g.mode === 'pan') {
      const z = g.mode === 'pinch' ? Math.max(1, Math.min(6, g.z0 * d / g.d0)) : TT.z;
      const bb = baseRect();
      const cx = (g.mx - bb.l - g.px0) / g.z0, cy = (g.my - bb.t - g.py0) / g.z0;  // точка картинки под пальцами
      TT.z = z;
      TT.px = mx - bb.l - cx * z;
      TT.py = my - bb.t - cy * z;
      applyZoom();
    } else if (g.mode === 'scroll') {
      g.wy += (my - g.lmy) * 6; g.wx += -(mx - g.lmx) * 6;  // ~20 px пальца = щелчок колеса
      const iy = Math.trunc(g.wy / 40) * 40, ix = Math.trunc(g.wx / 40) * 40;
      if (iy || ix) { wheel(iy, ix); g.wy -= iy; g.wx -= ix; }
    }
    g.lmx = mx; g.lmy = my;
  }
}
function tUp(e) {
  const pt = TT.pts.get(e.pointerId);
  if (!pt) return;
  e.preventDefault();
  TT.pts.delete(e.pointerId);
  const g = TT.g;
  if (!g) return;
  const dt = now() - g.t0;
  if (g.k === 'one' && TT.pts.size === 0) {
    clearTimeout(g.timer);
    if (g.drag) button(0, false, TT.mode === 'direct' ? at(e) : null);
    else if (!g.moved && !g.done && dt < LONG_MS) click(0, TT.mode === 'direct' ? g.start : null);  // тап — левый клик
    TT.g = null;
  } else if (g.k === 'two' && TT.pts.size <= 1) {
    if (!g.moved && dt < 350) { const p = TT.mode === 'direct' ? at(e) : null; click(2, p); }  // тап двумя — правый клик
    TT.g = TT.pts.size ? { k: 'rest' } : null;
  } else if (g.k === 'three' && TT.pts.size === 0) {
    if (dt < 400) toggleKbd();  // тап тремя пальцами — клавиатура
    TT.g = null;
  } else if (g.k === 'rest' && TT.pts.size === 0) TT.g = null;
}
for (const v of [cv, vv]) {
  v.addEventListener('pointerdown', tDown, { capture: true });
  v.addEventListener('pointermove', tMove, { capture: true });
  v.addEventListener('pointerup', tUp, { capture: true });
  v.addEventListener('pointercancel', tUp, { capture: true });
}

// ---------- экранная клавиатура и спецклавиши ----------
const XK = [
  ['Esc', 'Escape'], ['Tab', 'Tab'], ['Ctrl', 'ControlLeft', 1], ['Alt', 'AltLeft', 1], ['Shift', 'ShiftLeft', 1], ['Win', 'MetaLeft', 1],
  ['←', 'ArrowLeft'], ['↑', 'ArrowUp'], ['↓', 'ArrowDown'], ['→', 'ArrowRight'], ['Home', 'Home'], ['End', 'End'],
  ['PgUp', 'PageUp'], ['PgDn', 'PageDown'], ['Del', 'Delete'], ['⌫', 'Backspace'], ['⏎', 'Enter'],
  ['^C', 'KeyC', 'ctrl'], ['^V', 'KeyV', 'ctrl'], ['^Z', 'KeyZ', 'ctrl'], ['^A', 'KeyA', 'ctrl'],
  ...Array.from({ length: 12 }, (_, i) => ['F' + (i + 1), 'F' + (i + 1)]),
];
const xk = el('div', { id: 'xkeys', class: 'hid' });
for (const [label, code, kind] of XK) {
  const b = el('button', { 'data-code': code }, label);
  b.addEventListener('pointerdown', e => e.preventDefault());  // не забирать фокус у клавиатуры
  b.addEventListener('click', () => {
    if (kind === 1) {  // залипающий модификатор
      if (TT.mods.has(code)) { TT.mods.delete(code); b.classList.remove('on'); } else { TT.mods.add(code); b.classList.add('on'); }
      return;
    }
    pressKey(code, kind === 'ctrl' ? ['ControlLeft'] : []);
  });
  xk.append(b);
}
document.body.append(xk);
// нажать клавишу с залипшими модификаторами (и отпустить их)
function pressKey(code, extra = [], lang = 0) {
  const mods = [...new Set([...TT.mods, ...extra])];
  for (const m of mods) keyEvent(m, true);
  keyEvent(code, true, lang);
  keyEvent(code, false);
  for (const m of mods.reverse()) keyEvent(m, false);
  if (TT.mods.size) { TT.mods.clear(); xk.querySelectorAll('.on').forEach(b => b.classList.remove('on')); }
}
// символ с экранной клавиатуры при залипшем модификаторе → физическая клавиша (иначе Ctrl+C не сработает)
const RU = 'йцукенгшщзхъфывапролджэячсмитьбю', EN = 'qwertyuiop[]asdfghjkl;\'zxcvbnm,.';
const PUNCT = { '[': 'BracketLeft', ']': 'BracketRight', ';': 'Semicolon', "'": 'Quote', ',': 'Comma', '.': 'Period', '/': 'Slash', '-': 'Minus', '=': 'Equal', ' ': 'Space' };
function codeOfChar(ch) {
  let c = ch.toLowerCase();
  const i = RU.indexOf(c);
  if (i >= 0) c = EN[i];
  if (c >= 'a' && c <= 'z') return 'Key' + c.toUpperCase();
  if (c >= '0' && c <= '9') return 'Digit' + c;
  return PUNCT[c] || null;
}
function softChar(ch) {  // из экранной клавиатуры
  if (TT.mods.size) { const code = codeOfChar(ch); if (code) return pressKey(code, [], langOfKey(ch)); }
  const cp = ch.codePointAt(0);
  if (cp < 0x10000) sendEvent([5, cp & 255, cp >> 8]);
}
let kbdOn = false;
function toggleKbd(force) {
  kbdOn = force !== undefined ? force : !kbdOn;
  xk.classList.toggle('hid', !kbdOn);
  $('b_kbd').classList.toggle('on', kbdOn);
  if (kbdOn) { kb.value = KB_SENT; kb.focus({ preventScroll: true }); kb.setSelectionRange(1, 1); }
  else kb.blur();
}

// ---------- панель: кнопки для сенсорных экранов ----------
function setTouchMode(m) {
  TT.mode = m; cfg.touchMode = m; saveCfg();
  $('b_tmode').textContent = m === 'pad' ? '🖱' : '👆';
  $('b_tmode').title = m === 'pad' ? 'Режим: тачпад (палец двигает курсор). Нажми — прямое касание' : 'Режим: прямое касание. Нажми — тачпад';
  drawCursor();
}
if (isTouch) {
  document.body.classList.add('touch');
  $('b_kbd').classList.remove('hid');
  $('b_tmode').classList.remove('hid');
  $('b_zoom').classList.remove('hid');
  setTouchMode(TT.mode);
}
$('b_kbd').onclick = () => toggleKbd();
$('b_tmode').onclick = () => setTouchMode(TT.mode === 'pad' ? 'direct' : 'pad');
$('b_zoom').onclick = () => resetZoom();
setInterval(drawCursor, 250);  // после изменения размеров/прокрутки
