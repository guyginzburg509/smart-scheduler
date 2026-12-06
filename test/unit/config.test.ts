import { describe, expect, it, vi } from 'vitest';
import { systemClock } from '../../src/clock.js';
import { ConfigError, loadConfig } from '../../src/config.js';
import { createFaultInjector, noFaults } from '../../src/faults.js';
import { idempotencyKey, newId } from '../../src/ids.js';
import { AppError, notFound } from '../../src/errors.js';

const TOKEN = 'a-long-enough-token-123';

describe('config', () => {
  it('applies defaults', () => {
    const c = loadConfig({ API_TOKEN: TOKEN });
    expect(c).toMatchObject({
      BIND_HOST: '0.0.0.0',
      PORT: 8080,
      AUTH_DISABLED: false,
      MAX_CONCURRENT_RUNS: 8,
      MAX_CRASH_ATTEMPTS: 3,
      MAX_TICK_FAILURES: 30,
      SCHEDULER_SHELL: '/bin/sh',
    });
    expect(c.SCHEDULER_FAULT).toBeUndefined();
  });

  it('parses numbers and booleans from strings', () => {
    const c = loadConfig({ API_TOKEN: TOKEN, PORT: '9000', AUTH_DISABLED: 'false', SCHEDULER_FAULT: 'after_claim' });
    expect(c.PORT).toBe(9000);
    expect(c.SCHEDULER_FAULT).toBe('after_claim');
  });

  it('refuses to start without a token unless auth is disabled explicitly', () => {
    expect(() => loadConfig({})).toThrow(ConfigError);
    expect(() => loadConfig({ API_TOKEN: 'short' })).toThrow(/API_TOKEN must be set/);
    expect(loadConfig({ AUTH_DISABLED: 'true' }).AUTH_DISABLED).toBe(true);
  });

  it('lists every invalid setting', () => {
    expect(() => loadConfig({ API_TOKEN: TOKEN, PORT: '0', LOG_LEVEL: 'loud', SCHEDULER_FAULT: 'nope' })).toThrow(
      /PORT[\s\S]*LOG_LEVEL[\s\S]*SCHEDULER_FAULT/,
    );
  });

  it('reads process.env by default', () => {
    vi.stubEnv('API_TOKEN', TOKEN);
    expect(loadConfig().API_TOKEN).toBe(TOKEN);
    vi.unstubAllEnvs();
  });
});

describe('faults', () => {
  it('is a no-op when no fault point is configured', () => {
    expect(createFaultInjector(undefined)).toBe(noFaults);
    expect(noFaults('after_claim')).toBeUndefined();
  });

  it('crashes only at the configured point', () => {
    const crash = vi.fn();
    const f = createFaultInjector('after_start', crash);
    f('after_claim');
    expect(crash).not.toHaveBeenCalled();
    f('after_start');
    expect(crash).toHaveBeenCalledTimes(1);
  });

  it('the default crash is a SIGKILL of the service itself', () => {
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => true);
    createFaultInjector('after_spawn')('after_spawn');
    expect(kill).toHaveBeenCalledWith(process.pid, 'SIGKILL');
    kill.mockRestore();
  });
});

describe('ids, clock, errors', () => {
  it('UUIDv7 ids sort by creation time', () => {
    const a = newId();
    const b = newId();
    expect(a < b).toBe(true);
  });

  it('the idempotency key is stable per (schedule, due time)', () => {
    expect(idempotencyKey('s1', Date.UTC(2026, 0, 1))).toBe('s1:2026-01-01T00:00:00.000Z');
  });

  it('system clock', () => {
    expect(Math.abs(systemClock.now() - Date.now())).toBeLessThan(1000);
    expect(systemClock.monotonic()).toBeGreaterThan(0);
  });

  it('AppError carries HTTP meaning', () => {
    const e = notFound('schedule');
    expect(e).toBeInstanceOf(AppError);
    expect([e.status, e.code, e.message]).toEqual([404, 'not_found', 'schedule not found']);
  });
});
