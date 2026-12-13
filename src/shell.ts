/**
 * One place that decides which shell a `bash`-named tool really runs, and runs it.
 *
 * On macOS/Linux this is `bash -lc`, which is what the article's freehand profile
 * assumes. On Windows there is no bash by default and Node's `shell: true` means
 * `cmd.exe`. That difference used to be invisible to the model: it kept writing
 * bash (`<<EOF`, `$VAR`, `python3`) into cmd.exe, collected «`'chcp' is not
 * recognized`» every turn and burned its whole turn budget (60–100 turns, 50k
 * input tokens, 0/5 solved). Now the tool reports its real shell, prefers Git Bash
 * when it is installed, and the experiment records which shell was used.
 */
import { spawn } from 'node:child_process';
import { access } from 'node:fs/promises';

const isWindows = process.platform === 'win32';

export type ShellKind = 'bash' | 'cmd';

export interface ShellInfo {
  kind: ShellKind;
  /** Absolute path to the executable, or `ComSpec` for cmd.exe. */
  file: string;
  /** Human name for logs and the results table. */
  label: string;
  /** Short note for the model, so it does not write bash into cmd.exe. */
  modelNote: string;
}

async function exists(target: string): Promise<boolean> {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
}

async function findGitBash(): Promise<string | undefined> {
  if (!isWindows) return undefined;
  const roots = [process.env.ProgramW6432, process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA];
  for (const root of roots) {
    if (!root) continue;
    for (const candidate of ['Git/bin/bash.exe', 'Programs/Git/bin/bash.exe']) {
      const full = `${root}\\${candidate.replace(/\//g, '\\')}`;
      if (await exists(full)) return full;
    }
  }
  return undefined;
}

let cached: Promise<ShellInfo> | undefined;

export function shellInfo(): Promise<ShellInfo> {
  if (!cached) {
    cached = (async (): Promise<ShellInfo> => {
      if (!isWindows) {
        const bash = (await exists('/bin/bash')) ? '/bin/bash' : '/bin/sh';
        return {
          kind: 'bash',
          file: bash,
          label: bash,
          modelNote: `Shell: ${bash} (bash). Bash syntax works; Python is \`python3\`.`,
        };
      }
      const gitBash = await findGitBash();
      if (gitBash) {
        return {
          kind: 'bash',
          file: gitBash,
          label: 'Git Bash',
          modelNote:
            'Shell: Git Bash on Windows (a real bash). Bash syntax works, but Python is `python`, ' +
            'not `python3`, and Windows paths may use backslashes.',
        };
      }
      return {
        kind: 'cmd',
        file: process.env.ComSpec ?? 'cmd.exe',
        label: 'cmd.exe',
        modelNote:
          'Shell: cmd.exe on Windows — NOT bash. No heredoc (<<EOF), no `export`, no `grep/ls/cat/which`; ' +
          'use `dir`, `type`, `findstr`, `where`. Python is `python`. Write files with the write/edit tools, ' +
          'not with shell redirection. `find` here is C:\\Windows\\System32\\find.exe, not GNU find: ' +
          'without a file argument it waits for input and hangs — always pass a file.',
      };
    })();
  }
  return cached;
}

/** Only for tests: forget the cached shell after touching the environment. */
export function resetShellCache(): void {
  cached = undefined;
}

export interface ShellPlan {
  file: string;
  args: string[];
}

/** How to run one already-quoted-free command string in this shell. */
export function shellPlan(info: ShellInfo, command: string): ShellPlan {
  if (info.kind === 'bash') {
    // ВАЖНО: не `-lc`. `-l` читает login-профиль, а `/etc/profile` в Git Bash
    // (и обычный `~/.bash_profile` с `cd $HOME`) меняет рабочий каталог на
    // домашний. Модель писала `hist.py` — файл попадал в C:\Users\...,
    // проверка его не находила, и задача считалась проваленной. PATH нужен, но
    // профиль — нет: `-c` с явным `cd` в каталог задачи.
    return { file: info.file, args: ['-c', command] };
  }
  return { file: info.file, args: ['/d', '/s', '/c', command] };
}

