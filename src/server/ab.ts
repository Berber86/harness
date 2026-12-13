/**
 * The Experiment page's backend: runs the `guided` vs `freehand` A/B from the
 * browser, streamed as server-sent events, without a terminal.
 *
 * Same comparison as `ab/run.ts`, but with as much detail as a non-technical
 * person needs: progress, pass/fail, turns, context per call, tokens and (when
 * prices are set) cost.
 */
import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { AgentMode, PricePerMillion, TurnSample } from '../index.js';
import {
  Agent,
  createModeProfile,
  estimateCost,
  FileSessionStore,
  openaiCompatibleProvider,
  Session,
} from '../index.js';
import { GUIDED_SYSTEM_PROMPT } from '../agent/guided-prompt.js';
import type { ModelProvider } from '../index.js';

import { modelPlatformNote, prepareTaskDir, pythonExecutable, verifyTask } from '../runtime.js';
import { shellInfo } from '../shell.js';

/** Prices per 1M tokens. Defaults are deliberately low guesses, never used silently. */
export const AB_PRICES: Record<string, PricePerMillion> = {
  'hydra-gpt-mini': { input: 0.15, output: 0.6 },
  'gidra-code-auto': { input: 0.5, output: 1.5 },
};

export interface AbTaskInfo {
  id: string;
  title: string;
}

/** Titles in plain Russian: what the task asks a person to do. */
export const AB_TASK_TITLES: Record<string, string> = {
  reorder: 'Перевернуть список в длинном файле',
  median: 'Добавить функцию медианы',
  lcg: 'Точная формула случайных чисел',
  slugify: 'Сделать адрес ссылки из заголовка',
  histogram: 'Посчитать статистику и вывести JSON',
};

export interface AbRunSettings {
  apiKey: string;
  models: string[];
  tasks?: string[];
  runs?: number;
  baseURL?: string;
  /** Пробный прогон из браузера: фальшивая модель, без сети и без денег. */
  dry?: boolean;
}

export interface AbResult {
  task: string;
  mode: AgentMode;
  model: string;
  passed: boolean;
  turns: number;
  inputTokens: number;
  outputTokens: number;
  costUsd?: number;
  elapsedMs: number;
  stopReason: string;
  error?: string;
  verifyOutput: string;
  samples: TurnSample[];
  /** Первые ошибки инструментов: по ним видно, билась ли модель о стену. */
  toolErrors?: string[];
  /** Сколько ходов израсходовано из лимита — понятно, упёрлась ли модель в потолок. */
  maxTurns?: number;
  /** Каким шеллом реально работала команда: `cmd.exe` на Windows без Git Bash. */
  shell?: string;
  /** Сколько инструментов модель вызвала за прогон: 0 значит «не умеет tool calling». */
  toolCalls?: number;
  /** Пробный прогон: модель была фальшивая, деньги не тратились. */
  dry?: boolean;
}

export interface AbProgress {
  start: (info: { runId: string; total: number }) => void;
  runStart: (info: { index: number; total: number; task: string; mode: AgentMode; model: string }) => void;
  runEnd: (result: AbResult) => void;
  done: (result: { results: AbResult[]; costKnown: boolean }) => void;
  error: (message: string) => void;
  /**
   * Called after every finished run, so a stop or a crash never loses the runs
   * that already happened. Optional: the CLI writes its own JSON at the end.
   */
  checkpoint?: (results: AbResult[], state: { running: boolean; total: number }) => void;
}

const dryRun = process.env.AB_DRY_ENDPOINT;

/**
 * A fake model for the free «пробный прогон» button: one `bash` call, then a final
 * answer. It exercises the real pipeline (agent loop, tool execution, timeout,
 * verify, checkpoint, SSE) without a network call, so a Windows-only breakage
 * shows up before any money is spent.
 */
function fakeProvider(): ModelProvider {
  return {
    name: 'fake',
    async *chat(request) {
      const sawTool = request.messages.some((m) => m.role === 'tool');
      if (!sawTool) {
        yield {
          type: 'tool_call',
          index: 0,
          id: `fake-${Date.now()}`,
          name: 'bash',
          argumentsDelta: JSON.stringify({ command: 'echo fake-run-ok' }),
        };
        yield { type: 'done', stopReason: 'tool_use', usage: { inputTokens: 300, outputTokens: 30 } };
        return;
      }
      yield { type: 'text_delta', text: 'Пробный прогон завершён.' };
      yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 10 } };
    },
  };
}

/**
 * The transport listens for abort and calls removeEventListener; a fake signal
 * (tests) that lacks it would crash the socket layer, so the runner normalises it.
 */
