'use strict';
// webdesk клиент: N параллельных WebSocket («полос»), сборка кадров из кусков, NACK потерянных кусков,
// AV1-декодирование через WebCodecs, ввод скан-кодами, курсор как CSS-курсор (рисуется браузером без задержки).
const $ = id => document.getElementById(id);
const cv = $('cv'), vv = $('vv'), wrap = $('wrap'), kb = $('kb');
const ctx = cv.getContext('2d', { alpha: false, desynchronized: true });
const enc = new TextEncoder();
// По http (не localhost) браузер прячет WebCodecs и WebCrypto → декодируем через MSE (fMP4 в <video>).
const AV1_MP4 = 'video/mp4; codecs="av01.0.08M.08"';
let useMSE = new URLSearchParams(location.search).has('mse') || !('VideoDecoder' in window);
// Телефон/планшет: касания обрабатывает touch.js; хост тогда шлёт позицию курсора (рисуем его сами)
const isTouch = matchMedia('(pointer: coarse)').matches || (navigator.maxTouchPoints > 0 && !matchMedia('(pointer: fine)').matches);
// Умеет ли устройство AV1 (на iPhone/iPad — только с аппаратным декодером); если WebCodecs не может — пробуем MSE
let av1ok = true;
const av1Ready = (async () => {
  let wc = false;
  if (!useMSE) { try { wc = (await VideoDecoder.isConfigSupported({ codec: 'av01.0.08M.08', codedWidth: 1920, codedHeight: 1080 })).supported; } catch (e) {} }
  const ms = !!(window.MediaSource && MediaSource.isTypeSupported('video/mp4; codecs="av01.0.08M.08"'));
  if (!wc && ms && !useMSE) { useMSE = true; view = vv; }
  av1ok = wc || ms;
})();
let view = useMSE ? vv : cv;   // элемент, на котором показываем экран и ловим мышь
let RW = 0, RH = 0;            // размер удалённого экрана

// ---------- настройки ----------
const DEF = { lanes: 4, maxk: 0, startk: 500, maxf: 30, minq: 16, i444: false, clip: true, fit: true, remember: true };
const cfg = Object.assign({}, DEF, JSON.parse(localStorage.getItem('webdesk.cfg') || '{}'));
const saveCfg = () => localStorage.setItem('webdesk.cfg', JSON.stringify(cfg));
for (let i = 1; i <= 8; i++) $('o_lanes').add(new Option(String(i), String(i)));
function cfgToForm() {
  $('o_lanes').value = cfg.lanes; $('o_maxk').value = cfg.maxk; $('o_startk').value = cfg.startk;
  $('o_maxf').value = cfg.maxf; $('o_minq').value = cfg.minq; $('o_i444').checked = cfg.i444; $('o_clip').checked = cfg.clip;
  $('o_rem').checked = cfg.remember; $('o_name').value = cfg.name || ''; $('o_srv').value = server();
  $('srvlist').innerHTML = ''; for (const s of cfg.servers || []) $('srvlist').append(new Option(s));
  $('l_maxk').value = cfg.maxk; $('l_maxf').value = cfg.maxf; $('l_minq').value = cfg.minq; $('l_i444').checked = cfg.i444;
}
function formToCfg() {
  cfg.lanes = +$('o_lanes').value || 4; cfg.maxk = Math.max(0, +$('o_maxk').value || 0);
  cfg.startk = Math.max(30, +$('o_startk').value || 500); cfg.maxf = Math.min(60, Math.max(1, +$('o_maxf').value || 30));
  cfg.minq = +$('o_minq').value; cfg.i444 = $('o_i444').checked; cfg.clip = $('o_clip').checked;
  cfg.remember = $('o_rem').checked; if (!cfg.remember) forgetKey();
  cfg.name = $('o_name').value.trim().slice(0, 40);
  const srv = $('o_srv').value.trim().replace(/^(https?|wss?):\/\//i, '').replace(/\/.*$/, '');
  if (srvOverride !== null) {  // это окно со своим сервером — меняем только его адрес
    srvOverride = srv;
    urlArgs.set('srv', srv);
    history.replaceState(null, '', '?' + urlArgs.toString());
  } else cfg.server = srv;
  if (srv) cfg.servers = [srv, ...(cfg.servers || []).filter(s => s !== srv)].slice(0, 8);
  saveCfg();
}
// ---------- состояние ----------
let S = null;          // текущая сессия
let password = '';
const now = () => performance.now();
// Сервер (IP:порт) хранится в localStorage. Страница может открываться с самого хоста или с GitHub Pages:
// тогда адрес задаётся в форме. К чужому хосту — только wss (снаружи хост ws без TLS не принимает).
const pageIsHost = /^https?:$/.test(location.protocol) && !/\.github\.io$/i.test(location.hostname);
// окно, открытое со ссылки ?srv=IP:порт (из «Открыть все»), держит свой сервер и не трогает общий выбор
const urlArgs = new URLSearchParams(location.search);
let srvOverride = urlArgs.get('srv');
const server = () => (srvOverride || cfg.server || '').trim() || (pageIsHost ? location.host : '');
const isLoop = h => /^(localhost|127\.\d+\.\d+\.\d+|\[::1\])(:\d+)?$/i.test(h);
const wsBase = () => {
  const h = server();
  return (location.protocol === 'https:' || !isLoop(h) ? 'wss://' : 'ws://') + h + '/ws';
};
cfgToForm();
$('host').textContent = pageIsHost ? location.host : 'клиент: ' + location.host;

function showMsg(t) { const m = $('msg'); if (!t) m.classList.add('hid'); else { m.textContent = t; m.classList.remove('hid'); } }
function loginErr(t) { $('lerr').textContent = t || ''; }

// SHA-256 / HMAC на чистом JS — по http crypto.subtle недоступен
const SHA_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01,
  0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc,
  0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147,
  0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116, 0x1e376c08,
  0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
  0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2]);
