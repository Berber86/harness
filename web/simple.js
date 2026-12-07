/* «Просто»: одна задача в три шага. Никаких настроек, которые надо понимать. */
'use strict';

const $ = (id) => document.getElementById(id);

/** Прокрутить к элементу, если браузер это умеет (иначе просто ничего). */
function scrollToEl(el) {
  if (!el || typeof el.scrollIntoView !== 'function') return;
  try {
    el.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  } catch {
    /* старые браузеры: без плавной прокрутки */
  }
}

const storedKey = localStorage.getItem('harness.apiKey') || '';
const state = {
  sessionId: null,
  controller: null,
  checkpointId: null,
  busy: false,
};

/* ---------- шаг 1: ключ ---------- */

$('apiKey').value = storedKey;
$('remember').checked = Boolean(storedKey);
updateKeyHint();

$('apiKey').addEventListener('input', updateKeyHint);
// Вставили ключ — сами подтягиваем настоящий список моделей (не мешая выбору).
$('apiKey').addEventListener('change', () => {
  if ($('apiKey').value.trim()) refreshModels();
});
$('remember').addEventListener('change', () => {
  if ($('remember').checked) {
    localStorage.setItem('harness.apiKey', $('apiKey').value.trim());
  } else {
    localStorage.removeItem('harness.apiKey');
  }
});

function updateKeyHint() {
  const value = $('apiKey').value.trim();
  const hint = $('keyHint');
  if (!value) {
    hint.textContent = 'Ключ не нужен для «Демо-режима» — просто оставь поле пустым.';
    hint.dataset.demo = '1';
    return;
  }
  hint.textContent =
    value.startsWith('sk-') ? 'Похоже на настоящий ключ ✓' : 'Ключи HydraAI обычно начинаются с «sk-». Проверь, что скопировал целиком.';
  hint.dataset.demo = '0';
  if ($('remember').checked) localStorage.setItem('harness.apiKey', value);
}

/* модель по умолчанию — дешёвая; выбор помним в этом браузере.
   Список моделей живой (/api/models по ключу), плюс всегда можно вписать имя. */
const CUSTOM = '__custom__';
let modelList = HarnessModels.known();

function fillModels(selected) {
  const select = $('model');
  select.innerHTML = '';
  const seen = new Set();
  for (const id of modelList) {
    if (seen.has(id)) continue;
    seen.add(id);
    const option = document.createElement('option');
    option.value = id;
    const hint = HarnessModels.hintFor(id);
    option.textContent = hint ? `${id} — ${hint}` : id;
    select.appendChild(option);
  }
  const custom = document.createElement('option');
  custom.value = CUSTOM;
  custom.textContent = '✏️ Вписать имя модели…';
  select.appendChild(custom);

  if (selected === CUSTOM) {
    select.value = CUSTOM;
    setCustomVisible(true);
  } else if (selected) {
    if (!seen.has(selected)) {
      const extra = document.createElement('option');
      extra.value = selected;
      extra.textContent = selected;
      select.insertBefore(extra, custom);
    }
    select.value = selected;
    setCustomVisible(false);
  } else {
    select.value = modelList.includes('hydra-gpt-mini') ? 'hydra-gpt-mini' : modelList[0] || CUSTOM;
    setCustomVisible(select.value === CUSTOM);
  }
}

function setCustomVisible(visible, focus = false) {
  $('modelCustom').hidden = !visible;
  if (visible && !$('modelCustom').value) {
    $('modelCustom').value = localStorage.getItem('harness.simple.customModel') || '';
  }
  if (visible && focus) $('modelCustom').focus();
}

function currentModel() {
  if ($('model').value !== CUSTOM) return $('model').value;
  return $('modelCustom').value.trim();
}

/* Если раньше вписывали имя руками — держим именно его выбранным. */
const storedCustom = localStorage.getItem('harness.simple.customModel') || '';
const storedModel = storedCustom || localStorage.getItem('harness.simple.model') || '';
fillModels(storedModel);

$('model').addEventListener('change', () => {
  const choseCustom = $('model').value === CUSTOM;
  setCustomVisible(choseCustom, choseCustom);
  if (!choseCustom) {
    localStorage.setItem('harness.simple.model', $('model').value);
    localStorage.removeItem('harness.simple.customModel');
  }
});
$('modelCustom').addEventListener('input', () => {
  const value = $('modelCustom').value.trim();
  if (value) localStorage.setItem('harness.simple.customModel', value);
});

$('modelRefresh').addEventListener('click', refreshModels);

