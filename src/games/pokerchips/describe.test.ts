import { describe, expect, it } from "vitest";
import { createRng } from "@/engine/rng";
import type { SeatId } from "@/engine/types";
import { boardHint, handHistory, logLine, potShowing, stageLabel, stageNews, undoPreview } from "./describe";
import { LOG_LIMIT, createPokerChips, reduceAdmin } from "./rules";
import type { ChipsState } from "./types";

const def = createPokerChips({ startingStack: 1000, bigBlind: 20 });
const NAMES = ["Ada", "Bo", "Cy"];
const name = (s: SeatId) => NAMES[s]!;

function hand(): ChipsState {
  const s = def.setup({ seats: 3, rng: createRng(1) });
  return def.startRound!({ ...s, buttonNext: 0 }, createRng(1)).state;
}

describe("Poker Chips in words", () => {
  it("names the stage and what the dealer should have out", () => {
    let s = hand();
    expect(stageLabel(s)).toBe("Preflop");
    expect(boardHint(s)).toBeNull();
    s = def.reduce(s, { t: "call" }).state;
    s = def.reduce(s, { t: "call" }).state;
    s = def.reduce(s, { t: "check" }).state;
    expect(stageLabel(s)).toBe("Flop");
    expect(boardHint(s)).toBe("Deal the flop: three cards.");
  });

  it("tells the dealer to run the board out after an all-in", () => {
    let s = hand();
    s = def.reduce(s, { t: "allIn" }).state;
    s = def.reduce(s, { t: "fold" }).state;
    s = def.reduce(s, { t: "call" }).state;
    expect(stageLabel(s)).toBe("Showdown");
    expect(boardHint(s)).toMatch(/deal out the rest of the board/);
  });

  it("says what Undo would take back", () => {
    let s = hand();
    expect(undoPreview(s, name)).toBe("the deal of hand 1");
    s = def.reduce(s, { t: "raise", to: 60 }).state;
    expect(undoPreview(s, name)).toBe("Ada raised to 60");
    s = def.reduce(s, { t: "call" }).state;
    s = def.reduce(s, { t: "call" }).state;
    // The flop opened by itself: Undo takes back the call that closed it.
    expect(undoPreview(s, name)).toBe("Cy called 40");
  });

  it("says Your rather than You's", () => {
    const entry = { hand: 1, k: "adjust", seat: 0, from: 10, to: 20 } as const;
    expect(logLine(entry, () => "You")).toBe("Your stack set to 20 (was 10)");
    expect(logLine(entry, name)).toBe("Ada's stack set to 20 (was 10)");
  });

  it("tells the hands newest first, each in order", () => {
    let s = hand();
    s = def.reduce(s, { t: "fold" }).state;
    s = def.reduce(s, { t: "fold" }).state;
    s = def.startRound!(s, createRng(1)).state;
    const { hands, trimmed } = handHistory(s, name);
    expect(trimmed).toBe(false);
    expect(hands.map((h) => h.hand)).toEqual([2, 1]);
    expect(hands[1]!.lines).toEqual([
      "Bo posted the 10 small blind",
      "Cy posted the 20 big blind",
      "Ada folded",
      "Bo folded",
      "Cy took 30",
    ]);
  });

  it("leaves out a hand the log can no longer tell whole", () => {
    const entry = (h: number) => ({ hand: h, k: "pause", paused: true }) as const;
    const log = [...Array(LOG_LIMIT)].map((_, i) => entry(i < 5 ? 1 : 2));
    const { hands, trimmed } = handHistory({ log }, name);
    expect(trimmed).toBe(true);
    expect(hands.map((h) => h.hand)).toEqual([2]);
  });

  it("shows the pot less what has been paid out of it", () => {
    let s = hand();
    s = def.reduce(s, { t: "allIn" }).state;
    s = def.reduce(s, { t: "allIn" }).state;
    s = def.reduce(s, { t: "call" }).state;
    expect(potShowing(s)).toBe(3000);
    s = reduceAdmin(s, { t: "awardPot", pot: 0, winners: [1] }).state;
    expect(potShowing(s)).toBe(0);
    expect(logLine(s.log.at(-1)!, name)).toBe("Bo won 3000");
  });
});

describe("what the table is told when the hand moves on", () => {
  it("announces a new hand, each new street and the showdown", () => {
    const before = def.setup({ seats: 3, rng: createRng(1) });
    let s = hand();
    expect(stageNews(before, s)).toEqual({
      eyebrow: "Hand 1",
      title: "Preflop",
      detail: "Deal two cards to each player.",
    });
    let prev = s;
    s = def.reduce(s, { t: "call" }).state;
    // A bet is not news.
    expect(stageNews(prev, s)).toBeNull();
    s = def.reduce(s, { t: "call" }).state;
    prev = s;
    s = def.reduce(s, { t: "check" }).state;
    expect(stageNews(prev, s)).toEqual({ eyebrow: "Hand 1", title: "The flop", detail: "Deal the flop: three cards." });
    for (const title of ["The turn", "The river"]) {
      prev = s;
      for (let i = 0; i < 3; i++) s = def.reduce(s, { t: "check" }).state;
      expect(stageNews(prev, s)?.title).toBe(title);
    }
    prev = s;
    for (let i = 0; i < 3; i++) s = def.reduce(s, { t: "check" }).state;
    expect(stageNews(prev, s)).toEqual({ eyebrow: "Hand 1", title: "Showdown", detail: "Show your hands." });
    // Nothing on a screen's first look, nor once it has been said.
    expect(stageNews(null, s)).toBeNull();
    expect(stageNews(s, s)).toBeNull();
  });

  it("says nothing when a move is taken back", () => {
    let s = hand();
    s = def.reduce(s, { t: "call" }).state;
    s = def.reduce(s, { t: "call" }).state;
    const preflop = s;
    s = def.reduce(s, { t: "check" }).state;
    // Undo puts the preflop position back: the street went backwards.
    expect(stageNews(s, preflop)).toBeNull();
  });

  it("goes straight to the showdown when everybody is all in", () => {
    let s = hand();
    const prev = s;
    s = def.reduce(s, { t: "allIn" }).state;
    s = def.reduce(s, { t: "fold" }).state;
    s = def.reduce(s, { t: "call" }).state;
    expect(stageNews(prev, s)?.title).toBe("Showdown");
    expect(stageNews(prev, s)?.detail).toMatch(/deal out the rest of the board/);
  });
});