function sha256(m) {
  const H = new Uint32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]);
  const l = m.length, nb = ((l + 9 + 63) >> 6) << 6, b = new Uint8Array(nb), dv = new DataView(b.buffer), W = new Uint32Array(64);
  b.set(m); b[l] = 0x80;
  dv.setUint32(nb - 4, (l * 8) >>> 0); dv.setUint32(nb - 8, Math.floor(l / 0x20000000));
  for (let o = 0; o < nb; o += 64) {
    for (let i = 0; i < 16; i++) W[i] = dv.getUint32(o + i * 4);
    for (let i = 16; i < 64; i++) {
      const x = W[i - 15], y = W[i - 2];
      W[i] = W[i - 16] + ((x >>> 7 | x << 25) ^ (x >>> 18 | x << 14) ^ (x >>> 3)) + W[i - 7] + ((y >>> 17 | y << 15) ^ (y >>> 19 | y << 13) ^ (y >>> 10));
    }
    let a = H[0], bb = H[1], c = H[2], d = H[3], e = H[4], f = H[5], g = H[6], h = H[7];
    for (let i = 0; i < 64; i++) {
      const t1 = (h + ((e >>> 6 | e << 26) ^ (e >>> 11 | e << 21) ^ (e >>> 25 | e << 7)) + ((e & f) ^ (~e & g)) + SHA_K[i] + W[i]) | 0;
      const t2 = (((a >>> 2 | a << 30) ^ (a >>> 13 | a << 19) ^ (a >>> 22 | a << 10)) + ((a & bb) ^ (a & c) ^ (bb & c))) | 0;
      h = g; g = f; f = e; e = (d + t1) | 0; d = c; c = bb; bb = a; a = (t1 + t2) | 0;
    }
    H[0] += a; H[1] += bb; H[2] += c; H[3] += d; H[4] += e; H[5] += f; H[6] += g; H[7] += h;
  }
  const out = new Uint8Array(32), od = new DataView(out.buffer);
  for (let i = 0; i < 8; i++) od.setUint32(i * 4, H[i]);
  return out;
}
function hmacSha256(key, msg) {
  if (key.length > 64) key = sha256(key);
  const k = new Uint8Array(64); k.set(key);
  const ip = new Uint8Array(64 + msg.length), op = new Uint8Array(96);
  for (let i = 0; i < 64; i++) { ip[i] = k[i] ^ 0x36; op[i] = k[i] ^ 0x5c; }
  ip.set(msg, 64); op.set(sha256(ip), 64);
  return sha256(op);
}
// ---------- ключ из пароля: PBKDF2-SHA256 (как на сервере) ----------
// На сервере хранится только этот ключ; здесь он выводится из пароля один раз и (по желанию) запоминается
// в localStorage вместо пароля. Каждый сокет подписывает одноразовый nonce: HMAC-SHA256(ключ, nonce).
// Быстрый PBKDF2: состояния HMAC после ipad/opad считаются один раз, на итерацию — 2 сжатия SHA-256.
const SHA_IV = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
function shaCompress(H, W) {
  for (let i = 16; i < 64; i++) {
    const x = W[i - 15], y = W[i - 2];
    W[i] = W[i - 16] + ((x >>> 7 | x << 25) ^ (x >>> 18 | x << 14) ^ (x >>> 3)) + W[i - 7] + ((y >>> 17 | y << 15) ^ (y >>> 19 | y << 13) ^ (y >>> 10));
  }
  let a = H[0], b = H[1], c = H[2], d = H[3], e = H[4], f = H[5], g = H[6], h = H[7];
  for (let i = 0; i < 64; i++) {
    const t1 = (h + ((e >>> 6 | e << 26) ^ (e >>> 11 | e << 21) ^ (e >>> 25 | e << 7)) + ((e & f) ^ (~e & g)) + SHA_K[i] + W[i]) | 0;
    const t2 = (((a >>> 2 | a << 30) ^ (a >>> 13 | a << 19) ^ (a >>> 22 | a << 10)) + ((a & b) ^ (a & c) ^ (b & c))) | 0;
    h = g; g = f; f = e; e = (d + t1) | 0; d = c; c = b; b = a; a = (t1 + t2) | 0;
  }
  H[0] += a; H[1] += b; H[2] += c; H[3] += d; H[4] += e; H[5] += f; H[6] += g; H[7] += h;
}
function pbkdf2(pass, salt, iters) {
  const k = new Uint8Array(64);
  k.set(pass.length > 64 ? sha256(pass) : pass);
  const W = new Uint32Array(64), inner = Uint32Array.from(SHA_IV), outer = Uint32Array.from(SHA_IV);
  for (let i = 0; i < 16; i++) W[i] = ((k[4 * i] << 24) | (k[4 * i + 1] << 16) | (k[4 * i + 2] << 8) | k[4 * i + 3]) ^ 0x36363636;
  shaCompress(inner, W);
  for (let i = 0; i < 16; i++) W[i] = ((k[4 * i] << 24) | (k[4 * i + 1] << 16) | (k[4 * i + 2] << 8) | k[4 * i + 3]) ^ 0x5c5c5c5c;
  shaCompress(outer, W);
  const m = new Uint8Array(salt.length + 4);
  m.set(salt); m[salt.length + 3] = 1;  // INT(1): нужен один блок (32 байта)
  const u1 = hmacSha256(pass, m), dv = new DataView(u1.buffer);
  const U = new Uint32Array(8), T = new Uint32Array(8), h = new Uint32Array(8);
  for (let i = 0; i < 8; i++) U[i] = T[i] = dv.getUint32(4 * i);
  for (let it = 1; it < iters; it++) {
    h.set(inner);  // HMAC(ключ, U) для 32-байтного U: внутренний и внешний блоки
    for (let i = 0; i < 8; i++) W[i] = U[i];
    W[8] = 0x80000000; W.fill(0, 9, 15); W[15] = 768;
    shaCompress(h, W);
    for (let i = 0; i < 8; i++) W[i] = h[i];
    W[8] = 0x80000000; W.fill(0, 9, 15); W[15] = 768;
    h.set(outer);
    shaCompress(h, W);
    for (let i = 0; i < 8; i++) { U[i] = h[i]; T[i] ^= h[i]; }
  }
  const out = new Uint8Array(32), od = new DataView(out.buffer);
  for (let i = 0; i < 8; i++) od.setUint32(4 * i, T[i]);
  return out;
}
const toHex = b => Array.from(b, x => x.toString(16).padStart(2, '0')).join('');
const fromHex = s => new Uint8Array((s.match(/../g) || []).map(x => parseInt(x, 16)));

// Хранение: в localStorage лежит не пароль, а выведенный ключ (годится только для этого webdesk и не
// раскрывает пароль). WebCrypto с неизвлекаемыми ключами по http недоступен, так что безопаснее здесь не выйдет.
// Ключи — отдельно для каждого сервера: { "IP:порт": {salt, iter, key} }
const KEY_LS = 'webdesk.keys';
let authKey = null;  // { srv, salt, iter, key: Uint8Array }
const allKeys = () => { try { return JSON.parse(localStorage.getItem(KEY_LS) || '{}') || {}; } catch (e) { return {}; } };
const hasKey = () => !!allKeys()[server()];
function storedKey(salt, iter) {
  const k = allKeys()[server()];
  return k && k.salt === salt && k.iter === iter && k.key ? fromHex(k.key) : null;
}
function saveKey(salt, iter, key) { const a = allKeys(); a[server()] = { salt, iter, key: toHex(key) }; localStorage.setItem(KEY_LS, JSON.stringify(a)); }
function forgetKey() { const a = allKeys(); delete a[server()]; localStorage.setItem(KEY_LS, JSON.stringify(a)); authKey = null; $('forget').classList.add('hid'); }
// подпись для hello: null — нужен пароль
function signHello(m) {
  if (!authKey || authKey.srv !== server() || authKey.salt !== m.salt || authKey.iter !== m.iter) {
    let key = storedKey(m.salt, m.iter);
    if (!key && password) {
      key = pbkdf2(enc.encode(password), fromHex(m.salt), m.iter);
      if (cfg.remember) saveKey(m.salt, m.iter, key);
    }
    password = '';  // сам пароль дальше не нужен и нигде не хранится
    if (!key) return null;
    authKey = { srv: server(), salt: m.salt, iter: m.iter, key };
  }
  return toHex(hmacSha256(authKey.key, enc.encode(m.nonce)));
}

function codecStr(w, h, prof) {
  const px = w * h, lvl = px <= 2228224 ? '08' : px <= 8912896 ? '12' : '16';
  return `av01.${prof}.${lvl}M.08`;
}

// ---------- подключение ----------
function canPlay() {
  if (!av1ok) {
    loginErr('Это устройство не декодирует AV1. iPhone/iPad умеют его только с аппаратным декодером (iPhone 15 Pro и новее, iPad на M3+). ' +
      'На Android и ПК подойдёт свежий Chrome, Edge или Firefox.');
    return false;
  }
  return true;
}
$('lf').addEventListener('submit', e => {
  e.preventDefault();
  formToCfg();
  password = $('pw').value;
  $('pw').value = '';
  if (!canPlay()) return;
  if (!server()) { loginErr('Укажи сервер: IP:порт'); $('o_srv').focus(); return; }
  if (!password && !hasKey()) { loginErr('Введи пароль'); return; }
  loginErr('');
  $('go').disabled = true;
  auth();
});
$('forget').onclick = () => { forgetKey(); loginErr('Сохранённый пароль забыт'); };
function needPassword(text) {
  $('go').disabled = false;
  $('login').classList.remove('hid');
  loginErr(text);
  $('pw').focus();
}

// Главный сокет: hello → подпись → ok (новая сессия). Остальные полосы — так же, но с sid и номером полосы.
function auth() {
  const ws = new WebSocket(wsBase());
  ws.binaryType = 'arraybuffer';
  let done = false;
  ws.onmessage = ev => {
    if (typeof ev.data !== 'string') return;
    const m = JSON.parse(ev.data);
    if (m.t === 'hello') {
      const mac = signHello(m);
      if (!mac) { done = true; ws.close(); if (S) disconnect(''); needPassword('Введи пароль'); return; }
      ws.send(JSON.stringify({ t: 'auth', mac, name: cfg.name || defaultName(), lanes: cfg.lanes, maxKbps: cfg.maxk, startKbps: cfg.startk,
        maxFps: cfg.maxf, minQ: cfg.minq, i444: cfg.i444 ? 1 : 0, clip: cfg.clip ? 1 : 0, touch: isTouch ? 1 : 0 }));
    } else if (m.t === 'ok') {
      done = true;
      if (cfg.remember && authKey) $('forget').classList.remove('hid');
      startSession(m, ws);
    } else if (m.t === 'err') {
      done = true;
      if (m.code === 'auth') forgetKey();
      if (S) disconnect('');
      needPassword(m.code === 'auth' ? 'Неверный пароль' : m.code === 'locked' ? 'Слишком много ошибок — блок на 15 минут' : 'Ошибка: ' + m.code);
    }
  };
  ws.onclose = () => {
    if (done) return;
    $('go').disabled = false;
    if (S) { showMsg('Нет связи с хостом, повтор…'); setTimeout(auth, 2000); }
    else {
      $('login').classList.remove('hid');
      const h = server();
      // чаще всего — браузер ещё не доверяет самоподписанному сертификату хоста (по WebSocket он молча рвёт связь)
      $('lerr').innerHTML = '';
      $('lerr').append('Не удалось подключиться к ' + h + '.');
      if (!isLoop(h)) {
        const a = document.createElement('a');
        a.href = 'https://' + h + '/'; a.target = '_blank'; a.textContent = 'https://' + h + '/';
        $('lerr').append('\nЕсли это первый вход с этого браузера: открой ', a,
          ', подтверди сертификат («Дополнительно → Перейти»), вернись и нажми «Подключиться». ' +
          'Или поставь сертификат хоста (/webdesk.cer) в доверенные.');
      }
    }
  };
}

