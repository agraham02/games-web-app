import { describe, expect, it } from "vitest";
import { createRng } from "@/engine/rng";
import type { SeatId } from "@/engine/types";
import {
  allInAction,
  amountToCall,
  applyBet,
  betRange,
  bettor,
  chipsInPlay,
  computePots,
  handStage,
  legalBets,
  nextButton,
  nextStreet,
  positionBadge,
  potTotal,
  runToDecision,
  splitPot,
  startHand,
  validateBet,
  type BetAction,
  type BettingState,
} from "./holdemBetting";

/** A table of `stacks.length` seats, every seat with a stack dealt in. */
function deal(
  stacks: number[],
  opts: { button?: SeatId; sb?: number; bb?: number; ante?: number } = {},
): BettingState {
  const base: BettingState = {
    seats: stacks.length,
    smallBlind: opts.sb ?? 10,
    bigBlind: opts.bb ?? 20,
    ante: opts.ante ?? 0,
    button: 0,
    stacks: Object.fromEntries(stacks.map((n, s) => [s, n])),
    street: "preflop",
    folded: {},
    streetCommitted: {},
    totalCommitted: {},
    lastRaiseSize: opts.bb ?? 20,
    raisesThisStreet: 0,
    actedAt: {},
    toAct: [],
  };
  const dealt = stacks.map((n, s) => (n > 0 ? s : -1)).filter((s) => s >= 0);
  return startHand(base, opts.button ?? 0, dealt).state;
}

/** Plays actions in order, each by whoever is on turn, failing loudly on
 * any the engine refuses. */
function play(b: BettingState, ...actions: BetAction[]): BettingState {
  let s = b;
  for (const a of actions) {
    const seat = bettor(s);
    expect(seat, `nobody on turn for ${JSON.stringify(a)}`).not.toBeNull();
    expect(validateBet(s, seat!, a), `seat ${seat} ${JSON.stringify(a)}`).toBeNull();
    s = applyBet(s, a).state;
  }
  return s;
}

const kinds = (b: BettingState) => legalBets(b, bettor(b)!).map((a) => a.t);

describe("blinds and turn order", () => {
  it("heads-up: the button posts the small blind and acts first preflop", () => {
    const b = deal([1000, 1000], { button: 0 });
    expect(b.streetCommitted).toEqual({ 0: 10, 1: 20 });
    expect(positionBadge(b, 0)).toBe("D");
    expect(positionBadge(b, 1)).toBe("BB");
    expect(bettor(b)).toBe(0);
  });

  it("heads-up: the big blind acts first after the flop", () => {
    let b = deal([1000, 1000], { button: 0 });
    b = play(b, { t: "call" }, { t: "check" });
    expect(handStage(b)).toBe("street");
    b = nextStreet(b);
    expect(b.street).toBe("flop");
    expect(bettor(b)).toBe(1);
  });

  it("3+ handed: blinds left of the button, UTG first", () => {
    const b = deal([1000, 1000, 1000, 1000], { button: 1 });
    expect(b.streetCommitted).toEqual({ 0: 0, 1: 0, 2: 10, 3: 20 });
    expect(bettor(b)).toBe(0);
  });

  it("gives the big blind its option when everyone limps", () => {
    let b = deal([1000, 1000, 1000], { button: 0 });
    b = play(b, { t: "call" }, { t: "call" }); // button, small blind
    expect(bettor(b)).toBe(2);
    expect(kinds(b)).toEqual(["check", "raise"]);
    b = play(b, { t: "check" });
    expect(handStage(b)).toBe("street");
  });

  it("heads-up after a bust-out: the button skips the empty seat", () => {
    expect(nextButton(0, [0, 2], 3)).toBe(2);
    const b = deal([1000, 0, 1000], { button: 2 });
    expect(Object.keys(b.folded).map(Number)).toEqual([0, 2]);
    expect(positionBadge(b, 2)).toBe("D");
    expect(b.streetCommitted).toEqual({ 0: 20, 2: 10 });
    expect(bettor(b)).toBe(2);
  });

  it("antes go in the pot but not in anyone's street bet", () => {
    const b = deal([1000, 1000, 1000], { ante: 5 });
    expect(potTotal(b)).toBe(15 + 30);
    expect(b.streetCommitted).toEqual({ 0: 0, 1: 10, 2: 20 });
    expect(amountToCall(b, 0)).toBe(20);
  });
});

