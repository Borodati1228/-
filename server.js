'use strict';
// «Новогодний крик» (игра «Кто громче?») — сервер игры.
// Шесть игр вечера: крик, снежная буря, бой снежками, реакция, держи ноту, наряди ёлочку.
// Телефоны открывают «/», экран для ТВ — «/tv», пульт ведущего — «/pult».
// Все файлы можно класть в одну папку (корень репозитория); старая папка public тоже поддерживается.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');
const { WebSocketServer } = require('ws');

const PORT = Number(process.env.PORT) || 3000;
const PUBLIC_URL = String(process.env.PUBLIC_URL || '').replace(/\/+$/, '');
const PUB = path.join(__dirname, 'public');

// ---------- статические файлы ----------
// Файлы игры могут лежать и в корне репозитория, и в папке public — сервер сам берёт самый новый.
// В каждой странице есть отметка «kg-version: N»; при равных версиях выигрывает корень.
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.ico': 'image/x-icon', '.json': 'application/json; charset=utf-8',
};
const ROUTES = {
  '/': 'player.html', '/tv': 'screen.html', '/pult': 'host.html', '/bots': 'bots.html',
  '/screen': 'screen.html', '/host': 'host.html',   // старые адреса
  '/player.html': 'player.html', '/screen.html': 'screen.html', '/host.html': 'host.html', '/bots.html': 'bots.html',
  '/qrcode.js': 'qrcode.js', '/vendor/qrcode.js': 'qrcode.js',
};
const FILES = {};            // имя -> полный путь к выбранной копии
function pickFiles() {
  for (const name of new Set(Object.values(ROUTES))) {
    let best = null, bestV = -1;
    for (const full of [path.join(__dirname, name), path.join(PUB, name), path.join(PUB, 'vendor', name)]) {
      let txt;
      try { txt = fs.readFileSync(full, 'utf8'); } catch { continue; }
      const m = /kg-version:\s*(\d+)/.exec(txt.slice(0, 2000));
      const v = m ? +m[1] : 0;
      if (v > bestV) { best = full; bestV = v; }
    }
    if (best) FILES[name] = best;
    console.log(' ' + name.padEnd(12) + (best ? path.relative(__dirname, best) + '  (версия ' + bestV + ')' : 'НЕ НАЙДЕН'));
  }
}
pickFiles();
const cache = new Map();

const server = http.createServer((req, res) => {
  let u;
  try { u = new URL(req.url, 'http://x'); } catch { res.writeHead(400); return res.end(); }
  if (u.pathname === '/logo') return handleLogo(req, res, u);
  if (u.pathname === '/video' && req.method === 'POST') return uploadVideo(req, res);
  if (u.pathname.startsWith('/video/')) return serveVideo(req, res, u.pathname.slice(7));
  if (u.pathname === '/teams') {               // экран входа на телефоне: сколько людей в командах
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    return res.end('{"c":[' + teamSizes().join(',') + ']}');
  }
  if (u.pathname === '/health') {
    res.writeHead(200, { 'content-type': 'text/plain' });
    return res.end('ok ' + onlineCount() + '/' + players.size);
  }
  const name = ROUTES[u.pathname];
  const full = name && FILES[name];
  if (!full) { res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }); return res.end('Не найдено'); }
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