export interface ShellRunOptions {
  cwd: string;
  timeoutMs: number;
  maxOutputBytes: number;
  signal?: AbortSignal;
  /** Extra environment for this command (tests, mostly). */
  env?: Record<string, string>;
}

export interface ShellRunResult {
  stdout: string;
  stderr: string;
  /** Exit code, or null when the process was killed by a signal. */
  code: number | null;
  timedOut: boolean;
  aborted: boolean;
  /** Output was cut at `maxOutputBytes`. */
  overflow: boolean;
}

/**
 * PIDs of command processes that are still running. The tool itself is short,
 * but a command can leave children behind (`find /` in the background, `python
 * server.py &`), and on Windows a child of cmd.exe is not killed when cmd.exe
 * exits. The registry lets «Стоп» and shutdown take those leftovers down too.
 */
const livePids = new Set<number>();

/** Kill every command tree we started that is still alive. Used on stop/shutdown. */
export function killAllShells(): void {
  for (const pid of livePids) killTree(pid);
  livePids.clear();
}

/** Only for tests and for the shutdown path. */
export function liveShellCount(): number {
  return livePids.size;
}

function killTree(pid: number | undefined): void {
  if (!pid) return;
  if (isWindows) {
    // `child.kill()` only kills cmd.exe; the Python it started would survive.
    spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).on('error', () => undefined);
    return;
  }
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    // Already gone, or the process group was never created.
  }
}

/**
 * Runs one command and returns its output. Unlike `child_process.exec` this can
 * use `bash -lc` (exec always passes `-c`) and can kill the whole process tree.
 */
export async function runShellCommand(command: string, options: ShellRunOptions): Promise<ShellRunResult> {
  const info = await shellInfo();
  const plan = shellPlan(info, command);

  return new Promise<ShellRunResult>((resolve, reject) => {
    const child = spawn(plan.file, plan.args, {
      cwd: options.cwd,
      windowsHide: true,
      // A new process group lets us kill grandchildren on POSIX.
      detached: !isWindows,
      // UTF-8 for whatever the shell starts: on Windows `python` otherwise
      // prints in cp866 and a Cyrillic task error becomes mojibake.
      env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1', ...options.env },
      // Closed stdin, not an open pipe: a bare `find` / `cat` waits for input
      // forever and burns a 10 s timeout per model turn (on Windows `find` with
      // no files reads stdin). With stdin closed it exits at once.
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    if (child.pid) livePids.add(child.pid);

    let stdout = '';
    let stderr = '';
    let overflow = false;
    let timedOut = false;
    let aborted = false;
    let settled = false;

    const finish = (code: number | null, killReason?: 'timeout' | 'abort' | 'overflow') => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      // A command that ended normally may still have left a background job
      // (`sleep 30 &`, `start /b …`). Kill the whole tree either way: nothing
      // the tool started should outlive the tool call.
      killTree(child.pid);
      if (child.pid) livePids.delete(child.pid);
      resolve({ stdout, stderr, code, timedOut, aborted, overflow });
    };

    const append = (target: 'stdout' | 'stderr', chunk: Buffer) => {
      if (overflow) return;
      const text = chunk.toString('utf8');
      const room = options.maxOutputBytes - (stdout.length + stderr.length);
      // Режем по месту: держать в памяти 50 МБ ради 12 КБ вывода незачем.
      if (text.length >= room) {
        const cut = text.slice(0, Math.max(0, room));
        if (target === 'stdout') stdout += cut;
        else stderr += cut;
        overflow = true;
        finish(null, 'overflow');
        return;
      }
      if (target === 'stdout') stdout += text;
      else stderr += text;
    };

    child.stdout?.on('data', (chunk: Buffer) => append('stdout', chunk));
    child.stderr?.on('data', (chunk: Buffer) => append('stderr', chunk));

    const timer = setTimeout(() => {
      timedOut = true;
      finish(null, 'timeout');
    }, Math.max(1_000, options.timeoutMs));

    const onAbort = () => {
      aborted = true;
      finish(null, 'abort');
    };
    options.signal?.addEventListener('abort', onAbort, { once: true });
    if (options.signal?.aborted) onAbort();

    child.on('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      if (child.pid) livePids.delete(child.pid);
      reject(error);
    });
    child.on('close', (code) => finish(code));
  });
}
