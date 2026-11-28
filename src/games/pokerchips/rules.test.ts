import { describe, expect, it } from "vitest";
import { createRng } from "@/engine/rng";
import type { SeatId } from "@/engine/types";
import { GameSession } from "@/session/GameSession";
import { pokerChipsNets } from "@/session/settle";
import { chipsInPlay } from "@/games/_shared/holdemBetting";
import { createPokerChips, dealable, potName, reduceAdmin, validateAdmin } from "./rules";
import type { ChipsAction, ChipsAdminAction, ChipsState } from "./types";

const def = createPokerChips({ startingStack: 1000, bigBlind: 20 });

/** A fresh hand with the button where the test wants it. */
function begin(stacks: number[] = [1000, 1000, 1000], button: SeatId = 0, d = def): ChipsState {
  let s = d.setup({ seats: stacks.length, rng: createRng(1) });
  s = {
    ...s,
    stacks: Object.fromEntries(stacks.map((n, i) => [i, n])),
    boughtIn: Object.fromEntries(stacks.map((_, i) => [i, 1000])),
    buttonNext: button,
  };
  return d.startRound!(s, createRng(1)).state;
}

function act(state: ChipsState, ...actions: ChipsAction[]): ChipsState {
  let s = state;
  for (const a of actions) {
    const seat = def.currentSeat(s);
    expect(seat, `nobody on turn for ${JSON.stringify(a)}`).not.toBeNull();
    expect(def.validate!(s, seat!, a), `seat ${seat}: ${JSON.stringify(a)}`).toBeNull();
    s = def.reduce(s, a).state;
  }
  return s;
}

function admin(state: ChipsState, a: ChipsAdminAction): ChipsState {
  expect(validateAdmin(state, a), JSON.stringify(a)).toBeNull();
  return reduceAdmin(state, a).state;
}

const total = (s: ChipsState) => Object.values(s.stacks).reduce((n, v) => n + v, 0);

describe("a hand", () => {
  it("posts the blinds and starts the betting left of the big blind", () => {
    const s = begin();
    expect(s.hand).toBe(1);
    expect(s.phase).toBe("betting");
    expect(s.streetCommitted).toEqual({ 0: 0, 1: 10, 2: 20 });
    expect(def.currentSeat(s)).toBe(0);
    expect(s.log.filter((e) => e.k === "post")).toHaveLength(2);
  });

  it("pays a pot at once when everyone else folds", () => {
    let s = begin();
    s = act(s, { t: "raise", to: 60 }, { t: "fold" }, { t: "fold" });
    expect(s.phase).toBe("handOver");
    expect(s.stacks).toEqual({ 0: 1030, 1: 990, 2: 980 });
    expect(s.result?.net).toEqual({ 0: 30, 1: -10, 2: -20 });
    expect(def.isRoundOver!(s)).toBe(true);
  });

  it("stops at a showdown and pays the pot the leader awards", () => {
    let s = begin();
    s = act(s, { t: "call" }, { t: "call" }, { t: "check" });
    for (let street = 0; street < 3; street++) s = act(s, { t: "check" }, { t: "check" }, { t: "check" });
    expect(s.phase).toBe("showdown");
    expect(def.currentSeat(s)).toBeNull();
    expect(s.pots).toEqual([{ amount: 60, eligible: [0, 1, 2] }]);
    s = admin(s, { t: "awardPot", pot: 0, winners: [2] });
    expect(s.phase).toBe("handOver");
    expect(s.stacks[2]).toBe(1040);
  });

  it("splits an odd chip to the first winner left of the button", () => {
    let s = begin([1000, 1000, 1000], 2, createPokerChips({ startingStack: 1000, bigBlind: 20, ante: 1 }));
    s = act(s, { t: "call" }, { t: "call" }, { t: "check" });
    for (let street = 0; street < 3; street++) s = act(s, { t: "check" }, { t: "check" }, { t: "check" });
    expect(s.pots[0]!.amount).toBe(63);
    s = admin(s, { t: "awardPot", pot: 0, winners: [1, 0] });
    // Left of the button (seat 2) is seat 0.
    expect(s.awarded[0]).toEqual({ 0: 32, 1: 31 });
  });

  it("builds side pots from all-ins, refunds the uncalled part, and runs the board out", () => {
    let s = begin([100, 300, 500], 0);
    s = act(s, { t: "allIn" }, { t: "allIn" }, { t: "call" });
    expect(s.phase).toBe("showdown");
    expect(s.runout).toBe(true);
    expect(s.pots).toEqual([
      { amount: 300, eligible: [0, 1, 2] },
      { amount: 400, eligible: [1, 2] },
    ]);
    expect(potName(s, 0)).toBe("main pot");
    expect(potName(s, 1)).toBe("side pot 1");
    s = admin(s, { t: "awardPot", pot: 1, winners: [2] });
    expect(s.phase).toBe("showdown");
    s = admin(s, { t: "awardPot", pot: 0, winners: [0] });
    expect(s.phase).toBe("handOver");
    expect(s.stacks).toEqual({ 0: 300, 1: 0, 2: 600 });
    expect(total(s)).toBe(900);
  });

  it("keeps every chip through a whole session of hands", () => {
    let s = begin([1000, 1000, 1000, 1000], 0);
    const rng = createRng(7);
    for (let hand = 0; hand < 40 && !def.isOver(s); hand++) {
      for (let step = 0; step < 200 && s.phase === "betting"; step++) {
        const seat = def.currentSeat(s)!;
        const offered = def.legalActions(s, seat);
        s = def.reduce(s, rng.pick(offered)).state;
        expect(chipsInPlay(s) - s.awarded.reduce((n, a) => n + Object.values(a ?? {}).reduce((x, y) => x + y, 0), 0)).toBe(4000);
      }
      while (s.phase === "showdown") {
        const i = s.awarded.findIndex((a) => a === null);
        s = admin(s, { t: "awardPot", pot: i, winners: [rng.pick(s.pots[i]!.eligible)] });
      }
      expect(total(s)).toBe(4000);
      if (dealable(s).length < 2) break;
      s = def.startRound!(s, rng).state;
    }
  });
});

