import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { runShellCommand, shellInfo, shellPlan } from '../src/shell.js';

/**
 * The bash tool used to run commands through `child_process.exec`, which cannot
 * do `bash -lc` and cannot kill the process tree. On Windows that made every
 * freehand turn fail with cmd.exe noise until the turn budget ran out. These
 * tests pin the behaviour that replaced it.
 */

test('the shell is a real bash with -lc, so the model can use bash syntax', async () => {
  const info = await shellInfo();
  if (process.platform === 'win32') return; // Windows may legitimately be cmd.exe
  assert.equal(info.kind, 'bash');
  const plan = shellPlan(info, 'echo x');
  assert.deepEqual(plan.args.slice(0, 1), ['-lc']);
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
