import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { ZodError } from 'zod';
import { AppError } from '../../src/errors.js';
import { idempotencyKey, newId } from '../../src/ids.js';
import type { Repository } from '../../src/repo/repository.js';
import { ScheduleService } from '../../src/service/scheduleService.js';
import { FakeClock, captureLogger, memoryRepo } from '../helpers/fakes.js';

let clock: FakeClock;
let repo: Repository;
let svc: ScheduleService;
let changed: Mock<() => void>;

const body = { name: 'nightly', interval_seconds: 60, command: 'echo hi', secret_env: { TOKEN: 's3cret' } };

beforeEach(() => {
  clock = new FakeClock();
  repo = memoryRepo().repo;
  changed = vi.fn<() => void>();
  svc = new ScheduleService(repo, clock, captureLogger().log, changed);
});

const addPending = (scheduleId: string, dueAt: number) =>
  repo.insertRun({ id: newId(), scheduleId, dueAt, scheduleRevision: 1, idempotencyKey: idempotencyKey(scheduleId, dueAt), status: 'pending', statusReason: null, finishedAt: null, createdAt: clock.t });

const err = (fn: () => unknown): AppError => {
  try {
    fn();
  } catch (e) {
    return e as AppError;
  }
  throw new Error('expected an error');
};

describe('create', () => {
  it('creates an active schedule with its first due time, and wakes the scheduler', () => {
    const { schedule, created } = svc.create(body);
    expect(created).toBe(true);
    expect(schedule).toMatchObject({ status: 'active', revision: 1, nextDueAt: clock.t + 60_000, secretEnv: { TOKEN: 's3cret' } });
    expect(changed).toHaveBeenCalledTimes(1);
  });

  it('a paused schedule has no next due time', () => {
    expect(svc.create({ ...body, status: 'paused' }).schedule.nextDueAt).toBeNull();
  });

  it('is idempotent: the same definition again returns the existing schedule (a retried POST makes no duplicate)', () => {
    const a = svc.create(body);
    const b = svc.create(body);
    expect(b).toEqual({ schedule: a.schedule, created: false });
    expect(changed).toHaveBeenCalledTimes(1);
  });

  it('the same name with a different definition is a 409 conflict', () => {
    const a = svc.create(body);
    const e = err(() => svc.create({ ...body, command: 'other' }));
    expect([e.status, e.code, e.details]).toEqual([409, 'name_conflict', { id: a.schedule.id }]);
    expect(e.message).toMatch(/different definition/);
  });

  it('the same definition with a different status is a 409 too, not a 200 that hides the difference', () => {
    const a = svc.create(body);
    svc.pause(a.schedule.id);
    const e = err(() => svc.create(body)); // asks for an active schedule; the existing one is paused
    expect([e.status, e.code, e.details]).toEqual([409, 'name_conflict', { id: a.schedule.id }]);
    expect(e.message).toMatch(/status paused \(use pause\/resume\)/);
    expect(svc.create({ ...body, status: 'paused' }).created).toBe(false); // matching status: idempotent
  });

  it('invalid input throws a ZodError (mapped to 400 by the API)', () => {
    expect(() => svc.create({ name: 'x' })).toThrow(ZodError);
  });
});

describe('get / list', () => {
  it('a deleted schedule is not found, but its history stays readable', () => {
    const { schedule } = svc.create(body);
    svc.delete(schedule.id);
    expect(err(() => svc.get(schedule.id)).status).toBe(404);
    expect(svc.listRuns(schedule.id, { limit: 10 })).toEqual([]);
    expect(err(() => svc.listRuns('missing', { limit: 10 })).status).toBe(404);
    expect(err(() => svc.getRun('missing')).status).toBe(404);
  });

  it('list and getRun', () => {
    const { schedule } = svc.create(body);
    addPending(schedule.id, 1);
    expect(svc.list({ limit: 10 })).toHaveLength(1);
    const [run] = svc.listRuns(schedule.id, { limit: 10 });
    expect(svc.getRun(run?.id as string)).toMatchObject({ run: { id: run?.id }, attempts: [] });
  });
});

