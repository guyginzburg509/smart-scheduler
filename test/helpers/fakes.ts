import pino, { type Logger } from 'pino';
import type { Clock } from '../../src/clock.js';
import { openDatabase, type Db } from '../../src/db/database.js';
import type { Schedule } from '../../src/domain/schedule.js';
import type { ProcessProbe } from '../../src/executor/processProbe.js';
import type { ChildExit, ChildHandle, SpawnRequest, Spawner } from '../../src/executor/spawner.js';
import { newId } from '../../src/ids.js';
import { Repository } from '../../src/repo/repository.js';

/** A clock tests move by hand. Starts at 2026-01-01T00:00:00Z. */
export class FakeClock implements Clock {
  t = Date.UTC(2026, 0, 1);
  mono = 1_000;
  now(): number {
    return this.t;
  }
  monotonic(): number {
    return this.mono;
  }
  advance(ms: number): void {
    this.t += ms;
    this.mono += ms;
  }
}

/** Captures log lines as parsed objects. */
export function captureLogger(): { log: Logger; lines: Record<string, any>[]; events: (name: string) => Record<string, any>[] } {
  const lines: Record<string, any>[] = [];
  const log = pino({ level: 'trace' }, { write: (s: string) => lines.push(JSON.parse(s)) });
  return { log, lines, events: (name) => lines.filter((l) => l.event === name) };
}

/** A child process the test controls: it exits when the test says so. */
export class FakeChild implements ChildHandle {
  exited: Promise<ChildExit>;
  signals: NodeJS.Signals[] = [];
  private resolveExit!: (e: ChildExit) => void;

  constructor(
    readonly pid: number | undefined,
    /** Signals that make this child exit (as a real process would on SIGTERM/SIGKILL). */
    private readonly diesOn: NodeJS.Signals[] = ['SIGTERM', 'SIGKILL'],
  ) {
    this.exited = new Promise((r) => (this.resolveExit = r));
  }

  exit(e: ChildExit): void {
    this.resolveExit(e);
  }

  killGroup(signal: NodeJS.Signals): void {
    this.signals.push(signal);
    if (this.diesOn.includes(signal)) this.resolveExit({ kind: 'exit', code: null, signal });
  }

  outputTail(): { stdout: string; stderr: string } {
    return { stdout: 'out', stderr: 'err' };
  }
}

export class FakeSpawner implements Spawner {
  requests: SpawnRequest[] = [];
  children: FakeChild[] = [];
  nextPid = 1000;
  /** Set to make the next spawn() throw (as Node's spawn does on some invalid arguments). */
  throwNext: Error | null = null;
  /** Signals the next children die on. */
  diesOn: NodeJS.Signals[] = ['SIGTERM', 'SIGKILL'];

  spawn(req: SpawnRequest): ChildHandle {
    if (this.throwNext) {
      const e = this.throwNext;
      this.throwNext = null;
      throw e;
    }
    this.requests.push(req);
    const child = new FakeChild(this.nextPid++, this.diesOn);
    this.children.push(child);
    return child;
  }

  get last(): FakeChild {
    return this.children.at(-1) as FakeChild;
  }
}

export class FakeProbe implements ProcessProbe {
  ticks = new Map<number, number>();
  killed: { pgid: number; signal: NodeJS.Signals }[] = [];
  startTicks(pid: number): number | null {
    return this.ticks.get(pid) ?? null;
  }
  killGroup(pgid: number, signal: NodeJS.Signals): void {
    this.killed.push({ pgid, signal });
  }
}

export function memoryRepo(): { db: Db; repo: Repository } {
  const db = openDatabase(':memory:');
  return { db, repo: new Repository(db) };
}

export function makeSchedule(now: number, over: Partial<Schedule> = {}): Schedule {
  return {
    id: newId(),
    name: `s-${Math.random().toString(36).slice(2, 10)}`,
    cron: null,
    intervalSeconds: 60,
    timezone: 'UTC',
    command: 'echo hi',
    env: {},
    secretEnv: {},
    cwd: null,
    timeoutSeconds: 3600,
    status: 'active',
    revision: 1,
    anchorAt: now,
    nextDueAt: now + 60_000,
    createdAt: now,
    updatedAt: now,
    deletedAt: null,
    ...over,
  };
}

/** Lets pending promise callbacks (microtasks) run. */
export const flush = async (times = 5): Promise<void> => {
  for (let i = 0; i < times; i++) await new Promise<void>((r) => setImmediate(r));
};
