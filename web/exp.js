/* Эксперимент: запускает A/B через сервер и показывает результат человеческим языком. */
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

const state = {
  running: false,
  sessionId: null,
  controller: null,
  tasks: [],
  shell: null,
  result: null,
  models: [],
  lastVerdict: '',
};

const MODE_LABELS = {
  guided: 'со всеми подсказками',
  freehand: 'как в статье',
};

function esc(value) {
  return String(value ?? '').replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[ch]);
}

/* ---------- настройки запоминаются в этом браузере ---------- */

const saved = {
  key: localStorage.getItem('harness.apiKey') || '',
  runs: Number(localStorage.getItem('harness.exp.runs') || 1),
  // Раньше здесь были только два флажка (mini/auto); старый выбор уважаем.
  models: JSON.parse(
    localStorage.getItem('harness.exp.models') ||
      JSON.stringify(
        localStorage.getItem('harness.exp.auto') === '1'
          ? ['hydra-gpt-mini', 'gidra-code-auto']
          : ['hydra-gpt-mini'],
      ),
  ),
  tasks: JSON.parse(localStorage.getItem('harness.exp.tasks') || 'null'),
};

function savePrefs() {
  localStorage.setItem('harness.exp.runs', String(state.runs));
  localStorage.setItem('harness.exp.models', JSON.stringify(state.models));
  const picked = state.tasks.filter((t) => $('task-' + t.id).checked).map((t) => t.id);
  localStorage.setItem('harness.exp.tasks', JSON.stringify(picked));
}

function setStatus(kind, text) {
  const pill = $('statusPill');
  pill.className = 'pill pill-' + kind;
  pill.textContent = text;
}

/* ---------- шаг 2: настройки ---------- */

async function loadTasks() {
  try {
    const response = await fetch('/api/ab/tasks');
    const data = await response.json();
    state.tasks = data.tasks || [];
    state.shell = data.shell || null;
  } catch {
    state.tasks = [];
    state.shell = null;
  }
  showShellWarning();
  const list = $('taskList');
  list.innerHTML = '';
  for (const task of state.tasks) {
    const label = document.createElement('label');
    label.className = 'check';
    label.innerHTML = `<input type="checkbox" id="task-${esc(task.id)}"> <span>${esc(task.title)}</span>`;
    list.appendChild(label);
    const chosen = saved.tasks === null ? true : saved.tasks.includes(task.id);
    label.querySelector('input').checked = chosen;
  }
  localizeTaskHints();
}

/**
 * Без bash freehand пишет bash-команды в cmd.exe и упирается в лимит шагов.
 * Такое сравнение измеряет не «режим», а окружение — предупреждаем заранее.
 */
function showShellWarning() {
  const box = $('shellNote');
  if (!box) return;
  if (state.shell && state.shell.kind === 'cmd') {
    box.hidden = false;
    box.innerHTML =
      'На этом компьютере не найден bash: команды выполняются в <b>cmd.exe</b>. ' +
      'Режим «как в статье» рассчитан на bash и будет тратить шаги на ошибки синтаксиса — ' +
      'такое сравнение нечестное. Поставь <a href="https://git-scm.com/download/win" target="_blank" rel="noopener">Git for Windows</a> ' +
      '(он приносит bash) и перезапусти помощника.';
  } else {
    box.hidden = true;
  }
}

function localizeTaskHints() {
  const hints = {
    reorder: 'правка в длинном файле',
    median: 'добавить функцию рядом с другой',
    lcg: 'точная формула, нужен расчёт',
    slugify: 'юникод и транслитерация',
    histogram: 'скрипт + запуск + JSON',
  };
  for (const [id, text] of Object.entries(hints)) {
    const input = $('task-' + id);
    if (!input) continue;
    const span = input.closest('label')?.querySelector('span');
    if (span) span.title = text;
  }
}

function selectedModels() {
  return state.models;
}

