/**
 * Poker Chips in words: what the table shows and what the log says. Pure,
 * so the wording is tested once rather than read off a screen.
 */

import type { SeatId } from "@/engine/types";
import { potTotal } from "@/games/_shared/holdemBetting";
import { LOG_LIMIT } from "./rules";
import type { ChipsLogEntry, ChipsState } from "./types";

const STREET_NAMES = { preflop: "Preflop", flop: "Flop", turn: "Turn", river: "River" } as const;

/** The badge at the top of the table. */
export function stageLabel(state: ChipsState): string {
  if (state.phase === "showdown") return "Showdown";
  if (state.phase === "handOver") return state.hand === 0 ? "Starting" : "Hand over";
  return STREET_NAMES[state.street];
}

/**
 * What the dealer should have out on the table right now. Said because a
 * real dealer forgets, and a chip app is the one thing at the table that
 * always knows which street it is.
 */
export function boardHint(state: ChipsState): string | null {
  if (state.phase === "showdown") {
    return state.runout
      ? "Nobody can bet any more: deal out the rest of the board, then show your hands."
      : "Show your hands.";
  }
  if (state.phase !== "betting") return null;
  switch (state.street) {
    case "preflop":
      return null;
    case "flop":
      return "Deal the flop: three cards.";
    case "turn":
      return "Deal the turn: one card.";
    case "river":
      return "Deal the river: one card.";
  }
}

/** Where a hand is, as far as an announcement cares. */
export type Stage = Pick<ChipsState, "hand" | "phase" | "street">;

export interface StageNews {
  eyebrow: string;
  title: string;
  detail: string | null;
}

const STREET_ORDER = ["preflop", "flop", "turn", "river"] as const;
const STREET_TITLES = { preflop: "Preflop", flop: "The flop", turn: "The turn", river: "The river" } as const;

/**
 * What to announce to the whole table when the hand moves on from `prev`
 * to `next`: a new hand, a new street, or the showdown. Null for anything
 * else, a step BACK (an undo) included: an announcement is news, and
 * taking a move back is not a new street.
 */
export function stageNews(prev: Stage | null, next: ChipsState): StageNews | null {
  if (!prev || next.hand === 0) return null;
  const eyebrow = `Hand ${next.hand}`;
  if (next.phase === "showdown") {
    const already = prev.hand === next.hand && prev.phase === "showdown";
    return already || prev.hand > next.hand ? null : { eyebrow, title: "Showdown", detail: boardHint(next) };
  }
  if (next.phase !== "betting") return null;
  if (next.hand > prev.hand) {
    return { eyebrow, title: STREET_TITLES.preflop, detail: "Deal two cards to each player." };
  }
  if (next.hand < prev.hand || prev.phase !== "betting") return null;
  const moved = STREET_ORDER.indexOf(next.street) > STREET_ORDER.indexOf(prev.street);
  return moved ? { eyebrow, title: STREET_TITLES[next.street], detail: boardHint(next) } : null;
}

/** Every chip in the middle, awarded pots excepted. */
export function potShowing(state: ChipsState): number {
  const awarded = state.awarded.reduce(
    (n, a) => n + Object.values(a ?? {}).reduce((x, y) => x + y, 0),
    0,
  );
  return potTotal(state) - awarded;
}

const POSTS = { ante: "ante", smallBlind: "small blind", bigBlind: "big blind" } as const;

/** One log line. `name` says who a seat is from this viewer's chair. */
export function logLine(entry: ChipsLogEntry, name: (seat: SeatId) => string): string {
  switch (entry.k) {
    case "post":
      return `${name(entry.seat)} posted the ${entry.amount} ${POSTS[entry.post]}${entry.allIn ? ", all in" : ""}`;
    case "bet": {
      const who = name(entry.seat);
      const forThem = entry.by === "leader" ? " (by the leader)" : "";
      const allIn = entry.allIn ? ", all in" : "";
      switch (entry.kind) {
        case "fold":
          return `${who} folded${forThem}`;
        case "check":
          return `${who} checked${forThem}`;
        case "call":
          return `${who} called ${entry.added}${allIn}${forThem}`;
        case "bet":
          return `${who} bet ${entry.to}${allIn}${forThem}`;
        case "raise":
          return `${who} raised to ${entry.to}${allIn}${forThem}`;
      }
      break;
    }
    case "street":
      return `The ${entry.street}`;
    case "award": {
      const who = entry.winners.map(name).join(" and ");
      if (entry.winners.length > 1) return `${who} split ${entry.amount}`;
      return entry.auto ? `${who} took ${entry.amount}` : `${who} won ${entry.amount}`;
    }
    case "rebuy":
      return `${name(entry.seat)} bought back in for ${entry.amount}`;
    case "adjust": {
      const who = name(entry.seat);
      return `${who === "You" ? "Your" : `${who}'s`} stack set to ${entry.to} (was ${entry.from})`;
    }
    case "button":
      return `The button moved to ${name(entry.seat)}`;
    case "sit":
      return `${name(entry.seat)} ${entry.out ? "sat out" : "sat back in"}`;
    case "pause":
      return entry.paused ? "The table was paused" : "Play resumed";
    case "blinds":
      return `Blinds went up to ${entry.smallBlind}/${entry.bigBlind}${entry.ante > 0 ? `, ante ${entry.ante}` : ""}`;
  }
  return "";
}

export interface HandRecord {
  hand: number;
  lines: string[];
}

/**
 * The hands played, newest first, each in the order it happened. The log is
 * capped (`LOG_LIMIT`), so once it is full its oldest hand may be missing its
 * start: that one is left out, and `trimmed` says older hands are gone.
 */
export function handHistory(
  state: Pick<ChipsState, "log">,
  name: (seat: SeatId) => string,
): { hands: HandRecord[]; trimmed: boolean } {
  const hands: HandRecord[] = [];
  for (const entry of state.log) {
    // Hand 0 is the table before the first deal (a pause, a button moved).
    if (entry.hand === 0) continue;
    const last = hands[hands.length - 1];
    if (last && last.hand === entry.hand) last.lines.push(logLine(entry, name));
    else hands.push({ hand: entry.hand, lines: [logLine(entry, name)] });
  }
  const trimmed = state.log.length >= LOG_LIMIT;
  if (trimmed) hands.shift();
  return { hands: hands.reverse(), trimmed };
}

/**
 * What Undo would take back, said before it is pressed. A deal posts the
 * blinds in one step, so undoing a deal is said as the deal rather than
 * as its last blind.
 */
export function undoPreview(state: ChipsState, name: (seat: SeatId) => string): string | null {
  const last = state.log.at(-1);
  if (!last) return null;
  if (last.k === "post") return `the deal of hand ${last.hand}`;
  if (last.k === "street") {
    // The street opened as a consequence of the move before it.
    const before = [...state.log].reverse().find((e) => e.k !== "street");
    return before ? logLine(before, name) : null;
  }
  if (last.k === "award" && last.auto) {
    // Paid by itself, as the result of the move before it.
    const before = [...state.log].reverse().find((e) => !(e.k === "award" && e.auto) && e.k !== "street");
    return before ? logLine(before, name) : null;
  }
  return logLine(last, name);
}
