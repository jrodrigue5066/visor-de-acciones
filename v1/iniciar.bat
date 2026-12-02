@echo off
cd /d "%~dp0"
echo El visor queda en http://127.0.0.1:8765
start "Visor de acciones" python server.py
timeout /t 2 /nobreak >nul
start "" http://127.0.0.1:8765
