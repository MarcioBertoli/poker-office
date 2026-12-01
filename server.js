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
process.env.TZ = process.env.TZ || 'America/Sao_Paulo'; // o "dia" do ponto e das metas é o de Brasília, para todo mundo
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

/* ---------- motor (Parte 1) e regras da conta salário (Parte 2) do index.html, dentro de um contexto isolado ----------
   O servidor usa exatamente as mesmas regras do jogo para buy-in, prêmio, ponto, compras e metas: assim o saldo
   de quem tem conta é calculado aqui, e não no navegador. */
function loadEngine() {
  const html = fs.readFileSync(INDEX, 'utf8');
  const start = html.indexOf('<script>');
  const bots = html.indexOf('function botDecide(');
  const end = html.indexOf('\n/* =====', bots);
  const pend = html.indexOf('/* ---------- Testes', end);
  if (start < 0 || bots < 0 || end < 0 || pend < 0) throw new Error('Não achei o motor do jogo no index.html.');
  const ctx = vm.createContext({ __rand: () => crypto.randomInt(0, 0x100000000) / 0x100000000 });
  vm.runInContext(html.slice(start + 8, end), ctx, { filename: 'motor(index.html)' });
  vm.runInContext(html.slice(end, pend), ctx, { filename: 'plataforma(index.html)' });
  vm.runInContext(
    'Math.random = __rand; Platform.noSave = true;' + // embaralhamento e sorteios com gerador criptográfico
    'globalThis.__E = { use(g, hpl) { G = g; HANDS_PER_LEVEL = hpl; }, state() { return G; },' +
    ' newGame, startHand, applyAction, advanceStreet, legal, makeView, botDecide, cardsText, scoreCat, fmt, tipDealer };' +
    'globalThis.__P = { Platform, ECON_KEYS, WELCOME_GD, PRIV_BUYINS };', ctx);
  return ctx;
}
const CTX = loadEngine(), E = CTX.__E, ECO = CTX.__P;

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
// Tentativas de senha erradas: o bloqueio é por nome + endereço de quem tenta (8 em 10 min), para um colega não conseguir trancar
// a conta de outro de propósito. Um teto bem maior por nome segura quem tenta de muitos endereços.
const fails = new Map();
const FAIL_WIN = 10 * 60e3;
function failCount(k) { const f = fails.get(k); return f && Date.now() - f.t < FAIL_WIN ? f.n : 0; }
function blocked(key, ip) { return failCount(key + '|' + ip) >= 8 || failCount(key) >= 60; }
function failed(key, ip) {
  [key + '|' + ip, key].forEach(k => { const f = fails.get(k); if (!f || Date.now() - f.t > FAIL_WIN) fails.set(k, { n: 1, t: Date.now() }); else f.n++; });
  if (fails.size > 20000) fails.forEach((f, k) => { if (Date.now() - f.t > FAIL_WIN) fails.delete(k); }); // não deixa a lista crescer sem fim
}
function clientIp(req) { // atrás do túnel (Tailscale/Cloudflare) o pedido chega de 127.0.0.1: o endereço real vem no cabeçalho do túnel
  const sock = (req.socket && req.socket.remoteAddress) || '';
  const local = sock === '127.0.0.1' || sock === '::1' || sock === '::ffff:127.0.0.1';
  const fwd = local ? String(req.headers['x-forwarded-for'] || '').split(',').pop().trim() : ''; // o último da lista é o que o túnel acrescentou (o resto quem manda é o navegador)
  return (fwd || sock).slice(0, 64);
}
function newSession(key) {
  const token = crypto.randomBytes(24).toString('hex');
  DB.sessions[sha(token)] = { u: key, t: Date.now() };
  const mine = Object.keys(DB.sessions).filter(k => DB.sessions[k].u === key).sort((a, b) => DB.sessions[a].t - DB.sessions[b].t);
  while (mine.length > 5) delete DB.sessions[mine.shift()]; // no máximo 5 aparelhos conectados por conta
  return token;
}
function userOf(session) { const s = DB.sessions[sha(session || '')]; return s ? DB.users[s.u] : null; }
function keyOf(session) { const s = DB.sessions[sha(session || '')]; return s && DB.users[s.u] ? s.u : null; }
function okProfile(p) { return !!p && typeof p === 'object' && !Array.isArray(p) && Buffer.byteLength(JSON.stringify(p)) <= PROFILE_MAX; }
/* ---------- carteira: saldo, ponto, compras, metas e conquistas são do servidor; o resto do perfil (foto, tema, empresa...) vem do navegador ---------- */
const ECON = Array.from(ECO.ECON_KEYS);
function fixEcon(p) { // garante os campos da carteira no formato certo (conta antiga ou arquivo mexido à mão)
  const d = ECO.Platform.defaults();
  ECON.forEach(k => {
    const v = p[k], dv = d[k];
    const bad = v === undefined || (dv !== null && (Array.isArray(dv) ? !Array.isArray(v) : typeof v !== typeof dv || (typeof dv === 'object' && (v === null || Array.isArray(v)))));
    if (bad) p[k] = dv;
  });
  if (!Number.isFinite(p.gd)) p.gd = 0;
  p.stats = Object.assign(d.stats, p.stats);
  if (p.active && (typeof p.active !== 'object' || !Number.isFinite(p.active.cost))) p.active = null;
}
function econOf(u) { if (!u.profile) u.profile = {}; fixEcon(u.profile); const o = {}; ECON.forEach(k => { o[k] = u.profile[k]; }); return JSON.parse(JSON.stringify(o)); }
function strip(p) { const o = {}; if (p && typeof p === 'object' && !Array.isArray(p)) Object.keys(p).forEach(k => { if (ECON.indexOf(k) < 0) o[k] = p[k]; }); return o; }
function fixShared(p) { // empresa vem do navegador (o vínculo é verificado lá, em modo demonstração), mas entra na regra das mesas só de colegas: garante o formato
  if (!Array.isArray(p.companies)) p.companies = [];
  p.companies = p.companies.filter(c => c && typeof c === 'object' && typeof c.id === 'string').slice(0, 30);
  if (p.company != null && (typeof p.company !== 'object' || typeof p.company.id !== 'string')) p.company = null;
}
function eco(u, fn) { // roda as regras da conta salário (as mesmas do jogo) sobre o perfil guardado aqui
  if (!u.profile || typeof u.profile !== 'object') u.profile = {};
  fixEcon(u.profile); fixShared(u.profile);
  const Pl = ECO.Platform; Pl.P = u.profile; Pl.fresh = [];
  let r, fresh = [];
  try { r = fn(Pl); } finally { fresh = Array.from(Pl.fresh); Pl.P = null; Pl.fresh = []; }
  u.updated = Date.now(); saveDb();
  return { r, fresh };
}
function newAccount(u) { eco(u, Pl => { Pl.tx('Bônus de boas-vindas', ECO.WELCOME_GD); Pl.roll(); }); }
function refundPub(u, why) { // devolve o buy-in de uma mesa de departamento que não chegou a começar
  eco(u, Pl => { const a = Pl.P.active; if (!a) return; const tb = Pl.table(a.id); if (a.cost) Pl.tx(why, a.cost); if (tb) Pl.P.stats.rake -= tb.fee; Pl.P.active = null; });
}
function seatOf(key) { // mesa ou sala em que a conta ainda está (para voltar depois de recarregar a página)
  let best = null;
  rooms.forEach(room => {
    if (room.state === 'closed') return;
    room.members.forEach(m => {
      if (m.user !== key || m.left || m.forfeit || m.placed) return;
      const s = { room: room.code, token: m.token, pub: room.pub || null, state: room.state };
      if (!best || (room.state === 'playing' && best.state !== 'playing')) best = s;
    });
  });
  return best;
}
const OPS = { // operações da carteira que o jogo pede ao servidor
  claimDaily: Pl => Pl.claimDaily(),
  claimFolha: Pl => Pl.claimFolha(),
  claimMission: (Pl, a) => Pl.claimMission(String(a[0])),
  buy: (Pl, a) => Pl.buy(String(a[0])),
  buyItem: (Pl, a) => Pl.buyItem(String(a[0])),
  gift: (Pl, a) => Pl.gift(String(a[0]), cleanNick(a[1])),
  spin: Pl => Pl.spin()
};
const ACCOUNT = {
  register(b) {
    const nick = cleanNick(b.nick), key = nick.toLowerCase(), pass = String(b.pass == null ? '' : b.pass);
    if (nick.length < 2 || key === 'jogador') return [400, { ok: false, msg: 'Escolha um nome com pelo menos 2 letras.' }];
    if (pass.length < 4 || pass.length > 72) return [400, { ok: false, msg: 'A senha precisa ter de 4 a 72 caracteres.' }];
    if (DB.users[key]) return [409, { ok: false, msg: 'Esse nome já tem cadastro. Use "Entrar" ou escolha outro nome.' }];
    if (b.profile != null && !okProfile(b.profile)) return [400, { ok: false, msg: 'Perfil grande demais para salvar.' }];
    const salt = crypto.randomBytes(16).toString('hex');
    DB.users[key] = { nick, salt, hash: passHash(pass, salt), profile: strip(b.profile), created: Date.now(), updated: Date.now() };
    newAccount(DB.users[key]); // a carteira começa aqui, com o bônus de boas-vindas (o saldo do navegador não vale)
    const session = newSession(key); saveDb();
    return [200, { ok: true, nick, session, profile: DB.users[key].profile }];
  },
  login(b, ip) {
    const key = cleanNick(b.nick).toLowerCase(), u = DB.users[key];
    if (blocked(key, ip)) return [429, { ok: false, msg: 'Muitas tentativas. Espere 10 minutos.' }];
    const want = u && u.hash ? Buffer.from(u.hash, 'hex') : crypto.randomBytes(32);
    const got = Buffer.from(passHash(b.pass == null ? '' : b.pass, u && u.salt ? u.salt : 'x'), 'hex');
    if (!u || !u.hash || !crypto.timingSafeEqual(want, got)) { failed(key, ip); return [401, { ok: false, msg: 'Nome ou senha não conferem.' }]; }
    fails.delete(key + '|' + ip);
    const session = newSession(key); saveDb();
    econOf(u);
    return [200, { ok: true, nick: u.nick, session, profile: u.profile, seat: seatOf(key) }];
  },
  me(b) {
    const key = keyOf(b.session), u = key && DB.users[key];
    if (!u) return [401, { ok: false, msg: 'Sessão encerrada. Entre de novo.' }];
    econOf(u);
    return [200, { ok: true, nick: u.nick, profile: u.profile, seat: seatOf(key) }];
  },
  save(b) {
    const u = userOf(b.session);
    if (!u) return [401, { ok: false, msg: 'Sessão encerrada. Entre de novo.' }];
    if (!okProfile(b.profile)) return [400, { ok: false, msg: 'Perfil inválido ou grande demais.' }];
    // do navegador só vale o que não é carteira; "partial" (aba fechando, sem a foto) junta ao perfil guardado em vez de trocar
    u.profile = Object.assign(b.partial ? strip(u.profile) : {}, strip(b.profile), econOf(u)); u.updated = Date.now(); saveDb();
    return [200, { ok: true, econ: econOf(u) }];
  },
  op(b) {
    const u = userOf(b.session);
    if (!u) return [401, { ok: false, msg: 'Sessão encerrada. Entre de novo.' }];
    if (!Object.prototype.hasOwnProperty.call(OPS, b.op)) return [400, { ok: false, msg: 'Operação inválida.' }];
    const args = Array.isArray(b.args) ? b.args.slice(0, 3) : [];
    const { r, fresh } = eco(u, Pl => OPS[b.op](Pl, args));
    return [200, { ok: true, ret: r === undefined ? null : JSON.parse(JSON.stringify(r)), econ: econOf(u), fresh }];
  },
  logout(b) { delete DB.sessions[sha(b.session || '')]; saveDb(); return [200, { ok: true }]; },
  social(b) { // entrar com Google ou Facebook: confere o token direto com o Google/Facebook e abre (ou cria) a conta
    const prov = b.provider === 'google' || b.provider === 'facebook' ? b.provider : '', token = String(b.token || '').slice(0, 4096);
    if (!prov || !token) return [400, { ok: false, msg: 'Pedido inválido.' }];
    const name = prov === 'google' ? 'Google' : 'Facebook', appId = SOCIAL_IDS[prov];
    if (!appId) return [400, { ok: false, msg: 'Entrar com ' + name + ' não está ativado neste servidor.' }];
    return verifySocial(prov, token, appId).then(who => {
      if (!who) return [401, { ok: false, msg: 'Não deu para confirmar a sua conta ' + name + '. Tente de novo.' }];
      const key = prov + ':' + who.id; let u = DB.users[key], created = false; // a chave tem ":", que nunca aparece num nome limpo: não colide com conta de senha
      if (!u) { u = DB.users[key] = { nick: cleanNick(who.name), social: prov, profile: { nick: cleanNick(who.name) }, created: Date.now(), updated: Date.now() }; newAccount(u); created = true; }
      const session = newSession(key); saveDb(); econOf(u);
      return [200, { ok: true, nick: u.nick, session, profile: u.profile, created, seat: seatOf(key) }];
    }).catch(() => [502, { ok: false, msg: 'O servidor não conseguiu falar com o ' + name + '. Tente de novo.' }]);
  }
};
// IDs públicos do login social: os mesmos do index.html (GOOGLE_CLIENT_ID e FACEBOOK_APP_ID); dá para trocar por variável de ambiente
const SOCIAL_IDS = (() => {
  const html = fs.readFileSync(INDEX, 'utf8'), get = n => { const m = new RegExp('const ' + n + "\\s*=\\s*'([^']*)'").exec(html); return m ? m[1] : ''; };
  return { google: process.env.PO_GOOGLE_CLIENT_ID || get('GOOGLE_CLIENT_ID'), facebook: process.env.PO_FACEBOOK_APP_ID || get('FACEBOOK_APP_ID') };
})();
async function verifySocial(prov, token, appId) {
  const getJson = async (url, headers) => { const r = await fetch(url, { headers: headers || {}, signal: AbortSignal.timeout(8000) }); return r.ok ? r.json() : null; };
  if (prov === 'google') { // o token tem de ter sido emitido para ESTE jogo (aud = Client ID)
    const info = await getJson('https://oauth2.googleapis.com/tokeninfo?access_token=' + encodeURIComponent(token));
    if (!info || (info.aud !== appId && info.azp !== appId) || !info.sub) return null;
    const me = await getJson('https://openidconnect.googleapis.com/v1/userinfo', { Authorization: 'Bearer ' + token });
    return { id: info.sub, name: (me && (me.given_name || me.name)) || 'Jogador' };
  }
  const app = await getJson('https://graph.facebook.com/app?access_token=' + encodeURIComponent(token)); // o token tem de ser DESTE app
  if (!app || String(app.id) !== String(appId)) return null;
  const me = await getJson('https://graph.facebook.com/me?fields=id,first_name,name&access_token=' + encodeURIComponent(token));
  return me && me.id ? { id: me.id, name: me.first_name || me.name || 'Jogador' } : null;
}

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
function createRoom(key) {
  if (rooms.size >= MAX_ROOMS) return { err: 'O servidor está cheio de salas. Tente mais tarde.' };
  const room = { code: newCode(), members: [], state: 'lobby', G: null, hpl: 5, stack: 1000, gameId: 0, timer: null, seats: null, holeLog: {}, touched: Date.now() };
  rooms.set(room.code, room);
  return { room, member: addMember(room, key) };
}
function addMember(room, key) { // cada lugar é de uma conta: é dela que sai a entrada e para ela que vai o prêmio
  const m = { token: crypto.randomBytes(18).toString('hex'), user: key, nick: uniqueNick(room, cleanNick(DB.users[key].nick)), waiters: new Set(), q: [], seq: 1, seen: Date.now(), wasOnline: true, seat: -1, away: false, left: false, paid: 0, placed: 0, forfeit: false, result: null };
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
    youHost: list[0] === me, max: NSEATS, buy: room.buy || 0
  };
}

