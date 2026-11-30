'use strict';
// webdesk: подключённые пользователи, браузер файлов, передачи (File System Access API + запасные пути), редактор текста.
// Всё — через те же подписанные WebSocket: запрос {"t":"rq","id","op",…} → ответ {"t":"rs","id",…}
// (большой ответ — сжатый 0x22, большой запрос — сжатый 0x23). Данные файлов — 0x20 (вниз) / 0x21 (вверх).
const dec = new TextDecoder();
const el = (tag, attrs = {}, ...kids) => {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') e.className = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (v !== undefined && v !== null && v !== false) e.setAttribute(k, v === true ? '' : v);
  }
  for (const k of kids.flat()) if (k !== null && k !== undefined) e.append(k.nodeType ? k : String(k));
  return e;
};
const escHtml = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const fmtSize = n => n < 1024 ? n + ' Б' : n < 1048576 ? (n / 1024).toFixed(1) + ' КБ' : n < 1073741824 ? (n / 1048576).toFixed(1) + ' МБ' : (n / 1073741824).toFixed(2) + ' ГБ';
const fmtDate = ms => { const d = new Date(ms); const p = x => String(x).padStart(2, '0'); return `${p(d.getDate())}.${p(d.getMonth() + 1)}.${d.getFullYear()} ${p(d.getHours())}:${p(d.getMinutes())}`; };
const fmtDur = s => s < 60 ? Math.round(s) + ' с' : s < 3600 ? Math.floor(s / 60) + ' мин' : Math.floor(s / 3600) + ' ч ' + Math.floor(s % 3600 / 60) + ' мин';
// File System Access API — только в защищённом контексте (HTTPS/localhost); ?nofsa=1 — проверить запасной путь
const hasFSA = !!window.showSaveFilePicker && !new URLSearchParams(location.search).has('nofsa');

