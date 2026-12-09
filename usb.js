// Control de los ojos por cable USB (tablet Android o PC con Chrome).
// Las ordenes de la pagina ("/set?...", "/s", ...) se mandan por el cable en vez de por WiFi.
//   tablet -> ESP32:  <0x01><id> /ruta?consulta\n
//   ESP32 -> tablet:  <0x02>R<id> <codigo> <largo> <gz> <tipo>\n  + <largo> bytes
// En Android se usa WebUSB (directo, sin librerias); en PC, Web Serial de Chrome.
(function () {
  'use strict';
  var NF = window.fetch.bind(window);
  var enc = new TextEncoder(), dec = new TextDecoder();
  var nid = 0, Q = [], buf = new Uint8Array(0), need = -1, hdr = null;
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

  var FLY = [], MAXF = 3;                                       // hasta 3 ordenes en camino a la vez (el ESP32 las contesta en orden)
  function pump() {
    while (USB.on && FLY.length < MAXF) {
      while (Q.length && Q[0].done) Q.shift();
      if (!Q.length) return;
      send(Q.shift());
    }
  }
  function send(j) {
    j.id = ++nid; FLY.push(j);
    j.t = setTimeout(function () {
      var i = FLY.indexOf(j); if (i >= 0) FLY.splice(i, 1);
      if (!j.done) { j.done = 1; j.no(new TypeError('El ESP32 no respondio')); }
      pump();
    }, 3000);
    T.write(enc.encode('\x01' + j.id + ' ' + j.u + '\n')).catch(function (e) { USB.log.push('envio: ' + e.message); lost(); });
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
        for (var k = 0; k < FLY.length; k++) if (FLY[k].id === h.id) {
          var j = FLY[k]; FLY.splice(k, 1); clearTimeout(j.t);
          if (!j.done) { j.done = 1; j.ok(new Response(body.length ? body : null, { status: h.code, headers: { 'Content-Type': h.type } })); }
          pump(); break;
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
      } else if (line[0] === 3) {                                // <0x03>... aviso del ESP32 (por ejemplo "T 1 5" = toque corto numero 5)
        var ev = dec.decode(line.slice(1)).trim();
        try { window.dispatchEvent(new CustomEvent('espev', { detail: ev })); } catch (e) { }
      } else {
        var s = dec.decode(line).replace(/\r$/, '');
        if (s) { USB.log.push(s); if (USB.log.length > 80) USB.log.shift(); }
      }
    }
  }

  // ---- Conexion: T = { write(bytes), close() } (la misma para WebUSB y Web Serial) ----
  var T = null, gen = 0;
  function lost() {
    if (!USB.on && !T) return;
    USB.on = false; gen++;
    var all = FLY.concat(Q); FLY = []; Q = [];
    all.forEach(function (j) { clearTimeout(j.t); if (!j.done) { j.done = 1; j.no(new TypeError('USB desconectado')); } });
    var t = T; T = null; buf = new Uint8Array(0); need = -1; hdr = null;
    if (t) t.close().catch(function () { });
    ui();
  }
  function up(t) {
    T = t; USB.on = true; ui(); pump(); wifiState();
  }
  function step(s) { msg(s); }
  function withTo(p, ms, que) {                                  // si un paso se queda atorado, se avisa cual
    return Promise.race([p, new Promise(function (_, no) { setTimeout(function () { no(new Error('se quedo atorado en: ' + que)); }, ms); })]);
  }

  // Web Serial (PC con Chrome)
  async function openSerial(p) {
    step('Abriendo puerto...');
    await withTo(p.open({ baudRate: 115200 }), 5000, 'abrir puerto');
    try { await p.setSignals({ dataTerminalReady: true, requestToSend: false }); } catch (e) { }   // sin RTS: el ESP32 no se reinicia
    var w = p.writable.getWriter(), r = p.readable.getReader(), g = gen + 1;
    up({
      write: function (b) { return w.write(b); },
      close: async function () { try { r.cancel(); } catch (e) { } try { r.releaseLock(); w.releaseLock(); } catch (e) { } await p.close(); }
    });
    gen = g;
    (async function () {
      try { for (;;) { var x = await r.read(); if (x.done || gen !== g) break; if (x.value && x.value.length) { add(x.value); parse(); } } } catch (e) { }
      if (gen === g) lost();
    })();
  }

  // WebUSB (tablet Android): se habla directo con el USB del ESP32-S3 (interfaz CDC)
  async function openUsb(d) {
    step('Abriendo USB...');
    if (!d.opened) await withTo(d.open(), 5000, 'abrir el dispositivo');
    step('Configurando...');
    if (!d.configuration) await withTo(d.selectConfiguration(1), 5000, 'elegir configuracion');
    var ctrl = -1, data = -1, epIn = 0, epOut = 0, pk = 64;
    d.configuration.interfaces.forEach(function (it) {
      var a = it.alternates[0]; if (!a) return;
      if (a.interfaceClass === 2 && ctrl < 0) ctrl = it.interfaceNumber;
      if (a.interfaceClass === 10 && data < 0) {
        data = it.interfaceNumber;
        a.endpoints.forEach(function (e) { if (e.type === 'bulk') { if (e.direction === 'in') { epIn = e.endpointNumber; pk = e.packetSize || 64; } else epOut = e.endpointNumber; } });
      }
    });
    if (data < 0 || !epIn || !epOut) throw new Error('la placa no tiene puerto serie USB (interfaz CDC)');
    step('Reclamando interfaz...');
    if (ctrl >= 0) { try { await withTo(d.claimInterface(ctrl), 5000, 'reclamar control'); } catch (e) { if (!/claimed/i.test(e.message || '')) throw e; } }
    try { await withTo(d.claimInterface(data), 5000, 'reclamar datos'); } catch (e) { if (!/claimed/i.test(e.message || '')) throw e; }
    if (ctrl >= 0) {
      step('Activando puerto...');
      try {                                                      // velocidad 115200 8N1 y DTR=1, RTS=0 (asi no se reinicia)
        var lc = new DataView(new ArrayBuffer(7)); lc.setUint32(0, 115200, true); lc.setUint8(4, 0); lc.setUint8(5, 0); lc.setUint8(6, 8);
        await withTo(d.controlTransferOut({ requestType: 'class', recipient: 'interface', request: 0x20, value: 0, index: ctrl }, lc.buffer), 3000, 'velocidad');
        await withTo(d.controlTransferOut({ requestType: 'class', recipient: 'interface', request: 0x22, value: 1, index: ctrl }), 3000, 'senales');
      } catch (e) { USB.log.push('aviso: ' + e.message); }
    }
    var g = gen + 1;
    up({
      write: function (b) { return d.transferOut(epOut, b); },
      close: async function () { try { await d.releaseInterface(data); } catch (e) { } try { await d.close(); } catch (e) { } }
    });
    gen = g;
    (async function () {
      try {
        while (gen === g) {
          var r = await d.transferIn(epIn, pk * 8);
          if (r.status === 'stall') { await d.clearHalt('in', epIn); continue; }
          if (r.data && r.data.byteLength) { add(new Uint8Array(r.data.buffer, r.data.byteOffset, r.data.byteLength)); parse(); }
        }
      } catch (e) { USB.log.push('lectura: ' + e.message); }
      if (gen === g) lost();
    })();
  }

  // Chrome en tablets abre en "modo escritorio" y dice ser una PC: se revisan varias senales
  function isAndroid() {
    var d = navigator.userAgentData;
    return /Android/i.test(navigator.userAgent) || !!(d && /android/i.test(d.platform || '')) ||
      (/Linux/i.test(navigator.platform || '') && navigator.maxTouchPoints > 1);
  }
  var MK = 'usbModo';                                            // 'usb' (WebUSB, tablet) o 'serial' (Web Serial, PC): el que funciono la ultima vez
  function lsGet() { try { return localStorage.getItem(MK); } catch (e) { return null; } }
  function lsSet(v) { try { localStorage.setItem(MK, v); } catch (e) { } }
  function modo() {
    var m = lsGet();
    if (m === 'usb' && navigator.usb) return 'usb';
    if (m === 'serial' && navigator.serial) return 'serial';
    if (navigator.usb && (isAndroid() || !navigator.serial)) return 'usb';
    return navigator.serial ? 'serial' : (navigator.usb ? 'usb' : null);
  }

  async function connect(m) {
    m = (typeof m === 'string') ? m : modo();
    if (USB.on) return;
    try {
      if (m === 'usb') {
        var d = await navigator.usb.requestDevice({ filters: [{ vendorId: 0x303a }] });
        await openUsb(d);
      } else if (m === 'serial') {
        var p = await navigator.serial.requestPort({ filters: [{ usbVendorId: 0x303a }] });
        await openSerial(p);
      } else { msg('Este navegador no puede usar USB. Abre la pagina en Chrome.'); return; }
      lsSet(m);
    } catch (e) {
      if (e && e.name === 'NotFoundError' && !/atorado/.test(e.message || '')) {   // no aparecio la placa (o se cerro la ventana): se ofrece el otro modo
        var otro = m === 'usb' ? 'serial' : 'usb';
        if ((otro === 'usb' && navigator.usb) || (otro === 'serial' && navigator.serial)) {
          bAlt.dataset.m = otro; bAlt.textContent = otro === 'usb' ? 'Probar modo tablet (WebUSB)' : 'Probar modo PC (Web Serial)';
          bAlt.style.display = '';
          msg('No aparecio la placa. Revisa el cable y toca "' + bAlt.textContent + '".');
        } else msg('');
        return;
      }
      var txt = (e && e.name && e.name !== 'Error' ? e.name + ': ' : '') + (e && e.message ? e.message : e);
      if (/claim|Unable to claim|in use|NetworkError|SecurityError|Access denied/i.test(txt))
        txt += ' -- Otra app esta usando la placa (por ejemplo "Serial USB Terminal"): cierrala, desconecta y vuelve a conectar el cable.';
      msg('No se pudo conectar: ' + txt);
      try { if (d && d.opened) await d.close(); } catch (x) { }
    }
  }

  async function auto() {                                        // si ya se dio permiso antes, se conecta solo
    if (USB.on) return;
    try {
      if (navigator.usb && modo() === 'usb') {
        var ds = (await navigator.usb.getDevices()).filter(function (d) { return d.vendorId === 0x303a; });
        if (ds.length) { await openUsb(ds[0]); lsSet('usb'); return; }
      }
      if (navigator.serial && modo() === 'serial') {
        var ps = await navigator.serial.getPorts();
        if (ps.length) { await openSerial(ps[0]); lsSet('serial'); }
      }
    } catch (e) { msg('No se pudo conectar solo: ' + (e && e.message ? e.message : e) + ' -- toca "Conectar USB".'); }
  }

  // ---- Barra de arriba: conectar, estado y WiFi ----
  var bar, bConn, bAlt, bWifi, tSt, tWf, tMsg;
  function msg(s) { if (tMsg) { tMsg.textContent = s; tMsg.style.display = s ? '' : 'none'; } }
  function ui() {
    if (!bar) return;
    tSt.textContent = USB.on ? 'Conectado por USB' : 'Sin conexion';
    tSt.style.color = USB.on ? '#5d5' : '#e66';
    bConn.style.display = USB.on ? 'none' : '';
    if (USB.on) bAlt.style.display = 'none';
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
    bConn = document.createElement('button'); bConn.textContent = 'Conectar USB'; bConn.style.cssText = bs; bConn.onclick = function () { connect(); };
    bAlt = document.createElement('button'); bAlt.style.cssText = bs.replace('#c0262d', '#555'); bAlt.style.display = 'none';
    bAlt.onclick = function () { connect(bAlt.dataset.m); };
    tWf = document.createElement('span'); tWf.style.cssText = 'color:#aaa;margin-left:auto';
    bWifi = document.createElement('button'); bWifi.textContent = 'Encender WiFi'; bWifi.style.cssText = bs.replace('#c0262d', '#2d5fc0');
    bWifi.onclick = function () {
      if (!confirm('Se encendera la red WiFi del ESP32 (192.168.4.1).\nSe vuelve a apagar sola si no se usa.')) return;
      window.fetch('/pw?wf=1').then(function () { tWf.textContent = 'Encendiendo WiFi...'; setTimeout(wifiState, 2500); }).catch(function () { });
    };
    tMsg = document.createElement('div'); tMsg.style.cssText = 'flex-basis:100%;color:#fb4;display:none';
    bar.appendChild(tSt); bar.appendChild(bConn); bar.appendChild(bAlt); bar.appendChild(tWf); bar.appendChild(bWifi); bar.appendChild(tMsg);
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
