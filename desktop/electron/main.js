// Resolume TC Sync PRO — настольная версия (Windows / Mac), оболочка Electron.
// Внутри — та же программа, что в браузере (web/index.html). Оболочка добавляет то, чего нет в браузере:
//   • настоящую отправку OSC по UDP в Resolume;
//   • Ping серверов и поиск Resolume в локальной сети (через его веб-сервер, порт 8080);
//   • сохранение JSON / CSV через обычное окно «Сохранить»;
//   • доступ к звуковой карте для приёма LTC (Mac спрашивает разрешение на микрофон);
//   • автообновление с GitHub (Windows с установкой и без, Mac из ZIP), файл сверяется по SHA-256;
//   • 5.0.2: обновление «только программы» — скачивается index.html новой версии и кладётся в папку данных,
//     а сама оболочка (TC-Sync.exe) не меняется. Антивирусы (Касперский) узнают программу по exe-файлу,
//     поэтому разрешение на микрофон после такого обновления сохраняется.
//     ВАЖНО: если меняется оболочка (main.js / preload.js / версия Electron) так, что новой странице нужны её новые
//     возможности, — увеличьте SHELL_API здесь и <meta name="tc-shell"> в index.html: тогда старые оболочки
//     поставят полный установщик, а не одну страницу.
//   • 5.3.0 (оболочка 4): вывод таймкода для режиссёра — на второй экран (окно во весь экран на выбранном дисплее)
//     и в сеть по NDI (Windows). Окна вывода открывают ту же страницу с ?out=screen / ?out=ndi и получают
//     от главного окна готовые данные (таймкод, отсчёт, настройки) — поэтому и вывод обновляется вместе со страницей.
"use strict";
const { app, BrowserWindow, Menu, session, shell, ipcMain, net, dialog, powerSaveBlocker, systemPreferences } = require("electron");
const path = require("path");
const dgram = require("dgram");

const APP_TITLE = "Resolume TC Sync PRO";
const INDEX = path.join(__dirname, "web", "index.html");
const PRELOAD = path.join(__dirname, "preload.js");
const ICON = path.join(__dirname, "build", "icon.png");
const MAC = process.platform === "darwin";
const WIN = process.platform === "win32";
const REPO = "slavahoh1976-ops/tc-sync";
const FILE_BASE = "TC-Sync";
const SHELL_API = 4;   // уровень возможностей оболочки (см. выше). 2 — отправка UDP-пакетов (Art-Net) и поиск устройств Art-Net; 3 — приём ArtTimeCode; 4 — вывод на экран и NDI
const uiDir = () => path.join(app.getPath("userData"), "ui");
function htmlInfo(txt) {
  const v = (String(txt).match(/const APP_VERSION = "([\d.]+)"/) || [])[1] || "";
  const sh = +((String(txt).match(/<meta name="tc-shell" content="(\d+)"/) || [])[1] || 1);
  return { v, sh };
}
function verNewer(a, b) {
  const pa = String(a).split(".").map(Number), pb = String(b).split(".").map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) { const x = pa[i] || 0, y = pb[i] || 0; if (x !== y) return x > y; }
  return false;
}
// какую страницу открыть: скачанную (если новее встроенной и подходит этой оболочке) или встроенную
function pickIndex() {
  const fs = require("fs");
  if (process.env.TC_SELFTEST) return INDEX;
  try {
    const f = path.join(uiDir(), "index.html");
    if (!fs.existsSync(f)) return INDEX;
    const u = htmlInfo(fs.readFileSync(f, "utf8")), b = htmlInfo(fs.readFileSync(INDEX, "utf8"));
    if (u.v && u.sh <= SHELL_API && verNewer(u.v, b.v)) return f;
    try { fs.unlinkSync(f); } catch (x) { /* не удалось — не страшно */ }   // встроенная новее — старую убираем
  } catch (x) { /* читаем встроенную */ }
  return INDEX;
}

// Самопроверка сборки: звуковой вход проверяется на тестовом звуковом устройстве Chromium (тон)
if (process.env.TC_SELFTEST) {
  app.commandLine.appendSwitch("use-fake-device-for-media-stream");
  app.commandLine.appendSwitch("use-fake-ui-for-media-stream");
}
const FIRST = app.requestSingleInstanceLock();
if (!FIRST) app.quit();

let main = null;