// ---------- видеопоздравления: гости записывают до 10 секунд, файлы лежат во временной папке ----------
const VID_DIR = path.join(os.tmpdir(), 'kg-videos');
try { fs.rmSync(VID_DIR, { recursive: true, force: true }); } catch {}
fs.mkdirSync(VID_DIR, { recursive: true });
const VID_TYPES = { 'video/webm': '.webm', 'video/mp4': '.mp4', 'video/quicktime': '.mov' };
const VID_MAX = 8 * 1024 * 1024, VID_COUNT = 400;
const videos = new Map();     // id видео -> { id, idx, type, size, file, st: 'new' | 'ok', at }
function vidRow(v) {
  const p = byIdx.get(v.idx), o = S.tree.find((x) => x.idx === v.idx);
  return [v.id, v.idx, p ? p.name : '', v.st, o ? o.text : '', o ? o.kind : 'red'];
}
function vidOf(idx) { for (const v of videos.values()) if (v.idx === idx) return v; return null; }
function removeVideo(v, notify) {
  if (!v) return;
  videos.delete(v.id);
  fs.unlink(v.file, () => {});
  toStaff({ t: 'vdel', id: v.id });
  if (notify) { const p = byIdx.get(v.idx); if (p) send(p.ws, { t: 'vidSt', st: 'no' }); }
}
function uploadVideo(req, res) {
  const fail = (code, msg) => { res.writeHead(code, { 'content-type': 'text/plain; charset=utf-8' }); res.end(msg); };
  const p = players.get(String(req.headers['x-id'] || ''));
  if (!p) { req.resume(); return fail(403, 'Сначала войдите в игру'); }
  if (S.game !== 'tree' || S.phase !== 'race') { req.resume(); return fail(409, 'Ёлка сейчас закрыта'); }
  const type = String(req.headers['content-type'] || '').split(';')[0].trim();
  if (!VID_TYPES[type]) { req.resume(); return fail(415, 'Этот формат видео не подходит'); }
  const old = vidOf(p.idx);
  if (!old && videos.size >= VID_COUNT) { req.resume(); return fail(507, 'Видеопоздравлений уже очень много'); }
  const chunks = []; let size = 0, big = false;
  req.on('data', (c) => { size += c.length; if (size > VID_MAX) { big = true; req.destroy(); } else chunks.push(c); });
  req.on('end', () => {
    if (big || !size) return fail(413, 'Видео слишком большое');
    const id = crypto.randomBytes(8).toString('hex');
    const file = path.join(VID_DIR, id + VID_TYPES[type]);
    fs.writeFile(file, Buffer.concat(chunks), (err) => {
      if (err) return fail(500, 'Не получилось сохранить видео');
      if (old) removeVideo(old);                           // одно видео на гостя: новое заменяет старое
      const v = { id, idx: p.idx, type, size, file, st: 'new', at: Date.now() };
      videos.set(id, v);
      toStaff({ t: 'vid', v: vidRow(v) });
      send(p.ws, { t: 'vidSt', st: 'new' });
      res.writeHead(200, { 'content-type': 'text/plain' }); res.end('ok');
      console.log('Видео от', p.name, Math.round(size / 1024) + ' КБ');
    });
  });
  req.on('error', () => {});
}
function serveVideo(req, res, id) {
  const v = videos.get(id);
  if (!v) { res.writeHead(404); return res.end(); }
  const range = /bytes=(\d*)-(\d*)/.exec(String(req.headers.range || ''));
  const head = { 'content-type': v.type, 'accept-ranges': 'bytes', 'cache-control': 'no-cache' };
  if (range) {                                // браузеры просят видео кусками
    let a = range[1] ? +range[1] : 0, b = range[2] ? +range[2] : v.size - 1;
    if (!range[1] && range[2]) { a = Math.max(0, v.size - +range[2]); b = v.size - 1; }
    if (a >= v.size || a > b) { res.writeHead(416, { 'content-range': 'bytes */' + v.size }); return res.end(); }
    b = Math.min(b, v.size - 1);
    res.writeHead(206, { ...head, 'content-range': `bytes ${a}-${b}/${v.size}`, 'content-length': b - a + 1 });
    return fs.createReadStream(v.file, { start: a, end: b }).pipe(res);
  }
  res.writeHead(200, { ...head, 'content-length': v.size });
  fs.createReadStream(v.file).pipe(res);
}