describe('pause / resume / delete', () => {
  it('pause stops future claims and cancels pending runs; it is idempotent', () => {
    const { schedule } = svc.create(body);
    addPending(schedule.id, 1);
    const p = svc.pause(schedule.id);
    expect(p).toMatchObject({ status: 'paused', nextDueAt: null });
    expect(repo.listRuns(schedule.id, { limit: 10 })[0]).toMatchObject({ status: 'canceled', statusReason: 'schedule paused' });
    expect(svc.pause(schedule.id)).toEqual(p);
  });

  it('resume restarts timing from now (no catch-up for the paused window); it is idempotent', () => {
    const { schedule } = svc.create(body);
    svc.pause(schedule.id);
    clock.advance(3_600_000);
    const r = svc.resume(schedule.id);
    expect(r).toMatchObject({ status: 'active', anchorAt: clock.t, nextDueAt: clock.t + 60_000 });
    expect(svc.resume(schedule.id)).toEqual(r);
    expect(changed).toHaveBeenCalledTimes(2); // create + one real resume
  });

  it('delete is soft, cancels pending runs, frees the name, and is idempotent', () => {
    const { schedule } = svc.create(body);
    addPending(schedule.id, 1);
    svc.delete(schedule.id);
    svc.delete(schedule.id);
    expect(repo.getSchedule(schedule.id)).toMatchObject({ deletedAt: clock.t, nextDueAt: null });
    expect(repo.listRuns(schedule.id, { limit: 10 })[0]?.statusReason).toBe('schedule deleted');
    expect(svc.create(body).created).toBe(true);
    expect(err(() => svc.delete('missing')).status).toBe(404);
    expect(err(() => svc.pause('missing')).status).toBe(404);
  });
});

describe('export', () => {
  it('exports definitions without ids; secret values are null unless asked for explicitly', () => {
    svc.create(body);
    svc.create({ name: 'cron-job', cron: '0 3 * * *', timezone: 'Europe/Berlin', command: 'x', status: 'paused' });
    const plain = svc.export(false) as any;
    expect(plain.version).toBe(1);
    expect(plain.schedules).toEqual([
      { name: 'cron-job', cron: '0 3 * * *', timezone: 'Europe/Berlin', command: 'x', env: {}, secret_env: {}, cwd: null, timeout_seconds: 3600, status: 'paused' },
      { name: 'nightly', interval_seconds: 60, timezone: 'UTC', command: 'echo hi', env: {}, secret_env: { TOKEN: null }, cwd: null, timeout_seconds: 3600, status: 'active' },
    ]);
    expect((svc.export(true) as any).schedules[1].secret_env).toEqual({ TOKEN: 's3cret' });
  });
});

