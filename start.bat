@echo off
chcp 65001 >nul
cd /d "%~dp0"
title Мой помощник

rem --- 1. Node.js ---
where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo  Не найден Node.js - без него программа не запустится.
  echo.
  echo  1^) Открой https://nodejs.org
  echo  2^) Нажми большую кнопку LTS и установи ^(далее-далее-готово^)
  echo  3^) Закрой это окно и запусти start.bat снова
  echo.
  pause
  exit /b 1
)

rem --- 2. первый запуск: компоненты ---
if not exist "node_modules\tsx" (
  echo.
  echo  Первый запуск: устанавливаю компоненты. Это займёт минуту.
  echo.
  call npm install --no-audit --no-fund
  if errorlevel 1 goto :fail
)

rem --- 3. наш эксперимент живёт в папке lab ---
rem Если задачи ещё не скопированы ИЛИ остались старые (verify.sh вместо
rem verify.py) - копируем заново: на Windows sh и python3 не запускаются.
if exist "ab\tasks" (
  if not exist "lab\tasks\median\verify.py" (
    echo  Готовлю задачи эксперимента ^(папка lab^)...
    if not exist "lab\tasks" mkdir "lab\tasks" 2>nul
    xcopy "ab\tasks" "lab\tasks\" /E /I /Y >nul
  )
)

rem --- 4. запуск ---
node scripts\launch-ui.mjs --page simple
if errorlevel 1 goto :fail
goto :eof

:fail
echo.
echo  Что-то пошло не так. Скопируй текст выше и отправь его в чат.
echo.
pause
exit /b 1