/* Список моделей: живой (/api/models по ключу), плюс всё, что вписали руками. */
function renderModels(preserve) {
  const list = $('modelList');
  const checked = new Set(preserve ?? state.models);
  // Отмеченное, но отсутствующее в живом списке — всё равно показываем строкой.
  for (const id of checked) {
    if (id && !modelList.includes(id)) modelList = [...modelList, id];
  }
  list.innerHTML = '';
  for (const id of modelList) {
    const label = document.createElement('label');
    label.className = 'check';
    const hint = HarnessModels.hintFor(id);
    label.innerHTML = `<input type="checkbox" data-model="${esc(id)}"> <span>${esc(id)}${hint ? ` <em>${esc(hint)}</em>` : ''}</span>`;
    const input = label.querySelector('input');
    input.checked = checked.has(id);
    input.addEventListener('change', () => {
      state.models = [...list.querySelectorAll('input:checked')].map((el) => el.dataset.model);
      savePrefs();
    });
    list.appendChild(label);
  }
  // Отмеченными остаются то, что сохранено; пропавшие из списка модели
  // намеренно сохраняем (модель могли убрать из HydrAI — прогон покажет ошибку,
  // а не молча подменит её другой).
  state.models = [...checked].filter((id) => id && id.length > 0);
  if (!state.models.length && modelList.length) {
    // Ничего не отмечено — оставляем дешёвую модель, чтобы кнопка «Запустить» работала.
    const fallback = modelList.includes('hydra-gpt-mini') ? 'hydra-gpt-mini' : modelList[0];
    state.models = [fallback];
    const input = list.querySelector(`input[data-model="${CSS.escape(fallback)}"]`);
    if (input) input.checked = true;
  }
}

async function refreshModels() {
  const button = $('modelRefresh');
  button.disabled = true;
  const previous = [...state.models];
  $('modelHint').textContent = 'Запрашиваю список моделей у HydraAI…';
  const result = await HarnessModels.refresh($('apiKey').value.trim());
  modelList = result.models;
  renderModels(previous.length ? previous : saved.models);
  button.disabled = false;
  $('modelHint').textContent = result.live
    ? `Список настоящий: ${modelList.length} моделей. Нет нужной — добавь вручную.`
    : `Список не обновился${result.error ? ` (${result.error})` : ''}: показываю известные имена, можно вписать любое.`;
}

function addModelManually() {
  const id = $('modelCustom').value.trim();
  if (!id) {
    $('modelCustom').focus();
    return;
  }
  HarnessModels.rememberCustom(id);
  modelList = HarnessModels.known();
  renderModels([...state.models, id]);
  $('modelCustom').value = '';
  savePrefs();
}

function selectedTasks() {
  return state.tasks.filter((t) => $('task-' + t.id)?.checked).map((t) => t.id);
}

/* ---------- запуск ---------- */

