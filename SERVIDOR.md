# Servidor de salas online

Com o `server.js` rodando em um computador, até 4 pessoas jogam na mesma mesa pela internet. Os lugares que sobrarem ficam com os bots. O servidor roda a partida e envia a cada jogador só as próprias cartas.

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

Quem estiver no mesmo Wi-Fi ou cabo já consegue jogar abrindo o endereço "Na rede local".

## 3. Abrir para a internet

Para amigos em outras casas, o PC servidor precisa de um endereço público. O caminho mais simples é um túnel, que dispensa mexer no roteador.

### Túnel rápido da Cloudflare (grátis, sem conta)

1. Instale o `cloudflared`. No PowerShell:

   ```powershell
   winget install Cloudflare.cloudflared
   ```

2. Com o servidor do jogo ligado, abra outro PowerShell e rode:

   ```powershell
   cloudflared tunnel --url http://localhost:3000
   ```

3. Ele mostra um endereço parecido com `https://palavras-aleatorias.trycloudflare.com`. É esse endereço que você passa para os amigos.

O endereço muda toda vez que o túnel é reiniciado. Para um endereço fixo, é preciso uma conta na Cloudflare e um domínio próprio (túnel nomeado).

### Alternativa: abrir a porta no roteador

Dá para redirecionar a porta 3000 do roteador para o PC servidor e passar o seu IP público. Não recomendo: expõe o PC direto na internet, o IP costuma mudar e muitas operadoras nem permitem (CGNAT).

## 4. Jogar

1. Abra o endereço do servidor no navegador.
2. No lobby, clique em **Jogar com amigos**.
3. Escolha um apelido e clique em **Criar sala**. Aparece um código de 4 caracteres e um link.
4. Mande o link (ou o código) para os amigos. Eles abrem, escolhem o apelido e clicam em **Entrar**.
5. Quem criou a sala escolhe as fichas e a velocidade dos blinds e clica em **Começar partida**.

O botão **Jogar com amigos** só aparece quando o jogo é aberto pelo endereço do servidor. No Netlify, no GitHub Pages ou abrindo o `index.html` direto, o jogo continua só contra os bots.

## Como funciona

- **Fichas:** cada partida online começa com as fichas escolhidas pelo anfitrião. Elas não entram nem saem da conta salário de ninguém.
- **Tempo:** cada jogador tem 20 segundos. Passou disso, o servidor dá check ou fold.
- **Quem cai ou fecha a aba:** o lugar continua na mesa e dá check ou fold automático. Reabrindo o jogo, a pessoa entra como jogador novo, e só na próxima partida.
- **Fim da partida:** quando sobra um jogador com fichas (ou nenhum humano), a sala volta para a espera e o anfitrião pode começar outra.
- **Salas:** ficam só na memória. Reiniciar o servidor derruba todas.

## Mudar a porta

O servidor usa a porta 3000. Para trocar, defina `PORT` antes de iniciar:

```powershell
$env:PORT = 8080; node server.js
```

## Testar o servidor

```powershell
node test-online.js
```

Sobe o servidor em uma porta livre, joga uma partida inteira com três jogadores automáticos e confere que ninguém recebe cartas alheias e que as fichas da mesa fecham.

## Limites

- Não há senha nem conta: quem tiver o código da sala entra enquanto a partida não começou.
- Os apelidos aceitam só letras, números, espaço, ponto, hífen e sublinhado.
- O servidor foi feito para grupos de amigos, não para público aberto: não tem proteção contra abuso além de limite de salas e de tamanho dos pedidos.
