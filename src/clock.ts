/** Time source. Injected everywhere so tests control time instead of sleeping. Values are UTC epoch ms. */
export interface Clock {
  now(): number;
}

export const systemClock: Clock = { now: () => Date.now() };
