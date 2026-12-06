import { spawn } from 'node:child_process';
import { statSync } from 'node:fs';

export interface SpawnRequest {
  command: string;
  env: Record<string, string>;
  cwd: string | null;
}

export type ChildExit =
  | { kind: 'exit'; code: number | null; signal: string | null }
  | { kind: 'error'; error: string };

export interface ChildHandle {
  /** Undefined when the process could not be started (then `exited` resolves with kind 'error'). */
  pid: number | undefined;
  exited: Promise<ChildExit>;
  /** Signals the whole process group (the shell and everything it started). Never throws. */
  killGroup(signal: NodeJS.Signals): void;
  /** Last bytes of stdout and stderr (always drained, so a chatty command never blocks on a full pipe). */
  outputTail(): { stdout: string; stderr: string };
}

/** Starts commands. Injected so unit tests can use a fake instead of real processes. */
export interface Spawner {
  spawn(req: SpawnRequest): ChildHandle;
}

export const TAIL_BYTES = 4096;

/** Keeps the last TAIL_BYTES of a stream. Exported for tests. */
export class Tail {
  private buf = Buffer.alloc(0);
  push(chunk: Buffer): void {
    this.buf = Buffer.concat([this.buf, chunk]);
    if (this.buf.length > TAIL_BYTES) {
      // Cut on a character boundary: skip UTF-8 continuation bytes (10xxxxxx), so the tail never
      // starts with half a character (which would decode as U+FFFD).
      let start = this.buf.length - TAIL_BYTES;
      while (start < this.buf.length && ((this.buf[start] as number) & 0xc0) === 0x80) start++;
      this.buf = this.buf.subarray(start);
    }
  }
  toString(): string {
    return this.buf.toString('utf8');
  }
}

const failed = (error: string): ChildHandle => ({
  pid: undefined,
  exited: Promise.resolve({ kind: 'error', error }),
  killGroup: () => {},
  outputTail: () => ({ stdout: '', stderr: '' }),
});

/**
 * Runs `<shell> -c <command>` in its own process group (`detached: true`), so a timeout, shutdown or
 * recovery can kill the whole tree with one signal. stdin is closed. Linux/macOS only (DESIGN.md §10.10).
 */
export class ShellSpawner implements Spawner {
  constructor(private readonly shell: string) {}

  spawn(req: SpawnRequest): ChildHandle {
    // Check cwd first: otherwise Node reports a missing cwd as "spawn /bin/sh ENOENT", which misleads.
    if (req.cwd !== null) {
      try {
        if (!statSync(req.cwd).isDirectory()) return failed(`cwd is not a directory: ${req.cwd}`);
      } catch {
        return failed(`cwd does not exist: ${req.cwd}`);
      }
    }

    const child = spawn(this.shell, ['-c', req.command], {
      cwd: req.cwd ?? undefined,
      env: req.env,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const stdout = new Tail();
    const stderr = new Tail();
    child.stdout?.on('data', (c: Buffer) => stdout.push(c));
    child.stderr?.on('data', (c: Buffer) => stderr.push(c));

    const exited = new Promise<ChildExit>((resolve) => {
      child.once('error', (err) => resolve({ kind: 'error', error: err.message }));
      // 'exit', not 'close': a background process holding the pipes open must not hide the exit.
      child.once('exit', (code, signal) => resolve({ kind: 'exit', code, signal }));
    });

    const pid = child.pid;
    return {
      pid,
      exited,
      killGroup: (signal) => {
        if (pid === undefined) return;
        try {
          process.kill(-pid, signal);
        } catch {
          // ESRCH: the group is already gone. Nothing to do.
        }
      },
      outputTail: () => ({ stdout: stdout.toString(), stderr: stderr.toString() }),
    };
  }
}