// ---------- состояние игры ----------
// шесть игр вечера; ведущий выбирает игру перед раундом
const GAMES = {
  shout: { name: 'Новогодний крик', team: false },
  storm: { name: 'Снежная буря', team: true },
  snow: { name: 'Бой снежками', team: true },
  react: { name: 'Реакция', team: false },
  note: { name: 'Держи ноту', team: false },
  tree: { name: 'Наряди ёлочку', team: false },
};
const NOTES = [0, 2, 4, 5, 7, 9];                    // До Ре Ми Фа Соль Ля
const ORN = new Set(['red', 'gold', 'blue', 'star', 'bell', 'candy', 'flake', 'heart']);
const REACT_TRIES = 3, REACT_MISS = 1000;
const SENS = new Set(['low', 'normal', 'high']);
const S = {
  phase: 'lobby',            // lobby | countdown | race | results
  game: 'shout',
  round: 0,
  view: 'eq',                // eq — полосы, grid — сетка с именами
  settings: { target: 8, limit: 60, winners: 3, sens: 'normal', mode: 'hall' },
  logo: null, logoVer: 0,
  hall: { mean: 0, thr: 0, peak: 0 },
  record: null,              // самый громкий крик вечера: { name, v, round }
  note: 9,
  team: [0, 0],              // прогресс команд в текущем раунде
  front: 50,                 // линия фронта в «Бое снежками», 0..100 (100 — победа красных)
  react: { k: 0, goAt: 0, open: false },
  tree: [], treeSlot: 0, treeId: 0,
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
function teamCounts() {
  const c = [0, 0];
  for (const p of players.values()) if (p.ws) c[p.team]++;
  return c;
}
// Размер команд для выбора: игроки в сети и те, чей телефон уснул меньше 15 минут назад
// (иначе уснувшие телефоны то закрывали бы, то открывали команды).
const AWAY_MS = 15 * 60 * 1000;
function teamSizes(except) {
  const c = [0, 0], now = Date.now();
  for (const p of players.values()) if (p !== except && (p.ws || now - (p.offAt || 0) < AWAY_MS)) c[p.team]++;
  return c;
}
// Команда закрыта, если в ней уже больше людей, чем в другой: тогда новые идут только в меньшую,
// пока не станет поровну (разница — не больше одного человека).
function teamOpen(t, self) { const c = teamSizes(self); return c[t] <= c[1 - t]; }
function fitTeam(want, self) {
  if ((want === 0 || want === 1) && teamOpen(want, self)) return want;
  const c = teamSizes(self);
  return c[0] <= c[1] ? 0 : 1;
}
// игрокам в лобби — сколько людей в командах (чтобы закрыть кнопку большей команды)
let tcSent = '';
function sendTeamSizes(force) {
  const c = teamSizes(), j = '{"t":"tc","c":[' + c.join(',') + ']}';
  if ((!force && j === tcSent) || S.phase === 'race' || S.phase === 'countdown') return;
  tcSent = j;
  toPlayers(j);
}
setInterval(() => sendTeamSizes(false), 1500);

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
function clean(s, max) {
  return String(s || '').replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e]/g, '')
    .replace(/\s+/g, ' ').trim().slice(0, max);
}
function cleanName(s, idx) { return clean(s, 20) || 'Игрок ' + idx; }
function send(ws, obj) {
  if (ws && ws.readyState === 1) ws.send(typeof obj === 'string' ? obj : JSON.stringify(obj));
}
function toStaff(obj) {
  const m = typeof obj === 'string' ? obj : JSON.stringify(obj);
  for (const ws of staff) send(ws, m);
}
function toPlayers(obj) {
  const m = typeof obj === 'string' ? obj : JSON.stringify(obj);
  for (const p of players.values()) send(p.ws, m);
}
function stateMsg() {
  const m = { t: 'state', phase: S.phase, game: S.game, round: S.round, view: S.view, settings: S.settings, note: S.note };
  if (S.pending) m.pending = S.pending;
  if (S.phase === 'countdown') m.cd = Math.max(0, S.goAt - Date.now());
  if (S.phase === 'race') m.el = Date.now() - S.raceStart;
  if (S.game === 'react' && S.phase === 'race') m.rk = S.react.k;
  return m;
}
function broadcastState() {
  const m = stateMsg();
  toStaff(m);
  toPlayers(m);
}
function clearTimers() { S.timers.forEach(clearTimeout); S.timers = []; }
function later(fn, ms) { S.timers.push(setTimeout(fn, ms)); }

// ---------- места ----------
function reactTotal(p) {
  let s = 0;
  for (let k = 0; k < REACT_TRIES; k++) { const v = p.rt[k]; s += v > 0 ? v : REACT_MISS; }
  return s;
}
function ranked(list) {
  list = list || [...players.values()];
  if (S.game === 'react') return list.sort((a, b) => (reactTotal(a) - reactTotal(b)) || (a.idx - b.idx));
  return list.sort((a, b) =>
    (a.fin && b.fin) ? a.fin - b.fin : (a.fin ? -1 : b.fin ? 1 : (b.score - a.score) || (a.idx - b.idx)));
}
// предел скорости набора очков: столько, сколько возможно при игре «на максимум» с начала гонки
function rateCap(el) {
  const t = S.settings.target;
  if (S.game === 'snow') return (el + 600) / 180;                       // не больше ~5,5 броска в секунду
  if (S.game === 'storm') return Math.min(150, (100 / (t * 1.5)) * (el + 400) / 1000 * 1.08);
  return Math.min(100, (100 / t) * (el + 400) / 1000 * 1.08);
}

