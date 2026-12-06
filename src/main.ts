import pino from 'pino';
import { buildApp } from './api/server.js';
import { systemClock } from './clock.js';
import { ConfigError, DEFAULT_DEV_TOKEN, loadConfig, type Config } from './config.js';
import { openDatabase } from './db/database.js';
import { Executor } from './executor/executor.js';
import { linuxProcessProbe } from './executor/processProbe.js';
import { ShellSpawner } from './executor/spawner.js';
import { createFaultInjector } from './faults.js';
import { newId } from './ids.js';
import { recover } from './recovery/recovery.js';
import { Repository } from './repo/repository.js';
import { Scheduler } from './scheduler/scheduler.js';
import { ScheduleService } from './service/scheduleService.js';

/** Exit code when a result can't be saved: restart, and let boot recovery re-run the job. */
const EXIT_FATAL = 70;

async function main(config: Config): Promise<void> {
  const bootId = newId();
  const log = pino({
    level: config.LOG_LEVEL,
    base: { service: 'smart-scheduler', boot_id: bootId },
    redact: ['req.headers.authorization'],
  });

  const fatal = (err: unknown, context: Record<string, unknown>): never => {
    log.fatal({ err, ...context }, 'fatal error; exiting so that boot recovery runs on restart');
    process.exit(EXIT_FATAL);
  };
  process.on('uncaughtException', (err) => fatal(err, { event: 'process.uncaught_exception' }));
  process.on('unhandledRejection', (err) => fatal(err, { event: 'process.unhandled_rejection' }));

  if (config.AUTH_DISABLED) log.warn({ event: 'config.auth_disabled' }, 'AUTH IS DISABLED: anyone who can reach the port can run commands');
  if (config.API_TOKEN === DEFAULT_DEV_TOKEN) log.warn({ event: 'config.default_token' }, 'using the default development API token; set API_TOKEN');
  if (config.SCHEDULER_FAULT) log.warn({ event: 'config.fault_injection', fault: config.SCHEDULER_FAULT }, 'TEST FAULT INJECTION ENABLED');

  // 1. Database: open, integrity check, migrate. Fails fast.
  const db = openDatabase(config.DB_PATH);
  const repo = new Repository(db);
  repo.setMeta('last_boot_id', bootId);
  log.info({ event: 'boot', db_path: config.DB_PATH }, 'database ready');

  // 2. Recovery, before anything starts claiming or running.
  recover(repo, linuxProcessProbe, systemClock, log, { bootId, maxCrashAttempts: config.MAX_CRASH_ATTEMPTS });

  // 3. Executor, scheduler, API.
  const fault = createFaultInjector(config.SCHEDULER_FAULT);
  const executor = new Executor(
    repo,
    systemClock,
    log,
    fault,
    new ShellSpawner(config.SCHEDULER_SHELL),
    linuxProcessProbe,
    {
      bootId,
      maxConcurrent: config.MAX_CONCURRENT_RUNS,
      killGraceMs: config.KILL_GRACE_SECONDS * 1000,
      baseEnv: {
        PATH: process.env.PATH ?? '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
        HOME: process.env.HOME ?? '/tmp',
        LANG: process.env.LANG ?? 'C.UTF-8',
      },
    },
    fatal,
  );
  const scheduler = new Scheduler(
    repo,
    systemClock,
    log,
    fault,
    { maxTickMs: config.MAX_TICK_MS, missedRowsCap: config.MISSED_ROWS_CAP, maxConsecutiveFailures: config.MAX_TICK_FAILURES },
    () => executor.pump(),
    fatal,
  );
  const service = new ScheduleService(repo, systemClock, log, () => scheduler.wake());

  const staleTickMs = Math.max(10_000, config.MAX_TICK_MS * 5);
  const app = buildApp({
    service,
    log,
    apiToken: config.AUTH_DISABLED ? null : (config.API_TOKEN as string),
    health: () => {
      let dbOk = true;
      try {
        repo.ping();
      } catch {
        dbOk = false;
      }
      const last = scheduler.lastTickAt;
      const tickAgeMs = last === null ? null : systemClock.now() - last;
      const tickOk = tickAgeMs !== null && tickAgeMs <= staleTickMs;
      return {
        ok: dbOk && tickOk,
        details: { boot_id: bootId, db: dbOk ? 'ok' : 'error', last_tick_age_ms: tickAgeMs, active_runs: executor.activeCount },
      };
    },
  });

  // Listen BEFORE running anything: if the port is taken, the process exits here having started
  // no job. Starting jobs first would leave a just-started command orphaned by that exit, and its
  // re-attempt on the next boot would be a duplicate for nothing. /healthz answers 503 for the few
  // milliseconds until the first tick.
  await app.listen({ host: config.BIND_HOST, port: config.PORT });
  executor.pump(); // runs left pending by an earlier boot go first
  scheduler.start();
  log.info({ event: 'ready', port: config.PORT }, 'scheduler ready');

  // 4. Graceful shutdown (deploys): DESIGN.md §4.6. A second signal exits at once.
  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) {
      log.warn({ event: 'shutdown.forced', signal }, 'second signal; exiting now');
      process.exit(1);
    }
    shuttingDown = true;
    log.info({ event: 'shutdown.started', signal }, 'shutting down');
    scheduler.stop();
    await app.close();
    await executor.shutdown(config.SHUTDOWN_GRACE_SECONDS * 1000);
    db.close();
    log.info({ event: 'shutdown.done' }, 'shutdown complete');
    process.exit(0);
  };
  process.on('SIGTERM', (s) => void shutdown(s));
  process.on('SIGINT', (s) => void shutdown(s));
}

let config: Config;
try {
  config = loadConfig();
} catch (err) {
  console.error(err instanceof ConfigError ? err.message : err);
  process.exit(2);
}
main(config).catch((err: unknown) => {
  console.error('startup failed:', err);
  process.exit(1);
});
