import { describe, expect, it } from "vitest";
import { createRng } from "@/engine/rng";
import type { SeatId } from "@/engine/types";
import { boardHint, logLine, potShowing, stageLabel, undoPreview } from "./describe";
import { createPokerChips, reduceAdmin } from "./rules";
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
