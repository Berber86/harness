import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { listAbTasks, runAbMatrix } from '../src/server/ab.js';
import type { AbResult } from '../src/server/ab.js';
import { AB_TASK_TITLES } from '../src/server/ab.js';

async function fakeTaskDir(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), 'harness-ab-'));
  const tasks = path.join(root, 'tasks');
  for (const name of ['alpha', 'beta']) {
    await mkdir(path.join(tasks, name), { recursive: true });
    await writeFile(path.join(tasks, name, 'task.md'), 'do it\n');
    // A verifier that always fails: a run without a working provider must not pass.
    await writeFile(path.join(tasks, name, 'verify.sh'), 'exit 1\n');
  }
  return root;
}

test('listAbTasks returns ids plus human titles', async () => {
  const abDir = await fakeTaskDir();
  try {
    const tasks = await listAbTasks(abDir);
    assert.deepEqual(tasks.map((t) => t.id), ['alpha', 'beta']);
    assert.ok(Object.keys(AB_TASK_TITLES).length >= 5);
  } finally {
    await rm(abDir, { recursive: true, force: true });
  }
});

test('runAbMatrix reports every run and both modes, and respects cancellation', async () => {
  const abDir = await fakeTaskDir();
  const workRoot = path.join(abDir, 'work');
  try {
    const started: number[] = [];
    const runs: AbResult[] = [];
    let done: { results: AbResult[]; costKnown: boolean } | undefined;
    await runAbMatrix({
      settings: { apiKey: 'test', models: ['m1'], tasks: ['alpha'], runs: 1 },
      abDir,
      workRoot,
      signal: { aborted: false },
      progress: {
        start: ({ total }) => started.push(total),
        runStart: () => undefined,
        runEnd: (result) => runs.push(result),
        done: (result) => (done = result),
        error: () => undefined,
      },
    });
    assert.deepEqual(started, [2]); // one task x one model x two modes
    assert.equal(runs.length, 2);
    assert.deepEqual(runs.map((r) => r.mode).sort(), ['freehand', 'guided']);
    assert.equal(done?.results.length, 2);
    // A missing key must surface as a recorded failure, never as an exception here.
    assert.ok(runs.every((r) => !r.passed));
  } finally {
    await rm(abDir, { recursive: true, force: true });
  }
});

test('runAbMatrix throws when the signal is already aborted', async () => {
  const abDir = await fakeTaskDir();
  try {
    await assert.rejects(
      runAbMatrix({
        settings: { apiKey: 'test', models: ['m1'], tasks: ['alpha'], runs: 1 },
        abDir,
        workRoot: path.join(abDir, 'work'),
        signal: { aborted: true },
        progress: {
          start: () => undefined,
          runStart: () => undefined,
          runEnd: () => undefined,
          done: () => undefined,
          error: () => undefined,
        },
      }),
      /остановлен/i,
    );
  } finally {
    await rm(abDir, { recursive: true, force: true });
  }
});

test('a stopped matrix still reports the runs it finished (nothing is lost)', async () => {
  const abDir = await fakeTaskDir();
  const workRoot = path.join(abDir, 'work');
  try {
    const checkpoints: number[] = [];
    let cancelled: (() => void) | undefined;
    const signal = {
      aborted: false,
      addEventListener: (_type: 'abort', listener: () => void) => {
        cancelled = listener;
      },
    };
    let finished = 0;
    await assert.rejects(
      runAbMatrix({
        settings: { apiKey: 'test', models: ['m1'], tasks: ['alpha'], runs: 1 },
        abDir,
        workRoot,
        signal,
        progress: {
          start: () => undefined,
          runStart: () => undefined,
          runEnd: () => {
            finished += 1;
            if (finished === 1) {
              signal.aborted = true;
              cancelled?.();
            }
          },
          done: () => undefined,
          error: () => undefined,
          checkpoint: (results) => checkpoints.push(results.length),
        },
      }),
      /остановлен/i,
    );
    // Первый прогон попал в копилку; на отмене та же копилка сохраняется ещё раз.
    assert.deepEqual(checkpoints, [1, 1]);
  } finally {
    await rm(abDir, { recursive: true, force: true });
  }
});


test('проверка окружения говорит «нет bash» и «нет Python», а не молчит', async () => {
  const { checkExperimentEnv } = await import('../src/server/ab.js');
  const abDir = path.resolve('ab');

  const withCmd = await checkExperimentEnv(abDir, { kind: 'cmd', label: 'cmd.exe' });
  assert.equal(withCmd.ok, false);
  assert.ok(
    withCmd.problems.some((p) => /Нет bash/.test(p)),
    'на cmd.exe человек должен увидеть, что сравнение будет нечестным',
  );
  assert.ok(withCmd.hints.some((h) => /Git for Windows/.test(h)), 'и что поставить');
  assert.equal(withCmd.tasks.total, 5);
  assert.deepEqual(withCmd.tasks.missingTasks, []);

  const withBash = await checkExperimentEnv(abDir, { kind: 'bash', label: '/bin/bash' });
  assert.ok(
    !withBash.problems.some((p) => /Нет bash/.test(p)),
    'с настоящим bash этой проблемы быть не должно',
  );
});

test('пробный прогон идёт без ключа, без сети и помечает результаты как dry', async () => {
  const abDir = await fakeTaskDir();
  try {
    const results: import('../src/server/ab.js').AbResult[] = [];
    let done: { results: import('../src/server/ab.js').AbResult[]; costKnown: boolean } | undefined;
    await runAbMatrix({
      settings: { apiKey: '', models: ['пробная'], tasks: ['alpha'], runs: 1, dry: true },
      abDir,
      workRoot: path.join(abDir, 'work'),
      signal: { aborted: false },
      progress: {
        start: () => undefined,
        runStart: () => undefined,
        runEnd: (r) => results.push(r),
        done: (r) => (done = r),
        error: () => undefined,
      },
    });
    assert.equal(results.length, 2, 'guided и freehand — по одному прогону');
    assert.ok(results.every((r) => r.dry === true), 'результаты должны быть помечены как пробные');
    assert.ok(results.every((r) => (r.toolCalls ?? 0) >= 1), 'фальшивая модель должна вызвать инструмент');
    assert.ok(done, 'done должен прийти');
  } finally {
    await rm(abDir, { recursive: true, force: true });
  }
});

test('ошибка провайдера попадает в результат, а не превращается в «0 вызовов»', async () => {
  // Реальный случай: HydraAI отказал по 400 «tools not supported», а эксперимент
  // показал «модель не умеет tool calling» — причина терялась в runOne.
  const server = http.createServer((_req, res) => {
    res.writeHead(400, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'tools is not supported by this model' } }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as AddressInfo).port;
  const abDir = await fakeTaskDir();
  try {
    const results: AbResult[] = [];
    await runAbMatrix({
      settings: { apiKey: 'k', models: ['m1'], tasks: ['alpha'], runs: 1, baseURL: `http://127.0.0.1:${port}/v1` },
      abDir,
      workRoot: path.join(abDir, 'work'),
      signal: { aborted: false },
      progress: {
        start: () => undefined,
        runStart: () => undefined,
        runEnd: (r) => results.push(r),
        done: () => undefined,
        error: () => undefined,
      },
    });
    assert.equal(results.length, 2);
    for (const r of results) {
      assert.equal(r.stopReason, 'error', 'отказ API — это упавший прогон');
      assert.match(String(r.error), /tools is not supported/, 'причина обязана дойти до результата');
    }
  } finally {
    server.close();
    await rm(abDir, { recursive: true, force: true });
  }
});
