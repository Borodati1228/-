'use strict';
// «Новогодний крик» (игра «Кто громче?») — сервер игры.
// Телефоны открывают «/», большой экран — «/screen?key=…», пульт ведущего — «/host?key=…».
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

const PORT = Number(process.env.PORT) || 3000;
const HOST_KEY = String(process.env.HOST_KEY || crypto.randomBytes(3).toString('hex'));
const PUBLIC_URL = String(process.env.PUBLIC_URL || '').replace(/\/+$/, '');
const PUB = path.join(__dirname, 'public');

// ---------- статические файлы ----------
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.ico': 'image/x-icon', '.json': 'application/json; charset=utf-8',
};
const ROUTES = {
  '/': 'player.html', '/tv': 'screen.html', '/pult': 'host.html', '/bots': 'bots.html',
  '/screen': 'screen.html', '/host': 'host.html',   // старые адреса
};
const cache = new Map();

const server = http.createServer((req, res) => {
  let u;
  try { u = new URL(req.url, 'http://x'); } catch { res.writeHead(400); return res.end(); }
  if (u.pathname === '/logo') return handleLogo(req, res, u);
  if (u.pathname === '/health') {
    res.writeHead(200, { 'content-type': 'text/plain' });
    return res.end('ok ' + onlineCount() + '/' + players.size);
  }
  const rel = ROUTES[u.pathname] || decodeURIComponent(u.pathname).replace(/^\/+/, '');
  const full = path.join(PUB, path.normalize(rel));
  if (!full.startsWith(PUB + path.sep)) { res.writeHead(403); return res.end(); }
  const send = (data) => {
    res.writeHead(200, {
      'content-type': TYPES[path.extname(full)] || 'application/octet-stream',
      'cache-control': 'no-cache',
    });
    res.end(data);
  };
  if (cache.has(full)) return send(cache.get(full));
  fs.readFile(full, (err, data) => {
    if (err) { res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }); return res.end('Не найдено'); }
    if (process.env.NODE_ENV === 'production') cache.set(full, data);
    send(data);
  });
});

// ---------- логотип компании: загружается с пульта, хранится в памяти сервера ----------
const LOGO_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/svg+xml']);
function handleLogo(req, res, u) {
  if (req.method === 'GET') {
    if (!S.logo) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'content-type': S.logo.type, 'cache-control': 'no-cache' });
    return res.end(S.logo.data);
  }
  if (req.method !== 'POST') { res.writeHead(405); return res.end(); }
  if (String(req.headers['x-key'] || '') !== HOST_KEY) { res.writeHead(403); return res.end(); }
  const chunks = []; let size = 0, tooBig = false;
  req.on('data', (c) => { size += c.length; if (size > 1.5e6) { tooBig = true; req.destroy(); } else chunks.push(c); });
  req.on('end', () => {
    if (tooBig) return;
    if (u.searchParams.get('clear')) S.logo = null;
    else {
      const type = String(req.headers['content-type'] || '').split(';')[0];
      if (!LOGO_TYPES.has(type) || !size) { res.writeHead(415); return res.end(); }
      S.logo = { type, data: Buffer.concat(chunks) };
    }
    S.logoVer++;
    toStaff({ t: 'logo', v: S.logo ? S.logoVer : 0 });
    res.writeHead(200, { 'content-type': 'text/plain' }); res.end('ok');
  });
}

// ---------- состояние игры ----------
const SENS = new Set(['low', 'normal', 'high']);
const S = {
  phase: 'lobby',            // lobby | countdown | race | results
  round: 0,
  view: 'eq',                // eq — эквалайзер, grid — сетка с именами
  settings: { target: 8, limit: 60, winners: 3, sens: 'normal', mode: 'hall', sound: 'tv' },
  logo: null, logoVer: 0,
  hall: { mean: 0, thr: 0, peak: 0 },
  record: null,               // самый громкий крик вечера: { name, v, round }
  raceStart: 0,
  finishers: 0,
  results: null,
  timers: [],
};
const players = new Map();   // id -> игрок
const byIdx = new Map();     // idx -> игрок
const banned = new Set();
const staff = new Set();     // сокеты экрана и пульта
let nextIdx = 1;
let rosterDirty = true;