// ---------- раунд ----------
function startRound() {
  if (S.phase === 'countdown' || S.phase === 'race') return;
  clearTimers();
  if (S.pending) { S.settings = S.pending; S.pending = null; }
  S.round++;
  S.results = null;
  S.finishers = 0;
  S.ending = false;
  S.team = [0, 0];
  S.front = 50;
  S.thrown = [0, 0];
  S.pc = [0, 0];
  S.winTeam = -1; S.atWin = null;
  S.note = NOTES[Math.floor(Math.random() * NOTES.length)];
  for (const p of players.values()) { p.score = 0; p.fin = 0; p.lv = 0; p.lvAt = 0; p.pk = 0; p.rt = []; }
  S.hall = { mean: 0, thr: 0, peak: 0 };
  if (S.game === 'tree') {                   // ёлка: без отсчёта и без лимита времени
    S.phase = 'race';
    S.raceStart = Date.now();
    broadcastState();
    console.log(`Раунд ${S.round}: ёлка открыта`);
    return;
  }
  S.phase = 'countdown';
  S.goAt = Date.now() + 3000;
  broadcastState();
  later(() => {
    S.phase = 'race';
    S.raceStart = Date.now();
    broadcastState();
    if (S.game === 'react') reactAttempt(1);
    else later(endRound, S.settings.limit * 1000);
  }, 3000);
  console.log(`Раунд ${S.round}: ${GAMES[S.game].name}, игроков ${players.size}`);
}

// «Реакция»: три попытки, сигнал в случайный момент
function reactAttempt(k) {
  S.react = { k, goAt: 0, open: true };
  const m = { t: 'rk', k, n: REACT_TRIES };
  toStaff(m); toPlayers(m);
  later(() => {
    S.react.goAt = Date.now();
    const g = { t: 'go', k };
    toPlayers(g); toStaff(g);
    later(() => reactClose(k), 2400);
  }, 2500 + Math.random() * 3500);
}
function reactClose(k) {
  S.react.open = false;
  const ok = [], list = [...players.values()];
  let fs = 0, miss = 0;
  for (const p of list) {
    const v = p.rt[k - 1];
    if (v > 0) ok.push(p); else if (v === -1) fs++; else miss++;
  }
  ok.sort((a, b) => a.rt[k - 1] - b.rt[k - 1]);
  toStaff({ t: 'rres', k, n: REACT_TRIES, top: ok.slice(0, 10).map((p) => [p.idx, p.name, p.rt[k - 1]]), fs, miss, ok: ok.length });
  ok.forEach((p, i) => send(p.ws, { t: 'rme', k, ms: p.rt[k - 1], place: i + 1, of: ok.length }));
  for (const p of list) if (!(p.rt[k - 1] > 0)) send(p.ws, { t: 'rme', k, ms: p.rt[k - 1] === -1 ? -1 : 0 });
  if (k < REACT_TRIES) later(() => reactAttempt(k + 1), 4000);
  else later(endRound, 3500);
}

