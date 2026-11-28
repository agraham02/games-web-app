import { describe, expect, it } from "vitest";
import { createRng } from "@/engine/rng";
import { TestClock } from "@/session/clock";
import { GameSession } from "@/session/GameSession";
import { BLIND_STEPS, blindStatus, blindsAt } from "./blinds";
import { createPokerChips, reduceAdmin, startRound, validateAdmin } from "./rules";
import type { ChipsAdminAction, ChipsState } from "./types";

const MINUTE = 60_000;
const def = createPokerChips({ startingStack: 1000, bigBlind: 20, ante: 2, blindMinutes: 10 });

function setup(d = def): ChipsState {
  return { ...d.setup({ seats: 3, rng: createRng(1) }), buttonNext: 0 };
}

const deal = (s: ChipsState, now: number) => startRound({ ...s, buttonNext: 0 }, createRng(1), now).state;

/** Everyone folds to the big blind, so the hand is over. */
function foldOut(s: ChipsState): ChipsState {
  let next = def.reduce(s, { t: "fold" }).state;
  next = def.reduce(next, { t: "fold" }).state;
  expect(next.phase).toBe("handOver");
  return next;
}

function admin(s: ChipsState, a: ChipsAdminAction, now: number): ChipsState {
  expect(validateAdmin(s, a), JSON.stringify(a)).toBeNull();
  return reduceAdmin(s, a, now).state;
}

describe("the blind schedule", () => {
  it("multiplies the first level, ante and all, and stops at the top", () => {
    const base = { smallBlind: 5, bigBlind: 10, ante: 1 };
    expect(blindsAt(base, 0)).toEqual(base);
    expect(blindsAt(base, 2)).toEqual({ smallBlind: 15, bigBlind: 30, ante: 3 });
    const top = BLIND_STEPS.at(-1)!;
    expect(blindsAt(base, 99)).toEqual({ smallBlind: 5 * top, bigBlind: 10 * top, ante: top });
  });
});

describe("the blind timer", () => {
  it("starts with the first deal, not when the table is made", () => {
    const s = setup();
    expect(s.clock.since).toBeNull();
    // The table sat for an hour before anyone dealt.
    const dealt = deal(s, 60 * MINUTE);
    expect(dealt.level).toBe(0);
    expect(dealt.bigBlind).toBe(20);
    expect(blindStatus(dealt, 61 * MINUTE)).toEqual({
      kind: "counting",
      next: { smallBlind: 20, bigBlind: 40, ante: 4 },
      msLeft: 9 * MINUTE,
      running: true,
    });
  });

  it("takes effect at the next deal, never inside a hand", () => {
    let s = deal(setup(), 0);
    expect(blindStatus(s, 11 * MINUTE)).toEqual({
      kind: "due",
      next: { smallBlind: 20, bigBlind: 40, ante: 4 },
    });
    expect(s.bigBlind).toBe(20);
    s = foldOut(s);
    const dealt = startRound(s, createRng(2), 11 * MINUTE);
    expect(dealt.state.level).toBe(1);
    expect([dealt.state.smallBlind, dealt.state.bigBlind, dealt.state.ante]).toEqual([20, 40, 4]);
    expect(dealt.events[0]).toMatchObject({ t: "announce", text: "Blinds go up to 20/40, ante 4" });
    expect(dealt.state.log).toContainEqual({ hand: 2, k: "blinds", smallBlind: 20, bigBlind: 40, ante: 4 });
    // The new big blind is what was posted, and what the next raise builds on.
    expect(Math.max(...Object.values(dealt.state.streetCommitted))).toBe(40);
    expect(dealt.state.lastRaiseSize).toBe(40);
  });

  it("skips straight to the level the time has reached", () => {
    let s = foldOut(deal(setup(), 0));
    s = deal(s, 35 * MINUTE);
    expect(s.level).toBe(3);
    expect(s.bigBlind).toBe(80);
  });

  it("does not run while the table is paused", () => {
    let s = deal(setup(), 0);
    s = admin(s, { t: "pause" }, 6 * MINUTE);
    expect(blindStatus(s, 50 * MINUTE)).toMatchObject({ kind: "counting", msLeft: 4 * MINUTE, running: false });
    s = admin(s, { t: "resume" }, 50 * MINUTE);
    expect(blindStatus(s, 52 * MINUTE)).toMatchObject({ msLeft: 2 * MINUTE, running: true });
    expect(blindStatus(s, 55 * MINUTE)).toMatchObject({ kind: "due" });
  });

  it("waits for the first deal when paused and resumed before it", () => {
    let s = setup();
    s = admin(s, { t: "pause" }, MINUTE);
    s = admin(s, { t: "resume" }, 30 * MINUTE);
    expect(s.clock).toEqual({ banked: 0, since: null });
    expect(deal(s, 40 * MINUTE).level).toBe(0);
  });

  it("deals nothing into a paused table", () => {
    const paused = admin(setup(), { t: "pause" }, 0);
    const r = startRound(paused, createRng(1), 0);
    expect(r.state).toBe(paused);
    expect(r.events).toEqual([{ t: "announce", text: "Resume play to deal", tone: "info" }]);
  });

  it("changes nothing when it is off", () => {
    const off = createPokerChips({ startingStack: 1000, bigBlind: 20 });
    let s = deal(setup(off), 0);
    expect(blindStatus(s, 600 * MINUTE)).toBeNull();
    s = foldOut(s);
    s = deal(s, 600 * MINUTE);
    expect([s.bigBlind, s.level, s.clock.since]).toEqual([20, 0, null]);
  });

  it("has nothing left to count at the top level", () => {
    let s = foldOut(deal(setup(), 0));
    s = deal(s, 10_000 * MINUTE);
    expect(s.level).toBe(BLIND_STEPS.length - 1);
    expect(blindStatus(s, 10_001 * MINUTE)).toBeNull();
  });
});

describe("the blind timer through a session", () => {
  it("is told the time by the driver, and survives an undone deal", () => {
    const clock = new TestClock();
    const session = new GameSession({ definition: def, seats: 3, seed: 7, clock });
    session.start();
    session.settled();
    clock.advance(12 * MINUTE);
    const endHand = () => {
      for (let i = 0; i < 2; i++) {
        const seat = session.definition.currentSeat(session.snapshot())!;
        expect(session.submit(seat, { t: "fold" }).ok).toBe(true);
        session.settled();
      }
    };
    endHand();
    session.nextRound();
    expect(session.snapshot().bigBlind).toBe(40);
    // Taking the deal back, then dealing again, asks the clock again.
    expect(session.undo()).toBe(true);
    expect(session.snapshot().bigBlind).toBe(20);
    session.nextRound();
    expect(session.snapshot().bigBlind).toBe(40);
  });

  it("keeps a turned-down deal out of the undo history", () => {
    const clock = new TestClock();
    const session = new GameSession({ definition: def, seats: 2, seed: 7, clock });
    session.start();
    session.settled();
    const seat = session.definition.currentSeat(session.snapshot())!;
    session.submit(seat, { t: "fold" });
    session.settled();
    session.submitAdmin({ t: "pause" });
    session.settled();
    const before = session.snapshot();
    session.nextRound();
    expect(session.snapshot()).toBe(before);
    // The one step back is the pause, not the refused deal.
    expect(session.undo()).toBe(true);
    expect(session.snapshot().paused).toBe(false);
  });
});
