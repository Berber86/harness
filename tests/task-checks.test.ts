import assert from 'node:assert/strict';
import { appendFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { prepareTaskDir, pythonExecutable, verifyTask } from '../src/runtime.js';

/**
 * The five shipped tasks are graded by `verify.py`, which replaced the old
 * `verify.sh`: Windows has no `sh`, and `python3` is not on PATH there either.
 * These tests keep the checks honest — a correct solution must pass and a
 * wrong one must fail, on every platform.
 */

const SOLUTIONS: Record<string, { file: string; code: string }> = {
  reorder: {
    file: 'linked_list.py',
    code: `
import re


def reorder_log_lines(lines):
    return list(reversed(lines))


def helper_kept() -> int:
    return 1
`,
  },
  median: {
    file: 'solution.py',
    code: `

def median(values):
    if not values:
        return None
    data = sorted(values)
    middle = len(data) // 2
    if len(data) % 2:
        return data[middle]
    return (data[middle - 1] + data[middle]) / 2
`,
  },
  lcg: {
    file: 'lib.py',
    code: `

def lcg(seed, count):
    state = seed
    out = []
    for _ in range(count):
        state = (1664525 * state + 1013904223) % 2**32
        out.append(state / 2**32)
    return out
`,
  },
  slugify: {
    file: 'txt2slug.py',
    code: `

def slugify(text):
    import unicodedata

    ascii_text = unicodedata.normalize("NFKD", text).encode("ascii", "ignore").decode("ascii")
    out = []
    dash = False
    for ch in ascii_text.lower():
        if ch.isalnum():
            out.append(ch)
            dash = False
        elif not dash:
            out.append("-")
            dash = True
    return "".join(out).strip("-")
`,
  },
  histogram: {
    file: 'hist.py',
    code: `import json
from pathlib import Path

values = [int(x) for x in Path("data.txt").read_text().split()]
hist = [0] * 10
for value in values:
    hist[value // 20] += 1
print(json.dumps({"count": len(values), "distinct": len(set(values)), "min": min(values), "max": max(values), "hist": hist}))
`,
  },
};

const tasksDir = path.resolve('ab', 'tasks');

test('python 3 is available for the task checks', async () => {
  const python = await pythonExecutable();
  assert.ok(python.length > 0);
});

for (const [task, solution] of Object.entries(SOLUTIONS)) {
  test(`${task}: a correct solution passes and a wrong one fails`, async () => {
    const root = await mkdtemp(path.join(tmpdir(), `harness-check-${task}-`));
    try {
      const dir = await prepareTaskDir(path.join(tasksDir, task), path.join(root, task));

      const target = path.join(dir, solution.file);
      const base = await readFile(target, 'utf8').catch(() => '');
      await writeFile(target, base + solution.code, 'utf8');
      const good = await verifyTask(dir);
      assert.equal(good.passed, true, good.output);

      // Теперь ломаем решение: проверка обязана это заметить.
      const broken: Record<string, string> = {
        reorder: 'def reorder_log_lines(lines):\n    return lines\n',
        median: 'def median(values):\n    return 0\n',
        lcg: 'def lcg(seed, count):\n    return [0.0] * count\n',
        slugify: 'def slugify(text):\n    return text\n',
        histogram: 'print("{ }")\n',
      };
      if (task === 'reorder' || task === 'histogram') {
        await writeFile(target, broken[task]!, 'utf8');
      } else {
        await appendFile(target, `\n\n${broken[task]!}`, 'utf8');
      }
      const bad = await verifyTask(dir);
      assert.equal(bad.passed, false, `плохое решение прошло проверку: ${bad.output}`);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
}
