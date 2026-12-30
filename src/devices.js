'use strict';
// Snakker med Shelly pluggen, Hue broen og ntfy.

const http = require('http');
const https = require('https');

// Liten hjelper for HTTP på hjemmenettet. Hue broen har et selvsignert
// sertifikat, så for akkurat den godtar vi det (den står på eget nett).
function request(url, { method = 'GET', body, headers = {}, timeout = 4000, insecure = false } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const lib = u.protocol === 'https:' ? https : http;
    const data = body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body));
    const req = lib.request(u, {
      method,
      timeout,
      rejectUnauthorized: !insecure,
      headers: {
        ...(data !== undefined ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}),
        ...headers,
      },
    }, (res) => {
      let chunks = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { chunks += c; });
      res.on('end', () => {
        let json = null;
        try { json = chunks ? JSON.parse(chunks) : null; } catch (_) { /* ikke JSON */ }
        resolve({ status: res.statusCode, json, text: chunks });
      });
    });
    req.on('timeout', () => req.destroy(new Error('Tidsavbrudd')));
    req.on('error', reject);
    if (data !== undefined) req.write(data);
    req.end();
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- Shelly ----------
// Gen2/Gen3: /rpc/Shelly.GetStatus. Finner første del med "apower" (pm1:0 på Plug PM Gen3).
// Gen1 som reserve: /status -> meters[0].power
async function readShellyPower(ip) {
  try {
    const r = await request(`http://${ip}/rpc/Shelly.GetStatus`);
    if (r.status === 200 && r.json) {
      for (const key of Object.keys(r.json)) {
        const part = r.json[key];
        if (part && typeof part === 'object' && typeof part.apower === 'number') return part.apower;
      }
    }
  } catch (_) { /* prøv Gen1 */ }
  const r1 = await request(`http://${ip}/status`);
  if (r1.status === 200 && r1.json && Array.isArray(r1.json.meters) && r1.json.meters[0]) {
    return r1.json.meters[0].power;
  }
  throw new Error('Fant ikke strømmåling på pluggen');
}

// ---------- Hue (CLIP v2) ----------
async function hueBase(ip) {
  return `https://${ip}`;
}

// Kobler til broen. Returnerer app-nøkkel, eller kaster 'link' hvis knappen ikke er trykket.
async function huePair(ip) {
  const body = { devicetype: 'vask#windows', generateclientkey: true };
  let r;
  try {
    r = await request(`https://${ip}/api`, { method: 'POST', body, insecure: true });
  } catch (_) {
    r = await request(`http://${ip}/api`, { method: 'POST', body });
  }
  const item = Array.isArray(r.json) ? r.json[0] : null;
  if (item && item.success && item.success.username) return item.success.username;
  if (item && item.error && item.error.type === 101) {
    const e = new Error('Trykk på knappen på Hue broen'); e.code = 'link'; throw e;
  }
  throw new Error('Fikk ikke kontakt med Hue broen');
}

async function hueGet(ip, key, path) {
  const r = await request(`${await hueBase(ip)}/clip/v2/resource/${path}`, { headers: { 'hue-application-key': key }, insecure: true });
  if (r.status !== 200 || !r.json) throw new Error(`Hue svarte ${r.status}`);
  return r.json.data || [];
}

async function huePut(ip, key, path, body) {
  const r = await request(`${await hueBase(ip)}/clip/v2/resource/${path}`, { method: 'PUT', body, headers: { 'hue-application-key': key }, insecure: true });
  if (r.status >= 300) throw new Error(`Hue svarte ${r.status}`);
  return r.json;
}

async function hueRooms(ip, key) {
  const rooms = await hueGet(ip, key, 'room');
  return rooms.map((r) => ({ id: r.id, name: (r.metadata && r.metadata.name) || 'Rom' }));
}

// Lys i et rom (eller alle lys hvis roomId er tom)
async function hueLights(ip, key, roomId) {
  const lights = await hueGet(ip, key, 'light');
  if (!roomId) return lights;
  const rooms = await hueGet(ip, key, 'room');
  const room = rooms.find((r) => r.id === roomId);
  if (!room) return lights;
  const ids = new Set((room.children || []).map((c) => c.rid));
  return lights.filter((l) => l.owner && ids.has(l.owner.rid));
}

// Varm oransje i Hue sitt fargerom
const ORANGE = { x: 0.5614, y: 0.4106 };

// Festfarger for blinkingen, valgt fordi de lyser sterkt på Hue-pærer:
// rød, hvit, grønn, rosa, gul, hvit, cyan, oransje (mørk blå og lilla er droppet, de ser svake ut)
const PARTY = [[0.675, 0.322], [0.3227, 0.329], [0.2151, 0.7106], [0.3787, 0.1724], [0.4432, 0.5154], [0.3227, 0.329], [0.17, 0.34], [0.5614, 0.4106]];
const BLINK_MS = 3000;

// Hue broen tåler ca. 10 lampekommandoer i sekundet. Alle lamper skifter samtidig,
// så tiden per fargeskift blir 100 ms ganger antall lamper (minst 150 ms).
function blinkStepMs(lightCount) {
  return Math.max(150, 100 * Math.max(1, lightCount));
}
function blinkSteps(lightCount) {
  return Math.max(3, Math.floor(BLINK_MS / blinkStepMs(lightCount)));
}