function startSession(m, ws0) {
  if (S) S.closed = true;
  const old = S;
  S = {
    sid: m.sid, me: m.me, n: m.lanes, name: m.name, lanes: [], closed: false,
    frames: new Map(), next: -1, maxId: -1, gapAt: 0, gapNack: 0,
    dec: null, decKey: '', needKey: true, inSeq: 0,
    rtt: 0, rttN: 0, pingSeq: 0, sentAt: new Map(), echoTs: new Map(), lat: null, latN: 0,
    st: null, rx: 0, rxWin: 0, decoded: 0, decWin: 0, lastStat: now(), dup: 0, nacks: 0,
    cursors: old ? old.cursors : new Map(), curSeq: 0, clipText: null,
    w: m.w, h: m.h,
  };
  if (old) for (const l of old.lanes) if (l && l.ws) try { l.ws.close(); } catch (e) {}
  if (useMSE) mse.reset();
  cv.classList.toggle('hid', useMSE);
  vv.classList.toggle('hid', !useMSE);
  document.title = (connName() || m.name || 'webdesk') + ' — webdesk';
  winMark(true);
  $('login').classList.add('hid');
  $('bar').classList.remove('hid');
  showMsg('');
  $('go').disabled = false;
  fillRes(m.modes);
  attachLane(0, ws0, S, true);
  for (let i = 1; i < S.n; i++) openLane(i);
  focusKb();
  layout();
}

function openLane(i) {
  if (!S || S.closed) return;
  const ws = new WebSocket(wsBase());
  ws.binaryType = 'arraybuffer';
  attachLane(i, ws, S, false);
}

// Полоса считается рабочей только после подписи (hello → auth с sid → joined)
function attachLane(i, ws, s, authed) {
  const lane = s.lanes[i] = s.lanes[i] || { i, ws: null, retry: 300, up: false };
  lane.ws = ws;
  lane.up = authed && ws.readyState === WebSocket.OPEN;
  ws.onmessage = ev => {
    if (S !== s) return;
    if (!lane.up && typeof ev.data === 'string') {
      const m = JSON.parse(ev.data);
      if (m.t === 'hello') {
        const mac = signHello(m);
        if (mac) ws.send(JSON.stringify({ t: 'auth', mac, sid: s.sid, lane: i }));
        else ws.close();
        return;
      }
      if (m.t === 'joined') { lane.up = true; lane.retry = 300; return; }
    }
    onMsg(ev.data, lane);
  };
  ws.onclose = () => {
    lane.up = false;
    if (lane.ws !== ws) return;
    lane.ws = null;
    if (s.closed || S !== s) return;
    setTimeout(() => { if (S === s && !s.closed && !lane.ws) openLane(i); }, lane.retry);
    lane.retry = Math.min(lane.retry * 2, 5000);
  };
}

function openLanes() { return S ? S.lanes.filter(l => l && l.ws && l.up && l.ws.readyState === 1) : []; }
// отправка по наименее загруженной полосе; dup — продублировать по второй (ввод, ACK)
function sendBest(buf, dup) {
  const ls = openLanes().sort((a, b) => a.ws.bufferedAmount - b.ws.bufferedAmount);
  if (!ls.length) return false;
  ls[0].ws.send(buf);
  if (dup && ls.length > 1) ls[1].ws.send(buf);
  return true;
}
function sendJson(o) { sendBest(JSON.stringify(o), false); }

function disconnect(why) {
  if (useMSE) mse.reset();
  if (S) {
    S.closed = true;
    for (const l of S.lanes) if (l && l.ws) try { l.ws.close(); } catch (e) {}
    if (S.dec) try { S.dec.close(); } catch (e) {}
  }
  S = null;
  $('bar').classList.add('hid');
  $('live').classList.add('hid');
  $('login').classList.remove('hid');
  showMsg('');
  loginErr(why || '');
}

// ---------- входящие сообщения ----------
function onMsg(data, lane) {
  if (typeof data === 'string') {
    const m = JSON.parse(data);
    if (m.t === 'st') S.st = m;
    else if (m.t === 'rs') onRs(m);
    else if (m.t === 'xa') onXa(m);
    else if (m.t === 'users') onUsers(m);
    else if (m.t === 'clip') onClip(m.text);
    else if (m.t === 'note') { showMsg(m.text); setTimeout(() => showMsg(''), 3500); }
    else if (m.t === 'bye') disconnect('Хост закрыл сессию: ' + m.why);
    else if (m.t === 'err' && m.code === 'nosess') {
      // сессии на хосте больше нет — подписываемся заново тем же ключом
      if (!S.reauth) { S.reauth = true; S.closed = true; showMsg('Сессия истекла, переподключение…'); auth(); }
    } else if (m.t === 'err' && (m.code === 'auth' || m.code === 'locked')) {
      // пароль на хосте сменили (или блок) — сохранённый ключ больше не годится
      if (m.code === 'auth') forgetKey();
      disconnect(m.code === 'auth' ? 'Пароль на хосте изменился — введи новый' : 'Слишком много ошибок — блок на 15 минут');
    }
    return;
  }
  const dv = new DataView(data);
  S.rx += data.byteLength;
  S.rxWin += data.byteLength;
  switch (dv.getUint8(0)) {
    case 1: onChunk(data, dv); break;
    case 2: case 3: onCursor(data, dv); break;
    case 0x20: onDl(data); break;
    case 6: onCursorPos(dv); break;
    case 0x22: onRsZ(data); break;
    case 5: { // эхо нашего пинга → RTT, меряем сами и часто (раз в 0.5 с)
      const r = ((now() >>> 0) - dv.getUint32(1, true)) >>> 0;
      if (r < 60000) { S.rtt = S.rttN ? S.rtt * 0.6 + r * 0.4 : r; S.rttN++; lane.rtt = r; }
      break;
    }
    case 4: { // ping → pong по той же полосе
      const r = new Uint8Array(9); r.set(new Uint8Array(data, 1, 8), 1); r[0] = 0x14;
      if (lane.ws && lane.ws.readyState === 1) lane.ws.send(r);
      break;
    }
  }
}

function onChunk(buf, dv) {
  const flags = dv.getUint8(1), idx = dv.getUint16(2, true), cnt = dv.getUint16(4, true);
  const fid = dv.getUint32(6, true), ts = dv.getUint32(10, true);
  const key = flags & 1;
  let off = 14, w = 0, h = 0, prof = 0;
  if (key) { w = dv.getUint16(14, true); h = dv.getUint16(16, true); prof = dv.getUint8(18); off = 20; }
  let echo = 0, echoMs = 0;
  if (flags & 2) { echo = dv.getUint32(off, true); echoMs = dv.getUint16(off + 4, true); off += 6; }
  if (S.next >= 0 && fid < S.next) { S.dup++; return; }
  let f = S.frames.get(fid);
  if (!f) { f = { cnt, parts: new Array(cnt), got: 0, key, w, h, prof, ts, tl: now(), tFirst: now(), nackAt: 0, done: false }; S.frames.set(fid, f); }
  if (f.done || f.parts[idx]) { S.dup++; return; }
  f.parts[idx] = new Uint8Array(buf, off);
  if (echo) { f.echo = echo; f.echoMs = echoMs; }
  f.got++;
  f.tl = now();
  if (fid > S.maxId) S.maxId = fid;
  if (f.got === f.cnt) {
    f.done = true;
    f.tDone = now();
    // ACK + разброс прихода кусков (мс): хост по нему видит ширину канала без RTT и простоев
    const a = new Uint8Array(7), adv = new DataView(a.buffer);
    a[0] = 0x12; adv.setUint32(1, fid, true); adv.setUint16(5, Math.min(65535, Math.round(f.tDone - f.tFirst)), true);
    sendBest(a, true);
    pump();
  }
}

