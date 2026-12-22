'use strict';
// Нагрузочный тест: N ботов играют во все игры вечера.
//   node tools/bots.js [адрес] [кол-во]
//   node tools/bots.js https://my-game.example.com 300
const WebSocket = require('ws');
const base = (process.argv[2] || 'http://localhost:3000').replace(/\/+$/, '');
const N = Number(process.argv[3]) || 300;
const url = base.replace(/^http/, 'ws') + '/ws';
const FIRST = ['Алексей', 'Мария', 'Дмитрий', 'Анна', 'Сергей', 'Елена', 'Иван', 'Ольга', 'Тимур', 'Айгерим', 'Нурлан',
  'Динара', 'Ержан', 'Асель', 'Павел', 'Ксения', 'Арман', 'Жанна', 'Максим', 'Алия', 'Руслан', 'Сауле', 'Виктор', 'Гульнара'];
const LAST = ['К.', 'С.', 'Б.', 'Ж.', 'Н.', 'М.', 'Т.', 'А.', 'Иванов', 'Петрова', 'из бухгалтерии', 'IT', 'склад', 'HR'];
const SENS_T = (st) => st.settings.target;
let connected = 0, closed = 0, sent = 0, lat = [];

// общая «игровая» логика бота для всех шести игр
const WISHES = ['Счастья и здоровья!', 'Пусть 2027 будет лучше 2026!', 'Отпуска на море', 'Премию всем!', 'Мира и добра',
  'Чтобы проекты сдавались вовремя', 'Тепла и уюта', 'Больше выходных!', 'Ура, Новый год!', ''];
const KINDS = ['red', 'gold', 'blue', 'star', 'bell', 'candy', 'flake', 'heart'];
function bot(i) {
  const id = 'bot' + String(i).padStart(5, '0') + 'x' + Math.random().toString(36).slice(2, 8);
  const name = FIRST[i % FIRST.length] + ' ' + LAST[(i * 7) % LAST.length];
  const power = 0.35 + 0.65 * Math.pow(Math.random(), 0.7);   // насколько активный
  const team = i % 2;
  const ws = new WebSocket(url);
  let st = null, score = 0, round = -1, timer = null, fin = false, k = 0, goAt = 0, tapped = false;
  ws.on('open', () => { connected++; ws.send(JSON.stringify({ t: 'hello', role: 'player', id, name, team })); });
  ws.on('message', (d) => {
    let m; try { m = JSON.parse(d); } catch { return; }      // "n|…" — порог зала, ботам не нужен
    if (m.t === 'rk') { k = m.k; tapped = false; if (Math.random() < 0.08) setTimeout(() => react(-1), 800 + Math.random() * 1500); return; }
    if (m.t === 'go' && m.k === k && !tapped) { const ms = 180 + Math.random() * 350 / power; setTimeout(() => react(Math.round(ms)), ms); return; }
    if (m.t !== 'state') return;
    st = m;
    clearInterval(timer);
    if (m.phase !== 'race') return;
    if (round !== m.round) { round = m.round; score = 0; fin = false; }
    if (m.game === 'tree') {
      if (Math.random() < 0.85) setTimeout(() => ws.readyState === 1 && ws.send(JSON.stringify({ t: 'orn', kind: KINDS[i % KINDS.length], text: WISHES[(i * 3) % WISHES.length] })), 500 + Math.random() * 20000);
      return;
    }
    if (m.game === 'react') return;
    let t = Date.now(), lastSend = 0, burst = 0, pk = 0;
    timer = setInterval(() => {
      const now = Date.now(), dt = (now - t) / 1000; t = now;
      if (Math.random() < 0.04) burst = 1 - burst;                  // вдох / пауза
      const lv = burst ? 0.1 * Math.random() : Math.min(1, power * (0.7 + 0.4 * Math.random()));
      if (m.game === 'snow') { if (!burst && Math.random() < power * 0.13) score++; }
      else if (m.game === 'storm') score = Math.min(150, score + Math.pow(lv, 1.2) * (100 / (st.settings.target * 1.5)) * dt);
      else score = Math.min(100, score + Math.pow(lv, 1.6) * (100 / SENS_T(st)) * dt);
      if (now - lastSend > 250 && !fin) {
        lastSend = now; sent++;
        pk = Math.max(pk, lv * 1.15);
        ws.send('s|' + round + '|' + (Math.round(score * 100) / 100) + '|' + lv.toFixed(2) + '|' + pk.toFixed(2));
        if (score >= 100 && (m.game === 'shout' || m.game === 'note')) fin = true;
      }
    }, 50);
  });
  function react(ms) { if (tapped || ws.readyState !== 1) return; tapped = true; ws.send(JSON.stringify({ t: 'rt', r: st.round, k, ms })); }
  ws.on('close', () => { closed++; clearInterval(timer); });
  ws.on('error', () => {});
}
for (let i = 0; i < N; i++) setTimeout(() => bot(i), (i * 3000) / N);   // все входят за 3 секунды
setInterval(() => console.log(`ботов в сети: ${connected - closed}/${N}, отправлено ${sent}`), 5000);
