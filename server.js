'use strict';
/* =====================================================================
   POKER OFFICE - servidor de salas online
   Roda com:  node server.js      (sem dependências; só o Node.js)
   - serve o index.html
   - mantém as salas e roda a partida (o servidor é a autoridade: cada
     jogador recebe só as próprias cartas)
   - usa o MESMO motor do index.html (Parte 1), lido direto do arquivo
   Transporte: só POST comum. O jogador fica com um pedido de espera aberto
   (long-polling) e o servidor responde quando há novidade; funciona atrás de
   qualquer túnel ou proxy.
   ===================================================================== */
const http = require('http');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const crypto = require('crypto');

const PORT = Number(process.env.PORT) || 3000;
const INDEX = path.join(__dirname, 'index.html');
const NSEATS = 4;
const TURN_MS = 22000;       // tempo do jogador (o cliente conta 20 s; 2 s de folga para a rede)
const AWAY_MS = 1200;        // jogador ausente: check/fold quase imediato
const SHUFFLE_MS = 1900;     // animação de embaralhar no cliente
const MAX_ROOMS = 200;
const PUB_WAIT_MS = 10000;   // mesa de departamento: espera por outros jogadores antes de completar com bots
const BOT_STYLES = ['conservador', 'agressivo', 'equilibrado'];
const SPEED = Number(process.env.PO_SPEED) || 1; // só para o teste automático: acelera as esperas
const wait = (fn, ms) => setTimeout(fn, ms / SPEED);

/* ---------- motor: Parte 1 do index.html, dentro de um contexto isolado ---------- */
function loadEngine() {
  const html = fs.readFileSync(INDEX, 'utf8');
  const start = html.indexOf('<script>');
  const bots = html.indexOf('function botDecide(');
  const end = html.indexOf('\n/* =====', bots);
  if (start < 0 || bots < 0 || end < 0) throw new Error('Não achei o motor do jogo no index.html.');
  const ctx = vm.createContext({ __rand: () => crypto.randomInt(0, 0x100000000) / 0x100000000 });
  vm.runInContext(html.slice(start + 8, end), ctx, { filename: 'motor(index.html)' });
  vm.runInContext(
    'Math.random = __rand;' + // embaralhamento com gerador criptográfico
    'globalThis.__E = { use(g, hpl) { G = g; HANDS_PER_LEVEL = hpl; }, state() { return G; },' +
    ' newGame, startHand, applyAction, advanceStreet, legal, makeView, botDecide, cardsText };', ctx);
  return ctx.__E;
}
const E = loadEngine();

