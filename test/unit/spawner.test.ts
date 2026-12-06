import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { linuxProcessProbe } from '../../src/executor/processProbe.js';
import { ShellSpawner } from '../../src/executor/spawner.js';

/** Real processes, real process groups, real /proc. Linux only (CI and `npm run test:docker`). */
const LINUX = process.platform === 'linux';
const dir = mkdtempSync(join(tmpdir(), 'sched-spawn-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const sh = new ShellSpawner('/bin/sh');
const env = { PATH: process.env.PATH ?? '/usr/bin:/bin' };
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe.runIf(LINUX)('ShellSpawner (real processes)', () => {
  it('runs the command with exactly the given environment and cwd', async () => {
    const h = sh.spawn({ command: 'echo "$FOO:$(pwd)"; echo oops >&2; exit 7', env: { ...env, FOO: 'bar' }, cwd: dir });
    expect(h.pid).toBeGreaterThan(0);
    expect(await h.exited).toEqual({ kind: 'exit', code: 7, signal: null });
    await new Promise((r) => setTimeout(r, 50));
    expect(h.outputTail()).toEqual({ stdout: `bar:${dir}\n`, stderr: 'oops\n' });
  });

  it('does not leak the service environment into the command', async () => {
    process.env.SECRET_OF_THE_SERVICE = 'x';
    const h = sh.spawn({ command: 'test -z "$SECRET_OF_THE_SERVICE"', env, cwd: null });
    expect(await h.exited).toMatchObject({ code: 0 });
    delete process.env.SECRET_OF_THE_SERVICE;
  });

  it('keeps only the last 4 KB of a chatty command, and never blocks on a full pipe', async () => {
    const h = sh.spawn({ command: 'yes 0123456789 | head -c 1000000', env, cwd: null });
    expect(await h.exited).toMatchObject({ code: 0 });
    await new Promise((r) => setTimeout(r, 50));
    expect(h.outputTail().stdout.length).toBe(4096);
  });

  it('closes stdin, so a command that reads it gets EOF instead of hanging', async () => {
    // `read` succeeds only if a line arrives; with stdin closed it hits EOF at once.
    const h = sh.spawn({ command: 'if read line; then exit 5; fi; exit 0', env, cwd: null });
    expect(await h.exited).toMatchObject({ code: 0 });
  });

  it('reports a missing or invalid cwd clearly', async () => {
    expect(await sh.spawn({ command: 'true', env, cwd: join(dir, 'nope') }).exited).toEqual({ kind: 'error', error: `cwd does not exist: ${join(dir, 'nope')}` });
    const file = join(dir, 'file');
    writeFileSync(file, '');
    const h = sh.spawn({ command: 'true', env, cwd: file });
    expect(h.pid).toBeUndefined();
    expect(await h.exited).toEqual({ kind: 'error', error: `cwd is not a directory: ${file}` });
    h.killGroup('SIGKILL'); // no-op
    expect(h.outputTail()).toEqual({ stdout: '', stderr: '' });
  });

  it('reports a shell that does not exist', async () => {
    const h = new ShellSpawner('/no/such/shell').spawn({ command: 'true', env, cwd: null });
    expect(await h.exited).toMatchObject({ kind: 'error' });
    h.killGroup('SIGTERM'); // pid undefined: no-op
  });

  it('killGroup kills the whole tree, including background children', async () => {
    const pidFile = join(dir, 'bg.pid');
    const h = sh.spawn({ command: `sleep 30 & echo $! > ${pidFile}; wait`, env, cwd: null });
    await vi.waitFor(() => expect(existsSync(pidFile) && readFileSync(pidFile, 'utf8').trim()).toBeTruthy());
    const bg = Number(readFileSync(pidFile, 'utf8'));
    h.killGroup('SIGTERM');
    expect(await h.exited).toMatchObject({ signal: 'SIGTERM' });
    await vi.waitFor(() => expect(alive(bg)).toBe(false));
    h.killGroup('SIGKILL'); // group already gone: must not throw
  });
});

describe.runIf(LINUX)('linuxProcessProbe', () => {
  it('reads a stable start time for a live process, and null for a dead one', () => {
    const t = linuxProcessProbe.startTicks(process.pid);
    expect(t).toBeGreaterThan(0);
    expect(linuxProcessProbe.startTicks(process.pid)).toBe(t);
    expect(linuxProcessProbe.startTicks(2 ** 22 + 12345)).toBeNull();
  });

  it('killGroup signals a group and tolerates one that is gone', async () => {
    const h = sh.spawn({ command: 'sleep 30', env, cwd: null });
    linuxProcessProbe.killGroup(h.pid as number, 'SIGKILL');
    expect(await h.exited).toMatchObject({ signal: 'SIGKILL' });
    expect(() => linuxProcessProbe.killGroup(h.pid as number, 'SIGKILL')).not.toThrow();
  });
});
