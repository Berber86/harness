import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  killAllShells,
  liveShellCount,
  runShellCommand,
  shellInfo,
  shellPlan,
} from '../src/shell.js';

/**
 * The bash tool used to run commands through `child_process.exec`, which cannot
 * do `bash -lc` and cannot kill the process tree. On Windows that made every
 * freehand turn fail with cmd.exe noise until the turn budget ran out. These
 * tests pin the behaviour that replaced it.
 */

test('bash runs with -c and never reads a login profile', async () => {
  const info = await shellInfo();
  if (process.platform === 'win32') return; // Windows may legitimately be cmd.exe
  assert.equal(info.kind, 'bash');
  const plan = shellPlan(info, 'echo x');
  // `-lc` читает login-профиль, а он делает `cd $HOME`: модель писала файл
  // в домашний каталог, проверка задачи его не находила («нет файла hist.py»).
  assert.deepEqual(plan.args.slice(0, 1), ['-c']);
});

test('the working directory survives the shell start-up', async () => {
  // Профиль с `cd $HOME` не должен уводить команду из каталога задачи.
  const dir = await mkdtemp(path.join(tmpdir(), 'harness-cwd-'));
  const home = await mkdtemp(path.join(tmpdir(), 'harness-home-'));
  try {
    await writeFile(path.join(home, '.bash_profile'), 'cd "$HOME"\n');
    const result = await runShellCommand('pwd', { cwd: dir, timeoutMs: 10_000, maxOutputBytes: 1_000, env: { HOME: home } });
    assert.equal(result.stdout.trim().toLowerCase(), dir.toLowerCase());
  } finally {
    await rm(dir, { recursive: true, force: true });
    await rm(home, { recursive: true, force: true });
  }
});

test('runs a command and returns stdout, stderr and the exit code', async () => {
  const ok = await runShellCommand('printf "out"; printf "err" >&2', {
    cwd: tmpdir(),
    timeoutMs: 10_000,
    maxOutputBytes: 10_000,
  });
  assert.equal(ok.stdout, 'out');
  assert.equal(ok.stderr, 'err');
  assert.equal(ok.code, 0);
  assert.equal(ok.timedOut, false);

  const bad = await runShellCommand('exit 7', { cwd: tmpdir(), timeoutMs: 10_000, maxOutputBytes: 10_000 });
  assert.equal(bad.code, 7);
});

test('a timeout kills the whole process tree, not just the shell', async () => {
  const started = Date.now();
  const result = await runShellCommand('sleep 30 & sleep 30; echo never', {
    cwd: tmpdir(),
    timeoutMs: 1_200,
    maxOutputBytes: 10_000,
  });
  assert.equal(result.timedOut, true);
  assert.ok(Date.now() - started < 10_000, 'timeout must fire quickly');
  assert.equal(result.stdout, '');
});

test('abort stops a running command', async () => {
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 200);
  const result = await runShellCommand('sleep 30', {
    cwd: tmpdir(),
    timeoutMs: 20_000,
    maxOutputBytes: 10_000,
    signal: controller.signal,
  });
  assert.equal(result.aborted, true);
});

test('output is truncated at the limit instead of filling memory', async () => {
  const result = await runShellCommand('head -c 200000 /dev/zero | tr "\\0" a', {
    cwd: tmpdir(),
    timeoutMs: 20_000,
    maxOutputBytes: 500,
  });
  assert.equal(result.overflow, true);
  assert.ok(result.stdout.length + result.stderr.length <= 500);
});

test('the tool runs in the workspace and sees the files there', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'harness-shell-'));
  try {
    const result = await runShellCommand('pwd', { cwd: dir, timeoutMs: 10_000, maxOutputBytes: 10_000 });
    assert.equal(result.stdout.trim().replace(/\\/g, '/').toLowerCase(), dir.replace(/\\/g, '/').toLowerCase());
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a background job does not outlive the command that started it', async () => {
  // Windows: child of cmd.exe survives cmd.exe, so a `start /b` or a stray
  // `python server.py &` kept running after the tool returned (8-10 `find`
  // processes at 10% CPU in a real run). POSIX: `sleep 30 &`.
  const result = await runShellCommand('sleep 30 >/dev/null 2>&1 & echo "pid=$!"', {
    cwd: tmpdir(),
    timeoutMs: 10_000,
    maxOutputBytes: 1_000,
  });
  assert.equal(result.code, 0);
  const pid = Number((result.stdout.match(/pid=(\d+)/) ?? [])[1]);
  assert.ok(Number.isFinite(pid) && pid > 0, `no pid in ${result.stdout}`);
  await new Promise((resolve) => setTimeout(resolve, 300));
  let alive = true;
  try {
    process.kill(pid, 0);
  } catch {
    alive = false;
  }
  if (alive) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // ignore
    }
  }
  assert.equal(alive, false, `background process ${pid} survived its tool call`);
});

test('stdin is closed, so a command that reads it does not hang', async () => {
  // `find` with no files (Windows) and `cat` (any OS) read stdin. With an open
  // pipe they waited for the full timeout, then the next model turn repeated it.
  const started = Date.now();
  const result = await runShellCommand('cat', { cwd: tmpdir(), timeoutMs: 9_000, maxOutputBytes: 1_000 });
  assert.equal(result.timedOut, false);
  assert.equal(result.code, 0);
  assert.ok(Date.now() - started < 5_000, 'cat must not wait for a timeout');
});

test('killAllShells stops whatever is still running', async () => {
  const pending = runShellCommand('sleep 30', { cwd: tmpdir(), timeoutMs: 20_000, maxOutputBytes: 1_000 });
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(liveShellCount(), 1);
  killAllShells();
  const result = await pending;
  assert.equal(result.aborted, false);
  assert.equal(result.code, null);
  assert.equal(liveShellCount(), 0);
});
