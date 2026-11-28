/**
 * A Poker Chips move, shown before the server has answered it.
 *
 * Everything here is a number, and nothing is hidden (`playerView` is the
 * whole state), so the game's own rules give exactly the position the server
 * will send: the same `reduce` for a bet, `reduceAdmin` for the leader's
 * table moves, `startRound` for the next deal. The screen shows the guess
 * until any newer position arrives, which replaces it whatever it says.
 *
 * Not guessed: undo (the positions it goes back to are the server's), and
 * the first deal of a game, whose button is drawn at random.
 *
 * `predictChips.test.ts` plays whole hands through the real server and holds
 * every guess to the frame that answers it.
 */

import type { Rng } from "@/engine/rng";
import type { SeatId } from "@/engine/types";
import { dealable, reduce, reduceAdmin, startRound, validate, validateAdmin } from "@/games/pokerchips/rules";
import type { ChipsAction, ChipsAdminAction, ChipsState } from "@/games/pokerchips/types";

export type ChipsMove =
  | { t: "action"; seat: SeatId; action: ChipsAction }
  | { t: "admin"; action: ChipsAdminAction }
  | { t: "deal" };

/** For a deal that must not need chance: one that does is not guessed. */
const NO_CHANCE: Rng = new Proxy({} as Rng, {
  get: () => {
    throw new Error("a deal that needs chance is not predicted");
  },
});

/** The position after `move`, or null where it waits for the server. */
export function predictChips(state: ChipsState, move: ChipsMove, now: number): ChipsState | null {
  try {
    switch (move.t) {
      case "action":
        if (state.phase !== "betting" || state.toAct[0] !== move.seat) return null;
        if (validate(state, move.seat, move.action) !== null) return null;
        return reduce(state, move.action).state;
      case "admin":
        if (validateAdmin(state, move.action) !== null) return null;
        return reduceAdmin(state, move.action, now).state;
      case "deal":
        if (state.phase !== "handOver" || state.paused || state.hand === 0) return null;
        if (dealable(state).length < 2) return null;
        return startRound(state, NO_CHANCE, now).state;
    }
  } catch {
    return null;
  }
}