// ---------------- OSC по UDP ----------------
function oscStr(s) {
  const b = Buffer.from(String(s) + "\0", "utf8");
  return Buffer.concat([b, Buffer.alloc((4 - (b.length % 4)) % 4)]);
}
// значение «1» → int, «0.8» → float, «?» и текст → string, пусто → без аргумента
function oscPacket(addr, val) {
  const v = String(val ?? "").trim();
  let tag = "", data = Buffer.alloc(0);
  if (/^[-+]?\d+$/.test(v) && Math.abs(Number(v)) < 2 ** 31) { tag = "i"; data = Buffer.alloc(4); data.writeInt32BE(Number(v)); }
  else if (/^[-+]?(\d+\.\d*|\.\d+|\d+)(e[-+]?\d+)?$/i.test(v)) { tag = "f"; data = Buffer.alloc(4); data.writeFloatBE(Number(v)); }
  else if (/^(true|false)$/i.test(v)) { tag = /^true$/i.test(v) ? "T" : "F"; }
  else if (v !== "") { tag = "s"; data = oscStr(v); }
  return Buffer.concat([oscStr(addr), oscStr("," + tag), data]);
}
let udp = null;
function udpSock() {
  if (udp) return udp;
  udp = dgram.createSocket({ type: "udp4", reuseAddr: true });
  udp.on("error", (e) => { try { udp.close(); } catch (x) { /* уже закрыт */ } udp = null; console.error("UDP:", e); });
  udp.bind(0, () => { try { udp.setBroadcast(true); } catch (x) { /* нет broadcast */ } });
  return udp;
}
ipcMain.handle("tc-osc", async (e, list) => {
  const sock = udpSock(), errors = [];
  let sent = 0;
  await Promise.all((Array.isArray(list) ? list : []).slice(0, 512).map((p) => new Promise((res) => {
    const host = String(p.ip || "").trim(), port = p.port | 0, addr = String(p.addr || "");
    if (!host || !(port > 0 && port < 65536) || !addr.startsWith("/")) { errors.push(`${p.name || host}: неверный адрес ${host}:${port} ${addr}`); return res(); }
    let buf;
    try { buf = oscPacket(addr, p.val); } catch (x) { errors.push(`${p.name || host}: ${x.message}`); return res(); }
    sock.send(buf, port, host, (err) => { if (err) errors.push(`${p.name || host} (${host}:${port}): ${err.code || err.message}`); else sent++; res(); });
  })));
  return { sent, errors };
});

// ---------------- Выход таймкода: готовые UDP-пакеты (ArtTimeCode) ----------------
let lastUdpErr = 0;
// ---------------- Приём таймкода по Art-Net (ArtTimeCode, UDP 6454) ----------------
let artIn = null;
function artInStop() { if (artIn) { try { artIn.close(); } catch (x) { /* уже закрыт */ } artIn = null; } }
ipcMain.handle("tc-artin", (e, on, port) => new Promise((res) => {
  artInStop();
  if (!on) return res({ ok: true });
  const wc = e.sender, p = (port | 0) || 6454;
  const sock = dgram.createSocket({ type: "udp4", reuseAddr: true });
  let started = false;
  sock.on("error", (err) => {
    if (!started) { try { sock.close(); } catch (x) { /* */ } artIn = null; return res({ ok: false, error: err.code || err.message }); }
    try { wc.send("tc-artin-err", err.code || err.message); } catch (x) { /* окно закрыто */ }
  });
  sock.on("message", (m, r) => {
    // "Art-Net\0", OpCode 0x9700 (LE), ProtVer, Filler1, StreamId, Frames, Seconds, Minutes, Hours, Type
    if (m.length < 19 || m.toString("latin1", 0, 8) !== "Art-Net\0" || m.readUInt16LE(8) !== 0x9700) return;
    try { wc.send("tc-artin-frame", [m[17], m[16], m[15], m[14], m[18] & 3, r.address]); } catch (x) { /* окно закрыто */ }
  });
  sock.bind({ port: p, exclusive: false }, () => { started = true; artIn = sock; try { sock.setBroadcast(true); } catch (x) { /* */ } res({ ok: true, port: p }); });
}));

ipcMain.on("tc-udp", (e, host, port, data) => {
  host = String(host || "").trim(); port = port | 0;
  if (!/^[a-zA-Z0-9.\-:]{1,253}$/.test(host) || !(port > 0 && port < 65536) || !data || data.length > 1500) return;
  try {
    udpSock().send(Buffer.from(data), port, host, (err) => {
      if (err && Date.now() - lastUdpErr > 3000) { lastUdpErr = Date.now(); try { e.sender.send("tc-net-error", host + ":" + port + " — " + (err.code || err.message)); } catch (x) { /* окно закрыто */ } }
    });
  } catch (x) { /* сокет пересоздастся */ }
});
// поиск устройств: Art-Net (ArtPoll — пульты, медиасерверы, узлы) и Resolume (веб-сервер)
let netScanBusy = null;
ipcMain.handle("tc-netscan", (e, o) => { if (!netScanBusy) netScanBusy = require("./scan").scan(o || {}).finally(() => { netScanBusy = null; }); return netScanBusy; });

// ---------------- Ping ----------------
ipcMain.handle("tc-ping", (e, host) => new Promise((res) => {
  host = String(host || "").trim();
  if (!/^[a-zA-Z0-9.\-]{1,253}$/.test(host)) return res({ ok: false, error: "неверный адрес" });
  const { execFile } = require("child_process");
  const args = WIN ? ["-n", "1", "-w", "1000", host] : MAC ? ["-c", "1", "-W", "1000", host] : ["-c", "1", "-W", "1", host];
  const t0 = Date.now();
  execFile("ping", args, { timeout: 4000, windowsHide: true, encoding: "buffer" }, (err, so) => {
    const out = Buffer.isBuffer(so) ? so.toString("latin1") : String(so || "");
    const ok = /ttl[=:]/i.test(out);
    const m = out.match(/[=<]\s*([\d.,]+)\s*(ms|\xAC\xE1|\xEC\xF1)/i);   // «мс»: cp866 (русская Windows) и cp1251
    res({ ok, ms: m ? Math.round(parseFloat(m[1].replace(",", "."))) : (ok ? Date.now() - t0 : null) });
  });
}));