/* ---------- envio ---------- */
function send(m, event, data) { // fila numerada por jogador; quem está esperando (long-polling) recebe na hora
  m.q.push({ n: ++m.seq, event, data });
  if (m.q.length > 40) m.q.shift();
  Array.from(m.waiters).forEach(w => w());
}
const watchersOf = room => room.watchers || (room.watchers = []);
function pushRoom(room) {
  present(room).forEach(m => send(m, 'room', roomInfo(room, m)));
  watchersOf(room).forEach(w => send(w, 'room', roomInfo(room, null)));
}
function pushState(room) {
  const fx = room.G.fx; room.G.fx = [];
  let open = null; const openView = () => open || (open = viewFor(room, 0, fx, true)); // visão de quem assiste: nenhuma carta fechada
  present(room).forEach(m => { if (m.seat >= 0) send(m, 'state', viewFor(room, m.seat, fx)); else if (m.pending) send(m, 'state', Object.assign({}, openView(), { pending: true })); });
  watchersOf(room).forEach(w => send(w, 'state', openView()));
}

/* visão de um jogador: ele vira o assento 0; cartas alheias só aparecem quando reveladas.
   watch: visão de quem só assiste (nenhuma carta fechada, ninguém é "você") */
function viewFor(room, v, fx, watch) {
  const G = room.G, n = G.players.length;
  const rot = i => (i < 0 ? i : (i - v + n) % n);
  const players = [];
  for (let k = 0; k < n; k++) {
    const real = (v + k) % n, p = G.players[real], mine = !watch && real === v, seat = room.seats[real];
    const show = mine || p.revealed;
    players.push({
      id: k, name: p.name, human: mine, remote: !mine && !!seat, empty: !!p.empty, away: !!(seat && (seat.away || seat.left)), style: p.style, stack: p.stack,
      hole: show ? p.hole.slice() : (p.hole.length && !p.out ? [0, 0] : []),
      bet: p.bet, total: p.total, folded: p.folded, allIn: p.allIn, out: p.out, actedAt: p.actedAt,
      lastAction: p.lastAction, revealed: p.revealed, won: p.won, hand: show ? p.hand : null
    });
  }
  const me = watch ? null : room.seats[v];
  let gameOver = null;
  if (G.phase === 'showdown' && !watch) { // quem zerou as fichas perdeu; no fim da partida, quem ficou em 1º ganhou
    if (G.players[v].stack <= 0) gameOver = 'lose';
    else if (room.over) gameOver = me && me.placed === 1 ? 'win' : 'lose';
  }
  return {
    gameId: room.gameId, code: room.code, hpl: room.hpl, pub: room.pub || null, buy: room.pub ? 0 : room.buy || 0,
    watch: !!watch, over: !!room.over, joinable: !!(watch && room.pub && !room.over && freeBots(room) > (room.pending || []).length),
    res: me && me.result ? Object.assign({}, me.result) : null,
    players, dealer: rot(G.dealer), sbIdx: rot(G.sbIdx), bbIdx: rot(G.bbIdx),
    handNo: G.handNo, level: G.level, sb: G.sb, bb: G.bb,
    deck: [], board: G.board.slice(), street: G.street, currentBet: G.currentBet, minRaise: G.minRaise, toAct: rot(G.toAct),
    phase: G.phase, runout: G.runout,
    results: G.results ? G.results.map(r => Object.assign({}, r, { winners: r.winners.map(w => Object.assign({}, w, { i: rot(w.i) })) })) : null,
    highlight: G.highlight.slice(), gameOver, tips: G.tips || 0,
    history: G.history.slice(-12).map(h => {
      const lines = h.lines.filter(l => l.t.indexOf('Suas cartas:') !== 0).map(l => ({ t: l.t, c: l.c }));
      const mineTxt = watch ? '' : (room.holeLog[h.no] || [])[v];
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
  if (!humans.length) { dropRoom(room); return; }
  E.newGame({ stack: room.stack, hpl: room.hpl, styles: room.styles || BOT_STYLES });
  room.G = E.state(); room.gameId++; room.over = false; room.holeLog = {}; room.settled = '';
  humans.forEach(m => { m.placed = 0; m.forfeit = false; m.result = null; m.fresh = []; });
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
// lugares de bot ainda na partida (mesa de departamento): é neles que entra quem chega com a mesa em andamento
const botSeats = room => room.G ? room.G.players.map((p, s) => s).filter(s => !room.seats[s] && !room.G.players[s].out && !room.G.players[s].empty) : [];
const freeBots = room => botSeats(room).length;
function seatPending(room) { // entre uma mão e outra: quem pagou para entrar assume o lugar de um bot, com as fichas iniciais da mesa
  room.pending = (room.pending || []).filter(m => !m.left && m.pending);
  room.pending.slice().forEach(m => {
    const s = botSeats(room)[0]; if (s === undefined) return; // sem bot na mesa: espera (o buy-in volta se a mesa acabar)
    const p = room.G.players[s];
    room.seats[s] = m; m.seat = s; m.pending = false;
    p.name = m.nick; p.human = true; p.style = 'equilibrado'; p.stack = room.stack; p.lastAction = null;
    room.pending.splice(room.pending.indexOf(m), 1);
  });
}
function beginHand(room) {
  E.use(room.G, room.hpl);
  if (room.pending && room.pending.length) { seatPending(room); pushRoom(room); }
  room.handStart = room.G.players.map(p => p.stack); // para desempatar quem cai na mesma mão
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
    room.timer = wait(() => { E.use(room.G, room.hpl); E.advanceStreet(); if (room.G.phase === 'showdown') settleHand(room); pushState(room); schedule(room); }, extra + (G.runout ? 1400 : 850));
  } else if (G.phase === 'showdown') {
    settleHand(room);
    const pause = G.results && G.results[0].uncontested ? 4600 : 7600;
    room.timer = wait(() => (room.over ? endGame(room) : beginHand(room)), pause);
  }
}
/* ---------- fichas da mesa x conta salário ----------
   Fim de cada mão: missões, conquistas e estatísticas de cada jogador (no servidor). Quem zerou recebe a colocação na hora;
   quem sai no meio perde a entrada e não ocupa colocação. Departamento: prêmio pela tabela do setor (bots não recebem).
   Sala privada: o pote é a soma das entradas; com 2 jogadores o 1º leva tudo, com 3 ou 4 é 70% / 30%. */
const privPrizes = room => { const pot = room.pot || 0; return room.paidN <= 2 ? [pot] : [Math.floor(pot * 0.7), pot - Math.floor(pot * 0.7)]; };
function payPlace(room, m, place) {
  m.placed = place;
  const u = DB.users[m.user]; let prize = 0, buy = room.buy || 0, fee = 0;
  if (u && room.pub) {
    const r = eco(u, Pl => (Pl.P.active && Pl.P.active.room === room.code ? Pl.settle(place) : null));
    if (r.r) { prize = r.r.prize; buy = r.r.tb.buy; fee = r.r.tb.fee; }
    m.fresh = (m.fresh || []).concat(r.fresh);
  } else if (u) {
    prize = privPrizes(room)[place - 1] || 0;
    const r = eco(u, Pl => {
      const S = Pl.P.stats;
      if (prize) { Pl.tx('Prêmio da sala privada ' + room.code + ' (' + place + 'º lugar)', prize); S.prizes += prize; }
      S.games++; if (place === 1) { S.wins++; Pl.award('champ'); }
      if (place <= 2) { S.podiums++; Pl.bump('podium'); }
    });
    room.paidOut += prize; if (u.hold) delete u.hold[room.code];
    m.fresh = (m.fresh || []).concat(r.fresh);
  }
  m.result = { place, prize, buy, fee };
}
function settleHand(room) {
  const G = room.G, tag = room.gameId + ':' + G.handNo;
  if (room.settled === tag) return; room.settled = tag;
  const sd = !!(G.results && G.results[0] && !G.results[0].uncontested), touched = new Set();
  room.seats.forEach((m, s) => {
    const p = G.players[s]; if (!m || m.forfeit || m.placed || p.out || p.empty) return;
    const u = DB.users[m.user]; if (!u) return;
    const r = eco(u, Pl => Pl.handEnd({ won: p.won > 0, amount: p.won, cat: p.won > 0 && sd && p.hand ? E.scoreCat(p.hand.score) : -1 }));
    m.fresh = (m.fresh || []).concat(r.fresh); touched.add(m);
  });
  const inGame = s => !G.players[s].empty && !(room.seats[s] && room.seats[s].forfeit);
  const alive = []; G.players.forEach((p, s) => { if (p.stack > 0 && inGame(s)) alive.push(s); });
  const bust = []; room.seats.forEach((m, s) => { if (m && !m.forfeit && !m.placed && G.players[s].stack <= 0) bust.push(s); });
  bust.sort((a, b) => (room.handStart[b] || 0) - (room.handStart[a] || 0) || a - b); // quem tinha mais fichas no começo da mão fica na frente
  bust.forEach((s, i) => { payPlace(room, room.seats[s], alive.length + 1 + i); touched.add(room.seats[s]); });
  if (alive.length <= 1 || !alive.some(s => room.seats[s])) { // acabou: sobrou um só, ou nenhum jogador de verdade com fichas
    room.over = true;
    alive.slice().sort((a, b) => G.players[b].stack - G.players[a].stack || a - b).forEach((s, i) => { const m = room.seats[s]; if (m && !m.placed) { payPlace(room, m, i + 1); touched.add(m); } });
    const w = room.seats.find(m => m && m.placed === 1), rest = (room.pot || 0) - (room.paidOut || 0);
    if (!room.pub && w && rest > 0) { // colocação sem dono (quem saiu no meio): a sobra do pote fica com o 1º
      eco(DB.users[w.user], Pl => { Pl.tx('Sobra do pote da sala ' + room.code + ' (lugares vagos)', rest); Pl.P.stats.prizes += rest; });
      room.paidOut += rest; w.result.prize += rest; touched.add(w);
    }
  }
  touched.forEach(m => { const u = DB.users[m.user]; if (u && !m.left) { send(m, 'conta', { econ: econOf(u), fresh: m.fresh || [] }); m.fresh = []; } });
}
function forfeit(room, m) { // saiu no meio da partida: perde a entrada
  if (m.pending) { m.pending = false; refundSeat(room, m, 'Saiu antes de entrar na mesa: buy-in devolvido'); return; } // ainda não tinha sentado
  if (room.state !== 'playing' || m.seat < 0 || m.forfeit || m.placed) return;
  m.forfeit = true;
  const u = DB.users[m.user]; if (!u) return;
  if (room.pub) eco(u, Pl => { if (Pl.P.active && Pl.P.active.room === room.code) Pl.settle(NSEATS); });
  else { eco(u, Pl => { Pl.P.stats.games++; }); if (u.hold) delete u.hold[room.code]; }
}
function refundSeat(room, m, why) { // saiu antes de a mesa começar: devolve o buy-in
  const u = DB.users[m.user];
  if (u && room.pub && m.paid && u.profile && u.profile.active && u.profile.active.room === room.code) refundPub(u, why);
  m.paid = 0;
}
function dropRoom(room) { // fecha a sala acertando as contas de quem ainda estava nela
  clearTimeout(room.timer); room.timer = null;
  room.members.forEach(m => { if (m.left) return; if (room.state === 'lobby') refundSeat(room, m, 'Mesa cancelada: buy-in devolvido'); else forfeit(room, m); });
  if (rooms.get(room.code) === room) rooms.delete(room.code);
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
  if (room.G.phase === 'showdown') settleHand(room); // acerta as contas antes de mandar a mesa: a tela final já sai com o resultado
  pushState(room);
  schedule(room);
  return true;
}
function endGame(room) {
  clearTimeout(room.timer); room.timer = null;
  if (room.pub) { // mesa de departamento: acabou, fecha (quem quiser joga outra); fica 5 min só para ninguém perder a tela final
    (room.pending || []).forEach(m => { // pagou para entrar e a mesa acabou antes de abrir lugar: devolve
      if (m.left || !m.pending) return;
      m.pending = false; refundSeat(room, m, 'A mesa acabou antes de você entrar: buy-in devolvido');
      const u = DB.users[m.user]; if (u) send(m, 'conta', { econ: econOf(u), fresh: [] });
    });
    room.pending = [];
    room.state = 'closed'; pushRoom(room);
    room.timer = setTimeout(() => rooms.delete(room.code), 5 * 60e3); room.timer.unref();
    return;
  }
  room.state = 'lobby'; room.over = false; room.buy = 0; room.pot = 0; room.paidOut = 0;
  watchersOf(room).forEach(w => send(w, 'room', roomInfo(room, null))); room.watchers = []; // a partida acabou: quem assistia volta para o lobby
  room.members.forEach(m => { m.seat = -1; m.away = false; m.paid = 0; m.placed = 0; m.forfeit = false; m.result = null; });
  room.members = room.members.filter(m => !m.left);
  if (!room.members.length) { rooms.delete(room.code); return; }
  pushRoom(room);
}
function leave(room, m) {
  if (room.state === 'lobby') refundSeat(room, m, 'Desistiu da fila: buy-in devolvido'); else forfeit(room, m);
  m.left = true;
  send(m, 'bye', {});
  if (room.state === 'lobby') room.members = room.members.filter(x => x !== m);
  if (!present(room).length) { dropRoom(room); return; }
  pushRoom(room);
  if (room.state === 'playing' && room.G.phase === 'betting' && room.G.toAct === m.seat) schedule(room); // era a vez dele: age já
}
setInterval(() => { // limpeza: sala sem ninguém conectado há 10 min, ou parada há 3 h
  const now = Date.now();
  rooms.forEach(room => {
    const online = present(room).some(isOnline);
    if (online) { room.empty = 0; if (now - room.touched > 3 * 3600e3) dropRoom(room); return; }
    room.empty = room.empty || now;
    if (now - room.empty > 10 * 60e3) dropRoom(room);
  });
}, 60e3).unref();
setInterval(() => { // presença: avisa a sala quando alguém cai ou volta
  rooms.forEach(room => {
    let changed = false;
    present(room).forEach(m => { const on = isOnline(m); if (on !== m.wasOnline) { m.wasOnline = on; changed = true; } });
    if (room.watchers) room.watchers = room.watchers.filter(w => w.waiters.size > 0 || Date.now() - w.seen < 60e3); // quem parou de assistir sem avisar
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
  const m = room.members.find(x => !x.left && x.token === token) || watchersOf(room).find(x => x.token === token);
  return { room, m };
}
function salaInfo(room) { // uma linha da lista "Vagas abertas" do lobby
  const list = present(room).filter(m => !m.pending), playing = room.state === 'playing', G = room.G;
  if (!list.length) return null;
  const inGame = playing ? room.seats.filter((m, s) => m && !m.left && !m.forfeit && !m.placed && !G.players[s].out) : list;
  const o = { code: room.code, state: room.state, players: inGame.map(m => m.nick), watchers: watchersOf(room).length, hand: playing ? G.handNo : 0 };
  if (room.pub) {
    const bots = playing ? freeBots(room) : 0;
    return Object.assign(o, { kind: 'pub', table: room.pub, bots, startsIn: room.startAt ? Math.max(0, room.startAt - Date.now()) : 0,
      canJoin: playing ? !room.over && bots > (room.pending || []).length : list.length < NSEATS });
  }
  return Object.assign(o, { kind: 'priv', host: list[0].nick, buy: playing ? room.buy || 0 : 0, canJoin: !playing && list.length < NSEATS });
}
const NEED_LOGIN = [401, { ok: false, msg: 'Entre na sua conta para jogar online.' }];
const API = {
  create(b) {
    const key = keyOf(b.session); if (!key) return NEED_LOGIN;
    const r = createRoom(key);
    if (r.err) return [503, { ok: false, msg: r.err }];
    return [200, { ok: true, room: r.room.code, token: r.member.token }];
  },
  sit(b) { // mesa de departamento: paga o buy-in na conta e senta com quem escolheu a mesma mesa; depois de uma espera curta os bots completam
    const key = keyOf(b.session); if (!key) return NEED_LOGIN;
    const u = DB.users[key], id = String(b.table || '').slice(0, 80), tb = id && id !== 'free' ? ECO.Platform.table(id) : null;
    if (!tb) return [400, { ok: false, msg: 'Mesa inválida.' }];
    for (const r of rooms.values()) { // já está numa mesa de departamento: volta para ela (ou avisa)
      if (!r.pub || r.state === 'closed') continue;
      const old = r.members.find(x => x.user === key && !x.left && !x.forfeit && !x.placed);
      if (!old) continue;
      if (r.pub === id) return [200, { ok: true, room: r.code, token: old.token, econ: econOf(u) }];
      return [409, { ok: false, msg: 'Você já está sentado no departamento ' + ECO.Platform.table(r.pub).name + '. Saia de lá antes.' }];
    }
    // entrar numa mesa já em andamento (pela lista "Vagas abertas"): assume o lugar de um bot na próxima mão
    const run = b.room ? rooms.get(String(b.room).toUpperCase().trim()) : null;
    if (b.room && (!run || run.pub !== id || run.state !== 'playing' || run.over || freeBots(run) <= (run.pending || []).length))
      return [409, { ok: false, msg: 'Essa mesa já acabou ou não tem mais lugar de bot para você entrar.', econ: econOf(u) }];
    econOf(u);
    if (u.profile.active) refundPub(u, 'Mesa interrompida: buy-in devolvido'); // marca de mesa que não existe mais
    const j = eco(u, Pl => Pl.join(id)).r;
    if (!j.ok) return [409, { ok: false, msg: j.msg, econ: econOf(u) }];
    if (run) {
      const w = watchersOf(run).findIndex(x => x.user === key); if (w >= 0) run.watchers.splice(w, 1); // estava assistindo: agora vai jogar
      const pm = addMember(run, key); pm.pending = true; (run.pending = run.pending || []).push(pm);
      u.profile.active.room = run.code; pm.paid = u.profile.active.cost; saveDb();
      pushRoom(run);
      return [200, { ok: true, room: run.code, token: pm.token, pending: true, econ: econOf(u) }];
    }
    let room = Array.from(rooms.values()).find(r => r.pub === id && r.state === 'lobby' && present(r).length < NSEATS), m;
    if (room) m = addMember(room, key);
    else {
      const r = createRoom(key);
      if (r.err) { refundPub(u, 'Mesa cancelada: buy-in devolvido'); return [503, { ok: false, msg: r.err, econ: econOf(u) }]; }
      room = r.room; m = r.member; room.pub = id;
      room.stack = tb.stack; room.hpl = tb.hpl; room.styles = tb.styles ? Array.from(tb.styles) : null; // regras da mesa vêm do servidor, não do navegador
      room.startAt = Date.now() + PUB_WAIT_MS / SPEED;
      room.timer = wait(() => startGame(room), PUB_WAIT_MS);
    }
    u.profile.active.room = room.code; m.paid = u.profile.active.cost; saveDb();
    if (present(room).length >= NSEATS) startGame(room); else pushRoom(room);
    return [200, { ok: true, room: room.code, token: m.token, econ: econOf(u) }];
  },
  join(b) {
    const key = keyOf(b.session); if (!key) return NEED_LOGIN;
    const room = rooms.get(String(b.room || '').toUpperCase().trim());
    if (!room || room.pub) return [404, { ok: false, msg: 'Sala não encontrada. Confira o código.' }];
    const old = room.members.find(x => x.user === key && !x.left);
    if (old) return [200, { ok: true, room: room.code, token: old.token }]; // já estava nela: volta para o mesmo lugar
    if (room.state !== 'lobby') return [409, { ok: false, msg: 'Essa sala já está no meio de uma partida. Espere acabar e entre de novo.' }];
    if (present(room).length >= NSEATS) return [409, { ok: false, msg: 'A sala está cheia (4 lugares).' }];
    const m = addMember(room, key);
    pushRoom(room);
    return [200, { ok: true, room: room.code, token: m.token }];
  },
  start(b) { // sala privada: a entrada sai da conta salário de cada um; o pote vai para quem ganhar
    const { room, m } = find(b.room, b.token);
    if (!m) return [404, { ok: false, msg: 'Sala não encontrada.' }];
    if (room.state !== 'lobby') return [409, { ok: false, msg: 'A partida já começou.' }];
    if (room.pub) return [409, { ok: false, msg: 'A mesa do departamento começa sozinha.' }];
    const list = present(room).slice(0, NSEATS);
    if (list[0] !== m) return [403, { ok: false, msg: 'Só quem criou a sala pode começar.' }];
    if (list.length < 2) return [409, { ok: false, msg: 'A sala privada não tem bots: espere pelo menos mais um jogador entrar.' }];
    const buy = ECO.PRIV_BUYINS.indexOf(Number(b.buy)) >= 0 ? Number(b.buy) : ECO.PRIV_BUYINS[1];
    const broke = list.filter(x => { const u = DB.users[x.user]; return !u || econOf(u).gd < buy; });
    if (broke.length) return [409, { ok: false, msg: broke.map(x => x.nick).join(', ') + (broke.length > 1 ? ' não têm ' : ' não tem ') + E.fmt(buy) + ' fichas para a entrada. Quem ficou sem fichas precisa bater o ponto ou comprar um pacote.' }];
    room.stack = [500, 1000, 2000, 5000].indexOf(Number(b.stack)) >= 0 ? Number(b.stack) : 1000;
    room.hpl = [3, 5, 8].indexOf(Number(b.hpl)) >= 0 ? Number(b.hpl) : 5;
    room.buy = buy; room.pot = buy * list.length; room.paidN = list.length; room.paidOut = 0; room.touched = Date.now();
    list.forEach(x => {
      const u = DB.users[x.user];
      eco(u, Pl => Pl.tx('Entrada da sala privada ' + room.code, -buy));
      u.hold = u.hold || {}; u.hold[room.code] = buy; x.paid = buy;
      send(x, 'conta', { econ: econOf(u), fresh: [] });
    });
    saveDb();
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
  tip(b) { // caixinha para o dealer depois de ganhar um pote: sai das fichas da mesa; a conquista "Mão aberta" é paga na conta
    const { room, m } = find(b.room, b.token);
    if (!m) return [404, { ok: false, msg: 'Sala não encontrada.' }];
    if (room.state !== 'playing' || m.seat < 0 || m.placed || room.over || room.G.phase !== 'showdown') return [409, { ok: false, msg: 'A caixinha só vale logo depois de ganhar um pote.' }];
    const tag = room.gameId + ':' + room.G.handNo;
    if (m.tipped === tag) return [409, { ok: false, msg: 'Você já deu caixinha nesta mão.' }];
    E.use(room.G, room.hpl);
    if (!E.tipDealer(m.seat, b.amount)) return [409, { ok: false, msg: 'Essa caixinha não cabe no pote que você ganhou.' }];
    m.tipped = tag; room.touched = Date.now();
    const u = DB.users[m.user];
    if (u) { const r = eco(u, Pl => { Pl.P.stats.tips = (Pl.P.stats.tips || 0) + 1; Pl.award('tip'); }); send(m, 'conta', { econ: econOf(u), fresh: r.fresh }); }
    pushState(room);
    return [200, { ok: true }];
  },
  salas() { // lista do lobby: salas privadas e mesas de departamento abertas agora
    const out = [];
    rooms.forEach(room => { if (room.state !== 'closed' && rooms.get(room.code) === room) { const s = salaInfo(room); if (s) out.push(s); } });
    out.sort((a, b) => (a.state === 'lobby' ? 0 : 1) - (b.state === 'lobby' ? 0 : 1)); // quem ainda está esperando gente aparece primeiro
    return [200, { ok: true, salas: out.slice(0, 40) }];
  },
  watch(b) { // assistir uma mesa: recebe a mesa sem nenhuma carta fechada
    const key = keyOf(b.session); if (!key) return NEED_LOGIN;
    const room = rooms.get(String(b.room || '').toUpperCase().trim());
    if (!room || room.state === 'closed') return [404, { ok: false, msg: 'Essa mesa já acabou.' }];
    const mine = room.members.find(x => x.user === key && !x.left);
    if (mine) return [200, { ok: true, room: room.code, token: mine.token, pub: room.pub || null, seated: true }]; // já está nela: volta para o lugar
    const ws = watchersOf(room);
    let w = ws.find(x => x.user === key);
    if (!w) {
      if (ws.length >= 20) return [409, { ok: false, msg: 'Já tem gente demais assistindo essa mesa.' }];
      w = { token: crypto.randomBytes(18).toString('hex'), user: key, nick: cleanNick(DB.users[key].nick), watch: true, waiters: new Set(), q: [], seq: 1, seen: Date.now(), seat: -1 };
      ws.push(w);
    }
    return [200, { ok: true, room: room.code, token: w.token, pub: room.pub || null, state: room.state }];
  },
  leave(b) {
    const { room, m } = find(b.room, b.token);
    if (!m) return [200, { ok: true }];
    if (m.watch) { const ws = watchersOf(room), i = ws.indexOf(m); if (i >= 0) ws.splice(i, 1); return [200, { ok: true }]; } // só assistia
    leave(room, m);
    const u = DB.users[m.user];
    return [200, { ok: true, econ: u ? econOf(u) : null }];
  }
};
const POLL_MS = 25000;
function poll(res, b) { // long-polling: responde assim que houver novidade, ou vazio depois de 25 s
  const { room, m } = find(b.room, b.token);
  if (!m) return json(res, 404, { ok: false, msg: 'Sala não encontrada.' });
  m.seen = Date.now(); m.away = false;
  const since = Math.floor(Number(b.since)) || 0;
  if (since <= 0 || since > m.seq || (m.q.length && since < m.q[0].n - 1)) { // primeira vez, ou perdeu avisos: manda a situação atual inteira
    const ev = [{ event: 'room', data: roomInfo(room, m.watch ? null : m) }];
    if (room.state === 'playing' && m.seat >= 0) ev.push({ event: 'state', data: viewFor(room, m.seat, []) });
    else if (room.state === 'playing' && (m.watch || m.pending)) ev.push({ event: 'state', data: Object.assign(viewFor(room, 0, [], true), m.pending ? { pending: true } : {}) });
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
    readBody(req, PROFILE_MAX + 4096).then(b => ACCOUNT[p.slice(11)](b && typeof b === 'object' ? b : {}, clientIp(req))).then(r => json(res, r[0], r[1]))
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
Object.keys(DB.users).forEach(k => { // as mesas ficam só na memória: quem estava jogando quando o servidor parou recebe a entrada de volta
  const u = DB.users[k]; if (!u.profile) return;
  if (u.profile.active) refundPub(u, 'Mesa interrompida (servidor reiniciado): buy-in devolvido');
  Object.keys(u.hold || {}).forEach(c => { const v = u.hold[c]; if (v > 0) eco(u, Pl => Pl.tx('Sala ' + c + ' interrompida (servidor reiniciado): entrada devolvida', v)); });
  delete u.hold;
});
process.on('exit', () => { if (dbTimer) { clearTimeout(dbTimer); writeDb(); } }); // não perde o último salvamento ao fechar
// Ctrl+C, fechar a janela preta (SIGHUP no Windows) ou Ctrl+Break: sai pelo caminho normal, que grava o último salvamento
['SIGINT', 'SIGHUP', 'SIGBREAK', 'SIGTERM'].forEach(sig => { try { process.on(sig, () => process.exit(0)); } catch (e) { /* sinal que não existe neste sistema */ } });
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
