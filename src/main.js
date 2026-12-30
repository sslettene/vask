'use strict';
const { app, BrowserWindow, Tray, Menu, Notification, ipcMain, nativeTheme, clipboard, shell, nativeImage } = require('electron');
const path = require('path');
const { Core } = require('./core');
const { PiLink } = require('./link');
const { Updater } = require('./updater');

const APP_ID = 'no.synneslettene.vask';
app.setAppUserModelId(APP_ID);

// Bare én kopi av appen om gangen
function newer(a, b) {
  const x = String(a).split('.').map(Number), y = String(b).split('.').map(Number);
  for (let i = 0; i < 3; i++) { if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0); }
  return false;
}

const gotLock = app.requestSingleInstanceLock({ version: app.getVersion(), exe: process.execPath });
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', (_e, _argv, _cwd, data) => {
    // En nyere versjon ble startet: gi plass til den og avslutt denne
    if (data && data.exe && data.exe !== process.execPath && newer(data.version, app.getVersion())) {
      const { spawn } = require('child_process');
      quitting = true;
      if (core) core.stop();
      app.releaseSingleInstanceLock();
      spawn(data.exe, [], { detached: true, stdio: 'ignore' }).unref();
      app.exit(0);
      return;
    }
    showWindow();
  });
}

let win = null;
let tray = null;
let core = null;
let updater = null;
let quitting = false;
const startHidden = process.argv.includes('--hidden');

function iconPath(name) { return path.join(__dirname, '..', 'build', name); }

// Første gang: kopier appen til en fast plass og lag snarveier.
// Returnerer true hvis appen startes på nytt fra den nye plassen.
function selfInstall() {
  if (process.platform !== 'win32' || !app.isPackaged) return false;
  const fs = require('fs');
  const { spawn } = require('child_process');
  const target = path.join(process.env.LOCALAPPDATA || app.getPath('appData'), 'Programs', 'Vask');
  const targetExe = path.join(target, 'Vask.exe');
  const here = path.dirname(process.execPath);
  const same = path.resolve(here).toLowerCase() === path.resolve(target).toLowerCase();
  if (!same) {
    // Den gamle versjonen kan bruke et par sekunder på å lukke seg, så vi prøver noen ganger
    let copied = false;
    for (let attempt = 0; attempt < 8 && !copied; attempt++) {
      try {
        process.noAsar = true; // kopier app.asar som en fil, ikke som mappe
        fs.mkdirSync(target, { recursive: true });
        fs.cpSync(here, target, { recursive: true, force: true });
        copied = true;
      } catch (e) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000);
      } finally {
        process.noAsar = false;
      }
    }
    if (!copied) return false; // klarte ikke å kopiere, kjør videre herfra
  }
  const exe = same ? process.execPath : targetExe;
  const link = { target: exe, cwd: path.dirname(exe), appUserModelId: APP_ID, icon: exe, iconIndex: 0, description: 'Sier fra når vasken er ferdig' };
  const startMenu = path.join(app.getPath('appData'), 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Vask.lnk');
  const desktop = path.join(app.getPath('desktop'), 'Vask.lnk');
  try { shell.writeShortcutLink(startMenu, fs.existsSync(startMenu) ? 'replace' : 'create', link); } catch (_) { /* */ }
  if (!same) { try { shell.writeShortcutLink(desktop, fs.existsSync(desktop) ? 'replace' : 'create', link); } catch (_) { /* */ } }
  if (!same) {
    app.releaseSingleInstanceLock();
    spawn(targetExe, [], { detached: true, stdio: 'ignore' }).unref();
    return true;
  }
  return false;
}

function applyTheme() {
  nativeTheme.themeSource = core.settings.theme || 'system';
}

function applyLoginItem() {
  if (process.platform !== 'win32' || !app.isPackaged) return;
  app.setLoginItemSettings({ openAtLogin: !!core.settings.openAtLogin, args: ['--hidden'] });
}

