/**
 * The blind timer: tournament blinds that go up with the time played.
 *
 * The engine has no clock of its own. The driver says what time it is when it
 * deals or when the leader pauses (`startRound`'s and `admin.reduce`'s
 * `now`), and everything here is arithmetic on that. A level runs out on the
 * clock but takes effect at the next deal, so no hand changes price halfway.
 *
 * Because the level is worked out from the time rather than counted, undoing
 * a deal cannot lose a level: the next deal asks the clock again.
 */

import type { ChipsState } from "./types";

/** What each level multiplies the first level's blinds by. The last one is
 * where the blinds stay. */
export const BLIND_STEPS = [1, 2, 3, 4, 6, 8, 10, 15, 20, 30, 40, 60, 80, 100] as const;

export type Blinds = ChipsState["baseBlinds"];
export type BlindClock = ChipsState["clock"];

export function blindsAt(base: Blinds, level: number): Blinds {
  const m = BLIND_STEPS[Math.max(0, Math.min(level, BLIND_STEPS.length - 1))]!;
  return { smallBlind: base.smallBlind * m, bigBlind: base.bigBlind * m, ante: base.ante * m };
}

/** Playing time on the clock. */
export function elapsed(clock: BlindClock, now: number): number {
  return clock.banked + (clock.since === null ? 0 : Math.max(0, now - clock.since));
}

export function startClock(clock: BlindClock, now: number): BlindClock {
  return clock.since === null ? { banked: clock.banked, since: now } : clock;
}

export function stopClock(clock: BlindClock, now: number): BlindClock {
  return { banked: elapsed(clock, now), since: null };
}

const levelMs = (state: Pick<ChipsState, "blindMinutes">) => state.blindMinutes * 60_000;

/** The level the playing time has reached. */
export function levelAt(state: Pick<ChipsState, "blindMinutes" | "clock">, now: number): number {
  if (state.blindMinutes <= 0) return 0;
  return Math.min(BLIND_STEPS.length - 1, Math.floor(elapsed(state.clock, now) / levelMs(state)));
}

/** What a table shows about the blinds going up, or null when they never do
 * (timer off, or already at the top). */
export type BlindStatus =
  /** A level has run out: these are the next hand's blinds. */
  | { kind: "due"; next: Blinds }
  /** Counting down to `next`; `running` is false while the clock is stopped. */
  | { kind: "counting"; next: Blinds; msLeft: number; running: boolean };

export function blindStatus(
  state: Pick<ChipsState, "blindMinutes" | "clock" | "level" | "baseBlinds">,
  now: number,
): BlindStatus | null {
  if (state.blindMinutes <= 0) return null;
  const reached = levelAt(state, now);
  if (reached > state.level) return { kind: "due", next: blindsAt(state.baseBlinds, reached) };
  if (state.level >= BLIND_STEPS.length - 1) return null;
  const msLeft = (state.level + 1) * levelMs(state) - elapsed(state.clock, now);
  return {
    kind: "counting",
    next: blindsAt(state.baseBlinds, state.level + 1),
    msLeft: Math.max(0, msLeft),
    running: state.clock.since !== null,
  };
}
