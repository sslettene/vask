'use strict';
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('vask', {
  getState: () => ipcRenderer.invoke('get-state'),
  saveSettings: (patch) => ipcRenderer.invoke('save-settings', patch),
  ack: () => ipcRenderer.invoke('ack'),
  setProgram: (name, spin) => ipcRenderer.invoke('set-program', name, spin),
  piPair: (address) => ipcRenderer.invoke('pi-pair', address),
  piUnpair: () => ipcRenderer.invoke('pi-unpair'),
  huePair: () => ipcRenderer.invoke('hue-pair'),
  hueRooms: () => ipcRenderer.invoke('hue-rooms'),
  testBlink: () => ipcRenderer.invoke('test-blink'),
  testPhone: () => ipcRenderer.invoke('test-phone'),
  testPc: () => ipcRenderer.invoke('test-pc'),
  testPlug: () => ipcRenderer.invoke('test-plug'),
  sendPhoneLink: () => ipcRenderer.invoke('send-phone-link'),
  plugStatus: () => ipcRenderer.invoke('plug-status'),
  syncPlug: () => ipcRenderer.invoke('sync-plug'),
  copy: (text) => ipcRenderer.invoke('copy', text),
  isDark: () => ipcRenderer.invoke('is-dark'),
  version: () => ipcRenderer.invoke('version'),
  updateState: () => ipcRenderer.invoke('update-state'),
  updateCheck: () => ipcRenderer.invoke('update-check'),
  updateInstall: () => ipcRenderer.invoke('update-install'),
  onUpdate: (fn) => ipcRenderer.on('update', (_e, u) => fn(u)),
  onState: (fn) => ipcRenderer.on('state', (_e, s) => fn(s)),
  onTheme: (fn) => ipcRenderer.on('theme', (_e, d) => fn(d)),
});