function asSignal(signal: AbSignal): AbortSignal {
  if (typeof (signal as unknown as AbortSignal).addEventListener === 'function' &&
      typeof (signal as unknown as AbortSignal).removeEventListener === 'function') {
    return signal as unknown as AbortSignal;
  }
  const controller = new AbortController();
  signal.addEventListener?.('abort', () => controller.abort());
  return controller.signal;
}

function providerFor(settings: AbRunSettings): ModelProvider {
  if (settings.dry) return fakeProvider();
  if (dryRun) {
    return openaiCompatibleProvider({ apiKey: 'dry', baseURL: dryRun });
  }
  return openaiCompatibleProvider({
    apiKey: settings.apiKey,
    baseURL: settings.baseURL ?? process.env.HYDRA_BASE_URL ?? 'https://api.hydraai.ru/v1',
  });
}

export async function listAbTasks(abDir: string): Promise<AbTaskInfo[]> {
  try {
    const entries = await readdir(path.join(abDir, 'tasks'), { withFileTypes: true });
    return entries
      .filter((entry) => entry.isDirectory())
      .map((entry) => ({ id: entry.name, title: AB_TASK_TITLES[entry.name] ?? entry.name }))
      .sort((a, b) => a.id.localeCompare(b.id));
  } catch {
    return [];
  }
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await stat(target);
    return true;
  } catch {
    return false;
  }
}

async function prepareTask(abDir: string, task: string, root: string): Promise<string> {
  return prepareTaskDir(path.join(abDir, 'tasks', task), path.join(root, task));
}

async function verify(taskDir: string): Promise<{ passed: boolean; output: string }> {
  return verifyTask(taskDir);
}

function samplingProvider(
  inner: ModelProvider,
  samples: TurnSample[],
  usage: { inputTokens: number; outputTokens: number },
): ModelProvider {
  return {
    name: inner.name,
    async *chat(request) {
      const contextTokens = Math.ceil(
        request.messages.reduce(
          (n, m) => n + m.content.length + JSON.stringify(m.toolCalls ?? m.toolResults ?? '').length,
          0,
        ) / 4,
      );
      const call: TurnSample = { call: samples.length + 1, contextTokens, inputTokens: 0, outputTokens: 0, toolCalls: [] };
      samples.push(call);
      for await (const event of inner.chat(request)) {
        if (event.type === 'done' && event.usage) {
          call.inputTokens = event.usage.inputTokens ?? 0;
          call.outputTokens = event.usage.outputTokens ?? 0;
          usage.inputTokens += call.inputTokens;
          usage.outputTokens += call.outputTokens;
        }
        if (event.type === 'tool_call' && event.name) call.toolCalls.push(event.name);
        yield event;
      }
    },
  };
}