describe("raising", () => {
  it("makes the next raise add at least the last raise", () => {
    let b = deal([1000, 1000, 1000], { button: 0 });
    expect(betRange(b, 0).min).toBe(40); // 20 + a full 20
    b = play(b, { t: "raise", to: 60 }); // raises by 40
    expect(betRange(b, 1).min).toBe(100);
    b = play(b, { t: "raise", to: 150 }); // by 90
    expect(betRange(b, 2).min).toBe(240);
    expect(b.raisesThisStreet).toBe(2);
  });

  it("a short all-in does not reopen the raising for a seat that already acted", () => {
    let b = deal([1000, 1000, 150], { button: 2 });
    b = play(b, { t: "call" }, { t: "call" }, { t: "check" }); // limps around
    b = runToDecision(b).state;
    expect(b.street).toBe("flop");
    b = play(b, { t: "bet", to: 100 }, { t: "call" }); // seats 0 and 1
    expect(bettor(b)).toBe(2);
    b = play(b, { t: "raise", to: 130 }); // all in: 30 over, short of 100
    expect(bettor(b)).toBe(0);
    expect(kinds(b)).toEqual(["fold", "call"]);
    b = play(b, { t: "call" });
    expect(kinds(b)).toEqual(["fold", "call"]);
  });

  it("a short all-in still lets a seat that has not acted raise", () => {
    let b = deal([1000, 130, 1000, 1000], { button: 0 });
    // Seat 3 is UTG; seat 1, the small blind, shoves short after the
    // button calls, while seat 2, the big blind, has still not acted.
    b = play(b, { t: "raise", to: 100 }); // seat 3
    b = play(b, { t: "call" }); // seat 0, the button
    b = play(b, { t: "raise", to: 130 }); // seat 1, short all-in
    expect(bettor(b)).toBe(2); // the big blind, yet to act this street
    expect(kinds(b)).toContain("raise");
    b = play(b, { t: "call" });
    expect(bettor(b)).toBe(3);
    expect(kinds(b)).toEqual(["fold", "call"]); // acted at 100, faces 30
  });

  it("several short all-ins that add up to a full raise do reopen it", () => {
    let b = deal([1000, 1000, 150, 220], { button: 3 });
    b = play(b, { t: "call" }, { t: "call" }, { t: "call" }, { t: "check" });
    b = runToDecision(b).state;
    // Flop, from the button's left: 0, 1, 2, 3. Stacks left: 980, 980, 130, 200.
    b = play(b, { t: "bet", to: 100 }, { t: "call" });
    b = play(b, { t: "raise", to: 130 }); // seat 2 all in, +30
    b = play(b, { t: "raise", to: 200 }); // seat 3 all in, +70 — short again
    expect(bettor(b)).toBe(0);
    // Seat 0 acted at 100 and now faces 200: a full 100 more in total.
    expect(kinds(b)).toContain("raise");
  });

  it("never offers a raise to a seat that cannot cover the call", () => {
    let b = deal([1000, 1000, 50], { button: 0 });
    b = play(b, { t: "raise", to: 100 }); // the button
    b = play(b, { t: "fold" }); // small blind
    expect(bettor(b)).toBe(2); // big blind: 30 behind, owes 80
    expect(kinds(b)).toEqual(["fold", "call"]);
    expect(allInAction(b, 2)).toEqual({ t: "call" });
  });

  it("a short big blind does not make the hand cheaper", () => {
    const c = deal([1000, 1000, 5], { button: 0 }); // BB all in for 5
    expect(c.streetCommitted[2]).toBe(5);
    expect(amountToCall(c, 0)).toBe(20);
  });

  it("heads-up against a short big blind, the small blind only matches it", () => {
    const b = deal([1000, 15], { button: 0 });
    expect(bettor(b)).toBe(0);
    expect(amountToCall(b, 0)).toBe(5);
    expect(kinds(b)).toEqual(["fold", "call"]);
  });
});

describe("closing streets", () => {
  it("everyone checks every street to a showdown", () => {
    let b = deal([1000, 1000, 1000], { button: 0 });
    b = play(b, { t: "call" }, { t: "call" }, { t: "check" });
    for (const street of ["flop", "turn", "river"] as const) {
      b = nextStreet(b);
      expect(b.street).toBe(street);
      b = play(b, { t: "check" }, { t: "check" }, { t: "check" });
    }
    expect(handStage(b)).toBe("showdown");
    expect(potTotal(b)).toBe(60);
  });

  it("everyone folding to one player wins it without a showdown", () => {
    let b = deal([1000, 1000, 1000], { button: 0 });
    b = play(b, { t: "raise", to: 60 }, { t: "fold" }, { t: "fold" });
    expect(handStage(b)).toBe("won");
  });

  it("asks nobody anything once one player is left with chips", () => {
    let b = deal([1000, 300], { button: 0 });
    b = play(b, { t: "raise", to: 300 }); // the button
    b = play(b, { t: "call" }); // the big blind, all in
    expect(b.toAct).toEqual([]);
    const run = runToDecision(b);
    expect(run.opened).toEqual(["flop", "turn", "river"]);
    expect(handStage(run.state)).toBe("showdown");
  });

  it("an all-in call leaves a lone seat with chips, and the board runs out", () => {
    let b = deal([1000, 1000, 200], { button: 0 });
    b = play(b, { t: "raise", to: 200 }, { t: "fold" }); // button, small blind
    b = play(b, { t: "call" }); // big blind, all in
    const run = runToDecision(b);
    expect(handStage(run.state)).toBe("showdown");
  });
});