/* ---------- contas: apelido + senha; o perfil (fichas, conquistas, compras) fica salvo neste PC ---------- */
const DATA_DIR = process.env.PO_DATA || path.join(__dirname, 'dados');
const ACC_FILE = path.join(DATA_DIR, 'contas.json');
const PROFILE_MAX = 200 * 1024;
let DB = { users: {}, sessions: {} };
function loadDb() {
  let txt;
  try { txt = fs.readFileSync(ACC_FILE, 'utf8'); } catch (e) { return; } // ainda não existe: começa vazio
  try {
    const o = JSON.parse(txt);
    DB = { users: (o && o.users) || {}, sessions: (o && o.sessions) || {} };
  } catch (e) { // arquivo estragado: guarda uma cópia em vez de sobrescrever
    const bad = ACC_FILE + '.estragado-' + Date.now();
    try { fs.renameSync(ACC_FILE, bad); } catch (e2) { /* segue */ }
    console.error('O arquivo de contas estava ilegível. Guardei uma cópia em ' + bad + ' e comecei um novo.');
  }
}
let dbTimer = null;
function writeDb() {
  dbTimer = null;
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const tmp = ACC_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(DB));
    fs.renameSync(tmp, ACC_FILE); // troca de uma vez: queda de energia não deixa arquivo pela metade
  } catch (e) { console.error('Não consegui salvar as contas: ' + e.message); }
}
function saveDb() { if (!dbTimer) dbTimer = setTimeout(writeDb, 300); }
const sha = s => crypto.createHash('sha256').update(String(s)).digest('hex');
const passHash = (pass, salt) => crypto.scryptSync(String(pass), salt, 32).toString('hex');
const fails = new Map(); // tentativas de senha erradas por apelido
function blocked(key) { const f = fails.get(key); return !!f && f.n >= 8 && Date.now() - f.t < 10 * 60e3; }
function failed(key) { const f = fails.get(key); if (!f || Date.now() - f.t > 10 * 60e3) fails.set(key, { n: 1, t: Date.now() }); else f.n++; }
function newSession(key) {
  const token = crypto.randomBytes(24).toString('hex');
  DB.sessions[sha(token)] = { u: key, t: Date.now() };
  const mine = Object.keys(DB.sessions).filter(k => DB.sessions[k].u === key).sort((a, b) => DB.sessions[a].t - DB.sessions[b].t);
  while (mine.length > 5) delete DB.sessions[mine.shift()]; // no máximo 5 aparelhos conectados por conta
  return token;
}
function userOf(session) { const s = DB.sessions[sha(session || '')]; return s ? DB.users[s.u] : null; }
function okProfile(p) { return !!p && typeof p === 'object' && !Array.isArray(p) && Buffer.byteLength(JSON.stringify(p)) <= PROFILE_MAX; }
const ACCOUNT = {
  register(b) {
    const nick = cleanNick(b.nick), key = nick.toLowerCase(), pass = String(b.pass == null ? '' : b.pass);
    if (nick.length < 2 || key === 'jogador') return [400, { ok: false, msg: 'Informe o nome da empresa, com pelo menos 2 letras.' }];
    if (pass.length < 4 || pass.length > 72) return [400, { ok: false, msg: 'A senha precisa ter de 4 a 72 caracteres.' }];
    if (DB.users[key]) return [409, { ok: false, msg: 'Essa empresa já está cadastrada. Use "Entrar" ou escolha outro nome.' }];
    if (b.profile != null && !okProfile(b.profile)) return [400, { ok: false, msg: 'Perfil grande demais para salvar.' }];
    const salt = crypto.randomBytes(16).toString('hex');
    DB.users[key] = { nick, salt, hash: passHash(pass, salt), profile: b.profile || null, created: Date.now(), updated: Date.now() };
    const session = newSession(key); saveDb();
    return [200, { ok: true, nick, session, profile: null }];
  },
  login(b) {
    const key = cleanNick(b.nick).toLowerCase(), u = DB.users[key];
    if (blocked(key)) return [429, { ok: false, msg: 'Muitas tentativas. Espere 10 minutos.' }];
    const want = u ? Buffer.from(u.hash, 'hex') : crypto.randomBytes(32);
    const got = Buffer.from(passHash(b.pass == null ? '' : b.pass, u ? u.salt : 'x'), 'hex');
    if (!u || !crypto.timingSafeEqual(want, got)) { failed(key); return [401, { ok: false, msg: 'Empresa ou senha não conferem.' }]; }
    fails.delete(key);
    const session = newSession(key); saveDb();
    return [200, { ok: true, nick: u.nick, session, profile: u.profile }];
  },
  me(b) {
    const u = userOf(b.session);
    return u ? [200, { ok: true, nick: u.nick, profile: u.profile }] : [401, { ok: false, msg: 'Sessão encerrada. Entre de novo.' }];
  },
  save(b) {
    const u = userOf(b.session);
    if (!u) return [401, { ok: false, msg: 'Sessão encerrada. Entre de novo.' }];
    if (!okProfile(b.profile)) return [400, { ok: false, msg: 'Perfil inválido ou grande demais.' }];
    u.profile = b.profile; u.updated = Date.now(); saveDb();
    return [200, { ok: true }];
  },
  logout(b) { delete DB.sessions[sha(b.session || '')]; saveDb(); return [200, { ok: true }]; }
};

