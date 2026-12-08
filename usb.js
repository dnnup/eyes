// Control de los ojos por cable USB (tablet Android o PC con Chrome).
// Las ordenes de la pagina ("/set?...", "/s", ...) se mandan por el cable en vez de por WiFi.
//   tablet -> ESP32:  <0x01><id> /ruta?consulta\n
//   ESP32 -> tablet:  <0x02>R<id> <codigo> <largo> <gz> <tipo>\n  + <largo> bytes
// En Android se usa WebUSB (serial.js, de Google); en PC, Web Serial de Chrome.
(function () {
  'use strict';
  var NF = window.fetch.bind(window);
  var port = null, rd = null, wr = null, enc = new TextEncoder(), dec = new TextDecoder();
  var nid = 0, Q = [], cur = null, buf = new Uint8Array(0), need = -1, hdr = null;
  var USB = window.USB = { on: false, log: [] };

  function local(u) { u = String(u); return u.charAt(0) === '/' && u.charAt(1) !== '/'; }

  // Las peticiones de la pagina al ESP32 se van por USB (una a la vez); lo demas (imagenes, serial.js) es normal.
  window.fetch = function (u, o) {
    if (u && typeof u === 'object' && u.url) u = u.url;
    if (!local(u)) return NF(u, o);
    return new Promise(function (ok, no) {
      if (!USB.on) { no(new TypeError('USB desconectado')); return; }
      var j = { u: String(u), ok: ok, no: no };
      var sg = o && o.signal;
      if (sg) {
        if (sg.aborted) { no(new DOMException('Cancelado', 'AbortError')); return; }
        sg.addEventListener('abort', function () {
          var i = Q.indexOf(j); if (i >= 0) Q.splice(i, 1);
          if (!j.done) { j.done = 1; no(new DOMException('Cancelado', 'AbortError')); }
        });
      }
      Q.push(j); pump();
    });
  };

  function pump() {
    if (cur || !USB.on) return;
    while (Q.length && Q[0].done) Q.shift();
    if (!Q.length) return;
    var j = cur = Q.shift();
    j.id = ++nid;
    j.t = setTimeout(function () {
      if (cur === j) cur = null;
      if (!j.done) { j.done = 1; j.no(new TypeError('El ESP32 no respondio')); }
      pump();
    }, 3000);
    wr.write(enc.encode('\x01' + j.id + ' ' + j.u + '\n')).catch(lost);
  }

  function add(v) {
    var b = new Uint8Array(buf.length + v.length); b.set(buf); b.set(v, buf.length); buf = b;
  }
  function parse() {
    for (;;) {
      if (need >= 0) {
        if (buf.length < need) return;
        var body = buf.slice(0, need); buf = buf.slice(need); need = -1;
        var h = hdr; hdr = null;
        if (cur && h.id === cur.id) {
          var j = cur; cur = null; clearTimeout(j.t);
          if (!j.done) { j.done = 1; j.ok(new Response(body.length ? body : null, { status: h.code, headers: { 'Content-Type': h.type } })); }
          pump();
        }
        continue;
      }
      var nl = buf.indexOf(10);
      if (nl < 0) { if (buf.length > 8192) buf = new Uint8Array(0); return; }
      var line = buf.slice(0, nl); buf = buf.slice(nl + 1);
      if (line[0] === 2 && line[1] === 82) {                     // <0x02>R...
        var p = dec.decode(line.slice(2)).trim().split(' ');
        hdr = { id: +p[0], code: +p[1], type: p.slice(4).join(' ') || 'text/plain' };
        need = +p[2] || 0;
      } else {
        var s = dec.decode(line).replace(/\r$/, '');
        if (s) { USB.log.push(s); if (USB.log.length > 80) USB.log.shift(); }
      }
    }
  }

  async function readLoop() {
    try {
      for (;;) {
        var r = await rd.read();
        if (r.done) break;
        if (r.value && r.value.length) { add(r.value); parse(); }
      }
    } catch (e) { }
    lost();
  }

  function lost() {
    if (!USB.on && !port) return;
    USB.on = false;
    var all = (cur ? [cur] : []).concat(Q); cur = null; Q = [];
    all.forEach(function (j) { clearTimeout(j.t); if (!j.done) { j.done = 1; j.no(new TypeError('USB desconectado')); } });
    var p = port; port = null;
    try { rd && rd.releaseLock(); } catch (e) { }
    try { wr && wr.releaseLock(); } catch (e) { }
    rd = wr = null; buf = new Uint8Array(0); need = -1; hdr = null;
    if (p) p.close().catch(function () { });
    ui();
  }

  async function api() {
    var android = /Android/i.test(navigator.userAgent);
    if (navigator.serial && !android) return navigator.serial;
    if (navigator.usb) return (await import('./serial.js')).serial;
    if (navigator.serial) return navigator.serial;
    return null;
  }

  async function open(p) {
    await p.open({ baudRate: 115200 });
    try { await p.setSignals({ dataTerminalReady: true, requestToSend: false }); } catch (e) { }   // sin RTS: asi el ESP32 no se reinicia
    port = p; wr = p.writable.getWriter(); rd = p.readable.getReader();
    USB.on = true; ui(); readLoop(); pump(); wifiState();
  }

  async function connect() {
    try {
      var S = await api();
      if (!S) { msg('Este navegador no puede usar USB. Abre la pagina en Chrome.'); return; }
      var p = await S.requestPort({ filters: [{ usbVendorId: 0x303a }] });
      await open(p);
    } catch (e) {
      if (e && e.name === 'NotFoundError') return;              // se cerro la ventana sin elegir
      msg('No se pudo conectar: ' + (e && e.message ? e.message : e));
    }
  }

  async function auto() {                                        // si ya se dio permiso antes, se conecta solo
    try {
      var S = await api(); if (!S || USB.on) return;
      var ps = await S.getPorts();
      if (ps && ps.length) await open(ps[0]);
    } catch (e) { }
  }

  // ---- Barra de arriba: conectar, estado y WiFi ----
  var bar, bConn, bWifi, tSt, tWf, tMsg;
  function msg(s) { if (tMsg) { tMsg.textContent = s; tMsg.style.display = s ? '' : 'none'; } }
  function ui() {
    if (!bar) return;
    tSt.textContent = USB.on ? 'Conectado por USB' : 'Sin conexion';
    tSt.style.color = USB.on ? '#5d5' : '#e66';
    bConn.style.display = USB.on ? 'none' : '';
    bWifi.style.display = USB.on ? '' : 'none';
    tWf.style.display = USB.on ? '' : 'none';
    if (USB.on) msg('');
  }
  function wifiState() {
    if (!USB.on) return;
    window.fetch('/u').then(function (r) { return r.json(); }).then(function (j) {
      tWf.textContent = j.wu ? ('WiFi encendido' + (j.st ? ' (' + j.st + ' conectado' + (j.st > 1 ? 's' : '') + ')' : '')) : 'WiFi apagado';
      bWifi.disabled = !!j.wu;
      bWifi.style.opacity = j.wu ? '.45' : '1';
    }).catch(function () { });
  }
  setInterval(function () { if (!document.hidden) wifiState(); }, 5000);

  function build() {
    var css = 'display:flex;flex-wrap:wrap;align-items:center;gap:8px;background:#1c1c22;border:1px solid #333;border-radius:12px;padding:8px 10px;margin:0 0 12px;font-size:14px';
    var bs = 'background:#c0262d;color:#fff;border:0;border-radius:9px;padding:8px 12px;font-size:14px';
    bar = document.createElement('div'); bar.style.cssText = css;
    tSt = document.createElement('b');
    bConn = document.createElement('button'); bConn.textContent = 'Conectar USB'; bConn.style.cssText = bs; bConn.onclick = connect;
    tWf = document.createElement('span'); tWf.style.cssText = 'color:#aaa;margin-left:auto';
    bWifi = document.createElement('button'); bWifi.textContent = 'Encender WiFi'; bWifi.style.cssText = bs.replace('#c0262d', '#2d5fc0');
    bWifi.onclick = function () {
      if (!confirm('Se encendera la red WiFi del ESP32 (192.168.4.1).\nSe vuelve a apagar sola si no se usa.')) return;
      window.fetch('/pw?wf=1').then(function () { tWf.textContent = 'Encendiendo WiFi...'; setTimeout(wifiState, 2500); }).catch(function () { });
    };
    tMsg = document.createElement('div'); tMsg.style.cssText = 'flex-basis:100%;color:#fb4;display:none';
    bar.appendChild(tSt); bar.appendChild(bConn); bar.appendChild(tWf); bar.appendChild(bWifi); bar.appendChild(tMsg);
    document.body.insertBefore(bar, document.body.firstChild);
    if (!navigator.usb && !navigator.serial) msg('Este navegador no puede usar USB. Abre la pagina en Chrome.');
    ui();
  }

  if (navigator.usb) {
    navigator.usb.addEventListener('connect', function () { setTimeout(auto, 800); });   // se volvio a conectar el cable
    navigator.usb.addEventListener('disconnect', function () { if (USB.on) lost(); });
  }
  if (navigator.serial) navigator.serial.addEventListener('connect', function () { setTimeout(auto, 800); });

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', function () { build(); auto(); });
  else { build(); auto(); }

  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(function () { });   // para que abra aunque no haya internet
})();