// ---------------- Поиск Resolume в сети ----------------
// У Resolume Arena / Avenue 7.x есть веб-сервер (Настройки → Webserver, порт 8080): /api/v1/product отвечает названием и версией.
function probe(ip, port, ms) {
  const http = require("http");
  return new Promise((res) => {
    const rq = http.get({ host: ip, port, path: "/api/v1/product", timeout: ms, headers: { Accept: "application/json" } }, (r) => {
      let body = "";
      r.setEncoding("utf8");
      r.on("data", (d) => { body += d; if (body.length > 4096) r.destroy(); });
      r.on("end", () => {
        try {
          const j = JSON.parse(body);
          if (!j || !j.name) return res(null);
          res({ ip, product: [j.name, [j.major, j.minor, j.micro].filter((x) => x !== undefined).join(".")].filter(Boolean).join(" ") });
        } catch (x) { res(null); }
      });
    });
    rq.on("timeout", () => rq.destroy());
    rq.on("error", () => res(null));
  });
}
ipcMain.handle("tc-scan", async (e, opts) => {
  const os = require("os");
  const port = (opts && opts.port) | 0 || 8080;
  const ips = new Set(["127.0.0.1"]), nets = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) {
      if (a.family !== "IPv4" && a.family !== 4) continue;
      if (a.internal || a.address.startsWith("169.254.")) continue;
      const p = a.address.split(".");
      nets.push(p.slice(0, 3).join(".") + ".0/24");
      for (let i = 1; i < 255; i++) ips.add(p[0] + "." + p[1] + "." + p[2] + "." + i);
    }
  }
  const all = [...ips], found = [];
  let k = 0;
  const worker = async () => { while (k < all.length) { const ip = all[k++]; const r = await probe(ip, port, 700); if (r) found.push(r); } };
  await Promise.all(Array.from({ length: 96 }, worker));
  return { found, nets, port, checked: all.length };
});

