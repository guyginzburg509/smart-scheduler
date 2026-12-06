import { beforeEach, describe, expect, it } from 'vitest';
import { idempotencyKey, newId } from '../../src/ids.js';
import type { NewRun, Repository } from '../../src/repo/repository.js';
import { makeSchedule, memoryRepo } from '../helpers/fakes.js';

const NOW = Date.UTC(2026, 0, 1);
let repo: Repository;

const newRun = (scheduleId: string, dueAt: number, over: Partial<NewRun> = {}): NewRun => ({
  id: newId(),
  scheduleId,
  dueAt,
  scheduleRevision: 1,
  idempotencyKey: idempotencyKey(scheduleId, dueAt),
  status: 'pending',
  statusReason: null,
  finishedAt: null,
  createdAt: NOW,
  ...over,
});

beforeEach(() => {
  repo = memoryRepo().repo;
});

describe('schedules', () => {
  it('insert, get, update; secrets and env round-trip', () => {
    const s = makeSchedule(NOW, { env: { A: '1' }, secretEnv: { S: 'x' }, cwd: '/tmp', cron: '* * * * *', intervalSeconds: null });
    repo.insertSchedule(s);
    expect(repo.getSchedule(s.id)).toEqual(s);
    repo.updateSchedule({ ...s, command: 'other', revision: 2 });
    expect(repo.getSchedule(s.id)).toMatchObject({ command: 'other', revision: 2 });
    expect(repo.getSchedule('missing')).toBeUndefined();
  });

  it('a live name is unique, but a deleted schedule frees its name', () => {
    const a = makeSchedule(NOW, { name: 'same' });
    repo.insertSchedule(a);
    expect(() => repo.insertSchedule(makeSchedule(NOW, { name: 'same' }))).toThrow(/UNIQUE/);
    repo.updateSchedule({ ...a, deletedAt: NOW });
    expect(repo.getLiveScheduleByName('same')).toBeUndefined();
    repo.insertSchedule(makeSchedule(NOW, { name: 'same' }));
    expect(repo.getLiveScheduleByName('same')).toBeDefined();
  });

  it('the DB itself rejects a schedule with both or neither of cron and interval', () => {
    expect(() => repo.insertSchedule(makeSchedule(NOW, { cron: '* * * * *' }))).toThrow(/CHECK/);
    expect(() => repo.insertSchedule(makeSchedule(NOW, { intervalSeconds: null }))).toThrow(/CHECK/);
  });

  it('lists live schedules newest first, by status, with keyset pages', () => {
    const ids = [0, 1, 2, 3].map((i) => {
      const s = makeSchedule(NOW, { status: i % 2 ? 'paused' : 'active' });
      repo.insertSchedule(s);
      return s.id;
    });
    const deleted = makeSchedule(NOW, { deletedAt: NOW });
    repo.insertSchedule(deleted);
    expect(repo.listSchedules({ limit: 10 }).map((s) => s.id)).toEqual([...ids].reverse());
    expect(repo.listSchedules({ limit: 10, status: 'paused' }).map((s) => s.id)).toEqual([ids[3], ids[1]]);
    expect(repo.listSchedules({ limit: 2, beforeId: ids[2] }).map((s) => s.id)).toEqual([ids[1], ids[0]]);
    expect(repo.listAllLiveSchedules()).toHaveLength(4);
  });

  it('dueSchedules / minNextDueAt only consider active, live schedules', () => {
    const due = makeSchedule(NOW, { nextDueAt: NOW - 1 });
    const later = makeSchedule(NOW, { nextDueAt: NOW + 5000 });
    repo.insertSchedule(due);
    repo.insertSchedule(later);
    repo.insertSchedule(makeSchedule(NOW, { status: 'paused', nextDueAt: NOW - 10 }));
    repo.insertSchedule(makeSchedule(NOW, { deletedAt: NOW, nextDueAt: NOW - 10 }));
    expect(repo.dueSchedules(NOW).map((s) => s.id)).toEqual([due.id]);
    expect(repo.minNextDueAt()).toBe(NOW - 1);
  });

  it('minNextDueAt is null with nothing scheduled', () => {
    expect(repo.minNextDueAt()).toBeNull();
  });

  it('casNextDueAt only moves next_due_at if nobody moved it first', () => {
    const s = makeSchedule(NOW, { nextDueAt: 100 });
    repo.insertSchedule(s);
    expect(repo.casNextDueAt(s.id, 100, 200, NOW)).toBe(true);
    expect(repo.casNextDueAt(s.id, 100, 300, NOW)).toBe(false);
    expect(repo.getSchedule(s.id)?.nextDueAt).toBe(200);
  });
});