/* ---------- salas ---------- */
const rooms = new Map();
const CODE_CH = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
function newCode() {
  for (;;) {
    let c = '';
    for (let i = 0; i < 4; i++) c += CODE_CH[crypto.randomInt(CODE_CH.length)];
    if (!rooms.has(c)) return c;
  }
}
function cleanNick(s) { // só letras, números, espaço e . _ - (o nome vai para o HTML dos outros jogadores)
  s = String(s == null ? '' : s).normalize('NFC').replace(/[^\p{L}\p{N} ._-]/gu, '').replace(/\s+/g, ' ').trim().slice(0, 16);
  return s || 'Jogador';
}
function uniqueNick(room, nick) {
  const taken = new Set(room.members.map(m => m.nick.toLowerCase()));
  ['você', 'voce', 'seu osvaldo', 'zeca furacão', 'marina'].forEach(n => taken.add(n));
  let n = nick, k = 2;
  while (taken.has(n.toLowerCase())) n = nick.slice(0, 14) + ' ' + (k++);
  return n;
}
function createRoom(nick) {
  if (rooms.size >= MAX_ROOMS) return { err: 'O servidor está cheio de salas. Tente mais tarde.' };
  const room = { code: newCode(), members: [], state: 'lobby', G: null, hpl: 5, stack: 1000, gameId: 0, timer: null, seats: null, holeLog: {}, touched: Date.now() };
  rooms.set(room.code, room);
  return { room, member: addMember(room, nick) };
}
function addMember(room, nick) {
  const m = { token: crypto.randomBytes(18).toString('hex'), nick: uniqueNick(room, cleanNick(nick)), waiters: new Set(), q: [], seq: 1, seen: Date.now(), wasOnline: true, seat: -1, away: false, left: false };
  room.members.push(m);
  return m;
}
const present = room => room.members.filter(m => !m.left);
const isOnline = m => m.waiters.size > 0 || Date.now() - m.seen < 6000; // está com um pedido de espera aberto, ou acabou de fazer um
function roomInfo(room, me) {
  const list = present(room);
  return {
    code: room.code, state: room.state, gameId: room.gameId, pub: !!room.pub, startsIn: room.startAt ? Math.max(0, room.startAt - Date.now()) : 0,
    players: list.map(m => ({ nick: m.nick, online: isOnline(m), you: m === me, host: m === list[0], seated: m.seat >= 0 })),
    youHost: list[0] === me, max: NSEATS
  };
}

/* ---------- envio ---------- */
function send(m, event, data) { // fila numerada por jogador; quem está esperando (long-polling) recebe na hora
  m.q.push({ n: ++m.seq, event, data });
  if (m.q.length > 40) m.q.shift();
  Array.from(m.waiters).forEach(w => w());
}
function pushRoom(room) { present(room).forEach(m => send(m, 'room', roomInfo(room, m))); }
function pushState(room) {
  const fx = room.G.fx; room.G.fx = [];
  present(room).forEach(m => { if (m.seat >= 0) send(m, 'state', viewFor(room, m.seat, fx)); });
}

/* visão de um jogador: ele vira o assento 0; cartas alheias só aparecem quando reveladas */
function viewFor(room, v, fx) {
  const G = room.G, n = G.players.length;
  const rot = i => (i < 0 ? i : (i - v + n) % n);
  const players = [];
  for (let k = 0; k < n; k++) {
    const real = (v + k) % n, p = G.players[real], mine = real === v, seat = room.seats[real];
    const show = mine || p.revealed;
    players.push({
      id: k, name: p.name, human: mine, remote: !mine && !!seat, empty: !!p.empty, away: !!(seat && (seat.away || seat.left)), style: p.style, stack: p.stack,
      hole: show ? p.hole.slice() : (p.hole.length && !p.out ? [0, 0] : []),
      bet: p.bet, total: p.total, folded: p.folded, allIn: p.allIn, out: p.out, actedAt: p.actedAt,
      lastAction: p.lastAction, revealed: p.revealed, won: p.won, hand: show ? p.hand : null
    });
  }
  const alive = G.players.filter(p => p.stack > 0).length;
  let gameOver = null;
  if (G.phase === 'showdown') { // quem zerou as fichas perdeu; quem ficou sozinho com fichas ganhou
    if (G.players[v].stack <= 0) gameOver = 'lose';
    else if (alive <= 1) gameOver = 'win';
  }
  return {
    gameId: room.gameId, code: room.code, hpl: room.hpl,
    players, dealer: rot(G.dealer), sbIdx: rot(G.sbIdx), bbIdx: rot(G.bbIdx),
    handNo: G.handNo, level: G.level, sb: G.sb, bb: G.bb,
    deck: [], board: G.board.slice(), street: G.street, currentBet: G.currentBet, minRaise: G.minRaise, toAct: rot(G.toAct),
    phase: G.phase, runout: G.runout,
    results: G.results ? G.results.map(r => Object.assign({}, r, { winners: r.winners.map(w => Object.assign({}, w, { i: rot(w.i) })) })) : null,
    highlight: G.highlight.slice(), gameOver, tips: G.tips || 0,
    history: G.history.slice(-12).map(h => {
      const lines = h.lines.filter(l => l.t.indexOf('Suas cartas:') !== 0).map(l => ({ t: l.t, c: l.c }));
      const mineTxt = (room.holeLog[h.no] || [])[v];
      if (mineTxt) lines.splice(Math.min(3, lines.length), 0, { t: 'Suas cartas: ' + mineTxt, c: 'sys' });
      return { no: h.no, sb: h.sb, bb: h.bb, lines };
    }),
    fx: (fx || []).map(f => (f.type === 'collect' ? { type: 'collect', seats: f.seats.map(rot) } : { type: f.type, seat: rot(f.seat) })),
    mcIters: 0
  };
}

