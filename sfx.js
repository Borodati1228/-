// kg-version: 9
// Звуки игры, синтезируются прямо в браузере (без звуковых файлов):
// писк отсчёта 3-2-1, гонг на старте, колокольчик на каждого призёра, фанфары победителю.
// Подключается на экране ТВ и на пульте; играет та страница, которую выбрали в настройках «Звук».
'use strict';
window.SFX = (() => {
  const AC = window.AudioContext || window.webkitAudioContext;
  let ac = null, out = null, noise = null;
  let enabled = () => false;
  let phase = null, fin = 0, winners = 3, cdTimers = [];

  function ensure() {
    if (ac || !AC) return ac;
    try {
      ac = new AC();
      const comp = ac.createDynamicsCompressor();
      comp.threshold.value = -14; comp.ratio.value = 4;
      out = ac.createGain(); out.gain.value = 0.9;
      out.connect(comp); comp.connect(ac.destination);
      const len = ac.sampleRate * 1.5;
      noise = ac.createBuffer(1, len, ac.sampleRate);
      const d = noise.getChannelData(0);
      for (let i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;
    } catch (e) { ac = null; }
    return ac;
  }
  function unlock() { if (ensure() && ac.state !== 'running') ac.resume().catch(() => {}); }
  function ready() { return !!ac && ac.state === 'running'; }

  function env(g, t, a, peak, decay) {
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(peak, t + a);
    g.gain.exponentialRampToValueAtTime(0.0001, t + a + decay);
  }
  function tone(type, freq, t, a, peak, decay, dest) {
    const o = ac.createOscillator(), g = ac.createGain();
    o.type = type; o.frequency.setValueAtTime(freq, t);
    env(g, t, a, peak, decay);
    o.connect(g); g.connect(dest || out);
    o.start(t); o.stop(t + a + decay + 0.05);
    return o;
  }
  function hiss(t, dur, peak, ftype, ffreq, q) {
    const s = ac.createBufferSource(), f = ac.createBiquadFilter(), g = ac.createGain();
    s.buffer = noise; f.type = ftype; f.frequency.value = ffreq; f.Q.value = q || 1;
    env(g, t, 0.003, peak, dur);
    s.connect(f); f.connect(g); g.connect(out);
    s.start(t); s.stop(t + dur + 0.05);
  }

  // писк отсчёта: последний (1) — повыше
  function beep(t, last) {
    tone('triangle', last ? 990 : 660, t, 0.005, 1.0, last ? 0.4 : 0.22);
    tone('sine', last ? 1980 : 1320, t, 0.005, 0.25, 0.12);
  }
  // гонг: негармонические обертоны с долгим затуханием + удар колотушки
  function gong(t) {
    const f0 = 92;
    [[1, 0.3, 5], [1.52, 0.17, 3.6], [2.04, 0.18, 3.2], [2.77, 0.13, 2.6], [3.62, 0.1, 2],
     [4.95, 0.07, 1.5], [6.31, 0.05, 1.1], [8.1, 0.035, 0.8]].forEach(([r, v, d]) => {
      const o = tone('sine', f0 * r, t, 0.006, v, d);
      o.frequency.exponentialRampToValueAtTime(f0 * r * 0.985, t + d);
    });
    tone('sine', 55, t, 0.004, 0.35, 0.35);
    hiss(t, 0.18, 0.3, 'bandpass', 1400, 0.8);
  }
  // колокольчик для каждого финишировавшего призёра
  function ding(t, k) {
    const f = [1568, 1760, 1976, 2093, 2349][k % 5];
    [[1, 0.7, 1.3], [2.76, 0.2, 0.6], [5.4, 0.1, 0.3]].forEach(([r, v, d]) => tone('sine', f * r, t, 0.002, v, d));
  }
  // медный «голос» для фанфар: две расстроенные пилы через открывающийся фильтр
  function brass(midi, t, dur, vol) {
    const fr = 440 * Math.pow(2, (midi - 69) / 12);
    const g = ac.createGain(), lp = ac.createBiquadFilter();
    lp.type = 'lowpass'; lp.Q.value = 2;
    lp.frequency.setValueAtTime(500, t);
    lp.frequency.exponentialRampToValueAtTime(3200, t + 0.06);
    lp.frequency.exponentialRampToValueAtTime(1700, t + Math.max(0.12, dur));
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(vol, t + 0.035);
    g.gain.setValueAtTime(vol * 0.8, t + Math.max(0.05, dur - 0.06));
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur + 0.12);
    lp.connect(g); g.connect(out);
    for (const det of [-7, 7]) {
      const o = ac.createOscillator();
      o.type = 'sawtooth'; o.frequency.value = fr; o.detune.value = det;
      if (dur > 0.5) {
        const lfo = ac.createOscillator(), lg = ac.createGain();
        lfo.frequency.value = 5.5; lg.gain.value = 9;
        lfo.connect(lg); lg.connect(o.detune);
        lfo.start(t + 0.25); lfo.stop(t + dur + 0.2);
      }
      o.connect(lp); o.start(t); o.stop(t + dur + 0.2);
    }
  }
  function fanfare(t) {
    // фанфары: восходящее арпеджио и долгий мажорный аккорд + бубенцы
    [[0, 67, 0.13], [0.16, 72, 0.13], [0.32, 76, 0.13], [0.48, 79, 0.36], [0.9, 76, 0.13], [1.06, 79, 1.5]]
      .forEach(([dt, m, d]) => brass(m, t + dt, d, 0.16));
    [60, 64, 72].forEach((m) => brass(m, t + 1.06, 1.5, 0.08));
    for (let i = 0; i < 16; i++) hiss(t + 1.06 + i * 0.11, 0.07, i % 2 ? 0.05 : 0.09, 'highpass', 7000, 0.7);
    tone('sine', 98, t + 1.06, 0.01, 0.4, 1.2);
  }

  // эталонная нота для «Держи ноту»: мягкий тон 2 секунды, сразу в двух октавах
  function noteTone(t, pc) {
    const f = 261.6256 * Math.pow(2, pc / 12);
    for (const [mul, v] of [[1, 0.3], [0.5, 0.18], [2, 0.05]]) {
      const o = ac.createOscillator(), g = ac.createGain();
      o.type = 'triangle'; o.frequency.value = f * mul;
      g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(v, t + 0.06);
      g.gain.setValueAtTime(v, t + 1.7); g.gain.exponentialRampToValueAtTime(0.0001, t + 2.3);
      o.connect(g); g.connect(out); o.start(t); o.stop(t + 2.4);
    }
  }
  let chimeAt = 0;
  function chime() {                         // новая игрушка на ёлке
    if (!ac || performance.now() - chimeAt < 250) return;
    chimeAt = performance.now();
    play((t) => { const f = [2093, 2349, 2637, 3136][Math.floor(Math.random() * 4)]; tone('sine', f, t, 0.002, 0.18, 0.9); tone('sine', f * 2.76, t, 0.002, 0.05, 0.3); });
  }

  function clearCd() { cdTimers.forEach(clearTimeout); cdTimers = []; }
  function play(fn, ...a) { if (enabled() && ready()) try { fn(ac.currentTime + 0.03, ...a); } catch (e) {} }

  // страница передаёт сюда все сообщения сервера; звуки — только при смене фаз, а не при подключении
  let game = 'shout';
  function handle(m) {
    if (m.t === 'state') {
      winners = (m.settings && m.settings.winners) || winners;
      game = m.game || 'shout';
      const prev = phase;
      phase = m.phase;
      if (prev === null || prev === m.phase) return;
      if (m.phase === 'countdown') {
        clearCd(); fin = 0;
        if (game === 'note') play(noteTone, m.note);
        const cd = m.cd || 3000;
        for (let k = 3; k >= 1; k--) {
          const at = cd - k * 1000;
          if (at >= -150) cdTimers.push(setTimeout(() => play(beep, k === 1), Math.max(0, at)));
        }
      } else clearCd();
      if (m.phase === 'race' && prev === 'countdown') { if (game === 'note') play(noteTone, m.note); else play(gong); }
      if (m.phase === 'race' && game === 'tree' && prev !== 'countdown') play(ding, 0);
      if (m.phase === 'results' && prev === 'race') play(fanfare);
    } else if (m.t === 'sc' && phase === 'race' && (game === 'shout' || game === 'note')) {
      if (m.fin > fin) { if (fin < winners) play(ding, fin); fin = m.fin; }
    }
  }
  function setEnabled(fn) { enabled = fn; }
  function test() { unlock(); setTimeout(() => { if (ready()) fanfare(ac.currentTime + 0.05); }, 120); }

  ensure();      // если браузер разрешает звук без щелчка — он сразу включится
  return { unlock, ready, handle, setEnabled, test, chime };
})();
