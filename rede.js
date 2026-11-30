// Conexão dos jogos online do Fliperama.
// 1º tenta a conexão direta entre os aparelhos (WebRTC, via PeerJS): é a mais rápida.
// 2º se a rede bloquear, usa o tempo real do Supabase como caminho reserva (funciona em quase toda rede, com mais atraso).
// O dono da sala atende pelos dois caminhos ao mesmo tempo.
(function () {
  'use strict';
  const CFG = window.FLIPERAMA_CLOUD || {};
  const DIRECT_MS = 7000;   // tempo para a conexão direta funcionar antes da reserva
  const RELAY_MS = 8000;    // tempo para o dono da sala responder pela reserva
  const SILENCE_MS = 15000; // sem nenhuma mensagem por esse tempo: caiu
  const SRI = 'sha384-nlUQ8ZqCbvStErob+biJNzSgltf6urV3VGqhfIfzhmg9RXmpeRm76ELw0pYnKlTR';

  function loadPeer() {
    if (window.Peer) return Promise.resolve();
    return new Promise((ok, no) => {
      const el = document.createElement('script');
      el.src = 'https://unpkg.com/peerjs@1.5.4/dist/peerjs.min.js';
      el.integrity = SRI; el.crossOrigin = 'anonymous';
      el.onload = ok; el.onerror = () => { el.remove(); no(new Error('peerjs')); };
      document.head.appendChild(el);
    });
  }
  class Emitter {
    constructor() { this.h = {}; }
    on(n, f) { (this.h[n] = this.h[n] || []).push(f); return this; }
    emit(n, v) { for (const f of (this.h[n] || []).slice()) f(v); }
  }

  // ---------- canal do Supabase (um WebSocket, vários tópicos) ----------
  class Line {
    constructor() { this.topics = new Map(); this.n = 1; this.dead = false; this.up = false; this.connect(); this.beat = setInterval(() => this.raw('phoenix', 'heartbeat', {}), 20000); }
    connect() {
      if (this.dead) return;
      try { this.ws = new WebSocket(CFG.url.replace(/^http/, 'ws') + '/realtime/v1/websocket?apikey=' + encodeURIComponent(CFG.key) + '&vsn=1.0.0'); }
      catch (e) { return; }
      const ws = this.ws;
      ws.onopen = () => { if (ws === this.ws) { this.up = true; for (const t of this.topics.values()) this.ask(t); } };
      ws.onmessage = e => {
        if (ws !== this.ws) return;
        let m; try { m = JSON.parse(e.data); } catch (x) { return; }
        const t = m && this.topics.get(m.topic); if (!t) return;
        if (m.event === 'phx_reply' && m.ref === t.ref) { t.ok = !!m.payload && m.payload.status === 'ok'; if (t.ok) t.ready(); }
        else if (m.event === 'broadcast' && m.payload) t.got(m.payload.payload);
        else if ((m.event === 'phx_error' || m.event === 'phx_close') && t.ok) { t.ok = false; setTimeout(() => { if (this.up && this.topics.get(t.name) === t) this.ask(t); }, 1000); }
      };
      ws.onclose = () => {
        if (ws !== this.ws) return;
        this.up = false; for (const t of this.topics.values()) t.ok = false;
        if (!this.dead) setTimeout(() => this.connect(), 1500); // caiu: volta sozinho e reentra nos tópicos
      };
    }
    raw(topic, event, payload, join) {
      if (!this.up || this.ws.readyState !== 1) return false;
      const ref = String(this.n++);
      this.ws.send(JSON.stringify({ topic, event, payload, ref: join ? join : ref, join_ref: join || (this.topics.get(topic) || {}).ref || null }));
      return true;
    }
    ask(t) { t.ref = 'j' + this.n++; this.raw(t.name, 'phx_join', { config: { broadcast: { self: false, ack: false }, presence: { key: '' }, postgres_changes: [], private: false } }, t.ref); }
    join(name, ready, got) { const t = { name: 'realtime:' + name, ready, got, ok: false, ref: '' }; this.topics.set(t.name, t); if (this.up) this.ask(t); return t; }
    put(t, data) { return t.ok && this.raw(t.name, 'broadcast', { type: 'broadcast', event: 'm', payload: data }); }
    leave(t) { this.raw(t.name, 'phx_leave', {}); this.topics.delete(t.name); }
    close() { this.dead = true; clearInterval(this.beat); this.topics.clear(); try { this.ws.close(); } catch (e) {} }
  }

  // imita a conexão do PeerJS (on / send / close / open); cada convidado tem o próprio tópico
  class RelayConn extends Emitter {
    constructor(line, name, side) {
      super();
      this.line = line; this.side = side; this.open = false; this.relay = true; this.ended = false;
      this.seen = this.sent = this.tick = performance.now();
      this.t = line.join(name, () => this.emit('joined'), m => this.recv(m));
      this.iv = setInterval(() => {
        const now = performance.now();
        if (now - this.tick > 6000) this.seen = now; // este aparelho ficou parado: não culpa o outro lado
        this.tick = now;
        if (!this.open) return;
        if (now - this.seen > SILENCE_MS) return this.end();
        if (now - this.sent > 3000) this.out({ k: 'p' });
      }, 1000);
    }
    get buffered() { return this.line.up ? this.line.ws.bufferedAmount : 1e9; }
    out(m) { m.s = this.side; if (this.line.put(this.t, m)) this.sent = performance.now(); }
    recv(m) {
      if (this.ended || !m || typeof m !== 'object' || m.s === this.side) return;
      this.seen = performance.now();
      if (m.k === 'oi' || m.k === 'ok') {
        if (m.k === 'oi') this.out({ k: 'ok' });
        if (!this.open) { this.open = true; this.emit('open'); }
      } else if (m.k === 'fim') this.end();
      else if (m.k === 'd' && this.open) this.emit('data', m.d);
    }
    send(d) { if (this.open) this.out({ k: 'd', d }); }
    end() {
      if (this.ended) return;
      this.ended = true; this.open = false; clearInterval(this.iv); this.line.leave(this.t); this.emit('close');
    }
    close() { if (!this.ended) { this.out({ k: 'fim' }); this.end(); } }
  }
  const okCid = c => typeof c === 'string' && /^[0-9a-f]{32}$/.test(c);
  const newCid = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('');

  // ---------- dono da sala ----------
  // o = { ready(), conn(c), fail(motivo) }: motivo 'ocupado' (código em uso) ou 'rede'
  function host(id, o) {
    let dead = false, live = false, peerBad = false, relayBad = !CFG.url, peer = null, line = null;
    const conns = new Map();
    const up = () => { if (!dead && !live) { live = true; o.ready(); } };
    const bad = why => { if (!dead && !live && (why === 'ocupado' || (peerBad && relayBad))) o.fail(why); };
    const wait = setTimeout(() => { relayBad = peerBad = true; bad('rede'); }, 15000);
    loadPeer().then(() => {
      if (dead) return;
      peer = new window.Peer(id);
      peer.on('open', up);
      peer.on('connection', c => { if (!dead) o.conn(c); });
      peer.on('disconnected', () => setTimeout(() => { if (!dead && !peer.destroyed && peer.disconnected) peer.reconnect(); }, 2000));
      peer.on('error', e => { if (e.type === 'unavailable-id') bad('ocupado'); else { peerBad = true; bad('rede'); } });
    }).catch(() => { peerBad = true; bad('rede'); });
    if (CFG.url) {
      line = new Line();
      // só libera a sala pela reserva se a direta não abrir logo: ela é quem confere se o código já existe
      const lobby = line.join(id, () => { setTimeout(up, 2500); }, m => {
        if (dead || !m) return;
        if (m.k !== 'bate' || !okCid(m.c) || conns.has(m.c) || conns.size >= 12) return;
        const c = new RelayConn(line, id + ':' + m.c, 'h');
        conns.set(m.c, c);
        c.on('close', () => conns.delete(m.c));
        setTimeout(() => { if (!c.open) c.end(); }, RELAY_MS);
        c.on('joined', () => { if (!c.open) line.put(lobby, { k: 'vem', c: m.c }); });
        c.on('open', () => { if (!c.told) { c.told = true; o.conn(c); } });
      });
    }
    return { close() {
      dead = true; clearTimeout(wait);
      for (const c of [...conns.values()]) c.close();
      if (line) setTimeout(() => line.close(), 150); // dá tempo de avisar quem está na sala
      if (peer) try { peer.destroy(); } catch (e) {}
    } };
  }

  // ---------- convidado ----------
  // o = { conn(c), status(texto), fail(motivo) }: conn() só é chamado com a conexão já aberta
  function join(id, o) {
    let dead = false, done = false, peer = null, line = null, conn = null, timers = [];
    const later = (f, ms) => timers.push(setTimeout(f, ms));
    const won = c => { if (dead || done) return; done = true; conn = c; timers.forEach(clearTimeout); o.conn(c); };
    const dropPeer = () => { if (peer) { const p = peer; peer = null; try { p.destroy(); } catch (e) {} } };
    let relayed = false;
    function relay(why) {
      if (dead || done || relayed) return;
      relayed = true; dropPeer();
      if (!CFG.url) return o.fail(why);
      o.status('A conexão direta falhou. Tentando o caminho reserva...');
      line = new Line();
      const cid = newCid(), c = new RelayConn(line, id + ':' + cid, 'c');
      let lobby = null, mine = false, knock = null;
      const go = () => { if (!dead && !done && mine && lobby.ok) line.put(lobby, { k: 'bate', c: cid }); };
      lobby = line.join(id, go, m => { if (m && m.k === 'vem' && m.c === cid && !c.open) c.out({ k: 'oi' }); });
      c.on('joined', () => { mine = true; go(); });
      knock = setInterval(() => { if (done || dead) return clearInterval(knock); go(); if (mine) c.out({ k: 'oi' }); }, 1500);
      c.on('open', () => { clearInterval(knock); line.leave(lobby); won(c); });
      later(() => { if (!done && !dead) { clearInterval(knock); const on = mine; dead = true; line.close(); clearInterval(c.iv); o.fail(on ? 'sala' : 'rede'); } }, RELAY_MS);
    }
    if (api.forceRelay) relay('rede');
    else {
      later(() => relay('rede'), DIRECT_MS);
      loadPeer().then(() => {
        if (dead || relayed) return;
        const p = peer = new window.Peer();
        p.on('open', () => {
          if (dead || relayed || conn) return;
          const c = p.connect(id, { reliable: true, serialization: 'json' });
          c.on('open', () => { if (p === peer) won(c); });
        });
        p.on('error', e => { if (!done && p === peer) relay(e.type === 'peer-unavailable' ? 'sala' : 'rede'); });
      }).catch(() => relay('rede'));
    }
    return { close() {
      const was = dead; dead = true; timers.forEach(clearTimeout);
      if (conn && conn.relay) conn.close();
      if (line && !was) setTimeout(() => line.close(), 150);
      dropPeer();
    } };
  }
  const busyLine = c => c.relay ? c.buffered > 20000 : !!c.dataChannel && c.dataChannel.bufferedAmount > 60000;
  const api = window.Rede = { host, join, busy: busyLine, forceRelay: false };
})();