function onlineCount() {
  let n = 0;
  for (const p of players.values()) if (p.ws) n++;
  return n;
}
// «Анна», «Анна (2)», «Анна (3)» — чтобы на пьедестале не было одинаковых имён
function uniqueName(name, self) {
  const taken = new Set();
  for (const q of players.values()) if (q !== self) taken.add(q.name.toLowerCase());
  if (!taken.has(name.toLowerCase())) return name;
  for (let k = 2; k < 1000; k++) {
    const n = name.slice(0, 15) + ' (' + k + ')';
    if (!taken.has(n.toLowerCase())) return n;
  }
  return name;
}
function prizeCode() {
  const used = new Set([...players.values()].map((q) => q.code));
  let c;
  do { c = String(1000 + Math.floor(Math.random() * 9000)); } while (used.has(c));
  return c;
}
function cleanName(s, idx) {
  const n = String(s || '').replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e]/g, '')
    .replace(/\s+/g, ' ').trim().slice(0, 20);
  return n || 'Игрок ' + idx;
}
function send(ws, obj) {
  if (ws && ws.readyState === 1) ws.send(typeof obj === 'string' ? obj : JSON.stringify(obj));
}
function toStaff(obj) {
  const m = JSON.stringify(obj);
  for (const ws of staff) send(ws, m);
}
function toPlayers(obj) {
  const m = JSON.stringify(obj);
  for (const p of players.values()) send(p.ws, m);
}
function stateMsg() {
  const m = { t: 'state', phase: S.phase, round: S.round, view: S.view, settings: S.settings };
  if (S.pending) m.pending = S.pending;
  if (S.phase === 'countdown') m.cd = Math.max(0, S.goAt - Date.now());
  if (S.phase === 'race') m.el = Date.now() - S.raceStart;
  return m;
}
function broadcastState() {
  const m = stateMsg();
  toStaff(m);
  toPlayers(m);
}
function clearTimers() { S.timers.forEach(clearTimeout); S.timers = []; }
function later(fn, ms) { S.timers.push(setTimeout(fn, ms)); }

// порядок мест: сначала финишировавшие по времени, потом по набранной громкости
function ranked() {
  return [...players.values()].sort((a, b) =>
    (a.fin && b.fin) ? a.fin - b.fin : (a.fin ? -1 : b.fin ? 1 : (b.score - a.score) || (a.idx - b.idx)));
}

function startRound() {
  if (S.phase === 'countdown' || S.phase === 'race') return;
  clearTimers();
  if (S.pending) { S.settings = S.pending; S.pending = null; }
  S.round++;
  S.results = null;
  S.finishers = 0;
  S.ending = false;
  for (const p of players.values()) { p.score = 0; p.fin = 0; p.lv = 0; p.lvAt = 0; p.pk = 0; }
  S.hall = { mean: 0, thr: 0, peak: 0 };
  S.phase = 'countdown';
  S.goAt = Date.now() + 3000;
  broadcastState();
  later(() => {
    S.phase = 'race';
    S.raceStart = Date.now();
    broadcastState();
    later(endRound, S.settings.limit * 1000);
  }, 3000);
  console.log(`Раунд ${S.round}: старт, игроков ${players.size}`);
}