describe('runs: the "claimed once" constraint and state machine', () => {
  let sid: string;
  beforeEach(() => {
    const s = makeSchedule(NOW);
    repo.insertSchedule(s);
    sid = s.id;
  });

  it('a due time is never claimed twice: the second insert is a no-op', () => {
    expect(repo.insertRun(newRun(sid, 1000))).toBe(true);
    expect(repo.insertRun(newRun(sid, 1000))).toBe(false);
    expect(repo.listRuns(sid, { limit: 10 })).toHaveLength(1);
  });

  it('activeRun finds a pending or running run', () => {
    expect(repo.activeRun(sid)).toBeUndefined();
    const r = newRun(sid, 1000);
    repo.insertRun(r);
    expect(repo.activeRun(sid)?.id).toBe(r.id);
  });

  it('nextPendingRun: oldest first, and never a second run of a schedule that is already running', () => {
    const a = newRun(sid, 2000);
    const b = newRun(sid, 1000);
    repo.insertRun(a);
    repo.insertRun(b);
    expect(repo.nextPendingRun(NOW)?.id).toBe(b.id);
    repo.markRunRunning(b.id, 'att', 1);
    expect(repo.nextPendingRun(NOW)).toBeUndefined(); // same schedule is busy
  });

  it('markRunRunning is a compare-and-set returning the attempt number', () => {
    const r = newRun(sid, 1000);
    repo.insertRun(r);
    expect(repo.markRunRunning(r.id, 'a1', 3)).toBe(1);
    expect(repo.markRunRunning(r.id, 'a2', 3)).toBeNull(); // not pending any more
    expect(repo.getRun(r.id)).toMatchObject({ status: 'running', attemptCount: 1, lastAttemptId: 'a1', scheduleRevision: 3 });
  });

  it('finishRun and settleInterruptedRun only act on running runs', () => {
    const r = newRun(sid, 1000);
    repo.insertRun(r);
    expect(repo.finishRun(r.id, 'succeeded', null, NOW)).toBe(false);
    repo.markRunRunning(r.id, 'a1', 1);
    repo.settleInterruptedRun(r.id, 'pending', null, NOW);
    expect(repo.getRun(r.id)).toMatchObject({ status: 'pending', finishedAt: null });
    repo.markRunRunning(r.id, 'a2', 1);
    repo.settleInterruptedRun(r.id, 'abandoned', 'cap', NOW);
    expect(repo.getRun(r.id)).toMatchObject({ status: 'abandoned', statusReason: 'cap', finishedAt: NOW });
  });

  it('cancelPendingRuns cancels only pending runs, with a reason', () => {
    const p = newRun(sid, 1000);
    const q = newRun(sid, 2000);
    repo.insertRun(p);
    repo.insertRun(q);
    repo.markRunRunning(q.id, 'a', 1);
    expect(repo.cancelPendingRuns(sid, 'schedule paused', NOW)).toBe(1);
    expect(repo.getRun(p.id)).toMatchObject({ status: 'canceled', statusReason: 'schedule paused' });
    expect(repo.getRun(q.id)?.status).toBe('running');
  });

  it('history is newest first and pages by (due_at, id) without gaps or overlaps', () => {
    for (const d of [1000, 2000, 2000, 3000, 4000]) repo.insertRun(newRun(makeScheduleFor(d), d)); // other schedules
    const dues = [1000, 2000, 3000, 4000, 5000];
    for (const d of dues) repo.insertRun(newRun(sid, d));
    const p1 = repo.listRuns(sid, { limit: 2 });
    const last = p1.at(-1)!;
    const p2 = repo.listRuns(sid, { limit: 2, before: { dueAt: last.dueAt, id: last.id } });
    const l2 = p2.at(-1)!;
    const p3 = repo.listRuns(sid, { limit: 2, before: { dueAt: l2.dueAt, id: l2.id } });
    expect([...p1, ...p2, ...p3].map((r) => r.dueAt)).toEqual([5000, 4000, 3000, 2000, 1000]);
  });

  it('the history view joins the first and last attempt', () => {
    const r = newRun(sid, 1000);
    repo.insertRun(r);
    repo.markRunRunning(r.id, 'a1', 1);
    repo.insertAttempt({ id: 'a1', runId: r.id, attemptNo: 1, bootId: 'b1', startedAt: 1100 });
    repo.interruptAttempt('a1', 'crash', 1500);
    repo.settleInterruptedRun(r.id, 'pending', null, 1500);
    repo.markRunRunning(r.id, 'a2', 1);
    repo.insertAttempt({ id: 'a2', runId: r.id, attemptNo: 2, bootId: 'b2', startedAt: 2000 });
    repo.finishAttempt('a2', { status: 'succeeded', finishedAt: 2500, durationMs: 500, exitCode: 0, signal: null, error: null });
    repo.finishRun(r.id, 'succeeded', null, 2500);
    expect(repo.getRun(r.id)).toMatchObject({ startedAt: 2000, durationMs: 500, exitCode: 0, firstStartedAt: 1100, attemptCount: 2 });
    expect(repo.listAttempts(r.id).map((a) => [a.attemptNo, a.status, a.interruptCause])).toEqual([
      [1, 'interrupted', 'crash'],
      [2, 'succeeded', null],
    ]);
    expect(repo.getRun('missing')).toBeUndefined();
  });

  function makeScheduleFor(_d: number): string {
    const s = makeSchedule(NOW);
    repo.insertSchedule(s);
    return s.id;
  }
});

