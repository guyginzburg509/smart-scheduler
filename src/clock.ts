/** Time source. Injected everywhere so tests control time instead of sleeping. */
export interface Clock {
  /** Wall-clock time, UTC epoch ms. Used for due times and timestamps. */
  now(): number;
  /** Monotonic ms (arbitrary origin). Used for durations: unaffected by NTP or manual clock changes. */
  monotonic(): number;
}

export const systemClock: Clock = { now: () => Date.now(), monotonic: () => performance.now() };
