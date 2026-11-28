// @vitest-environment node

import { describe, expect, it } from "vitest";
import { applyMove, newNight, nightRows, nightSettlement, type LocalNight, type NightMove } from "./localNight";
import { parseNight } from "./nightStore";

const NAMES = ["Ada", "Bo", "Cy"];

function night(settings: Record<string, unknown> = {}): LocalNight {
  return newNight(NAMES, settings, 11, 0).night;
}

/** Applies a move that must be taken. */
function play(n: LocalNight, move: NightMove, now = 0): LocalNight {
  const next = applyMove(n, move, now);
  expect(next, JSON.stringify(move)).not.toBeNull();
  return next!.night;
}

const foldOut = (n: LocalNight) =>
  play(play(n, { t: "action", action: { t: "fold" } }), { t: "action", action: { t: "fold" } });

describe("a night on one phone", () => {
  it("sits everyone down and deals the first hand", () => {
    const n = night();
    expect(n.state.seats).toBe(3);
    expect(n.state.hand).toBe(1);
    expect(n.state.phase).toBe("betting");
    expect(n.history).toEqual([]);
  });

  it("refuses what the rules refuse", () => {
    const n = night();
    expect(applyMove(n, { t: "action", action: { t: "check" } }, 0)).toBeNull();
    expect(applyMove(n, { t: "deal" }, 0)).toBeNull();
    expect(applyMove(n, { t: "undo" }, 0)).toBeNull();
    expect(applyMove(n, { t: "admin", action: { t: "awardPot", pot: 0, winners: [0] } }, 0)).toBeNull();
  });

  it("takes moves back one at a time", () => {
    const n = night();
    const folded = play(n, { t: "action", action: { t: "fold" } });
    expect(folded.history).toHaveLength(1);
    expect(play(folded, { t: "undo" }).state).toEqual(n.state);
  });

  it("plays hands through, moving the button, and keeps every chip", () => {
    let n = night();
    const first = n.state.button;
    n = foldOut(n);
    expect(n.state.phase).toBe("handOver");
    n = play(n, { t: "deal" });
    expect(n.state.hand).toBe(2);
    expect(n.state.button).not.toBe(first);
    n = foldOut(n);
    expect(nightRows(n).reduce((sum, r) => sum + r.final, 0)).toBe(3000);
  });

  it("deals nothing while paused", () => {
    let n = foldOut(night());
    n = play(n, { t: "admin", action: { t: "pause" } });
    const r = applyMove(n, { t: "deal" }, 0)!;
    expect(r.night).toBe(n);
    expect(r.events).toEqual([expect.objectContaining({ text: "Resume play to deal" })]);
  });

  it("raises the blinds on the phone's own clock", () => {
    let n = foldOut(night({ blindMinutes: 10, bigBlind: 20 }));
    n = play(n, { t: "deal" }, 11 * 60_000);
    expect(n.state.bigBlind).toBe(40);
  });

  it("settles up only when the chips cost money", () => {
    expect(nightSettlement(foldOut(night()))).toBeNull();
    // Ended mid-hand: the hand is called off, so nobody owes anybody.
    expect(nightSettlement(night({ buyIn: 2000 }))!.payments).toEqual([]);
    const settled = nightSettlement(foldOut(night({ buyIn: 2000 })))!;
    expect(settled.stake).toBe("$20 buy-in");
    // The big blind took the small blind's 5 chips of a 1,000 stack: 10 cents of $20.
    expect(settled.payments).toEqual([expect.objectContaining({ cents: 10 })]);
  });

  it("survives being saved and read back", () => {
    const n = play(night(), { t: "action", action: { t: "fold" } });
    const read = parseNight(JSON.stringify(n))!;
    expect(read).toEqual(n);
    expect(play(read, { t: "undo" }).state).toEqual(n.history[0]);
  });

  it("reads nothing from a save it cannot trust", () => {
    expect(parseNight(null)).toBeNull();
    expect(parseNight("not json")).toBeNull();
    expect(parseNight(JSON.stringify({ v: 2 }))).toBeNull();
    expect(parseNight(JSON.stringify({ ...night(), names: ["Ada"] }))).toBeNull();
  });
});
