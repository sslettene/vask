'use strict';
// Oppdaterer appen selv fra GitHub (sslettene/vask, mappen update/).
// Bare selve appkoden (app.asar, noen få MB) lastes ned. Når appen startes på nytt,
// bytter et lite Windows-skript ut filen og starter Vask igjen.

const { app, net } = require('electron');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const EventEmitter = require('events');

const MANIFEST_URL = 'https://raw.githubusercontent.com/sslettene/vask/main/update/latest.json';

function newer(a, b) {
  const x = String(a).split('.').map(Number), y = String(b).split('.').map(Number);
  for (let i = 0; i < 3; i++) { if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0); }
  return false;
}

class Updater extends EventEmitter {
  constructor() {
    super();
    this.dir = path.join(app.getPath('userData'), 'update');
    this.state = { status: 'idle', current: app.getVersion(), latest: null, notes: '', error: null, checkedAt: null };
    this.timer = null;
  }

  set(patch) { Object.assign(this.state, patch); this.emit('state', this.state); }

  start() {
    setTimeout(() => this.check(), 20 * 1000);          // litt etter oppstart
    this.timer = setInterval(() => this.check(), 6 * 3600 * 1000); // og hver 6. time
  }

  async check() {
    if (['downloading', 'ready'].includes(this.state.status)) return this.state;
    this.set({ status: 'checking', error: null });
    try {
      const r = await net.fetch(`${MANIFEST_URL}?t=${Date.now()}`, { cache: 'no-store' });
      if (r.status === 404) { this.set({ status: 'uptodate', checkedAt: Date.now() }); return this.state; }
      if (!r.ok) throw new Error(`GitHub svarte ${r.status}`);
      const m = await r.json();
      this.set({ latest: m.version, notes: m.notes || '', checkedAt: Date.now() });
      if (!newer(m.version, app.getVersion())) { this.set({ status: 'uptodate' }); return this.state; }
      await this.download(m);
    } catch (e) {
      this.set({ status: 'error', error: e.message });
    }
    return this.state;
  }

  async download(m) {
    this.set({ status: 'downloading' });
    const r = await net.fetch(m.asarUrl, { cache: 'no-store' });
    if (!r.ok) throw new Error(`Nedlasting feilet (${r.status})`);
    const buf = Buffer.from(await r.arrayBuffer());
    const sum = crypto.createHash('sha256').update(buf).digest('hex');
    if (sum !== m.sha256) throw new Error('Filen ble ikke lastet ned riktig. Prøver igjen senere.');
    fs.mkdirSync(this.dir, { recursive: true });
    // Lagres uten .asar på slutten, så Electron ikke prøver å lese den som et arkiv
    fs.writeFileSync(path.join(this.dir, 'app.new'), buf);
    fs.writeFileSync(path.join(this.dir, 'version.txt'), m.version);
    this.set({ status: 'ready', latest: m.version });
  }

  // Avslutter Vask, bytter ut appkoden og starter igjen.
  // Byttet gjøres av Vask.exe selv i «Node-modus» (ELECTRON_RUN_AS_NODE), uten noe kommandovindu.
  install(hidden = false) {
    if (this.state.status !== 'ready' || process.platform !== 'win32' || !app.isPackaged) return false;
    const src = path.join(this.dir, 'app.new');
    const dest = path.join(process.resourcesPath, 'app.asar');
    spawnHelper(process.execPath, { pid: process.pid, src, dest, exe: process.execPath, args: hidden ? ['--hidden'] : [] });
    return true;
  }
}

// Lite hjelpeprogram: vent til Vask har lukket seg, kopier inn ny appkode, start Vask igjen
const HELPER = `
process.noAsar = true;
const fs = require('fs');
const { spawn } = require('child_process');
const job = JSON.parse(process.env.VASK_UPDATE);
const alive = () => { try { process.kill(job.pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
(async () => {
  for (let i = 0; i < 60 && alive(); i++) await sleep(500);
  let ok = false;
  for (let i = 0; i < 20 && !ok; i++) {
    try { fs.copyFileSync(job.src, job.dest); ok = true; } catch (e) { await sleep(500); }
  }
  if (ok) { try { fs.unlinkSync(job.src); } catch (e) {} }
  const env = Object.assign({}, process.env);
  delete env.ELECTRON_RUN_AS_NODE; delete env.VASK_UPDATE;
  spawn(job.exe, job.args, { detached: true, stdio: 'ignore', env }).unref();
  setTimeout(() => process.exit(0), 300);
})();
`;

function spawnHelper(nodeExe, job) {
  spawn(nodeExe, ['-e', HELPER], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    env: Object.assign({}, process.env, { ELECTRON_RUN_AS_NODE: '1', VASK_UPDATE: JSON.stringify(job) }),
  }).unref();
}

module.exports = { Updater, newer, spawnHelper, HELPER };