function endRound() {
  if (S.phase !== 'race' && S.phase !== 'countdown') return;
  clearTimers();
  S.phase = 'results';
  const all = [...players.values()];
  if (S.game === 'tree') {
    S.results = { round: S.round, game: 'tree', count: S.tree.length };
    broadcastState();
    toStaff({ t: 'results', ...S.results });
    toPlayers({ t: 'res', game: 'tree', count: S.tree.length });
    const ids = [...videos.values()].filter((v) => v.st === 'ok').sort((a, b) => a.at - b.at).map((v) => v.id);
    if (ids.length) later(() => toStaff({ t: 'vplay', ids, all: true }), 4000);   // ёлка закрыта — все видео подряд
    console.log(`Раунд ${S.round}: ёлка закрыта, игрушек ${S.tree.length}`);
    return;
  }
  let list, winTeam = -1;
  if (GAMES[S.game].team) {
    tickTeams();
    if (S.winTeam === 0 || S.winTeam === 1) winTeam = S.winTeam;          // кто первым дошёл до цели
    else if (S.game === 'snow') winTeam = S.front > 50 ? 0 : S.front < 50 ? 1 : (S.pc[0] >= S.pc[1] ? 0 : 1);
    else winTeam = S.team[0] >= S.team[1] ? 0 : 1;
    list = ranked(all.filter((p) => p.team === winTeam));   // призёры — лучшие в команде-победителе
  } else list = ranked(all);
  const val = (p) => S.game === 'react' ? Math.round(reactTotal(p) / REACT_TRIES) : Math.round(p.score * 10);
  S.results = {
    round: S.round, game: S.game,
    n: all.length,
    top: list.slice(0, 10).map((p) => [p.idx, p.name, val(p), p.fin]),
  };
  if (winTeam >= 0) {
    const a = S.atWin || { team: S.team, pc: S.pc, thrown: S.thrown };   // счёт на момент победы
    S.results.team = { win: winTeam, s: S.game === 'snow' ? [Math.round(a.pc[0] * 10) / 10, Math.round(a.pc[1] * 10) / 10] : a.team.map(Math.floor),
      thrown: a.thrown, n: teamCounts() };
  }
  if (S.game === 'react') {
    let best = null;
    for (const p of all) for (const v of p.rt) if (v > 0 && (!best || v < best[1])) best = [p.name, v];
    if (best) S.results.best = best;
  }
  if (S.game === 'shout') {
    // самый громкий крик раунда и вечера
    let loud = null;
    for (const p of all) if (p.pk > 0 && (!loud || p.pk > loud.pk)) loud = p;
    if (loud) {
      S.results.loud = [loud.name, Math.round(loud.pk * 100)];
      if (!S.record || loud.pk * 100 > S.record.v) { S.record = { name: loud.name, v: Math.round(loud.pk * 100), round: S.round }; S.results.newRecord = true; }
    }
    if (S.record) S.results.record = S.record;
  }
  broadcastState();
  toStaff({ t: 'results', ...S.results });
  if (winTeam >= 0) {
    const rankIn = new Map(list.map((p, i) => [p, i + 1]));
    for (const p of all) send(p.ws, resMsg(p, rankIn.get(p) || 0, list.length, winTeam));
  } else list.forEach((p, i) => send(p.ws, resMsg(p, i + 1, list.length, -1)));
  console.log(`Раунд ${S.round}: итог — ${winTeam >= 0 ? ['Красные', 'Зелёные'][winTeam] + '; ' : ''}${S.results.top.slice(0, 3).map((r) => r[1]).join(', ')}`);
}

function resMsg(p, rank, n, winTeam) {
  const m = { t: 'res', game: S.game, rank, n, fin: p.fin, v: Math.round(p.score) };
  if (S.game === 'react') m.v = Math.round(reactTotal(p) / REACT_TRIES);
  if (winTeam >= 0) { m.win = winTeam; m.team = p.team; }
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
  removeOrn(p.idx);
  removeVideo(vidOf(p.idx));
  if (p.ws) { send(p.ws, { t: why }); p.ws.close(4001, why); p.ws = null; }
  rosterDirty = true;
}

// ---------- общая ёлка ----------
function treeList() { return S.tree.map((o) => [o.id, o.idx, o.name, o.kind, o.text, o.slot]); }
function removeOrn(idx, id) {
  const i = S.tree.findIndex((o) => (id ? o.id === id : o.idx === idx));
  if (i < 0) return null;
  const o = S.tree.splice(i, 1)[0];
  toStaff({ t: 'unorn', id: o.id });
  return o;
}

