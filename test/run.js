'use strict';
const assert = require('assert');
const http = require('http');
const https = require('https');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { WashMonitor } = require('../src/monitor');
const { Core } = require('../src/core');

(async () => {
  // ---------- 1. Tilstandsmaskin med realistisk Miele-kurve ----------
  const S = { startW: 15, startSec: 30, doneW: 5, doneMin: 3, nag: true, nagMin: 30, maxNags: 2 };
  const m = new WashMonitor(S);
  const ev = [];
  m.on('change', (e) => ev.push(e));
  let t = 0;
  const run = (w, sec) => { for (let i = 0; i < sec; i += 5) { m.sample(w, t); t += 5000; } };
  { // avskrudd maskin etter vasken = tatt ut
    const m2 = new WashMonitor(S); let t2 = 0; const ev = [];
    m2.on('change', (e) => ev.push(e.type));
    const r2 = (w, sec) => { for (let i = 0; i < sec; i += 5) { m2.sample(w, t2); t2 += 5000; } };
    r2(2000, 120); r2(1.5, 300);
    assert.equal(m2.state, 'done');
    r2(0, 10); assert.equal(m2.state, 'done');
    r2(0, 10); assert.equal(m2.state, 'idle');
    assert.ok(ev.includes('acknowledged'));
    console.log('OK avskrudd maskin regnes som tatt ut');
  }
  run(0, 300);                 // står stille
  run(1.5, 60);                // dør åpnet, display på
  assert.equal(m.state, 'idle');
  run(35, 20);                 // kort blipp, under 30 sek
  run(0, 10);
  assert.equal(m.state, 'idle', 'kort blipp skal ikke starte vask');
  run(35, 120);                // fyller vann
  assert.equal(m.state, 'running');
  run(2100, 900);              // varmer
  for (let k = 0; k < 20; k++) { run(3, 45); run(150, 40); } // vasker med pauser
  run(3, 150);                 // lang pause, 2,5 min
  assert.equal(m.state, 'running', 'pause under 3 min skal ikke avslutte');
  run(400, 300);               // sentrifugering
  run(2, 175);
  assert.equal(m.state, 'running');
  run(2, 10);
  assert.equal(m.state, 'done', 'ferdig etter 3 min stille');
  const fin = ev.find((e) => e.type === 'finished');
  assert.ok(fin.wash.durationMin > 40 && fin.wash.durationMin < 70, `varighet ${fin.wash.durationMin}`);
  assert.ok(fin.wash.energyWh > 500, `energi ${fin.wash.energyWh}`);
  run(null, 60);               // pluggen borte en stund
  run(1, 30 * 60);
  assert.equal(ev.filter((e) => e.type === 'nag').length, 1, 'én påminnelse etter 30 min');
  run(1, 120 * 60);
  assert.equal(ev.filter((e) => e.type === 'nag').length, 2, 'maks to påminnelser');
  run(35, 40);                 // ny vask uten å kvittere
  assert.equal(m.state, 'running');
  console.log('OK tilstandsmaskin:', fin.wash);

  // ---------- 2. Hele kjernen mot falske enheter ----------
  let shellyW = 0;
  const shelly = http.createServer((req, res) => {
    if (req.url === '/rpc/Shelly.GetStatus') {
      res.end(JSON.stringify({ sys: {}, 'pm1:0': { id: 0, voltage: 233.9, current: 0, apower: shellyW, aenergy: { total: 1 } } }));
    } else { res.statusCode = 404; res.end(); }
  }).listen(0);
  let pairTries = 0; const puts = []; let lightsState = {
    a: { on: true, bri: 40, mirek: 366 }, b: { on: false, bri: 80, xy: { x: 0.3, y: 0.3 } }, c: { on: true, bri: 60, mirek: 300 },
  };
  const hue = https.createServer({ key: fs.readFileSync(path.join(__dirname, 'key.pem')), cert: fs.readFileSync(path.join(__dirname, 'cert.pem')) }, (req, res) => {
    let body = ''; req.on('data', (c) => body += c); req.on('end', () => {
      if (req.url === '/api' && req.method === 'POST') {
        pairTries++;
        return res.end(JSON.stringify(pairTries < 2 ? [{ error: { type: 101, description: 'link button not pressed' } }] : [{ success: { username: 'KEY123', clientkey: 'x' } }]));
      }
      if (req.headers['hue-application-key'] !== 'KEY123') { res.statusCode = 403; return res.end(); }
      if (req.url === '/clip/v2/resource/room') return res.end(JSON.stringify({ data: [{ id: 'room1', metadata: { name: 'Stue' }, children: [{ rid: 'dev-a', rtype: 'device' }, { rid: 'dev-b', rtype: 'device' }] }] }));
      if (req.url === '/clip/v2/resource/light') return res.end(JSON.stringify({ data: Object.entries(lightsState).map(([id, l]) => ({
        id, id_v1: '/lights/' + ({ a: 1, b: 2, c: 3 })[id], owner: { rid: 'dev-' + id, rtype: 'device' }, on: { on: l.on }, dimming: { brightness: l.bri },
        color: { xy: l.xy || { x: 0.45, y: 0.41 } }, color_temperature: { mirek: l.mirek || null, mirek_valid: !!l.mirek },
      })) }));
      const mm = req.url.match(/^\/clip\/v2\/resource\/light\/(\w+)$/);
      if (mm && req.method === 'PUT') { puts.push({ id: mm[1], body: JSON.parse(body) }); return res.end(JSON.stringify({ data: [{ rid: mm[1] }], errors: [] })); }
      res.statusCode = 404; res.end();
    });
  }).listen(0);
  const v1puts = [];
  const hueHttp = http.createServer((req, res) => { let body = ''; req.on('data', (c) => body += c); req.on('end', () => {
    const m = req.url.match(/^\/api\/KEY123\/lights(?:\/(\d+))?(\/state)?$/);
    if (!m) { res.statusCode = 404; return res.end(); }
    if (!m[1]) return res.end(JSON.stringify({ 1: {}, 2: {}, 3: {} }));
    if (req.method === 'GET') { const l = lightsState[{ 1: 'a', 2: 'b', 3: 'c' }[m[1]]]; return res.end(JSON.stringify({ state: { on: l.on, bri: Math.round(l.bri * 2.54), colormode: l.mirek ? 'ct' : 'xy', ct: l.mirek, xy: l.xy ? [l.xy.x, l.xy.y] : [0.4, 0.4] } })); }
    v1puts.push({ n: m[1], body: JSON.parse(body), t: Date.now() }); res.end('[]');
  }); }).listen(0);
  const pushes = [];
  const statuses = []; let ackWaiting = false;
  const ntfy = http.createServer((req, res) => { let b = ''; req.setEncoding('utf8'); req.on('data', (c) => b += c); req.on('end', () => {
    if (req.method === 'GET') return res.end(ackWaiting ? JSON.stringify({ event: 'message', time: Math.floor(Date.now() / 1000) + 10 ** 6, message: 'ACK-VASK' }) + '\n' : '');
    const m = JSON.parse(b);
    if (m.topic.endsWith('-status')) statuses.push(JSON.parse(m.message)); else pushes.push(m);
    res.end('{}');
  }); }).listen(0);
  await new Promise((r) => setTimeout(r, 100));

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vask-'));
  let clock = 1_000_000;
  const pcNotes = [];
  const core = new Core(dir, { notifyPc: (a, b) => pcNotes.push([a, b]), now: () => clock });
  assert.match(core.settings.ntfyTopic, /^vask-[a-z0-9]{10}$/);
  core.updateSettings({ shellyIp: `127.0.0.1:${shelly.address().port}`, hueIp: `127.0.0.1:${hue.address().port}`, ntfyServer: `http://127.0.0.1:${ntfy.address().port}` });

  const pair = await core.pairHue(10000);
  assert.ok(pair.ok, 'Hue kobling'); assert.equal(core.settings.hueKey, 'KEY123'); assert.equal(pairTries, 2);
  const rooms = await core.hueRooms();
  assert.deepEqual(rooms.rooms, [{ id: 'room1', name: 'Stue' }]);
  core.updateSettings({ hueRoom: 'room1' });

  core.stopped = false;
  const step = async (w, sec) => { shellyW = w; for (let i = 0; i < sec; i += 5) { await core.poll(); core.timers.clearTimeout(core.pollTimer); clock += 5000; } };
  await step(35, 60); assert.equal(core.getState().state, 'running');
  await step(2000, 300); await step(400, 120);
  await step(1, 185);
  assert.equal(core.getState().state, 'done');
  await new Promise((r) => setTimeout(r, 6000)); // la blinkingen bli ferdig
  assert.equal(pcNotes.length, 1); assert.equal(pcNotes[0][0], 'Vasken er ferdig');
  assert.equal(pushes.length, 1); assert.equal(pushes[0].topic, core.settings.ntfyTopic);
  assert.equal(pushes[0].message, 'Husk tøy i maskin');
  // Bare lys i Stue (a og b), ikke c
  assert.ok(puts.every((p) => p.id !== 'c'), 'lys utenfor rommet skal ikke blinke');
  const lastA = puts.filter((p) => p.id === 'a').pop().body, lastB = puts.filter((p) => p.id === 'b').pop().body;
  assert.deepEqual(lastA.on, { on: true }); assert.equal(lastA.dimming.brightness, 40); assert.equal(lastA.color_temperature.mirek, 366);
  assert.deepEqual(lastB.on, { on: false });
  assert.equal(puts.filter((p) => p.id === 'a' && p.body.color && p.body.color.xy.x > 0.5).length, 3, 'tre oransje blink');
  const st = core.getState();
  assert.equal(st.history.length, 1); assert.equal(st.graph.length, 240);
  const c = st.history[0].cost;
  assert.ok(c.power > 0 && c.grid > 0 && c.water > 0 && c.soap === 3, 'kostnad delt opp');
  assert.equal(c.total, Math.round((c.power + c.grid + c.water + c.soap) * 100) / 100);
  assert.equal(st.stats.month.count, 1); assert.ok(st.stats.avg.kr > 3);
  assert.ok(statuses.some((x) => x.state === 'running' && x.startedAt), 'status: går');
  const doneStatus = statuses.find((x) => x.state === 'done');
  assert.ok(doneStatus && doneStatus.dur > 0 && doneStatus.kr > 0, 'status: ferdig med tid og pris');
  // «Tatt ut» fra telefonen
  ackWaiting = true; clock += 31000; shellyW = 1;
  await core.poll(); core.timers.clearTimeout(core.pollTimer);
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(core.getState().state, 'idle', 'ack fra telefon');
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(statuses[statuses.length - 1].state, 'idle');
  ackWaiting = false;
  assert.match(core.getState().phoneLink, /^https:\/\/sslettene\.github\.io\/vask\/#vask-/);

  // Plugg borte
  shelly.close(); await new Promise((r) => setTimeout(r, 50));
  await core.poll(); core.timers.clearTimeout(core.pollTimer);
  assert.equal(core.getState().online, false);
  // Lagring overlever omstart
  const core2 = new Core(dir, { now: () => clock });
  assert.equal(core2.history.length, 1); assert.equal(core2.settings.hueKey, 'KEY123');
  // Rask vei (v1 over http) på PC-siden
  const dev = require('../src/devices');
  const hip = `127.0.0.1:${hueHttp.address().port}`;
  assert.equal(await dev.hueV1Works(hip, 'KEY123'), true);
  const t0 = Date.now();
  await dev.hueBlinkV1(hip, 'KEY123', ['1', '2']);
  const took = Date.now() - t0;
  const party = v1puts.slice(0, -2);
  assert.ok(new Set(party.map((p) => JSON.stringify(p.body.xy))).size >= 5, 'mange farger');
  assert.ok(party[party.length - 1].t - party[0].t <= 3000, 'blinking maks 3 sek');
  assert.deepEqual(v1puts[v1puts.length - 2].body, { on: true, transitiontime: 4, bri: 102, ct: 366 });
  assert.deepEqual(v1puts[v1puts.length - 1].body, { on: false, transitiontime: 4 });
  console.log('OK rask blink på PC:', party.length, 'fargeskift på', party[party.length - 1].t - party[0].t, 'ms, totalt', took, 'ms');
  hueHttp.close();
  console.log('OK kjerne: hue-blink', puts.length, 'kommandoer, ntfy:', pushes[0].title, '|', pushes[0].message);
  hue.close(); ntfy.close();
  process.exit(0);
})().catch((e) => { console.error('FEIL', e); process.exit(1); });