function pump() {
  // ресинхронизация: самый свежий полностью принятый ключевой кадр обнуляет всё, что до него
  let k = -1;
  for (const [id, f] of S.frames) if (f.done && f.key && id > k && (S.next < 0 || id > S.next || S.needKey)) k = id;
  if (k >= 0 && (S.next < 0 || k > S.next)) {
    for (const id of S.frames.keys()) if (id < k) S.frames.delete(id);
    S.next = k;
  }
  if (S.next < 0) return;
  for (;;) {
    const f = S.frames.get(S.next);
    if (!f || !f.done) break;
    S.frames.delete(S.next);
    S.next++;
    decode(f);
  }
}

function makeDecoder() {
  const s = S;
  return new VideoDecoder({
    output: fr => {
      if (S !== s) { fr.close(); return; }
      if (cv.width !== fr.displayWidth || cv.height !== fr.displayHeight) {
        cv.width = fr.displayWidth; cv.height = fr.displayHeight; RW = s.w = cv.width; RH = s.h = cv.height; layout();
      }
      ctx.drawImage(fr, 0, 0);
      fr.close();
      s.decoded++; s.decWin++;
      const ef = s.echoTs.get(fr.timestamp);
      if (ef) { s.echoTs.delete(fr.timestamp); shown(ef); }
      if (s.decoded === 1) showMsg('');
    },
    error: e => {
      console.error('decoder', e);
      if (S !== s) return;
      s.dec = null; s.decKey = ''; s.needKey = true;
      showMsg('Ошибка декодера: ' + e.message + '\nзапрашиваю ключевой кадр');
      setTimeout(() => showMsg(''), 2500);
      requestKey();
    },
  });
}

function frameData(f) {
  let n = 0;
  for (const p of f.parts) n += p.length;
  const data = new Uint8Array(n);
  let o = 0;
  for (const p of f.parts) { data.set(p, o); o += p.length; }
  return data;
}

// строго синхронно: кадры должны уйти в декодер в том же порядке, без await между ними
function decode(f) {
  if (useMSE) { mse.push(f, frameData(f)); return; }
  if (f.key) {
    const codec = codecStr(f.w, f.h, f.prof), dk = codec + ':' + f.w + 'x' + f.h;
    if (!S.dec || S.dec.state === 'closed' || S.decKey !== dk) {
      if (S.dec && S.dec.state !== 'closed') try { S.dec.close(); } catch (e) {}
      const conf = { codec, codedWidth: f.w, codedHeight: f.h, optimizeForLatency: true };
      VideoDecoder.isConfigSupported(conf).then(sup => {
        if (!sup.supported) showMsg(`Браузер не декодирует ${codec}` + (f.prof ? ' (4:4:4) — выключи 4:4:4 в настройках' : ''));
      }).catch(() => {});
      S.dec = makeDecoder();
      try { S.dec.configure(conf); } catch (e) { showMsg('Декодер: ' + e.message); S.dec = null; return; }
      S.decKey = dk;
    }
    S.needKey = false;
  }
  if (!S.dec || S.needKey) return;
  const data = frameData(f);
  try {
    if (f.echo) S.echoTs.set(f.ts * 1000, f);
    S.dec.decode(new EncodedVideoChunk({ type: f.key ? 'key' : 'delta', timestamp: f.ts * 1000, data }));
  } catch (e) {
    console.error(e); S.needKey = true; requestKey();
  }
}

function requestKey() { if (S) sendBest(new Uint8Array([0x15]), true); }

