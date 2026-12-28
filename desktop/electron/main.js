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
const SHELL_API = 3;   // уровень возможностей оболочки (см. выше). 2 — отправка UDP-пакетов (Art-Net) и поиск устройств Art-Net; 3 — приём ArtTimeCode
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
  main.loadFile(pickIndex());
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
        rep.ok = rep.native === true && rep.ltcOk && rep.oscOk && (rep.audioOk || process.platform === "darwin");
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
  setTimeout(() => { if (main) main.loadFile(dst); }, 400);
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
});
app.on("window-all-closed", () => app.quit());
