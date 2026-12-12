/**
 * The one place the app reads the time from, and the one switch tests use to
 * drive Durable Object alarms by hand.
 *
 * Production never touches the setters: `now()` is `Date.now()` and alarms are
 * real. Tests run in the same isolate as the Worker and its Durable Objects
 * (Workers Vitest integration), so they can move the clock forward instead of
 * sleeping through 60 s rate-limit waits, and can stop alarms from firing on
 * their own so each test decides when processing runs.
 */
interface RuntimeState {
  offsetMs: number;
  manualAlarms: boolean;
  random: () => number;
}

const state: RuntimeState = {
  offsetMs: 0,
  manualAlarms: false,
  random: Math.random,
};

export function now(): number {
  return Date.now() + state.offsetMs;
}

export function random(): number {
  return state.random();
}

/**
 * Real wall-clock time at which to set a Durable Object alarm so that it fires
 * when `now()` reaches `at`. With manual alarms the alarm is parked far in the
 * future so it never fires by itself, but `runDurableObjectAlarm()` can still
 * run it on demand.
 */
export function alarmWallTime(at: number): number {
  if (state.manualAlarms) return Date.now() + 24 * 3600_000;
  return Math.max(Date.now(), at - state.offsetMs);
}

export const testControls = {
  advance(ms: number): void {
    state.offsetMs += ms;
  },
  reset(): void {
    state.offsetMs = 0;
    state.manualAlarms = false;
    state.random = Math.random;
  },
  setManualAlarms(on: boolean): void {
    state.manualAlarms = on;
  },
  setRandom(fn: () => number): void {
    state.random = fn;
  },
};
