# Servidor online

O `server.js` transforma um computador em servidor do Poker Office. Com ele no ar, o jogo se conecta sozinho e passa a ter:

- **Departamentos online:** quem senta no mesmo departamento joga junto. Depois de 10 segundos de espera, os bots completam os lugares vagos.
- **Login da empresa:** a tela inicial pede o nome da empresa e a senha (ou o cadastro). É esse nome que aparece na mesa e nas salas. Fichas, compras e conquistas ficam guardadas no servidor e voltam em qualquer aparelho.
- **Sala privada:** mesa com código de 4 caracteres, só para quem você convidar, de 2 a 4 jogadores, sem bots, com fichas que valem só para a partida.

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
const ONLINE_SERVER = 'https://nome-do-pc.algo.ts.net';
```

Salve, envie para o GitHub e o Netlify publica sozinho. A partir daí, quem abrir o site já entra conectado ao seu PC. Se o PC estiver desligado, o jogo abre normalmente e joga contra os bots.

## 4. Como aparece para o jogador

- **Departamentos:** escolhe o departamento e entra como sempre. Aparece uma fila de 10 segundos mostrando quem mais sentou; depois a mesa começa. O buy-in e o prêmio saem e entram na conta salário, como contra os bots. Desistir na fila devolve o buy-in.
- **Login:** ao abrir o jogo aparece só a tela de entrar ou cadastrar a empresa. O aparelho lembra o login; para trocar de empresa, clique no nome dela no topo do lobby e em **Sair**.
- **Sala privada:** botão **Sala privada** no topo do lobby. Cria um código e um link de convite. O jogador entra com o nome da empresa, e a partida só começa com pelo menos 2 na sala.

## Onde ficam os dados

As contas ficam em `dados/contas.json`, na pasta do jogo no PC servidor. Para fazer backup, copie essa pasta. Apagar o arquivo apaga todas as contas.

As senhas não são gravadas: o arquivo guarda só um resumo embaralhado (scrypt) de cada uma. Mesmo assim, avise os jogadores para não reutilizarem a senha de outros serviços.

As salas e mesas ficam só na memória. Reiniciar o servidor derruba as partidas em andamento; as contas continuam.

## Regras da mesa online

- **Tempo:** cada jogador tem 20 segundos. Passou disso, o servidor dá check ou fold.
- **Quem cai ou fecha a aba:** o lugar continua na mesa e dá check ou fold automático.
- **Sair no meio:** em departamento, perde o buy-in, como contra os bots.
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

- **Saldo confiado ao navegador:** o servidor guarda o perfil que o jogo envia. Quem souber mexer no navegador consegue alterar o próprio saldo. Para um grupo de amigos resolve; para público aberto, o saldo teria de ser calculado no servidor.
- **Uma conta, um aparelho por vez:** se a mesma conta jogar em dois aparelhos ao mesmo tempo, vale o último que salvar.
- **Sem recuperação de senha:** quem esquecer a senha precisa que você apague a conta dele em `dados/contas.json`.
- **Sem proteção contra abuso** além de limite de salas, de tentativas de senha e de tamanho dos pedidos. O CORS é aberto de propósito, para o site conseguir falar com o servidor.
