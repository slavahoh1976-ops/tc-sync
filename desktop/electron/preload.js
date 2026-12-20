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
  // режим звука Windows: {mode:"normal"|"compat", autoListen, device}; set(...relaunch:true) перезапускает программу
  audioMode: () => ipcRenderer.invoke("tc-audio-mode"),
  setAudioMode: (o) => ipcRenderer.invoke("tc-audio-mode-set", o || {}),
  updateKind: () => ipcRenderer.invoke("tc-update-kind"),
  update: (u) => ipcRenderer.invoke("tc-update", { url: String(u.url), name: String(u.name), sha256: String(u.sha256 || "") }),
  onUpdateProgress: (fn) => { ipcRenderer.removeAllListeners("tc-update-progress"); ipcRenderer.on("tc-update-progress", (e, p) => fn(p)); }
};
