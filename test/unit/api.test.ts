import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { decodeCursor, encodeCursor, RunCursor } from '../../src/api/pagination.js';
import { buildApp, type Health } from '../../src/api/server.js';
import { idempotencyKey, newId } from '../../src/ids.js';
import type { Repository } from '../../src/repo/repository.js';
import { ScheduleService } from '../../src/service/scheduleService.js';
import { FakeClock, captureLogger, memoryRepo } from '../helpers/fakes.js';

const TOKEN = 'test-token-0123456789';
const auth = { authorization: `Bearer ${TOKEN}` };
let app: FastifyInstance;
let repo: Repository;
let svc: ScheduleService;
let clock: FakeClock;
let logs: ReturnType<typeof captureLogger>;
let health: Health;

function build(apiToken: string | null = TOKEN) {
  logs = captureLogger();
  app = buildApp({ service: svc, log: logs.log, apiToken, health: () => health });
}

beforeEach(() => {
  clock = new FakeClock();
  repo = memoryRepo().repo;
  svc = new ScheduleService(repo, clock, captureLogger().log, () => {});
  health = { ok: true, details: { db: 'ok' } };
  build();
});
afterEach(async () => {
  await app.close();
});

const req = (method: 'GET' | 'POST' | 'DELETE', url: string, payload?: unknown, headers: Record<string, string> = auth) =>
  app.inject({ method, url, headers, ...(payload !== undefined ? { payload: payload as any } : {}) });
const create = async (name = 'nightly', extra: object = {}) => (await req('POST', '/v1/schedules', { name, interval_seconds: 60, command: 'echo hi', ...extra })).json();

describe('auth', () => {
  it('rejects a missing or wrong token on every route except /healthz', async () => {
    const variants: Record<string, string>[] = [{}, { authorization: 'Bearer wrong' }, { authorization: TOKEN }];
    for (const headers of variants) {
      const r = await req('GET', '/v1/schedules', undefined, headers);
      expect(r.statusCode).toBe(401);
      expect(r.headers['www-authenticate']).toBe('Bearer');
      expect(r.json().error.code).toBe('unauthorized');
    }
    expect((await req('GET', '/healthz', undefined, {})).statusCode).toBe(200);
    expect((await req('GET', '/v1/schedules')).statusCode).toBe(200);
  });

  it('can be disabled explicitly', async () => {
    await app.close();
    build(null);
    expect((await req('GET', '/v1/schedules', undefined, {})).statusCode).toBe(200);
  });
});

describe('health', () => {
  it('200 when healthy, 503 when not', async () => {
    expect((await req('GET', '/healthz')).json()).toEqual({ status: 'ok', db: 'ok' });
    health = { ok: false, details: { db: 'error' } };
    const r = await req('GET', '/healthz');
    expect([r.statusCode, r.json().status]).toEqual([503, 'unhealthy']);
  });
});

describe('schedules', () => {
  it('create: 201, then 200 for the identical retry, 409 for a conflicting one; secrets never returned', async () => {
    const r1 = await req('POST', '/v1/schedules', { name: 'a', interval_seconds: 60, command: 'x', secret_env: { PW: 'p' } });
    expect(r1.statusCode).toBe(201);
    expect(r1.json()).toMatchObject({ name: 'a', status: 'active', secret_env_keys: ['PW'], next_due_at: new Date(clock.t + 60_000).toISOString() });
    expect(JSON.stringify(r1.json())).not.toContain('"p"');
    expect((await req('POST', '/v1/schedules', { name: 'a', interval_seconds: 60, command: 'x', secret_env: { PW: 'p' } })).statusCode).toBe(200);
    expect((await req('POST', '/v1/schedules', { name: 'a', interval_seconds: 5, command: 'x' })).statusCode).toBe(409);
  });

  it('validation errors list every problem', async () => {
    const r = await req('POST', '/v1/schedules', { name: 'Bad Name', interval_seconds: 0, command: 'x', extra: 1 });
    expect(r.statusCode).toBe(400);
    expect(r.json().error.code).toBe('validation_error');
    expect(r.json().error.details.map((d: any) => d.path)).toEqual(expect.arrayContaining(['name', 'interval_seconds']));
  });

  it('malformed JSON, oversized body and wrong content type get stable error codes', async () => {
    const bad = await app.inject({ method: 'POST', url: '/v1/schedules', headers: { ...auth, 'content-type': 'application/json' }, payload: '{nope' });
    expect([bad.statusCode, bad.json().error.code]).toEqual([400, 'bad_request']);
    const big = await app.inject({ method: 'POST', url: '/v1/schedules', headers: { ...auth, 'content-type': 'application/json' }, payload: `"${'a'.repeat(1_100_000)}"` });
    expect([big.statusCode, big.json().error.code]).toEqual([413, 'payload_too_large']);
    const xml = await app.inject({ method: 'POST', url: '/v1/schedules', headers: { ...auth, 'content-type': 'application/xml' }, payload: '<a/>' });
    expect([xml.statusCode, xml.json().error.code]).toEqual([415, 'unsupported_media_type']);
  });

  it('a framework 4xx without a mapped code falls back to bad_request', async () => {
    await app.close();
    build();
    app.get('/teapot', async () => {
      throw Object.assign(new Error('short and stout'), { statusCode: 418 });
    });
    const r = await req('GET', '/teapot');
    expect([r.statusCode, r.json().error.code]).toEqual([418, 'bad_request']);
  });

  it('unexpected errors are a 500 with no internals, and are logged', async () => {
    vi.spyOn(svc, 'list').mockImplementation(() => {
      throw new Error('secret internal detail');
    });
    const r = await req('GET', '/v1/schedules');
    expect(r.statusCode).toBe(500);
    expect(r.json()).toEqual({ error: { code: 'internal_error', message: 'internal error' } });
    expect(logs.lines.some((l) => l.msg === 'unhandled error')).toBe(true);
  });

  it('get, pause, resume, delete', async () => {
    const s = await create();
    expect((await req('GET', `/v1/schedules/${s.id}`)).json().id).toBe(s.id);
    expect((await req('POST', `/v1/schedules/${s.id}/pause`)).json()).toMatchObject({ status: 'paused', next_due_at: null });
    expect((await req('POST', `/v1/schedules/${s.id}/resume`)).json().status).toBe('active');
    expect((await req('DELETE', `/v1/schedules/${s.id}`)).statusCode).toBe(204);
    expect((await req('GET', `/v1/schedules/${s.id}`)).statusCode).toBe(404);
    expect((await req('GET', '/v1/nope')).json().error.code).toBe('route_not_found');
  });

  it('lists with filters and cursor pages', async () => {
    const a = await create('a');
    const b = await create('b');
    const c = await create('c');
    await req('POST', `/v1/schedules/${b.id}/pause`);
    const p1 = (await req('GET', '/v1/schedules?limit=2')).json();
    expect(p1.items.map((x: any) => x.name)).toEqual(['c', 'b']);
    const p2 = (await req('GET', `/v1/schedules?limit=2&cursor=${p1.next_cursor}`)).json();
    expect([p2.items.map((x: any) => x.name), p2.next_cursor]).toEqual([['a'], null]);
    expect((await req('GET', '/v1/schedules?status=paused')).json().items.map((x: any) => x.id)).toEqual([b.id]);
    expect((await req('GET', '/v1/schedules?limit=0')).statusCode).toBe(400);
    expect((await req('GET', '/v1/schedules?cursor=%%%')).json().error.code).toBe('invalid_cursor');
    expect([a.id, c.id]).toHaveLength(2);
  });
});

