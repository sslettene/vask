'use strict';
const assert = require('assert');
const vm = require('vm');
const http = require('http');
const { buildScript } = require('../src/plugscript');
const dev = require('../src/devices');

const isAlert = (c) => /ntfy/.test(c.url) && c.method === 'POST' && JSON.parse(c.body).topic === 'vask-test';
const isStatus = (c) => /ntfy/.test(c.url) && c.method === 'POST' && JSON.parse(c.body).topic === 'vask-test-status';
(async () => {
  const cfg = { ntfyTopic: 'vask-test', ntfyServer: 'https://ntfy.sh', phone: true, hue: true, hueIp: '1.2.3.4', hueKey: 'K',
    hueLights: ['a', 'b'], hueNums: ['3', '5'], hueV1: true, startW: 15, startSec: 30, doneW: 5, doneMin: 3, nag: true, nagMin: 30, maxNags: 2 };
  const code = buildScript(cfg);

  // ---- etterligning av pluggen ----
  let up = 0, watt = 0; const calls = []; let tick = null;
  const lights = { a: { on: true, bri: 40, mirek: 366 }, b: { on: false, bri: 70, xy: { x: 0.3, y: 0.32 } } };
  const sandbox = {
    Shelly: {
      getUptimeMs: () => Date.now(),
      getComponentStatus: (t, id) => t === 'sys' ? { uptime: up } : t === 'pm1' ? { id: 0, apower: watt } : null,
      call: (m, p, cb) => {
        calls.push(p);
        let res = { code: 200, body: '{}' };
        if (/ntfy/.test(p.url) && p.method === 'POST' && JSON.parse(p.body).topic === 'vask-test' && sandbox.failNtfy > 0) { sandbox.failNtfy--; res = { code: 400, body: 'bad' }; }
        if (/ntfy.*json\?poll/.test(p.url)) res = { code: 200, body: sandbox.ackWaiting ? '{"event":"message","message":"ACK-VASK"}\n' : '' };
        const v1 = p.url.match(/\/api\/K\/lights\/(\d+)(\/state)?$/);
        if (v1 && p.method === 'GET') res.body = JSON.stringify({ state: v1[1] === '3' ? { on: true, bri: 100, colormode: 'ct', ct: 366, xy: [0.45, 0.41] } : { on: false, bri: 200, colormode: 'xy', xy: [0.3, 0.3] } });
        const mm = p.url.match(/light\/(\w+)$/);
        if (mm && p.method === 'GET') {
          const l = lights[mm[1]];
          res.body = JSON.stringify({ data: [{ id: mm[1], on: { on: l.on }, dimming: { brightness: l.bri }, color: { xy: l.xy || { x: 0.45, y: 0.41 } }, color_temperature: { mirek: l.mirek || null, mirek_valid: !!l.mirek } }] });
        }
        setImmediate(() => cb(res, 0, ''));
      },
    },
    Timer: { set: (ms, rep, cb) => { if (rep) tick = cb; else setTimeout(cb, 1); return 1; } },
    JSON, Math,
  };
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox);
  const run = async (w, sec) => { watt = w; for (let i = 0; i < sec; i += 5) { up += 5; tick(); } await new Promise((r) => setTimeout(r, 30)); };

  await run(0, 60); await run(35, 40);
  assert.equal(JSON.parse(vm.runInContext('status()', sandbox)).state, 'running');
  await run(2000, 900); await run(3, 120); await run(400, 300); await run(2, 179);
  assert.equal(JSON.parse(vm.runInContext('status()', sandbox)).state, 'running');
  await run(2, 10);
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(JSON.parse(vm.runInContext('status()', sandbox)).state, 'done');
  const pushes = calls.filter(isAlert);
  const statuses = calls.filter(isStatus).map((c) => JSON.parse(c.body).message);
  assert.deepEqual(statuses, ['plug running', 'plug done ' + Math.round(JSON.parse(vm.runInContext('status()', sandbox)).up >= 0 ? statuses[1].split(' ')[2] : 0)]);
  assert.match(statuses[1], /^plug done 2\d$/);
  assert.equal(JSON.parse(pushes[0].body).priority, 4);
  assert.equal(JSON.parse(calls.filter(isStatus)[0].body).priority, 1);
  assert.equal(pushes.length, 1);
  const msg = JSON.parse(pushes[0].body);
  assert.equal(msg.topic, 'vask-test'); assert.equal(msg.title, 'Vasken er ferdig');
  assert.equal(msg.message, 'Husk tøy i maskin');
  assert.ok(/^[\x00-\x7f]*$/.test(pushes[0].body), 'body skal være ren ASCII');
  assert.ok(/^[\x00-\x7f]*$/.test(code), 'programmet skal være ren ASCII');
  assert.equal(JSON.parse(vm.runInContext('status()', sandbox)).phone.ok, true);
  await new Promise((r) => setTimeout(r, 3500));
  const puts = calls.filter((c) => c.method === 'PUT');
  assert.ok(puts.every((c) => /^http:\/\/1\.2\.3\.4\/api\/K\/lights\/\d+\/state$/.test(c.url)), 'rask vei brukt');
  const colors = new Set(puts.slice(0, -2).map((c) => JSON.stringify(JSON.parse(c.body).xy)));
  assert.ok(colors.size >= 5, 'mange farger: ' + colors.size);
  const last3 = JSON.parse(puts.filter((c) => /lights\/3\//.test(c.url)).pop().body);
  assert.deepEqual(last3, { on: true, transitiontime: 4, bri: 100, ct: 366 });
  const last5 = JSON.parse(puts.filter((c) => /lights\/5\//.test(c.url)).pop().body);
  assert.deepEqual(last5, { on: false, transitiontime: 4 });
  // samtidig: hvert fargeskift sendes til begge lampene før noen av dem har svart
  const firstBlink = calls.filter((c) => c.method === 'PUT').slice(0, 2).map((c) => c.url);
  assert.deepEqual(firstBlink.map((u) => u.match(/lights\/(\d+)/)[1]).sort(), ['3', '5']);
  console.log('  festblink:', puts.length - 2, 'fargeskift,', colors.size, 'farger');
  // mas
  await run(1, 30 * 60); await new Promise((r) => setTimeout(r, 3500));
  assert.equal(calls.filter(isAlert).length, 2);
  // «Tatt ut» fra telefonen: pluggen ser det innen ett minutt
  sandbox.ackWaiting = true;
  await run(1, 65); await new Promise((r) => setTimeout(r, 100));
  assert.equal(JSON.parse(vm.runInContext('status()', sandbox)).state, 'idle', 'ack fra telefon');
  assert.equal(calls.filter(isStatus).pop().body.includes('plug idle'), true);
  sandbox.ackWaiting = false;
  assert.equal(vm.runInContext('ack()', sandbox), 'idle');
  await run(1, 60 * 60);
  assert.equal(calls.filter(isAlert).length, 2, 'ingen mas etter kvittering');
  vm.runInContext('testAlert()', sandbox); await new Promise((r) => setTimeout(r, 3500));
  assert.equal(calls.filter(isAlert).length, 3);
  // ntfy feiler to ganger, tredje forsøk går gjennom
  sandbox.failNtfy = 2; const before = calls.filter(isAlert).length;
  vm.runInContext('testAlert()', sandbox); await new Promise((r) => setTimeout(r, 3500));
  assert.equal(calls.filter(isAlert).length - before, 3, 'prøver på nytt');
  const ps = JSON.parse(vm.runInContext('status()', sandbox)).phone;
  assert.equal(ps.ok, true); assert.equal(ps.tries, 3);
  // Maskinen skrus av etter vasken: regnes som tatt ut
  await run(2000, 120); await run(1.5, 200); await new Promise((r) => setTimeout(r, 3500));
  assert.equal(JSON.parse(vm.runInContext('status()', sandbox)).state, 'done');
  await run(0, 10);
  assert.equal(JSON.parse(vm.runInContext('status()', sandbox)).state, 'done', 'ikke for fort');
  await run(0, 10);
  assert.equal(JSON.parse(vm.runInContext('status()', sandbox)).state, 'idle', 'avskrudd maskin = tatt ut');
  // ferdig rett på 0 W uten standby: ingen automatisk kvittering
  await run(2000, 120); await run(0, 300);
  assert.equal(JSON.parse(vm.runInContext('status()', sandbox)).state, 'done', '0 W hele tiden gir ingen kvittering');
  vm.runInContext('ack()', sandbox);
  console.log('OK pluggprogram:', msg.message, '| Hue-kall:', calls.filter((c) => /light/.test(c.url)).length);

  // ---- installering via RPC ----
  const scripts = []; let putCode = '';
  const srv = http.createServer((req, res) => { let b = ''; req.on('data', (c) => b += c); req.on('end', () => {
    const { method, params } = JSON.parse(b); let result = {};
    if (method === 'Script.List') result = { scripts };
    else if (method === 'Script.Create') { scripts.push({ id: 1, name: params.name, running: false, enable: false }); result = { id: 1 }; }
    else if (method === 'Script.PutCode') { putCode = params.append ? putCode + params.code : params.code; result = { len: putCode.length }; }
    else if (method === 'Script.SetConfig') scripts[0].enable = params.config.enable;
    else if (method === 'Script.Start') scripts[0].running = true;
    else if (method === 'Script.Stop') scripts[0].running = false;
    else if (method === 'Script.Eval') result = { result: 'ok' };
    res.end(JSON.stringify({ id: 1, src: 'shelly', result }));
  }); }).listen(0);
  await new Promise((r) => setTimeout(r, 50));
  const ip = `127.0.0.1:${srv.address().port}`;
  const id = await dev.installScript(ip, 'vask', code);
  assert.equal(id, 1); assert.equal(putCode, code); assert.ok(scripts[0].running && scripts[0].enable);
  await dev.installScript(ip, 'vask', code + '\n');
  assert.equal(scripts.length, 1); assert.equal(putCode, code + '\n');
  console.log('OK installering:', code.length, 'tegn lagt inn i', Math.ceil(code.length / 1024), 'biter');
  srv.close(); process.exit(0);
})().catch((e) => { console.error('FEIL', e); process.exit(1); });