// ---------- MSE: AV1 в фрагментированном MP4 → <video> (путь для http без TLS) ----------
// Каждый кадр — отдельный фрагмент moof+mdat с «бесконечной» длительностью и меткой = текущей позиции видео:
// новый кадр сразу становится текущим, буфер никогда не кончается (нет остановок воспроизведения), разрывов нет.
// (С короткой длительностью Chrome упирался в конец буфера и показывал ~1 кадр из 4.) Перемоток нет — они
// перекодируют всё с ключевого кадра; отставание догоняем скоростью воспроизведения.
const mse = (() => {
  const te = s => [...s].map(c => c.charCodeAt(0));
  const u8 = (...a) => new Uint8Array(a.flat());
  const be = (v, n) => { const r = []; for (let i = n - 1; i >= 0; i--) r.push(Math.floor(v / 2 ** (8 * i)) & 255); return r; };
  function box(type, ...parts) {
    let n = 8;
    for (const p of parts) n += p.length;
    const b = new Uint8Array(n);
    b.set(be(n, 4), 0); b.set(te(type), 4);
    let o = 8;
    for (const p of parts) { b.set(p, o); o += p.length; }
    return b;
  }
  const full = (type, ver, flags, ...parts) => box(type, u8(ver, be(flags, 3)), ...parts);
  const MATRIX = u8(be(0x10000, 4), be(0, 4), be(0, 4), be(0, 4), be(0x10000, 4), be(0, 4), be(0, 4), be(0, 4), be(0x40000000, 4));
  const leb = (b, p) => { let v = 0, i = 0; for (; i < 8; i++) { const x = b[p + i]; v += (x & 127) * 2 ** (7 * i); if (!(x & 128)) break; } return [v, i + 1]; };
  function obus(d) {
    const out = [];
    let i = 0;
    while (i < d.length) {
      const h = d[i], type = (h >> 3) & 15, ext = (h >> 2) & 1, hasSize = (h >> 1) & 1;
      let p = i + 1 + ext, size;
      if (hasSize) { const [v, n] = leb(d, p); size = v; p += n; } else size = d.length - p;
      out.push({ type, start: i, payload: p, end: p + size });
      i = p + size;
    }
    return out;
  }
  // уровень/tier из sequence header (timing_info у libaom по умолчанию нет)
  function seqLevel(d, o) {
    let bit = o.payload * 8;
    const rd = n => { let v = 0; for (let k = 0; k < n; k++, bit++) v = (v << 1) | ((d[bit >> 3] >> (7 - (bit & 7))) & 1); return v; };
    const profile = rd(3); rd(1); const reduced = rd(1);
    if (reduced) return { profile, level: rd(5), tier: 0 };
    if (rd(1)) return { profile, level: 31, tier: 0 };  // timing_info — не разбираем
    rd(1); rd(5); rd(12);
    const level = rd(5);
    return { profile, level, tier: level > 7 ? rd(1) : 0 };
  }
  function initSegment(w, h, prof, seq, d) {
    const sl = seqLevel(d, seq);
    const ss = prof === 1 ? 0 : 1;
    const av1C = box('av1C', u8(0x81, (sl.profile << 5) | sl.level, (sl.tier << 7) | (ss << 3) | (ss << 2), 0), d.subarray(seq.start, seq.end));
    const av01 = box('av01', u8(be(0, 6), be(1, 2), be(0, 16), be(w, 2), be(h, 2), be(0x480000, 4), be(0x480000, 4), be(0, 4),
      be(1, 2), be(0, 32), be(0x18, 2), 0xff, 0xff), av1C);
    const stbl = box('stbl', full('stsd', 0, 0, u8(be(1, 4)), av01), full('stts', 0, 0, u8(be(0, 4))),
      full('stsc', 0, 0, u8(be(0, 4))), full('stsz', 0, 0, u8(be(0, 8))), full('stco', 0, 0, u8(be(0, 4))));
    const minf = box('minf', full('vmhd', 0, 1, u8(be(0, 8))), box('dinf', full('dref', 0, 0, u8(be(1, 4)), full('url ', 0, 1))), stbl);
    const mdia = box('mdia', full('mdhd', 0, 0, u8(be(0, 8), be(1000, 4), be(0, 4), 0x55, 0xc4, 0, 0)),
      full('hdlr', 0, 0, u8(be(0, 4), te('vide'), be(0, 12), te('webdesk'), 0)), minf);
    const tkhd = full('tkhd', 0, 3, u8(be(0, 8), be(1, 4), be(0, 4), be(0, 4), be(0, 8), be(0, 8)), MATRIX, u8(be(w << 16, 4), be(h << 16, 4)));
    const mvhd = full('mvhd', 0, 0, u8(be(0, 8), be(1000, 4), be(0, 4), be(0x10000, 4), be(0x100, 2), be(0, 10)), MATRIX, u8(be(0, 24), be(2, 4)));
    const mvex = box('mvex', full('trex', 0, 0, u8(be(1, 4), be(1, 4), be(0, 4), be(0, 4), be(0, 4))));
    const ftyp = box('ftyp', u8(te('isom'), be(0x200, 4), te('isom'), te('iso6'), te('av01'), te('mp41')));
    const moov = box('moov', mvhd, box('trak', tkhd, mdia), mvex);
    const r = new Uint8Array(ftyp.length + moov.length);
    r.set(ftyp); r.set(moov, ftyp.length);
    return r;
  }
  const DUR = 0x3FFFFFFF;  // мс: кадр «длится» до следующего (~12 суток)
  function fragment(seqno, t, key, sample) {
    const trun = () => full('trun', 0, 0x000701, u8(be(1, 4), be(dataOff, 4), be(DUR, 4), be(sample.length, 4), be(key ? 0x02000000 : 0x01010000, 4)));
    let dataOff = 0;
    const mk = () => box('moof', full('mfhd', 0, 0, u8(be(seqno, 4))),
      box('traf', full('tfhd', 0, 0x020000, u8(be(1, 4))), full('tfdt', 1, 0, u8(be(t, 8))), trun()));
    dataOff = mk().length + 8;
    const moof = mk();
    const mdat = box('mdat', sample);
    const r = new Uint8Array(moof.length + mdat.length);
    r.set(moof); r.set(mdat, moof.length);
    return r;
  }
  // семпл = temporal unit без temporal delimiter
  function stripTD(d, list) {
    const keep = list.filter(o => o.type !== 2);
    let n = 0;
    for (const o of keep) n += o.end - o.start;
    const r = new Uint8Array(n);
    let p = 0;
    for (const o of keep) { r.set(d.subarray(o.start, o.end), p); p += o.end - o.start; }
    return r;
  }

  const st = { ms: null, sb: null, url: '', q: [], cfg: '', seqno: 0, t: -1, appended: 0, presented: 0, broken: false,
    sinceKey: 0, keyAsked: false, trimTo: 0 };
  function reset() {
    if (st.url) { try { vv.removeAttribute('src'); vv.load(); URL.revokeObjectURL(st.url); } catch (e) {} }
    Object.assign(st, { ms: null, sb: null, url: '', q: [], cfg: '', seqno: 0, t: -1, broken: false, sinceKey: 0, keyAsked: false, trimTo: 0 });
  }
  function pump() {
    const sb = st.sb;
    if (!sb || sb.updating || !st.q.length) return;
    const it = st.q.shift();
    try {
      if (it.remove) sb.remove(it.remove[0], it.remove[1]);
      else { sb.appendBuffer(it); st.appended++; }
    } catch (e) { fail('append: ' + e.message); }
  }
  function fail(why) {
    console.error('mse', why);
    if (st.broken) return;
    st.broken = true;
    showMsg('Видео: ' + why + '\nперезапуск, запрашиваю ключевой кадр');
    setTimeout(() => showMsg(''), 2500);
    reset();
    if (S) S.needKey = true;
    requestKey();
  }
  function open(w, h, prof, init) {
    reset();
    const ms = new MediaSource();
    st.ms = ms;
    st.url = URL.createObjectURL(ms);
    vv.src = st.url;
    ms.addEventListener('sourceopen', () => {
      if (st.ms !== ms) return;
      try {
        const sb = ms.addSourceBuffer(`video/mp4; codecs="${codecStr(w, h, prof)}"`);
        sb.mode = 'segments';
        try { ms.duration = Infinity; } catch (e) {}
        sb.addEventListener('updateend', pump);
        sb.addEventListener('error', () => fail('ошибка SourceBuffer'));
        st.sb = sb;
        st.q.unshift(init);
        pump();
        vv.play().catch(() => {});
      } catch (e) { fail(e.message); }
    }, { once: true });
  }
  vv.addEventListener('error', () => { if (st.ms) fail('ошибка декодера ' + (vv.error ? vv.error.code : '')); });
  // показанные кадры — для статистики к/с
  const onFrame = (t, md) => {
    st.presented++;
    if (S) {
      S.decoded++; S.decWin++;
      const k = Math.round(md.mediaTime * 1000), ef = S.echoTs.get(k);
      if (ef) { S.echoTs.delete(k); shown(ef); }
    }
    vv.requestVideoFrameCallback(onFrame);
  };
  if (vv.requestVideoFrameCallback) vv.requestVideoFrameCallback(onFrame);
  // догоняем живой край скоростью и подрезаем старый буфер
  setInterval(() => {
    if (!st.sb || !vv.buffered.length) return;
    const lag = st.t / 1000 - vv.currentTime;  // насколько последний кадр впереди позиции воспроизведения
    vv.playbackRate = lag > 0.5 ? 4 : lag > 0.05 ? 2 : 1;
    if (vv.paused) vv.play().catch(() => {});
    // Удалять можно только целые GOP (MSE выкидывает и всё зависимое), поэтому раз в ~32 МБ просим ключевой кадр
    // и затем срезаем всё до него — иначе буфер упрётся в квоту браузера.
    if (st.sinceKey > 32 << 20 && !st.keyAsked) { st.keyAsked = true; requestKey(); }
    if (st.trimTo > 0 && vv.currentTime > st.trimTo + 1) { st.q.push({ remove: [0, st.trimTo] }); st.trimTo = 0; pump(); }
  }, 100);

  function push(f, d) {
    const list = obus(d);
    if (f.key) {
      const seq = list.find(o => o.type === 1);
      const cfg = f.w + 'x' + f.h + ':' + f.prof;
      if (seq && (cfg !== st.cfg || !st.ms || st.broken)) {
        open(f.w, f.h, f.prof, initSegment(f.w, f.h, f.prof, seq, d));
        st.cfg = cfg;
        RW = f.w; RH = f.h;
        if (S) { S.w = f.w; S.h = f.h; }
        layout();
      }
      if (S) S.needKey = false;
    }
    if (!st.ms || (S && S.needKey)) return;
    st.t = Math.max(st.t + 1, Math.floor(vv.currentTime * 1000));
    const frag = fragment(++st.seqno, st.t, f.key, stripTD(d, list));
    if (f.key) {
      if (st.t > 0) st.trimTo = st.t / 1000;  // всё до этого ключевого кадра можно удалить
      st.sinceKey = 0;
      st.keyAsked = false;
    }
    st.sinceKey += frag.length;
    if (f.echo && S) S.echoTs.set(st.t, f);
    st.q.push(frag);
    pump();
    if (S && S.decoded === 0) showMsg('');
  }
  return { push, reset, st };
})();

// NACK: кусок кадра не пришёл вовремя (полоса «застряла» в ретрансмите TCP) — просим переслать по другой
setInterval(() => {
  if (!S || S.closed) return;
  const t = now(), wait = Math.max(150, 1.5 * (S.st ? S.st.rtt : 150) + 60);
  for (const [id, f] of S.frames) {
    if (f.done || t - f.tl < wait || t - f.nackAt < wait) continue;
    const miss = [];
    for (let i = 0; i < f.cnt && miss.length < 200; i++) if (!f.parts[i]) miss.push(i);
    const b = new Uint8Array(7 + 2 * miss.length), dv = new DataView(b.buffer);
    b[0] = 0x13; dv.setUint32(1, id, true); dv.setUint16(5, miss.length, true);
    miss.forEach((v, j) => dv.setUint16(7 + 2 * j, v, true));
    sendBest(b, false);
    f.nackAt = t; S.nacks++;
  }
  // целиком пропавший кадр (есть более поздние, а этого нет)
  if (S.next >= 0 && S.maxId > S.next && !S.frames.has(S.next)) {
    if (!S.gapAt) S.gapAt = t;
    else if (t - S.gapAt > wait && t - S.gapNack > wait) {
      const b = new Uint8Array(7); b[0] = 0x13; new DataView(b.buffer).setUint32(1, S.next, true);
      sendBest(b, false); S.gapNack = t; S.nacks++;
    }
  } else S.gapAt = 0;
}, 50);

// ---------- курсор ----------
function onCursor(buf, dv) {
  const seq = dv.getUint32(1, true), id = dv.getUint32(5, true);
  if (seq < S.curSeq) return;
  S.curSeq = seq;
  if (dv.getUint8(0) === 2) {
    const hx = dv.getUint16(9, true), hy = dv.getUint16(11, true);
    const png = new Uint8Array(buf, 13);
    let bin = '';
    for (let i = 0; i < png.length; i += 8192) bin += String.fromCharCode.apply(null, png.subarray(i, i + 8192));
    S.cursors.set(id, `url(data:image/png;base64,${btoa(bin)}) ${hx} ${hy}, default`);
  }
  view.style.cursor = id === 0 ? 'none' : (S.cursors.get(id) || 'default');
  touchCursorShape(id);
}

