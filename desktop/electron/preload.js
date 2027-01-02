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
  // вывод для режиссёра (оболочка 4): второй экран и NDI
  displays: () => ipcRenderer.invoke("tc-displays"),
  outOpen: (id) => ipcRenderer.invoke("tc-out-open", id),
  outClose: () => ipcRenderer.invoke("tc-out-close"),
  outState: () => ipcRenderer.invoke("tc-out-state"),
  outSend: (d) => ipcRenderer.send("tc-out-data", d),
  onOutData: (fn) => { ipcRenderer.removeAllListeners("tc-out-data"); ipcRenderer.on("tc-out-data", (e, d) => fn(d)); },
  onOutClosed: (fn) => { ipcRenderer.removeAllListeners("tc-out-closed"); ipcRenderer.on("tc-out-closed", () => fn()); },
  onDisplaysChanged: (fn) => { ipcRenderer.removeAllListeners("tc-displays-changed"); ipcRenderer.on("tc-displays-changed", (e, d) => fn(d)); },
  ndiCaps: () => ipcRenderer.invoke("tc-ndi-caps"),
  ndiStart: (cfg) => ipcRenderer.invoke("tc-ndi-start", cfg || {}),
  ndiStop: () => ipcRenderer.invoke("tc-ndi-stop"),
  onNdiStatus: (fn) => { ipcRenderer.removeAllListeners("tc-ndi-status"); ipcRenderer.on("tc-ndi-status", (e, d) => fn(d)); },
  shellApi: 4,
  updateKind: () => ipcRenderer.invoke("tc-update-kind"),
  uiUpdate: (u) => ipcRenderer.invoke("tc-ui-update", { url: String(u.url), name: String(u.name), sha256: String(u.sha256 || "") }),
  update: (u) => ipcRenderer.invoke("tc-update", { url: String(u.url), name: String(u.name), sha256: String(u.sha256 || "") }),
  onUpdateProgress: (fn) => { ipcRenderer.removeAllListeners("tc-update-progress"); ipcRenderer.on("tc-update-progress", (e, p) => fn(p)); }
};
