/**
 * A Poker Chips night on one phone: no room, no server, no network.
 *
 * The same rules as a room's table, driven here instead of by a
 * `GameSession`: every move goes through the definition's own `validate`
 * before its `reduce`, and each position moved on from is kept for Undo. The
 * whole night is a plain object, so it can be saved after every move and
 * found again after a refresh or a closed tab (`nightStore.ts`).
 */

import { createRng } from "@/engine/rng";
import type { GameEvent, ReduceResult } from "@/engine/types";
import { createPokerChips } from "@/games/pokerchips/rules";
import type { ChipsAction, ChipsAdminAction, ChipsState } from "@/games/pokerchips/types";
import { UNDO_LIMIT } from "@/session/GameSession";
import type { SettlementView } from "@/session/protocol";
import { GAMES } from "@/session/registry";
import { chipStandings, settleUp } from "@/session/settle";
import type { NightRow } from "./NightSummary";

export interface LocalNight {
  v: 1;
  /** Seat order, clockwise. */
  names: string[];
  /** The game's settings, parsed. */
  settings: Record<string, unknown>;
  seed: number;
  state: ChipsState;
  /** Positions to undo to, newest last. */
  history: ChipsState[];
  /** The results are showing. */
  ended: boolean;
}

export type NightMove =
  /** The player on turn. */
  | { t: "action"; action: ChipsAction }
  | { t: "admin"; action: ChipsAdminAction }
  | { t: "deal" }
  | { t: "undo" };

/** What an unnamed player is called. */
export const playerPlaceholder = (i: number) => `Player ${i + 1}`;

/** The names as they will be played: tidied, and blanks filled in. */
export const seatedNames = (names: readonly string[]) =>
  names.map((n, i) => n.replace(/\s+/g, " ").trim() || playerPlaceholder(i));

export const definitionFor = (settings: Record<string, unknown>) => {
  const s = GAMES.pokerchips.parse(settings);
  return createPokerChips({
    startingStack: s.startingStack as number,
    bigBlind: s.bigBlind as number,
    ante: s.ante as number,
    rebuys: s.rebuys as boolean,
    blindMinutes: s.blindMinutes as number,
  });
};

/** Sits everyone down and deals the first hand, as a room's Start does. */
export function newNight(
  names: readonly string[],
  settings: Readonly<Record<string, unknown>>,
  seed: number,
  now: number,
): { night: LocalNight; events: GameEvent[] } {
  const parsed = GAMES.pokerchips.parse(settings);
  const definition = definitionFor(parsed);
  const rng = createRng(seed);
  const set = definition.setup({ seats: names.length, rng });
  const dealt = definition.startRound!(set, rng, now);
  return {
    night: { v: 1, names: [...names], settings: parsed, seed, state: dealt.state, history: [], ended: false },
    events: dealt.events,
  };
}

/** One move, or null when the rules refuse it (a stale double tap). */
export function applyMove(
  night: LocalNight,
  move: NightMove,
  now: number,
): { night: LocalNight; events: GameEvent[] } | null {
  if (move.t === "undo") {
    const previous = night.history.at(-1);
    if (!previous) return null;
    return {
      night: { ...night, state: previous, history: night.history.slice(0, -1) },
      events: [{ t: "announce", text: "The last move was undone", tone: "info" }],
    };
  }
  const definition = definitionFor(night.settings);
  const { state } = night;
  if (definition.isOver(state)) return null;
  let result: ReduceResult<ChipsState>;
  switch (move.t) {
    case "action": {
      const seat = definition.currentSeat(state);
      if (seat === null || definition.validate!(state, seat, move.action) !== null) return null;
      result = definition.reduce(state, move.action);
      break;
    }
    case "admin": {
      if (definition.admin!.validate(state, move.action) !== null) return null;
      result = definition.admin!.reduce(state, move.action, now);
      break;
    }
    case "deal": {
      if (!definition.isRoundOver!(state)) return null;
      // Dealt from the night's own seed and hand number: only the button's
      // first cut is random, and it must not change on a reload.
      result = definition.startRound!(state, createRng(night.seed + state.hand + 1), now);
      break;
    }
  }
  if (result.state === state) return { night, events: result.events };
  return {
    night: {
      ...night,
      state: result.state,
      history: [...night.history, state].slice(-UNDO_LIMIT),
    },
    events: result.events,
  };
}

export function nightRows(night: LocalNight): NightRow[] {
  return chipStandings(night.state).map(({ seat, bought, held }) => ({
    key: String(seat),
    name: night.names[seat] ?? `Seat ${seat + 1}`,
    bought,
    final: held,
  }));
}

/** Who pays whom, when the chips were bought with money; else null. */
export function nightSettlement(night: LocalNight): SettlementView | null {
  const stints = night.names.map((_, seat) => ({ who: seat, seat, from: 0, to: null }));
  const settled = settleUp("pokerchips", night.state, night.settings, stints);
  if (!settled) return null;
  const name = (seat: number) => night.names[seat] ?? `Seat ${seat + 1}`;
  return {
    gameId: "pokerchips",
    stake: settled.stake,
    finished: definitionFor(night.settings).isOver(night.state),
    results: settled.results.map((r) => ({ session: String(r.who), name: name(r.who), cents: r.cents })),
    payments: settled.payments.map((p) => ({
      from: String(p.from),
      fromName: name(p.from),
      to: String(p.to),
      toName: name(p.to),
      cents: p.cents,
    })),
    botsLeftOut: settled.botsLeftOut,
  };
}
