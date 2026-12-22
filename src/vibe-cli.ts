import { execFile, spawn } from 'node:child_process';
import { closeSync, writeSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import type { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

export const VIBE_VERSION_RANGE = '>=3.2.5 <3.3.0';
const runVersion = promisify(execFile);

// Archon v0.20.2 gives the plugin 10 seconds to finish cancellation.
const STOP_GRACE_MS = 8_000;
const MAX_ENTRY_CHARS = 4 * 1024 * 1024;

type CliCheck = { executable: string; version: string } | { problem: string };

export async function inspectVibe(
  env: NodeJS.ProcessEnv,
  cwd: string,
  signal?: AbortSignal,
): Promise<CliCheck> {
  const override = env.VIBE_BIN_PATH;
  if (override !== undefined && !isAbsolute(override)) {
    return { problem: 'VIBE_BIN_PATH must be an absolute path to the Vibe executable.' };
  }
  const executable = override ?? Bun.which('vibe', { PATH: env.PATH ?? '', cwd });
  if (!executable) return { problem: 'Vibe was not found on PATH.' };

  try {
    const { stdout } = await runVersion(executable, ['--version'], {
      env, cwd, signal, timeout: 3_000, killSignal: 'SIGKILL', maxBuffer: 4_096,
    });
    const version = /^vibe (\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]+)?)$/.exec(stdout.trim())?.[1];
    if (version && Bun.semver.satisfies(version, VIBE_VERSION_RANGE)) {
      return { executable, version };
    }
    const installed = version ? ` ${version}` : '';
    return { problem: `Unsupported Vibe CLI version${installed}. This provider supports ${VIBE_VERSION_RANGE}.` };
  } catch {
    return { problem: 'Could not run Vibe --version. Check that the executable is installed and runnable.' };
  }
}

export const GROUP_MODE = '--vibe-process-group';

export function selfCommand(...args: string[]): [string, ...string[]] {
  const script = Bun.main.startsWith('/$bunfs/')
    ? []
    : ['--no-env-file', fileURLToPath(new URL('./main.ts', import.meta.url))];
  return [process.execPath, ...script, ...args];
}

/** Own a process group until the supervisor has finished signaling it. */
export function holdVibeGroup(executable: string, args: string[]): void {
  const forwardTerm = () => { child.kill('SIGTERM'); };
  process.on('SIGTERM', forwardTerm);
  const child = spawn(executable, args, { stdio: ['ignore', 'inherit', 'ignore'] });
  process.stdin.resume();
  process.stdin.once('end', () => {
    // The supervisor itself died. Wind down even though nobody can read the report.
    forwardTerm();
    setTimeout(() => { process.kill(-process.pid, 'SIGKILL'); }, STOP_GRACE_MS);
  });
  let reported = false;
  const report = (code: number | null) => {
    if (reported) return;
    reported = true;
    try {
      writeSync(3, JSON.stringify(code) + '\n');
    } finally {
      closeSync(3);
    }
    // Leave the group leader alive. The supervisor reaps it after this report.
  };
  child.once('error', () => report(null));
  child.once('exit', report);
}

export function startVibe(
  executable: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
) {
  const [launcher, ...argv] = selfCommand(GROUP_MODE, executable, ...args);
  const holder = spawn(launcher, argv, {
    cwd, env, detached: true, stdio: ['pipe', 'pipe', 'ignore', 'pipe'],
  });
  const pid = holder.pid;
  let groupClosed = false;
  let forced = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  holder.stdin!.on('error', () => { /* The holder may already have exited. */ });

  const closed = new Promise<void>(resolve => {
    holder.once('error', () => { groupClosed = true; });
    holder.once('exit', () => { groupClosed = true; });
    holder.once('close', () => resolve());
  });
  const killGroup = () => {
    if (groupClosed || pid === undefined) return;
    try {
      process.kill(-pid, 'SIGKILL');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') {
        // Give the holder a chance to kill its own group when the supervisor
        // cannot signal it. This path cannot confirm a normal runtime shutdown.
        forced = true;
        holder.stdin!.end();
        return;
      }
    }
    groupClosed = true;
  };

  const report = holder.stdio[3] as Readable;
  const exit = (async (): Promise<number | null> => {
    try {
      for await (const code of readEntries(report)) {
        // The group leader is still holding its PID, even though Vibe exited.
        killGroup();
        return typeof code === 'number' ? code : null;
      }
    } catch {
      // The control pipe can close during a forced stop.
    }
    return null;
  })();
  const stop = () => {
    if (groupClosed || timer !== undefined || pid === undefined) return;
    holder.kill('SIGTERM');
    timer = setTimeout(() => {
      forced = true;
      killGroup();
      holder.stdin!.end();
      holder.stdout!.destroy();
      report.destroy();
    }, STOP_GRACE_MS);
  };
  signal?.addEventListener('abort', stop, { once: true });
  if (signal?.aborted) stop();

  return {
    entries: readEntries(holder.stdout!),
    async exitCode(): Promise<number> {
      const code = await exit;
      await closed;
      if (code === null || forced) throw new Error('Vibe stopped before its runtime shut down normally.');
      return code;
    },
    async dispose(): Promise<void> {
      try {
        stop();
        await exit;
        await closed;
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', stop);
      }
    },
  };
}

function parseEntry(line: string, maxChars: number): unknown {
  if (line.length > maxChars) throw new Error('Vibe streaming entry exceeded the size limit.');
  try {
    return JSON.parse(line);
  } catch {
    throw new Error('Vibe produced invalid streaming JSON.');
  }
}

export async function* readEntries(stdout: Readable, maxChars = MAX_ENTRY_CHARS): AsyncGenerator<unknown> {
  stdout.setEncoding('utf8');
  let pending = '';
  for await (const chunk of stdout) {
    const lines = (pending + chunk).split('\n');
    pending = lines.pop()!;
    for (const line of lines) {
      if (line.trim()) yield parseEntry(line, maxChars);
    }
    if (pending.length > maxChars) {
      throw new Error('Vibe streaming entry exceeded the size limit.');
    }
  }
  if (pending.trim()) yield parseEntry(pending, maxChars);
}
