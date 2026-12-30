'use strict';
// Vask på Raspberry Pi: samme hjerne som PC-appen, men uten skjerm.
// Startes av systemd (se pi/install.sh) og viser en liten side på hjemmenettet.

const fs = require('fs');
const http = require('http');
const net = require('net');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');
const { Core } = require('./core');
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

function readBody(req) {
  return new Promise((resolve, reject) => {
    const parts = []; let size = 0;
    req.on('data', (c) => { size += c.length; if (size > MAX_BODY) { reject(new Error('For stor')); req.destroy(); } else parts.push(c); });
    req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(parts).toString('utf8') || '{}')); } catch (_) { reject(new Error('Ikke gyldig JSON')); } });
    req.on('error', reject);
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
  constructor({ dataDir, port = 8787, shellyIp, log = console.log, coreOptions = {} }) {
    this.log = log;
    this.port = port;
    this.core = new Core(dataDir, { ...coreOptions, role: 'pi' });
    if (shellyIp && !this.paired) this.core.settings.shellyIp = shellyIp;
    this.core.on('log', (m) => this.log(m));
    this.page = fs.readFileSync(path.join(__dirname, 'pi', 'index.html'));
    this.server = http.createServer((req, res) => this.handle(req, res).catch((e) => this.send(res, 400, { error: e.message })));
    this.noteTimer = null;
  }
  get paired() { return !!this.core.settings.piKey; }

  async start() {
    await new Promise((resolve, reject) => { this.server.once('error', reject); this.server.listen(this.port, resolve); });
    this.port = this.server.address().port;
    await this.announce();
    this.noteTimer = setInterval(() => this.announce(), 10 * 60000);
    if (this.paired) this.core.start();
    this.log(this.paired ? 'Vask følger med på vaskemaskinen' : 'Venter på å bli koblet til fra PC-en (tannhjulet → Raspberry Pi)');
  }
  stop() { clearInterval(this.noteTimer); this.core.stop(); this.server.close(); this.server.closeAllConnections(); }

  // Skriv adressen vår på pluggen, men bare når den er endret (sparer minnet på pluggen)
  async announce() {
    const ip = this.core.settings.shellyIp;
    const mine = await myAddress(ip);
    if (!mine) return;
    const url = `http://${mine.replace(/^::ffff:/, '')}:${this.port}`;
    this.core.pageUrl = `${url}/`;
    try { if (await dev.plugNoteGet(ip, NOTE_KEY) !== url) await dev.plugNoteSet(ip, NOTE_KEY, url); }
    catch (e) { this.log('Fikk ikke skrevet adressen på pluggen: ' + e.message); }
  }

  send(res, status, obj) {
    if (res.headersSent) return;
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(obj));
  }

  // Det siden på hjemmenettet får se. Ingen koder eller nøkler her.
  publicState() {
    const s = this.core.getState();
    return {
      paired: this.paired, version: VERSION, now: s.now, state: s.state, online: s.online, power: s.power,
      startedAt: s.startedAt, finishedAt: s.finishedAt, estimate: s.estimate, program: s.program, spin: s.spin,
      programs: s.programs, spins: SPINS, lastProgram: s.lastProgram, stats: { month: s.stats.month, avg: s.stats.avg },
      history: s.history.slice(0, 3).map((w) => ({ finishedAt: w.finishedAt, durationMin: w.durationMin, program: w.program || w.guess || null, kr: w.cost.total })),
    };
  }

  async handle(req, res) {
    if (!homeHost(req.headers.host)) return this.send(res, 403, { error: 'Bare på hjemmenettet' });
    const u = new URL(req.url, 'http://pi');
    const core = this.core;
    const known = this.paired && same(req.headers['x-vask-key'], core.settings.piKey);

    if (req.method === 'GET') {
      if (u.pathname === '/') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache', 'X-Frame-Options': 'DENY' });
        return res.end(this.page);
      }
      if (u.pathname === '/api/hello') {
        const n = u.searchParams.get('n');
        return this.send(res, 200, { app: 'vask', version: VERSION, paired: this.paired, online: core.monitor.online, proof: this.paired && n ? proof(core.settings.piKey, n) : undefined });
      }
      if (u.pathname === '/api/status') return this.send(res, 200, this.publicState());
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
      core.adoptSettings(b.settings, { force: true });
      core.settings.piKey = b.key;
      core.saveSettings();
      core.takeOver({ wash: b.wash, history: b.history });
      core.start();
      this.announce();
      this.log(`Koblet til PC-en, ${core.history.length} vasker i historikken`);
      return this.send(res, 200, { ok: true });
    }
    if (!this.paired) return this.send(res, 409, { error: 'Pi-en er ikke koblet til en PC ennå' });

    // Disse kan alle på hjemmenettet bruke, så dere slipper innlogging på telefonen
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
      core.stop();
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
  const srv = new PiServer({ dataDir, port: Number(process.env.VASK_PORT) || 8787, shellyIp: process.env.VASK_SHELLY });
  await srv.start();
  const { PiUpdater } = require('./pi/update');
  new PiUpdater({ appDir: process.env.VASK_APP, version: VERSION, idle: () => srv.core.monitor.state === 'idle', log: srv.log, restart: () => { srv.stop(); process.exit(0); } }).start();
  for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => { if (srv.paired && srv.core.monitor.state !== 'idle') srv.core.saveWash(); srv.stop(); process.exit(0); });
}

module.exports = { PiServer, homeHost, main };
if (require.main === module) main().catch((e) => { console.error(e); process.exit(1); });
