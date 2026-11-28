/**
 * Poker Chips — the phones are the chips; the cards are real, on a real
 * table, and the app never sees them.
 *
 * It tracks the money: stacks, blinds, bets, side pots and the button. It
 * cannot know who holds the best hand, so a showdown stops and the table's
 * leader says who won each pot (`awardPot`). Everything else the betting
 * engine decides (`_shared/holdemBetting.ts`).
 *
 * Nothing here is hidden — every number is on the table anyway — so
 * `playerView` is the identity.
 */

import type { SeatId } from "@/engine/types";
import type { BetAction, BettingState, PotLayer, Street } from "@/games/_shared/holdemBetting";

export type ChipsPhase =
  /** Someone owes a decision (see `toAct`). */
  | "betting"
  /** The betting is over and two or more players are still in: the
   * leader says who won each pot. */
  | "showdown"
  /** Paid out. The next hand waits for the leader (`nextRound`). */
  | "handOver";

export type ChipsLogEntry = { hand: number } & (
  | { k: "post"; seat: SeatId; post: "ante" | "smallBlind" | "bigBlind"; amount: number; allIn: boolean }
  | { k: "bet"; seat: SeatId; kind: BetAction["t"]; to: number; added: number; allIn: boolean; by?: "leader" }
  | { k: "street"; street: Street }
  | { k: "award"; pot: number; winners: SeatId[]; amount: number; auto: boolean }
  | { k: "rebuy"; seat: SeatId; amount: number }
  | { k: "adjust"; seat: SeatId; from: number; to: number }
  | { k: "button"; seat: SeatId }
  | { k: "sit"; seat: SeatId; out: boolean }
  | { k: "pause"; paused: boolean }
  | { k: "blinds"; smallBlind: number; bigBlind: number; ante: number }
);

export interface ChipsHandResult {
  /** Who was paid from any pot. */
  winningSeats: SeatId[];
  /** Net stack change this hand, for every seat dealt in. */
  net: Record<SeatId, number>;
}

export interface ChipsState extends BettingState {
  /** 1-based; 0 before the first deal. */
  hand: number;
  startingStack: number;
  /** Whether a busted seat may buy back in. */
  rebuys: boolean;
  /** Minutes at each blind level; 0 when the blinds never go up. */
  blindMinutes: number;
  /** What the first level is played at: every level multiplies these. */
  baseBlinds: { smallBlind: number; bigBlind: number; ante: number };
  /** The blind level the last hand was dealt at, from 0. */
  level: number;
  /**
   * The blind clock, in the server's time: playing time banked before it
   * last started, and when that was, or null while it is stopped (before
   * the first deal, and while paused).
   */
  clock: { banked: number; since: number | null };
  phase: ChipsPhase;
  /**
   * Set when the betting ended before the river because nobody could bet
   * any more (an all-in): the dealer still has to put out the rest of the
   * board before anyone looks at a hand.
   */
  runout: boolean;
  /** At a showdown: every pot, main first, fixed for the showdown. */
  pots: PotLayer[];
  /** Index-aligned with `pots`: who was paid what, once awarded. */
  awarded: (Record<SeatId, number> | null)[];
  /** Chips each seat has bought, starting stack and rebuys: what settling
   * up measures a stack against. */
  boughtIn: Record<SeatId, number>;
  /** Not dealt in until they sit back in. */
  sittingOut: SeatId[];
  /** Player moves are refused while the leader has the table paused. */
  paused: boolean;
  /** The button to deal the next hand from, where the leader moved it. */
  buttonNext: SeatId | null;
  /** Set when one player holds every chip and nobody may buy back in. */
  winner: SeatId | null;
  result: ChipsHandResult | null;
  /** Most recent last, capped at `LOG_LIMIT`. */
  log: ChipsLogEntry[];
}

/** A player's own move. `allIn` is the shove button: a bet or raise of
 * everything where one is allowed, otherwise a call of everything. */
export type ChipsAction = BetAction | { t: "allIn" };

/** The leader's moves (`GameDefinition.admin`). */
export type ChipsAdminAction =
  | { t: "awardPot"; pot: number; winners: SeatId[] }
  /** A move for a seat whose player is not here. The room refuses it while
   * they are (`actsFor`). */
  | { t: "actFor"; seat: SeatId; action: ChipsAction }
  | { t: "adjustStack"; seat: SeatId; to: number }
  | { t: "rebuy"; seat: SeatId }
  | { t: "moveButton"; seat: SeatId }
  | { t: "pause" }
  | { t: "resume" }
  | { t: "sitOut"; seat: SeatId }
  | { t: "sitIn"; seat: SeatId };