// Den raske, lokale veien til broen (v1 over vanlig http). Returnerer lampenumre, eller null.
function v1Number(light) {
  const m = light && light.id_v1 && String(light.id_v1).match(/^\/lights\/(\d+)$/);
  return m ? m[1] : null;
}
async function hueV1Works(ip, key) {
  try {
    const r = await request(`http://${ip}/api/${key}/lights`, { timeout: 3000 });
    return r.status === 200 && r.json && !Array.isArray(r.json) && typeof r.json === 'object';
  } catch (_) { return false; }
}

async function hueBlinkV1(ip, key, nums) {
  const base = `http://${ip}/api/${key}/lights`;
  const saved = {};
  for (const n of nums) {
    try { const r = await request(`${base}/${n}`); saved[n] = r.json && r.json.state; } catch (_) { /* hopp over */ }
  }
  const steps = blinkSteps(nums.length);
  const stepMs = blinkStepMs(nums.length);
  const t0 = Date.now();
  for (let i = 0; i < steps && Date.now() - t0 < BLINK_MS; i++) {
    const s0 = Date.now();
    // Alle lampene får beskjed i samme øyeblikk
    await Promise.all(nums.map((n, j) => {
      const c = PARTY[(i + j * 3) % PARTY.length];
      return request(`${base}/${n}/state`, { method: 'PUT', body: { on: true, bri: 254, xy: c, transitiontime: 0 } }).catch(() => {});
    }));
    await sleep(Math.max(20, stepMs - (Date.now() - s0)));
  }
  await sleep(150);
  for (const n of nums) {
    const st = saved[n];
    if (!st) continue;
    const body = { on: !!st.on, transitiontime: 4 };
    if (st.on) {
      if (typeof st.bri === 'number') body.bri = st.bri;
      if (st.colormode === 'ct' && st.ct) body.ct = st.ct;
      else if (st.xy) body.xy = st.xy;
    }
    await request(`${base}/${n}/state`, { method: 'PUT', body }).catch(() => {});
  }
}

// Blink lysene tre ganger i oransje, og sett dem tilbake slik de var
async function hueBlink(ip, key, roomId) {
  const lights = await hueLights(ip, key, roomId);
  if (!lights.length) throw new Error('Fant ingen Hue lys');
  const nums = lights.map(v1Number).filter(Boolean);
  if (nums.length === lights.length && await hueV1Works(ip, key)) return hueBlinkV1(ip, key, nums);
  return hueBlinkV2(ip, key, lights);
}

// Reserve: den krypterte veien (tregere)
async function hueBlinkV2(ip, key, lights) {
  const saved = lights.map((l) => ({
    id: l.id,
    on: l.on ? l.on.on : false,
    brightness: l.dimming ? l.dimming.brightness : null,
    mirek: l.color_temperature && l.color_temperature.mirek_valid ? l.color_temperature.mirek : null,
    xy: l.color ? l.color.xy : null,
    hasColor: !!l.color,
  }));
  const each = async (fn) => { for (const l of saved) { await fn(l); await sleep(20); } };

  const t0 = Date.now();
  for (let i = 0; i < blinkSteps(saved.length) && Date.now() - t0 < BLINK_MS; i++) {
    let j = 0;
    await each((l) => {
      const c = PARTY[(i + (j++) * 3) % PARTY.length];
      return huePut(ip, key, `light/${l.id}`, {
        on: { on: true }, dimming: { brightness: 100 },
        ...(l.hasColor ? { color: { xy: { x: c[0], y: c[1] } } } : {}),
        dynamics: { duration: 0 },
      });
    });
    await sleep(120);
  }

  // Tilbake til slik det var
  await each((l) => {
    const body = { on: { on: l.on }, dynamics: { duration: 300 } };
    if (l.on) {
      if (l.brightness !== null) body.dimming = { brightness: l.brightness };
      if (l.mirek !== null) body.color_temperature = { mirek: l.mirek };
      else if (l.xy) body.color = { xy: l.xy };
    }
    return huePut(ip, key, `light/${l.id}`, body);
  });
}

// ---------- ntfy (telefon og klokke) ----------
async function sendPhone(server, topic, title, message, { priority = 4, tags = ['basket'] } = {}) {
  const base = (server || 'https://ntfy.sh').replace(/\/+$/, '');
  const r = await request(`${base}/`, { method: 'POST', body: { topic, title, message, priority, tags }, timeout: 8000 });
  if (r.status >= 300) throw new Error(`ntfy svarte ${r.status}`);
}

// Stille statusmelding til telefonsiden (egen kanal, laveste prioritet, gir ingen varsel)
async function sendStatus(server, topic, obj) {
  const base = (server || 'https://ntfy.sh').replace(/\/+$/, '');
  const r = await request(`${base}/`, { method: 'POST', body: { topic: `${topic}-status`, message: JSON.stringify(obj), priority: 1 }, timeout: 8000 });
  if (r.status >= 300) throw new Error(`ntfy svarte ${r.status}`);
}

