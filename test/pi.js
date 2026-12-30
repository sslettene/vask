'use strict';
// Pi og PC samtidig, mot falsk plugg og falsk ntfy. Klokken er falsk, så timer går på sekunder.
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { Core } = require('../src/core');
const { PiLink, cleanAddress } = require('../src/link');
const { PiServer, homeHost, fromHome } = require('../src/server');
const { buildScript } = require('../src/plugscript');
const { HomeName } = require('../src/pi/name');
const { PiUpdater } = require('../src/pi/update');
const { choose } = require('../src/pi/run');
const dev = require('../src/devices');

const listen = (fn) => new Promise((r) => { const s = http.createServer((q, a) => { let b = ''; q.on('data', (c) => { b += c; }); q.on('end', () => fn(q, b, a)); }).listen(0, '127.0.0.1', () => r(s)); });
const at = (s) => `127.0.0.1:${s.address().port}`;
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'vask-pi-'));
const rest = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  let clock = Date.now();
  const now = () => clock;

  // ---- falsk plugg, med notater (KVS) og et program som svarer på status() ----
  const plug = { w: 0, notes: {}, script: null, installs: 0, state: 'idle', phone: null, acks: 0, noteWrites: 0, dead: false };
  const plugSrv = await listen((q, b, a) => {
    if (plug.dead) return q.socket.destroy();
    if (q.url === '/rpc/Shelly.GetStatus') return a.end(JSON.stringify({ 'pm1:0': { apower: plug.w } }));
    if (q.method !== 'POST') { a.statusCode = 404; return a.end(); }
    const { method, params: p } = JSON.parse(b); let result = {}, error;
    if (method === 'KVS.Get') { if (plug.notes[p.key] === undefined) error = { code: -105, message: 'not found' }; else result = { value: plug.notes[p.key] }; }
    if (method === 'KVS.Set') { plug.notes[p.key] = p.value; plug.noteWrites++; }
    if (method === 'Script.List') result = { scripts: plug.script ? [{ id: 1, name: 'vask', running: plug.script.running }] : [] };
    if (method === 'Script.Create') { plug.script = { code: '', running: false }; result = { id: 1 }; }
    if (method === 'Script.PutCode') plug.script.code = p.append ? plug.script.code + p.code : p.code;
    if (method === 'Script.GetCode') { const len = Math.min(p.len || 1024, 700); result = { data: plug.script.code.slice(p.offset, p.offset + len), left: Math.max(0, plug.script.code.length - p.offset - len) }; }
    if (method === 'Script.Stop') plug.script.running = false;
    if (method === 'Script.Start') { plug.script.running = true; plug.installs++; plug.state = 'idle'; }
    if (method === 'Script.Eval') {
      if (p.code === 'ack()') { plug.acks++; plug.state = 'idle'; }
      const m = plug.script.code.match(/"v":(\d+).*"h":"(\w+)"/);
      result = { result: JSON.stringify({ v: Number(m[1]), h: m[2], state: plug.state, up: 100000, phone: plug.phone }) };
    }
    a.end(JSON.stringify(error ? { error } : { result }));
  });

  // ---- falsk ntfy som husker det som er sendt ----
  const msgs = [];
  const ntfy = await listen((q, b, a) => {
    if (q.method === 'POST') { const m = JSON.parse(b); msgs.push({ event: 'message', time: Math.floor(clock / 1000), ...m }); return a.end('{}'); }
    const topic = q.url.split('/')[1], since = Number(new URL(q.url, 'http://x').searchParams.get('since'));
    a.end(msgs.filter((m) => m.topic === topic && m.time >= since).map((m) => JSON.stringify(m)).join('\n'));
  });
  const alerts = () => msgs.filter((m) => m.topic === 'vask-felles');
  const statuses = () => msgs.filter((m) => m.topic === 'vask-felles-status').map((m) => JSON.parse(m.message));

  // Ventetider i kjernen (2 min osv.) styres for hånd
  const waiting = [];
  const timers = {
    setTimeout: (f, ms) => { const t = { f, at: clock + ms }; waiting.push(t); return t; },
    clearTimeout: (t) => { const i = waiting.indexOf(t); if (i >= 0) waiting.splice(i, 1); },
  };

  // ---- PC med innstillinger og historikk fra før ----
  const old = { startedAt: clock - 90000000, finishedAt: clock - 86400000, durationMin: 60, energyWh: 700, nightWh: 0, program: 'Kulørt 40', profile: [10, 2000, 2000, 2000, 300, 300] };
  const pcDir = tmp(), piDir = tmp(), pcNotes = [];
  fs.writeFileSync(path.join(pcDir, 'history.json'), JSON.stringify([old]));
  const pc = new Core(pcDir, { now, timers, notifyPc: (t) => pcNotes.push(t) });
  pc.updateSettings({ shellyIp: at(plugSrv), ntfyServer: `http://${at(ntfy)}`, ntfyTopic: 'vask-felles', hue: false, hueKey: 'HEMMELIG' });
  const link = new PiLink(pc);

  // ---- Pi ----
  const quiet = () => {};
  const makePi = () => new PiServer({ dataDir: piDir, port: 0, shellyIp: at(plugSrv), log: quiet, coreOptions: { now, timers } });
  let pi = makePi();
  await pi.start();
  assert.equal(pi.core.settings.ntfyTopic, '', 'Pi-en finner ikke på et eget emne');
  assert.equal(pi.core.stopped, true, 'måler ikke før den er koblet til');
  const base = () => `http://127.0.0.1:${pi.port}`;
  assert.equal(plug.notes['vask-pi'], base(), 'adressen står på pluggen');
  await pi.announce(); assert.equal(plug.noteWrites, 1, 'skriver ikke adressen på nytt uten grunn');

  // Ett skritt = 5 sekunder: begge måler, og ventetider som er ute kjøres
  let pcOn = true, piOn = true;
  const step = async (w, sec) => {
    plug.w = w;
    for (let i = 0; i < sec; i += 5) {
      if (piOn) await pi.core.poll();
      if (pcOn) { await link.sync(); await pc.poll(); }
      clock += 5000;
      // poll() bestiller neste måling selv, men her styrer vi takten
      const loops = [pi.core.pollTimer, pc.pollTimer, link.timer];
      for (const t of waiting.filter((x) => x.at <= clock)) { waiting.splice(waiting.indexOf(t), 1); if (!loops.includes(t)) t.f(); }
    }
    await rest(60);
  };

  // ---- sammenkobling: appen finner Pi-en selv og flytter alt ----
  const paired = await link.pair('');
  assert.deepEqual(paired, { ok: true, url: base() });
  assert.equal(pi.core.settings.ntfyTopic, 'vask-felles'); assert.equal(pi.core.settings.hueKey, 'HEMMELIG');
  assert.equal(pi.core.history.length, 1); assert.equal(pi.core.history[0].program, 'Kulørt 40');
  assert.equal((await dev.request(`${base()}/api/pair`, { method: 'POST', body: { key: 'a'.repeat(48), settings: { ntfyTopic: 'x' } } })).status, 409, 'kan ikke tas over av andre');
  pc.stopped = false; link.stopped = false; pi.core.stopped = false;
  await step(0, 20);
  assert.equal(pc.follower, true); assert.equal(pc.getState().pi.status, 'ok');
  assert.equal(plug.installs, 1, 'bare Pi-en legger inn pluggprogrammet');
  console.log('OK sammenkobling: innstillinger og historikk flyttet');

  // ---- sikkerhet ----
  const pub = (await dev.request(`${base()}/api/dash`)).text;
  assert.ok(!/HEMMELIG/.test(pub) && !pub.includes(pc.settings.piKey), 'ingen hemmeligheter på siden');
  assert.equal((await dev.request(`${base()}/api/sync`)).status, 401);
  assert.equal((await dev.request(`${base()}/api/settings`, { method: 'POST', body: { settings: { doneW: 99 } } })).status, 401);
  assert.equal((await dev.request(`${base()}/api/ack`, { method: 'POST', body: '{}', headers: { 'Content-Type': 'text/plain' } })).status, 415);
  assert.equal((await dev.request(`${base()}/api/dash`, { headers: { Host: 'ond.example.com' } })).status, 403);
  assert.equal((await dev.request(`${base()}/api/dash`, { headers: { 'X-Forwarded-For': '8.8.8.8' } })).status, 403, 'videresendt utenfra');
  for (const ip of ['192.168.87.20', '::ffff:192.168.87.20', '10.0.0.4', '172.20.1.1', '127.0.0.1']) assert.ok(fromHome(ip), ip);
  for (const ip of ['100.69.88.101', '8.8.8.8', '172.32.0.1', '2a01::1', '', '192.168.1.1.evil']) assert.ok(!fromHome(ip), ip);
  assert.ok(!homeHost('rasberrybot.tail1234.ts.net'));
  assert.ok(homeHost('rasberrybot.local:8787') && homeHost('192.168.87.5') && !homeHost('vask.example.com'));
  assert.equal(cleanAddress('rasberrybot.local'), 'http://rasberrybot.local:8787'); assert.equal(cleanAddress('ftp://x'), '');
  console.log('OK sikkerhet');

  // ---- en vask med begge på: ett varsel fra pluggen, ingen ekstra ----
  await step(2000, 120); plug.state = 'running';
  assert.equal(pi.core.monitor.state, 'running'); assert.equal(pc.monitor.state, 'running');
  assert.equal((await dev.request(`${base()}/api/program`, { method: 'POST', body: { program: 'Express 40' } })).status, 200);
  await rest(60);
  assert.equal(statuses().pop().program, 'Express 40', 'telefonsiden får vite det med en gang');
  assert.equal(statuses().pop().estTotal, 32);
  await step(2000, 10);
  assert.equal(pc.getState().program, 'Express 40', 'valgt på telefon, synlig på PC');
  await pc.setProgram('Kulørt 60', '900');
  assert.equal(pi.core.curProgram, 'Kulørt 60', 'valgt på PC, brukt av Pi'); assert.equal(pc.curSpin, '900');
  // nye innstillinger midt i vasken: pluggen får dem først når vasken er ferdig
  pc.updateSettings({ nagMin: 25 }); await rest(100);
  assert.equal(pi.core.settings.nagMin, 25);
  await step(500, 900);
  assert.equal(plug.installs, 1, 'pluggprogrammet byttes ikke midt i en vask'); assert.equal(pi.core.scriptPending, true);
  plug.phone = { ok: true, at: 99990 }; // pluggen fikk sendt
  await step(1, 190); plug.state = 'done';
  assert.equal(pi.core.monitor.state, 'done'); assert.equal(pc.monitor.state, 'done');
  await step(1, 400);
  assert.equal(alerts().length, 0, 'ingen ekstra varsler når pluggen har sendt');
  assert.deepEqual(pcNotes, ['Vasken er ferdig'], 'ett Windows-varsel');
  assert.ok(statuses().every((s) => s.src === 'pi'), 'bare Pi-en sender status'); assert.equal(statuses().pop().url, `${base()}/`);
  assert.equal(pi.core.history.length, 2); assert.equal(pc.history.length, 2); assert.equal(pc.history[0].program, 'Kulørt 60');
  await pc.acknowledge();
  assert.equal(pi.core.monitor.state, 'idle'); assert.equal(pc.monitor.state, 'idle'); assert.equal(plug.state, 'idle');
  await step(1, 700);
  assert.equal(plug.installs, 2, 'byttet etter vasken');
  console.log('OK begge på: ingen doble varsler');

  // ---- pluggen får ikke sendt: nøyaktig ett varsel ----
  plug.phone = null;
  await step(2000, 600); await step(1, 190);
  await step(1, 400);
  assert.equal(alerts().length, 1, `ett reservevarsel, fikk ${alerts().length}`);
  await pc.acknowledge(); pcNotes.length = 0;
  console.log('OK pluggen feiler: ett reservevarsel');

  // ---- Pi-en faller ut midt i en vask, PC-en tar over, og Pi-en kommer tilbake ----
  await step(2000, 300);
  const started = pi.core.monitor.startedAt;
  pi.core.saveWash(); pi.stop(); piOn = false;
  await step(2000, 40); assert.equal(pc.follower, true, 'tar ikke over for et lite hikk');
  await step(2000, 60); assert.equal(pc.follower, false, 'PC-en tar over'); assert.equal(pc.getState().pi.status, 'down');
  await step(2000, 300);
  assert.equal(pc.monitor.startedAt, started, 'samme vask'); assert.equal(plug.installs, 2, 'samme program, ingen ny innlegging');
  assert.equal(statuses().pop().src, 'pc');
  await step(1, 190); await step(1, 400);
  assert.equal(pc.monitor.state, 'done'); assert.equal(alerts().length, 2); assert.equal(pcNotes.length, 1);
  await pc.acknowledge();
  pi = makePi(); // ny port, som om ruteren ga den en ny adresse
  assert.equal(pi.core.monitor.state, 'running', 'Pi-en husker vasken som gikk');
  await pi.start(); piOn = true;
  await step(1, 60);
  assert.equal(pc.follower, true, 'PC-en fant Pi-en igjen'); assert.equal(pc.settings.piUrl, base());
  assert.equal(pi.core.monitor.state, 'idle', 'Pi-en vet at vasken er ferdig');
  await step(1, 700);
  assert.equal(pi.core.history.length, 4); assert.equal(pc.history.length, 4);
  assert.equal(alerts().length, 2, 'ikke varsel på nytt når Pi-en er tilbake');
  console.log('OK Pi borte og tilbake');

  // ---- begge tror de er alene (nettet mellom dem er borte): fortsatt ett varsel ----
  link.call = () => Promise.reject(new Error('brudd')); link.check = link.call;
  await step(2000, 600); assert.equal(pc.follower, false);
  await step(1, 190); await step(1, 500);
  assert.equal(pc.monitor.state, 'done'); assert.equal(pi.core.monitor.state, 'done');
  assert.equal(alerts().length, 3, `ett varsel ved brudd, fikk ${alerts().length - 2}`);
  delete link.call; delete link.check;
  pi.core.acknowledge();
  await step(1, 40);
  assert.equal(pc.follower, true); assert.equal(pc.monitor.state, 'idle', 'allerede kvittert på Pi-en');
  assert.equal(pi.core.history.length, 5, 'samme vask telles bare én gang');
  console.log('OK brudd mellom Pi og PC');

  // ---- frakobling ----
  assert.deepEqual(await link.unpair(), { ok: true, told: true });
  assert.equal(pc.follower, false); assert.equal(pi.paired, false);
  assert.equal(pi.core.stopped, false, 'Pi-en fortsetter alene');
  // PC-en er på uten å være koblet til: holder seg unna pluggen og telefonsiden
  assert.equal(link.status().status, 'nearby');
  const before = { installs: plug.installs, msgs: msgs.length };
  pc.updateSettings({ nagMin: 40 }); await pc.syncScript(); pc.postStatus(); await rest(60);
  assert.deepEqual({ installs: plug.installs, msgs: msgs.length }, before, 'PC-en skriver ikke over Pi-en');
  // kobles til igjen: Pi-ens innstillinger gjelder
  assert.equal((await link.pair('')).ok, true);
  assert.equal(pi.core.settings.nagMin, 25); assert.equal(pc.settings.nagMin, 25);
  await link.unpair();
  pi.stop(); pc.stop();
  console.log('OK frakobling: Pi-en fortsetter alene');

  // ---- bare Pi, uten PC: oppsettet hentes fra pluggen ----
  const rooms = { R1: ['a', 'b'], R2: ['c'] };
  const bridge = { hueLights: dev.hueLights, hueRooms: dev.hueRooms };
  dev.hueRooms = async () => [{ id: 'R2', name: 'Bad' }, { id: 'R1', name: 'Stue' }];
  dev.hueLights = async (_ip, _k, room) => (room ? rooms[room] : ['a', 'b', 'c']).map((id) => ({ id, id_v1: `/lights/${id === 'a' ? 1 : 2}` }));
  plug.script.code = buildScript({ ntfyTopic: 'vask-felles', ntfyServer: `http://${at(ntfy)}`, phone: true, hue: true, hueIp: '127.0.0.1:1', hueKey: 'HEMMELIG', hueLights: ['a', 'b'], hueNums: ['1', '2'], startW: 15, startSec: 30, doneW: 4, doneMin: 3, nag: true, nagMin: 15, maxNags: 1 });
  plug.w = 0; plug.state = 'idle';
  const solo = new PiServer({ dataDir: tmp(), port: 0, shellyIp: at(plugSrv), log: quiet, coreOptions: { now } });
  await solo.start();
  const web = (p, body) => dev.request(`http://127.0.0.1:${solo.port}${p}`, body ? { method: 'POST', body } : {});
  assert.equal(solo.core.stopped, true);
  assert.equal((await web('/api/web-settings', { patch: { nagMin: 5 } })).status, 409, 'ingenting virker før oppsettet');
  const seen = await web('/api/setup');
  assert.deepEqual(seen.json.found, { hue: true, phone: true }); assert.ok(!/HEMMELIG|vask-felles/.test(seen.text));
  assert.equal((await web('/api/setup', { from: 'plug' })).json.ok, true);
  const S = solo.core.settings;
  assert.deepEqual([S.ntfyTopic, S.hueKey, S.hueRoom, S.doneW, solo.core.stopped], ['vask-felles', 'HEMMELIG', 'R1', 4, false]);
  assert.notEqual(solo.core.hueStatus, 'notpaired', 'Hue-nøkkelen fulgte med fra pluggen');
  assert.equal((await web('/api/setup', { from: 'new' })).status, 400, 'kan ikke settes opp to ganger');
  // dashbordet
  for (const p of ['/', '/app.js', '/web.js', '/style.css', '/fonts/inter-latin-400-normal.woff2']) assert.equal((await web(p)).status, 200, p);
  assert.ok((await web('/')).text.includes('web.js')); assert.equal((await web('/../core.js')).status, 404);
  await web('/api/web-settings', { patch: { nagMin: '20', hueKey: 'x', ntfyTopic: 'x', piKey: 'x', hueIp: '127.0.0.1:1' } });
  assert.deepEqual([S.nagMin, S.hueKey, S.ntfyTopic, S.piKey], [20, 'HEMMELIG', 'vask-felles', ''], 'koder kan ikke endres fra nettleseren');
  assert.equal((await web('/api/web-settings', { patch: { hueIp: 'http://x/y' } })).status, 400);
  await web('/api/web-settings', { patch: { hueIp: '10.0.0.9' } }); assert.equal(S.hueKey, '', 'nøkkelen sendes ikke til en ny adresse');
  assert.equal((await web('/api/do', { what: 'constructor' })).status, 400);
  assert.equal((await web('/api/history', { history: [old, { startedAt: 'x' }, { ...old, startedAt: 5, finishedAt: 9, cost: { total: 'x' } }] })).json.added, 2);
  assert.equal((await web('/api/history', { history: [old] })).json.added, 0);
  assert.ok((await web('/api/dash')).json.stats.all.count === 2);
  Object.assign(dev, bridge); solo.stop();
  console.log('OK bare Pi: oppsett fra pluggen og dashbord');

  // ---- navnet på hjemmenettet ----
  const nameDir = tmp(), fake = path.join(nameDir, 'publiser'), said = [];
  fs.writeFileSync(fake, `#!/bin/sh\necho "$@" >> ${nameDir}/logg\nexec sleep 30\n`, { mode: 0o755 });
  const nm = new HomeName({ name: 'vaskemaskin.local', command: fake, log: quiet });
  nm.update('192.168.87.179'); await rest(150); nm.update('192.168.87.179'); await rest(50);
  nm.update('192.168.87.180'); await rest(150); nm.stop(); await rest(50);
  assert.equal(fs.readFileSync(path.join(nameDir, 'logg'), 'utf8'), '-a -R vaskemaskin.local 192.168.87.179\n-a -R vaskemaskin.local 192.168.87.180\n');
  const none = new HomeName({ name: 'x.local', command: path.join(nameDir, 'finnes-ikke'), log: (m) => said.push(m) });
  none.update('1.2.3.4'); await rest(80); none.update('1.2.3.4'); await rest(80);
  assert.equal(said.length, 1, 'mangler avahi, sies det fra én gang og Vask går videre');
  console.log('OK navn på hjemmenettet');

  // ---- oppdatering på Pi-en ----
  const pack = (files) => { // lager en liten asar
    const tree = { files: {} }; let off = 0; const parts = [];
    for (const [name, text] of Object.entries(files)) {
      const bits = name.split('/'); let n = tree;
      for (const d of bits.slice(0, -1)) n = n.files[d] = n.files[d] || { files: {} };
      const data = Buffer.from(text); n.files[bits[bits.length - 1]] = { size: data.length, offset: String(off) }; off += data.length; parts.push(data);
    }
    const json = Buffer.from(JSON.stringify(tree)), pad = (4 - json.length % 4) % 4, h = Buffer.alloc(16);
    h.writeUInt32LE(4, 0); h.writeUInt32LE(8 + json.length + pad, 4); h.writeUInt32LE(4 + json.length + pad, 8); h.writeUInt32LE(json.length, 12);
    return Buffer.concat([h, json, Buffer.alloc(pad), ...parts]);
  };
  const asar = pack({ 'src/server.js': '// ny', 'src/renderer/index.html': 'æøå', 'package.json': '{}', 'renderer/app.js': 'x' });
  let sha = 'feil';
  const gh = await listen((q, _b, a) => a.end(q.url.startsWith('/latest') ? JSON.stringify({ version: '9.0.0', asarUrl: `http://${at(gh)}/app`, sha256: sha }) : asar));
  const appDir = tmp(); let idle = false, restarts = 0;
  const cur = () => JSON.parse(fs.readFileSync(path.join(appDir, 'current.json'), 'utf8'));
  fs.writeFileSync(path.join(appDir, 'current.json'), JSON.stringify({ version: '1.9.0', prev: null, ok: true, tries: 0 }));
  const up = () => new PiUpdater({ appDir, version: '1.9.0', idle: () => idle, restart: () => restarts++, log: quiet, manifestUrl: `http://${at(gh)}/latest.json` });
  let u = up(); await u.check(); assert.equal(u.ready, false, 'feil sjekksum avvises');
  sha = crypto.createHash('sha256').update(asar).digest('hex');
  await u.check(); assert.equal(u.ready, '9.0.0'); assert.equal(restarts, 0, 'venter mens vasken går');
  idle = true; u.apply(); assert.equal(restarts, 1); assert.equal(cur().version, '9.0.0');
  assert.equal(fs.readFileSync(path.join(appDir, '9.0.0/src/renderer/index.html'), 'utf8'), 'æøå'); assert.ok(!fs.existsSync(path.join(appDir, '9.0.0/renderer')));
  const log = console.log; console.log = quiet;
  for (let i = 0; i < 3; i++) assert.equal(choose(appDir), path.join(appDir, '9.0.0'));
  assert.equal(choose(appDir), path.join(appDir, '1.9.0'), 'går tilbake når den nye ikke starter');
  console.log = log;
  u = up(); await u.check(); assert.equal(u.ready, false, 'prøver ikke den ødelagte versjonen igjen');
  console.log('OK oppdatering på Pi-en');
  process.exit(0);
})().catch((e) => { console.error('FEIL', e); process.exit(1); });