function createWindow() {
  win = new BrowserWindow({
    width: 1120,
    height: 800,
    minWidth: 420,
    minHeight: 560,
    show: false,
    title: 'Vask',
    icon: iconPath('icon.png'),
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#0E1513' : '#EEF2F0',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  win.removeMenu();
  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  win.once('ready-to-show', () => { if (!startHidden) win.show(); });
  win.on('close', (e) => {
    if (quitting) return;
    e.preventDefault();
    win.hide();
    if (!core.settings._trayHintShown) {
      core.settings._trayHintShown = true;
      core.saveSettings();
      notify('Vask følger med i bakgrunnen', 'Du finner appen ved klokka nede til høyre.');
    }
  });
  // Lenker åpnes i nettleseren, aldri inne i appen
  win.webContents.setWindowOpenHandler(({ url }) => { if (/^https:\/\//.test(url)) shell.openExternal(url); return { action: 'deny' }; });
  win.webContents.on('will-navigate', (e) => e.preventDefault());
}

function showWindow() {
  if (!win) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

function notify(title, body) {
  if (!Notification.isSupported()) return;
  const n = new Notification({ title, body, icon: iconPath('icon.png'), silent: false, urgency: 'critical' });
  n.on('click', showWindow);
  n.show();
}

function trayIcon(state) {
  const file = state === 'done' ? 'tray-done.png' : state === 'running' ? 'tray-running.png' : 'tray.png';
  return nativeImage.createFromPath(iconPath(file));
}

function updateTray(s) {
  if (!tray) return;
  const label = s.state === 'running' ? 'Vasken går' : s.state === 'done' ? 'Vasken er ferdig' : 'Ingen vask nå';
  tray.setToolTip(`Vask: ${label}`);
  tray.setImage(trayIcon(s.state));
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Åpne Vask', click: showWindow },
    { label: 'Klærne er tatt ut', visible: s.state === 'done', click: () => core.acknowledge() },
    { label: updater && updater.state.latest ? `Oppdater til ${updater.state.latest}` : 'Oppdater', visible: !!(updater && updater.state.status === 'ready'), click: () => { if (updater.install(false)) { quitting = true; core.stop(); app.exit(0); } } },
    { type: 'separator' },
    { label: 'Avslutt', click: () => { quitting = true; app.quit(); } },
  ]));
}

app.whenReady().then(() => {
  if (!gotLock) return;
  if (selfInstall()) { app.exit(0); return; }
  core = new Core(app.getPath('userData'), { notifyPc: notify });
  const pi = new PiLink(core); // gjør ingenting før en Raspberry Pi er koblet til
  // Si fra når appen nettopp er oppdatert
  const v = app.getVersion();
  const prev = core.settings._lastVersion;
  const wasInstalled = !!core.settings._v; // appen har kjørt før, men uten versjonsmerke (1.6.0 og eldre)
  if ((prev && newer(v, prev)) || (!prev && wasInstalled)) {
    setTimeout(() => notify('Vask er oppdatert', `Nå på versjon ${v}. Alt kjører som før.`), 3000);
  }
  if (core.settings._lastVersion !== v) { core.settings._lastVersion = v; core.saveSettings(); }
  applyTheme();
  applyLoginItem();

  createWindow();
  tray = new Tray(trayIcon('idle'));
  tray.on('click', showWindow);
  tray.on('double-click', showWindow);

  let lastTrayState = null;
  core.on('state', (s) => {
    if (win && !win.isDestroyed()) win.webContents.send('state', s);
    if (s.state !== lastTrayState) { lastTrayState = s.state; updateTray(s); }
  });
  updateTray(core.getState());

  ipcMain.handle('get-state', () => core.getState());
  ipcMain.handle('save-settings', (_e, patch) => {
    const themeBefore = core.settings.theme;
    const loginBefore = core.settings.openAtLogin;
    core.updateSettings(patch);
    if (core.settings.theme !== themeBefore) applyTheme();
    if (core.settings.openAtLogin !== loginBefore) applyLoginItem();
    return core.getState();
  });
  ipcMain.handle('ack', async () => { await core.acknowledge(); return core.getState(); });
  ipcMain.handle('set-program', async (_e, name, spin) => { await core.setProgram(name, spin); return core.getState(); });
  ipcMain.handle('pi-pair', (_e, address) => pi.pair(String(address || '')));
  ipcMain.handle('pi-unpair', () => pi.unpair());
  ipcMain.handle('hue-pair', () => core.pairHue());
  ipcMain.handle('hue-rooms', () => core.hueRooms());
  ipcMain.handle('test-blink', () => core.testBlink());
  ipcMain.handle('test-phone', () => core.testPhone());
  ipcMain.handle('test-plug', () => core.testPlug());
  ipcMain.handle('send-phone-link', () => core.sendPhoneLink());
  ipcMain.handle('plug-status', () => core.plugStatus());
  ipcMain.handle('sync-plug', () => core.syncScript(true));
  ipcMain.handle('test-pc', () => { notify('Test fra Vask', 'Husk tøy i maskin'); return { ok: true }; });
  ipcMain.handle('copy', (_e, text) => { clipboard.writeText(String(text)); return true; });
  ipcMain.handle('is-dark', () => nativeTheme.shouldUseDarkColors);
  ipcMain.handle('version', () => app.getVersion());

  // ---- Oppdateringer ----
  updater = new Updater();
  let toldReady = false;
  const runUpdate = (hidden) => {
    if (!updater.install(hidden)) return false;
    quitting = true;
    core.stop();
    app.exit(0);
    return true;
  };
  updater.on('state', (u) => {
    if (win && !win.isDestroyed()) win.webContents.send('update', u);
    if (u.status === 'ready' && !toldReady) {
      toldReady = true;
      notify('Ny versjon av Vask er klar', `Versjon ${u.latest} installeres neste gang du trykker Oppdater, eller av seg selv når appen ligger i bakgrunnen.`);
      updateTray(core.getState());
    }
  });
  // Oppdater av seg selv når ingen vask pågår og vinduet er lukket
  setInterval(() => {
    if (updater.state.status !== 'ready') return;
    const st = core.monitor.state;
    if (st === 'idle' && win && !win.isVisible()) runUpdate(true);
  }, 60 * 1000);
  ipcMain.handle('update-state', () => updater.state);
  ipcMain.handle('update-check', () => updater.check());
  ipcMain.handle('update-install', () => runUpdate(false));
  if (app.isPackaged) updater.start();
  nativeTheme.on('updated', () => { if (win && !win.isDestroyed()) win.webContents.send('theme', nativeTheme.shouldUseDarkColors); });

  core.start();
});

app.on('before-quit', () => { quitting = true; if (core) core.stop(); });
app.on('window-all-closed', (e) => { /* bli værende i systemfeltet */ });