async function start(dry = false) {
  if (state.running) return;
  $('errorBox').hidden = true;

  const apiKey = $('apiKey').value.trim();
  // Пробному прогону ключ не нужен: модель фальшивая, сеть не используется.
  if (!apiKey && !dry) {
    showError('Вставь ключ HydraAI в поле выше — он тот же, что в чате.');
    $('apiKey').focus();
    return;
  }
  const models = dry ? ['пробная модель'] : selectedModels();
  if (!models.length) {
    showError('Выбери хотя бы одну модель.');
    return;
  }
  const tasks = selectedTasks();
  if (!tasks.length) {
    showError('Выбери хотя бы одну задачу.');
    return;
  }

  if (apiKey) localStorage.setItem('harness.apiKey', apiKey);
  savePrefs();

  state.running = true;
  state.result = null;
  $('resultCard').hidden = true;
  $('progressCard').hidden = false;
  $('live').innerHTML = '';
  $('barFill').style.width = '0%';
  $('progressText').textContent = 'Готовлю задачи…';
  $('startBtn').disabled = true;
  $('dryBtn').disabled = true;
  $('stopBtn').hidden = false;
  setStatus('run', dry ? 'Пробный прогон (бесплатно)' : 'Идёт эксперимент');

  state.controller = new AbortController();
  // Плановое число прогонов приходит от сервера (`started.total`).
  let totalRuns = models.length * state.runs * 2 * tasks.length;
  let finishedRuns = 0;
  // Своя копия: если нажать «Стоп», показываем уже сделанное, а не пустоту.
  const collected = [];

  try {
    const response = await fetch('/api/ab/run', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ apiKey, models, tasks, runs: state.runs, ...(dry ? { dry: true } : {}) }),
      signal: state.controller.signal,
    });
    if (!response.ok) {
      const data = await response.json().catch(() => ({}));
      throw new Error(data.error || `Сервер ответил ${response.status}`);
    }

    await readSse(response, (event) => {
      switch (event.type) {
        case 'started':
          state.sessionId = event.runId;
          if (Number(event.total) > 0) totalRuns = Number(event.total);
          $('progressText').textContent = `Всего прогонов: ${event.total}. Идёт первый…`;
          break;
        case 'run_start':
          $('progressText').textContent =
            `Прогон ${event.index} из ${event.total} · ${MODE_LABELS[event.mode] || event.mode} · ${event.model} · ${event.task}`;
          break;
        case 'run_end': {
          finishedRuns += 1;
          collected.push(event.result);
          const percent = Math.round((finishedRuns / totalRuns) * 100);
          $('barFill').style.width = percent + '%';
          const row = document.createElement('div');
          row.className = 'row';
          // Почему не решено — сразу здесь: иначе человек видит «не решено» и не знает,
          // это модель не смогла или прогон упал на первом же шаге.
          const why = resultWhy(event.result);
          row.innerHTML =
            `<b>${percent}%</b> ${esc(MODE_LABELS[event.result.mode] || event.result.mode)} · ${esc(event.result.model)} · ${esc(event.result.task)}` +
            ` — <span class="${event.result.passed ? 'ok' : 'bad'}">${event.result.passed ? 'решено' : 'не решено'}</span>` +
            (why ? `<span class="why-line">${esc(why)}</span>` : '');
          $('live').appendChild(row);
          break;
        }
        case 'done':
          state.result = event.result;
          break;
        case 'error':
          throw new Error(event.message);
      }
    }, state.controller.signal);

    if (!state.result) throw new Error('Эксперимент закончился без результата.');
    renderResult(state.result);
    setStatus('done', dry ? 'Пробный прогон прошёл' : 'Готово');
    $('progressText').textContent = dry
      ? 'Пробный прогон завершён: вся обвязка (шелл, инструменты, проверки, сохранение) отработала. ' +
        'Денег не потрачено. Если здесь ошибка — платный прогон тоже упадёт, сначала почини её.'
      : 'Эксперимент завершён. Результат ниже.';
  } catch (error) {
    if (state.controller.signal.aborted) {
      setStatus('stop', 'Остановлено');
      if (collected.length) {
        // Частичный итог: прогоны сохранены на диске, и по ним видно, кто вёл.
        state.result = {
          results: collected,
          costKnown: collected.some((r) => r.costUsd !== undefined),
          partial: true,
        };
        $('progressText').textContent =
          `Ты остановил эксперимент. Ниже — ${collected.length} из ${totalRuns} прогонов, которые успели пройти. ` +
          'Они сохранены в .harness/experiments/last-run/results.json.';
      } else {
        $('progressText').textContent = 'Ты остановил эксперимент до первого прогона — сохранять пока нечего.';
      }
    } else {
      showError(error.message);
      setStatus('idle', 'Ошибка');
    }
  } finally {
    state.running = false;
    $('startBtn').disabled = false;
    $('dryBtn').disabled = false;
    $('stopBtn').hidden = true;
    state.controller = null;
  }
  if (state.result?.partial) {
    renderResult(state.result);
    setStatus('stop', `Остановлено на ${collected.length} из ${totalRuns}`);
  }
}

async function stop() {
  if (!state.controller) return;
  // Сначала статус, потом abort: обработчик отмены асинхронный и успел бы
  // поставить «Остановлено», а мы бы его перезаписали на «Останавливаю…».
  setStatus('stop', 'Останавливаю…');
  const runId = state.sessionId;
  state.controller.abort();
  if (runId) {
    try {
      await fetch('/api/ab/cancel', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ runId }),
      });
    } catch {
      // вкладка закрывается вместе с запросом — это нормально
    }
  }
}

