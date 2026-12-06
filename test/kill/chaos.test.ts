import { afterAll, describe, expect, it } from 'vitest';
import { FAULT_POINTS, type FaultPoint } from '../../src/faults.js';
import { POSIX, Service, Workspace, checkGuarantee, sleep, snapshot } from './harness.js';

/**
 * CHAOS TEST: the service is crashed and restarted many times at random moments while several
 * schedules run commands that fail at random. Afterwards, every invariant of the guarantee is
 * checked over the whole history (see checkGuarantee in harness.ts).
 *
 * Each round does one of:
 *   - SIGKILL from outside after a random delay (crash at an arbitrary instruction),
 *   - a random injected crash point (lands exactly between two steps of the run lifecycle),
 *   - a graceful SIGTERM (deploy).
 *
 * Randomness is seeded. The seed is printed and part of every failure message; re-run a failure
 * with CHAOS_SEED=<seed>. CHAOS_ROUNDS changes the number of rounds (default 12).
 */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe.runIf(POSIX)('chaos test', () => {
  const seed = Number(process.env.CHAOS_SEED ?? Math.floor(Math.random() * 1e9));
  const rounds = Number(process.env.CHAOS_ROUNDS ?? 12);
  const ws = new Workspace();
  let svc: Service | undefined;

  afterAll(async () => {
    if (svc && !svc.exited) await svc.kill();
    ws.cleanup();
  });

  it(`the guarantee holds after ${rounds} random crashes (seed ${seed})`, { timeout: 300_000 }, async () => {
    console.log(`chaos seed: ${seed} (re-run with CHAOS_SEED=${seed})`);
    const rnd = mulberry32(seed);
    const between = (lo: number, hi: number) => Math.floor(lo + rnd() * (hi - lo));
    const actions: string[] = [];

    svc = await Service.start(ws);
    await svc.waitHealthy();
    for (const s of [
      { name: 'fast-flaky', interval_seconds: 1, command: ws.markerCommand(0.3, 3) },
      { name: 'slow-overlapping', interval_seconds: 1, command: ws.markerCommand(1.2) },
      { name: 'medium-flaky', interval_seconds: 2, command: ws.markerCommand(0.6, 2) },
    ]) {
      expect((await svc.api('POST', '/v1/schedules', s)).status).toBe(201);
    }
    await sleep(between(500, 2500));
    await svc.kill();
    actions.push('kill');

    for (let round = 0; round < rounds; round++) {
      const r = rnd();
      if (r < 0.3) {
        const fault = FAULT_POINTS[between(0, FAULT_POINTS.length)] as FaultPoint;
        svc = await Service.start(ws, { fault });
        // The crash comes when execution reaches the point; if it doesn't within 10 s, kill anyway.
        await svc.waitExit(10_000).catch(() => svc?.kill());
        actions.push(`fault:${fault}`);
      } else {
        svc = await Service.start(ws);
        await svc.waitHealthy();
        await sleep(between(200, 2500));
        if (r < 0.85) {
          await svc.kill();
          actions.push('kill');
        } else {
          await svc.stop();
          actions.push('stop');
        }
      }
    }

    // Final clean run: recovery settles everything, re-queued runs finish, then a graceful stop.
    svc = await Service.start(ws);
    await svc.waitHealthy();
    await sleep(3000);
    await svc.stop();
    await sleep(300);
    ws.killLeftovers(); // orphans that recovery couldn't find (crash before the pid was saved)
    await sleep(200);

    const violations = checkGuarantee(ws);
    const { runs, attempts } = snapshot(ws);
    const summary = {
      seed,
      actions: actions.join(' '),
      runs: runs.length,
      attempts: attempts.length,
      crashInterrupted: attempts.filter((a) => a.interrupt_cause === 'crash').length,
      byStatus: runs.reduce<Record<string, number>>((acc, x) => ({ ...acc, [x.status]: (acc[x.status] ?? 0) + 1 }), {}),
    };
    console.log('chaos summary:', JSON.stringify(summary));

    expect(violations, JSON.stringify(summary)).toEqual([]);
    // The test must actually have broken things, or it proves nothing.
    expect(summary.crashInterrupted, JSON.stringify(summary)).toBeGreaterThan(0);
    expect(runs.some((x) => x.status === 'succeeded')).toBe(true);
    expect(runs.some((x) => x.status === 'failed')).toBe(true);
  });
});
