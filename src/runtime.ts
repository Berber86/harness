/**
 * Process helpers that make the A/B tasks run on Windows as well as on macOS/Linux.
 *
 * The tasks are Python programs, but Windows has no `python3` on PATH and no
 * `sh` at all, so `execFile('python3', ...)` / `execFile('sh', ...)` turn the
 * whole experiment into one «Command failed» line. Everything that shells out
 * goes through this module instead.
 */
import { execFile } from 'node:child_process';
import { cp, mkdir, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

/**
 * Python on Windows writes to a pipe in the console code page (cp866/cp1251),
 * so `verify.py` output with «Ü» or «—» would reach us as mojibake and read as
 * a model failure. Force UTF-8 for every Python process we start.
 */
const PYTHON_ENV = { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' };

const isWindows = process.platform === 'win32';

/**
 * `python` first on Windows (that is what the official installer creates and
 * what people usually have), `python3` first elsewhere.
 */
const PYTHON_CANDIDATES = isWindows ? ['python', 'py', 'python3'] : ['python3', 'python'];

let cachedPython: string | undefined;
let pythonError: string | undefined;

export async function pythonExecutable(): Promise<string> {
  if (cachedPython) return cachedPython;
  if (pythonError) throw new Error(pythonError);

  const tried: string[] = [];
  for (const candidate of PYTHON_CANDIDATES) {
    try {
      const { stdout, stderr } = await execFileAsync(candidate, ['--version'], {
        timeout: 15_000,
        windowsHide: true,
        env: PYTHON_ENV,
      });
      const version = `${stdout}${stderr}`.trim();
      // Windows may have the Microsoft Store stub: it starts, but it is not Python.
      if (/^Python 3\.\d/i.test(version)) {
        cachedPython = candidate;
        return candidate;
      }
      tried.push(`${candidate} → «${version.slice(0, 40)}»`);
    } catch (error) {
      tried.push(`${candidate} → ${(error as Error).message.split('\n')[0]}`);
    }
  }

  pythonError =
    'Не найден Python 3. Установи его с python.org: при установке поставь галочку ' +
    '«Add python.exe to PATH», потом закрой и снова открой это окно. ' +
    `Что проверено: ${tried.join('; ')}`;
  throw new Error(pythonError);
}

/**
 * A short note appended to the system prompt of both A/B profiles, so the model
 * knows which shell it is actually driving. `execFile` uses cmd.exe on Windows,
 * and there is no `python3` there.
 */
/** Windows + Git Bash: real bash, but `python`, not `python3`. */
export const WINDOWS_BASH_NOTE =
  'Платформа: Windows, команды идут в Git Bash (настоящий bash). Синтаксис bash работает. ' +
  'Python называется python (не python3). Пути можно писать с прямыми слэшами.';

/** Windows without Git Bash: cmd.exe. Names what breaks, including bare `find`. */
export const WINDOWS_CMD_NOTE =
  'Платформа: Windows. Команды bash-инструмента выполняются через cmd.exe, а не bash: ' +
  'не используй heredoc (<<EOF), export, grep, ls, cat — вместо них dir, type, findstr, where. ' +
  'Python называется python (не python3). Файлы создавай и правь инструментами записи, а не через cat. ' +
  'Пути пиши с прямыми слэшами или экранируй. Команда `find` в cmd.exe без имени файла читает ввод — ' +
  'всегда передавай ей файл.';

export const POSIX_NOTE = 'Платформа: Linux/macOS (sh/bash). Python называется python3.';

export function modelPlatformNote(shell?: { kind: 'bash' | 'cmd'; label: string }): string {
  if (shell?.kind === 'bash') return isWindows ? WINDOWS_BASH_NOTE : POSIX_NOTE;
  if (isWindows) return WINDOWS_CMD_NOTE;
  return POSIX_NOTE;
}

export interface VerifyResult {
  passed: boolean;
  output: string;
}

async function exists(target: string): Promise<boolean> {
  try {
    await stat(target);
    return true;
  } catch {
    return false;
  }
}

async function runCheck(
  command: string,
  args: string[],
  cwd: string,
  timeoutMs: number,
): Promise<VerifyResult> {
  try {
    const { stdout, stderr } = await execFileAsync(command, args, {
      cwd,
      timeout: timeoutMs,
      maxBuffer: 2 * 1024 * 1024,
      windowsHide: true,
      env: PYTHON_ENV,
    });
    return { passed: true, output: (stdout + stderr).trim().slice(-2000) };
  } catch (error) {
    const failure = error as { stdout?: string; stderr?: string; message?: string; code?: number };
    // `Command failed: python3 verify.py` — шум для человека; само объяснение
    // обычно уже напечатано скриптом проверки в stdout/stderr.
    const details = `${failure.stdout ?? ''}${failure.stderr ?? ''}`.trim();
    const fallback = `проверка завершилась с кодом ${failure.code ?? '?'}`;
    return { passed: false, output: (details || fallback).slice(-2000) };
  }
}

/**
 * Runs the shipped check for one task. `verify.py` is preferred (works on every
 * OS); `verify.sh` is kept for older task folders.
 */
export async function verifyTask(taskDir: string): Promise<VerifyResult> {
  if (await exists(path.join(taskDir, 'verify.py'))) {
    try {
      const python = await pythonExecutable();
      return await runCheck(python, ['verify.py'], taskDir, 120_000);
    } catch (error) {
      return { passed: false, output: (error as Error).message };
    }
  }
  if (await exists(path.join(taskDir, 'verify.sh'))) {
    if (!isWindows) {
      return await runCheck('sh', ['verify.sh'], taskDir, 120_000);
    }
    return {
      passed: false,
      output: 'У задачи есть только verify.sh, а на Windows нет sh. Обнови папку задач (verify.py).',
    };
  }
  return { passed: false, output: 'У задачи нет проверки' };
}

/**
 * Copies one task into a fresh run folder and runs its `setup.py`, the way both
 * the browser experiment and the CLI do it. Returns the folder the model works in.
 */
export async function prepareTaskDir(sourceDir: string, destDir: string): Promise<string> {
  await mkdir(destDir, { recursive: true });
  for (const name of ['task.md', 'verify.py', 'verify.sh']) {
    try {
      await cp(path.join(sourceDir, name), path.join(destDir, name));
    } catch {
      // Missing files are fine: the run is recorded, it just cannot pass.
    }
  }
  try {
    await cp(path.join(sourceDir, 'setup.py'), path.join(destDir, 'setup.py'));
  } catch {
    return destDir; // nothing to set up
  }

  try {
    const python = await pythonExecutable();
    await execFileAsync(python, ['setup.py', destDir], {
      cwd: destDir,
      timeout: 60_000,
      windowsHide: true,
      env: PYTHON_ENV,
    });
  } catch (error) {
    const failure = error as { stdout?: string; stderr?: string; message?: string };
    const details = `${failure.stdout ?? ''}${failure.stderr ?? ''}${failure.message ?? ''}`.trim();
    throw new Error(`setup.py не отработал: ${details.slice(-600)}`);
  } finally {
    await rm(path.join(destDir, 'setup.py'), { force: true });
  }
  return destDir;
}
