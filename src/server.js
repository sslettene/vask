'use strict';
// Vask på Raspberry Pi: samme hjerne som PC-appen, men uten skjerm.
// Startes av systemd (se pi/install.sh) og viser en liten side på hjemmenettet.

const fs = require('fs');
const http = require('http');
const net = require('net');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');
const { Core, SHARED_KEYS, randomTopic } = require('./core');
const dev = require('./devices');
const { NOTE_KEY, proof } = require('./link');
const { COMMON, OTHER, SPINS } = require('./programs');

const VERSION = require('../package.json').version;
const MAX_BODY = 30 * 1024 * 1024; // hele historikken med strømkurver

const same = (a, b) => {
  const h = (x) => crypto.createHash('sha256').update(String(x)).digest();
  return !!a && !!b && crypto.timingSafeEqual(h(a), h(b));
};

// Bare adresser på hjemmenettet. Hindrer at en fremmed nettside lurer nettleseren til å styre Pi-en.
function homeHost(host) {
  const name = String(host || '').replace(/:\d+$/, '').toLowerCase();
  return name === 'localhost' || net.isIPv4(name) || /^[a-z0-9-]+(\.local|\.lan|\.home)?$/.test(name);
}

// Kommer besøket fra hjemmenettet? Internett og Tailscale (100.x) slipper ikke inn, siden det ikke er innlogging.
function fromHome(address) {
  const ip = String(address || '').replace(/^::ffff:/, '');
  return net.isIPv4(ip) && /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const parts = []; let size = 0;
    req.on('data', (c) => { size += c.length; if (size > MAX_BODY) { reject(new Error('For stor')); req.destroy(); } else parts.push(c); });
    req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(parts).toString('utf8') || '{}')); } catch (_) { reject(new Error('Ikke gyldig JSON')); } });
    req.on('error', reject);
  });
}

// Dashbordet er det samme skjermbildet som i PC-appen (renderer/). web.js lar det snakke med Pi-en.
function loadPages() {
  const dir = path.join(__dirname, 'renderer');
  const types = { '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.woff2': 'font/woff2' };
  const html = fs.readFileSync(path.join(dir, 'index.html'), 'utf8').replace('<script src="app.js">', '<script src="web.js"></script>\n<script src="app.js">');
  const out = { '/': { type: 'text/html; charset=utf-8', body: Buffer.from(html) } };
  for (const f of ['app.js', 'style.css', ...fs.readdirSync(path.join(dir, 'fonts')).map((x) => `fonts/${x}`)]) out[`/${f}`] = { type: types[path.extname(f)], body: fs.readFileSync(path.join(dir, f)) };
  out['/web.js'] = { type: types['.js'], body: fs.readFileSync(path.join(__dirname, 'pi', 'web.js')) };
  return out;
}

// En historikkfil fra PC-en. Tar bare med det vi kjenner, så en rar fil ikke ødelegger noe.
function cleanHistory(list) {
  if (!Array.isArray(list)) throw new Error('Dette er ikke en historikkfil fra Vask');
  const num = (x) => Number.isFinite(x) && x >= 0;
  return list.filter((w) => w && ['startedAt', 'finishedAt', 'durationMin', 'energyWh'].every((k) => num(w[k])) && w.finishedAt > w.startedAt).slice(0, 2000).map((w) => {
    const o = { startedAt: w.startedAt, finishedAt: w.finishedAt, durationMin: w.durationMin, energyWh: w.energyWh, nightWh: num(w.nightWh) ? w.nightWh : 0 };
    for (const k of ['program', 'spin', 'guess']) o[k] = typeof w[k] === 'string' ? w[k].slice(0, 40) : null;
    if (Array.isArray(w.profile)) o.profile = w.profile.slice(0, 1440).map((x) => (num(x) ? x : 0));
    if (w.cost && ['power', 'grid', 'water', 'soap', 'liters', 'total'].every((k) => num(w.cost[k]))) o.cost = w.cost;
    if (w.uncertain) o.uncertain = true;
    return o;
  });
}

