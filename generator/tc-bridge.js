// tc-bridge.js — мост для «Генератора таймкода» (VIDEO LAND)
// Запуск: node tc-bridge.js [порт]   затем открыть http://127.0.0.1:8765
// Без зависимостей. Принимает пакеты по WebSocket и шлёт их в UDP (Art-Net, OSC).
const http=require('http'),crypto=require('crypto'),dgram=require('dgram'),fs=require('fs'),path=require('path');
const PORT=+process.argv[2]||8765;
const udp=dgram.createSocket('udp4');
udp.bind(()=>{udp.setBroadcast(true)});
const page=path.join(__dirname,'tc-generator.html');
const srv=http.createServer((q,r)=>{fs.readFile(page,(e,d)=>{if(e){r.writeHead(404,{'Content-Type':'text/plain; charset=utf-8'});r.end('Положите tc-generator.html рядом с tc-bridge.js');return}
  r.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store'});r.end(d)})});
srv.on('upgrade',(req,sock)=>{
  const key=req.headers['sec-websocket-key'];if(!key){sock.destroy();return}
  const acc=crypto.createHash('sha1').update(key+'258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  sock.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: '+acc+'\r\n\r\n');
  sock.setNoDelay(true);console.log('Генератор подключён');
  let buf=Buffer.alloc(0);
  sock.on('data',d=>{buf=Buffer.concat([buf,d]);
    for(;;){if(buf.length<2)return;const op=buf[0]&15;let len=buf[1]&127,off=2;
      if(len===126){if(buf.length<4)return;len=buf.readUInt16BE(2);off=4}
      else if(len===127){if(buf.length<10)return;len=Number(buf.readBigUInt64BE(2));off=10}
      const masked=buf[1]&128;if(buf.length<off+(masked?4:0)+len)return;
      let mk=null;if(masked){mk=buf.subarray(off,off+4);off+=4}
      const pl=Buffer.from(buf.subarray(off,off+len));if(mk)for(let i=0;i<pl.length;i++)pl[i]^=mk[i&3];
      buf=buf.subarray(off+len);
      if(op===8){sock.end();return}
      if(op===2&&pl.length>3){const n=pl[0];const host=pl.subarray(1,1+n).toString();const port=pl.readUInt16BE(1+n);
        udp.send(pl.subarray(3+n),port,host,e=>{if(e)console.log('UDP',host+':'+port,e.message)})}}});
  sock.on('error',()=>{});sock.on('close',()=>console.log('Генератор отключён'));
});
srv.listen(PORT,'127.0.0.1',()=>console.log('Мост таймкода: http://127.0.0.1:'+PORT));
