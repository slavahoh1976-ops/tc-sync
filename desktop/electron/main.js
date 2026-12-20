// Resolume TC Sync PRO — настольная версия (Windows / Mac), оболочка Electron.
// Внутри — та же программа, что в браузере (web/index.html). Оболочка добавляет то, чего нет в браузере:
//   • настоящую отправку OSC по UDP в Resolume;
//   • Ping серверов и поиск Resolume в локальной сети (через его веб-сервер, порт 8080);
//   • сохранение JSON / CSV через обычное окно «Сохранить»;
//   • доступ к звуковой карте для приёма LTC (Mac спрашивает разрешение на микрофон);
//   • автообновление с GitHub (Windows с установкой и без, Mac из ZIP), файл сверяется по SHA-256.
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
  main.loadFile(INDEX);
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
        if (process.platform === "win32") {
          rep.waveIn = await new Promise((res) => {
            let out = "", err = ""; const p = runWaveIn(["-mode", "list"]);
            p.stdout.on("data", (d) => (out += d)); p.stderr.on("data", (d) => (err += d));
            p.on("error", (x) => res({ ok: false, error: String(x) }));
            p.on("close", (code) => res({ ok: code === 0, code, list: out.trim().slice(0, 300), error: err.trim().slice(0, 300) }));
          });
          // запуск захвата: на машине сборки входов нет — ждём «ERR <код>» от waveInOpen (значит, код помощника работает)
          rep.waveInCapture = await new Promise((res) => {
            let err = "", got = 0; const p = runWaveIn(["-mode", "capture", "-dev", "-1"]);
            const t = setTimeout(() => { try { p.kill(); } catch (x) {} res({ timeout: true, got, error: err.trim().slice(0, 300) }); }, 25000);
            p.stdout.on("data", (d) => (got += d.length)); p.stderr.on("data", (d) => (err += d));
            p.on("close", (code) => { clearTimeout(t); res({ code, got, error: err.trim().slice(0, 300) }); });
          });
        }
        const ltcOk = rep.ltc && rep.ltc["25"] && rep.ltc["25"].last === "01:02:04:07" && rep.ltc["30"] && rep.ltc["30"].last === "01:02:04:02";
        const oscOk = got.some((p) => p.addr === "/composition/columns/2/connect" && p.tags === ",i" && p.val === 1)
                   && got.some((p) => p.addr === "/composition/layers/1/video/opacity/values" && p.tags === ",f" && p.val === 0.5);
        rep.ltcOk = !!ltcOk; rep.oscOk = !!oscOk;
        rep.ok = rep.native === true && rep.ltcOk && rep.oscOk;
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
// Совместимый режим (перезапуск с WaveIn в Chromium) больше не используется — сбрасываем, если остался от 4.8.3.
try { require("fs").unlinkSync(require("path").join(app.getPath("userData"), "audio-mode.json")); } catch (x) { /* нет файла */ }
if (process.platform === "win32") {
  app.commandLine.appendSwitch("disable-features", "AudioServiceSandbox,AudioServiceOutOfProcess");
}

