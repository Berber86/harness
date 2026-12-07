#!/usr/bin/env bash
# Мой помощник: двойной клик — откроется браузер.
cd "$(dirname "$0")" || exit 1

if ! command -v node >/dev/null 2>&1; then
  echo "Не найден Node.js — без него программа не запустится."
  echo "Скачай LTS на https://nodejs.org, установи и запусти этот файл снова."
  read -r -p "Нажми Enter, чтобы закрыть…"
  exit 1
fi

if [ ! -d node_modules ]; then
  echo "Первый запуск: устанавливаю компоненты. Это займёт минуту."
  npm install --no-audit --no-fund || exit 1
fi

# Задачи обновляем, если их нет или они старого образца (verify.sh без verify.py).
if [ -d ab/tasks ] && [ ! -f lab/tasks/median/verify.py ]; then
  echo "Готовлю задачи эксперимента (папка lab)…"
  mkdir -p lab && cp -R ab/tasks lab/
fi

node scripts/launch-ui.mjs --page simple