// ---------- буфер обмена ----------
function onClip(text) {
  if (!cfg.clip) return;
  navigator.clipboard.writeText(text).then(() => { S.clipText = null; $('b_clip').classList.add('hid'); })
    .catch(() => { S.clipText = text; $('b_clip').classList.remove('hid'); });
}
$('b_clip').onclick = () => {
  if (!S || S.clipText == null) return;
  navigator.clipboard.writeText(S.clipText).finally(() => { S.clipText = null; $('b_clip').classList.add('hid'); focusKb(); });
};

// ---------- ввод ----------
const SC = {
  Escape: 0x01, Digit1: 0x02, Digit2: 0x03, Digit3: 0x04, Digit4: 0x05, Digit5: 0x06, Digit6: 0x07, Digit7: 0x08, Digit8: 0x09,
  Digit9: 0x0A, Digit0: 0x0B, Minus: 0x0C, Equal: 0x0D, Backspace: 0x0E, Tab: 0x0F, KeyQ: 0x10, KeyW: 0x11, KeyE: 0x12, KeyR: 0x13,
  KeyT: 0x14, KeyY: 0x15, KeyU: 0x16, KeyI: 0x17, KeyO: 0x18, KeyP: 0x19, BracketLeft: 0x1A, BracketRight: 0x1B, Enter: 0x1C,
  ControlLeft: 0x1D, KeyA: 0x1E, KeyS: 0x1F, KeyD: 0x20, KeyF: 0x21, KeyG: 0x22, KeyH: 0x23, KeyJ: 0x24, KeyK: 0x25, KeyL: 0x26,
  Semicolon: 0x27, Quote: 0x28, Backquote: 0x29, ShiftLeft: 0x2A, Backslash: 0x2B, KeyZ: 0x2C, KeyX: 0x2D, KeyC: 0x2E, KeyV: 0x2F,
  KeyB: 0x30, KeyN: 0x31, KeyM: 0x32, Comma: 0x33, Period: 0x34, Slash: 0x35, ShiftRight: 0x36, NumpadMultiply: 0x37, AltLeft: 0x38,
  Space: 0x39, CapsLock: 0x3A, F1: 0x3B, F2: 0x3C, F3: 0x3D, F4: 0x3E, F5: 0x3F, F6: 0x40, F7: 0x41, F8: 0x42, F9: 0x43, F10: 0x44,
  ScrollLock: 0x46, Numpad7: 0x47, Numpad8: 0x48, Numpad9: 0x49, NumpadSubtract: 0x4A, Numpad4: 0x4B, Numpad5: 0x4C,
  Numpad6: 0x4D, NumpadAdd: 0x4E, Numpad1: 0x4F, Numpad2: 0x50, Numpad3: 0x51, Numpad0: 0x52, NumpadDecimal: 0x53,
  IntlBackslash: 0x56, F11: 0x57, F12: 0x58, IntlRo: 0x73, IntlYen: 0x7D,
  // расширенные (E0)
  NumpadEnter: 0x801C, ControlRight: 0x801D, NumpadDivide: 0x8035, PrintScreen: 0x8037, AltRight: 0x8038, NumLock: 0x8045,
  Home: 0x8047, ArrowUp: 0x8048, PageUp: 0x8049, ArrowLeft: 0x804B, ArrowRight: 0x804D, End: 0x804F, ArrowDown: 0x8050,
  PageDown: 0x8051, Insert: 0x8052, Delete: 0x8053, MetaLeft: 0x805B, MetaRight: 0x805C, ContextMenu: 0x805D,
};
const ev = [];            // события текущего пакета
let moveXY = null, moveTimer = 0, critical = false;
const down = new Set();   // нажатые скан-коды (для «отпустить всё»)

function pushU16(a, v) { a.push(v & 255, (v >> 8) & 255); }
function flushInput() {
  moveTimer = 0;
  if (!S || S.closed) { ev.length = 0; moveXY = null; return; }
  const pre = [];
  if (moveXY) { pre.push(1); pushU16(pre, moveXY[0]); pushU16(pre, moveXY[1]); moveXY = null; }
  const body = pre.concat(ev);
  ev.length = 0;
  if (!body.length) return;
  const b = new Uint8Array(5 + body.length);
  b[0] = 0x11; new DataView(b.buffer).setUint32(1, ++S.inSeq, true); b.set(body, 5);
  if (critical) { S.sentAt.set(S.inSeq, now()); if (S.sentAt.size > 64) S.sentAt.delete(S.sentAt.keys().next().value); }
  sendBest(b, critical);
  critical = false;
}
function queueMove(x, y) {
  moveXY = [x, y];
  if (!moveTimer) moveTimer = setTimeout(flushInput, 25);  // ≤40 Гц: на слабом канале апстрим тоже дорог
}
function sendEvent(bytes, crit = true) {
  // сначала положение мыши, затем событие — в одном пакете
  if (moveXY) { ev.push(1); pushU16(ev, moveXY[0]); pushU16(ev, moveXY[1]); moveXY = null; }
  ev.push(...bytes);
  critical = critical || crit;
  if (moveTimer) { clearTimeout(moveTimer); moveTimer = 0; }
  flushInput();
}
// Язык буквы, которую сейчас даёт твоя раскладка: 1 — en, 2 — ru, 3 — uk (0 — не буква, не трогаем раскладку хоста)
function langOfKey(k) {
  if (!k || k.length !== 1) return 0;
  if (/[іїєґІЇЄҐ]/.test(k)) return 3;
  if (/[а-яёА-ЯЁ]/.test(k)) return 2;
  if (/[a-zA-Z]/.test(k)) return 1;
  return 0;
}
// lang — перед нажатием попросить хост переключить раскладку активного окна на этот язык (тот же пакет, по порядку)
function keyEvent(code, isDown, lang = 0) {
  const v = SC[code];
  if (v === undefined) return false;
  if (isDown) down.add(v); else down.delete(v);
  const ev = [4, v & 255, (v >> 8) & 255, isDown ? 1 : 0];
  sendEvent(lang ? [8, lang, ...ev] : ev);
  return true;
}
function releaseAll() { if (S) { down.clear(); sendEvent([6]); } }

function canvasXY(e) {
  const r = view.getBoundingClientRect();
  const x = Math.min(1, Math.max(0, (e.clientX - r.left) / r.width));
  const y = Math.min(1, Math.max(0, (e.clientY - r.top) / r.height));
  return [Math.round(x * 65535), Math.round(y * 65535)];
}
for (const el of [cv, vv]) {
el.addEventListener('pointermove', e => {
  if (!S || e.pointerType === 'touch') return;
  const evs = e.getCoalescedEvents ? e.getCoalescedEvents() : [];
  const last = evs.length ? evs[evs.length - 1] : e;
  const [x, y] = canvasXY(last);
  queueMove(x, y);
});
el.addEventListener('pointerdown', e => {
  if (!S || e.pointerType === 'touch') return;
  e.preventDefault();
  el.setPointerCapture(e.pointerId);
  const [x, y] = canvasXY(e); moveXY = [x, y];
  sendEvent([2, e.button, 1]);
  focusKb();
});
el.addEventListener('pointerup', e => {
  if (!S || e.pointerType === 'touch') return;
  e.preventDefault();
  const [x, y] = canvasXY(e); moveXY = [x, y];
  sendEvent([2, e.button, 0]);
});
el.addEventListener('contextmenu', e => e.preventDefault());
let wheelY = 0, wheelX = 0;
el.addEventListener('wheel', e => {
  if (!S) return;
  e.preventDefault();
  const k = e.deltaMode === 1 ? 40 : e.deltaMode === 2 ? 400 : 1.2;
  wheelY += -e.deltaY * k; wheelX += e.deltaX * k;
  const dy = Math.trunc(wheelY), dx = Math.trunc(wheelX);
  if (!dy && !dx) return;
  wheelY -= dy; wheelX -= dx;
  const c = v => Math.max(-32768, Math.min(32767, v)) & 0xFFFF;
  sendEvent([3, c(dy) & 255, c(dy) >> 8, c(dx) & 255, c(dx) >> 8], false);
}, { passive: false });
}

function focusKb() { if (S) kb.focus({ preventScroll: true }); }
let pastePending = null;
// Мобильные клавиатуры: keydown часто без кода (229/Unidentified) — такие отдаём событиям input/beforeinput;
// у кнопок без кода (Enter/Backspace на Android) берём клавишу по e.key
const KEY_BY_NAME = { Enter: 'Enter', Backspace: 'Backspace', Tab: 'Tab', Escape: 'Escape', Delete: 'Delete',
  ArrowLeft: 'ArrowLeft', ArrowRight: 'ArrowRight', ArrowUp: 'ArrowUp', ArrowDown: 'ArrowDown', Home: 'Home', End: 'End' };
