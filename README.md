# Poker Office

Texas Hold'em de escritório, em um único arquivo HTML. Você joga Sit & Go de 4 lugares contra 3 bots, em "departamentos" com buy-ins diferentes, com fichas de brincadeira.

**É uma demonstração.** Não há dinheiro real, pagamento real, servidor nem multijogador. As fichas não podem ser sacadas, os pacotes com preço em R$ são creditados de graça (`PaymentGateway.mode = 'demo'`), e mesas ao vivo, rankings, clubes e empresas são simulados.

## Como rodar

Abra `index.html` no navegador. Não há dependências nem etapa de build.

Para rodar os testes embutidos, abra o console do navegador e execute:

```js
runTests()
```

## O que tem

- **Mesa:** Hold'em sem limite, potes paralelos, blinds progressivos, tempo de 20 s por jogada, dois dealers com voz, gorjeta e presentes.
- **Bots:** três estilos (conservador, equilibrado, agressivo), com tabela pré-flop e equidade por Monte Carlo no pós-flop. Enxergam só as próprias cartas e a informação pública.
- **Lobby:** 14 departamentos e um freeroll diário, carteira de fichas com extrato, lojinha, metas diárias, folha de ponto semanal, conquistas, roleta diária e rankings.
- **Bater Meta:** paciência de poker em três metas, com loja de vantagens.
- **Como jogar:** teoria, ranking de mãos e um quiz guiado.
- **Extras:** tema claro e escuro, layout para celular, mini mesa em Picture-in-Picture, "tecla do chefe" (planilha de disfarce), câmera e microfone locais.

## Estrutura do arquivo

Tudo está em `index.html`: CSS, HTML e um único `<script>`.

| Parte | Conteúdo |
| --- | --- |
| Motor (sem DOM) | Baralho, avaliador de mãos, potes, regras de aposta, bots, Bater Meta |
| Plataforma | Perfil, carteira, mesas, metas, loja, rankings simulados |
| Testes | `runTests()` e `simulateGames()` |
| Interface | Renderização da mesa e do lobby, som, voz, atalhos |

O estado da partida fica em um único objeto global `G`; a interface é redesenhada a partir dele.

## Dados e privacidade

- O perfil é salvo só no navegador, em `localStorage` (chave `pokerOffice.v1`), sem criptografia.
- Câmera e microfone são usados apenas para prévia local; nada é transmitido.
- O jogo não faz nenhuma requisição de rede. Os logins com Google e Facebook só carregam os SDKs oficiais se `GOOGLE_CLIENT_ID` e `FACEBOOK_APP_ID` forem preenchidos no código; os dois vêm vazios.
- A verificação de e-mail corporativo é cosmética: o código aparece na própria tela.

## Limitações conhecidas

- Recarregar a página no meio de uma mesa devolve o buy-in e a taxa.
- No lobby, Enter com o foco em um botão pode acionar outra ação (iniciar Bater Meta ou entrar na mesa).
- A "tecla do chefe" não pausa a partida: o tempo da jogada continua correndo.
- O valor de aumento escolhido volta ao mínimo se a tela for redesenhada durante a sua vez.
- O sorteio usa `Math.random`, adequado só para fichas de brincadeira.
- As falas do dealer padrão têm palavrões.

## Aviso

Nomes de jogadores, empresas e domínios são fictícios. A "carteira de trabalho" do perfil é uma paródia do jogo, sem valor legal.