/* ---------- partida ---------- */
function startGame(room) {
  clearTimeout(room.timer); room.timer = null; room.startAt = 0;
  if (room.state !== 'lobby' || rooms.get(room.code) !== room) return;
  const humans = present(room).slice(0, NSEATS);
  if (!humans.length) { rooms.delete(room.code); return; }
  E.newGame({ stack: room.stack, hpl: room.hpl, styles: room.styles || BOT_STYLES });
  room.G = E.state(); room.gameId++; room.over = false; room.holeLog = {};
  room.seats = [];
  // humanos em assentos sorteados. Departamento: os lugares vagos ficam com os bots. Sala privada: ficam vazios (sem bots).
  const solo = !room.pub;
  const order = solo && humans.length === 2 ? [0, 2] : solo && humans.length === 3 ? [0, 1, 2] : [0, 1, 2, 3]; // 2 jogadores sentam frente a frente
  for (let i = order.length - 1; i > 0; i--) { const j = crypto.randomInt(i + 1); const t = order[i]; order[i] = order[j]; order[j] = t; }
  room.members.forEach(m => { m.seat = -1; });
  const botNames = room.G.players.slice(1).map(p => ({ name: p.name, style: p.style }));
  let b = 0;
  for (let s = 0; s < NSEATS; s++) {
    const p = room.G.players[s], h = humans[order.indexOf(s)];
    if (h) { h.seat = s; room.seats[s] = h; p.name = h.nick; p.style = 'equilibrado'; p.human = true; }
    else if (solo) { room.seats[s] = null; p.name = ''; p.human = false; p.stack = 0; p.out = true; p.empty = true; } // lugar vazio: fora da partida desde o início
    else { const bn = botNames[b++]; room.seats[s] = null; p.name = bn.name; p.style = bn.style; p.human = false; }
  }
  room.state = 'playing';
  pushRoom(room);
  beginHand(room);
}
function beginHand(room) {
  E.use(room.G, room.hpl);
  E.startHand();
  room.holeLog[room.G.handNo] = room.G.players.map(p => (p.out ? '' : E.cardsText(p.hole)));
  delete room.holeLog[room.G.handNo - 13];
  pushState(room);
  schedule(room, SHUFFLE_MS);
}
function schedule(room, extra) {
  clearTimeout(room.timer);
  const G = room.G; extra = extra || 0;
  if (G.phase === 'betting') {
    const i = G.toAct, seat = room.seats[i];
    if (!seat) { // bot "pensa" de 0,8 a 2 s
      room.timer = wait(() => { E.use(room.G, room.hpl); const a = E.botDecide(E.makeView(i)); act(room, i, a); }, extra + 800 + Math.random() * 1200);
    } else {
      const gone = seat.left || seat.away || !isOnline(seat);
      room.timer = wait(() => autoAct(room, i), extra + (gone ? AWAY_MS : TURN_MS));
    }
  } else if (G.phase === 'deal') {
    room.timer = wait(() => { E.use(room.G, room.hpl); E.advanceStreet(); pushState(room); schedule(room); }, extra + (G.runout ? 1400 : 850));
  } else if (G.phase === 'showdown') {
    const humansAlive = room.seats.some((m, s) => m && !m.left && G.players[s].stack > 0);
    const alive = G.players.filter(p => p.stack > 0).length;
    const pause = G.results && G.results[0].uncontested ? 4600 : 7600;
    if (alive <= 1 || !humansAlive) { room.timer = wait(() => endGame(room), pause); }
    else room.timer = wait(() => beginHand(room), pause);
  }
}
function autoAct(room, i) {
  E.use(room.G, room.hpl);
  const L = E.legal(i);
  act(room, i, { type: L.toCall > 0 ? 'fold' : 'check' });
}
function act(room, i, a) {
  E.use(room.G, room.hpl);
  const type = ['fold', 'check', 'call', 'raise'].indexOf(a && a.type) >= 0 ? a.type : 'fold';
  const amount = Number.isFinite(Number(a && a.amount)) ? Math.floor(Number(a.amount)) : 0;
  if (!E.applyAction(i, { type, amount })) return false;
  room.touched = Date.now();
  pushState(room);
  schedule(room);
  return true;
}
function endGame(room) {
  clearTimeout(room.timer); room.timer = null;
  if (room.pub) { // mesa de departamento: acabou, fecha (quem quiser joga outra); fica 5 min só para ninguém perder a tela final
    room.state = 'closed'; pushRoom(room);
    room.timer = setTimeout(() => rooms.delete(room.code), 5 * 60e3); room.timer.unref();
    return;
  }
  room.state = 'lobby'; room.members.forEach(m => { m.seat = -1; m.away = false; });
  room.members = room.members.filter(m => !m.left);
  if (!room.members.length) { rooms.delete(room.code); return; }
  pushRoom(room);
}
function leave(room, m) {
  m.left = true;
  send(m, 'bye', {});
  if (room.state === 'lobby') room.members = room.members.filter(x => x !== m);
  if (!present(room).length) { clearTimeout(room.timer); rooms.delete(room.code); return; }
  pushRoom(room);
  if (room.state === 'playing' && room.G.phase === 'betting' && room.G.toAct === m.seat) schedule(room); // era a vez dele: age já
}
setInterval(() => { // limpeza: sala sem ninguém conectado há 10 min, ou parada há 3 h
  const now = Date.now();
  rooms.forEach(room => {
    const online = present(room).some(isOnline);
    if (online) { room.empty = 0; if (now - room.touched > 3 * 3600e3) { clearTimeout(room.timer); rooms.delete(room.code); } return; }
    room.empty = room.empty || now;
    if (now - room.empty > 10 * 60e3) { clearTimeout(room.timer); rooms.delete(room.code); }
  });
}, 60e3).unref();
setInterval(() => { // presença: avisa a sala quando alguém cai ou volta
  rooms.forEach(room => {
    let changed = false;
    present(room).forEach(m => { const on = isOnline(m); if (on !== m.wasOnline) { m.wasOnline = on; changed = true; } });
    if (changed) pushRoom(room);
  });
}, 3000).unref();