// ---------- сжатие (браузерный deflate-raw, совместим с хостом) ----------
async function inflateBytes(u8) {
  const s = new Blob([u8]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  return new Uint8Array(await new Response(s).arrayBuffer());
}
async function deflateBytes(u8) {
  const s = new Blob([u8]).stream().pipeThrough(new CompressionStream('deflate-raw'));
  return new Uint8Array(await new Response(s).arrayBuffer());
}
const NOZIP = /\.(zip|7z|rar|gz|tgz|bz2|xz|zst|jpe?g|png|gif|webp|avif|heic|mp4|mkv|avi|mov|webm|mp3|aac|ogg|opus|flac|m4a|pdf|docx|xlsx|pptx|jar|apk|msi|cab|woff2?)$/i;

// ---------- запросы к хосту ----------
const RQ = new Map();
let rqId = 1;
function rpc(op, args = {}) {
  return new Promise(async (res, rej) => {
    if (!S || S.closed) return rej(new Error('нет связи с хостом'));
    const id = rqId++;
    const js = JSON.stringify(Object.assign({ t: 'rq', id, op }, args));
    RQ.set(id, { res, rej, t: now() });
    let ok;
    if (js.length > 4096) {
      const z = await deflateBytes(enc.encode(js));
      const b = new Uint8Array(5 + z.length);
      b[0] = 0x23; new DataView(b.buffer).setUint32(1, id, true); b.set(z, 5);
      ok = sendBest(b, false);
    } else ok = sendBest(js, false);
    if (!ok) { RQ.delete(id); rej(new Error('нет связи с хостом')); }
  });
}
function onRs(m) {
  const w = RQ.get(m.id);
  if (!w) return;
  RQ.delete(m.id);
  if (m.err) w.rej(new Error(m.err === 'exists' ? 'exists' : m.err)); else w.res(m);
}
async function onRsZ(buf) {
  try { onRs(JSON.parse(dec.decode(await inflateBytes(new Uint8Array(buf, 5))))); } catch (e) { console.error('rsz', e); }
}
setInterval(() => {  // зависшие запросы
  const t = now();
  for (const [id, w] of RQ) if (t - w.t > 120000) { RQ.delete(id); w.rej(new Error('хост не ответил')); }
}, 5000);

// ---------- общие панели ----------
function toast(text, ms = 3000) { showMsg(text); clearTimeout(toast.t); toast.t = setTimeout(() => showMsg(''), ms); }
function panelOpen(id, on) {
  $(id).classList.toggle('hid', !on);
  barPinned = !$('live').classList.contains('hid') || !$('users').classList.contains('hid') || !$('files').classList.contains('hid');
  if (!on) focusKb();
}

// ---------- подключённые пользователи ----------
let usersList = [];
function onUsers(m) {
  usersList = m.list || [];
  if (S) S.me = m.me;
  $('b_users').textContent = '👥 ' + usersList.length;
  $('b_users').classList.toggle('many', usersList.length > 1);
  if (!$('users').classList.contains('hid')) renderUsers();
}
function renderUsers() {
  const box = $('users');
  box.innerHTML = '';
  box.append(el('div', { class: 'ph' }, el('b', {}, 'Подключены сейчас'), el('button', { class: 'x', onclick: () => panelOpen('users', false) }, '✕')));
  const tb = el('table', { class: 'utab' }, el('tr', {}, ['Имя', 'Адрес', 'В сети', 'Полос', 'кбит/с', 'канал', 'rtt', ''].map(h => el('th', {}, h))));
  for (const u of usersList) {
    const me = S && u.id === S.me;
    tb.append(el('tr', { class: me ? 'me' : '' },
      el('td', {}, u.name + (me ? ' (вы)' : '')), el('td', {}, u.ip), el('td', {}, fmtDur(u.since)),
      el('td', {}, u.lost ? 'обрыв' : String(u.lanes)), el('td', {}, String(Math.round(u.kbps))), el('td', {}, String(Math.round(u.bw))),
      el('td', {}, u.rtt + ' мс'),
      el('td', {}, me ? '' : el('button', { onclick: () => { if (confirm(`Отключить «${u.name}» (${u.ip})?`)) sendJson({ t: 'kick', id: u.id }); } }, 'отключить'))));
  }
  box.append(tb, el('div', { class: 'hint' }, 'Экран общий: все видят одно и то же и могут управлять. Скорость кадров подстраивается под самый медленный канал.'));
}

// ---------- пути Windows ----------
const pjoin = (d, n) => !d ? n : (d.endsWith('\\') ? d + n : d + '\\' + n);
function pparent(p) {
  if (!p) return '';
  const t = p.replace(/\\+$/, '');
  if (/^[A-Za-z]:$/.test(t)) return '';  // корень диска → «Этот компьютер»
  const i = t.lastIndexOf('\\');
  return i <= 2 ? t.slice(0, 3) : t.slice(0, i);
}
const pname = p => p.replace(/\\+$/, '').split('\\').pop();

// ---------- файловый менеджер: слева — этот компьютер (File System Access API), справа — хост ----------
// Обе панели устроены одинаково: список, выделение, сортировка, фильтр, клавиши; Tab — на другую панель.
// Копирование — кнопками «На хост ➡» / «⬅ Скачать» или перетаскиванием строк между панелями.
// Папку компьютера выбирают один раз: её handle лежит в IndexedDB, при следующем открытии браузер спросит
// разрешение (Chrome предлагает «Разрешать при каждом посещении»). Выше выбранной папки браузер не пускает.
const QS = new URLSearchParams(location.search);
const useOPFS = QS.has('opfs');  // отладка: «папка компьютера» = хранилище сайта (OPFS) — без системного диалога
const canLocal = !QS.has('nofsa') && (!!window.showDirectoryPicker || (useOPFS && !!(navigator.storage && navigator.storage.getDirectory)));
const mkPane = (id, side) => ({ id, side, items: [], sel: new Set(), last: -1, sort: { k: 'n', asc: true }, filter: '', hidden: false, view: [] });
const F = Object.assign(mkPane('f', 'host'), { path: cfg.filesPath || '', roots: null });
const LC = Object.assign(mkPane('l', 'local'), { root: null, stack: [], recent: [], need: null, inited: false });
let FA = F, dragSrc = null;
const other = P => P === F ? LC : F;
function buildFiles() {
  const box = $('files');
  if (box.dataset.built) return;
  box.dataset.built = '1';
  const btn = (t, title, fn, cls = '') => el('button', { title, onclick: fn, class: cls }, t);
  const filt = P => el('input', { id: P.id + '_filter', class: 'filter', placeholder: 'фильтр', oninput: e => { P.filter = e.target.value.toLowerCase(); paneRender(P); } });
  box.append(
    el('div', { class: 'ph' }, el('b', {}, 'Файлы'),
      el('span', { class: 'ftabs' },
        el('button', { id: 'ft_l', onclick: () => setActive(LC, true) }, '💻 Компьютер'),
        el('button', { id: 'ft_f', onclick: () => setActive(F, true) }, '🖥 Хост')),
      btn('✕', 'Закрыть', () => panelOpen('files', false), 'x')),
    el('div', { class: 'fpanes' },
      el('div', { id: 'l_pane', class: 'fpane' + (canLocal ? '' : ' off'), onmousedown: () => setActive(LC) },
        el('div', { class: 'ph' },
          el('span', { class: 'pt', title: 'Файлы этого компьютера — того, где открыт браузер' }, '💻 Компьютер'),
          btn('↑', 'Вверх (Backspace)', () => lUp()),
          btn('⟳', 'Обновить (F5)', () => lList(true)),
          el('input', { id: 'l_path', class: 'path', readonly: true, title: 'Браузер даёт доступ только к выбранной папке и к тому, что внутри' }),
          el('select', { id: 'l_recent', title: 'Недавние папки', onchange: e => lRecentPick(e.target) }),
          filt(LC)),
        el('div', { class: 'tb' },
          btn('📂 Папка…', 'Выбрать папку на этом компьютере', () => lPick()),
          btn('+ Папка', 'Новая папка', () => lNewDir()),
          btn('Удалить', 'Delete — удалить с этого компьютера (насовсем, не в корзину)', () => lDelete(), 'danger'),
          btn('На хост ➡', 'Скопировать выделенное в открытую справа папку хоста (или перетащи строки направо)', () => copyToHost(), 'pri')),
        el('div', { id: 'l_list', class: 'flist', tabindex: '0', onkeydown: e => paneKeys(LC, e) }),
        el('div', { id: 'l_drop', class: 'drop hid' }, 'Отпусти — скачать сюда')),
      el('div', { id: 'f_pane', class: 'fpane', onmousedown: () => setActive(F) },
        el('div', { class: 'ph' },
          el('span', { class: 'pt', title: 'Файлы удалённой машины' }, '🖥 Хост'),
          btn('↑', 'Вверх (Backspace)', () => go(pparent(F.path))),
          btn('⟳', 'Обновить (F5)', () => go(F.path)),
          el('input', { id: 'f_path', class: 'path', spellcheck: 'false', onkeydown: e => { if (e.key === 'Enter') go($('f_path').value.trim()); } }),
          el('select', { id: 'f_places', title: 'Диски и папки хоста', onchange: e => { if (e.target.value !== '-') go(e.target.value); e.target.value = '-'; } }),
          filt(F)),
        el('div', { class: 'tb' },
          btn('⬅ Скачать', 'Скачать выделенное в открытую слева папку компьютера (или перетащи строки налево); если папка не выбрана — спросит, куда сохранить', () => downloadSel(), 'pri'),
          btn('Открыть', 'Открыть папку / файл в редакторе (Enter)', () => openSel()),
          btn('⬆ Файлы', 'Закачать файлы в эту папку (или перетащи их сюда из проводника)', () => pickUpload(false)),
          btn('⬆ Папку', 'Закачать папку целиком', () => pickUpload(true)),
          btn('+ Папка', 'Новая папка', () => newItem(true)),
          btn('+ Файл', 'Новый текстовый файл', () => newItem(false)),
          btn('Переименовать', 'F2', () => renameSel()),
          btn('В корзину', 'Delete — удалить в корзину Windows на хосте', () => deleteSel(), 'danger'),
          el('label', { class: 'ck' }, el('input', { type: 'checkbox', onchange: e => { F.hidden = e.target.checked; paneRender(F); } }), 'скрытые')),
        el('div', { id: 'f_list', class: 'flist', tabindex: '0', onkeydown: e => paneKeys(F, e) }),
        el('div', { id: 'f_drop', class: 'drop hid' }, 'Отпусти — закачать сюда'))),
    el('div', { id: 'f_xfers', class: 'xfers' }),
    el('input', { id: 'f_up', type: 'file', multiple: true, class: 'hid', onchange: e => { uploadFiles([...e.target.files].map(f => ({ file: f, rel: f.name }))); e.target.value = ''; } }),
    el('input', { id: 'f_updir', type: 'file', webkitdirectory: true, class: 'hid', onchange: e => { uploadFiles([...e.target.files].map(f => ({ file: f, rel: (f.webkitRelativePath || f.name).replace(/\//g, '\\') }))); e.target.value = ''; } }),
  );
  wireDrop(LC);
  wireDrop(F);
  // файлы, брошенные мимо панели хоста, браузер не должен открывать у себя
  box.addEventListener('dragover', e => { if (!dragSrc && e.dataTransfer.types.includes('Files')) e.preventDefault(); });
  box.addEventListener('drop', e => { if (!e.defaultPrevented) { e.preventDefault(); if (!dragSrc) toast('Файлы из проводника бросай на панель хоста (справа)'); } });
  document.addEventListener('dragend', () => { dragSrc = null; $('l_drop').classList.add('hid'); $('f_drop').classList.add('hid'); });
  lRecentSel();
  setActive(F);
}
function setActive(P, focus) {
  FA = P;
  $('l_pane').classList.toggle('act', P === LC);
  $('f_pane').classList.toggle('act', P === F);
  $('ft_l').classList.toggle('on', P === LC);
  $('ft_f').classList.toggle('on', P === F);
  if (focus) $(P.id + '_list').focus();
}
// перетаскивание: строки между панелями (копирование) и файлы из проводника на панель хоста (закачка)
function wireDrop(P) {
  const box = $(P.id + '_pane'), hint = $(P.id + '_drop');
  let n = 0;
  const accepts = e => dragSrc ? dragSrc !== P : (P === F && e.dataTransfer.types.includes('Files'));
  box.addEventListener('dragenter', e => { if (accepts(e)) { n++; hint.classList.remove('hid'); e.preventDefault(); } });
  box.addEventListener('dragleave', () => { if (n && --n <= 0) { n = 0; hint.classList.add('hid'); } });
  box.addEventListener('dragover', e => { if (accepts(e)) { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; } });
  box.addEventListener('drop', async e => {
    if (!accepts(e)) return;
    e.preventDefault();
    n = 0;
    hint.classList.add('hid');
    const src = dragSrc;
    dragSrc = null;
    if (src === LC) return copyToHost();
    if (src === F) return copyToLocal();
    if (!F.path) return toast('Сначала открой папку хоста, куда закачивать');
    const entries = [...e.dataTransfer.items].map(i => i.webkitGetAsEntry && i.webkitGetAsEntry()).filter(Boolean);
    const out = [];
    const walk = async (en, base) => {
      if (en.isFile) out.push({ file: await new Promise((r, j) => en.file(r, j)), rel: base + en.name });
      else if (en.isDirectory) {
        const rd = en.createReader();
        let any = false;
        for (;;) {
          const list = await new Promise((r, j) => rd.readEntries(r, j));
          if (!list.length) break;
          any = true;
          for (const c of list) await walk(c, base + en.name + '\\');
        }
        if (!any) out.push({ dir: true, rel: base + en.name });
      }
    };
    for (const en of entries) await walk(en, '');
    uploadFiles(out);
  });
}
function paneDragStart(P, i, e) {
  const x = P.view[i];
  if (!x || x.drive || x.place) { e.preventDefault(); return; }
  if (!P.sel.has(x.n)) { P.sel.clear(); P.sel.add(x.n); P.last = i; paneMarkSel(P); }
  setActive(P);
  dragSrc = P;
  e.dataTransfer.effectAllowed = 'copy';
  e.dataTransfer.setData('text/plain', [...P.sel].join('\n'));
}

// ---------- левая панель: папка этого компьютера ----------
const IDB = (() => {  // маленькое хранилище ключ-значение (handle папки в localStorage не положить)
  let p = null;
  const db = () => p || (p = new Promise((res, rej) => {
    const r = indexedDB.open('webdesk', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('kv');
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  }));
  const tx = async (mode, fn) => {
    const d = await db();
    return new Promise((res, rej) => {
      const t = d.transaction('kv', mode), q = fn(t.objectStore('kv'));
      t.oncomplete = () => res(q.result);
      t.onerror = () => rej(t.error);
    });
  };
  return { get: k => tx('readonly', s => s.get(k)), set: (k, v) => tx('readwrite', s => s.put(v, k)) };
})();
async function lInit() {
  if (LC.inited) return;
  LC.inited = true;
  if (!canLocal) return paneRender(LC);
  if (useOPFS) return lUse(await navigator.storage.getDirectory(), false);
  try { LC.recent = (await IDB.get('local.recent')) || []; } catch (e) { LC.recent = []; }
  lRecentSel();
  if (LC.recent.length) await lUse(LC.recent[0].h, false);
  else paneRender(LC);
}
async function lPerm(h, ask) {
  if (!h.queryPermission) return true;  // OPFS — всегда можно
  const o = { mode: 'readwrite' };
  if (await h.queryPermission(o) === 'granted') return true;
  return ask ? (await h.requestPermission(o)) === 'granted' : false;
}
async function lUse(h, ask) {  // сделать h корнем левой панели
  let ok = false;
  try { ok = await lPerm(h, ask); } catch (e) { toast('Доступ к папке: ' + e.message); }
  if (!ok) { LC.need = h; LC.root = null; LC.stack = []; return paneRender(LC); }
  LC.need = null;
  LC.root = h;
  LC.stack = [{ h, name: h.name || 'хранилище сайта' }];
  lRemember(h);
  await lList();
}
async function lRemember(h) {
  if (useOPFS) return;
  const r = [];
  for (const x of LC.recent) if (!(await x.h.isSameEntry(h).catch(() => false))) r.push(x);
  LC.recent = [{ name: h.name, h }, ...r].slice(0, 8);
  IDB.set('local.recent', LC.recent).catch(() => {});
  lRecentSel();
}
function lRecentSel() {
  const s = $('l_recent');
  if (!s) return;
  s.innerHTML = '';
  s.add(new Option('Недавние…', '-'));
  LC.recent.forEach((r, i) => s.add(new Option('📁 ' + r.name, String(i))));
  s.add(new Option('📂 Другая папка…', 'pick'));
  s.value = '-';
}
function lRecentPick(s) {
  const v = s.value;
  s.value = '-';
  if (v === 'pick') lPick();
  else if (v !== '-' && LC.recent[+v]) lUse(LC.recent[+v].h, true);
}
async function lPick() {
  if (!window.showDirectoryPicker) return toast('Браузер не умеет открывать папки компьютера');
  try { await lUse(await showDirectoryPicker({ id: 'webdesk', mode: 'readwrite' }), true); }
  catch (e) { if (e.name !== 'AbortError') toast('Папка: ' + e.message); }
}
const lCur = () => LC.stack[LC.stack.length - 1].h;
async function lList(keepSel) {
  if (!LC.root) return paneRender(LC);
  const out = [];
  try {
    // fh — handle (не h: у списка хоста h — признак «скрытый»)
    for await (const [n, h] of lCur().entries()) out.push({ n, d: h.kind === 'directory' ? 1 : 0, s: 0, m: 0, fh: h });
    await Promise.all(out.filter(x => !x.d).map(async x => { try { const f = await x.fh.getFile(); x.s = f.size; x.m = f.lastModified; } catch (e) {} }));
  } catch (e) {
    if (e.name === 'NotFoundError' && LC.stack.length > 1) { LC.stack.pop(); return lList(); }
    toast('Компьютер: ' + e.message);
    if (e.name === 'NotAllowedError' || e.name === 'SecurityError') { LC.need = LC.root; LC.root = null; LC.stack = []; }
  }
  LC.items = out;
  if (!keepSel) { LC.sel.clear(); LC.last = -1; }
  paneRender(LC);
}
function lEnter(h, name) { LC.stack.push({ h, name }); lList(); }
function lUp() { if (LC.stack.length > 1) { LC.stack.pop(); lList(); } }
async function lNewDir() {
  if (!LC.root) return toast('Сначала выбери папку на компьютере');
  const name = prompt('Имя новой папки', 'Новая папка');
  if (!name) return;
  try { await lCur().getDirectoryHandle(name, { create: true }); lList(); } catch (e) { toast('Не создано: ' + e.message); }
}
async function lDelete() {
  const s = selOf(LC);
  if (!s.length) return;
  if (!confirm(`Удалить с этого компьютера НАСОВСЕМ (браузер удаляет мимо корзины): ${s.length === 1 ? '«' + s[0].n + '»' : s.length + ' объектов'}?`)) return;
  for (const x of s) { try { await lCur().removeEntry(x.n, { recursive: true }); } catch (e) { toast(`«${x.n}»: ${e.message}`); } }
  lList();
}
function localEmpty() {
  const box = el('div', { class: 'lempty' });
  if (!canLocal) {
    box.append(el('p', {}, window.isSecureContext
      ? 'Этот браузер не умеет открывать папки компьютера: нужен Chrome или Edge на компьютере (на телефонах и в Firefox/Safari такого нет).'
      : 'Страница открыта по http — браузер не даёт доступа к файлам компьютера. Открой webdesk по https:// или с GitHub Pages.'),
      el('p', {}, 'Без этой панели тоже можно: на панели «🖥 Хост» кнопки «⬆ Файлы» / «⬆ Папку» закачивают на хост, «⬅ Скачать» сохраняет с хоста.'));
  } else if (LC.need) {
    box.append(el('p', {}, `Нужно разрешение на папку «${LC.need.name}» — браузер спрашивает его заново после перезапуска.`),
      el('button', { class: 'pri', onclick: () => lUse(LC.need, true) }, 'Разрешить доступ'), ' ',
      el('button', { onclick: () => lPick() }, '📂 Другая папка…'));
  } else {
    box.append(el('p', {}, 'Выбери папку на этом компьютере — и копируй файлы между ней и хостом кнопками или перетаскиванием. В следующий раз она откроется сама.'),
      el('button', { class: 'pri', onclick: () => lPick() }, '📂 Выбрать папку…'));
  }
  return box;
}

// ---------- копирование между панелями ----------
async function copyToHost() {  // выделенное слева → в открытую папку хоста
  const s = selOf(LC);
  if (!s.length) return toast('Выдели файлы или папки на компьютере (слева)');
  if (!F.path) return toast('Справа открой папку хоста, куда копировать');
  const out = [];
  const walk = async (h, rel) => {
    if (h.kind === 'file') return void out.push({ file: await h.getFile(), rel });
    let any = false;
    for await (const [n, c] of h.entries()) { any = true; await walk(c, rel + '\\' + n); }
    if (!any) out.push({ dir: true, rel });
  };
  try { for (const x of s) await walk(x.fh, x.n); } catch (e) { return toast('Чтение с компьютера: ' + e.message); }
  uploadFiles(out);
}
async function copyToLocal() {  // выделенное справа → в открытую папку компьютера
  const s = selOf(F).filter(x => !x.drive && !x.place);
  if (!s.length) return toast('Выдели файлы или папки хоста (справа)');
  if (!LC.root) return toast(canLocal ? 'Слева выбери папку на компьютере, куда скачивать' : 'Папки компьютера недоступны в этом браузере');
  try { if (!await lPerm(LC.root, true)) return toast('Нет доступа к папке компьютера'); } catch (e) { return toast('Доступ: ' + e.message); }
  const dir = lCur(), have = new Set(LC.items.map(y => y.n.toLowerCase()));
  const ex = s.filter(x => have.has(x.n.toLowerCase())).map(x => x.n);
  const replace = !ex.length || confirm(`Уже есть на компьютере: ${ex.slice(0, 5).join(', ')}${ex.length > 5 ? ' …' : ''}\nЗаменить? (Отмена — пропустить их)`);
  for (const x of s) {
    if (!replace && ex.includes(x.n)) continue;
    try {
      if (x.d) await downloadDir(full(x), await dir.getDirectoryHandle(x.n, { create: true }));
      else await downloadFile(full(x), x.n, x.s, dir);
    } catch (e) { toast(`«${x.n}»: ${e.message}`); }
  }
  if (LC.root) lList(true);
}

async function showFiles() {
  buildFiles();
  panelOpen('files', true);
  lInit();
  if (!F.roots) {
    try { F.roots = await rpc('fs.roots'); } catch (e) { return toast('Файлы: ' + e.message); }
    const sel = $('f_places');
    sel.innerHTML = '';
    sel.add(new Option('Диски и папки…', '-'));
    sel.add(new Option('🖥 Диски хоста', ''));
    for (const r of F.roots.roots) sel.add(new Option(`💽 ${r.p} ${r.n || ''} — свободно ${fmtSize(r.free)}`, r.p));
    for (const p of F.roots.places) sel.add(new Option('📁 ' + p.n, p.p));
  }
  go(F.path);
}

async function go(path) {
  F.sel.clear();
  F.last = -1;
  if (!path) {  // диски и избранные папки хоста
    F.path = '';
    F.items = (F.roots ? F.roots.roots : []).map(r => ({ n: r.p, d: 1, s: r.total - r.free, m: 0, drive: r }))
      .concat((F.roots ? F.roots.places : []).map(p => ({ n: p.p, d: 1, s: 0, m: 0, place: p.n })));
    paneRender(F);
    return;
  }
  try {
    const r = await rpc('fs.list', { path });
    F.path = r.path;
    F.items = r.items;
    cfg.filesPath = F.path; saveCfg();
    paneRender(F);
    if (FA === F) $('f_list').focus();
  } catch (e) { toast('Не открыть «' + path + '»: ' + e.message); }
}

// ---------- общее для обеих панелей: список, выделение, клавиши ----------
function paneVisible(P) {
  let it = P.items.filter(x => (P.hidden || !x.h) && (!P.filter || x.n.toLowerCase().includes(P.filter)));
  const { k, asc } = P.sort;
  it.sort((a, b) => (b.d - a.d) || (k === 'n' ? a.n.localeCompare(b.n, 'ru', { numeric: true }) : (a[k] - b[k])) * (asc ? 1 : -1));
  return it;
}
const icon = x => x.drive ? '💽' : x.place ? '📁' : x.d ? '📁' : /\.(txt|md|log|ini|cfg|conf|json|xml|ya?ml|csv|js|ts|c|cpp|h|hpp|py|ps1|bat|cmd|sh|html?|css|sql|go|rs|java|cs)$/i.test(x.n) ? '📄' : /\.(zip|7z|rar|gz)$/i.test(x.n) ? '🗜' : /\.(jpe?g|png|gif|webp|bmp|ico)$/i.test(x.n) ? '🖼' : /\.(exe|msi|dll)$/i.test(x.n) ? '⚙' : '📃';
function paneRender(P) {
  if (P === F) $('f_path').value = F.path || 'Диски хоста';
  else $('l_path').value = LC.root ? LC.stack.map(s => s.name).join('\\') : '';
  const list = $(P.id + '_list');
  list.innerHTML = '';
  if (P === LC && !LC.root) { LC.view = []; list.append(localEmpty()); return; }
  const hdr = (k, t) => el('th', { onclick: () => { P.sort = { k, asc: P.sort.k === k ? !P.sort.asc : true }; paneRender(P); } }, t + (P.sort.k === k ? (P.sort.asc ? ' ▲' : ' ▼') : ''));
  const tb = el('table', {}, el('tr', {}, hdr('n', 'Имя'), hdr('s', 'Размер'), hdr('m', 'Изменён')));
  const items = paneVisible(P);
  P.view = items;
  items.forEach((x, i) => tb.append(el('tr', {
    'data-i': i,
    class: P.sel.has(x.n) ? 'sel' : '',
    draggable: x.drive || x.place ? null : 'true',
    onclick: e => paneSelect(P, i, e),
    ondblclick: () => paneOpen(P, x),
    ondragstart: e => paneDragStart(P, i, e),
  },
    el('td', {}, icon(x) + ' ' + (x.place ? x.place + '  ' : '') + x.n + (x.drive && x.drive.n ? '  ' + x.drive.n : '')),
    el('td', { class: 'num' }, x.drive ? `${fmtSize(x.drive.free)} своб.` : x.d ? '' : fmtSize(x.s)),
    el('td', {}, x.m ? fmtDate(x.m) : ''))));
  if (!items.length) tb.append(el('tr', {}, el('td', { colspan: 3, class: 'empty' }, P.items.length ? 'ничего не подходит под фильтр' : 'пусто')));
  list.append(tb);
}
function paneMarkSel(P) {  // без перерисовки (перерисовка во время dragstart сорвала бы перетаскивание)
  for (const r of $(P.id + '_list').querySelectorAll('tr[data-i]')) { const x = P.view[+r.dataset.i]; r.classList.toggle('sel', !!x && P.sel.has(x.n)); }
}
function paneSelect(P, i, e) {
  setActive(P);
  const x = P.view[i];
  if (e.shiftKey && P.last >= 0) {
    const [a, b] = [Math.min(P.last, i), Math.max(P.last, i)];
    if (!e.ctrlKey) P.sel.clear();
    for (let k = a; k <= b; k++) P.sel.add(P.view[k].n);
  } else if (e.ctrlKey || e.metaKey) { P.sel.has(x.n) ? P.sel.delete(x.n) : P.sel.add(x.n); P.last = i; }
  else { P.sel.clear(); P.sel.add(x.n); P.last = i; }
  paneMarkSel(P);
}
function paneOpen(P, x) {
  if (P === F) return openItem(x);
  if (x.d) return lEnter(x.fh, x.n);
  toast('Это файл на вашем компьютере. Чтобы открыть его в редакторе — скопируй на хост (➡)');
}
function paneKeys(P, e) {
  const k = e.key;
  if (k === 'Tab') { e.preventDefault(); setActive(other(P), true); }
  else if (k === 'Enter') { const s = selOf(P); if (P === F) openSel(); else if (s.length === 1) paneOpen(P, s[0]); }
  else if (k === 'Backspace') P === F ? go(pparent(F.path)) : lUp();
  else if (k === 'Delete') P === F ? deleteSel() : lDelete();
  else if (k === 'F2' && P === F) renameSel();
  else if (k === 'F5') { e.preventDefault(); P === F ? go(F.path) : lList(true); }
  else if ((e.ctrlKey || e.metaKey) && k.toLowerCase() === 'a') { e.preventDefault(); P.view.forEach(x => P.sel.add(x.n)); paneMarkSel(P); }
  else if (k === 'ArrowDown' || k === 'ArrowUp') {
    e.preventDefault();
    const i = Math.max(0, Math.min(P.view.length - 1, P.last + (k === 'ArrowDown' ? 1 : -1)));
    if (P.view[i]) {
      P.sel.clear(); P.sel.add(P.view[i].n); P.last = i; paneMarkSel(P);
      const r = $(P.id + '_list').querySelector(`tr[data-i="${i}"]`);
      if (r) r.scrollIntoView({ block: 'nearest' });
    }
  }
}
const selOf = P => (P.view || []).filter(x => P.sel.has(x.n));
const selItems = () => selOf(F);
const full = x => (x.drive || x.place) ? x.n : pjoin(F.path, x.n);
const BINARY = /\.(exe|dll|sys|msi|zip|7z|rar|gz|tgz|bz2|xz|iso|img|vhdx?|jpe?g|png|gif|webp|bmp|ico|mp[34]|mkv|avi|mov|webm|wav|flac|ogg|pdf|docx?|xlsx?|pptx?|db|sqlite|bin|dat|pak|class|jar|pyc|obj|o|a|lib|pdb)$/i;
function openItem(x) {
  if (x.d) return go(full(x));
  if (BINARY.test(x.n)) return download([x]);
  edOpen(full(x));
}
function openSel() { const s = selItems(); if (s.length === 1) openItem(s[0]); else if (s.length) s.filter(x => !x.d).forEach(x => edOpen(full(x))); }

async function newItem(dir) {
  if (!F.path) return toast('Сначала открой папку');
  const name = prompt(dir ? 'Имя новой папки' : 'Имя нового файла', dir ? 'Новая папка' : 'новый.txt');
  if (!name) return;
  try {
    await rpc(dir ? 'fs.mkdir' : 'fs.newfile', { path: pjoin(F.path, name) });
    await go(F.path);
    if (!dir) edOpen(pjoin(F.path, name));
  } catch (e) { toast('Не создано: ' + e.message); }
}
async function renameSel() {
  const s = selItems();
  if (s.length !== 1 || !F.path) return toast('Выдели один объект');
  const name = prompt('Новое имя', s[0].n);
  if (!name || name === s[0].n) return;
  try { await rpc('fs.rename', { path: pjoin(F.path, s[0].n), to: pjoin(F.path, name) }); go(F.path); }
  catch (e) { toast('Не переименовано: ' + e.message); }
}
async function deleteSel() {
  const s = selItems();
  if (!s.length || !F.path) return;
  if (!confirm(`Удалить в корзину Windows: ${s.length === 1 ? '«' + s[0].n + '»' : s.length + ' объектов'}?\n(можно восстановить из корзины на хосте)`)) return;
  for (const x of s) { try { await rpc('fs.del', { path: pjoin(F.path, x.n) }); } catch (e) { toast(`«${x.n}»: ${e.message}`); } }
  go(F.path);
}

// ---------- передачи ----------
const DL = new Map(), UL = new Map();
function addXfer(dir, name, size) {
  buildFiles();
  if ($('files').classList.contains('hid')) panelOpen('files', true);  // прогресс передач — внизу панели файлов
  const bar = el('i'), info = el('span', { class: 'xi' }, ''), row = el('div', { class: 'xf' });
  const t = { dir, name, size, done: 0, t0: now(), canceled: false, row };
  row.append(el('span', { class: 'xn', title: name }, (dir === 'down' ? '⬇ ' : '⬆ ') + name), el('span', { class: 'xb' }, bar), info,
    el('button', { onclick: () => { t.canceled = true; t.cancel && t.cancel(); } }, '✕'));
  $('f_xfers').prepend(row);
  t.progress = n => {
    t.done = n;
    const dt = (now() - t.t0) / 1000, sp = n / Math.max(dt, 0.001), sz = t.size;
    bar.style.width = (sz ? 100 * n / sz : 100) + '%';
    info.textContent = `${fmtSize(n)} / ${fmtSize(sz)} · ${fmtSize(sp)}/с` + (sp > 0 && sz > n ? ` · ещё ${fmtDur((sz - n) / sp)}` : '');
  };
  t.end = (msg, ok = true) => { info.textContent = msg; row.classList.add(ok ? 'ok' : 'bad'); setTimeout(() => row.remove(), ok ? 8000 : 30000); };
  t.progress(0);
  return t;
}

// Скачивание: хост толкает куски (0x20) сам, мы подтверждаем каждый (так хост держит очередь короткой и уступает видео).
// С File System Access API пишем прямо в файл на диске (позиционная запись), иначе собираем Blob и отдаём браузеру.
async function download(items) {
  const files = items.filter(x => !x.d);
  const dirs = items.filter(x => x.d && !x.drive);
  if (dirs.length) {
    if (!window.showDirectoryPicker) toast('Папки целиком скачиваются через File System Access API — нужен HTTPS (или localhost). Сейчас — только файлы.', 6000);
    else {
      try {
        const root = await showDirectoryPicker({ mode: 'readwrite' });
        for (const d of dirs) await downloadDir(full(d), await root.getDirectoryHandle(pname(full(d)), { create: true }));
      } catch (e) { if (e.name !== 'AbortError') toast('Папка: ' + e.message); }
    }
  }
  for (const x of files) await downloadFile(full(x), x.n, x.s);
}
async function downloadDir(path, handle) {
  const r = await rpc('fs.list', { path });
  for (const it of r.items) {
    if (it.d) await downloadDir(pjoin(path, it.n), await handle.getDirectoryHandle(it.n, { create: true }));
    else await downloadFile(pjoin(path, it.n), it.n, it.s, handle);
  }
}
async function downloadFile(path, name, size, dirHandle) {
  let writable = null;
  try {
    if (dirHandle) writable = await (await dirHandle.getFileHandle(name, { create: true })).createWritable();
    else if (hasFSA) writable = await (await showSaveFilePicker({ suggestedName: name })).createWritable();
  } catch (e) { if (e.name === 'AbortError') return; toast('Диск: ' + e.message); if (dirHandle) return; }
  const t = addXfer('down', name, size);
  try {
    const r = await rpc('dl.open', { path });
    t.size = r.size;
    const parts = writable ? null : new Map();
    await new Promise((resolve, reject) => {
      const d = { t, writable, parts, size: r.size, got: 0, offs: new Set(), chain: Promise.resolve(), resolve, reject };
      t.cancel = () => { DL.delete(r.x); rpc('x.close', { x: r.x }).catch(() => {}); reject(new Error('отменено')); };
      DL.set(r.x, d);
      if (!r.size) { DL.delete(r.x); rpc('x.close', { x: r.x }).catch(() => {}); resolve(); }
    });
    if (writable) await writable.close();
    else {
      const ps = [...parts.entries()].sort((a, b) => a[0] - b[0]).map(p => p[1]);
      const a = el('a', { href: URL.createObjectURL(new Blob(ps)), download: name });
      document.body.append(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 60000);
    }
    t.end('готово ✓');
  } catch (e) {
    if (writable) try { await writable.abort(); } catch (x) {}
    t.end('ошибка: ' + e.message, false);
  }
}
async function onDl(buf) {
  const dv = new DataView(buf);
  const x = dv.getUint32(1, true), off = dv.getUint32(5, true) + dv.getUint32(9, true) * 4294967296, flags = dv.getUint8(13);
  sendJson({ t: 'xa', x, o: off, n: buf.byteLength });  // сразу: хост освобождает окно
  const d = DL.get(x);
  if (!d || d.offs.has(off)) return;
  d.offs.add(off);
  let data = new Uint8Array(buf, 18);
  if (flags & 1) data = await inflateBytes(data);
  else data = data.slice();
  if (d.writable) d.chain = d.chain.then(() => d.writable.write({ type: 'write', position: off, data }));
  else d.parts.set(off, data);
  d.got += data.length;
  d.t.progress(d.got);
  if (d.got >= d.size) {
    DL.delete(x);
    rpc('x.close', { x }).catch(() => {});
    d.chain.then(d.resolve, d.reject);
  }
}

// Закачка: куски по 64 КБ (сжатые, если сжимаются), окно подтверждений подстраивается по задержке
async function pickUpload(dir) {
  if (!F.path) return toast('Сначала открой папку, куда закачивать');
  if (hasFSA) {
    try {
      if (dir) {
        const h = await showDirectoryPicker();
        const out = [];
        const walk = async (dh, base) => {
          for await (const [n, c] of dh.entries()) {
            if (c.kind === 'file') out.push({ file: await c.getFile(), rel: base + n });
            else await walk(c, base + n + '\\');
          }
        };
        await walk(h, h.name + '\\');
        return uploadFiles(out);
      }
      const hs = await showOpenFilePicker({ multiple: true });
      return uploadFiles(await Promise.all(hs.map(async h => { const f = await h.getFile(); return { file: f, rel: f.name }; })));
    } catch (e) { if (e.name === 'AbortError') return; }
  }
  $(dir ? 'f_updir' : 'f_up').click();
}
let upQueue = Promise.resolve();
function uploadFiles(list) {
  if (!list.length) return;
  const base = F.path;
  upQueue = upQueue.then(async () => {
    const dirs = new Set();  // {dir:true} — пустая папка: создать и её саму
    for (const { rel, dir } of list) { const p = rel.split('\\'); for (let i = 1; i < p.length + (dir ? 1 : 0); i++) dirs.add(p.slice(0, i).join('\\')); }
    for (const d of [...dirs].sort((a, b) => a.length - b.length)) await rpc('fs.mkdir', { path: pjoin(base, d) }).catch(() => {});
    for (const it of list) if (!it.dir) await uploadOne(it.file, pjoin(base, it.rel), it.rel);
    if (F.path === base) go(base);
  });
}
async function uploadOne(file, path, label) {
  const t = addXfer('up', label, file.size);
  let r;
  try {
    try { r = await rpc('ul.open', { path, size: file.size, mtime: file.lastModified || 0 }); }
    catch (e) {
      if (e.message !== 'exists') throw e;
      if (!confirm(`«${path}» уже есть на хосте. Заменить?`)) { t.end('пропущен', false); return; }
      r = await rpc('ul.open', { path, size: file.size, mtime: file.lastModified || 0, overwrite: 1 });
    }
    const x = r.x, CH = 65536;
    const u = { x, infl: new Map(), win: 2 * CH, base: 0, acked: 0, wake: null };
    UL.set(x, u);
    let zip = !NOZIP.test(file.name), off = 0;
    const sendChunk = async (o) => {
      const end = Math.min(file.size, o + CH);
      let data = new Uint8Array(await file.slice(o, end).arrayBuffer()), flags = 0;
      if (zip) { const z = await deflateBytes(data); if (z.length < data.length * 0.95) { data = z; flags = 1; } else zip = false; }
      const m = new Uint8Array(14 + data.length), dv = new DataView(m.buffer);
      m[0] = 0x21; dv.setUint32(1, x, true); dv.setUint32(5, o % 4294967296, true); dv.setUint32(9, Math.floor(o / 4294967296), true); m[13] = flags; m.set(data, 14);
      u.infl.set(o, { t: now(), n: m.length, raw: end - o });
      sendBest(m, false);
    };
    while (off < file.size || u.infl.size) {
      if (t.canceled) throw new Error('отменено');
      let bytes = 0;
      for (const v of u.infl.values()) bytes += v.n;
      while (off < file.size && bytes < u.win) {
        await sendChunk(off);
        bytes += CH;
        off = Math.min(file.size, off + CH);
      }
      await new Promise(res => { u.wake = res; setTimeout(res, 1000); });
      // потерянные куски (обрыв полосы) — повторить
      for (const [o, v] of u.infl) if (now() - v.t > Math.max(8000, 4 * (S ? S.rtt : 300))) await sendChunk(o);
      t.progress(u.acked);
    }
    await rpc('ul.done', { x });
    t.progress(file.size);
    t.end('готово ✓');
  } catch (e) {
    if (r) rpc('x.close', { x: r.x }).catch(() => {});
    t.end('ошибка: ' + e.message, false);
  } finally { if (r) UL.delete(r.x); }
}
function onXa(m) {  // подтверждение куска закачки
  const u = UL.get(m.x);
  if (!u) return;
  const v = u.infl.get(m.o);
  if (!v) return;
  u.infl.delete(m.o);
  u.acked += v.raw;
  const rtt = now() - v.t, base = Math.max(S ? S.rtt : 200, 50);
  if (!u.base || rtt < u.base) u.base = rtt;
  // окно: растём, пока задержка не выросла (своя очередь), иначе ужимаемся — чтобы не душить ввод и видео
  if (rtt < 1.5 * Math.max(base, u.base)) u.win = Math.min(u.win + 65536, 8 << 20);
  else if (rtt > 3 * Math.max(base, u.base)) u.win = Math.max(65536, u.win * 0.7);
  if (u.wake) { const w = u.wake; u.wake = null; w(); }
}
async function downloadSel() {
  const s = selItems().filter(x => !x.drive && !x.place);
  if (!s.length) return toast('Выдели файлы или папки хоста');
  if (LC.root) return copyToLocal();  // слева открыта папка компьютера — туда, без диалогов
  download(s);
}

// ---------- редактор ----------
const ED = { tabs: [], cur: null, fs: +(cfg.edFs || 14), wrap: !!cfg.edWrap };
const LANG = (() => {
  const cKw = 'if else for while do switch case default break continue return goto struct class enum union typedef namespace using template typename public private protected virtual override static const constexpr inline extern volatile auto void bool char short int long float double unsigned signed true false nullptr NULL new delete this try catch throw import export from function var let async await yield of in instanceof typeof interface type implements extends package func go defer chan map range select fn mut impl trait pub use mod match where self Self crate string number boolean any null undefined final sizeof include define pragma ifdef ifndef endif';
  return {
    c: { re: /\.(c|h|cc|cpp|cxx|hpp|hh|cs|java|js|mjs|cjs|ts|tsx|jsx|go|rs|swift|kt|php|css|scss|less|json|jsonc|proto|glsl|hlsl)$/i, line: '//', block: ['/*', '*/'], str: '"\'`', kw: new Set(cKw.split(' ')) },
    py: { re: /\.(py|pyw)$/i, line: '#', str: '"\'', kw: new Set('def class if elif else for while try except finally with as return yield import from pass break continue lambda None True False and or not in is global nonlocal raise assert del async await self'.split(' ')) },
    sh: { re: /\.(sh|bash|zsh|ps1|psm1|psd1|ya?ml|toml|ini|cfg|conf|env|properties|rb|pl|r|cmake|gitignore|dockerfile)$|(^|\\)(makefile|dockerfile)$/i, line: '#', str: '"\'', kw: new Set('if then else elif fi for while do done case esac function return in local export param foreach switch try catch finally throw begin process end true false null'.split(' ')), ci: true },
    sql: { re: /\.sql$/i, line: '--', block: ['/*', '*/'], str: '\'"', kw: new Set('select from where and or not insert into values update set delete create table index view drop alter add primary key foreign references join left right inner outer on group by order having limit offset as distinct union all null is in like between case when then else end begin commit rollback'.split(' ')), ci: true },
    bat: { re: /\.(bat|cmd)$/i, line: '::', str: '"', kw: new Set('if else for do goto call set echo exit not exist defined errorlevel setlocal endlocal in rem'.split(' ')), ci: true },
    xml: { re: /\.(xml|html?|svg|xaml|csproj|vcxproj|props|targets|config|plist|resx|xsd|xsl)$/i, xml: true },
    md: { re: /\.(md|markdown)$/i, md: true },
  };
})();
const langOf = p => Object.values(LANG).find(L => L.re.test(p)) || null;
const span = (c, s) => `<span class="h${c}">${escHtml(s)}</span>`;
function hlCode(src, L) {
  let out = '', i = 0, plain = 0;
  const n = src.length, flush = to => { if (to > plain) out += escHtml(src.slice(plain, to)); };
  const isW = c => /[\w$]/.test(c);
  while (i < n) {
    const c = src[i];
    let j = -1, cls = '';
    if (L.line && src.startsWith(L.line, i)) { j = src.indexOf('\n', i); if (j < 0) j = n; cls = 'c'; }
    else if (L.block && src.startsWith(L.block[0], i)) { j = src.indexOf(L.block[1], i + L.block[0].length); j = j < 0 ? n : j + L.block[1].length; cls = 'c'; }
    else if (L.str.includes(c)) {
      j = i + 1;
      while (j < n && src[j] !== c) { if (src[j] === '\\') j++; else if (src[j] === '\n' && c !== '`') break; j++; }
      j = Math.min(n, j + 1); cls = 's';
    } else if (c >= '0' && c <= '9' && !isW(src[i - 1] || ' ')) {
      const m = /^(0[xX][0-9a-fA-F_]+|\d[\d_]*\.?\d*([eE][+-]?\d+)?)[a-zA-Z]*/.exec(src.slice(i, i + 40));
      j = i + m[0].length; cls = 'n';
    } else if (/[A-Za-z_$]/.test(c) && !isW(src[i - 1] || ' ')) {
      j = i + 1;
      while (j < n && isW(src[j])) j++;
      const w = src.slice(i, j);
      if (L.kw.has(L.ci ? w.toLowerCase() : w)) cls = 'k';
      else if (src[j] === '(') cls = 'f';
      else { i = j; continue; }
    }
    if (cls) { flush(i); out += span(cls, src.slice(i, j)); i = plain = j; } else i++;
  }
  flush(n);
  return out;
}
function hlXml(src) {
  return escHtml(src)
    .replace(/&lt;!--[\s\S]*?--&gt;/g, m => `<span class="hc">${m}</span>`)
    .replace(/(&lt;\/?)([\w:.-]+)/g, (m, a, b) => `${a}<span class="hk">${b}</span>`)
    .replace(/([\w:.-]+)(=)(&quot;|")([^"]*?)(")/g, (m, a, b, q, v) => `<span class="hf">${a}</span>=<span class="hs">"${v}"</span>`);
}
function hlMd(src) {
  return escHtml(src).replace(/^(#{1,6} .*)$/gm, '<span class="hk">$1</span>').replace(/(`[^`\n]+`)/g, '<span class="hs">$1</span>')
    .replace(/^(\s*[-*+] |\s*\d+\. )/gm, '<span class="hn">$1</span>');
}
function highlight(tab) {
  if (!tab.lang || tab.ta.value.length > 400000) { tab.hl.textContent = ''; tab.pane.classList.add('plain'); return; }
  tab.pane.classList.remove('plain');
  const v = tab.ta.value + '\n';
  tab.hl.innerHTML = tab.lang.xml ? hlXml(v) : tab.lang.md ? hlMd(v) : hlCode(v, tab.lang);
}

function buildEditor() {
  if ($('editor').dataset.built) return;
  $('editor').dataset.built = '1';
  const b = (t, title, fn, id) => el('button', { title, onclick: fn, id }, t);
  const encSel = el('select', { id: 'ed_enc', title: 'Кодировка файла', onchange: () => edSetEnc() },
    ...[['utf8', 'UTF-8'], ['utf8bom', 'UTF-8 с BOM'], ['utf16le', 'UTF-16 LE'], ['utf16be', 'UTF-16 BE'], ['cp1251', 'Windows-1251'], ['cp866', 'CP866 (DOS)'], ['koi8r', 'KOI8-R'], ['cp1252', 'Windows-1252']]
      .map(([v, t]) => el('option', { value: v }, t)));
  const eolSel = el('select', { id: 'ed_eol', title: 'Концы строк', onchange: () => { const t = ED.cur; if (t) { t.eol = eolSel.value; t.metaDirty = true; edDirty(t); } } },
    el('option', { value: 'crlf' }, 'CRLF (Windows)'), el('option', { value: 'lf' }, 'LF (Unix)'));
  $('editor').append(
    el('div', { class: 'ed-top' },
      el('div', { id: 'ed_tabs', class: 'ed-tabs' }),
      b('💾', 'Сохранить (Ctrl+S)', () => edSave(ED.cur)),
      b('🔍', 'Найти (Ctrl+F)', () => edFind(false)),
      b('⇄', 'Заменить (Ctrl+H)', () => edFind(true)),
      b('↧', 'Перейти к строке (Ctrl+G)', () => edGoto()),
      b('⏎', 'Перенос строк', () => { ED.wrap = !ED.wrap; cfg.edWrap = ED.wrap; saveCfg(); ED.tabs.forEach(edApplyView); }),
      b('A−', 'Мельче', () => edFont(-1)), b('A+', 'Крупнее', () => edFont(1)),
      encSel, eolSel,
      b('⟳', 'Перечитать с диска', () => edReload(ED.cur)),
      b('✕', 'Скрыть редактор (вкладки сохранятся)', () => { $('editor').classList.add('hid'); focusKb(); })),
    el('div', { id: 'ed_find', class: 'ed-find hid' },
      el('input', { id: 'ed_q', placeholder: 'найти', onkeydown: e => { if (e.key === 'Enter') { e.preventDefault(); edFindNext(e.shiftKey ? -1 : 1); } if (e.key === 'Escape') edFindClose(); }, oninput: () => edCount() }),
      el('input', { id: 'ed_r', placeholder: 'заменить на', onkeydown: e => { if (e.key === 'Enter') { e.preventDefault(); edReplace(); } if (e.key === 'Escape') edFindClose(); } }),
      el('label', { class: 'ck', title: 'Учитывать регистр' }, el('input', { id: 'ed_case', type: 'checkbox', onchange: () => edCount() }), 'Aa'),
      el('label', { class: 'ck', title: 'Регулярное выражение ($1… в замене)' }, el('input', { id: 'ed_re', type: 'checkbox', onchange: () => edCount() }), '.*'),
      el('label', { class: 'ck', title: 'Слово целиком' }, el('input', { id: 'ed_word', type: 'checkbox', onchange: () => edCount() }), 'Слово'),
      b('↑', 'Предыдущее (Shift+Enter)', () => edFindNext(-1)), b('↓', 'Следующее (Enter)', () => edFindNext(1)),
      b('Заменить', '', () => edReplace()), b('Заменить всё', '', () => edReplaceAll()),
      el('span', { id: 'ed_cnt', class: 'cnt' }), b('✕', 'Закрыть поиск (Esc)', () => edFindClose())),
    el('div', { id: 'ed_body', class: 'ed-body' }),
    el('div', { id: 'ed_status', class: 'ed-status' }));
  window.addEventListener('beforeunload', e => { if (ED.tabs.some(t => t.dirty)) { e.preventDefault(); e.returnValue = ''; } });
}

async function edOpen(path, enc) {
  buildEditor();
  $('editor').classList.remove('hid');
  let tab = ED.tabs.find(t => t.path.toLowerCase() === path.toLowerCase());
  if (tab && !enc) return edSwitch(tab);
  let r;
  try { r = await rpc('fs.read', { path, enc: enc || '' }); }
  catch (e) {
    if (/двоичный/.test(e.message) && confirm(`«${pname(path)}» — двоичный файл. Скачать его?`)) downloadFile(path, pname(path), 0);
    else if (!/двоичный/.test(e.message)) toast('Не открыть: ' + e.message, 5000);
    if (!ED.tabs.length) $('editor').classList.add('hid');
    return;
  }
  if (!tab) {
    tab = { path, name: pname(path), lang: langOf(path) };
    tab.ta = el('textarea', { class: 'ed-ta', spellcheck: 'false', autocapitalize: 'off', autocomplete: 'off' });
    tab.hl = el('pre', { class: 'ed-hl' });
    tab.gutIn = el('div', { class: 'ed-gut-in' });
    tab.gut = el('div', { class: 'ed-gut' }, tab.gutIn);
    tab.pane = el('div', { class: 'ed-pane hid' }, tab.gut, el('div', { class: 'ed-scroll' }, tab.hl, tab.ta));
    tab.tabEl = el('div', { class: 'ed-tab', title: path, onclick: () => edSwitch(tab), onauxclick: e => { if (e.button === 1) edClose(tab); } },
      el('span', {}, tab.name), el('b', { onclick: e => { e.stopPropagation(); edClose(tab); } }, '×'));
    $('ed_tabs').append(tab.tabEl);
    $('ed_body').append(tab.pane);
    ED.tabs.push(tab);
    edWire(tab);
  }
  Object.assign(tab, { enc: r.enc, bom: !!r.bom, eol: r.eol, mtime: r.mtime, size: r.size, saved: r.text, dirty: false, metaDirty: false });
  tab.ta.value = r.text;
  tab.indent = /^\t/m.test(r.text) || !/^ {2,}/m.test(r.text) ? '\t' : (/^ {4}/m.test(r.text) ? '    ' : '  ');
  edApplyView(tab);
  edSwitch(tab);
  edDirty(tab);
}
function edSwitch(tab) {
  ED.cur = tab;
  for (const t of ED.tabs) { t.pane.classList.toggle('hid', t !== tab); t.tabEl.classList.toggle('on', t === tab); }
  $('ed_enc').value = tab.enc === 'utf8' && tab.bom ? 'utf8bom' : tab.enc;
  $('ed_eol').value = tab.eol;
  tab.ta.focus();
  edStatus();
}
function edApplyView(tab) {
  tab.pane.style.setProperty('--fs', ED.fs + 'px');
  tab.pane.classList.toggle('wrap', ED.wrap);
  tab.ta.setAttribute('wrap', ED.wrap ? 'soft' : 'off');
  highlight(tab);
  edGutter(tab, true);
  edSync(tab);
}
function edFont(d) { ED.fs = Math.max(9, Math.min(28, ED.fs + d)); cfg.edFs = ED.fs; saveCfg(); ED.tabs.forEach(edApplyView); }
function edGutter(tab, force) {
  const n = tab.ta.value.split('\n').length;
  if (!force && n === tab.lines) return;
  tab.lines = n;
  tab.gutIn.textContent = Array.from({ length: n }, (_, i) => i + 1).join('\n');
}
function edSync(tab) {  // прокрутка подсветки и номеров строк вслед за textarea
  const x = tab.ta.scrollLeft, y = tab.ta.scrollTop;
  tab.hl.style.transform = `translate(${-x}px, ${-y}px)`;
  tab.gutIn.style.transform = `translateY(${-y}px)`;
  if (ED.wrap) tab.hl.style.width = tab.ta.clientWidth + 'px';
}
function edDirty(tab) {
  const d = tab.metaDirty || tab.ta.value !== tab.saved;
  if (d !== tab.dirty) { tab.dirty = d; tab.tabEl.classList.toggle('dirty', d); }
  edStatus();
}
function edStatus() {
  const t = ED.cur;
  if (!t) return;
  const v = t.ta.value, p = t.ta.selectionStart;
  let line = 1, last = -1;
  for (let i = v.indexOf('\n'); i >= 0 && i < p; i = v.indexOf('\n', i + 1)) { line++; last = i; }
  const sel = t.ta.selectionEnd - p;
  $('ed_status').textContent = `${t.path}   ·   Стр ${line}, кол ${p - last}${sel ? ` (выделено ${sel})` : ''}   ·   строк ${t.lines}   ·   ` +
    `${$('ed_enc').selectedOptions[0].text}   ·   ${t.eol.toUpperCase()}   ·   ${t.dirty ? '● изменён' : 'сохранён' + (t.savedAt ? ' ' + t.savedAt : '')}`;
}
function edWire(tab) {
  const ta = tab.ta;
  let hlT = 0;
  ta.addEventListener('scroll', () => edSync(tab));
  ta.addEventListener('input', () => {
    edGutter(tab);
    clearTimeout(hlT);
    hlT = setTimeout(() => { highlight(tab); edSync(tab); edDirty(tab); }, ta.value.length > 100000 ? 150 : 30);
  });
  for (const ev of ['keyup', 'click', 'select']) ta.addEventListener(ev, () => edStatus());
  ta.addEventListener('keydown', e => {
    const k = e.key.toLowerCase(), mod = e.ctrlKey || e.metaKey;
    if (mod && k === 's') { e.preventDefault(); edSave(tab); }
    else if (mod && k === 'f') { e.preventDefault(); edFind(false); }
    else if (mod && k === 'h') { e.preventDefault(); edFind(true); }
    else if (mod && k === 'g') { e.preventDefault(); edGoto(); }
    else if (e.key === 'F3') { e.preventDefault(); edFindNext(e.shiftKey ? -1 : 1); }
    else if (e.key === 'Tab') { e.preventDefault(); edIndent(tab, e.shiftKey); }
    else if (e.key === 'Enter' && !mod) {  // автоотступ
      e.preventDefault();
      const v = ta.value, s = ta.selectionStart, ls = v.lastIndexOf('\n', s - 1) + 1;
      let ind = /^[ \t]*/.exec(v.slice(ls, s))[0];
      if (/[{[(:]\s*$/.test(v.slice(ls, s))) ind += tab.indent;
      document.execCommand('insertText', false, '\n' + ind);
    } else if (e.key === 'Escape') edFindClose();
  });
}
function edIndent(tab, out) {
  const ta = tab.ta, v = ta.value;
  let s = ta.selectionStart, e = ta.selectionEnd;
  if (s === e && !out) { document.execCommand('insertText', false, tab.indent); return; }
  const ls = v.lastIndexOf('\n', s - 1) + 1;
  let le = v.indexOf('\n', e - (e > s && v[e - 1] === '\n' ? 1 : 0));
  if (le < 0) le = v.length;
  const block = v.slice(ls, le);
  const nb = block.split('\n').map(l => out ? l.replace(new RegExp('^(\\t|' + ' '.repeat(tab.indent === '\t' ? 4 : tab.indent.length) + '| {1,3})'), '') : tab.indent + l).join('\n');
  ta.setSelectionRange(ls, le);
  document.execCommand('insertText', false, nb);
  ta.setSelectionRange(ls, ls + nb.length);
}
function edClose(tab) {
  if (tab.dirty && !confirm(`«${tab.name}» не сохранён. Закрыть без сохранения?`)) return;
  tab.pane.remove(); tab.tabEl.remove();
  ED.tabs = ED.tabs.filter(t => t !== tab);
  if (ED.cur === tab) { ED.cur = null; if (ED.tabs.length) edSwitch(ED.tabs[ED.tabs.length - 1]); else { $('editor').classList.add('hid'); focusKb(); } }
}
async function edSave(tab, force) {
  if (!tab) return;
  const text = tab.ta.value;
  try {
    const r = await rpc('fs.write', { path: tab.path, text, enc: tab.enc, bom: tab.bom ? 1 : 0, eol: tab.eol, mtime: tab.mtime, force: force ? 1 : 0 });
    tab.mtime = r.mtime; tab.saved = text; tab.metaDirty = false;
    tab.savedAt = new Date().toLocaleTimeString();
    edDirty(tab);
    toast(`Сохранено: ${tab.name} (${fmtSize(r.size)})`, 1500);
  } catch (e) {
    if (e.message === 'changed') { if (confirm(`«${tab.name}» изменён на хосте после открытия. Перезаписать своей версией?`)) return edSave(tab, true); }
    else alert('Не сохранено: ' + e.message);
  }
}
async function edReload(tab) {
  if (!tab) return;
  if (tab.dirty && !confirm('Несохранённые правки пропадут. Перечитать файл с диска?')) return;
  edOpen(tab.path, tab.enc);
}
function edSetEnc() {
  const t = ED.cur;
  if (!t) return;
  const v = $('ed_enc').value, enc = v === 'utf8bom' ? 'utf8' : v, bom = v === 'utf8bom' || v.startsWith('utf16');
  if (!t.dirty && confirm(`Перечитать файл как ${$('ed_enc').selectedOptions[0].text}?\nОК — перечитать байты в этой кодировке, Отмена — сохранить текст в ней при записи.`)) return edOpen(t.path, enc);
  t.enc = enc; t.bom = bom; t.metaDirty = true; edDirty(t);
}
function edGoto() {
  const t = ED.cur;
  if (!t) return;
  const n = parseInt(prompt(`Перейти к строке (1–${t.lines})`, ''), 10);
  if (!n) return;
  const v = t.ta.value;
  let p = 0;
  for (let i = 1; i < n; i++) { const q = v.indexOf('\n', p); if (q < 0) break; p = q + 1; }
  t.ta.focus();
  t.ta.setSelectionRange(p, p);
  edScrollTo(t, p);
  edStatus();
}
function edScrollTo(t, pos) {
  const line = t.ta.value.slice(0, pos).split('\n').length - 1, lh = ED.fs * 1.45;
  t.ta.scrollTop = Math.max(0, line * lh - t.ta.clientHeight / 2);
}
// поиск/замена
function edFind(replace) {
  const fb = $('ed_find');
  fb.classList.remove('hid');
  fb.classList.toggle('rep', replace);
  const t = ED.cur, sel = t ? t.ta.value.slice(t.ta.selectionStart, t.ta.selectionEnd) : '';
  if (sel && !sel.includes('\n')) $('ed_q').value = sel;
  $('ed_q').focus(); $('ed_q').select();
  edCount();
}
function edFindClose() { $('ed_find').classList.add('hid'); if (ED.cur) ED.cur.ta.focus(); }
function edRegex() {
  let q = $('ed_q').value;
  if (!q) return null;
  if (!$('ed_re').checked) q = q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if ($('ed_word').checked) q = `\\b(?:${q})\\b`;
  try { return new RegExp(q, 'gm' + ($('ed_case').checked ? '' : 'i')); } catch (e) { $('ed_cnt').textContent = 'ошибка в выражении'; return null; }
}
function edCount() {
  const t = ED.cur, re = edRegex();
  if (!t || !re) { if (!re && $('ed_q').value === '') $('ed_cnt').textContent = ''; return; }
  let n = 0;
  for (const m of t.ta.value.matchAll(re)) { if (++n >= 99999 || m[0] === '') break; }
  $('ed_cnt').textContent = n ? `найдено ${n}` : 'не найдено';
}
function edFindNext(dir) {
  const t = ED.cur, re = edRegex();
  if (!t || !re) return;
  const v = t.ta.value, ms = [];
  for (const m of v.matchAll(re)) { if (m[0] === '') break; ms.push([m.index, m.index + m[0].length]); if (ms.length > 200000) break; }
  if (!ms.length) { $('ed_cnt').textContent = 'не найдено'; return; }
  const s = t.ta.selectionStart, e = t.ta.selectionEnd;
  let k = dir > 0 ? ms.findIndex(m => m[0] >= e) : ms.findLastIndex(m => m[1] <= s);
  if (k < 0) k = dir > 0 ? 0 : ms.length - 1;
  t.ta.focus();
  t.ta.setSelectionRange(ms[k][0], ms[k][1]);
  edScrollTo(t, ms[k][0]);
  $('ed_q').focus();
  $('ed_cnt').textContent = `${k + 1} из ${ms.length}`;
  edStatus();
}
function edReplace() {
  const t = ED.cur, re = edRegex();
  if (!t || !re) return;
  const sel = t.ta.value.slice(t.ta.selectionStart, t.ta.selectionEnd);
  const one = new RegExp('^(?:' + re.source + ')$', re.flags.replace('g', ''));
  if (sel && one.test(sel)) {
    t.ta.focus();
    document.execCommand('insertText', false, $('ed_re').checked ? sel.replace(one, $('ed_r').value) : $('ed_r').value);
  }
  edFindNext(1);
}
function edReplaceAll() {
  const t = ED.cur, re = edRegex();
  if (!t || !re) return;
  const v = t.ta.value, n = (v.match(re) || []).length;
  if (!n) return;
  const nv = $('ed_re').checked ? v.replace(re, $('ed_r').value) : v.replace(re, () => $('ed_r').value);
  t.ta.focus();
  t.ta.select();
  document.execCommand('insertText', false, nv);  // одной правкой — Ctrl+Z откатит всё
  $('ed_cnt').textContent = `заменено ${n}`;
}