// Hvilken adresse har Pi-en på nettet der pluggen står?
function myAddress(shellyIp) {
  return new Promise((resolve) => {
    const [host, port] = String(shellyIp).split(':');
    const c = net.connect({ host, port: Number(port) || 80, timeout: 4000 });
    const end = (v) => { c.destroy(); resolve(v); };
    c.on('connect', () => end(c.localAddress));
    c.on('timeout', () => end(null));
    c.on('error', () => end(null));
  });
}

class PiServer {
  constructor({ dataDir, port = 8787, shellyIp, homeName = null, log = console.log, coreOptions = {} }) {
    this.log = log;
    this.port = port;
    this.homeName = homeName;
    this.core = new Core(dataDir, { ...coreOptions, role: 'pi' });
    if (shellyIp && !this.ready) this.core.settings.shellyIp = shellyIp;
    this.core.on('log', (m) => this.log(m));
    this.pages = loadPages();
    this.updater = null;
    this.server = http.createServer((req, res) => this.handle(req, res).catch((e) => this.send(res, 400, { error: e.message })));
    this.noteTimer = null;
  }
  get paired() { return !!this.core.settings.piKey; }
  get ready() { return !!this.core.settings.ntfyTopic && (this.paired || !!this.core.settings._standalone); }

  async start() {
    await new Promise((resolve, reject) => { this.server.once('error', reject); this.server.listen(this.port, '0.0.0.0', resolve); });
    this.port = this.server.address().port;
    await this.announce();
    this.noteTimer = setInterval(() => this.announce(), 10 * 60000);
    if (this.ready) this.core.start();
    this.log(this.ready ? 'Vask følger med på vaskemaskinen' : 'Venter på å bli satt opp. Åpne ' + (this.core.pageUrl || `http://<adressen til Pi-en>:${this.port}/`) + ' i nettleseren');
  }
  stop() { clearInterval(this.noteTimer); if (this.homeName) this.homeName.stop(); this.core.stop(); this.server.close(); this.server.closeAllConnections(); }

  // Skriv adressen vår på pluggen, men bare når den er endret (sparer minnet på pluggen)
  async announce() {
    const ip = this.core.settings.shellyIp;
    const mine = await myAddress(ip);
    if (!mine) return;
    const address = mine.replace(/^::ffff:/, '');
    if (this.homeName) this.homeName.update(address);
    const url = `http://${address}:${this.port}`;
    this.core.pageUrl = `${url}/`;
    try { if (await dev.plugNoteGet(ip, NOTE_KEY) !== url) await dev.plugNoteSet(ip, NOTE_KEY, url); }
    catch (e) { this.log('Fikk ikke skrevet adressen på pluggen: ' + e.message); }
  }