function endRound() {
  if (S.phase !== 'race' && S.phase !== 'countdown') return;
  clearTimers();
  const list = ranked();
  S.phase = 'results';
  S.results = {
    round: S.round,
    n: list.length,
    top: list.slice(0, 10).map((p) => [p.idx, p.name, Math.round(p.score * 10), p.fin, p.code]),
  };
  // самый громкий крик раунда и вечера
  let loud = null;
  for (const p of list) if (p.pk > 0 && (!loud || p.pk > loud.pk)) loud = p;
  if (loud) {
    S.results.loud = [loud.name, Math.round(loud.pk * 100)];
    if (!S.record || loud.pk * 100 > S.record.v) { S.record = { name: loud.name, v: Math.round(loud.pk * 100), round: S.round }; S.results.newRecord = true; }
  }
  if (S.record) S.results.record = S.record;
  broadcastState();
  toStaff({ t: 'results', ...S.results });
  list.forEach((p, i) => send(p.ws, resMsg(p, i + 1, list.length)));
  console.log(`Раунд ${S.round}: итог — ${S.results.top.slice(0, 3).map((r) => r[1]).join(', ')}`);
}

function resMsg(p, rank, n) {
  const m = { t: 'res', rank, n, fin: p.fin, v: Math.round(p.score) };
  if (rank <= 3) m.code = p.code;         // код приза — только призёрам
  return m;
}

function toLobby() {
  clearTimers();
  S.phase = 'lobby';
  S.results = null;
  for (const p of players.values()) { p.score = 0; p.fin = 0; }
  broadcastState();
}

function removePlayer(p, why) {
  players.delete(p.id);
  byIdx.delete(p.idx);
  if (p.ws) { send(p.ws, { t: why }); p.ws.close(4001, why); p.ws = null; }
  rosterDirty = true;
}

// ---------- сообщения ----------
function onPlayerMsg(p, m) {
  if (m.t === 's' && S.phase === 'race' && m.r === S.round) {
    const lv = Number(m.lv), pk = Number(m.pk);
    if (lv >= 0 && lv <= 1) { p.lv = lv; p.lvAt = Date.now(); }
    if (pk > p.pk && pk <= 1.6) p.pk = pk;
  }
  if (m.t === 's' && S.phase === 'race' && m.r === S.round && !p.fin) {
    const el = Date.now() - S.raceStart;
    // нельзя набрать больше, чем даёт непрерывный крик на максимуме с начала гонки
    const cap = (100 / S.settings.target) * (el + 400) / 1000 * 1.08;
    const v = Math.min(100, cap, Math.max(p.score, Number(m.v) || 0));
    if (v > p.score) p.score = v;
    if (p.score >= 100) {
      p.fin = Math.max(1, el);
      S.finishers++;
      if (S.finishers >= Math.min(S.settings.winners, players.size) && !S.ending) {
        S.ending = true;
        clearTimers();
        later(endRound, 1500);   // даём экрану показать финиш
      }
    }
  }
}

function onStaffMsg(ws, m) {
  if (!ws.isHost || m.t !== 'cmd') return;
  switch (m.c) {
    case 'start': startRound(); break;
    case 'stop': endRound(); break;
    case 'lobby': toLobby(); break;
    case 'next':
      if (S.phase === 'lobby' || S.phase === 'results') startRound();
      else if (S.phase === 'race') endRound();
      break;
    case 'view':
      S.view = m.v === 'grid' ? 'grid' : 'eq';
      broadcastState();
      break;
    case 'settings': {
      const s = m.s || {};
      const n = (v, lo, hi, d) => (Number.isFinite(+v) ? Math.min(hi, Math.max(lo, Math.round(+v))) : d);
      const base = S.pending || S.settings;
      const next = {
        target: n(s.target, 3, 30, base.target),
        limit: n(s.limit, 10, 180, base.limit),
        winners: n(s.winners, 1, 10, base.winners),
        sens: SENS.has(s.sens) ? s.sens : base.sens,
        mode: s.mode === 'normal' || s.mode === 'hall' ? s.mode : base.mode,
        sound: ['tv', 'host', 'off'].includes(s.sound) ? s.sound : base.sound,
      };
      // во время раунда настройки ждут следующего раунда
      if (S.phase === 'race' || S.phase === 'countdown') { S.pending = next; S.settings = { ...S.settings, sound: next.sound }; }
      else { S.settings = next; S.pending = null; }
      broadcastState();
      break;
    }
    case 'sfx':                                   // «Проверить звук» на пульте — фанфары на экране ТВ
      toStaff({ t: 'sfxtest' });
      break;
    case 'kick': {
      const p = byIdx.get(+m.idx);
      if (p) { banned.add(p.id); removePlayer(p, 'kicked'); console.log('Удалён игрок:', p.name); }
      break;
    }
    case 'clear':
      if (S.phase === 'race' || S.phase === 'countdown') break;
      for (const p of [...players.values()]) removePlayer(p, 'cleared');
      banned.clear();
      nextIdx = 1;
      S.record = null;
      toLobby();
      console.log('Все игроки удалены');
      break;
  }
}

