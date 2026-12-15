@echo off
setlocal
cd /d "%~dp0"

if not exist "node_modules\vite\bin\vite.js" (
  echo 尚未安裝專案套件，請先在此資料夾執行 npm install。
  pause
  exit /b 1
)

call npm run dev -- --host 127.0.0.1 --open