  send(res, status, obj) {
    if (res.headersSent) return;
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(obj));
  }

  // Det dashbordet i nettleseren får se. Nøkkelen til Hue og koblingen til PC-en sendes aldri ut.
  dashState() {
    const s = this.core.getState();
    return { ...s, web: true, ready: this.ready, version: VERSION, update: this.updateState(),
      settings: { ...this.publicSettings(), hueKey: s.settings.hueKey ? 'satt' : '', pc: false } };
  }
  publicSettings() { return Object.fromEntries(SHARED_KEYS.map((k) => [k, this.core.settings[k]])); }
  updateState() {
    const u = this.updater;
    if (!u) return { status: 'idle', current: VERSION };
    return { status: u.ready ? 'waiting' : u.error ? 'error' : u.checkedAt ? 'uptodate' : 'idle', current: VERSION, latest: u.ready || null, error: u.error, checkedAt: u.checkedAt };
  }

  // Innstillinger endret i nettleseren
  saveFromWeb(patch) {
    const p = {};
    for (const [k, v] of Object.entries(patch || {})) if (SHARED_KEYS.includes(k) && !['hueKey', 'ntfyTopic', 'ntfyServer'].includes(k) && String(v) !== String(this.core.settings[k])) p[k] = v;
    for (const k of ['hueIp', 'shellyIp']) if (p[k] !== undefined && !/^[a-z0-9.-]+$/i.test(String(p[k]).trim())) throw new Error('Adressen ser ikke riktig ut');
    // Hue-nøkkelen gis bare til broen den hører til. Ny adresse krever et nytt trykk på knappen.
    if (p.hueIp !== undefined) p.hueKey = '';
    if (Object.keys(p).length) this.core.updateSettings(p);
    if (p.shellyIp) this.announce();
  }

  async setup({ from, topic }) {
    const core = this.core;
    let note = '';
    if (this.ready) throw new Error('Vask er alt satt opp');
    if (from === 'plug') note = await core.importFromPlug();
    else if (from === 'new') {
      const t = String(topic || '').trim() || randomTopic();
      if (!/^[A-Za-z0-9_-]{6,64}$/.test(t)) throw new Error('Koden kan bare ha bokstaver, tall og strek');
      core.updateSettings({ ntfyTopic: t });
    } else throw new Error('Ukjent valg');
    core.settings._standalone = true;
    core.saveSettings();
    core.start();
    this.log('Vask er satt opp fra nettleseren');
    return { ok: true, note };
  }

  // Knappene i dashbordet
  async action({ what }) {
    const c = this.core;
    const can = { 'hue-pair': () => c.pairHue(), 'hue-rooms': () => c.hueRooms(), 'test-blink': () => c.testBlink(), 'test-phone': () => c.testPhone(),
      'test-plug': () => c.testPlug(), 'send-link': () => c.sendPhoneLink(), 'plug-status': () => c.plugStatus(),
      'update-check': async () => { if (this.updater) await this.updater.check(); return this.updateState(); } };
    if (!Object.hasOwn(can, what)) throw new Error('Ukjent knapp');
    return can[what]();
  }

  async handle(req, res) {
    const proxied = req.headers['x-forwarded-for'] || req.headers.forwarded; // sendt videre fra et annet sted
    if (!homeHost(req.headers.host) || !fromHome(req.socket.remoteAddress) || proxied) return this.send(res, 403, { error: 'Bare på hjemmenettet' });
    const u = new URL(req.url, 'http://pi');
    const core = this.core;
    const known = this.paired && same(req.headers['x-vask-key'], core.settings.piKey);

    if (req.method === 'GET') {
      if (Object.hasOwn(this.pages, u.pathname)) {
        const f = this.pages[u.pathname];
        res.writeHead(200, { 'Content-Type': f.type, 'Cache-Control': 'no-cache', 'X-Frame-Options': 'DENY', 'X-Content-Type-Options': 'nosniff' });
        return res.end(f.body);
      }
      if (u.pathname === '/api/hello') {
        const n = u.searchParams.get('n');
        return this.send(res, 200, { app: 'vask', version: VERSION, paired: this.paired, ready: this.ready, online: core.monitor.online, proof: this.paired && n ? proof(core.settings.piKey, n) : undefined });
      }
      if (u.pathname === '/api/dash') return this.send(res, 200, this.dashState());
      if (u.pathname === '/api/setup') {
        const c = this.ready ? null : await core.findOnPlug().catch(() => null);
        return this.send(res, 200, { ready: this.ready, online: !!await myAddress(core.settings.shellyIp), shellyIp: core.settings.shellyIp, found: c ? { hue: !!c.hueKey, phone: !!c.phone } : null });
      }
      if (u.pathname === '/api/sync') {
        if (!known) return this.send(res, 401, { error: 'Feil nøkkel' });
        return this.send(res, 200, core.syncState(Number(u.searchParams.get('since')) || 0, u.searchParams.get('rev') || ''));
      }
      return this.send(res, 404, { error: 'Finnes ikke' });
    }

    if (req.method !== 'POST') return this.send(res, 405, { error: 'Ikke støttet' });
    // Nettlesere spør om lov før de sender JSON til en annen side, og det svarer vi aldri ja til
    if (!/^application\/json/i.test(req.headers['content-type'] || '')) return this.send(res, 415, { error: 'Må være JSON' });
    const b = await readBody(req);

    if (u.pathname === '/api/pair') {
      if (this.paired) return this.send(res, 409, { error: 'Pi-en er alt koblet til en PC' });
      if (!/^[0-9a-f]{48}$/.test(b.key || '') || !b.settings || !b.settings.ntfyTopic) return this.send(res, 400, { error: 'Mangler innstillinger' });
      const had = this.ready;
      if (!had) core.adoptSettings(b.settings, { force: true });
      else if (!core.settings.hueKey && typeof b.settings.hueKey === 'string' && b.settings.hueKey) core.updateSettings({ hueIp: b.settings.hueIp, hueKey: b.settings.hueKey, hueRoom: b.settings.hueRoom });
      core.settings.piKey = b.key;
      core.settings._standalone = true;
      core.saveSettings();
      core.takeOver({ wash: b.wash, history: b.history });
      if (!had) core.start();
      this.announce();
      this.log(`Koblet til PC-en, ${core.history.length} vasker i historikken`);
      return this.send(res, 200, { ok: true, settings: had ? core.sharedSettings() : undefined });
    }
    // Alt dette kan alle på hjemmenettet bruke, så dere slipper innlogging
    if (u.pathname === '/api/setup') return this.send(res, 200, await this.setup(b));
    if (u.pathname === '/api/plug-address' && !this.ready) { this.saveFromWeb({ shellyIp: b.shellyIp }); await this.announce(); return this.send(res, 200, { ok: true }); }
    if (!this.ready) return this.send(res, 409, { error: 'Vask er ikke satt opp ennå' });
    if (u.pathname === '/api/web-settings') { this.saveFromWeb(b.patch); return this.send(res, 200, { ok: true }); }
    if (u.pathname === '/api/do') return this.send(res, 200, await this.action(b));
    if (u.pathname === '/api/history') {
      const before = core.history.length;
      core.mergeHistory(cleanHistory(b.history));
      core.emitState();
      return this.send(res, 200, { ok: true, added: core.history.length - before });
    }
    if (u.pathname === '/api/program') {
      const names = [...COMMON, ...OTHER].map((p) => p[0]);
      if (b.program && !names.includes(b.program)) return this.send(res, 400, { error: 'Ukjent program' });
      if (b.spin && !SPINS.includes(b.spin)) return this.send(res, 400, { error: 'Ukjent sentrifugering' });
      core.setProgram(b.program, b.spin);
      return this.send(res, 200, { ok: true });
    }
    if (u.pathname === '/api/ack') { core.acknowledge(); return this.send(res, 200, { ok: true }); }

    // Resten er bare for PC-en
    if (!known) return this.send(res, 401, { error: 'Feil nøkkel' });
    if (u.pathname === '/api/handover' || u.pathname === '/api/settings') {
      if (core.adoptSettings(b.settings)) core.scheduleSync();
      if (u.pathname === '/api/handover') core.takeOver({ wash: b.wash, history: b.history });
      return this.send(res, 200, { ok: true });
    }
    if (u.pathname === '/api/sync-plug') return this.send(res, 200, await core.syncScript(true));
    if (u.pathname === '/api/unpair') {
      core.settings._standalone = true; // Pi-en fortsetter alene
      core.settings.piKey = '';
      core.saveSettings();
      this.log('Koblet fra PC-en');
      return this.send(res, 200, { ok: true });
    }
    return this.send(res, 404, { error: 'Finnes ikke' });
  }
}

