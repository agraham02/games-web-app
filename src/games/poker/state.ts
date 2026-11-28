/**
 * Pure queries over PokerState — turn order, side pots, positions.
 *
 * Split out from rules.ts the same way LRC's state.ts is: rules.ts and
 * bots.ts both need these, and neither should own them.
 *
 * Seat numbering runs anticlockwise (table/geometry.ts) — seat N+1 is
 * the physical player to seat N's left, which is the direction every
 * "next to act" walk below moves in.
 */

import type { PieceId, SeatId } from "@/engine/types";
import {
  nextButton as nextEligibleButton,
  splitPot,
} from "@/games/_shared/holdemBetting";
import type { HandValue } from "./hand";
import { compareHandValues } from "./hand";
import type { PokerState, PokerStreet, PotLayer } from "./types";

/**
 * The betting rules are shared with Poker Chips and live in
 * `_shared/holdemBetting.ts`: blinds, turn order, amounts, side pots.
 * Re-exported so this game's readers have one place to ask.
 */
export {
  actableSeats,
  amountToCall,
  betLevel,
  betRange,
  bigBlindOf,
  bigBlindSeat,
  computePots,
  contestingSeats,
  dealtSeats,
  isAllIn,
  isHeadsUp,
  positionBadge,
  postflopOrder,
  potTotal,
  preflopOrder,
  seatOrderAfter,
  smallBlindOf,
  smallBlindSeat,
} from "@/games/_shared/holdemBetting";

export const MIN_SEATS = 2;
export const MAX_SEATS = 10;

/**
 * How long a player at a showdown has to show before their hand is mucked
 * for them — the real convention: mucked unless actively shown. The page
 * mucks when its own five seconds run out; the session does it
 * `SHOWDOWN_GRACE_MS` later whatever the page is doing, because a hidden
 * tab's timers barely run and the table used to wait on it.
 */
export const SHOWDOWN_MS = 5_000;
export const SHOWDOWN_GRACE_MS = 900;

/* ============================================================
   Who is still in the match
   ============================================================ */

/** True only BETWEEN hands — mid-hand, a 0 stack usually means all-in,
 * not busted (see `isAllIn`). Read this at the top of `startRound`,
 * never mid-hand. */
export function liveMatchSeats(state: Pick<PokerState, "seats" | "stacks">): SeatId[] {
  const out: SeatId[] = [];
  for (let s = 0; s < state.seats; s++) if ((state.stacks[s] ?? 0) > 0) out.push(s);
  return out;
}

/** Next LIVE-MATCH seat past `from`, skipping busted seats — how the
 * button rotates each hand. */
export function nextButton(state: Pick<PokerState, "seats" | "stacks">, from: SeatId): SeatId {
  return nextEligibleButton(from, liveMatchSeats(state), state.seats);
}

/* ============================================================
   Street
   ============================================================ */

/** The street the community cards say it is. `state.street` moves in step
 * with them; this is for a reader holding only the cards. */
export function deriveStreet(state: Pick<PokerState, "communityOrder">): PokerStreet {
  const n = state.communityOrder.length;
  if (n >= 5) return "river";
  if (n === 4) return "turn";
  if (n === 3) return "flop";
  return "preflop";
}

/* ============================================================
   Cards
   ============================================================ */

/** This seat's 2 hole card ids, sorted for a stable, testable order. */
export function seatHoleCards(state: PokerState, seat: SeatId): PieceId[] {
  return Object.entries(state.cardOwner)
    .filter(([, owner]) => owner === seat)
    .map(([id]) => id)
    .sort();
}

/* ============================================================
   Paying the pots
   ============================================================ */

/**
 * Pays every layer to its best eligible hand(s), splitting a tie by the
 * shared odd-chip rule (`splitPot`). Independent per layer, so a main pot
 * and a side pot can split differently and both resolve correctly.
 */
export function awardPots(
  layers: readonly PotLayer[],
  bestHand: (seat: SeatId) => HandValue,
  button: SeatId,
  seats: number,
): { deltas: Record<SeatId, number>; winningSeats: SeatId[] } {
  const deltas: Record<SeatId, number> = {};
  const winningSeats = new Set<SeatId>();
  const award = (seat: SeatId, amount: number) => {
    deltas[seat] = (deltas[seat] ?? 0) + amount;
  };

  for (const layer of layers) {
    if (layer.eligible.length === 0) continue; // Defensive: unreachable by construction.
    if (layer.eligible.length === 1) {
      award(layer.eligible[0]!, layer.amount);
      winningSeats.add(layer.eligible[0]!);
      continue;
    }
    let best: SeatId[] = [layer.eligible[0]!];
    let bestValue = bestHand(layer.eligible[0]!);
    for (const seat of layer.eligible.slice(1)) {
      const value = bestHand(seat);
      const cmp = compareHandValues(value, bestValue);
      if (cmp > 0) {
        best = [seat];
        bestValue = value;
      } else if (cmp === 0) {
        best.push(seat);
      }
    }
    for (const [seat, amount] of Object.entries(splitPot(layer.amount, best, button, seats))) {
      award(Number(seat), amount);
    }
    best.forEach((s) => winningSeats.add(s));
  }

  return { deltas, winningSeats: [...winningSeats] };
}
