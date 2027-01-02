// Генератор таймкода (VIDEO LAND) — настольная версия (Windows / Mac), оболочка Electron.
// Внутри — та же программа, что в браузере (web/index.html). Оболочка добавляет:
//   • отправку Art-Net Timecode и OSC прямо по UDP (в браузере для этого нужен мост tc-bridge.js);
//   • MIDI Time Code через системные MIDI-порты (loopMIDI / IAC) без запросов разрешения;
//   • сохранение WAV и пресетов через обычное окно «Сохранить»;
//   • автообновление с GitHub (выпуски gen-v…), как в TC Sync: сначала только страница программы, иначе полный установщик.
// Это ОТДЕЛЬНАЯ программа от Resolume TC Sync PRO, у неё свой appId, свои папки данных и свои выпуски.
"use strict";
const { app, BrowserWindow, Menu, session, shell, ipcMain, net, dialog, powerSaveBlocker, screen, globalShortcut } = require("electron");
const path = require("path");
const dgram = require("dgram");

const APP_TITLE = "Генератор таймкода";
const INDEX = path.join(__dirname, "web", "index.html");
const PRELOAD = path.join(__dirname, "preload.js");
const ICON = path.join(__dirname, "build", "icon.png");
const MAC = process.platform === "darwin";
const WIN = process.platform === "win32";
const REPO = "slavahoh1976-ops/tc-sync";
const FILE_BASE = "TC-Generator";
const SHELL_API = 3;   // 2: поиск в сети (scan.js); 3: экран режиссёра на дисплей и NDI   // уровень возможностей оболочки: если странице нужны новые — увеличить здесь и в <meta name="tcg-shell">
const uiDir = () => path.join(app.getPath("userData"), "ui");
function htmlInfo(txt) {
  const v = (String(txt).match(/const APP_VERSION = "([\d.]+)"/) || [])[1] || "";
  const sh = +((String(txt).match(/<meta name="tcg-shell" content="(\d+)"/) || [])[1] || 1);
  return { v, sh };
}
function verNewer(a, b) {
  const pa = String(a).split(".").map(Number), pb = String(b).split(".").map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) { const x = pa[i] || 0, y = pb[i] || 0; if (x !== y) return x > y; }
  return false;
}
function pickIndex() {
  const fs = require("fs");
  if (process.env.TCG_SELFTEST) return INDEX;
  try {
    const f = path.join(uiDir(), "index.html");
    if (!fs.existsSync(f)) return INDEX;
    const u = htmlInfo(fs.readFileSync(f, "utf8")), b = htmlInfo(fs.readFileSync(INDEX, "utf8"));
    if (u.v && u.sh <= SHELL_API && verNewer(u.v, b.v)) return f;
    try { fs.unlinkSync(f); } catch (x) { /* не страшно */ }
  } catch (x) { /* читаем встроенную */ }
  return INDEX;
}

const FIRST = app.requestSingleInstanceLock();
if (!FIRST) app.quit();
let main = null;
let out = null;       // окно выхода — экран режиссёра
let outDisp = null;   // id дисплея, на котором стоит выход

// ---------------- UDP: Art-Net и OSC ----------------
let udp = null;
function udpSock() {
  if (udp) return udp;
  udp = dgram.createSocket({ type: "udp4", reuseAddr: true });
  udp.on("error", (e) => { try { udp.close(); } catch (x) { /* закрыт */ } udp = null; console.error("UDP:", e); });
  udp.bind(0, () => { try { udp.setBroadcast(true); } catch (x) { /* нет broadcast */ } });
  return udp;
}
let lastErr = 0;
ipcMain.on("tcg-udp", (e, host, port, data) => {
  host = String(host || "").trim(); port = port | 0;
  if (!/^[a-zA-Z0-9.\-:]{1,253}$/.test(host) || !(port > 0 && port < 65536) || !data) return;
  try {
    udpSock().send(Buffer.from(data), port, host, (err) => {
      if (err && Date.now() - lastErr > 3000) { lastErr = Date.now(); try { e.sender.send("tcg-net-error", host + ":" + port + " — " + (err.code || err.message)); } catch (x) { /* окно закрыто */ } }
    });
  } catch (x) { /* сокет пересоздастся */ }
});