// ---------------- Сохранение файлов ----------------
ipcMain.handle("tc-save", async (e, f) => {
  const fs = require("fs");
  const name = String(f && f.name || "TC-Sync.json").replace(/[\\/:*?"<>|]/g, "_");
  const ext = path.extname(name).slice(1).toLowerCase();
  const r = await dialog.showSaveDialog(main, {
    title: "Сохранить", defaultPath: path.join(app.getPath("documents"), name),
    filters: ext ? [{ name: ext.toUpperCase(), extensions: [ext] }, { name: "Все файлы", extensions: ["*"] }] : []
  });
  if (r.canceled || !r.filePath) return null;
  fs.writeFileSync(r.filePath, String(f.text ?? ""), "utf8");
  return r.filePath;
});

// ---------------- Микрофон (Mac) ----------------
ipcMain.handle("tc-mic", async () => {
  if (!MAC || !systemPreferences.askForMediaAccess) return true;
  try { return await systemPreferences.askForMediaAccess("microphone"); } catch (x) { return false; }
});

// ---------------- Вывод для режиссёра: второй экран и NDI (оболочка 4) ----------------
// Как «Видеовыход» в VLP: окно во весь экран на выбранном дисплее (Ctrl+Shift+D — выключить),
// и невидимое окно, кадры которого уходят в сеть как NDI-источник (Windows; модуль native/ndi — grandiose).
let curIndex = INDEX, outWin = null, outDisplayId = null;
const { globalShortcut } = require("electron");
function displaysForPage() {
  const { screen } = require("electron");
  const prim = screen.getPrimaryDisplay().id, mine = main && !main.isDestroyed() ? screen.getDisplayMatching(main.getBounds()).id : prim;
  return screen.getAllDisplays().map((d, i) => ({ id: d.id, index: i + 1, label: d.label || ("Дисплей " + (i + 1)), w: Math.round(d.bounds.width * (d.scaleFactor || 1)), h: Math.round(d.bounds.height * (d.scaleFactor || 1)),
    scale: d.scaleFactor, hz: d.displayFrequency || 0, primary: d.id === prim, current: d.id === mine, busy: d.id === outDisplayId }));
}
function toMain(ch, data) { if (main && !main.isDestroyed()) main.webContents.send(ch, data); }
function openOutput(displayId) {
  const { screen } = require("electron");
  const d = screen.getAllDisplays().find((x) => x.id === displayId) || screen.getAllDisplays()[0];
  const b = d.bounds, toSelf = main && !main.isDestroyed() && screen.getDisplayMatching(main.getBounds()).id === d.id;
  if (outWin && !outWin.isDestroyed()) { outWin.removeAllListeners("closed"); outWin.destroy(); }
  outWin = new BrowserWindow({
    x: b.x, y: b.y, width: b.width, height: b.height, frame: false, backgroundColor: "#000000", show: false, fullscreenable: true,
    alwaysOnTop: !toSelf, skipTaskbar: !toSelf, autoHideMenuBar: true, title: "TC Sync — вывод",
    webPreferences: { preload: PRELOAD, contextIsolation: false, nodeIntegration: false, sandbox: false, spellcheck: false, backgroundThrottling: false }
  });
  outDisplayId = d.id;
  outWin.setMenu(null);
  outWin.loadFile(curIndex, { query: { out: "screen" } });
  outWin.once("ready-to-show", () => {
    if (!outWin || outWin.isDestroyed()) return;
    outWin.setBounds(b);
    if (MAC) outWin.setSimpleFullScreen(true); else outWin.setFullScreen(true);
    outWin.showInactive();
    if (main && !main.isDestroyed()) main.focus();
  });
  try { globalShortcut.unregister("CommandOrControl+Shift+D"); globalShortcut.register("CommandOrControl+Shift+D", () => { if (outWin && !outWin.isDestroyed()) outWin.close(); }); } catch (x) { /* занято другой программой */ }
  outWin.on("closed", () => { try { globalShortcut.unregister("CommandOrControl+Shift+D"); } catch (x) { /* */ } outWin = null; outDisplayId = null; toMain("tc-out-closed"); });
  return { ok: true, display: { id: d.id, w: Math.round(b.width * (d.scaleFactor || 1)), h: Math.round(b.height * (d.scaleFactor || 1)) } };
}
// NDI
let ndiLib = null, ndiErr = "";
function loadNdi() {
  if (ndiLib || ndiErr) return ndiLib;
  try { ndiLib = require(path.join(__dirname, "native", "ndi", "index.js")); }
  catch (e) { ndiErr = WIN ? "модуль NDI не загрузился: " + (e && e.message || e) : "NDI пока есть только в версии для Windows"; }
  return ndiLib;
}
const ndi = { win: null, sender: null, timer: null, statusTimer: null, frame: null, busy: false, cfg: null, frames: 0 };
function fpsRatio(f) { const map = { 23.976: [24000, 1001], 29.97: [30000, 1001], 59.94: [60000, 1001] }; return map[f] || [Math.round(f * 1000), 1000]; }
async function stopNdi() {
  clearInterval(ndi.timer); clearInterval(ndi.statusTimer); ndi.timer = ndi.statusTimer = null; ndi.frame = null;
  if (ndi.win && !ndi.win.isDestroyed()) ndi.win.destroy();
  ndi.win = null;
  const sn = ndi.sender; ndi.sender = null;
  if (sn) { try { await sn.destroy(); } catch (x) { /* */ } }
  toMain("tc-ndi-status", { on: false });
}
async function startNdi(cfg) {
  const lib = loadNdi();
  if (!lib) return { ok: false, error: ndiErr };
  await stopNdi();
  cfg = Object.assign({ name: "TC Sync", w: 1920, h: 1080, fps: 25, alpha: false }, cfg);
  const ev = (v, d) => Math.max(16, Math.min(7680, Math.round((Number(v) || d) / 2) * 2));
  cfg.w = ev(cfg.w, 1920); cfg.h = ev(cfg.h, 1080); cfg.fps = Number(cfg.fps) || 25;
  ndi.cfg = cfg; ndi.frames = 0;
  try { ndi.sender = await lib.send({ name: String(cfg.name || "TC Sync"), clockVideo: false, clockAudio: false }); }
  catch (e) { return { ok: false, error: "NDI не запустился: " + (e && e.message || e) }; }
  const { screen } = require("electron");
  const sf = screen.getPrimaryDisplay().scaleFactor || 1;
  ndi.win = new BrowserWindow({
    show: false, frame: false, useContentSize: true, enableLargerThanScreen: true,
    width: Math.round(cfg.w / sf), height: Math.round(cfg.h / sf), backgroundColor: cfg.alpha ? "#00000000" : "#000000", transparent: !!cfg.alpha,
    webPreferences: { offscreen: true, preload: PRELOAD, contextIsolation: false, nodeIntegration: false, sandbox: false, backgroundThrottling: false }
  });
  ndi.win.webContents.setFrameRate(Math.ceil(cfg.fps));
  let fixed = 0;
  ndi.win.webContents.on("paint", (_e, _dirty, image) => {
    const sz = image.getSize();
    if (!sz.width || !sz.height) return;
    // масштаб экрана Windows (125 %, 150 %) меняет размер кадра — подгоняем окно, чтобы NDI шёл ровно в заданном разрешении
    if ((sz.width !== cfg.w || sz.height !== cfg.h) && fixed < 3 && ndi.win && !ndi.win.isDestroyed()) {
      fixed++;
      const [cw, ch] = ndi.win.getContentSize();
      ndi.win.setContentSize(Math.max(1, Math.round(cw * cfg.w / sz.width)), Math.max(1, Math.round(ch * cfg.h / sz.height)));
      return;
    }
    let img = image;
    if (sz.width !== cfg.w || sz.height !== cfg.h) img = image.resize({ width: cfg.w, height: cfg.h, quality: "good" });
    const buf = img.toBitmap();
    // альфа: цвет из окна домножен на альфу — NDI ждёт обычный цвет
    if (cfg.alpha) for (let i = 0; i < buf.length; i += 4) { const a = buf[i + 3]; if (a && a < 255) { const k = 255 / a; buf[i] = Math.min(255, buf[i] * k); buf[i + 1] = Math.min(255, buf[i + 1] * k); buf[i + 2] = Math.min(255, buf[i + 2] * k); } }
    ndi.frame = { w: cfg.w, h: cfg.h, buf };
  });
  ndi.win.loadFile(curIndex, { query: { out: "ndi", alpha: cfg.alpha ? "1" : "0" } });
  const [N, D] = fpsRatio(cfg.fps);
  // кадры уходят с постоянной частотой: NDI-приёмники любят ровный поток, даже если картинка стоит
  ndi.timer = setInterval(async () => {
    const f = ndi.frame;
    if (!f || ndi.busy || !ndi.sender) return;
    ndi.busy = true;
    try {
      await ndi.sender.video({ xres: f.w, yres: f.h, frameRateN: N, frameRateD: D, fourCC: lib.FOURCC_BGRA,
        pictureAspectRatio: f.w / f.h, frameFormatType: lib.FORMAT_TYPE_PROGRESSIVE, lineStrideBytes: f.w * 4, data: f.buf });
      ndi.frames++;
    } catch (x) { /* пропускаем кадр */ }
    ndi.busy = false;
  }, 1000 / cfg.fps);
  ndi.statusTimer = setInterval(() => {
    if (!ndi.sender) return;
    let conns = 0, name = cfg.name;
    try { conns = ndi.sender.connections(); } catch (x) { /* */ }
    try { name = ndi.sender.sourcename(); } catch (x) { /* */ }
    toMain("tc-ndi-status", { on: true, name, connections: conns, w: cfg.w, h: cfg.h, fps: cfg.fps, frames: ndi.frames });
  }, 1000);
  return { ok: true };
}
function outTargets() { return [outWin, ndi.win].filter((w) => w && !w.isDestroyed()); }
function reloadOutputs() {   // новая страница (обновление) — окна вывода тоже на неё
  if (outWin && !outWin.isDestroyed()) outWin.loadFile(curIndex, { query: { out: "screen" } });
  if (ndi.win && !ndi.win.isDestroyed()) ndi.win.loadFile(curIndex, { query: { out: "ndi", alpha: ndi.cfg && ndi.cfg.alpha ? "1" : "0" } });
}
ipcMain.handle("tc-displays", () => displaysForPage());
ipcMain.handle("tc-out-open", (e, id) => openOutput(id));
ipcMain.handle("tc-out-close", () => { if (outWin && !outWin.isDestroyed()) outWin.close(); return true; });
ipcMain.handle("tc-out-state", () => ({ open: !!(outWin && !outWin.isDestroyed()), display: outDisplayId, ndi: !!ndi.sender }));
ipcMain.on("tc-out-data", (e, d) => { for (const w of outTargets()) { try { w.webContents.send("tc-out-data", d); } catch (x) { /* закрыто */ } } });
ipcMain.handle("tc-ndi-caps", () => { loadNdi(); return { ndi: !!ndiLib, error: ndiErr }; });
ipcMain.handle("tc-ndi-start", (e, cfg) => startNdi(cfg || {}));
ipcMain.handle("tc-ndi-stop", () => stopNdi().then(() => true));
app.on("will-quit", () => { try { globalShortcut.unregisterAll(); } catch (x) { /* */ } });

function createMain() {
  const { screen } = require("electron");
  const wa = screen.getPrimaryDisplay().workArea;
  main = new BrowserWindow({
    x: wa.x, y: wa.y, width: Math.min(wa.width, 1600), height: Math.min(wa.height, 1000),
    minWidth: Math.min(1000, wa.width), minHeight: Math.min(640, wa.height),
    backgroundColor: "#0f1115", title: APP_TITLE, icon: ICON, show: false,
    webPreferences: { preload: PRELOAD, contextIsolation: false, nodeIntegration: false, sandbox: false, spellcheck: false, backgroundThrottling: false }
  });
  main.once("ready-to-show", () => { main.maximize(); main.show(); });
  main.on("page-title-updated", (e) => { e.preventDefault(); main.setTitle(APP_TITLE); });
  main.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) shell.openExternal(url);
    return { action: "deny" };
  });
  main.on("closed", () => { main = null; app.quit(); });
  curIndex = pickIndex();
  main.loadFile(curIndex);
  if (process.env.TC_SELFTEST) selftest(process.env.TC_SELFTEST);
}

