// Мост между программой (web/index.html) и системой: window.TC_NATIVE.
"use strict";
const { ipcRenderer } = require("electron");

window.TC_NATIVE = {
  platform: process.platform === "darwin" ? "mac" : "windows",
  // [{name, ip, port, addr, val}] → {sent, errors[]}
  osc: (list) => ipcRenderer.invoke("tc-osc", (list || []).map((p) => ({ name: String(p.name || ""), ip: String(p.ip || ""), port: p.port | 0, addr: String(p.addr || ""), val: String(p.val ?? "") }))),
  ping: (host) => ipcRenderer.invoke("tc-ping", String(host || "")),
  scan: (opts) => ipcRenderer.invoke("tc-scan", opts || {}),
  save: (name, text) => ipcRenderer.invoke("tc-save", { name: String(name), text: String(text) }),
  micAccess: () => ipcRenderer.invoke("tc-mic"),
  // прямой звуковой вход Windows (waveIn) — когда Chromium не открывает вход
  waveInList: () => ipcRenderer.invoke("tc-wavein-list"),
  waveInStart: (dev) => ipcRenderer.invoke("tc-wavein-start", dev | 0),
  waveInStop: () => ipcRenderer.invoke("tc-wavein-stop"),
  onPcm: (fn) => { ipcRenderer.removeAllListeners("tc-pcm"); ipcRenderer.on("tc-pcm", (e, d) => fn(d)); },
  onWaveInEnd: (fn) => { ipcRenderer.removeAllListeners("tc-wavein-end"); ipcRenderer.on("tc-wavein-end", (e, d) => fn(d)); },
  updateKind: () => ipcRenderer.invoke("tc-update-kind"),
  update: (u) => ipcRenderer.invoke("tc-update", { url: String(u.url), name: String(u.name), sha256: String(u.sha256 || "") }),
  onUpdateProgress: (fn) => { ipcRenderer.removeAllListeners("tc-update-progress"); ipcRenderer.on("tc-update-progress", (e, p) => fn(p)); }
};