describe('attempts', () => {
  let runId: string;
  beforeEach(() => {
    const s = makeSchedule(NOW);
    repo.insertSchedule(s);
    const r = newRun(s.id, 1000);
    repo.insertRun(r);
    repo.markRunRunning(r.id, 'a1', 1);
    repo.insertAttempt({ id: 'a1', runId: r.id, attemptNo: 1, bootId: 'old-boot', startedAt: 1000 });
    runId = r.id;
  });

  it('finishAttempt / interruptAttempt are compare-and-set on running', () => {
    expect(repo.interruptAttempt('a1', 'shutdown', 1600)).toBe(true);
    expect(repo.finishAttempt('a1', { status: 'succeeded', finishedAt: 2000, durationMs: 1, exitCode: 0, signal: null, error: null })).toBe(false);
    expect(repo.listAttempts(runId)[0]).toMatchObject({ status: 'interrupted', interruptCause: 'shutdown', durationMs: 600 });
  });

  it('setAttemptProcess stores pid, pgid and start ticks', () => {
    repo.setAttemptProcess('a1', 42, 42, 777);
    expect(repo.listAttempts(runId)[0]).toMatchObject({ pid: 42, pgid: 42, procStartTicks: 777 });
  });

  it('staleRunningAttempts finds running attempts of other boots only', () => {
    expect(repo.staleRunningAttempts('old-boot')).toHaveLength(0);
    expect(repo.staleRunningAttempts('new-boot').map((a) => a.id)).toEqual(['a1']);
  });

  it('countCrashInterrupts counts only crash interruptions', () => {
    repo.interruptAttempt('a1', 'shutdown', 1100);
    expect(repo.countCrashInterrupts(runId)).toBe(0);
  });

  it('orphanRunningRuns finds runs marked running with no running attempt', () => {
    expect(repo.orphanRunningRuns()).toHaveLength(0);
    repo.interruptAttempt('a1', 'crash', 1100); // run left running on purpose
    expect(repo.orphanRunningRuns().map((r) => r.id)).toEqual([runId]);
  });
});

describe('misc', () => {
  it('setMeta upserts; ping works; transaction rolls back on throw', () => {
    repo.setMeta('k', '1');
    repo.setMeta('k', '2');
    repo.ping();
    const s = makeSchedule(NOW);
    expect(() =>
      repo.transaction(() => {
        repo.insertSchedule(s);
        throw new Error('boom');
      }),
    ).toThrow('boom');
    expect(repo.getSchedule(s.id)).toBeUndefined();
  });
});