// Самопроверка для автосборки: TC_SELFTEST=<папка>.
// Программа грузится; декодер LTC разбирает сгенерированный сигнал 25 и 30 к/с;
// пресет уходит по OSC на 127.0.0.1 — проверяем, что пакеты дошли и в них верные адреса и типы.
function selftest(dir) {
  const fs = require("fs");
  const rep = { ok: false };
  const done = () => { try { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, "selftest.json"), JSON.stringify(rep, null, 1)); } catch (e) { /* нет папки */ } app.exit(rep.ok ? 0 : 1); };
  setTimeout(() => { rep.timeout = true; done(); }, 90000);
  const got = [];
  const rx = dgram.createSocket("udp4");
  rx.on("message", (m) => {
    const z = m.indexOf(0), addr = m.slice(0, z).toString();
    const t0 = Math.ceil((z + 1) / 4) * 4, t1 = m.indexOf(0, t0), tags = m.slice(t0, t1).toString();
    const d0 = Math.ceil((t1 + 1) / 4) * 4;
    const val = tags === ",i" ? m.readInt32BE(d0) : tags === ",f" ? Math.round(m.readFloatBE(d0) * 1000) / 1000 : null;
    got.push({ addr, tags, val });
  });
  rx.bind(0, "127.0.0.1", () => {
    const port = rx.address().port;
    main.webContents.once("did-finish-load", async () => {
      const js = (code) => main.webContents.executeJavaScript(code, true);
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      try {
        await wait(1500);
        rep.version = await js("APP_VERSION");
        rep.native = await js("NATIVE");
        rep.background = await js("getComputedStyle(document.body).backgroundColor");
        rep.cues = await js("state.cues.length");
        rep.ltc = await js("tcSelfTestLtc()");
        rep.oscSentInPage = await js(`tcSelfTestOsc(${port})`);
        await wait(1500);
        rep.oscReceived = got;
        rep.updateKind = updateKind();
        rep.audio = await js("tcSelfTestAudio()");
        const ltcOk = rep.ltc && rep.ltc["25"] && rep.ltc["25"].last === "01:02:04:07" && rep.ltc["30"] && rep.ltc["30"].last === "01:02:04:02";
        const oscOk = got.some((p) => p.addr === "/composition/columns/2/connect" && p.tags === ",i" && p.val === 1)
                   && got.some((p) => p.addr === "/composition/layers/1/video/opacity/values" && p.tags === ",f" && p.val === 0.5);
        rep.ltcOk = !!ltcOk; rep.oscOk = !!oscOk;
        rep.audioOk = !!(rep.audio && rep.audio.ok);   // блоки звука идут из звукового потока
        // 5.3.0: вывод на экран и NDI — окно открывается, получает таймкод от главного окна
        try {
          const ds = displaysForPage(); rep.displays = ds.length;
          const o = openOutput(ds[0].id); await wait(2500);
          await js("tcOutSelfTest()");
          await wait(800);
          rep.outTc = outWin && !outWin.isDestroyed() ? await outWin.webContents.executeJavaScript("(document.getElementById('toTc')||{}).textContent||''", true) : "нет окна";
          rep.outOk = !!(o && o.ok) && /^\d\d:\d\d:\d\d/.test(rep.outTc);
          if (outWin && !outWin.isDestroyed()) outWin.close();
          loadNdi(); rep.ndi = ndiLib ? "загружен" : ndiErr;
          if (ndiLib) {
            const r = await startNdi({ name: "TC Sync selftest", w: 640, h: 360, fps: 25 }); await wait(2500);
            rep.ndiFrames = ndi.frames; rep.ndiOk = !!(r && r.ok) && ndi.frames > 0; if (!r.ok) rep.ndiError = r.error;
            await stopNdi();
          }
        } catch (x) { rep.outError = String(x && x.stack || x); }
        rep.ok = rep.native === true && rep.ltcOk && rep.oscOk && (rep.audioOk || process.platform === "darwin") && rep.outOk !== false && (!WIN || rep.ndiOk !== false);
      } catch (e) { rep.error = String(e && e.stack || e); }
      try { rx.close(); } catch (x) { /* закрыт */ }
      done();
    });
  });
}

