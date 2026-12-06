import { z } from 'zod';
import { cronProblem, isValidTimeZone, type Timing } from './timing.js';

export type ScheduleStatus = 'active' | 'paused';

/** What a caller defines. Changing any of these fields is a new `revision`. */
export interface ScheduleDefinition {
  name: string;
  cron: string | null;
  intervalSeconds: number | null;
  timezone: string;
  command: string;
  env: Record<string, string>;
  secretEnv: Record<string, string>;
  cwd: string | null;
  timeoutSeconds: number;
}

export interface Schedule extends ScheduleDefinition {
  id: string;
  status: ScheduleStatus;
  revision: number;
  anchorAt: number;
  nextDueAt: number | null;
  createdAt: number;
  updatedAt: number;
  deletedAt: number | null;
}

export const timingOf = (s: Pick<Schedule, 'cron' | 'intervalSeconds' | 'timezone' | 'anchorAt'>): Timing => ({
  cron: s.cron,
  intervalSeconds: s.intervalSeconds,
  timezone: s.timezone,
  anchorAt: s.anchorAt,
});

export const sameTiming = (a: ScheduleDefinition, b: ScheduleDefinition): boolean =>
  a.cron === b.cron && a.intervalSeconds === b.intervalSeconds && a.timezone === b.timezone;

const sameMap = (a: Record<string, string>, b: Record<string, string>): boolean => {
  const ka = Object.keys(a);
  return ka.length === Object.keys(b).length && ka.every((k) => Object.hasOwn(b, k) && a[k] === b[k]);
};

export const sameDefinition = (a: ScheduleDefinition, b: ScheduleDefinition): boolean =>
  a.name === b.name &&
  sameTiming(a, b) &&
  a.command === b.command &&
  a.cwd === b.cwd &&
  a.timeoutSeconds === b.timeoutSeconds &&
  sameMap(a.env, b.env) &&
  sameMap(a.secretEnv, b.secretEnv);

// ---------------------------------------------------------------------------------------------
// Input validation (API and import). Strict: unknown fields are an error, not silently dropped.
// ---------------------------------------------------------------------------------------------

/** Slug format: no spaces, capitals or look-alike characters (DESIGN.md §3.4). */
export const NAME_PATTERN = /^[a-z0-9][a-z0-9._-]{0,99}$/;
const ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
export const RESERVED_ENV_PREFIX = 'SCHEDULER_';
const MAX_ENV_KEYS = 100;

/** Keys are checked here rather than with a key schema, so each bad key gets its own clear message. */
const envMap = <V extends z.ZodType>(value: V) =>
  z.record(z.string(), value).superRefine((m, ctx) => {
    const keys = Object.keys(m);
    if (keys.length > MAX_ENV_KEYS) ctx.addIssue({ code: 'custom', message: `at most ${MAX_ENV_KEYS} variables` });
    for (const k of keys) {
      if (!ENV_KEY_PATTERN.test(k)) {
        ctx.addIssue({ code: 'custom', path: [k], message: 'must be a valid environment variable name' });
      } else if (k.startsWith(RESERVED_ENV_PREFIX)) {
        ctx.addIssue({ code: 'custom', path: [k], message: `names starting with ${RESERVED_ENV_PREFIX} are reserved` });
      }
    }
  });

/** A NUL byte can't be passed to a process (spawn would throw), so it is rejected at the door. */
const noNul = (s: string) => !s.includes('\0');
const NUL_MESSAGE = 'must not contain NUL bytes';

const envValue = z.string().max(4096).refine(noNul, NUL_MESSAGE);

/**
 * @param secretValue in an import, a secret value may be `null`, meaning "keep the value the
 * target environment already has" (DESIGN.md §6.32).
 */
const makeScheduleInput = <V extends z.ZodType<string | null>>(secretValue: V) =>
  z
    .strictObject({
      name: z.string().regex(NAME_PATTERN, 'must match ^[a-z0-9][a-z0-9._-]{0,99}$'),
      cron: z.string().trim().min(1).max(200).nullish(),
      interval_seconds: z
        .int()
        .min(1)
        .max(10 * 365 * 24 * 3600)
        .nullish(),
      timezone: z.string().refine(isValidTimeZone, 'unknown IANA timezone').default('UTC'),
      command: z
        .string()
        .max(8192)
        .refine((c) => c.trim().length > 0, 'must not be empty')
        .refine(noNul, NUL_MESSAGE),
      env: envMap(envValue).default({}),
      secret_env: envMap(secretValue).default({}),
      cwd: z
        .string()
        .max(1024)
        .refine((p) => p.startsWith('/'), 'must be an absolute path')
        .refine(noNul, NUL_MESSAGE)
        .nullish(),
      timeout_seconds: z
        .int()
        .min(1)
        .max(7 * 24 * 3600)
        .default(3600),
      status: z.enum(['active', 'paused']).default('active'),
    })
    .superRefine((s, ctx) => {
      const hasCron = s.cron != null;
      const hasInterval = s.interval_seconds != null;
      if (hasCron === hasInterval) {
        ctx.addIssue({ code: 'custom', path: ['cron'], message: 'exactly one of cron or interval_seconds is required' });
        return;
      }
      if (hasCron) {
        const problem = cronProblem(s.cron as string, s.timezone, Date.now());
        if (problem) ctx.addIssue({ code: 'custom', path: ['cron'], message: problem });
      }
    });

export const ScheduleInput = makeScheduleInput(envValue);
export const ImportScheduleInput = makeScheduleInput(envValue.nullable());
export type ScheduleInput = z.infer<typeof ScheduleInput>;
export type ImportScheduleInput = z.infer<typeof ImportScheduleInput>;

export const ImportDocument = z.strictObject({
  version: z.literal(1),
  exported_at: z.string().optional(),
  schedules: z.array(ImportScheduleInput).max(1000),
});
export type ImportDocument = z.infer<typeof ImportDocument>;

/** Maps validated API input to the domain definition. */
export function toDefinition(
  input: Omit<ScheduleInput, 'secret_env' | 'status'>,
  secretEnv: Record<string, string>,
): ScheduleDefinition {
  return {
    name: input.name,
    cron: input.cron ?? null,
    intervalSeconds: input.interval_seconds ?? null,
    timezone: input.timezone,
    command: input.command,
    env: input.env,
    secretEnv,
    cwd: input.cwd ?? null,
    timeoutSeconds: input.timeout_seconds,
  };
}