// Har noen trykket «tatt ut» på telefonen etter tidspunktet since (ms)?
async function ackSince(server, topic, sinceMs) {
  const base = (server || 'https://ntfy.sh').replace(/\/+$/, '');
  const r = await request(`${base}/${topic}-status/json?poll=1&since=${Math.floor(sinceMs / 1000)}`, { timeout: 8000 });
  if (r.status !== 200) return false;
  return r.text.split('\n').some((line) => { try { const m = JSON.parse(line); return m.message === 'ACK-VASK' && m.time * 1000 >= sinceMs; } catch (_) { return false; } });
}

// Er dette varselet alt sendt til telefonen etter tidspunktet since (ms)? Hindrer doble varsler
// når både pluggen, Pi-en og PC-en kan sende.
async function alertSince(server, topic, title, sinceMs) {
  const base = (server || 'https://ntfy.sh').replace(/\/+$/, '');
  const r = await request(`${base}/${topic}/json?poll=1&since=${Math.floor(sinceMs / 1000)}`, { timeout: 8000 });
  if (r.status !== 200) return false;
  return r.text.split('\n').some((line) => { try { const m = JSON.parse(line); return m.event === 'message' && m.title === title && m.time * 1000 >= sinceMs; } catch (_) { return false; } });
}

// Send en lenke til telefonen som et varsel man kan trykke på
async function sendLink(server, topic, title, message, url) {
  const base = (server || 'https://ntfy.sh').replace(/\/+$/, '');
  const r = await request(`${base}/`, { method: 'POST', body: { topic, title, message, click: url, priority: 3, tags: ['iphone'] }, timeout: 8000 });
  if (r.status >= 300) throw new Error(`ntfy svarte ${r.status}`);
}

module.exports = { alertSince, sendStatus, ackSince, sendLink, request, readShellyPower, huePair, hueRooms, hueLights, hueBlink, hueBlinkV1, hueV1Works, v1Number, blinkSteps, blinkStepMs, PARTY, sendPhone, sleep };

// ---------- Program på pluggen (Shelly script) ----------
async function shellyRpc(ip, method, params = {}) {
  const r = await request(`http://${ip}/rpc`, { method: 'POST', body: { id: 1, method, params }, timeout: 8000 });
  if (!r.json) throw new Error(`Pluggen svarte ${r.status}`);
  if (r.json.error) { const e = new Error(r.json.error.message || 'Feil fra pluggen'); e.code = r.json.error.code; throw e; }
  return r.json.result;
}

// Legger inn (eller oppdaterer) programmet og starter det. Returnerer script-id.
async function installScript(ip, name, code) {
  const list = await shellyRpc(ip, 'Script.List');
  let s = (list.scripts || []).find((x) => x.name === name);
  let id;
  if (s) {
    id = s.id;
    if (s.running) await shellyRpc(ip, 'Script.Stop', { id });
  } else {
    id = (await shellyRpc(ip, 'Script.Create', { name })).id;
  }
  const CHUNK = 1024;
  for (let i = 0; i < code.length; i += CHUNK) {
    await shellyRpc(ip, 'Script.PutCode', { id, code: code.slice(i, i + CHUNK), append: i > 0 });
  }
  await shellyRpc(ip, 'Script.SetConfig', { id, config: { enable: true } }); // start ved oppstart
  await shellyRpc(ip, 'Script.Start', { id });
  return id;
}

async function scriptEval(ip, id, code) {
  const r = await shellyRpc(ip, 'Script.Eval', { id, code });
  return r && r.result;
}

async function scriptRunning(ip, name) {
  const list = await shellyRpc(ip, 'Script.List');
  const s = (list.scripts || []).find((x) => x.name === name);
  return s ? { id: s.id, running: !!s.running } : null;
}

// Lite notat som blir liggende på pluggen. Pi-en skriver adressen sin der, så PC-en finner den.
async function plugNoteSet(ip, key, value) { await shellyRpc(ip, 'KVS.Set', { key, value }); }
async function plugNoteGet(ip, key) {
  try { const r = await shellyRpc(ip, 'KVS.Get', { key }); return r && typeof r.value === 'string' ? r.value : null; } catch (_) { return null; }
}

// Leser programmet som ligger på pluggen, bit for bit
async function readScript(ip, name) {
  const list = await shellyRpc(ip, 'Script.List');
  const s = (list.scripts || []).find((x) => x.name === name);
  if (!s) return null;
  let code = '';
  for (let i = 0; i < 200; i++) {
    const r = await shellyRpc(ip, 'Script.GetCode', { id: s.id, offset: code.length, len: 1024 });
    code += r.data || '';
    if (!r.data || !r.left) return code;
  }
  throw new Error('Programmet på pluggen er for stort');
}

module.exports.readScript = readScript;
module.exports.plugNoteSet = plugNoteSet;
module.exports.plugNoteGet = plugNoteGet;
module.exports.shellyRpc = shellyRpc;
module.exports.installScript = installScript;
module.exports.scriptEval = scriptEval;
module.exports.scriptRunning = scriptRunning;
