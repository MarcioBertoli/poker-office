@echo off
rem Inicia o servidor de salas do Poker Office. De dois cliques neste arquivo.
title Poker Office - servidor
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo O Node.js nao esta instalado neste computador.
  echo Baixe a versao LTS em https://nodejs.org e instale. Depois abra este arquivo de novo.
  pause
  exit /b 1
)
node server.js
echo.
echo O servidor parou.
pause