const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 4096, perMessageDeflate: false });

wss.on('connection', (ws) => {
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
  let me = null;      // игрок
  let role = null;
  let n = 0;
  let sec = Date.now();

  ws.on('message', (buf) => {
    const now = Date.now();
    if (now - sec > 1000) { sec = now; n = 0; }
    if (++n > 40) return;                       // защита от флуда
    if (role === 'player' && buf.length < 32) {
      const str = buf.toString();
      if (str === 'h') return;                                   // пульс, чтобы хостинг не усыплял сервер
      if (str.charCodeAt(0) === 115 && str.charCodeAt(1) === 124) {   // "s|раунд|счёт"
        const a = str.split('|');
        if (players.get(me.id) === me) onPlayerMsg(me, { t: 's', r: +a[1], v: +a[2], lv: +a[3], pk: +a[4] });
        return;
      }
    }
    let m;
    try { m = JSON.parse(buf); } catch { return; }
    if (m && m.t === 'hb') return;
    if (!m || typeof m !== 'object') return;

    if (!role) {
      if (m.t !== 'hello') return;
      if (m.role === 'screen' || m.role === 'host') {
        if (String(m.key || '') !== HOST_KEY) { send(ws, { t: 'denied' }); return ws.close(4003, 'key'); }
        role = m.role;
        ws.isHost = true;
        ws.role = role;
        staff.add(ws);
        rosterDirty = true;
        send(ws, { t: 'welcome', role, joinUrl: PUBLIC_URL, logoVer: S.logo ? S.logoVer : 0, record: S.record });
        send(ws, stateMsg());
        send(ws, rosterMsg());
        if (S.results) send(ws, { t: 'results', ...S.results });
        return;
      }
      // игрок (боты для проверки нагрузки — тоже игроки, но только с ключом ведущего)
      if (m.role === 'bot' && String(m.key || '') !== HOST_KEY) { send(ws, { t: 'denied' }); return ws.close(4003, 'key'); }
      role = 'player';
      let id = typeof m.id === 'string' && /^[\w-]{8,64}$/.test(m.id) ? m.id : crypto.randomBytes(12).toString('hex');
      if (banned.has(id)) { send(ws, { t: 'kicked' }); return ws.close(4001, 'kicked'); }
      me = players.get(id);
      if (me) {
        if (me.ws && me.ws !== ws) { send(me.ws, { t: 'dup' }); me.ws.close(4002, 'dup'); }
        me.ws = ws;
        if (m.name) me.name = uniqueName(cleanName(m.name, me.idx), me);
      } else {
        const idx = nextIdx++;
        me = { id, idx, name: '', ws, score: 0, fin: 0, lv: 0, lvAt: 0, pk: 0, code: prizeCode() };
        me.name = uniqueName(cleanName(m.name, idx), me);
        players.set(id, me);
        byIdx.set(idx, me);
      }
      rosterDirty = true;
      send(ws, { t: 'welcome', id: me.id, idx: me.idx, name: me.name });
      send(ws, stateMsg());
      if (S.phase === 'results') {
        const list = ranked();
        const i = list.indexOf(me);
        send(ws, resMsg(me, i + 1, list.length));
      }
      return;
    }
    if (role === 'player') { if (players.get(me.id) === me) onPlayerMsg(me, m); }
    else if (m.t === 'aud') { ws.audOk = !!m.ok; rosterDirty = true; }    // экран сообщает, включён ли у него звук
    else onStaffMsg(ws, m);
  });

  ws.on('close', () => {
    if (role === 'player' && me && me.ws === ws) { me.ws = null; rosterDirty = true; }
    if (staff.delete(ws)) rosterDirty = true;
  });
  ws.on('error', () => {});
});

