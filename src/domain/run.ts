/** A run is one due time of one schedule. Exactly one row per (schedule_id, due_at). */
export type RunStatus =
  | 'pending'
  | 'running'
  | 'succeeded'
  | 'failed'
  | 'timed_out'
  | 'skipped'
  | 'missed'
  | 'canceled'
  | 'abandoned';

/** An attempt is one physical execution of a run's command. */
export type AttemptStatus = 'running' | 'succeeded' | 'failed' | 'timed_out' | 'interrupted' | 'spawn_failed';
export type InterruptCause = 'crash' | 'shutdown';

export interface Run {
  id: string;
  scheduleId: string;
  dueAt: number;
  scheduleRevision: number;
  idempotencyKey: string;
  status: RunStatus;
  statusReason: string | null;
  attemptCount: number;
  lastAttemptId: string | null;
  finishedAt: number | null;
  createdAt: number;
}

export interface Attempt {
  id: string;
  runId: string;
  attemptNo: number;
  bootId: string;
  status: AttemptStatus;
  interruptCause: InterruptCause | null;
  pid: number | null;
  pgid: number | null;
  procStartTicks: number | null;
  startedAt: number;
  finishedAt: number | null;
  durationMs: number | null;
  exitCode: number | null;
  signal: string | null;
  error: string | null;
}

/** The history view of a run: the run plus its first and last attempt (DESIGN.md §3.3). */
export interface RunView extends Run {
  startedAt: number | null;
  durationMs: number | null;
  exitCode: number | null;
  signal: string | null;
  firstStartedAt: number | null;
}

export const FINAL_RUN_STATUSES: readonly RunStatus[] = [
  'succeeded',
  'failed',
  'timed_out',
  'skipped',
  'missed',
  'canceled',
  'abandoned',
];
