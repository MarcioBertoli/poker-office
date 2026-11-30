'use strict';
/* Teste do servidor de salas:  node test-online.js
   Sobe o servidor numa porta livre, cria uma sala privada com 3 jogadores (sem bots),
   joga uma partida inteira com jogadas automáticas e confere:
   - ninguém recebe as cartas fechadas dos outros
   - as fichas da mesa se conservam
   - só quem está na vez consegue agir
   - a partida termina e a sala volta para a espera */
process.env.PO_SPEED = '40';
process.env.PO_DATA = require('fs').mkdtempSync(require('path').join(require('os').tmpdir(), 'poker-office-teste-')); // contas de teste fora da pasta do jogo
const http = require('http');
const { server } = require('./server.js');

let fails = 0;
const ok = (c, msg) => { if (!c) { fails++; console.log('FALHOU: ' + msg); } };
let base = '';
function post(name, body) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = http.request(base + '/api/' + name, { method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } }, res => {
      let t = ''; res.on('data', c => { t += c; }); res.on('end', () => { try { resolve(JSON.parse(t)); } catch (e) { reject(e); } });
    });
    req.on('error', reject); req.end(data);
  });
}
function listen(room, token, on) { // mesmo laço de espera (long-polling) que o jogo usa
  const h = { stop: false, destroy() { this.stop = true; } };
  let since = 0;
  const loop = () => {
    if (h.stop) return;
    post('poll', { room, token, since }).then(d => {
      if (h.stop || !d.ok) return;
      since = d.seq;
      d.events.forEach(ev => on(ev.event, ev.data));
      loop();
    }).catch(() => {});
  };
  loop();
  return h;
}

