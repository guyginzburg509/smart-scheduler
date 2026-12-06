import { z } from 'zod';
import { FAULT_POINTS } from './faults.js';

/** The token docker-compose falls back to when API_TOKEN is not set. The service warns when it is used. */
export const DEFAULT_DEV_TOKEN = 'change-me-local-dev-token';

const int = (min: number, max: number, def: number) => z.coerce.number().int().min(min).max(max).default(def);
const bool = z
  .enum(['true', 'false'])
  .default('false')
  .transform((v) => v === 'true');

const ConfigSchema = z
  .object({
    BIND_HOST: z.string().min(1).default('0.0.0.0'),
    PORT: int(1, 65535, 8080),
    DB_PATH: z.string().min(1).default('./data/scheduler.db'),
    API_TOKEN: z.string().optional(),
    AUTH_DISABLED: bool,
    LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
    /** Global cap on commands running at once. Runs that don't fit wait durably as `pending`. */
    MAX_CONCURRENT_RUNS: int(1, 256, 8),
    /** A run whose attempts were interrupted by this many crashes becomes `abandoned` (poison-pill guard). */
    MAX_CRASH_ATTEMPTS: int(1, 100, 3),
    /** On SIGTERM: how long running commands get to finish before they are interrupted. */
    SHUTDOWN_GRACE_SECONDS: int(0, 3600, 30),
    /** After SIGTERM to a command's process group (timeout or shutdown), wait this long before SIGKILL. */
    KILL_GRACE_SECONDS: int(0, 300, 10),
    /** The tick loop never sleeps longer than this. */
    MAX_TICK_MS: int(50, 60_000, 1000),
    /** Failed ticks in a row before the service exits so it restarts (DESIGN.md §6.8b). */
    MAX_TICK_FAILURES: int(1, 10_000, 30),
    /** Max `missed` rows written per schedule per catch-up (protects the DB after a long outage). */
    MISSED_ROWS_CAP: int(0, 10_000, 100),
    SCHEDULER_SHELL: z.string().min(1).default('/bin/sh'),
    /** Test-only crash point (see faults.ts). Never set in production. */
    SCHEDULER_FAULT: z.enum(FAULT_POINTS).optional(),
  })
  .superRefine((c, ctx) => {
    if (!c.AUTH_DISABLED && (!c.API_TOKEN || c.API_TOKEN.length < 16)) {
      ctx.addIssue({
        code: 'custom',
        path: ['API_TOKEN'],
        message: 'API_TOKEN must be set (at least 16 characters), or set AUTH_DISABLED=true explicitly',
      });
    }
  });

export type Config = z.infer<typeof ConfigSchema>;

export class ConfigError extends Error {}

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const parsed = ConfigSchema.safeParse(env);
  if (!parsed.success) {
    const lines = parsed.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`);
    throw new ConfigError(`Invalid configuration:\n${lines.join('\n')}`);
  }
  return parsed.data;
}
