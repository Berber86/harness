/**
 * The Experiment page's backend: runs the `guided` vs `freehand` A/B from the
 * browser, streamed as server-sent events, without a terminal.
 *
 * Same comparison as `ab/run.ts`, but with as much detail as a non-technical
 * person needs: progress, pass/fail, turns, context per call, tokens and (when
 * prices are set) cost.
 */
import { execFile } from 'node:child_process';
import { cp, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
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

const execFileAsync = promisify(execFile);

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
}

export interface AbProgress {
  start: (info: { runId: string; total: number }) => void;
  runStart: (info: { index: number; total: number; task: string; mode: AgentMode; model: string }) => void;
  runEnd: (result: AbResult) => void;
  done: (result: { results: AbResult[]; costKnown: boolean }) => void;
  error: (message: string) => void;
}

const dryRun = process.env.AB_DRY_ENDPOINT;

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
  const source = path.join(abDir, 'tasks', task);
  const dest = path.join(root, task);
  await mkdir(dest, { recursive: true });
  for (const name of ['task.md', 'verify.sh']) {
    try {
      await cp(path.join(source, name), path.join(dest, name));
    } catch {
      // no verifier shipped: the run is recorded but cannot pass
    }
  }
  try {
    await cp(path.join(source, 'setup.py'), path.join(dest, 'setup.py'));
  } catch {
    // nothing to set up
  }
  if (await pathExists(path.join(dest, 'setup.py'))) {
    await execFileAsync('python3', ['setup.py', dest], { cwd: dest, timeout: 60_000 });
    await rm(path.join(dest, 'setup.py'), { force: true });
  }
  return dest;
}

async function verify(taskDir: string): Promise<{ passed: boolean; output: string }> {
  if (!(await pathExists(path.join(taskDir, 'verify.sh')))) {
    return { passed: false, output: 'у задачи нет проверки' };
  }
  try {
    const { stdout, stderr } = await execFileAsync('sh', ['verify.sh'], {
      cwd: taskDir,
      timeout: 120_000,
      maxBuffer: 2 * 1024 * 1024,
    });
    return { passed: true, output: (stdout + stderr).trim().slice(-2000) };
  } catch (error) {
    const e = error as { stdout?: string; stderr?: string; message?: string };
    return { passed: false, output: `${e.stdout ?? ''}${e.stderr ?? ''}${e.message ?? ''}`.trim().slice(-2000) };
  }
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
  const sessionDir = path.join(root, '.sessions', `${task}-${mode}-${model}`);
  const session = await Session.create({ store: new FileSessionStore(sessionDir) });
  const price = AB_PRICES[model];
  const profile = createModeProfile({
    mode,
    transcriptPath: path.join(taskDir, 'transcript.json'),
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
      systemPrompt: mode === 'guided' ? GUIDED_SYSTEM_PROMPT : profile.systemPrompt,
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
    const result = await agent.run('Do the task in task.md. Reply without a tool call when you are done.', { signal });
    const checked = await verify(taskDir);
    const usage = {
      inputTokens: cumulative.inputTokens || result.usage.inputTokens || 0,
      outputTokens: cumulative.outputTokens || result.usage.outputTokens || 0,
    };
    const cost = estimateCost(usage, price);
    return {
      ...base,
      passed: dryRun ? true : checked.passed,
      turns: result.turns,
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      ...(cost !== undefined ? { costUsd: cost } : {}),
      elapsedMs: Date.now() - started,
      stopReason: result.stopReason,
      verifyOutput: checked.output,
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
  for (let repeat = 0; repeat < runs; repeat++) {
    for (const model of settings.models) {
      for (const mode of modes) {
        for (const task of tasks) {
          index += 1;
          if (signal.aborted) throw new Error('Эксперимент остановлен.');
          progress.runStart({ index, total, task, mode, model });
          const result = await runOne(
            settings,
            abDir,
            model,
            mode,
            task,
            path.join(workRoot, runId, String(repeat)),
            asSignal(signal),
          );
          results.push(result);
          progress.runEnd(result);
        }
      }
    }
  }
  const priced = settings.models.some((m) => AB_PRICES[m] !== undefined);
  progress.done({ results, costKnown: priced });
}

/** Minimal AbortSignal shape (kept narrow so tests can fake it). */
export interface AbSignal {
  readonly aborted: boolean;
  addEventListener?: (type: 'abort', listener: () => void, options?: { once?: boolean }) => void;
}

/** Writes a private copy of the run for debugging; nothing is committed. */
export async function saveAbRun(workRoot: string, results: AbResult[]): Promise<string> {
  const dir = path.join(workRoot, 'last-run');
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, 'results.json');
  await writeFile(file, JSON.stringify({ results }, null, 2));
  return file;
}

/** Used by tests: is this a fake (dry) run? */
export function isDryRun(): boolean {
  return Boolean(dryRun);
}
