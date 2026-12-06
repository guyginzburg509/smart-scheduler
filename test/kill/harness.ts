import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import Database from 'better-sqlite3';
import type { FaultPoint } from '../../src/faults.js';

/**
 * Harness for the kill and chaos tests: runs the REAL built service (`node dist/main.js`) as a
 * separate OS process, talks to it over HTTP, and kills it with real signals. Nothing is mocked.
 *
 * POSIX only (process groups, /bin/sh, /proc). Runs in CI (Ubuntu) and in `npm run test:docker`.
 */

export const POSIX = process.platform !== 'win32';
const MAIN = resolve('dist/main.js');
const TOKEN = 'kill-test-token-0123456789';

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export async function waitFor<T>(what: string, fn: () => Promise<T | undefined> | T | undefined, timeoutMs = 15_000, everyMs = 50): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastErr: unknown;
  while (Date.now() < deadline) {
    try {
      const v = await fn();
      if (v !== undefined && v !== false) return v;
    } catch (err) {
      lastErr = err;
    }
    await sleep(everyMs);
  }
  throw new Error(`timed out waiting for ${what}${lastErr ? `: ${String(lastErr)}` : ''}`);
}

async function freePort(): Promise<number> {
  return new Promise((res, rej) => {
    const srv = createServer();
    srv.unref();
    srv.on('error', rej);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      srv.close(() => (typeof addr === 'object' && addr ? res(addr.port) : rej(new Error('no port'))));
    });
  });
}

/** A temporary workspace: database file and the marker file commands write to. */
export class Workspace {
  readonly dir = mkdtempSync(join(tmpdir(), 'sched-kill-'));
  readonly dbPath = join(this.dir, 'scheduler.db');
  readonly markers = join(this.dir, 'markers.log');

  /** All pids the service ever recorded; used to clean up orphans at the end. */
  killLeftovers(): void {
    if (!existsSync(this.dbPath)) return;
    const db = new Database(this.dbPath, { readonly: true });
    try {
      for (const r of db.prepare('SELECT pgid FROM run_attempts WHERE pgid IS NOT NULL').all() as { pgid: number }[]) {
        try {
          process.kill(-r.pgid, 'SIGKILL');
        } catch {
          // already gone
        }
      }
    } finally {
      db.close();
    }
  }

  cleanup(): void {
    this.killLeftovers();
    rmSync(this.dir, { recursive: true, force: true });
  }

  /** Opens the DB read-only. Only call while the service is stopped. */
  db(): Database.Database {
    return new Database(this.dbPath, { readonly: true });
  }

  readMarkers(): Marker[] {
    if (!existsSync(this.markers)) return [];
    return readFileSync(this.markers, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        const [kind, key, attempt, code] = line.split(' ');
        return { kind: kind as 'start' | 'end', key: key as string, attempt: Number(attempt), code: code === undefined ? null : Number(code) };
      });
  }

  /**
   * A shell command that records each execution: `start <key> <attempt>`, then after `sleepS`
   * seconds `end <key> <attempt> <code>`, then exits with <code>. `failEvery` > 0 makes roughly 1 in
   * `failEvery` executions exit 1 (random, from /dev/urandom), so outcomes vary.
   */
  markerCommand(sleepS: number, failEvery = 0): string {
    const m = this.markers;
    const code = failEvery > 0 ? `$(( $(od -An -N1 -tu1 /dev/urandom) % ${failEvery} == 0 ? 1 : 0 ))` : '0';
    return (
      `k="$SCHEDULER_IDEMPOTENCY_KEY"; a="$SCHEDULER_ATTEMPT"; ` +
      `echo "start $k $a" >> '${m}'; sleep ${sleepS}; c=${code}; ` +
      `echo "end $k $a $c" >> '${m}'; exit $c`
    );
  }
}

export interface Marker {
  kind: 'start' | 'end';
  key: string;
  attempt: number;
  code: number | null;
}

export interface ServiceOptions {
  fault?: FaultPoint;
  env?: Record<string, string>;
}

