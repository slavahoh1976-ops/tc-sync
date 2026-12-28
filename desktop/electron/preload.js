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
  // выход таймкода (оболочка 2): готовый UDP-пакет, поиск устройств Art-Net / Resolume, ошибки сети
  udp: (host, port, data) => ipcRenderer.send("tc-udp", String(host), port | 0, data),
  netScan: (o) => ipcRenderer.invoke("tc-netscan", o || {}),
  onNetError: (fn) => { ipcRenderer.removeAllListeners("tc-net-error"); ipcRenderer.on("tc-net-error", (e, m) => fn(m)); },
  // приём таймкода по Art-Net (оболочка 3): кадр [ч, м, с, к, тип 0..3, ip]
  artIn: (on, port) => ipcRenderer.invoke("tc-artin", !!on, port | 0),
  onArtIn: (fn, err) => { ipcRenderer.removeAllListeners("tc-artin-frame"); ipcRenderer.removeAllListeners("tc-artin-err"); ipcRenderer.on("tc-artin-frame", (e, f) => fn(f)); if (err) ipcRenderer.on("tc-artin-err", (e, m) => err(m)); },
  shellApi: 3,
  updateKind: () => ipcRenderer.invoke("tc-update-kind"),
  uiUpdate: (u) => ipcRenderer.invoke("tc-ui-update", { url: String(u.url), name: String(u.name), sha256: String(u.sha256 || "") }),
  update: (u) => ipcRenderer.invoke("tc-update", { url: String(u.url), name: String(u.name), sha256: String(u.sha256 || "") }),
  onUpdateProgress: (fn) => { ipcRenderer.removeAllListeners("tc-update-progress"); ipcRenderer.on("tc-update-progress", (e, p) => fn(p)); }
};