describe("the leader's moves", () => {
  const showdown = () => {
    let s = begin();
    s = act(s, { t: "call" }, { t: "call" }, { t: "check" });
    for (let street = 0; street < 3; street++) s = act(s, { t: "check" }, { t: "check" }, { t: "check" });
    return s;
  };

  it("refuses an award to somebody not in the pot, or a pot twice", () => {
    let s = begin([100, 300, 500], 0);
    s = act(s, { t: "allIn" }, { t: "allIn" }, { t: "call" });
    expect(validateAdmin(s, { t: "awardPot", pot: 1, winners: [0] })).toBe("illegal-action");
    expect(validateAdmin(s, { t: "awardPot", pot: 0, winners: [] })).toBe("illegal-action");
    expect(validateAdmin(s, { t: "awardPot", pot: 0, winners: [1, 1] })).toBe("illegal-action");
    expect(validateAdmin(s, { t: "awardPot", pot: 5, winners: [1] })).toBe("illegal-action");
    s = admin(s, { t: "awardPot", pot: 0, winners: [1] });
    expect(validateAdmin(s, { t: "awardPot", pot: 0, winners: [1] })).toBe("already-awarded");
  });

  it("refuses anything that is not a well-formed move", () => {
    const s = showdown();
    for (const junk of [null, 3, "awardPot", { t: "nope" }, { t: "awardPot", pot: "0", winners: [1] }]) {
      expect(validateAdmin(s, junk)).not.toBeNull();
    }
  });

  it("acts for a player only with a check, a call or a fold", () => {
    const s = begin();
    expect(validateAdmin(s, { t: "actFor", seat: 0, action: { t: "raise", to: 60 } })).toBe("illegal-action");
    expect(validateAdmin(s, { t: "actFor", seat: 1, action: { t: "fold" } })).toBe("not-their-turn");
    const next = admin(s, { t: "actFor", seat: 0, action: { t: "fold" } });
    expect(next.folded[0]).toBe(true);
    expect(next.log.at(-1)).toMatchObject({ k: "bet", seat: 0, kind: "fold", by: "leader" });
  });

  it("sells a rebuy only to a busted seat, between hands", () => {
    let s = begin([1000, 1000, 1000], 0);
    s = act(s, { t: "allIn" }, { t: "fold" }, { t: "allIn" });
    s = admin(s, { t: "awardPot", pot: 0, winners: [2] });
    expect(s.stacks[0]).toBe(0);
    expect(validateAdmin(s, { t: "rebuy", seat: 1 })).toBe("still-has-chips");
    s = admin(s, { t: "rebuy", seat: 0 });
    expect(s.stacks[0]).toBe(1000);
    expect(s.boughtIn[0]).toBe(2000);
    // Settling up counts the rebuy: seat 0 is down two buy-ins' worth of
    // its chips... and back up one.
    expect(pokerChipsNets(s, 2000)).toEqual({ 0: -2000, 1: -20, 2: 2020 });
  });

  it("ends the game when nobody may buy back in", () => {
    const d = createPokerChips({ startingStack: 1000, bigBlind: 20, rebuys: false });
    let s = begin([1000, 1000], 0, d);
    s = act(s, { t: "allIn" }, { t: "call" });
    s = admin(s, { t: "awardPot", pot: 0, winners: [1] });
    expect(d.isOver(s)).toBe(true);
    expect(s.winner).toBe(1);
    expect(validateAdmin(s, { t: "rebuy", seat: 0 })).toBe("game-over");
  });

  it("moves the button between hands, or re-posts the blinds before anyone acts", () => {
    let s = begin([1000, 1000, 1000], 0);
    s = admin(s, { t: "moveButton", seat: 1 });
    expect(s.button).toBe(1);
    expect(s.streetCommitted).toEqual({ 0: 20, 1: 0, 2: 10 });
    expect(total(s) + 30).toBe(3000);
    s = act(s, { t: "raise", to: 60 });
    expect(validateAdmin(s, { t: "moveButton", seat: 0 })).toBe("hand-in-play");
    s = act(s, { t: "fold" }, { t: "fold" });
    s = admin(s, { t: "moveButton", seat: 0 });
    s = def.startRound!(s, createRng(3)).state;
    expect(s.button).toBe(0);
  });

  it("refuses players' moves while paused", () => {
    let s = begin();
    s = admin(s, { t: "pause" });
    expect(def.legalActions(s, 0)).toEqual([]);
    expect(def.validate!(s, 0, { t: "fold" })).toBe("paused");
    s = admin(s, { t: "resume" });
    expect(def.validate!(s, 0, { t: "fold" })).toBeNull();
  });

  it("deals a seat sitting out out of the next hand", () => {
    let s = begin([1000, 1000, 1000], 0);
    s = admin(s, { t: "sitOut", seat: 1 });
    s = act(s, { t: "fold" }, { t: "fold" });
    s = def.startRound!(s, createRng(2)).state;
    expect(Object.keys(s.folded).map(Number)).toEqual([0, 2]);
  });
});