/* ---------- HTTP ---------- */
// O jogo pode estar hospedado em outro endereço (Netlify, GitHub Pages) e falar com este servidor: por isso o CORS aberto.
// Não há cookies: quem se identifica manda o próprio token no corpo do pedido.
const CORS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Max-Age': '86400' };
function json(res, code, obj) {
  if (res.writableEnded || res.destroyed) return;
  const body = JSON.stringify(obj);
  res.writeHead(code, Object.assign({ 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(body) }, CORS));
  res.end(body);
}
function readBody(req, max) {
  return new Promise((resolve, reject) => {
    let size = 0; const parts = [];
    req.on('data', c => { size += c.length; if (size > (max || 4096)) { reject(new Error('grande')); req.destroy(); } else parts.push(c); });
    req.on('end', () => { try { resolve(parts.length ? JSON.parse(Buffer.concat(parts).toString('utf8')) : {}); } catch (e) { reject(e); } });
    req.on('error', reject);
  });
}
function find(code, token) {
  const room = rooms.get(String(code || '').toUpperCase().trim());
  if (!room) return {};
  const m = room.members.find(x => !x.left && x.token === token);
  return { room, m };
}
const API = {
  create(b) {
    const r = createRoom(b.nick);
    if (r.err) return [503, { ok: false, msg: r.err }];
    return [200, { ok: true, room: r.room.code, token: r.member.token }];
  },
  sit(b) { // mesa de departamento: senta com quem escolheu a mesma mesa; depois de uma espera curta os bots completam
    const id = String(b.table || '').slice(0, 80);
    if (!id) return [400, { ok: false, msg: 'Mesa inválida.' }];
    let room = Array.from(rooms.values()).find(r => r.pub === id && r.state === 'lobby' && present(r).length < NSEATS), m;
    if (room) m = addMember(room, b.nick);
    else {
      const r = createRoom(b.nick);
      if (r.err) return [503, { ok: false, msg: r.err }];
      room = r.room; m = r.member; room.pub = id;
      const stack = Math.floor(Number(b.stack)), hpl = Math.floor(Number(b.hpl));
      room.stack = stack >= 200 && stack <= 1000000 ? stack : 1000;
      room.hpl = hpl >= 2 && hpl <= 30 ? hpl : 5;
      room.styles = Array.isArray(b.styles) && b.styles.length === 3 && b.styles.every(s => BOT_STYLES.indexOf(s) >= 0) ? b.styles.slice() : null;
      room.startAt = Date.now() + PUB_WAIT_MS / SPEED;
      room.timer = wait(() => startGame(room), PUB_WAIT_MS);
    }
    if (present(room).length >= NSEATS) startGame(room); else pushRoom(room);
    return [200, { ok: true, room: room.code, token: m.token }];
  },
  join(b) {
    const room = rooms.get(String(b.room || '').toUpperCase().trim());
    if (!room || room.pub) return [404, { ok: false, msg: 'Sala não encontrada. Confira o código.' }];
    if (room.state !== 'lobby') return [409, { ok: false, msg: 'Essa sala já está no meio de uma partida. Espere acabar e entre de novo.' }];
    if (present(room).length >= NSEATS) return [409, { ok: false, msg: 'A sala está cheia (4 lugares).' }];
    const m = addMember(room, b.nick);
    pushRoom(room);
    return [200, { ok: true, room: room.code, token: m.token }];
  },
  start(b) {
    const { room, m } = find(b.room, b.token);
    if (!m) return [404, { ok: false, msg: 'Sala não encontrada.' }];
    if (room.state !== 'lobby') return [409, { ok: false, msg: 'A partida já começou.' }];
    if (room.pub) return [409, { ok: false, msg: 'A mesa do departamento começa sozinha.' }];
    if (present(room)[0] !== m) return [403, { ok: false, msg: 'Só quem criou a sala pode começar.' }];
    if (present(room).length < 2) return [409, { ok: false, msg: 'A sala privada não tem bots: espere pelo menos mais um jogador entrar.' }];
    room.stack = [500, 1000, 2000, 5000].indexOf(Number(b.stack)) >= 0 ? Number(b.stack) : 1000;
    room.hpl = [3, 5, 8].indexOf(Number(b.hpl)) >= 0 ? Number(b.hpl) : 5;
    room.touched = Date.now();
    startGame(room);
    return [200, { ok: true }];
  },
  act(b) {
    const { room, m } = find(b.room, b.token);
    if (!m) return [404, { ok: false, msg: 'Sala não encontrada.' }];
    if (room.state !== 'playing' || m.seat < 0 || room.G.phase !== 'betting' || room.G.toAct !== m.seat) return [409, { ok: false, msg: 'Não é a sua vez.' }];
    m.away = false;
    return [200, { ok: act(room, m.seat, { type: b.type, amount: b.amount }) }];
  },
  leave(b) {
    const { room, m } = find(b.room, b.token);
    if (m) leave(room, m);
    return [200, { ok: true }];
  }
};
const POLL_MS = 25000;
function poll(res, b) { // long-polling: responde assim que houver novidade, ou vazio depois de 25 s
  const { room, m } = find(b.room, b.token);
  if (!m) return json(res, 404, { ok: false, msg: 'Sala não encontrada.' });
  m.seen = Date.now(); m.away = false;
  const since = Math.floor(Number(b.since)) || 0;
  if (since <= 0 || since > m.seq || (m.q.length && since < m.q[0].n - 1)) { // primeira vez, ou perdeu avisos: manda a situação atual inteira
    const ev = [{ event: 'room', data: roomInfo(room, m) }];
    if (room.state === 'playing' && m.seat >= 0) ev.push({ event: 'state', data: viewFor(room, m.seat, []) });
    return json(res, 200, { ok: true, seq: m.seq, events: ev });
  }
  const reply = () => json(res, 200, { ok: true, seq: m.seq, events: m.q.filter(e => e.n > since).map(e => ({ event: e.event, data: e.data })) });
  if (m.seq > since) return reply();
  let t = null;
  const w = () => { clearTimeout(t); if (!m.waiters.delete(w)) return; m.seen = Date.now(); reply(); };
  t = setTimeout(w, POLL_MS / SPEED);
  m.waiters.add(w);
  res.on('close', () => { clearTimeout(t); m.waiters.delete(w); });
}
const server = http.createServer((req, res) => {
  let u;
  try { u = new URL(req.url, 'http://x'); } catch (e) { res.writeHead(400); res.end(); return; }
  const p = u.pathname;
  if (req.method === 'GET' && (p === '/' || p === '/index.html')) {
    fs.readFile(INDEX, (err, buf) => {
      if (err) { res.writeHead(500); res.end('index.html não encontrado'); return; }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff' });
      res.end(buf);
    });
    return;
  }
  if (req.method === 'OPTIONS') { res.writeHead(204, CORS); res.end(); return; }
  if (req.method === 'GET' && p === '/api/ping') return json(res, 200, { ok: true, app: 'poker-office', rooms: rooms.size });
  if (req.method === 'POST' && p.indexOf('/api/conta/') === 0 && Object.prototype.hasOwnProperty.call(ACCOUNT, p.slice(11))) {
    readBody(req, PROFILE_MAX + 4096).then(b => { const r = ACCOUNT[p.slice(11)](b && typeof b === 'object' ? b : {}); json(res, r[0], r[1]); })
      .catch(() => json(res, 400, { ok: false, msg: 'Pedido inválido ou grande demais.' }));
    return;
  }
  if (req.method === 'POST' && p === '/api/poll') {
    readBody(req).then(b => poll(res, b && typeof b === 'object' ? b : {})).catch(() => json(res, 400, { ok: false, msg: 'Pedido inválido.' }));
    return;
  }
  const name = p.indexOf('/api/') === 0 ? p.slice(5) : '';
  if (req.method === 'POST' && Object.prototype.hasOwnProperty.call(API, name)) {
    readBody(req).then(b => { const r = API[name](b && typeof b === 'object' ? b : {}); json(res, r[0], r[1]); })
      .catch(() => json(res, 400, { ok: false, msg: 'Pedido inválido.' }));
    return;
  }
  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('Não encontrado');
});
loadDb();
process.on('exit', () => { if (dbTimer) { clearTimeout(dbTimer); writeDb(); } }); // não perde o último salvamento ao fechar
process.on('SIGINT', () => process.exit(0));
if (require.main === module) {
  server.listen(PORT, '0.0.0.0', () => {
    console.log('Poker Office no ar.');
    console.log('  Neste PC:      http://localhost:' + PORT);
    const nets = require('os').networkInterfaces();
    Object.keys(nets).forEach(k => nets[k].forEach(n => { if (n.family === 'IPv4' && !n.internal) console.log('  Na rede local: http://' + n.address + ':' + PORT); }));
    console.log('Para parar: Ctrl+C');
  });
}
module.exports = { server, rooms, E };