// проверка живых соединений
setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) { ws.terminate(); continue; }
    ws.isAlive = false;
    try { ws.ping(); } catch {}
  }
}, 20000);

// список игроков для экрана: [idx, имя, онлайн 0/1]
function rosterMsg() {
  const p = [];
  for (const q of players.values()) p.push(q.idx, q.name, q.ws ? 1 : 0);
  let tv = 0, tvSnd = 0;
  for (const ws of staff) if (ws.role === 'screen') { tv++; if (ws.audOk) tvSnd++; }
  return { t: 'roster', p, online: onlineCount(), total: players.size, tv, tvSnd };
}
setInterval(() => {
  if (rosterDirty) { rosterDirty = false; toStaff(rosterMsg()); }
}, 400);

// 10 раз в секунду — счёт на экран, раз в секунду — место каждому игроку
let tick = 0;
setInterval(() => {
  tick++;
  if (S.phase !== 'race') return;
  const now = Date.now(), el = now - S.raceStart;
  const p = [], lvs = [];
  for (const q of players.values()) {
    p.push(q.idx, Math.round(q.score * 10), q.fin);
    if (q.ws && now - q.lvAt < 900) lvs.push(q.lv);
  }
  if (lvs.length) {
    lvs.sort((a, b) => a - b);
    S.hall.mean = lvs.reduce((a, b) => a + b, 0) / lvs.length;
    // шум зала = громкость, которую слышит четверть самых тихих телефонов
    const low = lvs[Math.floor(lvs.length * 0.25)];
    S.hall.thr = S.hall.thr ? S.hall.thr * 0.7 + low * 0.3 : low;
    S.hall.peak = Math.max(S.hall.peak, S.hall.mean);
  } else S.hall.mean = 0;
  S.hall.n = lvs.length;
  toStaff({ t: 'sc', el, p, fin: S.finishers, hall: Math.round(S.hall.mean * 100), hallPeak: Math.round(S.hall.peak * 100) });
  // порог «громче зала»: считается только то, что громче большинства. Меньше 5 игроков — обычный режим
  if (tick % 5 === 0) {
    const thr = S.settings.mode === 'hall' && lvs.length >= 5 ? Math.min(0.75, S.hall.thr) : 0;
    const msg = 'n|' + thr.toFixed(2);
    for (const q of players.values()) if (q.ws) send(q.ws, msg);
  }
  if (tick % 10 === 0) {
    const list = ranked();
    const n = list.length;
    list.forEach((q, i) => { if (q.ws) send(q.ws, `{"t":"me","rank":${i + 1},"n":${n}}`); });
  }
}, 100);

server.listen(PORT, () => {
  console.log('==============================================');
  console.log(' «Новогодний крик» запущен, порт ' + PORT);
  console.log(' Телефоны:      /');
  console.log(' Пульт:         /pult   (ключ: ' + HOST_KEY + ')');
  console.log(' Экран для ТВ:  /tv');
  console.log(' Тест ботами:   /bots?key=' + HOST_KEY);
  if (!process.env.HOST_KEY) console.log(' (ключ случайный — задайте HOST_KEY, чтобы он не менялся)');
  console.log('==============================================');
});
