'use strict';
/* Teste do servidor:  node test-online.js
   Sobe o servidor numa porta livre e confere:
   - contas: o saldo é do servidor (o navegador não consegue inventar fichas)
   - sala privada: a entrada sai da conta salário, o pote vai para quem ganha, quem sai no meio perde a entrada
   - departamento: buy-in cobrado ao sentar, devolvido ao desistir da fila, bots completam a mesa
   - a partida: ninguém recebe as cartas fechadas dos outros, as fichas da mesa se conservam,
     só quem está na vez consegue agir */
process.env.PO_SPEED = '40';
process.env.PO_DATA = require('fs').mkdtempSync(require('path').join(require('os').tmpdir(), 'poker-office-teste-')); // contas de teste fora da pasta do jogo
const http = require('http');
const { server } = require('./server.js');

let fails = 0;
const ok = (c, msg) => { if (!c) { fails++; console.log('FALHOU: ' + msg); } };
const sleep = ms => new Promise(r => setTimeout(r, ms));
let base = '';
function post(name, body, extra) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = http.request(base + '/api/' + name, { method: 'POST', headers: Object.assign({ 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) }, extra || {}) }, res => {
      let t = ''; res.on('data', c => { t += c; }); res.on('end', () => { try { resolve(JSON.parse(t)); } catch (e) { reject(e); } });
    });
    req.on('error', reject); req.end(data);
  });
}
const reg = nick => post('conta/register', { nick, pass: 'teste-1234', profile: { nick, theme: 'dark' } });
const gd = async session => (await post('conta/me', { session })).profile.gd;
const me = session => post('conta/me', { session });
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

  /* ---------- contas e carteira ---------- */
  const carla = await post('conta/register', { nick: 'Carla', pass: 'teste-1234', profile: { gd: 999999, theme: 'dark' } });
  ok(carla.ok && carla.session && carla.nick === 'Carla', 'cria conta');
  ok(carla.profile && carla.profile.gd === 10000 && carla.profile.theme === 'dark', 'conta nova começa com 10.000 fichas do servidor (o saldo enviado pelo navegador não vale)');
  ok(!(await post('conta/register', { nick: 'carla', pass: 'outra-1234' })).ok, 'nome repetido é recusado');
  ok(!(await post('conta/register', { nick: 'Curta', pass: '123' })).ok, 'senha curta é recusada');
  ok(!(await post('conta/login', { nick: 'Carla', pass: 'errada' })).ok, 'senha errada não entra');
  const lg = await post('conta/login', { nick: 'CARLA', pass: 'teste-1234' });
  ok(lg.ok && lg.profile && lg.profile.gd === 10000, 'entra (sem diferenciar maiúsculas) e recebe o perfil');
  const sv = await post('conta/save', { session: lg.session, profile: { gd: 5000000, theme: 'light', items: { helicoptero: '2026-01-01' } } });
  ok(sv.ok && sv.econ.gd === 10000 && !sv.econ.items.helicoptero, 'salvar o perfil não muda saldo nem compras');
  const m1 = await me(carla.session);
  ok(m1.ok && m1.profile.gd === 10000 && m1.profile.theme === 'light', 'outro aparelho vê o perfil salvo, com o saldo do servidor');
  const d1 = await post('conta/op', { session: lg.session, op: 'claimDaily', args: [] });
  const d2 = await post('conta/op', { session: lg.session, op: 'claimDaily', args: [] });
  ok(d1.ok && d1.ret === 500 && d1.econ.gd === 10500 && d2.ret === 0 && d2.econ.gd === 10500, 'bater o ponto paga uma vez por dia');
  const p1 = await post('conta/op', { session: lg.session, op: 'buy', args: ['p2'] });
  ok(p1.ok && p1.ret.ok && p1.ret.chips === 20000 && p1.econ.gd === 30500, 'pacote de fichas entra na conta (1ª compra em dobro)');
  const sp = await post('conta/op', { session: lg.session, op: 'spin', args: [() => 0.999] });
  ok(sp.ok && sp.ret && sp.econ.gd === 30500 - 500 + sp.ret.gd, 'roleta cobra o giro e paga o que o servidor sorteou');
  const it = await post('conta/op', { session: lg.session, op: 'buyItem', args: ['bic'] });
  ok(it.ret.ok && it.econ.items.bic && it.econ.gd === 30500 - 500 + sp.ret.gd - 500, 'Lojinha debita na conta');
  ok(!(await post('conta/op', { session: lg.session, op: 'tx', args: ['x', 99999] })).ok, 'operação que não existe é recusada');
  ok(!(await post('conta/op', { session: 'inventada', op: 'claimDaily' })).ok, 'sessão inventada não mexe na carteira');
  ok(!(await post('conta/save', { session: lg.session, profile: 'x' })).ok, 'perfil inválido é recusado');
  await post('conta/save', { session: lg.session, profile: { theme: 'light', avatar: { img: 'data:image/jpeg;base64,AAAA' } } });
  await post('conta/save', { session: lg.session, profile: { theme: 'dark' }, partial: true });
  const mp = (await me(lg.session)).profile;
  ok(mp.theme === 'dark' && mp.avatar && mp.avatar.img, 'salvamento parcial (aba fechando, sem a foto) mantém a foto guardada');
  await post('conta/save', { session: lg.session, profile: { theme: 'dark', companies: 'x', company: 5 } });
  const ms = await post('sit', { session: lg.session, table: 'rh|300|1000|5|misto|e' });
  ok(!ms.ok && /carteira assinada/.test(ms.msg), 'empresa em formato errado não derruba o pedido (' + ms.msg + ')');
  const ipA = { 'X-Forwarded-For': '203.0.113.7' }, ipB = { 'X-Forwarded-For': '1.2.3.4, 198.51.100.9' };
  for (let k = 0; k < 8; k++) await post('conta/login', { nick: 'Carla', pass: 'chute-' + k }, ipA);
  const lkA = await post('conta/login', { nick: 'Carla', pass: 'teste-1234' }, ipA), lkB = await post('conta/login', { nick: 'Carla', pass: 'teste-1234' }, ipB);
  ok(!lkA.ok && /tentativas/.test(lkA.msg) && lkB.ok, 'senha errada em série bloqueia só o endereço que tentou, não a dona da conta');
  if (lkB.ok) await post('conta/logout', { session: lkB.session });
  await post('conta/logout', { session: lg.session });
  ok(!(await me(lg.session)).ok, 'sair encerra a sessão');
  await sleep(500);
  const saved = JSON.parse(require('fs').readFileSync(require('path').join(process.env.PO_DATA, 'contas.json'), 'utf8'));
  ok(saved.users.carla && saved.users.carla.profile.items.bic && !/teste-1234/.test(JSON.stringify(saved)), 'conta gravada em disco, sem a senha em texto');
  ok(!(await post('create', {})).ok && !(await post('sit', { table: 'rh|300|1000|5|misto' })).ok, 'sem conta não joga online');

  /* ---------- sala privada: entrada, pote e partida ---------- */
  const A = await reg('Ana <b>x</b>'), B = await reg('Beto'), C = await reg('Caio');
  const a = await post('create', { session: A.session });
  ok(a.ok && /^[A-Z2-9]{4}$/.test(a.room), 'cria sala com código de 4 letras');
  const b = await post('join', { session: B.session, room: a.room.toLowerCase() });
  const c = await post('join', { session: C.session, room: a.room });
  const c2 = await post('join', { session: C.session, room: a.room });
  ok(b.ok && c.ok && c2.token === c.token, 'amigos entram pelo código; entrar de novo volta para o mesmo lugar');
  ok(!(await post('join', { session: B.session, room: 'ZZZZ' })).ok, 'sala inexistente é recusada');
  ok(!(await post('start', { room: a.room, token: b.token })).ok, 'só quem criou a sala começa');
  ok(!(await post('act', { room: a.room, token: 'errado', type: 'fold' })).ok, 'token errado não age');

  const players = [a, b, c].map((p, i) => ({ token: p.token, i, states: 0, last: null, room: null }));
  let total = 0, hands = 0, done = false, wrongTurn = null, finish;
  const tips = { ok: 0, twice: 0, wrong: 0, early: false, chance: 0 };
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
      const meP = d.players[0];
      ok(meP.human && d.players.slice(1).every(p => !p.human), 'o jogador é sempre o assento 0 da própria visão');
      d.players.slice(1).forEach(p => {
        if (!p.revealed) ok(p.hole.every(x => x === 0) && p.hand === null, 'carta fechada de outro jogador vazou');
      });
      ok(d.deck.length === 0, 'baralho não é enviado');
      d.history.forEach(h => ok(h.lines.filter(l => l.t.indexOf('Suas cartas:') === 0).length <= 1, 'no máximo uma linha de "Suas cartas"'));
      const sum = d.players.reduce((s, p) => s + p.stack + p.total, 0) + d.tips;
      if (!total) total = sum;
      ok(sum === total, 'fichas conservadas (' + sum + ' de ' + total + ')');
      hands = Math.max(hands, d.handNo);
      if (d.phase === 'showdown' && meP.won > 0 && !d.gameOver && pl.tipHand !== d.handNo && d.bb <= meP.won && d.bb < meP.stack) { // ganhou o pote: dá caixinha (e tenta dar de novo, o que é recusado)
        pl.tipHand = d.handNo; tips.chance++;
        post('tip', { room: a.room, token: pl.token, amount: d.bb }).then(r => {
          if (r.ok) { tips.ok++; post('tip', { room: a.room, token: pl.token, amount: d.bb }).then(r2 => { if (r2.ok) tips.twice++; }); }
        });
      }
      if (d.phase === 'betting' && d.toAct === 0 && !tips.early) { tips.early = true; post('tip', { room: a.room, token: pl.token, amount: 1 }).then(r => { if (r.ok) tips.wrong++; }); }
      if (d.phase === 'betting') {
        if (d.toAct === 0) { // minha vez: joga solto para a partida acabar rápido
          const r = Math.random();
          const type = r < 0.15 ? 'fold' : r < 0.55 ? 'call' : 'raise';
          setTimeout(() => post('act', { room: a.room, token: pl.token, type, amount: meP.bet + meP.stack }), 5);
        } else if (wrongTurn === null && pl.i === 0) {
          wrongTurn = false;
          post('act', { room: a.room, token: pl.token, type: 'raise', amount: 999999 }).then(r => { if (r.ok) wrongTurn = true; });
        }
      }
    });
  });
  await sleep(200);
  ok(players.every(pl => pl.room && pl.room.players.length === 3), 'todos veem os 3 na sala de espera');
  ok(players[0].room.youHost && !players[1].room.youHost, 'quem criou é o anfitrião');
  const nicks = players[0].room.players.map(p => p.nick);
  ok(nicks[0] === 'Ana bxb' && nicks[1] === 'Beto' && nicks[2] === 'Caio', 'nomes limpos vindos da conta: ' + nicks.join(', '));

  ok((await post('start', { room: a.room, token: a.token, stack: 500, hpl: 3, buy: 300 })).ok, 'anfitrião começa a partida valendo 300 de entrada');
  ok((await gd(A.session)) === 9700 && (await gd(B.session)) === 9700, 'a entrada sai da conta salário de cada um');
  ok(((await me(B.session)).seat || {}).room === a.room, 'quem recarrega a página volta para a mesa em andamento');
  ok(!(await post('join', { session: (await reg('Tarde')).session, room: a.room })).ok, 'não entra com a partida em andamento');
  const timeout = setTimeout(() => { ok(false, 'a partida não terminou em 4 minutos (mão ' + hands + ')'); finish(); }, 240000);
  await end; clearTimeout(timeout);
  await sleep(300);

  ok(total === 1500, 'três jogadores com 500 fichas na mesa e nenhum bot (total ' + total + ')');
  ok(wrongTurn === false, 'agir fora da vez é recusado');
  ok(players.every(pl => pl.states > 5), 'todos receberam o andamento da mesa');
  const over = players.map(pl => pl.last.gameOver);
  ok(over.filter(x => x === 'win').length === 1, 'exatamente um vencedor');
  ok(players.every(pl => pl.room.state === 'lobby'), 'sala volta para a espera no fim');
  const res = players.map(pl => pl.last.res);
  ok(res.every(r => r && r.place >= 1 && r.place <= 3) && new Set(res.map(r => r.place)).size === 3, 'cada um recebe a sua colocação: ' + res.map(r => r && r.place).join(', '));
  const profs = await Promise.all([A, B, C].map(async x => (await me(x.session)).profile)), pr = profs.map(p => p.stats.prizes);
  ok((tips.ok > 0 || !tips.chance) && tips.twice === 0 && tips.wrong === 0, 'caixinha só depois de ganhar o pote e uma vez por mão (' + tips.ok + ' dadas)');
  ok(!tips.ok || profs.some(p => p.badges.tip && p.stats.tips > 0), 'a caixinha paga a conquista "Mão aberta" na conta');
  ok(pr.reduce((s, v) => s + v, 0) === 900 && pr.indexOf(630) >= 0 && pr.indexOf(270) >= 0, 'pote de 900: 70% para o 1º e 30% para o 2º (' + pr.join(', ') + ')');
  console.log('Partida de teste: ' + hands + ' mãos, colocações: ' + res.map(r => r && r.place).join(', '));
  players.forEach(pl => pl.req.destroy());

  /* ---------- sala privada: quem sai no meio perde a entrada ---------- */
  const S = await reg('Solo'), D = await reg('Dupla');
  const x = await post('create', { session: S.session });
  ok(!(await post('start', { room: x.room, token: x.token, buy: 100 })).ok, 'sala privada não começa com um jogador só');
  const y = await post('join', { session: D.session, room: x.room });
  ok((await post('start', { room: x.room, token: x.token, stack: 500, buy: 10000 })).ok, 'sala privada começa com dois, valendo 10.000');
  const v = (await post('poll', { room: x.room, token: y.token, since: 0 })).events.find(e => e.event === 'state').data;
  ok(v.players.length === 4 && v.players[1].empty && v.players[3].empty && !v.players[2].empty && v.players[2].remote && v.players[2].name === 'Solo', 'dois jogadores frente a frente, sem bots');
  ok(v.players.reduce((s, p) => s + p.stack + p.total, 0) === 1000 && v.buy === 10000, 'só as fichas dos dois na mesa; a visão mostra a entrada');
  ok((await gd(D.session)) === 0, 'quem pagou tudo de entrada fica com a conta zerada');
  await post('leave', { room: x.room, token: y.token });
  await sleep(1500);
  const solo = (await me(S.session)).profile;
  ok(solo.stats.prizes === 20000 && solo.gd >= 20000, 'quem fica leva o pote inteiro (' + solo.gd + ')');
  ok((await gd(D.session)) === 0, 'quem saiu no meio perdeu a entrada');
  const z = await post('create', { session: D.session });
  await post('join', { session: S.session, room: z.room });
  const zs = await post('start', { room: z.room, token: z.token, buy: 100 });
  ok(!zs.ok && /Dupla/.test(zs.msg) && /ponto/.test(zs.msg), 'sem fichas não começa: avisa quem precisa bater o ponto ou comprar');
  await post('leave', { room: x.room, token: x.token });

  /* ---------- departamentos: buy-in, fila e bots ---------- */
  const Dn = await reg('Dani'), Ed = await reg('Edu'), Fb = await reg('Fabi');
  ok(!(await post('sit', { session: Dn.session, table: 'rh|300|1000|5|naoexiste' })).ok, 'mesa inválida é recusada');
  const cara = await post('sit', { session: Dn.session, table: 'cco|50000|2000|5|tubaroes' });
  ok(!cara.ok && /Saldo insuficiente/.test(cara.msg) && cara.econ.gd === 10000, 'sem saldo para o buy-in não senta e nada é cobrado');
  const q1 = await post('sit', { session: Dn.session, table: 'rh|300|1000|5|misto' });
  ok(q1.ok && q1.econ.gd === 9670, 'sentar cobra buy-in + taxa (300 + 30)');
  const qc = await post('leave', { room: q1.room, token: q1.token });
  ok(qc.econ.gd === 10000 && qc.econ.active === null, 'desistir da fila devolve o buy-in');
  const s1 = await post('sit', { session: Dn.session, table: 'rh|300|1000|5|misto' });
  const s1b = await post('sit', { session: Dn.session, table: 'rh|300|1000|5|misto' });
  const s2 = await post('sit', { session: Ed.session, table: 'rh|300|1000|5|misto' });
  const s3 = await post('sit', { session: Fb.session, table: 'suprimentos|500|2000|5|misto' });
  ok(s1.ok && s1b.token === s1.token && (await gd(Dn.session)) === 9670, 'sentar de novo na mesma mesa volta para o lugar, sem cobrar outra vez');
  ok(s2.ok && s1.room === s2.room, 'mesmo departamento, mesma mesa');
  ok(s3.ok && s3.room !== s1.room, 'outro departamento, outra mesa');
  ok(!(await post('sit', { session: Dn.session, table: 'suprimentos|500|2000|5|misto' })).ok, 'não senta em duas mesas de departamento ao mesmo tempo');
  ok(!(await post('join', { session: Fb.session, room: s1.room })).ok, 'mesa de departamento não aceita entrada por código');
  ok(!(await post('start', { room: s1.room, token: s1.token })).ok, 'mesa de departamento começa sozinha');
  const w = await post('poll', { room: s1.room, token: s1.token, since: 0 });
  ok(w.ok && w.events[0].data.pub && w.events[0].data.players.length === 2 && w.events[0].data.startsIn > 0, 'fila mostra os 2 jogadores e a contagem');
  await sleep(700);
  const g1 = await post('poll', { room: s1.room, token: s1.token, since: 0 }), g3 = await post('poll', { room: s3.room, token: s3.token, since: 0 });
  const st1 = g1.events.find(e => e.event === 'state'), st3 = g3.events.find(e => e.event === 'state');
  ok(st1 && st1.data.players.filter(p => p.remote).length === 1 && st1.data.players.reduce((s, p) => s + p.stack + p.total, 0) === 4000, 'mesa começou sozinha com 2 humanos e 2 bots');
  ok(st3 && st3.data.players.reduce((s, p) => s + p.stack + p.total, 0) === 8000, 'a outra mesa usa as fichas do próprio departamento');
  /* ---------- Vagas abertas: lista, assistir e entrar no lugar de um bot ---------- */
  const sl = (await post('salas', {})).salas || [], v1 = sl.find(v => v.code === s1.room);
  ok(v1 && v1.kind === 'pub' && v1.state === 'playing' && v1.bots === 2 && v1.canJoin && v1.players.length === 2, 'a lista mostra a mesa em andamento com 2 bots e vaga para entrar');
  const Hu = await reg('Hugo'), wt = await post('watch', { session: Hu.session, room: s1.room });
  const wv = (await post('poll', { room: s1.room, token: wt.token, since: 0 })).events.find(e => e.event === 'state');
  ok(wt.ok && wv && wv.data.watch && wv.data.players.every(p => !p.human && (p.revealed || p.hole.every(x => x === 0))) && wv.data.joinable, 'quem assiste vê a mesa sem nenhuma carta fechada');
  ok(!(await post('act', { room: s1.room, token: wt.token, type: 'fold' })).ok, 'quem assiste não joga');
  const hin = await post('sit', { session: Hu.session, table: 'rh|300|1000|5|misto', room: s1.room });
  ok(hin.ok && hin.pending && hin.econ.gd === 9670, 'entrar na mesa em andamento cobra o buy-in e espera a próxima mão');
  let seatedView = null;
  for (let k = 0; k < 40 && !seatedView; k++) { await sleep(150); const pv = (await post('poll', { room: s1.room, token: hin.token, since: 0 })).events.find(e => e.event === 'state'); if (pv && !pv.data.watch && pv.data.players[0].human) seatedView = pv.data; }
  ok(seatedView && seatedView.players[0].name === 'Hugo' && seatedView.players.filter(p => p.remote).length === 2, 'na mão seguinte ele assume o lugar de um bot');
  const Iv = await reg('Ivo'), iin = await post('sit', { session: Iv.session, table: 'rh|300|1000|5|misto', room: s1.room });
  if (iin.ok) { const back = await post('leave', { room: s1.room, token: iin.token }); ok(back.econ.gd === 10000, 'desistir antes de sentar devolve o buy-in'); }
  else ok(/bot/.test(iin.msg), 'sem bot sobrando, a mesa recusa quem chega (' + iin.msg + ')');
  await post('leave', { room: s1.room, token: hin.token });
  const s4 = await post('sit', { session: (await reg('Gabi')).session, table: 'rh|300|1000|5|misto' });
  ok(s4.ok && s4.room !== s1.room, 'quem chega com a mesa em andamento abre outra');
  const out = await post('leave', { room: s1.room, token: s1.token });
  ok(out.econ.active === null && out.econ.gd < 10000 && out.econ.tx.filter(t => /devolvido/.test(t.label)).length === 1 && !out.econ.tx.some(t => /Prêmio/.test(t.label)), 'sair no meio da partida perde o buy-in (saldo ' + out.econ.gd + ', só conquistas entraram)');
  for (const s of [s2, s3, s4]) await post('leave', { room: s.room, token: s.token });

  server.close();
  console.log(fails ? fails + ' verificação(ões) falharam.' : 'Todas as verificações passaram.');
  process.exit(fails ? 1 : 0);
}
main().catch(e => { console.error(e); process.exit(1); });
