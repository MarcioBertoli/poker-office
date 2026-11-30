'use strict';
/* Teste do servidor de salas:  node test-online.js
   Sobe o servidor numa porta livre, cria uma sala com 3 jogadores (mais 1 bot),
   joga uma partida inteira com jogadas automáticas e confere:
   - ninguém recebe as cartas fechadas dos outros
   - as fichas da mesa se conservam
   - só quem está na vez consegue agir
   - a partida termina e a sala volta para a espera */
process.env.PO_SPEED = '40';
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

  ok((await post('start', { room: a.room, token: a.token, stack: 500, hpl: 3 })).ok, 'anfitrião começa a partida');
  ok(!(await post('join', { room: a.room, nick: 'Tarde' })).ok, 'não entra com a partida em andamento');
  const timeout = setTimeout(() => { ok(false, 'a partida não terminou em 4 minutos (mão ' + hands + ')'); finish(); }, 240000);
  await end; clearTimeout(timeout);
  await new Promise(r => setTimeout(r, 200)); // dá tempo de o aviso chegar a todos

  ok(total === 2000, 'mesa de 4 lugares com 500 fichas cada (total ' + total + ')');
  ok(wrongTurn === false, 'agir fora da vez é recusado');
  ok(players.every(pl => pl.states > 5), 'todos receberam o andamento da mesa');
  const over = players.map(pl => pl.last.gameOver);
  ok(over.filter(x => x === 'win').length <= 1, 'no máximo um vencedor');
  ok(players.every(pl => pl.room.state === 'lobby'), 'sala volta para a espera no fim');
  console.log('Partida de teste: ' + hands + ' mãos, resultado por jogador: ' + over.join(', '));

  await post('leave', { room: a.room, token: a.token });
  await new Promise(r => setTimeout(r, 100));
  ok(players[1].room.youHost, 'se o anfitrião sai, o próximo assume');
  players.forEach(pl => pl.req.destroy());
  server.close();
  console.log(fails ? fails + ' verificação(ões) falharam.' : 'Todas as verificações passaram.');
  process.exit(fails ? 1 : 0);
}
main().catch(e => { console.error(e); process.exit(1); });
