import { createHash, timingSafeEqual } from 'node:crypto';
import Fastify, { type FastifyBaseLogger, type FastifyError, type FastifyInstance } from 'fastify';
import type { Logger } from 'pino';
import { z, ZodError } from 'zod';
import { AppError } from '../errors.js';
import type { ScheduleService } from '../service/scheduleService.js';
import { PageQuery, RunCursor, ScheduleCursor, decodeCursor, encodeCursor } from './pagination.js';
import { attemptView, runView, scheduleView } from './views.js';

export interface Health {
  ok: boolean;
  details: Record<string, unknown>;
}

export interface AppDeps {
  service: ScheduleService;
  health: () => Health;
  log: Logger;
  /** Bearer token; `null` only when auth was explicitly disabled (AUTH_DISABLED=true). */
  apiToken: string | null;
}

const IdParams = z.object({ id: z.string().min(1).max(64) });
const ListSchedulesQuery = z.object({ ...PageQuery, status: z.enum(['active', 'paused']).optional() });
const ListRunsQuery = z.object(PageQuery);
const ExportQuery = z.object({ include_secrets: z.enum(['true', 'false']).default('false') });
const ImportQuery = z.object({
  mode: z.enum(['upsert', 'create_only']).default('upsert'),
  dry_run: z.enum(['true', 'false']).default('false'),
});

const digest = (s: string) => createHash('sha256').update(s).digest();

const FRAMEWORK_ERROR_CODES: Record<number, string> = {
  400: 'bad_request',
  413: 'payload_too_large',
  415: 'unsupported_media_type',
};

/** Builds the HTTP API. Every route except /healthz requires `Authorization: Bearer <API_TOKEN>`. */
export function buildApp(deps: AppDeps): FastifyInstance {
  const app: FastifyInstance = Fastify({
    loggerInstance: deps.log as FastifyBaseLogger,
    bodyLimit: 1024 * 1024,
  });

  const expected = deps.apiToken === null ? null : digest(`Bearer ${deps.apiToken}`);
  app.addHook('onRequest', async (req, reply) => {
    if (expected === null || req.url === '/healthz') return;
    const header = req.headers.authorization;
    // Compare fixed-length digests in constant time: no timing hint about the token.
    if (header === undefined || !timingSafeEqual(digest(header), expected)) {
      reply.header('www-authenticate', 'Bearer');
      throw new AppError(401, 'unauthorized', 'missing or invalid bearer token');
    }
  });

  app.setErrorHandler((err: FastifyError | AppError | ZodError | Error, req, reply) => {
    if (err instanceof AppError) {
      return reply.status(err.status).send({ error: { code: err.code, message: err.message, details: err.details } });
    }
    if (err instanceof ZodError) {
      const details = err.issues.map((i) => ({ path: i.path.join('.'), message: i.message }));
      return reply.status(400).send({ error: { code: 'validation_error', message: 'request is not valid', details } });
    }
    const status = (err as FastifyError).statusCode;
    if (status !== undefined && status >= 400 && status < 500) {
      // Framework errors (bad JSON, body too large, wrong content type): stable codes, not Fastify's internal ones.
      return reply.status(status).send({ error: { code: FRAMEWORK_ERROR_CODES[status] ?? 'bad_request', message: err.message } });
    }
    req.log.error({ err }, 'unhandled error');
    return reply.status(500).send({ error: { code: 'internal_error', message: 'internal error' } });
  });

  app.setNotFoundHandler((_req, reply) =>
    reply.status(404).send({ error: { code: 'route_not_found', message: 'no such route' } }),
  );

  const { service } = deps;

  // Polled every few seconds by the container healthcheck: log only problems.
  app.get('/healthz', { logLevel: 'warn' }, async (_req, reply) => {
    const h = deps.health();
    return reply.status(h.ok ? 200 : 503).send({ status: h.ok ? 'ok' : 'unhealthy', ...h.details });
  });

  // --- schedules --------------------------------------------------------------------------------

  app.post('/v1/schedules', async (req, reply) => {
    const { schedule, created } = service.create(req.body);
    return reply.status(created ? 201 : 200).send(scheduleView(schedule));
  });

  app.get('/v1/schedules', async (req) => {
    const q = ListSchedulesQuery.parse(req.query);
    const before = q.cursor === undefined ? undefined : decodeCursor(q.cursor, ScheduleCursor).i;
    const items = service.list({ status: q.status, beforeId: before, limit: q.limit });
    const last = items.at(-1);
    return {
      items: items.map(scheduleView),
      next_cursor: items.length === q.limit && last ? encodeCursor({ i: last.id }) : null,
    };
  });

  app.get('/v1/schedules/:id', async (req) => scheduleView(service.get(IdParams.parse(req.params).id)));

  app.post('/v1/schedules/:id/pause', async (req) => scheduleView(service.pause(IdParams.parse(req.params).id)));

  app.post('/v1/schedules/:id/resume', async (req) => scheduleView(service.resume(IdParams.parse(req.params).id)));

  app.delete('/v1/schedules/:id', async (req, reply) => {
    service.delete(IdParams.parse(req.params).id);
    return reply.status(204).send();
  });

  // --- runs -------------------------------------------------------------------------------------

  app.get('/v1/schedules/:id/runs', async (req) => {
    const { id } = IdParams.parse(req.params);
    const q = ListRunsQuery.parse(req.query);
    const c = q.cursor === undefined ? undefined : decodeCursor(q.cursor, RunCursor);
    const items = service.listRuns(id, { before: c && { dueAt: c.d, id: c.i }, limit: q.limit });
    const last = items.at(-1);
    return {
      items: items.map(runView),
      next_cursor: items.length === q.limit && last ? encodeCursor({ d: last.dueAt, i: last.id }) : null,
    };
  });

  app.get('/v1/runs/:id', async (req) => {
    const { run, attempts } = service.getRun(IdParams.parse(req.params).id);
    return { ...runView(run), attempts: attempts.map(attemptView) };
  });

  // --- export / import --------------------------------------------------------------------------

  app.get('/v1/export', async (req) => {
    const includeSecrets = ExportQuery.parse(req.query).include_secrets === 'true';
    if (includeSecrets) req.log.warn({ event: 'audit.export_with_secrets' }, 'schedules exported WITH secret values');
    return service.export(includeSecrets);
  });

  app.post('/v1/import', async (req) => {
    const q = ImportQuery.parse(req.query);
    return service.import(req.body, { mode: q.mode, dryRun: q.dry_run === 'true' });
  });

  return app;
}
