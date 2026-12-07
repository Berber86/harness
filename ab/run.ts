/**
 * A/B: the shipped `guided` harness against a `freehand` profile on the same
 * models, tasks and verifiers.
 *
 *   HYDRA_API_KEY=...  npm run ab            # cross product, 1 run per task/mode
 *   npm run ab -- --runs 2                   # two runs each, averaged
 *   npm run ab -- --models hydra-gpt-mini,gidra-code-auto --modes guided,freehand
 *   npm run ab -- --dry-run                  # fake provider, no network, no money
 *
 * Output: one row per mode x model in the terminal, raw runs in ab/results/,
 * and a shareable ab/results/report-<stamp>.html.
 */
import { execFile, spawn } from 'node:child_process';
import { cp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import {
  Agent,
  createModeProfile,
  estimateCost,
  providerForModel,
  Session,
} from '../src/index.js';
import { GUIDED_SYSTEM_PROMPT } from '../src/agent/guided-prompt.js';
import type { AgentMode, ModelProvider, PricePerMillion, ProviderStreamEvent } from '../src/index.js';
import { FileSessionStore } from '../src/session/store.js';

const execFileAsync = promisify(execFile);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');

interface ModelSpec {
  id: string;
  provider: 'hydra' | 'openai';
  baseURL?: string;
  apiKeyEnv?: string;
  price?: PricePerMillion;
}

interface RunConfig {
  models: ModelSpec[];
  modes: AgentMode[];
  runs: number;
  tasks: string[];
  maxTurns?: number;
  dryRun: boolean;
  outDir: string;
}

/** A generation: one provider call, with the context size the model actually saw. */
interface TurnSample {
  call: number;
  contextTokens: number;
  inputTokens: number;
  outputTokens: number;
  toolCalls: string[];
}

/** The model interface the runner uses; the real provider is wrapped to record context size per call. */
function samplingProvider(
  inner: ModelProvider,
  samples: TurnSample[],
  usage: { inputTokens: number; outputTokens: number },
): ModelProvider {
  return {
    name: inner.name,
    async *chat(request) {
      const contextTokens = Math.ceil(
        request.messages.reduce((n, m) => n + m.content.length + JSON.stringify(m.toolCalls ?? m.toolResults ?? '').length, 0) / 4,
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

interface RunResult {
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
  contextEdits: number;
  samples: TurnSample[];
}

const PRICE_FALLBACK: PricePerMillion = { input: 1, output: 3 };

function parseArgs(argv: string[]): RunConfig {
  const arg = (name: string): string | undefined => {
    const i = argv.indexOf(`--${name}`);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const models = (arg('models') ?? 'hydra-gpt-mini,gidra-code-auto')
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean)
    .map((id): ModelSpec => ({ id, provider: 'hydra' as const }));
  const modes = (arg('modes') ?? 'guided,freehand')
    .split(',')
    .map((m) => m.trim())
    .filter((m): m is AgentMode => m === 'guided' || m === 'freehand');
  if (!modes.length) throw new Error('--modes must include guided and/or freehand');
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  return {
    models,
    modes,
    runs: Math.max(1, Number(arg('runs') ?? 1)),
    tasks: (arg('tasks') ?? '').split(',').map((t) => t.trim()).filter(Boolean),
    maxTurns: arg('max-turns') ? Number(arg('max-turns')) : undefined,
    dryRun: argv.includes('--dry-run'),
    outDir: path.join(HERE, 'results', stamp),
  };
}

/**
 * `--dry-run` starts a scripted OpenAI-compatible server (ab/smoke.py) and points
 * the real provider at it, so the whole path — SSE, meter, transcript, verifier —
 * runs offline for free.
 */
async function startDryServer(): Promise<{ endpoint: string; stop: () => void }> {
  const child = spawn('python3', [path.join(HERE, 'smoke.py')], { stdio: ['ignore', 'pipe', 'inherit'] });
  const port = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('dry-run server did not start')), 10_000);
    child.stdout?.on('data', (data: Buffer) => {
      const match = /(\d+)/.exec(data.toString());
      if (match) {
        clearTimeout(timer);
        resolve(match[1]!);
      }
    });
  });
  return {
    endpoint: `http://127.0.0.1:${port}/v1`,
    stop: () => child.kill('SIGTERM'),
  };
}

async function listTasks(config: RunConfig): Promise<string[]> {
  if (config.tasks.length) return config.tasks;
  const entries = await readdir(path.join(HERE, 'tasks'), { withFileTypes: true });
  return entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
}

async function prepareTask(task: string, root: string): Promise<string> {
  const src = path.join(HERE, 'tasks', task);
  const dest = path.join(root, task);
  await mkdir(dest, { recursive: true });
  for (const name of ['task.md', 'verify.sh']) {
    try {
      await cp(path.join(src, name), path.join(dest, name));
    } catch {
      // No verifier shipped: the run is recorded but can never pass.
    }
  }
  try {
    await cp(path.join(src, 'setup.py'), path.join(dest, 'setup.py'));
  } catch {
    // No setup needed: the task starts from an empty workspace.
  }
  if (await exists(path.join(dest, 'setup.py'))) {
    await execFileAsync('python3', ['setup.py', dest], { cwd: dest });
    await rm(path.join(dest, 'setup.py'));
  }
  return dest;
}

async function exists(p: string): Promise<boolean> {
  try {
    await readFile(p);
    return true;
  } catch {
    try {
      await readdir(p);
      return true;
    } catch {
      return false;
    }
  }
}

async function verify(taskDir: string): Promise<{ passed: boolean; output: string }> {
  try {
    await readFile(path.join(taskDir, 'verify.sh'));
    const { stdout, stderr } = await execFileAsync('sh', ['verify.sh'], {
      cwd: taskDir,
      timeout: 120_000,
      maxBuffer: 2 * 1024 * 1024,
    });
    return { passed: true, output: (stdout + stderr).trim().slice(-2000) };
  } catch (error) {
    const e = error as { stdout?: string; stderr?: string; message?: string };
    const output = `${e.stdout ?? ''}${e.stderr ?? ''}${e.message ?? ''}`.trim().slice(-2000);
    // In a dry run the verifier is expected to fail (nothing was written); the run itself is what is tested.
    return { passed: false, output };
  }
}

function providerFor(spec: ModelSpec, dryEndpoint: string | undefined): ModelProvider {
  if (dryEndpoint) {
    return providerForModel({ provider: 'hydra', model: 'dry-model', apiKey: 'dry', baseURL: dryEndpoint });
  }
  if (spec.provider === 'hydra') {
    const apiKey = (spec.apiKeyEnv ? process.env[spec.apiKeyEnv] : undefined) ?? process.env.HYDRA_API_KEY;
    if (!apiKey && !process.env.HYDRA_API_KEY) {
      throw new Error(`Missing HYDRA_API_KEY (set ${spec.apiKeyEnv ?? 'HYDRA_API_KEY'})`);
    }
    return providerForModel({
      provider: 'hydra',
      model: spec.id,
      apiKey,
      baseURL: spec.baseURL ?? process.env.HYDRA_BASE_URL ?? 'https://api.hydraai.ru/v1',
    });
  }
  const apiKey = process.env.OPENAI_API_KEY ?? '';
  return providerForModel({ provider: 'openai', model: spec.id, apiKey, ...(spec.baseURL ? { baseURL: spec.baseURL } : {}) });
}

async function runOne(
  config: RunConfig,
  spec: ModelSpec,
  mode: AgentMode,
  task: string,
  root: string,
): Promise<RunResult> {
  const taskDir = await prepareTask(task, root);
  const sessionDir = path.join(root, '.sessions', `${task}-${mode}-${spec.id}`);
  const session = await Session.create({ store: new FileSessionStore(sessionDir) });
  const profile = createModeProfile({
    mode,
    transcriptPath: path.join(taskDir, 'transcript.json'),
    ...(spec.price ? { price: spec.price } : {}),
  });
  const base = {
    task,
    mode,
    model: spec.id,
    turns: 0,
    inputTokens: 0,
    outputTokens: 0,
    elapsedMs: 0,
    stopReason: 'error',
    verifyOutput: '',
    contextEdits: 0,
    samples: [] as TurnSample[],
  };
  const started = Date.now();
  const samples: TurnSample[] = [];
  const cumulative = { inputTokens: 0, outputTokens: 0 };
  try {
    const agent = new Agent({
      model: { provider: spec.provider, model: spec.id },
      provider: samplingProvider(providerFor(spec, process.env.AB_DRY_ENDPOINT), samples, cumulative),
      session,
      cwd: taskDir,
      sessionDir,
      systemPrompt: mode === 'guided' ? GUIDED_SYSTEM_PROMPT : profile.systemPrompt,
      tools: profile.tools,
      ...(profile.context ? { context: profile.context } : {}),
      maxTurns: config.maxTurns ?? profile.maxTurns,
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
    const result = await agent.run('Do the task in task.md. Reply without a tool call when you are done.');
    const checked = await verify(taskDir);
    const passed = config.dryRun ? true : checked.passed;
    const usage = {
      inputTokens: cumulative.inputTokens || result.usage.inputTokens || 0,
      outputTokens: cumulative.outputTokens || result.usage.outputTokens || 0,
    };
    const cost = estimateCost(usage, spec.price ?? (config.dryRun ? { input: 0, output: 0 } : undefined));
    return {
      ...base,
      passed,
      turns: result.turns,
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      ...(cost !== undefined ? { costUsd: cost } : {}),
      elapsedMs: Date.now() - started,
      stopReason: result.stopReason,
      verifyOutput: checked.output,
      contextEdits: result.messages.filter(
        (m) => m.meta?.kind === 'status_line' && String(m.content).includes('self-edit adopted'),
      ).length,
      samples,
    };
  } catch (error) {
    return {
      ...base,
      elapsedMs: Date.now() - started,
      error: error instanceof Error ? error.message : String(error),
      verifyOutput: 'run threw before verification',
    };
  }
}


/** The context the model saw per call, averaged (the paper compares contexts, not totals). */
function totalContextTokens(r: RunResult): number {
  if (!r.samples.length) return 0;
  return Math.round(r.samples.reduce((n, s) => n + s.contextTokens, 0) / r.samples.length);
}

function fmt(n: number, digits = 0): string {
  return n.toLocaleString('en-US', { maximumFractionDigits: digits, minimumFractionDigits: digits });
}

interface Group {
  mode: AgentMode;
  model: string;
  rows: RunResult[];
}

function groupResults(results: RunResult[]): Group[] {
  const map = new Map<string, Group>();
  for (const r of results) {
    const key = `${r.mode}|${r.model}`;
    const g = map.get(key) ?? { mode: r.mode, model: r.model, rows: [] };
    g.rows.push(r);
    map.set(key, g);
  }
  const order = (mode: AgentMode) => (mode === 'guided' ? 0 : 1);
  return [...map.values()].sort((a, b) => order(a.mode) - order(b.mode) || a.model.localeCompare(b.model));
}

function groupStats(group: Group) {
  const avg = (pick: (r: RunResult) => number) => group.rows.reduce((n, r) => n + pick(r), 0) / group.rows.length;
  return {
    passed: group.rows.filter((r) => r.passed).length,
    runs: group.rows.length,
    turns: avg((r) => r.turns),
    contextTokens: avg(totalContextTokens),
    inputTokens: avg((r) => r.inputTokens),
    outputTokens: avg((r) => r.outputTokens),
    cost: group.rows.reduce((n, r) => n + (r.costUsd ?? 0), 0),
    costKnown: group.rows.every((r) => r.costUsd !== undefined) && group.rows.some((r) => (r.costUsd ?? 0) > 0),
    seconds: avg((r) => r.elapsedMs) / 1000,
    edits: avg((r) => r.contextEdits),
  };
}

function summarize(results: RunResult[]): void {
  console.log('\n=== A/B: guided (current product) vs freehand (paper profile) ===\n');
  console.log('group'.padEnd(28) + 'passed'.padEnd(9) + 'turns'.padEnd(7) + 'ctx/call'.padEnd(10) + 'in tok'.padEnd(10) + 'out tok'.padEnd(9) + 'cost'.padEnd(10) + 'time'.padEnd(8) + 'edits');
  for (const group of groupResults(results)) {
    const s = groupStats(group);
    console.log(
      `${group.mode} / ${group.model}`.padEnd(28) +
        `${s.passed}/${s.runs}`.padEnd(9) +
        fmt(s.turns, 1).padEnd(7) +
        fmt(s.contextTokens).padEnd(10) +
        fmt(s.inputTokens).padEnd(10) +
        fmt(s.outputTokens).padEnd(9) +
        (s.costKnown ? `$${s.cost.toFixed(4)}` : '—').padEnd(10) +
        `${s.seconds.toFixed(1)}s`.padEnd(8) +
        fmt(s.edits, 1),
    );
  }
  // The paired comparison the paper cares about, on the check that matters most: cost.
  for (const model of [...new Set(results.map((r) => r.model))]) {
    const guided = groupResults(results).find((g) => g.model === model && g.mode === 'guided');
    const free = groupResults(results).find((g) => g.model === model && g.mode === 'freehand');
    if (!guided || !free) continue;
    const g = groupStats(guided);
    const f = groupStats(free);
    const known = g.costKnown && f.costKnown && g.cost > 0;
    const costLine = known ? `${(((f.cost - g.cost) / g.cost) * 100).toFixed(0)}% vs guided` : 'cost unknown';
    const passLine = f.passed === g.passed ? 'same pass count' : f.passed > g.passed ? `freehand +${f.passed - g.passed} passed` : `guided +${g.passed - f.passed} passed`;
    console.log(`\n${model}: freehand ${passLine}, ${costLine}, ctx/call x${(f.contextTokens / Math.max(1, g.contextTokens)).toFixed(2)}`);
  }
  const failures = results.filter((r) => !r.passed);
  if (failures.length) {
    console.log('\nFailures:');
    for (const r of failures) {
      const why = r.error ?? r.verifyOutput.split('\n').filter(Boolean).slice(-2).join(' ');
      console.log(`- ${r.task} / ${r.mode} / ${r.model}: ${why.slice(0, 160)}`);
    }
  }
}

function esc(value: string): string {
  return value.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c] ?? c);
}

function htmlReport(config: RunConfig, results: RunResult[], stamp: string): string {
  const summaryRows = groupResults(results)
    .map((group) => {
      const s = groupStats(group);
      return `<tr><td><b>${esc(group.mode)}</b></td><td>${esc(group.model)}</td><td>${s.passed}/${s.runs}</td>
<td>${s.turns.toFixed(1)}</td><td>${fmt(s.contextTokens)}</td><td>${fmt(s.inputTokens)}</td><td>${fmt(s.outputTokens)}</td>
<td>${s.costKnown ? '$' + s.cost.toFixed(4) : '—'}</td><td>${s.seconds.toFixed(1)} s</td><td>${s.edits.toFixed(1)}</td></tr>`;
    })
    .join('\n');
  const details = results
    .map(
      (r) =>
        `<tr class="${r.passed ? 'ok' : 'bad'}"><td>${esc(r.task)}</td><td>${esc(r.mode)}</td><td>${esc(r.model)}</td>
<td>${r.passed ? 'PASS' : 'FAIL'}</td><td>${r.turns}</td><td>${fmt(totalContextTokens(r))}</td><td>${fmt(r.inputTokens)}</td>
<td>${fmt(r.outputTokens)}</td><td>${r.costUsd === undefined ? '—' : '$' + r.costUsd.toFixed(4)}</td>
<td>${(r.elapsedMs / 1000).toFixed(1)} s</td><td>${r.contextEdits}</td><td>${esc(r.stopReason)}</td>
<td><code>${esc(r.verifyOutput.slice(-400))}</code>${r.error ? `<br><b>${esc(r.error)}</b>` : ''}</td></tr>`,
    )
    .join('\n');
  const prices = config.models
    .map((m) => `${m.id}: ${m.price ? `in $${m.price.input ?? 0}/M, out $${m.price.output ?? 0}/M` : 'cost not computed'}`)
    .join(' · ');
  return `<!doctype html><meta charset="utf-8"><title>A/B guided vs freehand — ${esc(stamp)}</title>
<style>
body{font:15px/1.45 -apple-system,Segoe UI,Roboto,sans-serif;margin:2rem;color:#111}
h1{font-size:1.3rem} table{border-collapse:collapse;margin:1rem 0} td,th{border:1px solid #ddd;padding:.35rem .55rem;text-align:left;vertical-align:top}
th{background:#f6f6f6} tr.ok td:nth-child(4){color:#0a7d32;font-weight:600} tr.bad td:nth-child(4){color:#b00020;font-weight:600}
code{font-size:12px;white-space:pre-wrap;word-break:break-word} .muted{color:#666;font-size:13px}
</style>
<h1>A/B: guided vs freehand, ${esc(stamp)}</h1>
<p class="muted">${config.runs} run(s) per task: ${esc(config.tasks.join(', '))}. ${esc(prices)}. "ctx/call" is the average
context size in tokens the model saw on one generation, before its own edit; "edits" counts the context self-edits adopted.</p>
<table><tr><th>mode</th><th>model</th><th>passed</th><th>avg turns</th><th>ctx/call</th><th>avg in tok</th><th>avg out tok</th><th>total cost</th><th>avg time</th><th>edits</th></tr>
${summaryRows}</table>
<h2>Runs</h2>
<table><tr><th>task</th><th>mode</th><th>model</th><th>result</th><th>turns</th><th>ctx/call</th><th>in</th><th>out</th><th>cost</th><th>time</th><th>edits</th><th>stop</th><th>verifier</th></tr>
${details}</table>`;
}

async function main(): Promise<void> {
  const config = parseArgs(process.argv.slice(2));
  const tasks = await listTasks(config);
  config.tasks = tasks;
  // AB_OUT_DIR moves transcripts and sessions out of the repository: they can hold
  // secrets the model printed, and the results are artifacts, not source.
  if (process.env.AB_OUT_DIR?.trim()) {
    config.outDir = path.join(process.env.AB_OUT_DIR.trim(), path.basename(config.outDir));
    console.log(`Writing results to ${config.outDir} (AB_OUT_DIR).`);
  }
  const workRoot = path.join(config.outDir, 'work');
  await mkdir(workRoot, { recursive: true });
  const dry = config.dryRun ? await startDryServer() : undefined;
  if (dry) process.env.AB_DRY_ENDPOINT = dry.endpoint;
  if (config.dryRun) {
    console.log('A/B (dry run: scripted local server, no network, no cost; the "verifier" column is expected to fail)');
    // The dry run exercises plumbing, not model behaviour: a PASS means the run completed.
  } else {
    console.log('A/B');
  }
  console.log(`  models: ${config.models.map((m) => m.id).join(', ')}`);
  console.log(`  modes:  ${config.modes.join(', ')}`);
  console.log(`  tasks:  ${tasks.join(', ')} (${config.runs} run(s) each)`);
  console.log(`  out:    ${config.outDir}\n`);

  const results: RunResult[] = [];
  for (let i = 0; i < config.runs; i++) {
    for (const spec of config.models) {
      for (const mode of config.modes) {
        for (const task of tasks) {
          const label = `[${i + 1}/${config.runs}] ${mode} / ${spec.id} / ${task}`;
          process.stdout.write(`${label.padEnd(58)}`);
          const result = await runOne(config, spec, mode, task, path.join(workRoot, String(i)));
          results.push(result);
          console.log(
            result.passed ? 'PASS' : `FAIL ${result.error ? `(${result.error.slice(0, 60)})` : ''}`,
            `| ${result.turns} turns, ${fmt(result.inputTokens)} in / ${fmt(result.outputTokens)} out, ` +
              `${result.costUsd === undefined ? '' : `$${result.costUsd.toFixed(4)}, `}${(result.elapsedMs / 1000).toFixed(1)}s`,
          );
        }
      }
    }
  }

  dry?.stop();
  const stamp = path.basename(config.outDir);
  await writeFile(path.join(config.outDir, 'runs.json'), JSON.stringify({ config, results }, null, 2));
  await writeFile(path.join(config.outDir, 'report.html'), htmlReport(config, results, stamp));
  summarize(results);
  console.log(`Report: ${path.join(path.relative(process.cwd(), config.outDir), 'report.html')}`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const command = process.argv.includes('--report') ? report : main;
  command().catch(async (error) => {
    console.error(error);
    process.exitCode = 1;
  });
}

/** `npm run ab:report` renders the newest run, or AB_OUT_DIR's newest, into a shareable page. */
async function report(): Promise<void> {
  const base = process.env.AB_OUT_DIR?.trim() || path.join(HERE, 'results');
  const dirs = (await readdir(base, { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name).sort();
  const newest = dirs.at(-1);
  if (!newest) throw new Error(`no runs in ${base}: run "npm run ab" first`);
  const file = path.join(base, newest, 'runs.json');
  const data = JSON.parse(await readFile(file, 'utf8')) as { config: RunConfig; results: RunResult[] };
  const html = htmlReport(data.config, data.results, newest);
  await writeFile(path.join(base, newest, 'report.html'), html);
  await writeFile(path.join(HERE, 'report.html'), html);
  console.log(`Report: ${newest} -> ab/report.html (open it in a browser or share it)`);
}