async function refreshModels() {
  const button = $('modelRefresh');
  button.disabled = true;
  $('modelHint').textContent = 'Запрашиваю список у HydraAI…';
  const result = await HarnessModels.refresh($('apiKey').value.trim());
  modelList = result.models;
  if (!$('modelCustom').hidden && $('modelCustom').value.trim()) {
    const chosen = $('modelCustom').value.trim();
    HarnessModels.rememberCustom(chosen);
    modelList = HarnessModels.known();
  }
  const selected = currentModel();
  fillModels(selected || storedModel);
  setCustomVisible($('model').value === CUSTOM);
  button.disabled = false;
  const count = modelList.length;
  $('modelHint').textContent = result.live
    ? `Список настоящий: ${count} моделей. Не видно нужной — впиши имя руками.`
    : `Список не обновился${result.error ? ` (${result.error})` : ''}. Показываю известные имена; можно вписать любое.`;
  if (!result.live && result.error) button.title = result.error;
}

/* ---------- шаг 2: примеры ---------- */

for (const chip of document.querySelectorAll('.chip')) {
  chip.addEventListener('click', () => {
    $('task').value = chip.dataset.task;
    $('task').focus();
  });
}

$('task').addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) run();
});

/* ---------- запуск ---------- */

$('run').addEventListener('click', run);
$('stop').addEventListener('click', () => {
  $('progressText').textContent = 'Останавливаю…';
  state.controller?.abort();
});

async function run() {
  if (state.busy) return;
  $('error').hidden = true;
  const apiKey = $('apiKey').value.trim();
  const task = $('task').value.trim();
  if (!task) {
    showError('Напиши, что нужно сделать — хотя бы пару слов.');
    $('task').focus();
    return;
  }
  if (!apiKey) {
    showError(
      'Вставь ключ HydraAI в шаге 1. Без ключа помощник не может отвечать (демо-режим есть в большом чате: кнопка «Чат (всё)»).',
    );
    $('apiKey').focus();
    return;
  }
  const model = currentModel();
  if (!model) {
    showError('Выбери модель из списка — или впиши её имя в поле «вписать имя модели».');
    $('model').focus();
    return;
  }
  if ($('remember').checked) localStorage.setItem('harness.apiKey', apiKey);
  if ($('model').value === CUSTOM) {
    localStorage.setItem('harness.simple.customModel', model);
    HarnessModels.rememberCustom(model);
  } else {
    localStorage.setItem('harness.simple.model', model);
  }

  state.busy = true;
  state.sessionId = null;
  state.checkpointId = null;
  $('run').disabled = true;
  $('result').hidden = true;
  $('progress').hidden = false;
  $('log').textContent = '';
  $('progressText').textContent = 'Думаю…';
  state.controller = new AbortController();

  let fullText = '';
  let changes = [];
  let files = [];
  let usage = null;

  try {
    const response = await fetch('/api/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        prompt: task,
        apiKey,
        model,
        demo: false,
        mode: 'act',
        rules: '',
        sessionId: null,
        roles: [],
      }),
      signal: state.controller.signal,
    });
    if (!response.ok) {
      const data = await response.json().catch(() => ({}));
      throw new Error(data.error || `Сервер ответил ${response.status}`);
    }

    await readSse(response, (event) => {
      switch (event.type) {
        case 'started':
          state.sessionId = event.sessionId;
          // Если сервер подставил другую модель (старый кэш списка) — это видно.
          if (event.model && event.model !== model) {
            addLog(`Сервер использует модель «${event.model}».`);
          }
          break;
        case 'text':
          fullText += event.text;
          $('progressText').textContent = 'Пишу ответ…';
          break;
        case 'activity':
          addLog(event.text + (event.detail ? ' — ' + short(event.detail) : ''));
          $('progressText').textContent = event.text;
          break;
        case 'notice':
          addLog(event.text);
          break;
        case 'error':
          showError(event.message);
          break;
        case 'checkpoint':
          state.checkpointId = event.checkpointId;
          break;
        case 'done':
          changes = event.result.changes || [];
          files = event.result.files || [];
          usage = event.result.usage || null;
          if (event.result.stopReason === 'max_turns' && !fullText) {
            fullText = 'Не хватило шагов, чтобы закончить. Напиши задачу чуть точнее — или открой большой чат.';
          }
          if (event.result.stopReason === 'loop_detected' && !fullText) {
            fullText = 'Я ходил по кругу и остановился, чтобы не тратить лишние токены. Попробуй сформулировать иначе.';
          }
          break;
      }
    }, state.controller.signal);
  } catch (error) {
    if (!state.controller?.signal.aborted) showError(error.message);
  } finally {
    const wasStopped = Boolean(state.controller?.signal.aborted);
    state.busy = false;
    state.controller = null;
    $('run').disabled = false;
    $('progress').hidden = true;
    if (wasStopped) {
      addLog('Остановлено тобой.');
      // Показываем журнал ещё секунду, чтобы человек увидел, что остановка сработала.
      $('progress').hidden = false;
      setTimeout(() => {
        if (!$('progress').hidden) $('progress').hidden = true;
      }, 1200);
    }
    if (fullText) showResult(fullText, changes, files, usage);
  }
}

