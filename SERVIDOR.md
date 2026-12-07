# Servidor online

**Endereço atual do jogo:** https://poker.systemshmp3.com (Cloudflare Tunnel apontando para o PC servidor). É esse o endereço que está em `ONLINE_SERVER` no `index.html`.

O `server.js` transforma um computador em servidor do Poker Office. Com ele no ar, o jogo se conecta sozinho e passa a ter:

- **Departamentos online:** quem senta no mesmo departamento joga junto. Depois de 10 segundos de espera, os bots completam os lugares vagos.
- **Login:** a tela inicial pede nome e senha (ou o cadastro), e também oferece entrar com Google ou Facebook. É esse nome que aparece na mesa e nas salas. Fichas, compras e conquistas ficam guardadas no servidor e voltam em qualquer aparelho. Depois de entrar, cada um entra na sua empresa pela aba **Empresas**, e o ranking mostra as empresas mais ricas no topo.
- **Vagas abertas:** no topo do lobby aparecem as salas privadas e as mesas de departamento abertas agora (ou um aviso, se não houver nenhuma). Dá para entrar numa sala privada sem digitar o código, assistir qualquer partida em andamento (sem ver cartas fechadas) e entrar numa mesa de departamento que está jogando com bots: você paga o buy-in e, na mão seguinte, assume o lugar de um bot com as fichas iniciais da mesa. Se a mesa acabar antes, ou se você desistir antes de sentar, o buy-in volta.
- **Sala privada:** mesa com código de 4 caracteres, de 2 a 4 jogadores, sem bots. Ela também aparece em Vagas abertas, então qualquer um com conta pode entrar enquanto houver lugar. Quem cria escolhe a entrada (100 a 10.000 fichas), que sai da conta salário de cada um; quem ganha leva o pote.

## Fichas: uma carteira só

Com conta, o saldo fica no servidor e é ele que calcula tudo, com as mesmas regras do jogo. O navegador só mostra.

- **Gastam fichas:** buy-in dos departamentos (mais 10% de taxa), entrada da sala privada, Lojinha, presentes na mesa e o giro da Roleta do RH (500 fichas; na média paga menos do que cobra).
- **Dão fichas:** bater o ponto (todo dia, mais com dias seguidos), a folha de ponto da semana, pacotes de fichas, prêmios das mesas, e metas e conquistas, que só saem jogando.
- **Acabou?** Só batendo o ponto ou comprando um pacote. O Estágio é treino grátis contra os bots, sem prêmio, e o Bater Meta é passatempo, sem prêmio.
- **Conta nova** começa com 10.000 fichas.
- **O dia do jogo é o de Brasília:** o ponto, a roleta e as metas viram à meia-noite de Brasília para todo mundo, em qualquer fuso.
- **Departamento:** o buy-in sai ao sentar e volta se você desistir na fila. 1º lugar leva 70% e 2º 30% do valor da mesa; sair no meio perde o buy-in.
- **Sala privada:** com 2 jogadores, quem ganha leva o pote todo; com 3 ou 4, 70% / 30%. Quem sai no meio perde a entrada. Se faltar fichas a alguém, a partida não começa e o jogo diz quem precisa bater o ponto ou comprar.
- **Recarregou a página no meio da mesa?** O jogo volta para ela. Se o servidor reiniciar no meio de uma partida, quem estava jogando recebe a entrada de volta.

Sem o servidor no ar, a tela inicial avisa e oferece jogar sem conta, só contra os bots.

O servidor não tem dependências: só precisa do Node.js.

## 1. Preparar o PC servidor (uma vez)