kb.addEventListener('keydown', e => {
  if (!S) return;
  if (e.key === 'Unidentified' || e.keyCode === 229 || e.isComposing) return;
  if (!e.code && KEY_BY_NAME[e.key]) { e.preventDefault(); pressKey(KEY_BY_NAME[e.key]); return; }
  const pasteCombo = (e.code === 'KeyV' && (e.ctrlKey || e.metaKey) && !e.altKey) || (e.code === 'Insert' && e.shiftKey);
  if (pasteCombo && cfg.clip) {
    // не отменяем — браузер выдаст событие paste с текстом; клавишу отправим после текста
    pastePending = e.code;
    setTimeout(() => { if (pastePending === e.code) { pastePending = null; keyEvent(e.code, true); } }, 150);
    return;
  }
  e.preventDefault();
  if (e.repeat && !SC[e.code]) return;
  if (!keyEvent(e.code, true, cfg.syncLang === false ? 0 : langOfKey(e.key)) && e.key && e.key.length === 1) {
    const cp = e.key.charCodeAt(0);
    sendEvent([5, cp & 255, cp >> 8]);
  }
});
kb.addEventListener('keyup', e => {
  if (!S) return;
  e.preventDefault();
  if (pastePending === e.code) { pastePending = null; keyEvent(e.code, true); }
  keyEvent(e.code, false);
});
kb.addEventListener('paste', e => {
  e.preventDefault();
  if (!S) return;
  const text = (e.clipboardData && e.clipboardData.getData('text/plain')) || '';
  const code = pastePending;
  pastePending = null;
  if (text) {
    const u = enc.encode(text.slice(0, 1 << 20));
    const b = [7, u.length & 255, (u.length >> 8) & 255, (u.length >> 16) & 255, (u.length >>> 24) & 255];
    for (const x of u) b.push(x);
    sendEvent(b);
  }
  if (code) keyEvent(code, true);
});
// мобильная экранная клавиатура: символы приходят как input без keydown-кодов
// В поле всегда лежит «сторож» (неразрывный пробел): на пустом поле Android не сообщает о Backspace.
// Сторож пропал — значит нажали Backspace; всё, что дописано после него, — набранные символы.
const KB_SENT = ' ';
kb.value = KB_SENT;
kb.addEventListener('beforeinput', e => {
  if (!S || !e.cancelable) return;
  if (e.inputType === 'deleteContentBackward') { e.preventDefault(); pressKey('Backspace'); }
  else if (e.inputType === 'insertLineBreak' || e.inputType === 'insertParagraph') { e.preventDefault(); pressKey('Enter'); }
});
kb.addEventListener('input', () => {
  if (!S) { kb.value = KB_SENT; return; }
  const v = kb.value;
  if (!v.includes(KB_SENT)) pressKey('Backspace');
  for (const ch of v.replace(KB_SENT, '')) { if (ch === '\n') pressKey('Enter'); else softChar(ch); }
  kb.value = KB_SENT;
  kb.setSelectionRange(1, 1);
});
window.addEventListener('blur', releaseAll);
// закрыли/перезагрузили вкладку — сразу освободить место в списке пользователей (а не ждать 60 с переподключения)
window.addEventListener('pagehide', () => { if (S && !S.closed) sendBest(JSON.stringify({ t: 'bye' }), false); });
document.addEventListener('visibilitychange', () => { if (document.hidden) releaseAll(); });

// ---------- панель ----------
let barPinned = false;
document.addEventListener('mousemove', e => {
  if (!S) return;
  const show = e.clientY < 6 || barPinned || e.target.closest('#bar,#live,#users,#files');
  $('bar').style.opacity = show ? '1' : '0.15';
});
$('b_off').onclick = () => { sendEvent([6]); winMark(false); disconnect(''); renderConns(); };
$('b_users').onclick = () => { const on = $('users').classList.contains('hid'); if (on) renderUsers(); panelOpen('users', on); };
$('b_files').onclick = () => { if ($('files').classList.contains('hid')) showFiles(); else panelOpen('files', false); };
$('b_edit').onclick = () => { $('editor').classList.remove('hid'); if (ED.cur) edSwitch(ED.cur); };
setInterval(() => $('b_edit').classList.toggle('hid', !(window.ED && ED.tabs.length && $('editor').classList.contains('hid'))), 500);
function defaultName() {
  const u = navigator.userAgent, b = /Edg\//.test(u) ? 'Edge' : /Firefox\//.test(u) ? 'Firefox' : /Chrome\//.test(u) ? 'Chrome' : /Safari\//.test(u) ? 'Safari' : 'браузер';
  const os = /Windows/.test(u) ? 'Windows' : /Android/.test(u) ? 'Android' : /iPhone|iPad/.test(u) ? 'iOS' : /Mac OS/.test(u) ? 'macOS' : /Linux/.test(u) ? 'Linux' : '';
  return b + (os ? ' · ' + os : '');
}
$('b_key').onclick = () => { requestKey(); focusKb(); };
$('b_win').onclick = () => { keyEvent('MetaLeft', true); keyEvent('MetaLeft', false); focusKb(); };
$('b_cad').onclick = () => {
  for (const c of ['ControlLeft', 'ShiftLeft', 'Escape']) keyEvent(c, true);
  for (const c of ['Escape', 'ShiftLeft', 'ControlLeft']) keyEvent(c, false);
  focusKb();
};
$('b_fit').onclick = () => { cfg.fit = !cfg.fit; saveCfg(); layout(); focusKb(); };
$('b_fs').onclick = async () => {
  try {
    if (!document.fullscreenElement) {
      await document.documentElement.requestFullscreen();
      if (navigator.keyboard && navigator.keyboard.lock) await navigator.keyboard.lock();
    } else await document.exitFullscreen();
  } catch (e) { console.warn(e); }
  focusKb();
};
$('b_opt').onclick = () => { $('live').classList.toggle('hid'); barPinned = !$('live').classList.contains('hid'); cfgToForm(); };
function liveChanged() {
  cfg.maxk = Math.max(0, +$('l_maxk').value || 0);
  cfg.maxf = Math.min(60, Math.max(1, +$('l_maxf').value || 30));
  cfg.minq = +$('l_minq').value;
  cfg.i444 = $('l_i444').checked;
  saveCfg();
  sendJson({ t: 'cfg', maxKbps: cfg.maxk, maxFps: cfg.maxf, minQ: cfg.minq, i444: cfg.i444 ? 1 : 0 });
}
for (const id of ['l_maxk', 'l_maxf', 'l_minq', 'l_i444']) $(id).addEventListener('change', liveChanged);

// ---------- разрешение экрана хоста ----------
let resModes = [];
function fillRes(modes) {
  resModes = (modes || '').split(',').filter(Boolean).map(s => s.split('x').map(Number));
  const sel = $('b_res');
  sel.innerHTML = '';
  sel.classList.toggle('hid', !resModes.length);
  sel.add(new Option('под окно', 'fit'));
  sel.add(new Option('своё…', 'custom'));
  for (const [w, h] of resModes) sel.add(new Option(`${w}×${h}`, `${w}x${h}`));
  syncRes();
}
function syncRes() {
  const sel = $('b_res'), v = `${RW}x${RH}`;
  if ([...sel.options].some(o => o.value === v)) sel.value = v;
}
$('b_res').addEventListener('change', () => {
  let v = $('b_res').value;
  if (v === 'fit') {  // ровно размер окна в физических пикселях (сверхширокий монитор → сверхширокий стол); хост подберёт ближайший режим, если такого нет
    const d = window.devicePixelRatio || 1;
    v = `${Math.round(window.innerWidth * d / 2) * 2}x${Math.round(window.innerHeight * d / 2) * 2}`;
  } else if (v === 'custom') {
    const s = prompt('Разрешение хоста, например 3440x1440, 2560x1080, 5120x1440, 3840x2160', `${RW}x${RH}`);
    const m = s && /^\s*(\d{3,5})\s*[x×*х]\s*(\d{3,5})\s*$/i.exec(s);
    if (!m) { syncRes(); return; }
    v = `${m[1]}x${m[2]}`;
  }
  sendJson({ t: 'cfg', res: v });
  focusKb();
});