function showError(message) {
  const box = $('errorBox');
  box.hidden = false;
  box.textContent = message;
}

/* ---------- результат ---------- */

function fmt(n, digits = 0) {
  return Number(n || 0).toLocaleString('ru-RU', { maximumFractionDigits: digits, minimumFractionDigits: digits });
}

function money(value) {
  if (value === undefined || value === null) return '—';
  return '$' + Number(value).toFixed(4);
}

// Пустой прочерк читается как «ноль». Если тарифа нет — говорим это словами.
function costText(value) {
  return value === undefined || value === null ? 'цена неизвестна' : money(value);
}

function groupResults(results) {
  const groups = new Map();
  for (const r of results) {
    const key = r.mode + '|' + r.model;
    const group = groups.get(key) || { mode: r.mode, model: r.model, rows: [] };
    group.rows.push(r);
    groups.set(key, group);
  }
  const order = (mode) => (mode === 'guided' ? 0 : 1);
  return [...groups.values()].sort(
    (a, b) => order(a.mode) - order(b.mode) || a.model.localeCompare(b.model),
  );
}

/** Сколько прогонов в группе упёрлись в лимит шагов или автостоп. */
function trafficJams(rows) {
  // «Почему закончил» приходит только из нового сервера: старый раннер это поле
  // не отдаёт, и без защиты вердикт падал бы на старых результатах.
  if (!Array.isArray(rows)) return { maxTurns: 0, loops: 0, errors: 0, toolErrors: 0 };
  return {
    maxTurns: rows.filter((r) => r.stopReason === 'max_turns').length,
    loops: rows.filter((r) => r.stopReason === 'loop_detected').length,
    errors: rows.filter((r) => r.stopReason === 'error').length,
    toolErrors: rows.filter((r) => (r.toolErrors || []).length).length,
  };
}

function stats(group) {
  const rows = Array.isArray(group?.rows) ? group.rows : [];
  const avg = (pick) => rows.reduce((sum, r) => sum + pick(r), 0) / rows.length;
  const costKnown = rows.every((r) => r.costUsd !== undefined) && rows.some((r) => (r.costUsd || 0) > 0);
  return {
    passed: rows.filter((r) => r.passed).length,
    runs: rows.length,
    turns: avg((r) => r.turns),
    toolCalls: avg((r) => (typeof r.toolCalls === 'number' ? r.toolCalls : 0)),
    context: avg((r) => averageContext(r)),
    input: avg((r) => r.inputTokens),
    output: avg((r) => r.outputTokens),
    cost: rows.reduce((sum, r) => sum + (r.costUsd || 0), 0),
    costKnown,
  };
}

/** Почему прогон закончился — по-русски, чтобы 60 шагов не выглядели загадкой. */
/**
 * Короткая причина в одну строку для ленты прогресса. Порядок важен: сам факт
 * падения прогона («прогон упал с ошибкой») перекрывает любые догадки о модели.
 */
function resultWhy(r) {
  if (r.passed) return '';
  if (r.stopReason === 'error' && r.error) return r.error.replace(/\s+/g, ' ').slice(0, 220);
  if ((r.toolCalls || 0) === 0) return 'модель ни разу не вызвала инструмент — похоже, дело в модели или ключе, а не в задаче';
  const toolError = (r.toolErrors || [])[0];
  if (toolError) return 'ошибка инструмента: ' + toolError.slice(0, 200);
  if (r.stopReason === 'max_turns') return `упёрлась в лимит ${r.maxTurns || ''} шагов`;
  const verify = (r.verifyOutput || '').replace(/\s+/g, ' ').slice(0, 200);
  return verify ? 'проверка: ' + verify : '';
}