// ---- ПРЯМОЙ ЗВУКОВОЙ ВХОД WINDOWS (waveIn, в обход Chromium) ----
// Нужен, когда Chromium не может открыть вход («Could not start audio source»), а обычные программы — могут.
// Маленький помощник на PowerShell + C# (всё встроено в Windows) читает вход и отдаёт PCM 16 бит в stdout.
const WAVEIN_CS = String.raw`
using System; using System.IO; using System.Text; using System.Threading; using System.Runtime.InteropServices;
public static class TcWaveIn {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct WAVEINCAPS { public ushort wMid; public ushort wPid; public uint vDriverVersion;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string szPname; public uint dwFormats; public ushort wChannels; public ushort wReserved1; }
  [StructLayout(LayoutKind.Sequential)]
  public struct WAVEFORMATEX { public ushort wFormatTag; public ushort nChannels; public uint nSamplesPerSec; public uint nAvgBytesPerSec; public ushort nBlockAlign; public ushort wBitsPerSample; public ushort cbSize; }
  [StructLayout(LayoutKind.Sequential)]
  public struct WAVEHDR { public IntPtr lpData; public uint dwBufferLength; public uint dwBytesRecorded; public IntPtr dwUser; public uint dwFlags; public uint dwLoops; public IntPtr lpNext; public IntPtr reserved; }
  [DllImport("winmm.dll")] public static extern uint waveInGetNumDevs();
  [DllImport("winmm.dll", CharSet = CharSet.Unicode, EntryPoint = "waveInGetDevCapsW")] public static extern uint waveInGetDevCaps(UIntPtr id, ref WAVEINCAPS caps, uint size);
  [DllImport("winmm.dll")] public static extern uint waveInOpen(out IntPtr h, uint id, ref WAVEFORMATEX f, IntPtr cb, IntPtr inst, uint flags);
  [DllImport("winmm.dll")] public static extern uint waveInPrepareHeader(IntPtr h, IntPtr hdr, uint size);
  [DllImport("winmm.dll")] public static extern uint waveInUnprepareHeader(IntPtr h, IntPtr hdr, uint size);
  [DllImport("winmm.dll")] public static extern uint waveInAddBuffer(IntPtr h, IntPtr hdr, uint size);
  [DllImport("winmm.dll")] public static extern uint waveInStart(IntPtr h);
  [DllImport("winmm.dll")] public static extern uint waveInReset(IntPtr h);
  [DllImport("winmm.dll")] public static extern uint waveInClose(IntPtr h);
  public static string List() {
    uint n = waveInGetNumDevs(); StringBuilder sb = new StringBuilder();
    for (uint i = 0; i < n; i++) {
      WAVEINCAPS c = new WAVEINCAPS();
      if (waveInGetDevCaps(new UIntPtr(i), ref c, (uint)Marshal.SizeOf(typeof(WAVEINCAPS))) == 0) sb.Append(i).Append('\t').Append(c.szPname).Append('\t').Append(c.wChannels).Append('\n');
    }
    return sb.ToString();
  }
  public static int Capture(int dev, int rate, int ch) {
    WAVEFORMATEX f = new WAVEFORMATEX(); f.wFormatTag = 1; f.nChannels = (ushort)ch; f.nSamplesPerSec = (uint)rate;
    f.wBitsPerSample = 16; f.nBlockAlign = (ushort)(ch * 2); f.nAvgBytesPerSec = (uint)(rate * ch * 2); f.cbSize = 0;
    IntPtr h; uint id = dev < 0 ? 0xFFFFFFFF : (uint)dev;
    uint r = waveInOpen(out h, id, ref f, IntPtr.Zero, IntPtr.Zero, 0);
    if (r != 0) return (int)r;
    Console.Error.WriteLine("OPEN " + rate + " " + ch); Console.Error.Flush();
    int nb = 10, bytes = (rate / 50) * ch * 2, hs = Marshal.SizeOf(typeof(WAVEHDR));
    int flagsOff = (int)Marshal.OffsetOf(typeof(WAVEHDR), "dwFlags"), recOff = (int)Marshal.OffsetOf(typeof(WAVEHDR), "dwBytesRecorded");
    IntPtr[] hdr = new IntPtr[nb];
    for (int i = 0; i < nb; i++) {
      WAVEHDR w = new WAVEHDR(); w.lpData = Marshal.AllocHGlobal(bytes); w.dwBufferLength = (uint)bytes;
      hdr[i] = Marshal.AllocHGlobal(hs); Marshal.StructureToPtr(w, hdr[i], false);
      waveInPrepareHeader(h, hdr[i], (uint)hs); waveInAddBuffer(h, hdr[i], (uint)hs);
    }
    waveInStart(h);
    Stream o = Console.OpenStandardOutput(); byte[] buf = new byte[bytes]; int k = 0;
    try {
      while (true) {
        IntPtr p = hdr[k];
        if ((Marshal.ReadInt32(p, flagsOff) & 1) == 0) { Thread.Sleep(2); continue; }
        int got = Marshal.ReadInt32(p, recOff);
        WAVEHDR w = (WAVEHDR)Marshal.PtrToStructure(p, typeof(WAVEHDR));
        if (got > 0) { Marshal.Copy(w.lpData, buf, 0, got); o.Write(buf, 0, got); o.Flush(); }
        waveInUnprepareHeader(h, p, (uint)hs);
        w.dwFlags = 0; w.dwBytesRecorded = 0; Marshal.StructureToPtr(w, p, false);
        waveInPrepareHeader(h, p, (uint)hs); waveInAddBuffer(h, p, (uint)hs);
        k = (k + 1) % nb;
      }
    } catch (Exception) { }
    waveInReset(h); waveInClose(h);
    return 0;
  }
}`;
// Помощник собирается один раз в DLL (в %TEMP%, имя зависит от кода) — следующие запуски мгновенные
const WAVEIN_DLL = "tc-sync-wavein-" + require("crypto").createHash("sha1").update(WAVEIN_CS).digest("hex").slice(0, 10) + ".dll";
const WAVEIN_PS = `param([string]$mode = "list", [int]$dev = -1)
$ErrorActionPreference = "Stop"
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$dll = Join-Path $env:TEMP "${WAVEIN_DLL}"
if (-not (Test-Path $dll)) {
  try { Add-Type -TypeDefinition @'
${WAVEIN_CS}
'@ -OutputAssembly $dll -OutputType Library } catch { }
}
if (Test-Path $dll) { Add-Type -Path $dll } else { Add-Type -TypeDefinition @'
${WAVEIN_CS}
'@ }
if ($mode -eq "list") { [Console]::Out.Write([TcWaveIn]::List()); exit 0 }
foreach ($fmt in @(@(48000,2), @(48000,1), @(44100,2), @(44100,1))) {
  $r = [TcWaveIn]::Capture($dev, $fmt[0], $fmt[1])
  if ($r -eq 0) { exit 0 }
  [Console]::Error.WriteLine("ERR " + $r + " " + $fmt[0] + " " + $fmt[1])
}
exit 2
`;
let waveInProc = null;
function waveInScript() {
  const fs = require("fs"), os = require("os");
  const f = path.join(os.tmpdir(), "tc-sync-wavein.ps1");
  try { if (fs.readFileSync(f, "utf8") === WAVEIN_PS) return f; } catch (x) { /* нет файла */ }
  fs.writeFileSync(f, "\ufeff" + WAVEIN_PS, "utf8");   // BOM: PowerShell 5 читает файл как UTF-8
  return f;
}
function runWaveIn(args) {
  const { spawn } = require("child_process");
  return spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", waveInScript(), ...args], { windowsHide: true });
}
ipcMain.handle("tc-wavein-list", () => new Promise((res) => {
  if (process.platform !== "win32") return res({ ok: false, error: "только Windows", devices: [] });
  let out = "", err = "";
  const p = runWaveIn(["-mode", "list"]);
  p.stdout.on("data", (d) => (out += d.toString("utf8")));
  p.stderr.on("data", (d) => (err += d.toString("utf8")));
  p.on("error", (e) => res({ ok: false, error: String(e.message || e), devices: [] }));
  p.on("close", (code) => {
    const devices = out.split(/\r?\n/).filter(Boolean).map((l) => { const [id, name, ch] = l.split("\t"); return { id: +id, name: (name || "").trim(), ch: +ch || 0 }; });
    res({ ok: code === 0, error: err.trim().slice(0, 600), devices });
  });
}));
function stopWaveIn() { if (waveInProc) { try { waveInProc.kill(); } catch (x) { /* уже */ } waveInProc = null; } }
ipcMain.handle("tc-wavein-stop", () => { stopWaveIn(); return true; });
ipcMain.handle("tc-wavein-start", (e, dev) => new Promise((res) => {
  if (process.platform !== "win32") return res({ ok: false, error: "только Windows" });
  stopWaveIn();
  const wc = e.sender, p = runWaveIn(["-mode", "capture", "-dev", String(dev | 0)]);
  waveInProc = p;
  let errText = "", opened = false;
  const finish = (r) => { if (!opened) { opened = true; res(r); } };
  const timer = setTimeout(() => finish({ ok: false, error: "нет ответа от звукового входа Windows (15 с)" + (errText ? ": " + errText : "") }), 15000);
  p.stderr.on("data", (d) => {
    const t = d.toString("utf8"); errText += t;
    const m = t.match(/OPEN (\d+) (\d+)/);
    if (m) { clearTimeout(timer); finish({ ok: true, rate: +m[1], ch: +m[2] }); }
  });
  p.stdout.on("data", (d) => { if (waveInProc === p && !wc.isDestroyed()) wc.send("tc-pcm", d); });
  p.on("error", (er) => { clearTimeout(timer); finish({ ok: false, error: String(er.message || er) }); });
  p.on("close", (code) => {
    clearTimeout(timer);
    finish({ ok: false, error: (errText.trim() || "помощник завершился, код " + code).slice(0, 600) });
    if (waveInProc === p) { waveInProc = null; if (!wc.isDestroyed()) wc.send("tc-wavein-end", { code, error: errText.trim().slice(-300) }); }
  });
}));
app.on("will-quit", stopWaveIn);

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