// ---- ОБНОВЛЕНИЕ (как в «Генераторе масок» и ProStage Timer). Windows с установкой — тихо ставит новый установщик поверх
// и перезапускается; без установки — новая версия рядом со старой и запускается; Mac — ZIP: замена программы на месте.
const updateKind = () => MAC ? "mac" : process.env.PORTABLE_EXECUTABLE_DIR ? "portable" : "setup";
ipcMain.handle("tc-update-kind", () => updateKind());
function dlNode(url, tmp, onProg, hops) {
  const https = require("https"), fs = require("fs");
  return new Promise((res, rej) => {
    const rq = https.get(url, { headers: { "User-Agent": FILE_BASE + "/" + app.getVersion(), Accept: "application/octet-stream" }, timeout: 30000 }, (r) => {
      if (r.statusCode >= 300 && r.statusCode < 400 && r.headers.location) {
        r.resume();
        if ((hops || 0) > 6) return rej(new Error("слишком много переадресаций"));
        return dlNode(new URL(r.headers.location, url).toString(), tmp, onProg, (hops || 0) + 1).then(res, rej);
      }
      if (r.statusCode !== 200) { r.resume(); return rej(new Error("ответ сервера " + r.statusCode)); }
      const total = +r.headers["content-length"] || 0, w = fs.createWriteStream(tmp);
      let got = 0, last = 0;
      r.on("data", (d) => { got += d.length; const now = Date.now(); if (onProg && now - last > 200) { last = now; onProg(total ? got / total : -1); } });
      r.on("error", rej); w.on("error", rej);
      w.on("finish", () => (total && got !== total ? rej(new Error("файл скачался не целиком")) : res(got)));
      r.pipe(w);
    });
    rq.on("timeout", () => rq.destroy(new Error("нет ответа от сервера")));
    rq.on("error", rej);
  });
}
async function dlElectron(url, tmp, onProg) {
  const fs = require("fs");
  const r = await net.fetch(url, { redirect: "follow", credentials: "omit", headers: { "User-Agent": FILE_BASE + "/" + app.getVersion() } });
  if (!r.ok) throw new Error("ответ сервера " + r.status);
  const total = +r.headers.get("content-length") || 0, w = fs.createWriteStream(tmp), rd = r.body.getReader();
  let got = 0, last = 0;
  for (;;) {
    const { done, value } = await rd.read();
    if (done) break;
    if (!w.write(Buffer.from(value))) await new Promise((res) => w.once("drain", res));
    got += value.length;
    const now = Date.now();
    if (onProg && now - last > 200) { last = now; onProg(total ? got / total : -1); }
  }
  await new Promise((res, rej) => w.end((e) => (e ? rej(e) : res())));
  if (total && got !== total) throw new Error("файл скачался не целиком");
}
async function download(url, dest, onProg) {
  const fs = require("fs"), tmp = dest + ".part";
  try { await dlNode(url, tmp, onProg); }
  catch (e1) {
    try { await dlElectron(url, tmp, onProg); }
    catch (e2) { try { fs.unlinkSync(tmp); } catch (x) { /* нет файла */ } throw new Error("не скачалось: " + (e1.message || e1) + "; вторая попытка: " + (e2.message || e2)); }
  }
  fs.renameSync(tmp, dest);
  if (onProg) onProg(1);
  return dest;
}
function sha256File(f) {
  return new Promise((res, rej) => { const h = require("crypto").createHash("sha256"), s = require("fs").createReadStream(f); s.on("data", (d) => h.update(d)); s.on("end", () => res(h.digest("hex"))); s.on("error", rej); });
}
async function checkSha(f, want) {
  if (!/^[0-9a-f]{64}$/i.test(want || "")) return;
  const got = await sha256File(f);
  if (got.toLowerCase() !== want.toLowerCase()) { try { require("fs").unlinkSync(f); } catch (x) { /* уже нет */ } throw new Error("файл повреждён при скачивании (не сошлась контрольная сумма) — попробуйте ещё раз"); }
}
async function macInstallZip(zip) {
  const fs = require("fs"), os = require("os"), { execFile, spawn } = require("child_process");
  const run = (cmd, args) => new Promise((res, rej) => execFile(cmd, args, (err, so, se) => (err ? rej(new Error(String(se || err.message).trim())) : res(so))));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tc-upd-"));
  await run("/usr/bin/ditto", ["-x", "-k", zip, dir]);
  const neu = fs.readdirSync(dir).filter((n) => n.endsWith(".app")).map((n) => path.join(dir, n))[0];
  if (!neu) throw new Error("в архиве нет программы");
  const cur = path.resolve(app.getPath("exe"), "..", "..", "..");
  let canWrite = /\.app$/.test(cur) && !cur.startsWith("/Volumes/");
  try { fs.accessSync(path.dirname(cur), fs.constants.W_OK); fs.accessSync(cur, fs.constants.W_OK); } catch (x) { canWrite = false; }
  if (!canWrite) { shell.showItemInFolder(neu); return "mac-manual"; }
  const q = (s) => "'" + String(s).replace(/'/g, "'\\''") + "'";
  const sh = path.join(dir, "install.sh");
  fs.writeFileSync(sh, [
    "#!/bin/sh",
    "while kill -0 " + process.pid + " 2>/dev/null; do sleep 0.3; done",
    "rm -rf " + q(cur + ".old"),
    "mv " + q(cur) + " " + q(cur + ".old") + " && /usr/bin/ditto " + q(neu) + " " + q(cur) + " && rm -rf " + q(cur + ".old") + " || { rm -rf " + q(cur) + "; mv " + q(cur + ".old") + " " + q(cur) + "; }",
    "/usr/bin/xattr -dr com.apple.quarantine " + q(cur) + " 2>/dev/null",
    "/usr/bin/open " + q(cur),
    "rm -rf " + q(dir)
  ].join("\n") + "\n", { mode: 0o755 });
  spawn("/bin/sh", [sh], { detached: true, stdio: "ignore" }).unref();
  setTimeout(() => app.quit(), 400);
  return "mac";
}
// обновление только страницы программы (exe не меняется — антивирус не переспрашивает)
// → "ui" — готово, окно перезагружается; "shell" — новой версии нужна новая оболочка (ставим полный установщик)
ipcMain.handle("tc-ui-update", async (e, u) => {
  const fs = require("fs"), os = require("os");
  const name = String(u && u.name || ""), url = String(u && u.url || "");
  if (!url.startsWith("https://github.com/" + REPO + "/releases/download/") || !/^TC-Sync-Web-[\d.]+\.html$/.test(name)) throw new Error("неверная ссылка обновления");
  const prog = (p) => { try { e.sender.send("tc-update-progress", p); } catch (x) { /* окно закрыто */ } };
  const f = await download(url, path.join(os.tmpdir(), name), prog);
  await checkSha(f, u.sha256);
  const txt = fs.readFileSync(f, "utf8"), info = htmlInfo(txt);
  try { fs.unlinkSync(f); } catch (x) { /* уже нет */ }
  if (!info.v || !/<html/i.test(txt)) throw new Error("скачанный файл не похож на программу");
  if (info.sh > SHELL_API) return "shell";
  fs.mkdirSync(uiDir(), { recursive: true });
  const dst = path.join(uiDir(), "index.html");
  fs.writeFileSync(dst + ".tmp", txt); fs.renameSync(dst + ".tmp", dst);
  setTimeout(() => { curIndex = dst; if (main) main.loadFile(dst); reloadOutputs(); }, 400);
  return "ui";
});
ipcMain.handle("tc-update", async (e, u) => {
  const { spawn } = require("child_process"), os = require("os");
  const name = String(u && u.name || "").replace(/[\\/:*?"<>|]/g, "_"), url = String(u && u.url || "");
  if (!url.startsWith("https://github.com/" + REPO + "/releases/download/") || !name) throw new Error("неверная ссылка обновления");
  const prog = (p) => { try { e.sender.send("tc-update-progress", p); } catch (x) { /* окно закрыто */ } };
  const kind = updateKind();
  if (kind === "mac") {
    if (/\.zip$/i.test(name)) {
      const f = await download(url, path.join(os.tmpdir(), name), prog);
      await checkSha(f, u.sha256);
      return macInstallZip(f);
    }
    const f = await download(url, path.join(app.getPath("downloads"), name), prog);
    await checkSha(f, u.sha256);
    await shell.openPath(f);
    return "mac-dmg";
  }
  if (kind === "portable") {
    const f = await download(url, path.join(process.env.PORTABLE_EXECUTABLE_DIR, name), prog);
    await checkSha(f, u.sha256);
    spawn(f, [], { detached: true, stdio: "ignore" }).unref();
    setTimeout(() => app.quit(), 500);
    return "portable";
  }
  const f = await download(url, path.join(os.tmpdir(), name), prog);
  await checkSha(f, u.sha256);
  spawn(f, ["/S", "--updated", "--force-run"], { detached: true, stdio: "ignore" }).unref();
  setTimeout(() => app.quit(), 500);
  return "setup";
});

app.on("second-instance", () => { if (main) { if (main.isMinimized()) main.restore(); main.focus(); } });

// таймкод и срабатывания не должны засыпать вместе с системой
app.commandLine.appendSwitch("disable-background-timer-throttling");
app.commandLine.appendSwitch("disable-renderer-backgrounding");
// Windows: часть драйверов USB-звуковых карт не запускается в изолированном звуковом процессе Chromium
// («NotReadableError: Could not start audio source»), хотя в обычных программах работает.
// Звук со входа читаем без этой изоляции — так же, как настройка AudioSandboxEnabled=false в Chrome.


app.whenReady().then(() => {
  if (!FIRST) return;
  Menu.setApplicationMenu(MAC ? Menu.buildFromTemplate([
    { label: APP_TITLE, submenu: [{ role: "about", label: "О программе" }, { type: "separator" }, { role: "hide", label: "Скрыть" }, { role: "hideOthers", label: "Скрыть остальные" }, { role: "unhide", label: "Показать все" }, { type: "separator" }, { role: "quit", label: "Завершить " + APP_TITLE }] },
    { label: "Правка", submenu: [{ role: "undo", label: "Отменить" }, { role: "redo", label: "Повторить" }, { type: "separator" }, { role: "cut", label: "Вырезать" }, { role: "copy", label: "Копировать" }, { role: "paste", label: "Вставить" }, { role: "selectAll", label: "Выбрать всё" }] },
    { label: "Окно", submenu: [{ role: "minimize", label: "Свернуть" }, { role: "zoom", label: "Изменить масштаб" }, { role: "togglefullscreen", label: "Во весь экран" }] }
  ]) : null);
  session.defaultSession.setPermissionRequestHandler((wc, perm, cb) => cb(perm === "media" || perm === "clipboard-sanitized-write" || perm === "fullscreen"));
  session.defaultSession.setPermissionCheckHandler((wc, perm) => perm === "media" || perm === "clipboard-sanitized-write" || perm === "fullscreen");
  powerSaveBlocker.start("prevent-app-suspension");
  createMain();
  const { screen } = require("electron");
  screen.on("display-removed", (e, d) => {
    if (outWin && !outWin.isDestroyed() && d.id === outDisplayId) outWin.close();
    setTimeout(() => toMain("tc-displays-changed", { kind: "removed", label: d.label || "" }), 300);
  });
  screen.on("display-added", (e, d) => setTimeout(() => toMain("tc-displays-changed", { kind: "added", label: d.label || "" }), 300));
  screen.on("display-metrics-changed", () => setTimeout(() => toMain("tc-displays-changed", { kind: "changed" }), 300));
});
app.on("window-all-closed", () => app.quit());