describe('import', () => {
  const doc = (schedules: unknown[]) => ({ version: 1, schedules });

  it('round trip: importing an export into the same environment changes nothing', () => {
    svc.create(body);
    const res = svc.import(svc.export(false), { mode: 'upsert', dryRun: false });
    expect(res).toEqual({ dry_run: false, created: [], updated: [], unchanged: ['nightly'] });
  });

  it('into an empty environment, a null secret has no value to keep: the whole import is rejected', () => {
    const exported = svc.export(false);
    svc.create(body); // make sure the export has something
    const exp = svc.export(false);
    const fresh = new ScheduleService(memoryRepo().repo, clock, captureLogger().log, vi.fn());
    const e = err(() => fresh.import(exp, { mode: 'upsert', dryRun: false }));
    expect([e.status, e.code, (e.details as any).errors]).toEqual([400, 'import_rejected', ['nightly: secret TOKEN has no value here (exported without secrets)']]);
    expect(fresh.list({ limit: 10 })).toEqual([]);
    expect(exported).toBeDefined();
  });

  it('upsert updates a changed schedule (revision +1, secrets kept), creates new ones, all in one transaction', () => {
    const { schedule } = svc.create(body);
    const res = svc.import(
      doc([
        { ...body, command: 'echo v2', secret_env: { TOKEN: null } },
        { name: 'new-one', cron: '0 3 * * *', command: 'x' },
      ]),
      { mode: 'upsert', dryRun: false },
    );
    expect(res).toMatchObject({ created: ['new-one'], updated: ['nightly'] });
    expect(repo.getSchedule(schedule.id)).toMatchObject({ command: 'echo v2', revision: 2, secretEnv: { TOKEN: 's3cret' }, nextDueAt: schedule.nextDueAt });
    expect(changed).toHaveBeenCalledTimes(2);
  });

  it('a timing change restarts the timing from now', () => {
    const { schedule } = svc.create(body);
    clock.advance(10_000);
    svc.import(doc([{ ...body, interval_seconds: 30, secret_env: { TOKEN: null } }]), { mode: 'upsert', dryRun: false });
    expect(repo.getSchedule(schedule.id)).toMatchObject({ anchorAt: clock.t, nextDueAt: clock.t + 30_000 });
  });

  it('a status change through import pauses (canceling pending runs) or resumes', () => {
    const { schedule } = svc.create(body);
    addPending(schedule.id, 1);
    svc.import(doc([{ ...body, secret_env: { TOKEN: null }, status: 'paused' }]), { mode: 'upsert', dryRun: false });
    expect(repo.getSchedule(schedule.id)).toMatchObject({ status: 'paused', nextDueAt: null, revision: 1 });
    expect(repo.listRuns(schedule.id, { limit: 10 })[0]?.statusReason).toBe('schedule paused by import');
    clock.advance(5000);
    svc.import(doc([{ ...body, secret_env: { TOKEN: null } }]), { mode: 'upsert', dryRun: false });
    expect(repo.getSchedule(schedule.id)).toMatchObject({ status: 'active', nextDueAt: clock.t + 60_000 });
  });

  it('create_only refuses to change an existing schedule, but accepts an identical one', () => {
    svc.create(body);
    expect(svc.import(doc([body]), { mode: 'create_only', dryRun: false }).unchanged).toEqual(['nightly']);
    const e = err(() => svc.import(doc([{ ...body, command: 'changed' }]), { mode: 'create_only', dryRun: false }));
    expect((e.details as any).errors).toEqual(['nightly: already exists with a different definition (mode=create_only)']);
  });

  it('dry run reports what would happen and applies nothing', () => {
    const res = svc.import(doc([{ name: 'new-one', interval_seconds: 5, command: 'x' }]), { mode: 'upsert', dryRun: true });
    expect(res).toEqual({ dry_run: true, created: ['new-one'], updated: [], unchanged: [] });
    expect(svc.list({ limit: 10 })).toEqual([]);
    expect(changed).not.toHaveBeenCalled();
  });

  it('rejects duplicate names in the file, and invalid documents', () => {
    const e = err(() => svc.import(doc([body, body, { ...body, name: 'b' }, { ...body, name: 'b' }]), { mode: 'upsert', dryRun: false }));
    expect((e.details as any).errors).toEqual(['nightly: duplicate name', 'b: duplicate name']);
    expect(() => svc.import({ version: 2, schedules: [] }, { mode: 'upsert', dryRun: false })).toThrow(ZodError);
  });

  it('other errors during the transaction propagate (and roll back)', () => {
    vi.spyOn(repo, 'insertSchedule').mockImplementation(() => {
      throw new Error('disk full');
    });
    expect(() => svc.import(doc([{ name: 'x', interval_seconds: 5, command: 'x' }]), { mode: 'upsert', dryRun: false })).toThrow('disk full');
  });
});