describe('runs', () => {
  it('history is newest first with cursor pages; a run shows its attempts', async () => {
    const s = await create();
    const ids: string[] = [];
    for (const d of [1000, 2000, 3000]) {
      const id = newId();
      ids.push(id);
      repo.insertRun({ id, scheduleId: s.id, dueAt: d, scheduleRevision: 1, idempotencyKey: idempotencyKey(s.id, d), status: 'pending', statusReason: null, finishedAt: null, createdAt: clock.t });
    }
    repo.markRunRunning(ids[2] as string, 'a1', 1);
    repo.insertAttempt({ id: 'a1', runId: ids[2] as string, attemptNo: 1, bootId: 'b', startedAt: 3500 });
    repo.finishAttempt('a1', { status: 'failed', finishedAt: 3600, durationMs: 100, exitCode: 2, signal: null, error: null });
    repo.finishRun(ids[2] as string, 'failed', 'exit code 2', 3600);

    const p1 = (await req('GET', `/v1/schedules/${s.id}/runs?limit=2`)).json();
    expect(p1.items.map((r: any) => r.id)).toEqual([ids[2], ids[1]]);
    expect(p1.items[0]).toMatchObject({ status: 'failed', success: false, exit_code: 2, duration_ms: 100, lateness_ms: 500, attempt_count: 1, possible_duplicate: false });
    const p2 = (await req('GET', `/v1/schedules/${s.id}/runs?limit=2&cursor=${p1.next_cursor}`)).json();
    expect([p2.items.map((r: any) => r.id), p2.next_cursor]).toEqual([[ids[0]], null]);
    expect(p2.items[0]).toMatchObject({ started_at: null, lateness_ms: null });

    const detail = (await req('GET', `/v1/runs/${ids[2]}`)).json();
    expect(detail.attempts).toEqual([expect.objectContaining({ attempt_no: 1, status: 'failed', exit_code: 2, boot_id: 'b' })]);
    expect((await req('GET', `/v1/schedules/missing/runs`)).statusCode).toBe(404);
  });
});

describe('export / import', () => {
  it('export hides secrets unless asked, and logs an audit event when asked', async () => {
    await create('a', { secret_env: { PW: 'p' } });
    expect((await req('GET', '/v1/export')).json().schedules[0].secret_env).toEqual({ PW: null });
    expect((await req('GET', '/v1/export?include_secrets=true')).json().schedules[0].secret_env).toEqual({ PW: 'p' });
    expect(logs.events('audit.export_with_secrets')).toHaveLength(1);
  });

  it('import with mode and dry_run', async () => {
    const doc = { version: 1, schedules: [{ name: 'x', interval_seconds: 5, command: 'x' }] };
    expect((await req('POST', '/v1/import?dry_run=true', doc)).json()).toMatchObject({ dry_run: true, created: ['x'] });
    expect((await req('POST', '/v1/import?mode=create_only', doc)).json()).toMatchObject({ created: ['x'] });
    expect((await req('POST', '/v1/import?mode=bogus', doc)).statusCode).toBe(400);
  });
});

describe('pagination helpers', () => {
  it('round-trips and rejects garbage or wrong shapes', () => {
    expect(decodeCursor(encodeCursor({ d: 5, i: 'x' }), RunCursor)).toEqual({ d: 5, i: 'x' });
    expect(() => decodeCursor('!!!', RunCursor)).toThrow(/cursor is not valid/);
    expect(() => decodeCursor(encodeCursor({ d: 'no' }), RunCursor)).toThrow(/cursor is not valid/);
  });
});
