// Мост между программой (web/index.html) и системой: window.TCG_NATIVE.
"use strict";
const { ipcRenderer } = require("electron");

window.TCG_NATIVE = {
  platform: process.platform === "darwin" ? "mac" : "windows",
  udp: (host, port, data) => ipcRenderer.send("tcg-udp", String(host), port | 0, data),
  save: (name, data) => ipcRenderer.invoke("tcg-save", { name: String(name), data }),
  onNetError: (fn) => { ipcRenderer.removeAllListeners("tcg-net-error"); ipcRenderer.on("tcg-net-error", (e, m) => fn(m)); },
  scan: (o) => ipcRenderer.invoke("tcg-scan", o || {}),
  // экран режиссёра — как видеовыход в VLP / ProStage
  displays: () => ipcRenderer.invoke("tcg-displays-info"),
  openOutput: (id) => ipcRenderer.invoke("tcg-output-open", String(id)),
  closeOutput: () => ipcRenderer.send("tcg-output-close"),
  onOutputState: (fn) => { ipcRenderer.removeAllListeners("tcg-output-state"); ipcRenderer.on("tcg-output-state", (e, st) => fn(st || { open: false })); },
  onDisplayEvent: (fn) => { ipcRenderer.removeAllListeners("tcg-display-event"); ipcRenderer.on("tcg-display-event", (e, ev) => fn(ev || {})); },
  ndi: (cfg) => ipcRenderer.invoke("tcg-ndi", cfg ? { name: String(cfg.name || ""), width: cfg.width | 0, height: cfg.height | 0, fps: Number(cfg.fps) || 25, alpha: !!cfg.alpha } : null),
  ndiStats: () => ipcRenderer.invoke("tcg-ndi-stats"),
  shellApi: 3,
  updateKind: () => ipcRenderer.invoke("tcg-update-kind"),
  uiUpdate: (u) => ipcRenderer.invoke("tcg-ui-update", { url: String(u.url), name: String(u.name), sha256: String(u.sha256 || "") }),
  update: (u) => ipcRenderer.invoke("tcg-update", { url: String(u.url), name: String(u.name), sha256: String(u.sha256 || "") }),
  onUpdateProgress: (fn) => { ipcRenderer.removeAllListeners("tcg-update-progress"); ipcRenderer.on("tcg-update-progress", (e, p) => fn(p)); }
};