describe("side pots and splits", () => {
  it("a 3-way all-in at different depths makes a main pot and a side pot", () => {
    let b = deal([100, 300, 500], { button: 0 });
    b = play(b, { t: "raise", to: 100 }); // the button, all in
    b = play(b, { t: "raise", to: 300 }); // small blind, all in
    // The big blind may only call: everyone it could raise is all in.
    expect(kinds(b)).toEqual(["fold", "call"]);
    b = play(b, { t: "call" });
    expect(b.stacks[2]).toBe(200);
    const pots = computePots(b.totalCommitted, b.folded);
    expect(pots).toEqual([
      { amount: 300, eligible: [0, 1, 2] },
      { amount: 400, eligible: [1, 2] },
    ]);
  });

  it("folded chips build a pot but cannot win it", () => {
    const pots = computePots({ 0: 100, 1: 100, 2: 40 }, { 0: false, 1: true, 2: false });
    expect(pots).toEqual([
      { amount: 120, eligible: [0, 2] },
      { amount: 120, eligible: [0] },
    ]);
  });

  it("splits evenly, the odd chip to the first winner left of the button", () => {
    expect(splitPot(101, [1, 2], 0, 3)).toEqual({ 1: 51, 2: 50 });
    expect(splitPot(101, [0, 2], 0, 3)).toEqual({ 2: 51, 0: 50 });
    expect(splitPot(100, [0, 1, 2], 2, 3)).toEqual({ 0: 34, 1: 33, 2: 33 });
  });
});

describe("the action gate", () => {
  it("refuses a bet that is not a whole number inside the range", () => {
    const b = deal([1000, 1000, 1000], { button: 0 });
    for (const to of [Number.NaN, Infinity, 39, 1001, 45.5]) {
      expect(validateBet(b, 0, { t: "raise", to })).toBe("illegal-action");
    }
    expect(validateBet(b, 0, { t: "raise", to: "60" as unknown as number })).toBe(
      "illegal-action",
    );
    expect(validateBet(b, 0, { t: "bet", to: 60 })).toBe("illegal-action");
    expect(validateBet(b, 0, { t: "check" })).toBe("illegal-action");
    expect(validateBet(b, 1, { t: "call" })).toBe("not-your-turn");
    expect(validateBet(b, 0, { t: "raise", to: 1000 })).toBeNull();
  });

  it("applies nothing the gate refuses", () => {
    const b = deal([1000, 1000, 1000], { button: 0 });
    expect(applyBet(b, { t: "raise", to: Number.NaN })).toEqual({ state: b, step: null });
  });
});

describe("a seeded random sweep", () => {
  it("conserves every chip and always finishes the hand", () => {
    let showdowns = 0;
    let sidePots = 0;
    for (let seed = 1; seed <= 400; seed++) {
      const rng = createRng(seed);
      const seats = 2 + rng.int(8);
      const stacks = Array.from({ length: seats }, () => 1 + rng.int(600));
      const button = rng.int(seats);
      let b = deal(stacks, { button, ante: rng.int(3) === 0 ? 2 : 0 });
      const total = chipsInPlay(b);
      for (let step = 0; step < 500; step++) {
        const stage = handStage(b);
        if (stage === "won" || stage === "showdown") break;
        if (stage === "street") {
          b = nextStreet(b);
          continue;
        }
        const seat = bettor(b)!;
        const offered = legalBets(b, seat);
        let a = rng.pick(offered);
        if (a.t === "bet" || a.t === "raise") {
          const r = betRange(b, seat);
          a = { t: a.t, to: r.min + rng.int(r.max - r.min + 1) };
        }
        expect(validateBet(b, seat, a)).toBeNull();
        b = applyBet(b, a).state;
        expect(chipsInPlay(b)).toBe(total);
        for (const v of Object.values(b.stacks)) expect(v).toBeGreaterThanOrEqual(0);
      }
      const stage = handStage(b);
      expect(["won", "showdown"]).toContain(stage);
      const pots = computePots(b.totalCommitted, b.folded);
      expect(pots.reduce((n, p) => n + p.amount, 0)).toBe(potTotal(b));
      for (const p of pots) expect(p.eligible.length).toBeGreaterThan(0);
      if (stage === "showdown") showdowns++;
      if (pots.filter((p) => p.eligible.length > 1).length > 1) sidePots++;
    }
    // The sweep has to have reached what it claims to cover.
    expect(showdowns).toBeGreaterThan(20);
    expect(sidePots).toBeGreaterThan(5);
  });
});
