// Поиск в сети для «Генератора таймкода»:
//   • Resolume Arena / Avenue — через его веб-сервер (Настройки → Webserver, порт 8080): /api/v1/product;
//   • устройства Art-Net (пульты, узлы, медиасерверы) — стандартный опрос ArtPoll, ответы ArtPollReply.
"use strict";
const dgram = require("dgram");
const http = require("http");
const os = require("os");

function localNets() {
  const list = [];
  for (const [name, addrs] of Object.entries(os.networkInterfaces())) {
    for (const a of addrs || []) {
      if (a.family !== "IPv4" && a.family !== 4) continue;
      if (a.internal || a.address.startsWith("169.254.")) continue;
      const ip = a.address.split(".").map(Number), mask = String(a.netmask || "255.255.255.0").split(".").map(Number);
      const bc = ip.map((v, i) => (v | (~mask[i] & 255))).join(".");
      list.push({ name, ip: a.address, bc, net24: ip.slice(0, 3).join(".") });
    }
  }
  return list;
}

function probeResolume(ip, port, ms) {
  return new Promise((res) => {
    const rq = http.get({ host: ip, port, path: "/api/v1/product", timeout: ms, headers: { Accept: "application/json" } }, (r) => {
      let body = "";
      r.setEncoding("utf8");
      r.on("data", (d) => { body += d; if (body.length > 4096) r.destroy(); });
      r.on("end", () => {
        try {
          const j = JSON.parse(body);
          if (!j || !j.name) return res(null);
          res({ ip, kind: "resolume", name: [j.name, [j.major, j.minor, j.micro].filter((x) => x !== undefined).join(".")].filter(Boolean).join(" ") });
        } catch (x) { res(null); }
      });
    });
    rq.on("timeout", () => rq.destroy());
    rq.on("error", () => res(null));
  });
}

async function scanResolume(nets, port) {
  // свой компьютер — отдельно и с запасом по времени (на загруженном компьютере Resolume отвечает не сразу)
  const self = probeResolume("127.0.0.1", port, 2500);
  const ips = new Set();
  for (const n of nets) for (let i = 1; i < 255; i++) ips.add(n.net24 + "." + i);
  const all = [...ips], found = [];
  let k = 0;
  const worker = async () => { while (k < all.length) { const r = await probeResolume(all[k++], port, 700); if (r) found.push(r); } };
  await Promise.all(Array.from({ length: 96 }, worker));
  const me = await self; if (me) found.unshift(me);
  return { found, checked: all.length + 1 };
}

function artPoll() {
  const b = Buffer.alloc(14);
  b.write("Art-Net\0", 0, "latin1");
  b.writeUInt16LE(0x2000, 8);   // OpPoll
  b[10] = 0; b[11] = 14;        // версия протокола 14
  b[12] = 0; b[13] = 0;         // флаги, приоритет диагностики
  return b;
}
function parseReply(m) {
  if (m.length < 108 || m.toString("latin1", 0, 8) !== "Art-Net\0" || m.readUInt16LE(8) !== 0x2100) return null;
  const ip = [m[10], m[11], m[12], m[13]].join(".");
  const str = (a, b) => m.toString("latin1", a, b).replace(/\0[\s\S]*$/, "").trim();
  return { ip, kind: "artnet", name: str(44, 108) || str(26, 44) || "Art-Net", short: str(26, 44) };
}

function scanArtNet(nets, ms) {
  return new Promise((res) => {
    const found = new Map();
    const sk = dgram.createSocket({ type: "udp4", reuseAddr: true });
    let done = false;
    const finish = (err) => { if (done) return; done = true; try { sk.close(); } catch (x) { /* закрыт */ } res({ found: [...found.values()], err: err || "" }); };
    sk.on("message", (m, rinfo) => { const r = parseReply(m); if (r) { if (r.ip === "0.0.0.0") r.ip = rinfo.address; found.set(r.ip + "|" + r.name, r); } });
    sk.on("error", (e) => finish(String(e.code || e.message)));
    // ответы ArtPollReply приходят на порт 6454 — слушаем его (вместе с другими программами, reuseAddr)
    sk.bind(6454, () => {
      try { sk.setBroadcast(true); } catch (x) { /* нет broadcast */ }
      const dst = new Set(["255.255.255.255", "2.255.255.255", "10.255.255.255", "127.0.0.1"]);
      for (const n of nets) dst.add(n.bc);
      const pk = artPoll();
      for (const d of dst) sk.send(pk, 6454, d, () => {});
      setTimeout(() => finish(), ms);
    });
  });
}

async function scan(opts) {
  const nets = localNets(), port = (opts && opts.port | 0) || 8080;
  const [r, a] = await Promise.all([scanResolume(nets, port), scanArtNet(nets, (opts && opts.artMs) || 2000)]);
  const own = new Set(nets.map((n) => n.ip));
  const art = a.found.map((x) => Object.assign(x, { self: own.has(x.ip) }));
  return { found: r.found.concat(art), nets: nets.map((n) => n.net24 + ".0/24"), checked: r.checked, artErr: a.err };
}

module.exports = { scan, parseReply, artPoll, localNets };
