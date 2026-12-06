import { createServer } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import type { FaultPoint } from '../../src/faults.js';
import { POSIX, Service, Workspace, checkGuarantee, snapshot, waitFor } from './harness.js';

/**
 * THE KILL TEST (brief: "one test that kills the service mid-run and shows the guarantee still
 * holds"). The real service runs as a separate process; it is killed with SIGKILL, so none of its
 * shutdown code runs, exactly like a crash or a machine disappearing.
 *
 * Guarantee under test (DESIGN.md §1): at-least-once per due time. A due time is never claimed
 * twice; a run interrupted by a crash is re-run with the SAME idempotency key; a duplicate
 * execution is never quiet (it shows as a second attempt, and the run as possible_duplicate).
 */
describe.runIf(POSIX)('kill test', () => {
  let ws: Workspace;
  let svc: Service | undefined;

  afterEach(async () => {
    if (svc && !svc.exited) await svc.kill();
    svc = undefined;
    ws?.cleanup();
  });

  it('SIGKILL while a command is running: the run is re-attempted with the same key, the duplicate is visible, nothing is lost', async () => {
    ws = new Workspace();
    svc = await Service.start(ws);
    await svc.waitHealthy();
    const created = await svc.api('POST', '/v1/schedules', { name: 'licence-check', interval_seconds: 2, command: ws.markerCommand(4) });
    expect(created.status).toBe(201);
    const scheduleId = created.body.id as string;

    // Wait until a run is executing and its command has really started, then kill the service.
    const s = svc;
    const run = await waitFor('a running run', async () => {
      const r = await s.api('GET', `/v1/schedules/${scheduleId}/runs`);
      return (r.body.items as any[]).find((x) => x.status === 'running');
    });
    await waitFor('command started', () => ws.readMarkers().some((m) => m.key === run.idempotency_key && m.kind === 'start') || undefined);
    await svc.kill();

    // On disk right after the crash: the attempt is still "running" (its process died with the boot).
    const atCrash = snapshot(ws).attempts.filter((a) => a.run_id === run.id);
    expect(atCrash.map((a) => a.status)).toEqual(['running']);

    // Restart. Recovery must kill the orphaned command and re-run the job.
    svc = await Service.start(ws);
    await svc.waitHealthy();
    const after = svc;
    const final = await waitFor('crashed run to finish', async () => {
      const r = await after.api('GET', `/v1/runs/${run.id}`);
      return r.body.status === 'succeeded' ? r.body : undefined;
    }, 20_000);

    expect(final.idempotency_key).toBe(run.idempotency_key);
    expect(final.attempt_count).toBe(2);
    expect(final.possible_duplicate).toBe(true);
    expect(final.attempts.map((a: any) => [a.status, a.interrupt_cause])).toEqual([
      ['interrupted', 'crash'],
      ['succeeded', null],
    ]);
    expect(final.attempts[0].boot_id).not.toBe(final.attempts[1].boot_id);
    expect(after.events('recovery.orphan_killed')).toHaveLength(1);

    // The command's own record agrees: attempt 1 started and was killed before it ended (the orphan
    // was killed), attempt 2 ran to the end, both with the same idempotency key.
    const mine = ws.readMarkers().filter((m) => m.key === run.idempotency_key);
    expect(mine.map((m) => `${m.kind}${m.attempt}`)).toEqual(['start1', 'start2', 'end2']);

    await svc.stop();
    expect(checkGuarantee(ws)).toEqual([]);
  });

  /**
   * One crash at each point of the run lifecycle (DESIGN.md §4.1 crash table), injected with
   * SCHEDULER_FAULT so it lands exactly there. Each row is the outcome the table promises.
   */
  const cases: {
    fault: FaultPoint;
    sleepS: number;
    attempts: string[];
    /** Which attempts' commands actually ran (from the command's own marker file). */
    executed: number[];
    note: string;
  }[] = [
    { fault: 'after_claim', sleepS: 0.3, attempts: ['succeeded'], executed: [1], note: 'claimed, not started: runs once after restart' },
    { fault: 'after_start', sleepS: 0.3, attempts: ['interrupted', 'succeeded'], executed: [2], note: 'attempt saved, never spawned: recorded as possible duplicate, ran once' },
    { fault: 'after_spawn', sleepS: 1, attempts: ['interrupted', 'succeeded'], executed: [1, 2], note: 'spawned, pid not saved: orphan unfindable, runs twice, visibly' },
    { fault: 'while_running', sleepS: 4, attempts: ['interrupted', 'succeeded'], executed: [2], note: 'pid saved: recovery kills the orphan before it finishes' },
    { fault: 'before_finish', sleepS: 0.3, attempts: ['interrupted', 'succeeded'], executed: [1, 2], note: 'finished, result not saved: re-run, visibly' },
  ];

  it.each(cases)('crash point $fault — $note', async ({ fault, sleepS, attempts, executed }) => {
    ws = new Workspace();
    svc = await Service.start(ws, { fault });
    await svc.waitHealthy();
    const created = await svc.api('POST', '/v1/schedules', { name: `cp-${fault}`, interval_seconds: 2, command: ws.markerCommand(sleepS) });
    expect(created.status).toBe(201);

    // The service SIGKILLs itself when it reaches the fault point.
    const exit = await svc.waitExit(15_000);
    expect(exit.signal).toBe('SIGKILL');
    const first = snapshot(ws).runs[0];
    expect(first).toBeDefined();
    const runId = first?.id as string;
    const key = first?.idempotency_key as string;

    svc = await Service.start(ws);
    await svc.waitHealthy();
    const after = svc;
    const final = await waitFor('crashed run to finish', async () => {
      const r = await after.api('GET', `/v1/runs/${runId}`);
      return r.body.status === 'succeeded' ? r.body : undefined;
    }, 20_000);

    expect(final.attempts.map((a: any) => a.status)).toEqual(attempts);
    expect(final.possible_duplicate).toBe(attempts.length > 1);
    if (attempts.length > 1) expect(final.attempts[0].interrupt_cause).toBe('crash');
    if (fault === 'while_running') expect(after.events('recovery.orphan_killed')).toHaveLength(1);
    if (fault === 'after_spawn') {
      expect(final.attempts[0].pid).toBeNull(); // the crash came before the pid was saved
      await waitFor('orphan to finish on its own', () => ws.readMarkers().some((m) => m.key === key && m.kind === 'end' && m.attempt === 1) || undefined);
    }

    await svc.stop();
    const ran = [...new Set(ws.readMarkers().filter((m) => m.key === key && m.kind === 'start').map((m) => m.attempt))].sort();
    if (fault === 'while_running') {
      // The orphan may or may not have printed "start" before it was killed; it never finished.
      expect(ran).toContain(2);
      expect(ws.readMarkers().some((m) => m.key === key && m.kind === 'end' && m.attempt === 1)).toBe(false);
    } else {
      expect(ran).toEqual(executed);
    }
    expect(checkGuarantee(ws)).toEqual([]);
  });

  it('a boot that cannot open its port exits before starting any job (no duplicate for nothing)', async () => {
    ws = new Workspace();
    svc = await Service.start(ws);
    await svc.waitHealthy();
    const created = await svc.api('POST', '/v1/schedules', { name: 'port-clash', interval_seconds: 1, command: ws.markerCommand(1) });
    const scheduleId = created.body.id as string;
    const s1 = svc;
    const run = await waitFor('a running run', async () => {
      const r = await s1.api('GET', `/v1/schedules/${scheduleId}/runs`);
      return (r.body.items as any[]).find((x) => x.status === 'running');
    });
    await svc.kill(); // crash mid-run: on the next boot this run is due for a re-attempt

    // Something else holds the port (e.g. a second copy started by mistake).
    const blocker = createServer();
    await new Promise<void>((r) => blocker.listen(0, '127.0.0.1', r));
    const port = (blocker.address() as { port: number }).port;
    try {
      svc = await Service.start(ws, { env: { PORT: String(port) } });
      const exit = await svc.waitExit();
      expect(exit.code).not.toBe(0);
    } finally {
      blocker.close();
    }
    await new Promise((r) => setTimeout(r, 1500)); // time for any wrongly started command to write its marker

    // Before the fix, the failed boot started attempt 2 and then exited, orphaning it.
    const db = ws.db();
    const attempts = db.prepare('SELECT attempt_no FROM run_attempts WHERE run_id = ?').all(run.id) as { attempt_no: number }[];
    db.close();
    expect(attempts.map((a) => a.attempt_no)).toEqual([1]);
    expect(ws.readMarkers().filter((m) => m.key === run.idempotency_key && m.kind === 'start').map((m) => m.attempt)).toEqual([1]);

    // A normal boot then recovers as usual.
    svc = await Service.start(ws);
    await svc.waitHealthy();
    const s3 = svc;
    await waitFor('re-attempt to succeed', async () => {
      const r = await s3.api('GET', `/v1/runs/${run.id}`);
      return r.body.status === 'succeeded' ? true : undefined;
    }, 20_000);
    await svc.stop();
    expect(checkGuarantee(ws)).toEqual([]);
  });
});
