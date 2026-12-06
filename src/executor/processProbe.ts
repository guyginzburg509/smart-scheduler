import { readFileSync } from 'node:fs';

/** Looks at processes from an earlier boot. Injected so recovery can be tested without real processes. */
export interface ProcessProbe {
  /**
   * The process start time in clock ticks since boot (/proc/<pid>/stat field 22), or null if the
   * process doesn't exist or this isn't Linux. Together with the pid it identifies a process even if
   * the pid number was reused (DESIGN.md §6.3).
   */
  startTicks(pid: number): number | null;
  /** Sends a signal to a whole process group. Never throws. */
  killGroup(pgid: number, signal: NodeJS.Signals): void;
}

export const linuxProcessProbe: ProcessProbe = {
  startTicks(pid) {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      // Field 2 (comm) is in parentheses and may contain spaces; fields after it are space-separated.
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      // After comm, field 3 is at index 0, so field 22 is at index 19.
      const ticks = Number(fields[19]);
      return Number.isFinite(ticks) ? ticks : null;
    } catch {
      return null;
    }
  },
  killGroup(pgid, signal) {
    try {
      process.kill(-pgid, signal);
    } catch {
      // ESRCH: already gone.
    }
  },
};