// ---------------- Поиск в сети: Resolume и устройства Art-Net ----------------
let scanBusy = null;
ipcMain.handle("tcg-scan", (e, o) => { if (!scanBusy) scanBusy = require("./scan").scan(o || {}).finally(() => { scanBusy = null; }); return scanBusy; });

// ---------------- Сохранение файлов ----------------
ipcMain.handle("tcg-save", async (e, f) => {
  const fs = require("fs");
  const name = String(f && f.name || "file").replace(/[\\/:*?"<>|]/g, "_");
  const ext = path.extname(name).slice(1).toLowerCase();
  const r = await dialog.showSaveDialog(main, {
    title: "Сохранить", defaultPath: path.join(app.getPath("documents"), name),
    filters: ext ? [{ name: ext.toUpperCase(), extensions: [ext] }, { name: "Все файлы", extensions: ["*"] }] : []
  });
  if (r.canceled || !r.filePath) return null;
  fs.writeFileSync(r.filePath, Buffer.from(f.data));
  return r.filePath;
});

// дисплеи для страницы: window.getScreenDetails (логические пиксели, как у Chrome)
function displaysForPage() {
  const prim = screen.getPrimaryDisplay().id;
  return screen.getAllDisplays().map((d, i) => ({
    id: String(d.id),
    label: d.label || "Дисплей " + (i + 1),
    left: d.bounds.x, top: d.bounds.y, width: d.bounds.width, height: d.bounds.height,
    availLeft: d.workArea.x, availTop: d.workArea.y, availWidth: d.workArea.width, availHeight: d.workArea.height,
    devicePixelRatio: d.scaleFactor || 1,
    isPrimary: d.id === prim,
    isInternal: !!d.internal
  }));
}
// дисплеи для меню «Видеовыход» — как в VLP: номер, имя, реальные пиксели, масштаб, частота, где окно программы
function displaysInfo() {
  const prim = screen.getPrimaryDisplay().id;
  const mine = main && !main.isDestroyed() ? screen.getDisplayMatching(main.getBounds()).id : prim;
  return screen.getAllDisplays().map((d, i) => ({
    id: String(d.id), index: i + 1, label: d.label || "Дисплей " + (i + 1),
    w: Math.round(d.bounds.width * (d.scaleFactor || 1)), h: Math.round(d.bounds.height * (d.scaleFactor || 1)),
    scale: d.scaleFactor || 1, hz: d.displayFrequency || 0, primary: d.id === prim, current: d.id === mine,
    busy: d.id === outDisp, internal: !!d.internal
  }));
}
function sendDisplays() {
  if (main && !main.isDestroyed()) main.webContents.send("tcg-displays", displaysForPage());
}
function sendOutState() {
  if (main && !main.isDestroyed()) main.webContents.send("tcg-output-state", { open: !!(out && !out.isDestroyed()), displayId: outDisp == null ? null : String(outDisp) });
}

// ВИДЕОВЫХОД — как в VLP: окно без рамки ровно по выбранному дисплею, поверх всего (кроме случая, когда это экран
// самой программы — тогда до неё можно добраться Alt+Tab). Ctrl+Shift+D (⌘+Shift+D) гасит выход, даже если он закрыл программу.
function openOutput(displayId) {
  const d = screen.getAllDisplays().find((x) => String(x.id) === String(displayId));
  if (!d) return { ok: false, error: "Дисплей не найден — его отключили?" };
  const toSelf = !!(main && !main.isDestroyed() && screen.getDisplayMatching(main.getBounds()).id === d.id);
  if (out && !out.isDestroyed()) out.destroy();
  const b = d.bounds;
  const win = new BrowserWindow({
    x: b.x, y: b.y, width: b.width, height: b.height, show: false, frame: false, resizable: false, movable: false,
    minimizable: false, maximizable: false, fullscreenable: false, hasShadow: false, enableLargerThanScreen: true,
    skipTaskbar: !toSelf, focusable: toSelf, alwaysOnTop: !toSelf,
    backgroundColor: "#000000", title: "Окно режиссёра — " + APP_TITLE,
    webPreferences: { preload: PRELOAD, contextIsolation: false, nodeIntegration: false, sandbox: false, spellcheck: false, backgroundThrottling: false }
  });
  out = win; outDisp = d.id;
  win.setMenuBarVisibility(false);
  win.on("page-title-updated", (e) => e.preventDefault());
  win.loadFile(pickIndex(), { query: { output: "1" } });
  win.once("ready-to-show", () => {
    if (win.isDestroyed()) return;
    if (!toSelf) win.setAlwaysOnTop(true, "screen-saver");
    if (MAC && !toSelf) win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    win.setBounds(b, false);
    if (toSelf) { win.show(); win.focus(); } else win.showInactive();
    // Windows иногда подправляет окно при показе — ставим ещё раз
    setTimeout(() => { if (!win.isDestroyed()) win.setBounds(b, false); }, 150);
    if (!toSelf && main && !main.isDestroyed()) main.focus();
  });
  try { globalShortcut.unregister("CommandOrControl+Shift+D"); globalShortcut.register("CommandOrControl+Shift+D", () => closeOutput()); } catch (e) { /* занято другой программой */ }
  win.on("closed", () => {
    if (out === win) {
      out = null; outDisp = null;
      try { globalShortcut.unregister("CommandOrControl+Shift+D"); } catch (e) { /* нет */ }
      sendOutState();
    }
  });
  sendOutState();
  return { ok: true, display: { id: String(d.id), w: Math.round(b.width * d.scaleFactor), h: Math.round(b.height * d.scaleFactor) } };
}
function closeOutput() {
  if (out && !out.isDestroyed()) out.close();
}
// дисплей отключили — выход убираем сразу, чтобы система не «уронила» его на экран с программой
function hideLost() {
  if (!out || out.isDestroyed() || outDisp === null) return;
  if (!screen.getAllDisplays().some((d) => d.id === outDisp)) closeOutput();
}

ipcMain.handle("tcg-displays", () => displaysForPage());
ipcMain.handle("tcg-displays-info", () => displaysInfo());
ipcMain.handle("tcg-output-open", (e, id) => openOutput(id));
ipcMain.on("tcg-output-close", () => closeOutput());

// ---- NDI — как в VLP: невидимое окно выхода (offscreen) рисует таймкод в разрешении потока, кадры BGRA
// с постоянной частотой уходят в сеть. Модуль — grandiose (NDI SDK 6) в native/ndi. Windows и Mac.
const ndi = { M: null, loadErr: "", sender: null, win: null, cfg: null, frame: null, busy: false, frames: 0, timer: null, sendErr: "" };
function loadNdiMod() {
  if (ndi.M || ndi.loadErr) return ndi.M;
  try {
    const M = require(path.join(__dirname, "native", "ndi", "index.js"));
    // NDIlib_initialize — по правилам NDI SDK обязателен до любой работы с NDI
    if (M.isSupportedCPU && !M.isSupportedCPU()) throw new Error("процессор не поддерживает NDI");
    if (M.initialize && M.initialize() === false) throw new Error("NDI не запустился (NDIlib_initialize)");
    ndi.M = M;
  } catch (e) {
    const msg = String(e && e.message || e);
    // старая macOS: библиотека NDI 6 собрана для macOS новее (dyld не знает её команды загрузки)
    if (MAC && /0x80000034|LC_DYLD_CHAINED_FIXUPS|no suitable image|Symbol not found|built for (mac|macOS)/i.test(msg)) {
      ndi.loadErr = "библиотека NDI 6 не работает на этой версии macOS (" + require("os").release() + ") — нужна macOS новее";
    } else if (/Cannot find module/i.test(msg)) {
      ndi.loadErr = "модуля NDI нет в этой сборке";
    } else ndi.loadErr = "модуль NDI не загрузился: " + msg.split("\n")[0];
  }
  return ndi.M;
}
function fpsRatio(f) {
  const map = { 23.976: [24000, 1001], 29.97: [30000, 1001], 59.94: [60000, 1001] };
  return map[f] || [Math.round(f * 1000), 1000];
}
async function ndiStop() {
  clearInterval(ndi.timer); ndi.timer = null;
  if (ndi.win && !ndi.win.isDestroyed()) ndi.win.destroy();
  ndi.win = null; ndi.frame = null; ndi.cfg = null; ndi.busy = false;
  const s = ndi.sender; ndi.sender = null;
  if (s && s.destroy) { try { await s.destroy(); } catch (e) { /* уже закрыт */ } }
}
async function ndiStart(cfg) {
  const M = loadNdiMod();
  if (!M) throw new Error(ndi.loadErr);
  ndi.frames = 0; ndi.sendErr = "";
  ndi.sender = await M.send({ name: cfg.name, clockVideo: false, clockAudio: false });
  ndi.cfg = cfg;
  // окно в логических пикселях: масштаб экрана (125 %, 150 %, Retina) увеличит кадр — подгоняем по первым кадрам
  const sf = screen.getPrimaryDisplay().scaleFactor || 1;
  const win = new BrowserWindow({
    show: false, frame: false, useContentSize: true, enableLargerThanScreen: true, skipTaskbar: true,
    width: Math.max(1, Math.round(cfg.width / sf)), height: Math.max(1, Math.round(cfg.height / sf)),
    transparent: cfg.alpha, backgroundColor: cfg.alpha ? "#00000000" : "#000000",
    webPreferences: { offscreen: true, preload: PRELOAD, contextIsolation: false, nodeIntegration: false, sandbox: false, spellcheck: false, backgroundThrottling: false }
  });
  ndi.win = win;
  win.webContents.setFrameRate(Math.ceil(cfg.fps));
  let fixed = 0;
  win.webContents.on("paint", (e, dirty, image) => {
    const sz = image.getSize();
    if (!sz.width || !sz.height) return;
    if ((sz.width !== cfg.width || sz.height !== cfg.height) && fixed < 3 && !win.isDestroyed()) {
      fixed++;
      const [cw, ch] = win.getContentSize();
      win.setContentSize(Math.max(1, Math.round(cw * cfg.width / sz.width)), Math.max(1, Math.round(ch * cfg.height / sz.height)));
      return;
    }
    let img = image;
    if (sz.width !== cfg.width || sz.height !== cfg.height) img = image.resize({ width: cfg.width, height: cfg.height, quality: "good" });
    const buf = img.toBitmap(); // BGRA
    // альфа-канал: из окна цвет приходит домноженным на прозрачность, NDI ждёт обычный — иначе края темнеют
    if (cfg.alpha) for (let k = 0; k < buf.length; k += 4) { const a = buf[k + 3]; if (a && a < 255) { const q = 255 / a; buf[k] = Math.min(255, buf[k] * q); buf[k + 1] = Math.min(255, buf[k + 1] * q); buf[k + 2] = Math.min(255, buf[k + 2] * q); } }
    ndi.frame = { w: cfg.width, h: cfg.height, buf };
  });
  win.loadFile(pickIndex(), { query: { output: "1", ndi: "1", alpha: cfg.alpha ? "1" : "0" } });
  const [N, D] = fpsRatio(cfg.fps);
  const fourCC = cfg.alpha ? M.FOURCC_BGRA : M.FOURCC_BGRX;
  // кадры — с постоянной частотой: приёмники любят ровный поток, даже если картинка стоит
  ndi.timer = setInterval(() => {
    const f = ndi.frame, s = ndi.sender;
    if (!f || !s || ndi.busy) return;
    ndi.busy = true;
    s.video({ xres: f.w, yres: f.h, frameRateN: N, frameRateD: D, fourCC, pictureAspectRatio: f.w / f.h,
      frameFormatType: M.FORMAT_TYPE_PROGRESSIVE, lineStrideBytes: f.w * 4, data: f.buf })
      .then(() => { ndi.frames++; ndi.busy = false; }, (e) => { ndi.sendErr = String(e && e.message || e); ndi.busy = false; });
  }, 1000 / cfg.fps);
}
function ndiStatus() {
  let conn = 0, name = ndi.cfg ? ndi.cfg.name : "";
  try { if (ndi.sender && ndi.sender.connections) conn = ndi.sender.connections(); } catch (e) { /* нет */ }
  try { if (ndi.sender && ndi.sender.sourcename) name = ndi.sender.sourcename(); } catch (e) { /* нет */ }
  const available = !!loadNdiMod();
  return { available, on: !!ndi.sender, frames: ndi.frames, conn, name, err: ndi.sendErr || (available ? "" : ndi.loadErr),
    version: available && ndi.M.version ? (() => { try { return ndi.M.version(); } catch (e) { return ""; } })() : "" };
}
// проверка «как vMix»: найти свой источник в сети и принять из него кадр (самотест сборки)
async function ndiLoopback(timeoutMs) {
  const M = loadNdiMod(), want = ndiStatus().name;
  if (!M || !ndi.sender) return { ok: false, why: "NDI не запущен" };
  let finder = null, recv = null;
  try {
    finder = await M.find({ showLocalSources: true });
    const t0 = Date.now();
    let src = null;
    while (!src && Date.now() - t0 < timeoutMs) {
      try { await finder.wait(1000); } catch (e) { /* нет */ }
      src = (finder.sources() || []).find((x) => x.name === want);
    }
    const seen = (finder.sources() || []).map((x) => x.name);
    if (!src) return { ok: false, why: "источник не найден", want, seen };
    recv = await M.receive({ source: src, colorFormat: M.COLOR_FORMAT_BGRX_BGRA, bandwidth: 100, name: "TC Generator selftest" });
    let frame = null;
    for (let k = 0; k < 8 && !frame; k++) { try { frame = await recv.video(1500); } catch (e) { /* ждём */ } }
    if (!frame) return { ok: false, why: "кадр не пришёл", want };
    let lit = 0; const d = frame.data;
    for (let k = 0; k < d.length; k += 4 * 97) if (d[k] + d[k + 1] + d[k + 2] > 60) lit++;
    return { ok: lit > 0, want, size: frame.xres + "x" + frame.yres, litSamples: lit };
  } catch (e) { return { ok: false, why: String(e && e.message || e) }; }
  finally { try { if (finder && finder.destroy) await finder.destroy(); } catch (e) { /* нет */ } }
}
ipcMain.handle("tcg-ndi", async (e, c) => {
  if (!c) { await ndiStop(); return ndiStatus(); }
  const ev = (v, d) => Math.max(16, Math.min(7680, Math.round((Number(v) || d) / 2) * 2));
  const cfg = {
    name: String(c.name || "Генератор таймкода").trim().slice(0, 60) || "Генератор таймкода",
    width: ev(c.width, 1920), height: ev(c.height, 1080),
    fps: [24, 25, 29.97, 30, 50, 59.94, 60].includes(Number(c.fps)) ? Number(c.fps) : 30,
    alpha: !!c.alpha
  };
  if (ndi.sender && JSON.stringify(ndi.cfg) === JSON.stringify(cfg)) return ndiStatus();
  await ndiStop();
  try { await ndiStart(cfg); }
  catch (err) { await ndiStop(); throw err; }
  return ndiStatus();
});
ipcMain.handle("tcg-ndi-stats", () => ndiStatus());


function createMain() {
  const { screen } = require("electron");
  const wa = screen.getPrimaryDisplay().workArea;
  main = new BrowserWindow({
    width: Math.min(wa.width, 1500), height: Math.min(wa.height, 960),
    minWidth: Math.min(900, wa.width), minHeight: Math.min(600, wa.height),
    backgroundColor: "#0c0e12", title: APP_TITLE, icon: ICON, show: false,
    webPreferences: { preload: PRELOAD, contextIsolation: false, nodeIntegration: false, sandbox: false, spellcheck: false, backgroundThrottling: false }
  });
  main.once("ready-to-show", () => { main.show(); });
  main.on("page-title-updated", (e) => { e.preventDefault(); main.setTitle(APP_TITLE); });
  main.webContents.setWindowOpenHandler(({ url }) => { if (/^https?:/i.test(url)) shell.openExternal(url); return { action: "deny" }; });
  main.on("closed", () => { closeOutput(); ndiStop(); main = null; app.quit(); });
  main.loadFile(pickIndex());
  if (process.env.TCG_SELFTEST) selftest(process.env.TCG_SELFTEST);
}

// Самопроверка для автосборки: TCG_SELFTEST=<папка>.
// Программа грузится; LTC 24/25/29.97 DF/30 генерируется и тут же разбирается декодером;
// Art-Net Timecode и OSC уходят по UDP на 127.0.0.1 — проверяем, что пакеты дошли и верные.
function selftest(dir) {
  const fs = require("fs");
  const rep = { ok: false };
  const done = () => { try { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, "selftest.json"), JSON.stringify(rep, null, 1)); } catch (e) { /* нет папки */ } app.exit(rep.ok ? 0 : 1); };
  setTimeout(() => { rep.timeout = true; done(); }, 150000);
  const got = [];
  const rx = dgram.createSocket("udp4");
  rx.on("message", (m) => {
    if (m.slice(0, 8).toString("latin1") === "Art-Net\0") got.push({ artnet: true, op: m.readUInt16LE(8), tc: [m[17], m[16], m[15], m[14]].join(":"), type: m[18] });
    else { const z = m.indexOf(0); got.push({ osc: m.slice(0, z).toString(), str: m.slice(16).toString().replace(/\0+$/, "") }); }
  });
  rx.bind(0, "127.0.0.1", () => {
    const port = rx.address().port;
    main.webContents.once("did-finish-load", async () => {
      const js = (code) => main.webContents.executeJavaScript(code, true);
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      try {
        await wait(1500);
        rep.native = await js("!!window.TCG_NATIVE");
        rep.version = await js("document.getElementById('tcVerNo').textContent");
        rep.background = await js("getComputedStyle(document.body).backgroundColor");
        rep.ltc = await js("tcgSelfTestLtc()");
        rep.netSentInPage = await js(`tcgSelfTestNet(${port})`);
        await wait(1500);
        rep.received = got.slice();
        // сценарий «Медиасервер»: пресет Art-Net, пуск, поток кадров на 127.0.0.1
        got.length = 0;
        rep.run = await js(`tcgSelfTestRun(${port})`);
        await wait(300);
        const an = got.filter((p) => p.artnet && p.op === 0x9700);
        const fr = an.map((p) => { const [hh, mm, ss, ff] = p.tc.split(":").map(Number); return ((hh * 60 + mm) * 60 + ss) * 25 + ff; });
        rep.stream = { seq: an.map((p) => p.tc).join(" "), packets: an.length, first: an[0] && an[0].tc, last: an.length ? an[an.length - 1].tc : null, rising: fr.every((v, i) => !i || v >= fr[i - 1]) };
        // на сервере сборки без звуковой карты пуск стартует с задержкой — важно, что кадры идут подряд и вперёд
        rep.streamOk = an.length >= 15 && rep.stream.rising && fr[fr.length - 1] - fr[0] >= 12;
        rep.updateKind = updateKind();
        // экран режиссёра: меню видит дисплеи, выход встаёт ровно на дисплей 1 и показывает таймкод (не пульт), затемнение доходит
        rep.menuDisplays = await js("(async () => { document.getElementById('outBtn').click(); await new Promise(r => setTimeout(r, 900)); const n = document.querySelectorAll('#outMenu .op-disp').length; document.getElementById('outBtn').click(); return n; })()");
        const d0 = screen.getAllDisplays()[0];
        rep.openResult = await js(`window.TCG_NATIVE.openOutput(${JSON.stringify(String(d0.id))})`);
        await wait(3500);
        const near = (a, b) => ["x", "y", "width", "height"].every((k) => Math.abs(a[k] - b[k]) <= 2);
        rep.output = out && !out.isDestroyed() ? { visible: out.isVisible(), bounds: out.getBounds(), display: d0.bounds } : null;
        rep.outputOnDisplay = !!(rep.output && rep.output.visible && near(rep.output.bounds, d0.bounds));
        const oj = (c) => out && !out.isDestroyed() ? out.webContents.executeJavaScript(c, true) : Promise.resolve(null);
        rep.outputTc = await oj("(document.querySelector('#tcOutRoot .to-big') || {}).textContent || ''");
        rep.outputShowsPanel = await oj("getComputedStyle(document.querySelector('header')).display !== 'none'");
        rep.outLabel = await js("document.getElementById('outLabel').textContent");
        closeOutput();
        await wait(800);
        rep.outputClosed = !(out && !out.isDestroyed());
        rep.outputOk = rep.outputOnDisplay && /^\d\d:\d\d:\d\d[:;]\d\d$/.test(String(rep.outputTc)) && rep.outputShowsPanel === false && rep.outputClosed;
        // NDI: включается, кадры уходят, программа сама находит свой источник в сети и принимает кадр (как vMix)
        rep.ndiAvailable = !!loadNdiMod();
        if (rep.ndiAvailable) {
          rep.ndiOn = await js("window.TCG_NATIVE.ndi({ name: 'TCG selftest', width: 1280, height: 720, fps: 25, alpha: false }).then(s => s.on)");
          await wait(5000);
          rep.ndi = ndiStatus();
          rep.ndiLoop = await ndiLoopback(12000);
          await js("window.TCG_NATIVE.ndi(null).then(() => true)");
        } else rep.ndiErr = ndi.loadErr;
        rep.ndiOk = !rep.ndiAvailable ? process.platform !== "win32" : !!(rep.ndi && rep.ndi.frames > 0);
        // поиск в сети: тестовый «Resolume» на этом компьютере должен найтись кнопкой «Найти в сети»
        const fake = require("http").createServer((q, r) => { if (q.url === "/api/v1/product") { r.setHeader("Content-Type", "application/json"); r.end('{"name":"Arena","major":7,"minor":0,"micro":0}'); } else { r.statusCode = 404; r.end(); } });
        const up = await new Promise((r) => { fake.once("error", () => r(false)); fake.listen(8080, "127.0.0.1", () => r(true)); });
        if (up) {
          const sr = await js("window.TCG_NATIVE.scan({artMs:800})");
          rep.scan = { found: (sr.found || []).map((x) => x.kind + " " + x.ip + " " + x.name), nets: sr.nets, artErr: sr.artErr };
          rep.scanOk = (sr.found || []).some((x) => x.kind === "resolume" && x.ip === "127.0.0.1");
          fake.close();
        } else rep.scan = "порт 8080 занят — проверка пропущена";
        const L = rep.ltc || {};
        rep.ltcOk = ["24", "25", "30"].every((k) => L[k] && L[k].first === "01:02:03:05" && L[k].count > 40) && L["29.97df"] && L["29.97df"].first === "01:02:03;05";
        rep.artnetOk = rep.received.some((p) => p.artnet && p.op === 0x9700 && p.tc === "1:2:3:4" && p.type === 1);
        rep.oscOk = rep.received.some((p) => p.osc === "/timecode" && p.str.includes("01:02:03:04"));
        rep.styleOk = !/rgba\(0, 0, 0, 0\)|transparent/.test(String(rep.background));   // цвета должны работать и в старом Electron (Mojave)
        rep.ok = rep.native === true && rep.ltcOk && rep.artnetOk && rep.oscOk && rep.styleOk && rep.streamOk && rep.scanOk !== false && rep.outputOk && rep.ndiOk;
      } catch (e) { rep.error = String(e && e.stack || e); }
      try { rx.close(); } catch (x) { /* закрыт */ }
      done();
    });
  });
}

