import { describe, expect, it } from 'vitest';
import { ImportDocument, ScheduleInput, sameDefinition, toDefinition, type ScheduleDefinition } from '../../src/domain/schedule.js';

const ok = { name: 'nightly-tests', interval_seconds: 60, command: 'echo hi' };
const issues = (body: unknown) => {
  const r = ScheduleInput.safeParse(body);
  return r.success ? [] : r.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`);
};

describe('ScheduleInput', () => {
  it('accepts a minimal schedule and fills defaults', () => {
    const v = ScheduleInput.parse(ok);
    expect(v).toMatchObject({ timezone: 'UTC', env: {}, secret_env: {}, timeout_seconds: 3600, status: 'active' });
  });

  it('requires exactly one of cron and interval_seconds', () => {
    expect(issues({ name: 'a', command: 'x' })).toEqual(['cron: exactly one of cron or interval_seconds is required']);
    expect(issues({ ...ok, cron: '* * * * *' })).toEqual(['cron: exactly one of cron or interval_seconds is required']);
    expect(issues({ ...ok, interval_seconds: null, cron: '*/5 * * * *' })).toEqual([]);
  });

  it('rejects invalid and never-firing cron expressions', () => {
    expect(issues({ name: 'a', command: 'x', cron: 'nope' })[0]).toMatch(/^cron: /);
    expect(issues({ name: 'a', command: 'x', cron: '0 0 30 2 *' })).toEqual(['cron: cron expression never fires']);
  });

  it.each([
    [{ ...ok, name: 'Bad Name' }, 'name'],
    [{ ...ok, name: '-starts-with-dash' }, 'name'],
    [{ ...ok, name: 'a'.repeat(101) }, 'name'],
    [{ ...ok, timezone: 'Mars/Base' }, 'timezone'],
    [{ ...ok, command: '   ' }, 'command'],
    [{ ...ok, command: 'echo \0' }, 'command'],
    [{ ...ok, interval_seconds: 0 }, 'interval_seconds'],
    [{ ...ok, interval_seconds: 1.5 }, 'interval_seconds'],
    [{ ...ok, cwd: 'relative/path' }, 'cwd'],
    [{ ...ok, cwd: '/tmp/\0' }, 'cwd'],
    [{ ...ok, timeout_seconds: 0 }, 'timeout_seconds'],
    [{ ...ok, env: { 'BAD-KEY': 'x' } }, 'env.BAD-KEY'],
    [{ ...ok, env: { SCHEDULER_RUN_ID: 'x' } }, 'env.SCHEDULER_RUN_ID'],
    [{ ...ok, secret_env: { SCHEDULER_X: 'x' } }, 'secret_env.SCHEDULER_X'],
    [{ ...ok, env: { A: 'x\0' } }, 'env.A'],
    [{ ...ok, env: { A: 'x'.repeat(4097) } }, 'env.A'],
    [{ ...ok, secret_env: { PW: null } }, 'secret_env.PW'], // null secrets only in imports
    [{ ...ok, status: 'deleted' }, 'status'],
    [{ ...ok, unknown_field: 1 }, ''],
  ])('rejects %j at %s', (body, path) => {
    expect(issues(body).some((i) => i.startsWith(`${path}: `))).toBe(true);
  });

  it('limits the number of env variables', () => {
    const env = Object.fromEntries(Array.from({ length: 101 }, (_, i) => [`K${i}`, 'v']));
    expect(issues({ ...ok, env })).toContain('env: at most 100 variables');
  });
});

describe('ImportDocument', () => {
  it('allows null secret values (keep the target value) and requires version 1', () => {
    expect(ImportDocument.safeParse({ version: 1, schedules: [{ ...ok, secret_env: { PW: null } }] }).success).toBe(true);
    expect(ImportDocument.safeParse({ version: 2, schedules: [] }).success).toBe(false);
  });
});

describe('definitions', () => {
  const base: ScheduleDefinition = toDefinition(ScheduleInput.parse({ ...ok, env: { A: '1' }, secret_env: { S: '2' } }), { S: '2' });

  it('toDefinition maps API fields to the domain', () => {
    expect(base).toEqual({
      name: 'nightly-tests',
      cron: null,
      intervalSeconds: 60,
      timezone: 'UTC',
      command: 'echo hi',
      env: { A: '1' },
      secretEnv: { S: '2' },
      cwd: null,
      timeoutSeconds: 3600,
    });
  });

  it('sameDefinition compares every field, maps by content', () => {
    expect(sameDefinition(base, { ...base, env: { A: '1' } })).toBe(true);
    const changes: Partial<ScheduleDefinition>[] = [
      { name: 'other' },
      { cron: '* * * * *' },
      { intervalSeconds: 61 },
      { timezone: 'Asia/Jerusalem' },
      { command: 'x' },
      { cwd: '/tmp' },
      { timeoutSeconds: 1 },
      { env: { A: '2' } },
      { env: { B: '1' } },
      { env: { A: '1', B: '2' } },
      { secretEnv: {} },
    ];
    for (const change of changes) {
      expect(sameDefinition(base, { ...base, ...change }), JSON.stringify(change)).toBe(false);
    }
  });
});