function layout() {
  syncRes();
  if (typeof applyZoom === 'function') setTimeout(applyZoom, 0);
  $('b_fit').textContent = cfg.fit ? '1:1' : '⤢';
  wrap.classList.toggle('fit', cfg.fit);
  if (!RW || !RH) return;
  if (cfg.fit) {
    const k = Math.min(window.innerWidth / RW, window.innerHeight / RH);
    view.style.width = Math.floor(RW * k) + 'px';
    view.style.height = Math.floor(RH * k) + 'px';
  } else {
    const d = window.devicePixelRatio || 1;
    view.style.width = RW / d + 'px';
    view.style.height = RH / d + 'px';
  }
}
window.addEventListener('resize', layout);

// Отклик: клик/клавиша (момент отправки) → показан кадр, снятый после них. Хост присылает в кадре номер ввода
// и своё время (ввод применён → кадр ушёл), так что видно, где теряется время: сеть, хост или показ в браузере.
function shown(f) {
  const t0 = S.sentAt.get(f.echo);
  if (t0 === undefined) return;
  S.sentAt.delete(f.echo);
  const t = now(), total = t - t0;
  if (total > 10000) return;
  const show = f.tDone ? t - f.tDone : 0, host = f.echoMs, net = Math.max(0, total - show - host);
  const a = S.latN ? 0.5 : 1, p = S.lat || { total, net, host, show };
  S.lat = { total: p.total + (total - p.total) * a, net: p.net + (net - p.net) * a, host: p.host + (host - p.host) * a, show: p.show + (show - p.show) * a, last: total };
  S.latN++;
}

// свой пинг раз в 0.5 с по очереди по полосам: RTT обновляется быстро и не зависит от статистики хоста
let pingLane = 0;
setInterval(() => {
  if (!S || S.closed) return;
  const ls = openLanes();
  if (!ls.length) return;
  const l = ls[pingLane++ % ls.length], b = new Uint8Array(5);
  b[0] = 0x16; new DataView(b.buffer).setUint32(1, now() >>> 0, true);
  l.ws.send(b);
}, 500);

// статистика
setInterval(() => {
  if (!S) return;
  const t = now(), dt = (t - S.lastStat) / 1000;
  S.lastStat = t;
  const rxk = Math.round(S.rxWin * 8 / 1000 / dt), fps = (S.decWin / dt).toFixed(0);
  S.rxWin = 0; S.decWin = 0;
  const st = S.st || {};
  const up = openLanes().length;
  const L = S.lat, r = Math.round;
  $('st').textContent = `rtt ${S.rttN ? r(S.rtt) : '?'} мс` +
    (L ? ` · отклик ${r(L.total)} мс (сеть ${r(L.net)} + хост ${r(L.host)} + показ ${r(L.show)})` : ' · отклик: кликни/нажми клавишу') +
    ` · ${rxk} кбит/с · канал ≈${st.bw ?? '?'} · ${fps} к/с · q${st.q ?? '?'}` +
    ` · ${st.cap ?? ''} s${st.spd ?? ''} ${st.enc ?? ''}мс · полос ${up}/${S.n}` + (st.rtx ? ` · повт ${st.rtx}` : '') +
    ` · ${useMSE ? 'MSE' : 'WebCodecs'} · всего ${(S.rx / 1048576).toFixed(1)} МБ`;
  if (!up) showMsg('Связь потеряна, переподключаю полосы…');
  else if ($('msg').textContent.startsWith('Связь')) showMsg('');
}, 1000);

// автовход: если на этом устройстве сохранён ключ — подключаемся сразу, без ввода пароля

// ---------- сохранённые подключения и несколько окон ----------
// cfg.conns = [{name, srv}]. Каждое можно открыть здесь или в отдельном окне (?srv=…); «Открыть все» — сразу все.
// Открытые окна отмечаются в localStorage (webdesk.wins) раз в 5 с — после перезапуска браузера их можно восстановить.
const connName = () => { const c = (cfg.conns || []).find(c => c.srv === server()); return c ? c.name : (urlArgs.get('name') || ''); };
const WIN_ID = sessionStorage.getItem('webdesk.win') || (() => { const id = Math.random().toString(36).slice(2, 10); sessionStorage.setItem('webdesk.win', id); return id; })();
const winsLoad = () => { try { return JSON.parse(localStorage.getItem('webdesk.wins') || '{}') || {}; } catch (e) { return {}; } };
const winsSave = o => localStorage.setItem('webdesk.wins', JSON.stringify(o));
function winMark(on) {
  const o = winsLoad();
  if (on) o[WIN_ID] = { srv: server(), name: connName(), t: Date.now() }; else delete o[WIN_ID];
  winsSave(o);
}
setInterval(() => { if (S && !S.closed) winMark(true); }, 5000);
function openWin(c, asWindow = true) {
  const u = location.pathname + '?srv=' + encodeURIComponent(c.srv) + (c.name ? '&name=' + encodeURIComponent(c.name) : '');
  const w = window.open(u, '_blank', asWindow ? `popup,width=${Math.round(screen.availWidth * 0.6)},height=${Math.round(screen.availHeight * 0.7)}` : '');
  return !!w;
}
function openMany(list) {
  let blocked = 0;
  for (const c of list) if (!openWin(c, cfg.asWindows !== false)) blocked++;
  if (blocked) loginErr(`Браузер заблокировал ${blocked} окн(а). Разреши всплывающие окна для этого сайта (значок в адресной строке) и нажми ещё раз.`);
}
function renderConns() {
  const box = $('conns');
  box.innerHTML = '';
  const conns = cfg.conns || [];
  const now_ = Date.now(), wins = winsLoad();
  const past = Object.entries(wins).filter(([id, w]) => id !== WIN_ID && now_ - w.t > 15000).map(([, w]) => w);
  const live = Object.entries(wins).filter(([id, w]) => id !== WIN_ID && now_ - w.t <= 15000).length;
  const b = (t, title, fn, cls) => el('button', { type: 'button', title, class: cls || '', onclick: fn }, t);
  box.append(el('div', { class: 'ch' }, el('b', {}, 'Подключения'),
    b('+ сохранить', 'Сохранить сервер из поля выше', () => {
      const srv = $('o_srv').value.trim();
      if (!srv) return loginErr('Сначала впиши сервер');
      const name = prompt('Название подключения', srv);
      if (name === null) return;
      cfg.conns = [...conns.filter(c => c.srv !== srv), { name: name || srv, srv }];
      saveCfg(); renderConns();
    }, 'link')));
  for (const c of conns) {
    box.append(el('div', { class: 'crow' },
      el('span', { class: 'cn', title: c.srv }, c.name, el('i', {}, ' ' + c.srv)),
      b('открыть', 'В этом окне', () => { $('o_srv').value = c.srv; $('lf').requestSubmit(); }),
      b('↗', 'В новом окне', () => { if (!openWin(c, cfg.asWindows !== false)) loginErr('Разреши всплывающие окна для этого сайта'); }),
      b('✕', 'Удалить из списка', () => { cfg.conns = conns.filter(x => x !== c); saveCfg(); renderConns(); })));
  }
  if (conns.length > 1) box.append(b(`Открыть все (${conns.length}) в отдельных окнах`, '', () => openMany(conns)));
  if (past.length) box.append(b(`Восстановить окна прошлого раза (${past.length})`, past.map(w => w.name || w.srv).join(', '), () => {
    const o = winsLoad();
    for (const [id, w] of Object.entries(o)) if (id !== WIN_ID && Date.now() - w.t > 15000) delete o[id];
    winsSave(o);
    openMany(past);
  }));
  box.append(el('label', { class: 'ck' }, el('input', { type: 'checkbox', checked: cfg.asWindows !== false, onchange: e => { cfg.asWindows = e.target.checked; saveCfg(); } }),
    'отдельными окнами (иначе вкладками)'));
  if (live) box.append(el('div', { class: 'hint' }, `Сейчас открыто ещё окон: ${live}`));
}
if (urlArgs.get('name')) document.title = urlArgs.get('name') + ' — webdesk';
// после загрузки ВСЕХ скриптов (tools.js/touch.js) и проверки AV1
const domReady = new Promise(r => document.readyState === 'loading' ? document.addEventListener('DOMContentLoaded', r) : r());
Promise.all([av1Ready, domReady]).then(() => {
  renderConns();
  if (!(server() && hasKey())) { if (!av1ok) canPlay(); return; }
  $('forget').classList.remove('hid');
  if (canPlay()) { $('go').disabled = true; loginErr('Подключаюсь с сохранённым паролем…'); auth(); }
});