1. Instale o **Node.js LTS**: baixe em [nodejs.org](https://nodejs.org) e avance até o fim do instalador.
2. Baixe o jogo: na página do repositório no GitHub, clique em **Code → Download ZIP** e extraia em uma pasta, por exemplo `C:\poker-office`.

## 2. Ligar o servidor

Dê dois cliques em `iniciar-servidor.bat`. Uma janela preta abre e mostra:

```
Poker Office no ar.
  Neste PC:      http://localhost:3000
  Na rede local: http://192.168.0.15:3000
```

Deixe essa janela aberta: fechar a janela desliga o servidor.

Na primeira vez, o Windows pode perguntar se permite o Node.js na rede. Marque **Redes privadas** e clique em **Permitir**.

Quem estiver no mesmo Wi-Fi ou cabo já joga online abrindo o endereço "Na rede local", sem configurar mais nada.

## 3. Ligar o site ao servidor (para ninguém digitar endereço)

Para os jogadores abrirem só o site (Netlify, por exemplo) e o jogo achar o servidor sozinho, são dois passos, feitos uma única vez.

### 3.1 Dar um endereço fixo e seguro ao PC servidor

O site é `https`, e o navegador só deixa um site `https` conversar com um servidor que também seja `https`. Por isso o PC precisa de um endereço público fixo com `https`. Duas formas gratuitas:

| | Tailscale Funnel | Cloudflare Tunnel (nomeado) |
| --- | --- | --- |
| Endereço | `https://nome-do-pc.algo.ts.net`, fixo | `https://jogo.seudominio.com`, fixo |
| Precisa de | Conta gratuita no Tailscale | Conta na Cloudflare e um domínio próprio |
| Mexe no roteador | Não | Não |

Com o Tailscale instalado e conectado no PC servidor, o comando é:

```powershell
tailscale funnel 3000
```

Ele mostra o endereço `https://...ts.net` do PC. Confira o passo a passo atual na [documentação do Tailscale Funnel](https://tailscale.com/kb/1223/funnel), porque o recurso precisa ser habilitado na conta na primeira vez.

O túnel rápido da Cloudflare (`cloudflared tunnel --url http://localhost:3000`) também funciona e não exige conta, mas o endereço muda a cada reinício. Serve para testar, não para deixar fixo no site.

### 3.2 Colocar o endereço no jogo

No `index.html`, procure a linha `const ONLINE_SERVER = '';` e coloque o endereço entre as aspas, sem barra no fim:

```js
const ONLINE_SERVER = 'https://poker.systemshmp3.com';
```

Salve e atualize o `index.html` no PC servidor (e no site, se ele estiver hospedado em outro lugar). A partir daí, quem abrir o site já entra conectado ao seu PC. Se o PC estiver desligado, o jogo abre normalmente e joga contra os bots.

## 4. Como aparece para o jogador

- **Departamentos:** escolhe o departamento e entra como sempre. Aparece uma fila de 10 segundos mostrando quem mais sentou; depois a mesa começa. O buy-in e o prêmio saem e entram na conta salário, como contra os bots. Desistir na fila devolve o buy-in.
- **Login:** ao abrir o jogo aparece só a tela de entrar ou cadastrar (nome e senha, Google ou Facebook). O aparelho lembra o login; para trocar de conta, clique no seu nome no topo do lobby e em **Sair**.
- **Sala privada:** botão **Sala privada** no topo do lobby. Cria um código e um link de convite. O jogador entra com o nome da conta, e a partida só começa com pelo menos 2 na sala.

## Onde ficam os dados

As contas ficam em `dados/contas.json`, na pasta do jogo no PC servidor. Para fazer backup, copie essa pasta. Apagar o arquivo apaga todas as contas.

As senhas não são gravadas: o arquivo guarda só um resumo embaralhado (scrypt) de cada uma. Mesmo assim, avise os jogadores para não reutilizarem a senha de outros serviços.

As salas e mesas ficam só na memória. Reiniciar o servidor derruba as partidas em andamento; as contas continuam.

## Regras da mesa online

- **Tempo:** cada jogador tem 20 segundos. Passou disso, o servidor dá check ou fold.
- **Quem cai ou fecha a aba:** o lugar continua na mesa e dá check ou fold automático.
- **Sair no meio:** perde o buy-in (departamento) ou a entrada (sala privada).
- **Caixinha:** quem ganha um pote pode dar caixinha para o dealer; sai das fichas da mesa e paga a conquista "Mão aberta" na conta.
- **Fim:** a mesa de departamento fecha quando sobra um jogador com fichas. A sala privada volta para a espera e quem criou pode começar outra.

## Mudar a porta ou a pasta de dados

```powershell
$env:PORT = 8080; $env:PO_DATA = 'D:\poker-dados'; node server.js
```

## Testar o servidor

```powershell
node test-online.js
```

Sobe o servidor em uma porta livre, joga uma partida inteira com três jogadores automáticos e confere contas, departamentos, que ninguém recebe cartas alheias e que as fichas da mesa fecham.

## Limites

- **Pacotes de fichas são demonstração:** nada é cobrado, então qualquer um consegue "comprar" fichas de graça. Para vender de verdade é preciso ligar um meio de pagamento ao servidor.
- **Jogar sem conta** (só quando o servidor está fora do ar) usa uma carteira separada, só daquele aparelho, que nunca vai para o servidor. Entrar e sair da conta não mexe nela.
- **Empresas são demonstração:** o código de confirmação do e-mail corporativo aparece na própria tela, então qualquer um consegue entrar em qualquer empresa e nas mesas só de colegas dela.
- **Senha errada:** 8 tentativas erradas do mesmo endereço bloqueiam aquele nome por 10 minutos só para esse endereço. Atrás do túnel, o endereço vem do cabeçalho `X-Forwarded-For`; se o túnel não mandar, todos os jogadores parecem o mesmo endereço.
- **Uma conta, um aparelho por vez:** o saldo não se perde, mas foto, tema e outras preferências ficam com o último aparelho que salvar.
- **Sem recuperação de senha:** quem esquecer a senha precisa que você apague a conta dele em `dados/contas.json`.
- **Sem proteção contra abuso** além de limite de salas, de tentativas de senha e de tamanho dos pedidos. O CORS é aberto de propósito, para o site conseguir falar com o servidor.

## Entrar com Google ou Facebook

Os botões aparecem na tela de login, mas só funcionam depois de configurados. Sem isso, eles avisam que ainda não estão ativados.

- **Google:** crie um "ID do cliente OAuth" do tipo aplicativo da Web no Google Cloud Console, com o endereço do site (por exemplo `https://poker.systemshmp3.com`) em "Origens JavaScript autorizadas". Cole o ID em `const GOOGLE_CLIENT_ID = '';` no `index.html`.
- **Facebook:** crie um app no Meta for Developers com o produto "Login do Facebook" e o domínio do site liberado. Cole o App ID em `const FACEBOOK_APP_ID = '';` no `index.html`.

O servidor lê os mesmos IDs do `index.html` e confere cada entrada direto com o Google ou o Facebook, então o PC servidor precisa de internet. Depois de colar os IDs, atualize o `index.html` no PC servidor também e reinicie o `iniciar-servidor.bat`.