describe("undo, in a session", () => {
  const session = () => {
    const sess = new GameSession({ definition: def, seats: 3, seed: 5, isSeatLive: () => true });
    sess.start();
    return sess;
  };

  it("has nothing to undo before the first move", () => {
    const sess = session();
    expect(sess.canUndo).toBe(false);
    expect(sess.undo()).toBe(false);
  });

  it("takes back a move, and then an award, exactly", () => {
    const sess = session();
    const dealt = sess.snapshot();
    const seat = def.currentSeat(dealt)!;
    expect(sess.submit(seat, { t: "fold" }).ok).toBe(true);
    expect(sess.undo()).toBe(true);
    expect(sess.snapshot()).toBe(dealt);

    // Through to a showdown, an award, and back.
    for (const a of [{ t: "call" }, { t: "call" }, { t: "check" }] as ChipsAction[]) {
      sess.submit(def.currentSeat(sess.snapshot())!, a);
    }
    for (let i = 0; i < 9; i++) sess.submit(def.currentSeat(sess.snapshot())!, { t: "check" });
    const atShowdown = sess.snapshot();
    expect(atShowdown.phase).toBe("showdown");
    expect(sess.submitAdmin({ t: "awardPot", pot: 0, winners: [0] }).ok).toBe(true);
    expect(sess.snapshot().phase).toBe("handOver");
    sess.undo();
    expect(sess.snapshot()).toBe(atShowdown);
  });

  it("takes back a deal", () => {
    const sess = session();
    sess.submit(def.currentSeat(sess.snapshot())!, { t: "fold" });
    sess.submit(def.currentSeat(sess.snapshot())!, { t: "fold" });
    const over = sess.snapshot();
    expect(over.phase).toBe("handOver");
    sess.nextRound();
    expect(sess.snapshot().hand).toBe(2);
    sess.undo();
    expect(sess.snapshot()).toBe(over);
  });

  it("refuses a malformed admin move without remembering it", () => {
    const sess = session();
    expect(sess.submitAdmin({ t: "awardPot", pot: 0, winners: [0] })).toEqual({
      ok: false,
      reason: "illegal-action",
    });
    expect(sess.canUndo).toBe(false);
  });
});