/** One running instance of the real service. */
export class Service {
  readonly logs: Record<string, unknown>[] = [];
  private readonly exitPromise: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  private exitedState: { code: number | null; signal: NodeJS.Signals | null } | null = null;

  private constructor(
    readonly proc: ChildProcess,
    readonly url: string,
  ) {
    this.exitPromise = new Promise((res) =>
      proc.once('exit', (code, signal) => {
        this.exitedState = { code, signal };
        res({ code, signal });
      }),
    );
    let buf = '';
    proc.stdout?.on('data', (c: Buffer) => {
      buf += c.toString();
      let nl: number;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        try {
          this.logs.push(JSON.parse(line) as Record<string, unknown>);
        } catch {
          // not a log line
        }
      }
    });
    proc.stderr?.on('data', () => {});
  }

  static async start(ws: Workspace, opts: ServiceOptions = {}): Promise<Service> {
    const port = await freePort();
    const proc = spawn(process.execPath, [MAIN], {
      env: {
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        HOME: process.env.HOME ?? '/tmp',
        DB_PATH: ws.dbPath,
        PORT: String(port),
        BIND_HOST: '127.0.0.1',
        API_TOKEN: TOKEN,
        LOG_LEVEL: 'info',
        MAX_TICK_MS: '100',
        SHUTDOWN_GRACE_SECONDS: '5',
        KILL_GRACE_SECONDS: '1',
        ...(opts.fault ? { SCHEDULER_FAULT: opts.fault } : {}),
        ...opts.env,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return new Service(proc, `http://127.0.0.1:${port}`);
  }

  get exited(): boolean {
    return this.exitedState !== null;
  }

  waitExit(timeoutMs = 20_000): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
    return Promise.race([
      this.exitPromise,
      sleep(timeoutMs).then(() => {
        throw new Error('service did not exit in time');
      }),
    ]);
  }

  /** Resolves when /healthz answers 200, or rejects if the process exits first. */
  async waitHealthy(timeoutMs = 15_000): Promise<void> {
    await waitFor(
      'service healthy',
      async () => {
        if (this.exited) throw new Error(`service exited: ${JSON.stringify(this.exitedState)}`);
        const r = await fetch(`${this.url}/healthz`).catch(() => null);
        return r?.ok ? true : undefined;
      },
      timeoutMs,
    );
  }

  /** SIGKILL: no shutdown code runs. Exactly what a crash looks like. */
  async kill(): Promise<void> {
    this.proc.kill('SIGKILL');
    await this.waitExit();
  }

  /** SIGTERM: graceful shutdown, as on a deploy. */
  async stop(): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
    if (this.exited) return this.exitedState as { code: number | null; signal: NodeJS.Signals | null };
    this.proc.kill('SIGTERM');
    return this.waitExit();
  }

  async api<T = any>(method: string, path: string, body?: unknown): Promise<{ status: number; body: T }> {
    const res = await fetch(`${this.url}${path}`, {
      method,
      headers: { authorization: `Bearer ${TOKEN}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, body: (text ? JSON.parse(text) : null) as T };
  }

  events(name: string): Record<string, unknown>[] {
    return this.logs.filter((l) => l.event === name);
  }
}

// --- reading the final state from the DB (service stopped) -------------------------------------

export interface DbRun {
  id: string;
  schedule_id: string;
  due_at: number;
  idempotency_key: string;
  status: string;
  status_reason: string | null;
  attempt_count: number;
}

export interface DbAttempt {
  id: string;
  run_id: string;
  attempt_no: number;
  boot_id: string;
  status: string;
  interrupt_cause: string | null;
  pid: number | null;
  exit_code: number | null;
}

export function snapshot(ws: Workspace): { runs: DbRun[]; attempts: DbAttempt[]; schedules: { id: string; interval_seconds: number | null }[] } {
  const db = ws.db();
  try {
    return {
      runs: db.prepare('SELECT * FROM runs ORDER BY schedule_id, due_at').all() as DbRun[],
      attempts: db.prepare('SELECT * FROM run_attempts ORDER BY run_id, attempt_no').all() as DbAttempt[],
      schedules: db.prepare('SELECT id, interval_seconds FROM schedules').all() as { id: string; interval_seconds: number | null }[],
    };
  } finally {
    db.close();
  }
}

/**
 * The guarantee, as checks over the final state. Returns a list of violations (empty = holds).
 *
 *  1. A due time is never claimed twice: one run per (schedule, due_at).
 *  2. No execution is unrecorded: every `start` marker matches an attempt row (same key, same attempt
 *     number). This is "never quietly run twice": a duplicate always leaves a record.
 *  3. A run that executed more than once shows it: distinct started attempts > 1 → attempt_count > 1.
 *  4. Recorded results are true: every attempt recorded as succeeded/failed has exactly one `end`
 *     marker, and its exit code matches.
 *  5. Nothing is lost silently: for interval schedules, consecutive due times are exactly one interval
 *     apart (missed/skipped due times are rows too, so a gap would mean a lost run).
 *  6. Nothing is stuck: no attempt is still `running` after a graceful stop.
 *  7. `abandoned` only after the crash cap.
 */
export function checkGuarantee(ws: Workspace, opts: { maxCrashAttempts?: number } = {}): string[] {
  const { runs, attempts, schedules } = snapshot(ws);
  const markers = ws.readMarkers();
  const v: string[] = [];
  const maxCrash = opts.maxCrashAttempts ?? 3;

  const seen = new Set<string>();
  for (const r of runs) {
    const k = `${r.schedule_id}@${r.due_at}`;
    if (seen.has(k)) v.push(`1: due time claimed twice: ${k}`);
    seen.add(k);
  }

  const runByKey = new Map(runs.map((r) => [r.idempotency_key, r]));
  const attemptsByRun = new Map<string, DbAttempt[]>();
  for (const a of attempts) attemptsByRun.set(a.run_id, [...(attemptsByRun.get(a.run_id) ?? []), a]);

  for (const m of markers.filter((x) => x.kind === 'start')) {
    const run = runByKey.get(m.key);
    const att = run && attemptsByRun.get(run.id)?.find((a) => a.attempt_no === m.attempt);
    if (!att) v.push(`2: execution with no record: key=${m.key} attempt=${m.attempt}`);
  }

  for (const r of runs) {
    const started = new Set(markers.filter((m) => m.kind === 'start' && m.key === r.idempotency_key).map((m) => m.attempt));
    if (started.size > 1 && r.attempt_count <= 1) v.push(`3: run ${r.id} executed ${started.size}x but attempt_count=${r.attempt_count}`);
  }

  for (const a of attempts.filter((x) => x.status === 'succeeded' || x.status === 'failed')) {
    const run = runs.find((r) => r.id === a.run_id) as DbRun;
    const ends = markers.filter((m) => m.kind === 'end' && m.key === run.idempotency_key && m.attempt === a.attempt_no);
    if (ends.length !== 1) v.push(`4: attempt ${a.id} is ${a.status} but has ${ends.length} end markers`);
    else if (ends[0]?.code !== a.exit_code) v.push(`4: attempt ${a.id} exit_code=${a.exit_code} but command exited ${ends[0]?.code}`);
  }

  for (const s of schedules.filter((x) => x.interval_seconds !== null)) {
    const dues = runs.filter((r) => r.schedule_id === s.id).map((r) => r.due_at);
    for (let i = 1; i < dues.length; i++) {
      const gap = (dues[i] as number) - (dues[i - 1] as number);
      if (gap !== (s.interval_seconds as number) * 1000) v.push(`5: schedule ${s.id} has a gap of ${gap} ms between due times`);
    }
  }

  for (const a of attempts.filter((x) => x.status === 'running')) v.push(`6: attempt ${a.id} still running`);

  for (const r of runs.filter((x) => x.status === 'abandoned')) {
    const crashes = (attemptsByRun.get(r.id) ?? []).filter((a) => a.interrupt_cause === 'crash').length;
    if (crashes < maxCrash) v.push(`7: run ${r.id} abandoned after only ${crashes} crashes`);
  }
  return v;
}