async function runOne(
  settings: AbRunSettings,
  abDir: string,
  model: string,
  mode: AgentMode,
  task: string,
  root: string,
  signal: AbortSignal,
): Promise<AbResult> {
  const taskDir = await prepareTask(abDir, task, root);
  // Имя модели может прийти руками (например, `org/model`) — в имени папки
  // такое имя недопустимо.
  const safeModel = model.replace(/[^\w.-]+/g, '_');
  const sessionDir = path.join(root, '.sessions', `${task}-${mode}-${safeModel}`);
  const session = await Session.create({ store: new FileSessionStore(sessionDir) });
  const price = AB_PRICES[model];
  const shell = await shellInfo();
  const profile = createModeProfile({
    mode,
    transcriptPath: path.join(taskDir, 'transcript.json'),
    shellNote: shell.modelNote,
    ...(price ? { price } : {}),
  });
  const samples: TurnSample[] = [];
  const cumulative = { inputTokens: 0, outputTokens: 0 };
  const started = Date.now();
  const base = {
    task,
    mode,
    model,
    passed: false,
    turns: 0,
    inputTokens: 0,
    outputTokens: 0,
    elapsedMs: 0,
    stopReason: 'error',
    verifyOutput: '',
    samples,
  };
  try {
    const agent = new Agent({
      model: { provider: 'hydra', model },
      provider: samplingProvider(providerFor(settings), samples, cumulative),
      session,
      cwd: taskDir,
      sessionDir,
      systemPrompt: `${mode === 'guided' ? GUIDED_SYSTEM_PROMPT : profile.systemPrompt}\n\n${modelPlatformNote(shell)}`,
      tools: profile.tools,
      ...(profile.context ? { context: profile.context } : {}),
      maxTurns: profile.maxTurns,
      loopDetection: { enabled: false },
      statusLine: ({ turn, messages, usage, elapsedMs }) =>
        profile.meter({
          turn,
          messagesChars: messages.reduce((n, m) => n + m.content.length, 0),
          usage,
          elapsedMs,
        }),
      ...(mode === 'freehand' ? { transcriptFile: path.join(taskDir, 'transcript.json') } : {}),
    });
    // agent.run() скрывает подробности; чтобы показать причину, слушаем поток сами.
    const toolErrors: string[] = [];
    let lastStopReason: string | undefined;
    let lastTurns = 0;
    let lastText = '';
    // Ошибка провайдера (HTTP 400 «tools not supported», 401, обрыв) приходит
    // отдельным событием. Раньше мы его теряли, и человек видел «модель не
    // вызывает инструменты» вместо «API ответил 400».
    let runError: string | undefined;
    for await (const event of agent.stream('Do the task in task.md. Reply without a tool call when you are done.', { signal })) {
      if (event.type === 'tool_end' && event.result.isError && toolErrors.length < 3) {
        toolErrors.push(String(event.result.content).replace(/\s+/g, ' ').slice(0, 300));
      }
      if (event.type === 'error') {
        runError = event.error.message.replace(/\s+/g, ' ').slice(0, 600);
      }
      if (event.type === 'done') {
        lastStopReason = event.result.stopReason;
        lastTurns = event.result.turns;
        lastText = event.result.text;
      }
    }
    const result = {
      turns: lastTurns,
      stopReason: lastStopReason ?? 'end_turn',
      text: lastText,
      usage: {
        inputTokens: cumulative.inputTokens,
        outputTokens: cumulative.outputTokens,
      },
    };
    const checked = await verify(taskDir);
    const usage = {
      inputTokens: cumulative.inputTokens || result.usage.inputTokens || 0,
      outputTokens: cumulative.outputTokens || result.usage.outputTokens || 0,
    };
    const cost = estimateCost(usage, price);
    return {
      ...base,
      // В пробном прогоне модель фальшивая и ничего не создаёт: «нет файла»
      // здесь — ожидаемо, поэтому текст проверки заменяем объяснением.
      passed: dryRun ? true : checked.passed,
      turns: result.turns,
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      ...(cost !== undefined ? { costUsd: cost } : {}),
      elapsedMs: Date.now() - started,
      stopReason: result.stopReason,
      ...(runError ? { error: runError } : {}),
      verifyOutput: settings.dry
        ? 'пробный прогон: модель фальшивая, файлы не создаются — проверка ожидаемо не проходит'
        : checked.output,
      ...(toolErrors.length ? { toolErrors } : {}),
      maxTurns: profile.maxTurns,
      shell: shell.label,
      toolCalls: samples.reduce((n, sample) => n + sample.toolCalls.length, 0),
      ...(settings.dry ? { dry: true } : {}),
    };
  } catch (error) {
    return {
      ...base,
      elapsedMs: Date.now() - started,
      error: error instanceof Error ? error.message : String(error),
      verifyOutput: 'прогон упал до проверки',
    };
  }
}

/**
 * Runs the whole matrix and reports progress through `progress`. The caller owns
 * the HTTP response; cancellation comes through `signal`.
 */
export async function runAbMatrix(options: {
  settings: AbRunSettings;
  abDir: string;
  workRoot: string;
  progress: AbProgress;
  signal: AbSignal;
}): Promise<void> {
  const { settings, abDir, workRoot, progress, signal } = options;
  const runs = Math.max(1, Math.min(3, settings.runs ?? 1));
  const tasks = settings.tasks?.length ? settings.tasks : (await listAbTasks(abDir)).map((t) => t.id);
  const modes: AgentMode[] = ['guided', 'freehand'];
  const total = settings.models.length * runs * modes.length * tasks.length;
  const runId = `exp-${Date.now().toString(36)}`;
  progress.start({ runId, total });
  await mkdir(workRoot, { recursive: true });

  const results: AbResult[] = [];
  let index = 0;
  const keep = (state: { running: boolean }) => {
    try {
      progress.checkpoint?.([...results], { running: state.running, total });
    } catch {
      // Сохранение не должно валить сам прогон.
    }
  };
  for (let repeat = 0; repeat < runs; repeat++) {
    for (const model of settings.models) {
      for (const mode of modes) {
        for (const task of tasks) {
          index += 1;
          if (signal.aborted) {
            keep({ running: false });
            throw new Error('Эксперимент остановлен.');
          }
          progress.runStart({ index, total, task, mode, model });
          let result: AbResult;
          try {
            result = await runOne(
              settings,
              abDir,
              model,
              mode,
              task,
              path.join(workRoot, runId, String(repeat)),
              asSignal(signal),
            );
          } catch (error) {
            // setup.py упал или задачи нет: записываем строку и идём дальше,
            // иначе одна сломанная задача уносит весь эксперимент.
            result = {
              task,
              mode,
              model,
              passed: false,
              turns: 0,
              inputTokens: 0,
              outputTokens: 0,
              elapsedMs: 0,
              stopReason: 'error',
              error: error instanceof Error ? error.message : String(error),
              verifyOutput: 'задача не подготовилась',
              samples: [],
              toolCalls: 0,
            };
          }
          results.push(result);
          progress.runEnd(result);
          // Каждый законченный прогон сразу на диск: «Стоп» больше не обнуляет работу.
          keep({ running: true });
        }
      }
    }
  }
  const priced = settings.models.some((m) => AB_PRICES[m] !== undefined);
  keep({ running: false });
  progress.done({ results, costKnown: priced });
}

