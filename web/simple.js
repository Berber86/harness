/* «Просто»: одна задача в три шага. Никаких настроек, которые надо понимать. */
'use strict';

const $ = (id) => document.getElementById(id);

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

/* модель по умолчанию — дешёвая; выбор помним в этом браузере */
const storedModel = localStorage.getItem('harness.simple.model');
if (storedModel) $('model').value = storedModel;
$('model').addEventListener('change', () => {
  localStorage.setItem('harness.simple.model', $('model').value);
});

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
  state.controller?.abort();
  $('progressText').textContent = 'Останавливаю…';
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
  if ($('remember').checked) localStorage.setItem('harness.apiKey', apiKey);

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
        model: $('model').value,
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
    });
  } catch (error) {
    if (state.controller.signal.aborted) {
      addLog('Остановлено тобой.');
    } else {
      showError(error.message);
    }
  } finally {
    state.busy = false;
    state.controller = null;
    $('run').disabled = false;
    $('progress').hidden = true;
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
  $('error').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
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
  $('result').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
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

async function readSse(response, onEvent) {
  const reader = response.body.getReader();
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
