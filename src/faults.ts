/**
 * Test-only crash points. The kill tests start the real service with SCHEDULER_FAULT=<point>; when
 * execution reaches that point the process SIGKILLs itself, which is exactly what a crash looks like
 * from the database's point of view. Each point matches a row of the crash table in DESIGN.md §4.1.
 *
 * When SCHEDULER_FAULT is not set (always, in production), the injector is a no-op.
 */
export const FAULT_POINTS = [
  'after_claim', // CP1: run committed as pending, no attempt yet
  'after_start', // CP2: attempt committed as running, command not spawned
  'after_spawn', // CP3: command spawned, pid not saved
  'while_running', // CP4: pid saved, command running
  'before_finish', // command exited, result not committed
] as const;

export type FaultPoint = (typeof FAULT_POINTS)[number];
export type FaultInjector = (point: FaultPoint) => void;

export const noFaults: FaultInjector = () => {};

export function createFaultInjector(
  active: FaultPoint | undefined,
  crash: () => void = () => process.kill(process.pid, 'SIGKILL'),
): FaultInjector {
  if (!active) return noFaults;
  return (point) => {
    if (point === active) crash();
  };
}