function stopReasonText(r) {
  switch (r.stopReason) {
    case 'end_turn':
      return 'модель решила, что закончила';
    case 'max_turns':
      return `упёрлась в лимит ${r.maxTurns || ''} шагов`.replace(/\s+/g, ' ');
    case 'loop_detected':
      return 'аварийный автостоп: одно и то же действие повторялось';
    case 'error':
      return 'прогон упал с ошибкой';
    default:
      return r.stopReason || '';
  }
}

function averageContext(run) {
  const samples = run.samples || [];
  if (!samples.length) return 0;
  return samples.reduce((sum, s) => sum + (s.contextTokens || 0), 0) / samples.length;
}

function renderResult(result) {
  $('resultCard').hidden = false;
  const partial = Boolean(result.partial);
  const dry = (result.results || []).some((r) => r && r.dry);
  $('resultTitle').textContent = dry
    ? 'Результат пробного прогона (модель была фальшивая, денег не потрачено)'
    : partial
      ? `Результат (частичный: ${(result.results || []).length} прогонов)`
      : 'Результат';
  const results = result.results || [];
  const groups = groupResults(results);

  $('summaryTable').querySelector('tbody').innerHTML = groups
    .map((group) => {
      const s = stats(group);
      return `<tr>
        <td><b>${esc(MODE_LABELS[group.mode] || group.mode)}</b></td>
        <td>${esc(group.model)}</td>
        <td>${s.passed} из ${s.runs}</td>
        <td>${fmt(s.turns, 1)}</td>
        <td>${fmt(s.context)}</td>
        <td>${fmt(s.input)}</td>
        <td>${fmt(s.output)}</td>
        <td>${s.costKnown ? money(s.cost) : 'цена неизвестна'}</td>
      </tr>`;
    })
    .join('');

  $('detailTable').querySelector('tbody').innerHTML = results
    .map(
      (r) => `<tr>
        <td class="task-cell">${esc(r.task)}</td>
        <td>${esc(MODE_LABELS[r.mode] || r.mode)}</td>
        <td>${esc(r.model)}</td>
        <td>${r.passed ? '<span class="badge-ok">решено</span>' : '<span class="badge-bad">не решено</span>'}</td>
        <td>${r.turns}</td>
        <td>${r.toolCalls === undefined ? '—' : r.toolCalls}</td>
        <td>${fmt(r.inputTokens)}</td>
        <td>${fmt(r.outputTokens)}</td>
        <td>${costText(r.costUsd)}</td>
        <td>${esc(stopReasonText(r))}</td>
        <td class="why">${esc(r.error || (r.toolErrors && r.toolErrors[0]) || (r.verifyOutput || '')).slice(-300)}</td>
      </tr>`,
    )
    .join('');

  $('costNote').textContent = result.costKnown
    ? ''
    : 'Стоимость не посчитана: для этой модели не заданы тарифы. Сравнивай по токенам и числу шагов.';

  const verdict = buildVerdict(groups);
  state.lastVerdict = dry
    ? 'ПРОБНЫЙ ПРОГОН (фальшивая модель, денег не потрачено).\n\n' +
      'Это проверка обвязки, а не сравнение режимов: модель здесь ничего не решает. ' +
      'Если ошибок нет — запускай настоящий прогон.'
    : partial
      ? 'ЧАСТИЧНЫЙ ПРОГОН (остановлен вручную).\n\n' + verdict + '\n\nВывод по неполным данным делать рано.'
      : verdict;
  $('verdict').textContent = state.lastVerdict;
}