async function main() {
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  base = 'http://127.0.0.1:' + server.address().port;

  const ping = await new Promise(r => http.get(base + '/api/ping', res => { let t = ''; res.on('data', c => { t += c; }); res.on('end', () => r(JSON.parse(t))); }));
  ok(ping.ok, 'ping responde');

  const a = await post('create', { nick: 'Ana <b>x</b>' });
  ok(a.ok && /^[A-Z2-9]{4}$/.test(a.room), 'cria sala com código de 4 letras');
  const b = await post('join', { room: a.room.toLowerCase(), nick: 'Beto' });
  const c = await post('join', { room: a.room, nick: 'Beto' });
  ok(b.ok && c.ok, 'dois amigos entram (código sem diferenciar maiúsculas)');
  ok(!(await post('join', { room: 'ZZZZ', nick: 'x' })).ok, 'sala inexistente é recusada');
  ok(!(await post('start', { room: a.room, token: b.token })).ok, 'só quem criou a sala começa');
  ok(!(await post('act', { room: a.room, token: 'errado', type: 'fold' })).ok, 'token errado não age');

  const players = [a, b, c].map((p, i) => ({ token: p.token, i, states: 0, last: null, room: null }));
  let total = 0, hands = 0, done = false, wrongTurn = null, finish;
  const end = new Promise(r => { finish = r; });
  players.forEach(pl => {
    pl.req = listen(a.room, pl.token, (ev, d) => {
      if (ev === 'room') {
        pl.room = d;
        if (d.state === 'lobby' && pl.states > 0 && !done) { done = true; finish(); }
        return;
      }
      if (ev !== 'state') return;
      pl.states++; pl.last = d;
      const me = d.players[0];
      ok(me.human && d.players.slice(1).every(p => !p.human), 'o jogador é sempre o assento 0 da própria visão');
      d.players.slice(1).forEach(p => {
        if (!p.revealed) ok(p.hole.every(x => x === 0) && p.hand === null, 'carta fechada de outro jogador vazou');
      });
      ok(d.deck.length === 0, 'baralho não é enviado');
      d.history.forEach(h => ok(h.lines.filter(l => l.t.indexOf('Suas cartas:') === 0).length <= 1, 'no máximo uma linha de "Suas cartas"'));
      const cur = d.history[d.history.length - 1], mine = cur.lines.find(l => l.t.indexOf('Suas cartas:') === 0);
      if (!me.out && me.hole.length === 2) ok(!!mine, 'histórico mostra as minhas cartas');
      const sum = d.players.reduce((s, p) => s + p.stack + p.total, 0) + d.tips;
      if (!total) total = sum;
      ok(sum === total, 'fichas conservadas (' + sum + ' de ' + total + ')');
      hands = Math.max(hands, d.handNo);
      if (d.phase === 'betting') {
        if (d.toAct === 0) { // minha vez: joga solto para a partida acabar rápido
          const r = Math.random();
          const type = r < 0.15 ? 'fold' : r < 0.55 ? 'call' : 'raise';
          setTimeout(() => post('act', { room: a.room, token: pl.token, type, amount: me.bet + me.stack }), 5);
        } else if (wrongTurn === null && pl.i === 0) {
          wrongTurn = false;
          post('act', { room: a.room, token: pl.token, type: 'raise', amount: 999999 }).then(r => { if (r.ok) wrongTurn = true; });
        }
      }
    });
  });
  await new Promise(r => setTimeout(r, 200));
  ok(players.every(pl => pl.room && pl.room.players.length === 3), 'todos veem os 3 na sala de espera');
  ok(players[0].room.youHost && !players[1].room.youHost, 'quem criou é o anfitrião');
  const nicks = players[0].room.players.map(p => p.nick);
  ok(nicks[0] === 'Ana bxb' && nicks[1] === 'Beto' && nicks[2] === 'Beto 2', 'apelidos limpos e sem repetição: ' + nicks.join(', '));

  { // sala privada não tem bots: sozinho não começa; em dois, sentam frente a frente e os outros lugares ficam vazios
    const x = await post('create', { nick: 'Solo' });
    ok(!(await post('start', { room: x.room, token: x.token })).ok, 'sala privada não começa com um jogador só');
    const y = await post('join', { room: x.room, nick: 'Dupla' });
    ok((await post('start', { room: x.room, token: x.token, stack: 500 })).ok, 'sala privada começa com dois');
    const v = (await post('poll', { room: x.room, token: y.token, since: 0 })).events.find(e => e.event === 'state').data;
    ok(v.players.length === 4 && v.players[1].empty && v.players[3].empty && !v.players[2].empty && v.players[2].remote && v.players[2].name === 'Solo', 'dois jogadores frente a frente, sem bots');
    ok(v.players.reduce((s, p) => s + p.stack + p.total, 0) === 1000, 'só as fichas dos dois jogadores estão na mesa');
    await post('leave', { room: x.room, token: x.token }); await post('leave', { room: x.room, token: y.token });
  }
  ok((await post('start', { room: a.room, token: a.token, stack: 500, hpl: 3 })).ok, 'anfitrião começa a partida');
  ok(!(await post('join', { room: a.room, nick: 'Tarde' })).ok, 'não entra com a partida em andamento');
  const timeout = setTimeout(() => { ok(false, 'a partida não terminou em 4 minutos (mão ' + hands + ')'); finish(); }, 240000);
  await end; clearTimeout(timeout);
  await new Promise(r => setTimeout(r, 200)); // dá tempo de o aviso chegar a todos

  ok(total === 1500, 'três jogadores com 500 fichas cada e nenhum bot (total ' + total + ')');
  ok(wrongTurn === false, 'agir fora da vez é recusado');
  ok(players.every(pl => pl.states > 5), 'todos receberam o andamento da mesa');
  const over = players.map(pl => pl.last.gameOver);
  ok(over.filter(x => x === 'win').length <= 1, 'no máximo um vencedor');
  ok(players.every(pl => pl.room.state === 'lobby'), 'sala volta para a espera no fim');
  console.log('Partida de teste: ' + hands + ' mãos, resultado por jogador: ' + over.join(', '));

  // contas: o perfil fica guardado no servidor
  const reg = await post('conta/register', { nick: 'Carla', pass: 'teste-1234', profile: { gd: 1234 } });
  ok(reg.ok && reg.session && reg.nick === 'Carla', 'cria conta');
  ok(!(await post('conta/register', { nick: 'carla', pass: 'outra-1234' })).ok, 'apelido repetido é recusado');
  ok(!(await post('conta/register', { nick: 'Curta', pass: '123' })).ok, 'senha curta é recusada');
  ok(!(await post('conta/login', { nick: 'Carla', pass: 'errada' })).ok, 'senha errada não entra');
  const lg = await post('conta/login', { nick: 'CARLA', pass: 'teste-1234' });
  ok(lg.ok && lg.profile && lg.profile.gd === 1234, 'entra (sem diferenciar maiúsculas) e recebe o perfil');
  ok((await post('conta/save', { session: lg.session, profile: { gd: 999 } })).ok, 'salva o perfil');
  const me = await post('conta/me', { session: reg.session });
  ok(me.ok && me.profile.gd === 999, 'outro aparelho da mesma conta vê o saldo novo');
  ok(!(await post('conta/save', { session: 'inventada', profile: { gd: 1 } })).ok, 'sessão inventada não salva');
  ok(!(await post('conta/save', { session: lg.session, profile: 'x' })).ok, 'perfil inválido é recusado');
  await post('conta/logout', { session: lg.session });
  ok(!(await post('conta/me', { session: lg.session })).ok, 'sair encerra a sessão');
  await new Promise(r => setTimeout(r, 500));
  const saved = JSON.parse(require('fs').readFileSync(require('path').join(process.env.PO_DATA, 'contas.json'), 'utf8'));
  ok(saved.users.carla && saved.users.carla.profile.gd === 999 && !/teste-1234/.test(JSON.stringify(saved)), 'conta gravada em disco, sem a senha em texto');

  // departamentos: quem senta na mesma mesa cai na mesma sala, que começa sozinha
  const s1 = await post('sit', { nick: 'Dani', table: 'rh|300|1000|5|misto', stack: 1000, hpl: 5 });
  const s2 = await post('sit', { nick: 'Edu', table: 'rh|300|1000|5|misto' });
  const s3 = await post('sit', { nick: 'Fabi', table: 'ti|500|2000|5|misto', stack: 2000 });
  ok(s1.ok && s2.ok && s1.room === s2.room, 'mesmo departamento, mesma mesa');
  ok(s3.ok && s3.room !== s1.room, 'outro departamento, outra mesa');
  ok(!(await post('join', { room: s1.room, nick: 'Penetra' })).ok, 'mesa de departamento não aceita entrada por código');
  ok(!(await post('start', { room: s1.room, token: s1.token })).ok, 'mesa de departamento começa sozinha');
  const w = await post('poll', { room: s1.room, token: s1.token, since: 0 });
  ok(w.ok && w.events[0].data.pub && w.events[0].data.players.length === 2 && w.events[0].data.startsIn > 0, 'fila mostra os 2 jogadores e a contagem');
  await new Promise(r => setTimeout(r, 700));
  const g1 = await post('poll', { room: s1.room, token: s1.token, since: 0 }), g3 = await post('poll', { room: s3.room, token: s3.token, since: 0 });
  const st1 = g1.events.find(e => e.event === 'state'), st3 = g3.events.find(e => e.event === 'state');
  ok(st1 && st1.data.players.filter(p => p.remote).length === 1 && st1.data.players.reduce((s, p) => s + p.stack + p.total, 0) === 4000, 'mesa começou sozinha com 2 humanos e 2 bots');
  ok(st3 && st3.data.players.reduce((s, p) => s + p.stack + p.total, 0) === 8000, 'a outra mesa usa as fichas do próprio departamento');
  const s4 = await post('sit', { nick: 'Tarde', table: 'rh|300|1000|5|misto' });
  ok(s4.ok && s4.room !== s1.room, 'quem chega com a mesa em andamento abre outra');
  for (const s of [s1, s2, s3, s4]) await post('leave', { room: s.room, token: s.token });

  await post('leave', { room: a.room, token: a.token });
  await new Promise(r => setTimeout(r, 100));
  ok(players[1].room.youHost, 'se o anfitrião sai, o próximo assume');
  players.forEach(pl => pl.req.destroy());
  server.close();
  console.log(fails ? fails + ' verificação(ões) falharam.' : 'Todas as verificações passaram.');
  process.exit(fails ? 1 : 0);
}
main().catch(e => { console.error(e); process.exit(1); });