// ---------- сообщения ----------
function onPlayerMsg(p, m) {
  const racing = S.phase === 'race' && m.r === S.round;
  if (m.t === 's' && racing) {
    if (S.game === 'shout' || S.game === 'storm') {
      const lv = Number(m.lv), pk = Number(m.pk);
      if (lv >= 0 && lv <= 1) { p.lv = lv; p.lvAt = Date.now(); }
      if (S.game === 'shout' && pk > p.pk && pk <= 1.6) p.pk = pk;
    }
    if (p.fin || S.game === 'react' || S.game === 'tree') return;
    const el = Date.now() - S.raceStart;
    const v = Math.min(rateCap(el), Math.max(p.score, Number(m.v) || 0));
    if (v > p.score) p.score = v;
    if ((S.game === 'shout' || S.game === 'note') && p.score >= 100) {
      p.fin = Math.max(1, el);
      S.finishers++;
      if (S.finishers >= Math.min(S.settings.winners, players.size) && !S.ending) {
        S.ending = true;
        clearTimers();
        later(endRound, 1500);   // даём экрану показать финиш
      }
    }
    return;
  }
  if (m.t === 'rt' && S.game === 'react' && S.phase === 'race' && m.r === S.round) {
    const k = m.k | 0;
    if (k !== S.react.k || !S.react.open || p.rt[k - 1] !== undefined) return;
    let ms = Number(m.ms);
    // нажал до сигнала или быстрее человеческой реакции — фальстарт
    if (!S.react.goAt || !(ms >= 100) || ms > 3000) ms = -1;
    p.rt[k - 1] = Math.round(ms);
    return;
  }
  if (m.t === 'team') {
    if (S.phase === 'race' || S.phase === 'countdown') return;
    const want = m.v === 1 ? 1 : 0;
    if (want !== p.team && !teamOpen(want, p)) {
      send(p.ws, { t: 'teamNo', team: p.team, c: teamSizes() });     // в той команде уже больше людей
      return;
    }
    p.team = want;
    rosterDirty = true;
    send(p.ws, { t: 'welcome', id: p.id, idx: p.idx, name: p.name, team: p.team });
    sendTeamSizes(false);
    return;
  }
  if (m.t === 'orn') {
    if (S.game !== 'tree' || S.phase !== 'race') return;
    const now = Date.now();
    if (now - (p.ornAt || 0) < 2000) return;
    p.ornAt = now;
    const kind = ORN.has(m.kind) ? m.kind : 'red';
    const text = clean(m.text, 60);
    let o = S.tree.find((x) => x.idx === p.idx);
    if (o) { o.kind = kind; o.text = text; o.name = p.name; o.at = now; }
    else {
      if (S.tree.length >= 600) return;
      o = { id: ++S.treeId, idx: p.idx, name: p.name, kind, text, slot: S.treeSlot++, at: now };
      S.tree.push(o);
    }
    toStaff({ t: 'orn', o: [o.id, o.idx, o.name, o.kind, o.text, o.slot] });
    const pv = vidOf(p.idx);
    if (pv) toStaff({ t: 'vid', v: vidRow(pv) });
    send(p.ws, { t: 'ornOk', kind, text });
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
    case 'game':
      if (S.phase === 'race' || S.phase === 'countdown' || !GAMES[m.g]) break;
      S.game = m.g;
      if (S.phase === 'results') toLobby(); else broadcastState();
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
      };
      // во время раунда настройки ждут следующего раунда
      if (S.phase === 'race' || S.phase === 'countdown') S.pending = next;
      else { S.settings = next; S.pending = null; }
      broadcastState();
      break;
    }
    case 'kick': {
      const p = byIdx.get(+m.idx);
      if (p) { banned.add(p.id); removePlayer(p, 'kicked'); console.log('Удалён игрок:', p.name); }
      break;
    }
    case 'unorn': {                               // убрать игрушку с ёлки (неприличное пожелание)
      const o = removeOrn(0, +m.id);
      if (o) { const p = byIdx.get(o.idx); if (p) send(p.ws, { t: 'ornDel' }); removeVideo(vidOf(o.idx), true); }
      break;
    }
    case 'vok': {                                 // ведущий одобрил видео
      const v = videos.get(String(m.id));
      if (v && v.st !== 'ok') { v.st = 'ok'; toStaff({ t: 'vid', v: vidRow(v) }); const p = byIdx.get(v.idx); if (p) send(p.ws, { t: 'vidSt', st: 'ok' }); }
      break;
    }
    case 'vno': removeVideo(videos.get(String(m.id)), true); break;
    case 'vplay': {                               // открыть шар: показать одно видео
      const v = videos.get(String(m.id));
      if (v && v.st === 'ok') toStaff({ t: 'vplay', ids: [v.id] });
      break;
    }
    case 'vall': {                                // все одобренные видео подряд
      const ids = [...videos.values()].filter((v) => v.st === 'ok').sort((a, b) => a.at - b.at).map((v) => v.id);
      if (ids.length) toStaff({ t: 'vplay', ids, all: true });
      break;
    }
    case 'vstop': toStaff({ t: 'vstop' }); break;
    case 'vskip': toStaff({ t: 'vskip' }); break;
    case 'cleartree':
      for (const v of [...videos.values()]) removeVideo(v);
      S.tree = []; S.treeSlot = 0;
      toStaff({ t: 'tree', list: [] });
      toPlayers({ t: 'ornDel' });
      break;
    case 'clear':
      if (S.phase === 'race' || S.phase === 'countdown') break;
      for (const p of [...players.values()]) removePlayer(p, 'cleared');
      banned.clear();
      nextIdx = 1;
      S.record = null;
      for (const v of [...videos.values()]) removeVideo(v);
      S.tree = []; S.treeSlot = 0;
      toStaff({ t: 'tree', list: [] });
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
    if (role === 'player' && buf.length < 40) {
      const str = buf.toString();
      if (str === 'h') return;                                   // пульс, чтобы хостинг не усыплял сервер
      if (str.charCodeAt(0) === 115 && str.charCodeAt(1) === 124) {   // "s|раунд|счёт|громкость|пик"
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
        role = m.role;
        ws.isHost = true;
        ws.role = role;
        staff.add(ws);
        rosterDirty = true;
        send(ws, { t: 'welcome', role, joinUrl: PUBLIC_URL, logoVer: S.logo ? S.logoVer : 0, record: S.record });
        send(ws, stateMsg());
        send(ws, rosterMsg());
        send(ws, { t: 'tree', list: treeList() });
        send(ws, { t: 'vids', list: [...videos.values()].map(vidRow) });
        if (S.results) send(ws, { t: 'results', ...S.results });
        return;
      }
      // игрок (боты для проверки нагрузки — тоже игроки, но только с ключом ведущего)
      role = 'player';
      let id = typeof m.id === 'string' && /^[\w-]{8,64}$/.test(m.id) ? m.id : crypto.randomBytes(12).toString('hex');
      if (banned.has(id)) { send(ws, { t: 'kicked' }); return ws.close(4001, 'kicked'); }
      me = players.get(id);
      if (me) {
        if (me.ws && me.ws !== ws) { send(me.ws, { t: 'dup' }); me.ws.close(4002, 'dup'); }
        me.ws = ws;
        if (m.name) me.name = uniqueName(cleanName(m.name, me.idx), me);
        if ((m.team === 0 || m.team === 1) && m.team !== me.team && S.phase !== 'race' && S.phase !== 'countdown' && teamOpen(m.team, me)) me.team = m.team;
      } else {
        const idx = nextIdx++;
        let want = m.team === 0 || m.team === 1 ? m.team : -1, moved = false;
        const team = fitTeam(want, null);
        if (want >= 0 && team !== want) moved = true;
        me = { id, idx, name: '', ws, score: 0, fin: 0, lv: 0, lvAt: 0, pk: 0, rt: [], team, moved };
        me.name = uniqueName(cleanName(m.name, idx), me);
        players.set(id, me);
        byIdx.set(idx, me);
      }
      rosterDirty = true;
      send(ws, { t: 'welcome', id: me.id, idx: me.idx, name: me.name, team: me.team, moved: me.moved || undefined });
      me.moved = false;
      send(ws, stateMsg());
      send(ws, { t: 'tc', c: teamSizes() });
      const o = S.tree.find((x) => x.idx === me.idx);
      if (o) send(ws, { t: 'ornOk', kind: o.kind, text: o.text });
      const mv = vidOf(me.idx);
      if (mv) send(ws, { t: 'vidSt', st: mv.st });
      if (S.phase === 'results' && S.results && S.results.game !== 'tree') {
        if (S.results.team) {
          const list = ranked([...players.values()].filter((p) => p.team === S.results.team.win));
          send(ws, resMsg(me, list.indexOf(me) + 1, list.length, S.results.team.win));
        } else {
          const list = ranked();
          send(ws, resMsg(me, list.indexOf(me) + 1, list.length, -1));
        }
      }
      return;
    }
    if (role === 'player') { if (players.get(me.id) === me) onPlayerMsg(me, m); }
    else if (m.t === 'vnow' && role === 'screen') {                          // экран сообщает, какое видео сейчас идёт
      const v = videos.get(String(m.id || ''));
      toStaff({ t: 'vnow', id: v ? v.id : null, name: v ? (byIdx.get(v.idx) || {}).name || '' : '', i: m.i | 0, n: m.n | 0, muted: !!m.muted });
    }
    else onStaffMsg(ws, m);
  });

  ws.on('close', () => {
    if (role === 'player' && me && me.ws === ws) { me.ws = null; me.offAt = Date.now(); rosterDirty = true; }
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

// список игроков для экрана: [idx, имя, онлайн 0/1, команда 0/1]
function rosterMsg() {
  const p = [];
  for (const q of players.values()) p.push(q.idx, q.name, q.ws ? 1 : 0, q.team);
  let tv = 0;
  for (const ws of staff) if (ws.role === 'screen') tv++;
  return { t: 'roster', p, online: onlineCount(), total: players.size, tv, teams: teamCounts(), sizes: teamSizes() };
}
setInterval(() => {
  if (rosterDirty) { rosterDirty = false; toStaff(rosterMsg()); }
}, 400);

// командные игры: прогресс команды = сумма очков игроков / число игроков команды (честно при неравных командах)
function tickTeams() {
  const sum = [0, 0], cnt = [0, 0];
  for (const p of players.values()) if (p.ws || p.score > 0) { sum[p.team] += p.score; cnt[p.team]++; }
  if (S.game === 'storm') {
    S.team = [0, 1].map((t) => Math.min(100, sum[t] / Math.max(1, cnt[t])));
  } else if (S.game === 'snow') {
    S.pc = [0, 1].map((t) => sum[t] / Math.max(1, cnt[t]));       // бросков на одного игрока
    const lead = S.settings.target * 1.5;                          // столько бросков на человека нужно обогнать
    S.front = Math.max(0, Math.min(100, 50 + (S.pc[0] - S.pc[1]) / lead * 50));
    S.thrown = sum.map(Math.round);
  }
}

// 10 раз в секунду — счёт на экран, раз в секунду — место каждому игроку
let tick = 0;
setInterval(() => {
  tick++;
  if (S.phase !== 'race' || S.game === 'react' || S.game === 'tree') return;
  const now = Date.now(), el = now - S.raceStart;
  const p = [], lvs = [], tl = [0, 0], tn = [0, 0];
  for (const q of players.values()) {
    p.push(q.idx, Math.round(q.score * 10), q.fin);
    if (q.ws && now - q.lvAt < 900) { lvs.push(q.lv); tl[q.team] += q.lv; tn[q.team]++; }
  }
  if (lvs.length) {
    lvs.sort((a, b) => a - b);
    S.hall.mean = lvs.reduce((a, b) => a + b, 0) / lvs.length;
    // шум зала = громкость, которую слышит четверть самых тихих телефонов
    const low = lvs[Math.floor(lvs.length * 0.25)];
    S.hall.thr = S.hall.thr ? S.hall.thr * 0.7 + low * 0.3 : low;
    S.hall.peak = Math.max(S.hall.peak, S.hall.mean);
  } else S.hall.mean = 0;
  const sc = { t: 'sc', el, p, fin: S.finishers, hall: Math.round(S.hall.mean * 100), hallPeak: Math.round(S.hall.peak * 100) };
  if (GAMES[S.game].team) {
    tickTeams();
    sc.team = S.team.map((v) => Math.round(v * 10) / 10);
    sc.tlv = [0, 1].map((t) => Math.round(tl[t] / Math.max(1, tn[t]) * 100));   // как сильно трясёт каждая команда
    if (S.game === 'snow') { sc.front = Math.round(S.front * 10) / 10; sc.thrown = S.thrown; }
    if (tick % 5 === 0) toPlayers('{"t":"tm","s":[' + (S.game === 'snow' ? [S.front, 100 - S.front] : S.team).map((v) => Math.round(v)).join(',') + ']}');
    if (!S.ending) {
      const w = S.game === 'storm' ? (S.team[0] >= 100 ? (S.team[1] > S.team[0] ? 1 : 0) : S.team[1] >= 100 ? 1 : -1)
        : (S.front >= 100 ? 0 : S.front <= 0 ? 1 : -1);
      if (w >= 0) { S.winTeam = w; S.atWin = { team: S.team.slice(), pc: S.pc.slice(), thrown: S.thrown.slice() }; S.ending = true; clearTimers(); later(endRound, 1500); }
    }
  }
  toStaff(sc);
  // порог «громче зала»: считается только то, что громче большинства. Меньше 5 игроков — обычный режим
  if (S.game === 'shout' && tick % 5 === 0) {
    const thr = S.settings.mode === 'hall' && lvs.length >= 5 ? Math.min(0.75, S.hall.thr) : 0;
    toPlayers('n|' + thr.toFixed(2));
  }
  if ((S.game === 'shout' || S.game === 'note') && tick % 10 === 0) {
    const list = ranked();
    const n = list.length;
    list.forEach((q, i) => { if (q.ws) send(q.ws, `{"t":"me","rank":${i + 1},"n":${n}}`); });
  }
}, 100);

server.listen(PORT, () => {
  console.log('==============================================');
  console.log(' «Новогодний крик» запущен, порт ' + PORT);
  console.log(' Телефоны:      /');
  console.log(' Пульт:         /pult');
  console.log(' Экран для ТВ:  /tv');
  console.log(' Тест ботами:   /bots');
  console.log('==============================================');
});
