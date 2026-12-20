// TC Sync Audio Test — маленькая программа для проверки звукового входа.
// Тот же движок (Electron 33 / Chromium) и те же настройки доступа к звуку, что у Resolume TC Sync PRO.
"use strict";
const { app, BrowserWindow, Menu, session, systemPreferences } = require("electron");
const path = require("path");
if (!app.requestSingleInstanceLock()) app.quit();
app.whenReady().then(async () => {
  Menu.setApplicationMenu(null);
  session.defaultSession.setPermissionRequestHandler((wc, perm, cb) => cb(perm === "media" || perm === "clipboard-sanitized-write"));
  session.defaultSession.setPermissionCheckHandler((wc, perm) => perm === "media" || perm === "clipboard-sanitized-write");
  if (process.platform === "darwin") { try { await systemPreferences.askForMediaAccess("microphone"); } catch (e) { /* нет */ } }
  const w = new BrowserWindow({
    width: 1100, height: 900, minWidth: 820, minHeight: 640, backgroundColor: "#111111", title: "TC Sync Audio Test",
    icon: path.join(__dirname, "build", "icon.png"),
    webPreferences: { preload: path.join(__dirname, "preload.js"), contextIsolation: false, sandbox: false, backgroundThrottling: false }
  });
  w.on("page-title-updated", (e) => e.preventDefault());
  w.loadFile(path.join(__dirname, "index.html"));
});
app.on("window-all-closed", () => app.quit());