function buildVerdict(groups) {
  const models = [...new Set(groups.map((g) => g.model))];
  const lines = [];
  for (const model of models) {
    const guided = groups.find((g) => g.model === model && g.mode === 'guided');
    const free = groups.find((g) => g.model === model && g.mode === 'freehand');
    if (!guided || !free) continue;
    const g = stats(guided);
    const f = stats(free);

    const passText =
      f.passed === g.passed
        ? `оба режима решили одинаково: ${f.passed} из ${f.runs}`
        : f.passed > g.passed
          ? `«как в статье» решил больше: ${f.passed} против ${g.passed} из ${g.runs}`
          : `«со всеми подсказками» решил больше: ${g.passed} против ${f.passed} из ${f.runs}`;

    const turnsText =
      f.turns === g.turns
        ? `шагов одинаково (${fmt(g.turns, 1)})`
        : `шагов ${fmt(f.turns, 1)} против ${fmt(g.turns, 1)}`;

    const ctxText = g.context > 0 ? `контекст на шаг ${fmt(f.context)} против ${fmt(g.context)} ткн` : '';

    const costText =
      g.costKnown && g.cost > 0
        ? `стоимость ${money(f.cost)} против ${money(g.cost)}`
        : '';

    // Главная оговорка: если режим упирался в лимит шагов, «он сделал больше
    // шагов» — это не старательность, а стена. Без этой строки результат читается
    // ровно наоборот.
    // f — это уже посчитанная статистика, а не группа: строки берём из `free`.
    const jam = trafficJams(free.rows);
    const jamNotes = [];
    if (jam.maxTurns) jamNotes.push(`${jam.maxTurns} из ${f.runs} прогонов упёрлись в лимит шагов`);
    if (jam.loops) jamNotes.push(`${jam.loops} остановлены автостопом`);
    if (jam.errors) jamNotes.push(`${jam.errors} упали с ошибкой`);
    if (jam.toolErrors) jamNotes.push(`в ${jam.toolErrors} были ошибки инструментов`);

    // Ноль вызовов инструментов — не «модель подумала и сдалась», а «модель не умеет
    // tool calling через этот API». Это перекрывает все остальные выводы.
    if (g.toolCalls === 0 && f.toolCalls === 0) {
      lines.push(
        `Модель ${model}: ни один режим ни разу не вызвал инструмент. ` +
          'Похоже, эта модель через этот API не умеет вызывать инструменты (или HydraAI их не передаёт). ' +
          'Решать задачи она так не сможет — ни в каком режиме. Попробуй другую модель (например, gidra-code-auto).',
      );
      continue;
    }
    lines.push(
      `Модель ${model}:\n` +
        `  • ${passText}\n` +
        `  • ${turnsText}${ctxText ? ', ' + ctxText : ''}${costText ? '\n  • ' + costText : ''}` +
        (jamNotes.length ? `\n  • «как в статье»: ${jamNotes.join(', ')}` : ''),
    );
  }
  // Если почти все прогоны одного режима кончились не «модель решила, что закончила»,
  // честнее сказать, что сравнение не состоялось, чем выводить «режим хуже».
  const allGroups = groups;
  const notFinished = allGroups.filter((g) => {
    const jam = trafficJams(g.rows);
    return jam.maxTurns + jam.loops + jam.errors > g.rows.length / 2;
  });
  if (notFinished.length) {
    const names = [...new Set(notFinished.map((g) => MODE_LABELS[g.mode] || g.mode))].join(' и ');
    lines.push(
      `\nВнимание: режим «${names}» в большинстве прогонов не дошёл до конца сам. ` +
        'Значит, сравнивать «кто умнее» по этим числам нельзя — сначала надо понять, ' +
        'во что он упирался (смотри колонку «Почему закончил» и «Подробности»).',
    );
  }
  lines.push(
    '\nКак это читать: «как в статье» обычно делает контекст меньше (короткий промпт и один инструмент), ' +
      'но может потратить больше шагов. Решает итоговая стоимость, а не размер промпта.',
  );
  return lines.join('\n');
}

/* ---------- кнопка «скопировать для чата» ---------- */

function copyForChat() {
  if (!state.result) return;
  const groups = groupResults(state.result.results || []);
  const lines = ['Эксперимент harness: guided (все подсказки) против freehand (как в статье).'];
  for (const group of groups) {
    const s = stats(group);
    lines.push(
      `${group.mode} / ${group.model}: решено ${s.passed}/${s.runs}, ` +
        `шагов ${s.turns.toFixed(1)}, контекст на шаг ${Math.round(s.context)}, ` +
        `вход ${Math.round(s.input)}, выход ${Math.round(s.output)}, стоимость ${s.costKnown ? money(s.cost) : 'цена неизвестна'}`,
    );
  }
  lines.push('', state.lastVerdict || '');
  const text = lines.join('\n');
  navigator.clipboard
    .writeText(text)
    .then(() => {
      $('copyOk').hidden = false;
      setTimeout(() => ($('copyOk').hidden = true), 2000);
    })
    .catch(() => showError('Браузер не разрешил скопировать. Выдели текст результата мышкой.'));
}