// ---- ОБНОВЛЕНИЕ (как в TC Sync, «Генераторе масок» и ProStage Timer). Windows с установкой — тихо ставит новый установщик поверх
// и перезапускается; без установки — новая версия рядом со старой и запускается; Mac — ZIP: замена программы на месте.
const updateKind = () => MAC ? "mac" : process.env.PORTABLE_EXECUTABLE_DIR ? "portable" : "setup";
ipcMain.handle("tcg-update-kind", () => updateKind());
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tcg-upd-"));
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
ipcMain.handle("tcg-ui-update", async (e, u) => {
  const fs = require("fs"), os = require("os");
  const name = String(u && u.name || ""), url = String(u && u.url || "");
  if (!url.startsWith("https://github.com/" + REPO + "/releases/download/") || !/^TC-Generator-Web-[\d.]+\.html$/.test(name)) throw new Error("неверная ссылка обновления");
  const prog = (p) => { try { e.sender.send("tcg-update-progress", p); } catch (x) { /* окно закрыто */ } };
  const f = await download(url, path.join(os.tmpdir(), name), prog);
  await checkSha(f, u.sha256);
  const txt = fs.readFileSync(f, "utf8"), info = htmlInfo(txt);
  try { fs.unlinkSync(f); } catch (x) { /* уже нет */ }
  if (!info.v || !/<html/i.test(txt)) throw new Error("скачанный файл не похож на программу");
  if (info.sh > SHELL_API) return "shell";
  fs.mkdirSync(uiDir(), { recursive: true });
  const dst = path.join(uiDir(), "index.html");
  fs.writeFileSync(dst + ".tmp", txt); fs.renameSync(dst + ".tmp", dst);
  setTimeout(() => { if (main) main.loadFile(dst); }, 400);
  return "ui";
});
ipcMain.handle("tcg-update", async (e, u) => {
  const { spawn } = require("child_process"), os = require("os");
  const name = String(u && u.name || "").replace(/[\\/:*?"<>|]/g, "_"), url = String(u && u.url || "");
  if (!url.startsWith("https://github.com/" + REPO + "/releases/download/") || !name) throw new Error("неверная ссылка обновления");
  const prog = (p) => { try { e.sender.send("tcg-update-progress", p); } catch (x) { /* окно закрыто */ } };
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

// таймкод не должен тормозить в фоне
app.commandLine.appendSwitch("disable-background-timer-throttling");
app.commandLine.appendSwitch("disable-renderer-backgrounding");
app.commandLine.appendSwitch("autoplay-policy", "no-user-gesture-required");

const ALLOW = new Set(["midi", "midiSysex", "media", "speaker-selection", "clipboard-sanitized-write", "fullscreen"]);
app.whenReady().then(() => {
  if (!FIRST) return;
  Menu.setApplicationMenu(MAC ? Menu.buildFromTemplate([
    { label: APP_TITLE, submenu: [{ role: "about", label: "О программе" }, { type: "separator" }, { role: "hide", label: "Скрыть" }, { role: "hideOthers", label: "Скрыть остальные" }, { role: "unhide", label: "Показать все" }, { type: "separator" }, { role: "quit", label: "Завершить " + APP_TITLE }] },
    { label: "Правка", submenu: [{ role: "undo", label: "Отменить" }, { role: "redo", label: "Повторить" }, { type: "separator" }, { role: "cut", label: "Вырезать" }, { role: "copy", label: "Копировать" }, { role: "paste", label: "Вставить" }, { role: "selectAll", label: "Выбрать всё" }] },
    { label: "Окно", submenu: [{ role: "minimize", label: "Свернуть" }, { role: "zoom", label: "Изменить масштаб" }, { role: "togglefullscreen", label: "Во весь экран" }] }
  ]) : null);
  session.defaultSession.setPermissionRequestHandler((wc, perm, cb) => cb(ALLOW.has(perm)));
  session.defaultSession.setPermissionCheckHandler((wc, perm) => ALLOW.has(perm));
  powerSaveBlocker.start("prevent-app-suspension");
  const notify = (kind, d) => { if (main && !main.isDestroyed()) main.webContents.send("tcg-display-event", { kind, label: d ? (d.label || d.bounds.width + "×" + d.bounds.height) : "" }); };
  screen.on("display-removed", (e, d) => { hideLost(); notify("removed", d); setTimeout(sendDisplays, 300); });
  screen.on("display-added", (e, d) => { notify("added", d); setTimeout(sendDisplays, 300); });
  screen.on("display-metrics-changed", () => setTimeout(sendDisplays, 300));
  createMain();
});
app.on("window-all-closed", () => app.quit());
app.on("will-quit", () => { try { globalShortcut.unregisterAll(); } catch (e) { /* нет */ } });