function short(text) {
  const line = String(text).replace(/\s+/g, ' ').trim();
  return line.length > 120 ? line.slice(0, 120) + '…' : line;
}

function addLog(line) {
  const log = $('log');
  log.textContent = (log.textContent ? log.textContent + '\n' : '') + line;
  log.scrollTop = log.scrollHeight;
}

function showError(message) {
  const box = $('error');
  box.hidden = false;
  box.textContent = message;
  scrollToEl($('error'));
}

/* ---------- результат ---------- */

function showResult(text, changes, files, usage) {
  const head = $('resultHead');
  const body = $('resultBody');
  const touched = changes.length;
  head.className = 'result-head ' + (touched ? 'ok' : '');
  head.textContent = touched
    ? `Готово — изменено файлов: ${touched}`
    : 'Готово';
  body.innerHTML = renderMarkdown(text);
  $('undo').hidden = !state.checkpointId || !touched;
  $('toChat').href = state.sessionId ? `/#session=${encodeURIComponent(state.sessionId)}` : '/';
  renderMeta(changes, files, usage);
  $('result').hidden = false;
  scrollToEl($('result'));
}

/* Служебная строка: что изменилось, сколько токенов ушло. Без жаргона. */
function renderMeta(changes, files, usage) {
  const parts = [];
  if (changes.length) {
    parts.push(
      'Изменённые файлы: ' +
        changes
          .map((c) => {
            const name = escapeHtml(c.path);
            return c.before === null ? `<code>${name}</code> (новый)` : `<code>${name}</code>`;
          })
          .join(', '),
    );
  } else if (files.length) {
    parts.push('Файлы в папке: ' + files.slice(0, 12).map((f) => `<code>${escapeHtml(f.path)}</code>`).join(', '));
  }
  if (usage) {
    const total = (usage.inputTokens || 0) + (usage.outputTokens || 0);
    parts.push(`Потрачено примерно ${Number(total).toLocaleString('ru-RU')} токенов (вход + выход).`);
  }
  if (state.sessionId) {
    parts.push(`Разговор сохранён: он откроется в «Чат (всё)» по кнопке ниже.`);
  }
  $('meta').innerHTML = parts.length ? parts.map((line) => `<div>${line}</div>`).join('') : '<div>Ничего не менялось.</div>';
}

$('undo').addEventListener('click', async () => {
  if (!state.sessionId || !state.checkpointId) return;
  try {
    const response = await fetch('/api/rollback', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: state.sessionId, checkpointId: state.checkpointId }),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || 'Не получилось отменить');
    $('undo').hidden = true;
    $('resultHead').className = 'result-head';
    $('resultHead').textContent = 'Изменения отменены';
  } catch (error) {
    showError(error.message);
  }
});

/* ---------- маленький markdown: код, жирный, списки ---------- */

function escapeHtml(text) {
  return text.replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[ch]);
}

function renderMarkdown(source) {
  const parts = String(source).split(/```/);
  return parts
    .map((part, index) => {
      if (index % 2 === 1) {
        const code = part.replace(/^[\w+-]*\n/, '');
        return `<pre><code>${escapeHtml(code)}</code></pre>`;
      }
      let html = escapeHtml(part)
        .replace(/`([^`]+)`/g, '<code>$1</code>')
        .replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>')
        .replace(/^### (.+)$/gm, '<b>$1</b>')
        .replace(/^## (.+)$/gm, '<b>$1</b>')
        .replace(/^# (.+)$/gm, '<b>$1</b>');
      html = html
        .split(/\n{2,}/)
        .map((block) => {
          if (/^\s*[-*] /m.test(block)) {
            const items = block
              .split('\n')
              .map((line) => line.replace(/^\s*[-*] /, '').trim())
              .filter(Boolean)
              .map((line) => `<li>${line}</li>`)
              .join('');
            return `<ul>${items}</ul>`;
          }
          return `<p>${block.replace(/\n/g, '<br>')}</p>`;
        })
        .join('');
      return html;
    })
    .join('');
}

/* ---------- поток событий ---------- */

async function readSse(response, onEvent, signal) {
  const reader = response.body.getReader();
  // «Стоп» обрывает fetch, но уже полученный поток продолжает ждать данных:
  // без отмены читателя страница осталась бы навсегда в «Останавливаю…».
  if (signal) {
    const cancel = () => reader.cancel().catch(() => undefined);
    signal.addEventListener('abort', cancel, { once: true });
    if (signal.aborted) cancel();
  }
  const decoder = new TextDecoder();
  let buffer = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let index;
    while ((index = buffer.indexOf('\n\n')) >= 0) {
      const chunk = buffer.slice(0, index);
      buffer = buffer.slice(index + 2);
      for (const line of chunk.split('\n')) {
        if (!line.startsWith('data: ')) continue;
        try {
          onEvent(JSON.parse(line.slice(6)));
        } catch {
          // нечитаемое событие пропускаем
        }
      }
    }
  }
}