/* ---------- чтение потока событий ---------- */

async function readSse(response, onEvent, signal) {
  // Ошибки обработчика (например, сервер прислал `error`) обязаны долететь
  // до внешнего try/catch, поэтому ловим только JSON.parse.
  const reader = response.body.getReader();
  // AbortController обрывает fetch, но уже полученный поток продолжает ждать
  // данных вечно: без явной отмены читателя кнопка «Стоп» оставила бы
  // страницу в состоянии «Останавливаю…» навсегда.
  if (signal) {
    signal.addEventListener('abort', () => {
      reader.cancel().catch(() => undefined);
    }, { once: true });
    if (signal.aborted) reader.cancel().catch(() => undefined);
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
        let event;
        try {
          event = JSON.parse(line.slice(6));
        } catch {
          continue; // нечитаемое событие пропускаем
        }
        onEvent(event);
      }
    }
  }
}

/* ---------- старт ---------- */

$('apiKey').value = saved.key;

// Порядок важен: сначала задачи и сохранённый выбор моделей, только потом
// сетевой запрос списка — иначе savePrefs() затрёт выбранное пустым состоянием.
let modelList = HarnessModels.known();
state.models = Array.isArray(saved.models) ? saved.models : [];
state.runs = saved.runs;
renderModels(state.models);

for (const button of document.querySelectorAll('#runsPicker .seg')) {
  if (Number(button.dataset.runs) === saved.runs) {
    document.querySelectorAll('#runsPicker .seg').forEach((b) => b.classList.remove('active'));
    button.classList.add('active');
  }
  button.addEventListener('click', () => {
    document.querySelectorAll('#runsPicker .seg').forEach((b) => b.classList.remove('active'));
    button.classList.add('active');
    state.runs = Number(button.dataset.runs);
    savePrefs();
  });
}

$('startBtn').addEventListener('click', () => start(false));
$('dryBtn').addEventListener('click', () => start(true));
$('envBtn').addEventListener('click', checkEnv);

/** Бесплатная проверка: Python, шелл, задачи. Ничего не запускает и не тратит. */
async function checkEnv() {
  const box = $('envBox');
  box.hidden = false;
  box.innerHTML = 'Проверяю…';
  try {
    const response = await fetch('/api/ab/env');
    const env = await response.json();
    if (env.ok) {
      box.innerHTML =
        '<b>Окружение в порядке.</b> Шелл: ' + esc(env.shell?.label || '?') +
        ', Python: ' + esc(env.python?.version || 'найден') +
        ', задач: ' + Number(env.tasks?.total || 0) + '. Можно запускать пробный прогон.';
      return;
    }
    const problems = (env.problems || []).map((p) => '• ' + esc(p)).join('<br>');
    const hints = (env.hints || []).map((h) => '→ ' + esc(h)).join('<br>');
    box.innerHTML = '<b>До платного прогона надо починить:</b><br>' + problems + (hints ? '<br><br>' + hints : '');
  } catch (error) {
    box.innerHTML = 'Не удалось проверить окружение: ' + esc(error.message);
  }
}
$('stopBtn').addEventListener('click', stop);
$('copyBtn').addEventListener('click', copyForChat);
$('modelRefresh').addEventListener('click', refreshModels);
$('modelAdd').addEventListener('click', addModelManually);
$('modelCustom').addEventListener('keydown', (event) => {
  if (event.key === 'Enter') addModelManually();
});
$('apiKey').addEventListener('change', () => {
  if ($('apiKey').value.trim()) refreshModels();
});

loadTasks().then(() => {
  savePrefs();
  // Ключ уже есть — подтягиваем настоящий список моделей, не сбрасывая выбор.
  if (saved.key) refreshModels();
});