// En Pi har ikke egen klokke. Etter strømbrudd må den hente tiden fra nettet før vi måler noe.
function clockReady() {
  return new Promise((resolve) => execFile('timedatectl', ['show', '-p', 'NTPSynchronized', '--value'], (e, out) => resolve(!!e || out.trim() === 'yes')));
}

async function main() {
  const dataDir = process.env.VASK_DATA || '/var/lib/vask';
  for (let i = 0; i < 60 && !await clockReady(); i++) await dev.sleep(5000); // høyst 5 minutter
  const { HomeName } = require('./pi/name');
  const homeName = new HomeName({ name: process.env.VASK_NAME || 'vaskemaskin.local' });
  const srv = new PiServer({ homeName, dataDir, port: Number(process.env.VASK_PORT) || 8787, shellyIp: process.env.VASK_SHELLY });
  await srv.start();
  const { PiUpdater } = require('./pi/update');
  srv.updater = new PiUpdater({ appDir: process.env.VASK_APP, version: VERSION, idle: () => srv.core.monitor.state === 'idle', log: srv.log, restart: () => { srv.stop(); process.exit(0); } });
  srv.updater.start();
  for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => { if (srv.ready && srv.core.monitor.state !== 'idle') srv.core.saveWash(); srv.stop(); process.exit(0); });
}

module.exports = { PiServer, homeHost, fromHome, main };
if (require.main === module) main().catch((e) => { console.error(e); process.exit(1); });