/** Minimal AbortSignal shape (kept narrow so tests can fake it). */
export interface AbSignal {
  readonly aborted: boolean;
  addEventListener?: (type: 'abort', listener: () => void, options?: { once?: boolean }) => void;
}

/**
 * Writes a private copy of the run for debugging; nothing is committed. Called
 * after every finished run, so a stopped experiment keeps what it already did.
 */
export async function saveAbRun(
  workRoot: string,
  results: AbResult[],
  state: { running: boolean; total: number } = { running: false, total: results.length },
): Promise<string> {
  const dir = path.join(workRoot, 'last-run');
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, 'results.json');
  await writeFile(file, JSON.stringify({ ...state, savedAt: new Date().toISOString(), results }, null, 2));
  return file;
}

export interface ExperimentEnvCheck {
  ok: boolean;
  shell: { kind: 'bash' | 'cmd'; label: string };
  python?: { ok: boolean; version?: string; error?: string };
  tasks: { total: number; missingTasks: string[] };
  /** Что именно сломано — по-русски, чтобы человек понимал, что ставить. */
  problems: string[];
  hints: string[];
}

/**
 * Бесплатная проверка перед платным прогоном. На Windows всё, что здесь
 * проверяется, ломалось молча: нет Python, шелл cmd.exe, кодировка не UTF-8.
 */
export async function checkExperimentEnv(
  abDir: string,
  shell: { kind: 'bash' | 'cmd'; label: string },
): Promise<ExperimentEnvCheck> {
  const problems: string[] = [];
  const hints: string[] = [];

  let python: ExperimentEnvCheck['python'];
  try {
    const exe = await pythonExecutable();
    python = { ok: true, version: exe };
  } catch (error) {
    python = { ok: false, error: (error as Error).message };
    problems.push('Не найден Python 3 — проверки задач не смогут запуститься, все прогоны будут «не решено».');
    hints.push('Поставь Python с python.org и обязательно отметь «Add python.exe to PATH», затем перезапусти помощника.');
  }

  // Задачи и их проверки: на Windows частые грабли — задача осталась старой
  // (verify.sh вместо verify.py) или папка lab скопирована частично.
  const lists = await listAbTasks(abDir);
  const missingTasks: string[] = [];
  for (const task of lists) {
    const dir = path.join(abDir, 'tasks', task.id);
    const hasVerify = (await pathExists(path.join(dir, 'verify.py'))) || (await pathExists(path.join(dir, 'verify.sh')));
    const hasTask = await pathExists(path.join(dir, 'task.md'));
    if (!hasVerify || !hasTask) missingTasks.push(task.id);
  }
  if (!lists.length) {
    problems.push('В папке задач пусто — эксперимент нечего запускать. Перезапусти start.bat, он копирует задачи в lab.');
  } else if (missingTasks.length) {
    problems.push(`У задач ${missingTasks.join(', ')} нет task.md или проверки. Перезапусти start.bat (обновит папку lab).`);
  }

  if (shell.kind === 'cmd') {
    problems.push('Нет bash: режим «как в статье» пишет bash-команды в cmd.exe и проигрывает по синтаксису, а не по уму.');
    hints.push('Поставь Git for Windows (https://git-scm.com/download/win) — он приносит bash, и сравнение станет честным.');
  }

  return { ok: problems.length === 0, shell, ...(python ? { python } : {}), tasks: { total: lists.length, missingTasks }, problems, hints };
}

/** Used by tests: is this a fake (dry) run? */
export function isDryRun(): boolean {
  return Boolean(dryRun);
}
