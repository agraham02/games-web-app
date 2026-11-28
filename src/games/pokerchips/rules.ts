/**
 * Poker Chips — GameDefinition. See `types.ts` for what the game is.
 *
 * The flow of a hand:
 *  1. `startRound` deals the chips in — antes, blinds — and the betting
 *     engine takes over.
 *  2. Every move goes through `holdemBetting`'s `applyBet`; streets advance
 *     by themselves when their betting closes (the dealer puts the cards
 *     out; the app only says which street it is).
 *  3. If everyone else folds, the pot is paid at once. Otherwise the hand
 *     stops at a showdown, and the leader awards each pot (`awardPot`). A
 *     pot only one player can win — their own uncalled chips — pays itself.
 *  4. Once every pot is paid the hand is over, and the next waits for the
 *     leader, at the dealer's pace (`nextRound`).
 *
 * With a blind timer on, the blinds go up with the time played, from the
 * next deal after each level runs out (`blinds.ts`).
 *
 * The leader's other moves (`ChipsAdminAction`) are the table's
 * housekeeping. None of them is ever made by a bot or a timer: at a real
 * table a player whose phone has died is still sitting there, so the game
 * waits for them, and the leader may act for them (`actFor`).
 */

import type { GameDefinition, GameEvent, ReduceResult, SeatId, SetupOptions } from "@/engine/types";
import type { Rng } from "@/engine/rng";
import {
  allInAction,
  applyBet,
  bettor,
  computePots,
  contestingSeats,
  dealtSeats,
  handStage,
  legalBets,
  nextButton,
  nextStreet,
  potTotal as potTotalOf,
  splitPot,
  startHand,
  validateBet,
  type BetAction,
  type BetStep,
  type Post,
} from "@/games/_shared/holdemBetting";
import { blindsAt, levelAt, startClock, stopClock } from "./blinds";
import type {
  ChipsAction,
  ChipsAdminAction,
  ChipsLogEntry,
  ChipsState,
} from "./types";

export const MIN_SEATS = 2;
export const MAX_SEATS = 10;
export const LOG_LIMIT = 300;
/** No stack the leader types in may pass this: it keeps every sum a safe
 * integer however many seats and rebuys there are. */
export const MAX_STACK = 10_000_000;

export interface ChipsOptions {
  startingStack: number;
  bigBlind: number;
  /** Defaults to half the big blind, rounded, and at least 1. */
  smallBlind?: number;
  ante?: number;
  rebuys?: boolean;
  /** Minutes at each blind level; 0 (the default) for blinds that stay. */
  blindMinutes?: number;
}

/* ============================================================
   Setup and the deal
   ============================================================ */

export function makeSetup(opts: ChipsOptions) {
  return function setup(setupOpts: SetupOptions): ChipsState {
    const seats = Math.min(MAX_SEATS, Math.max(MIN_SEATS, setupOpts.seats));
    const stacks: Record<SeatId, number> = {};
    const boughtIn: Record<SeatId, number> = {};
    for (let s = 0; s < seats; s++) {
      stacks[s] = opts.startingStack;
      boughtIn[s] = opts.startingStack;
    }
    const baseBlinds = {
      smallBlind: opts.smallBlind ?? Math.max(1, Math.round(opts.bigBlind / 2)),
      bigBlind: opts.bigBlind,
      ante: opts.ante ?? 0,
    };
    return {
      seats,
      ...baseBlinds,
      baseBlinds,
      blindMinutes: opts.blindMinutes ?? 0,
      level: 0,
      clock: { banked: 0, since: null },
      button: 0,
      stacks,
      street: "preflop",
      folded: {},
      streetCommitted: {},
      totalCommitted: {},
      lastRaiseSize: opts.bigBlind,
      raisesThisStreet: 0,
      actedAt: {},
      toAct: [],
      hand: 0,
      startingStack: opts.startingStack,
      rebuys: opts.rebuys ?? true,
      phase: "handOver",
      runout: false,
      pots: [],
      awarded: [],
      boughtIn,
      sittingOut: [],
      paused: false,
      buttonNext: null,
      winner: null,
      result: null,
      log: [],
    };
  };
}

/** Who the next hand would deal in: chips behind, and not sitting out. */
export function dealable(state: ChipsState): SeatId[] {
  const out: SeatId[] = [];
  for (let s = 0; s < state.seats; s++) {
    if ((state.stacks[s] ?? 0) > 0 && !state.sittingOut.includes(s)) out.push(s);
  }
  return out;
}

function withLog(state: ChipsState, ...entries: ChipsLogEntry[]): ChipsState {
  const log = [...state.log, ...entries];
  return { ...state, log: log.length > LOG_LIMIT ? log.slice(log.length - LOG_LIMIT) : log };
}

export function startRound(state: ChipsState, rng: Rng, now = 0): ReduceResult<ChipsState> {
  // A hand dealt into a paused table would be a hand nobody could play.
  if (state.paused) {
    return { state, events: [{ t: "announce", text: "Resume play to deal", tone: "info" }] };
  }
  const dealt = dealable(state);
  if (dealt.length < 2) {
    return {
      state,
      events: [{ t: "announce", text: "Two players need chips to deal a hand", tone: "info" }],
    };
  }
  // The leader's choice where they made one; else hand 1 cuts for the
  // button and every hand after moves it one seat left.
  let button: SeatId;
  if (state.buttonNext !== null) {
    button = dealt.includes(state.buttonNext)
      ? state.buttonNext
      : nextButton(state.buttonNext, dealt, state.seats);
  } else {
    button = state.hand === 0 ? rng.pick(dealt) : nextButton(state.button, dealt, state.seats);
  }
  const raised = raiseBlinds({ ...state, hand: state.hand + 1 }, now);
  const dealtHand = dealHand(raised.state, button, dealt);
  return { state: dealtHand.state, events: [...raised.events, ...dealtHand.events] };
}

/**
 * The blinds for the hand about to be dealt: the level the playing time has
 * reached. The first deal starts the clock.
 */
function raiseBlinds(state: ChipsState, now: number): ReduceResult<ChipsState> {
  if (state.blindMinutes <= 0) return { state, events: [] };
  const timed = { ...state, clock: startClock(state.clock, now) };
  const level = levelAt(timed, now);
  if (level === timed.level) return { state: timed, events: [] };
  const blinds = blindsAt(timed.baseBlinds, level);
  const ante = blinds.ante > 0 ? `, ante ${blinds.ante}` : "";
  return {
    state: withLog({ ...timed, ...blinds, level }, { hand: timed.hand, k: "blinds", ...blinds }),
    events: [
      {
        t: "announce",
        text: `Blinds go up to ${blinds.smallBlind}/${blinds.bigBlind}${ante}`,
        tone: "info",
      },
    ],
  };
}

function dealHand(state: ChipsState, button: SeatId, dealt: readonly SeatId[]): ReduceResult<ChipsState> {
  const { state: posted, posts } = startHand(state, button, dealt);
  let next: ChipsState = {
    ...posted,
    phase: "betting",
    runout: false,
    pots: [],
    awarded: [],
    buttonNext: null,
    result: null,
  };
  next = withLog(next, ...posts.map((p) => postEntry(next.hand, p)));
  const events: GameEvent[] = [{ t: "phase", phase: "preflop" }, ...posts.map(postAnnounce)];
  return advance(next, events);
}

function postEntry(hand: number, p: Post): ChipsLogEntry {
  return { hand, k: "post", seat: p.seat, post: p.kind, amount: p.amount, allIn: p.allIn };
}

const POST_WORDS: Record<Post["kind"], string> = {
  ante: "ante",
  smallBlind: "small blind",
  bigBlind: "big blind",
};

function postAnnounce(p: Post): GameEvent {
  const allIn = p.allIn ? " — all in" : "";
  return {
    t: "announce",
    seat: p.seat,
    actor: p.seat,
    text: `posts the ${p.amount} ${POST_WORDS[p.kind]}${allIn}`,
    selfText: `post the ${p.amount} ${POST_WORDS[p.kind]}${allIn}`,
    tone: "info",
  };
}

/* ============================================================
   Moving the hand along
   ============================================================ */

/**
 * Runs the hand forward from wherever betting left it: opens streets
 * nobody has to act on, pays a pot only one player can win, and stops at
 * the first thing that needs a person — a bet, or the leader at a showdown.
 */
function advance(state: ChipsState, events: GameEvent[]): ReduceResult<ChipsState> {
  let s = state;
  for (;;) {
    const stage = handStage(s);
    if (stage === "betting") return { state: { ...s, phase: "betting" }, events };
    if (stage === "street") {
      s = nextStreet(s);
      // Nobody can bet: the dealer just has to put out the rest.
      if (s.toAct.length === 0) s = { ...s, runout: true };
      s = withLog(s, { hand: s.hand, k: "street", street: s.street });
      events.push({ t: "phase", phase: s.street });
      continue;
    }
    // "won" or "showdown": the betting is over. Won by a fold, it is one
    // pot whatever the layers were: nobody else is left to split it with.
    const pots =
      stage === "won"
        ? [{ amount: potTotalOf(s), eligible: contestingSeats(s) }]
        : computePots(s.totalCommitted, s.folded);
    s = { ...s, phase: "showdown", toAct: [], pots, awarded: pots.map(() => null) };
    pots.forEach((pot, i) => {
      if (pot.eligible.length === 1) s = payPot(s, i, pot.eligible, true, events);
    });
    if (s.awarded.every((a) => a !== null)) s = finishHand(s);
    return { state: s, events };
  }
}

function payPot(
  state: ChipsState,
  index: number,
  winners: readonly SeatId[],
  auto: boolean,
  events: GameEvent[],
): ChipsState {
  const pot = state.pots[index]!;
  const paid = splitPot(pot.amount, winners, state.button, state.seats);
  const stacks = { ...state.stacks };
  for (const [seat, amount] of Object.entries(paid)) {
    stacks[Number(seat)] = (stacks[Number(seat)] ?? 0) + amount;
  }
  const awarded = state.awarded.map((a, i) => (i === index ? paid : a));
  const label = potName(state, index);
  if (winners.length === 1) {
    const w = winners[0]!;
    // A pot a single player covered on their own is their change coming
    // back, not a win; said as such when other players were in the hand.
    const refund = auto && contestingSeats(state).length > 1;
    events.push({
      t: "announce",
      seat: w,
      actor: w,
      text: refund ? `takes back ${pot.amount} uncalled` : `wins the ${label} (${pot.amount})`,
      selfText: refund ? `take back ${pot.amount} uncalled` : `win the ${label} (${pot.amount})`,
      tone: "info",
      selfTone: refund ? "info" : "good",
    });
  } else {
    events.push({ t: "announce", text: `The ${label} (${pot.amount}) is split`, tone: "info" });
  }
  return withLog(
    { ...state, stacks, awarded },
    { hand: state.hand, k: "award", pot: index, winners: [...winners], amount: pot.amount, auto },
  );
}

/** "pot" when there is only one, else "main pot", "side pot 1", … */
export function potName(state: Pick<ChipsState, "pots">, index: number): string {
  const contested = state.pots.filter((p) => p.eligible.length > 1).length;
  if (state.pots.length === 1 || contested <= 1) return "pot";
  return index === 0 ? "main pot" : `side pot ${index}`;
}

function finishHand(state: ChipsState): ChipsState {
  const net: Record<SeatId, number> = {};
  const winners = new Set<SeatId>();
  for (const seat of dealtSeats(state)) net[seat] = -(state.totalCommitted[seat] ?? 0);
  for (const paid of state.awarded) {
    for (const [seat, amount] of Object.entries(paid ?? {})) {
      net[Number(seat)] = (net[Number(seat)] ?? 0) + amount;
      if (amount > 0) winners.add(Number(seat));
    }
  }
  const alive = Object.keys(state.stacks)
    .map(Number)
    .filter((s) => (state.stacks[s] ?? 0) > 0);
  // The game only ends itself when nobody may buy back in.
  const winner = !state.rebuys && alive.length === 1 ? alive[0]! : null;
  return {
    ...state,
    phase: "handOver",
    toAct: [],
    result: { winningSeats: [...winners], net },
    winner,
  };
}

/* ============================================================
   A player's move
   ============================================================ */

function resolve(state: ChipsState, seat: SeatId, action: ChipsAction): BetAction | null {
  if (action.t === "allIn") return allInAction(state, seat);
  return action;
}

function playMove(
  state: ChipsState,
  action: ChipsAction,
  by?: "leader",
): ReduceResult<ChipsState> {
  const seat = bettor(state);
  if (seat === null || state.phase !== "betting") return { state, events: [] };
  const bet = resolve(state, seat, action);
  if (!bet) return { state, events: [] };
  const { state: after, step } = applyBet(state, bet);
  if (!step) return { state, events: [] };
  const entry: ChipsLogEntry = {
    hand: state.hand,
    k: "bet",
    seat,
    kind: step.kind,
    to: step.to,
    added: step.added,
    allIn: step.allIn,
  };
  if (by) entry.by = by;
  return advance(withLog(after, entry), [stepAnnounce(step, by)]);
}

function stepAnnounce(step: BetStep, by?: "leader"): GameEvent {
  const allIn = step.allIn ? " — all in" : "";
  const [text, selfText] = (() => {
    switch (step.kind) {
      case "fold":
        return ["folds", "fold"];
      case "check":
        return ["checks", "check"];
      case "call":
        return [`calls ${step.added}${allIn}`, `call ${step.added}${allIn}`];
      case "bet":
        return [`bets ${step.to}${allIn}`, `bet ${step.to}${allIn}`];
      case "raise":
        return [`raises to ${step.to}${allIn}`, `raise to ${step.to}${allIn}`];
    }
  })();
  const forThem = by === "leader" ? " (by the leader)" : "";
  return {
    t: "announce",
    seat: step.seat,
    actor: step.seat,
    text: text + forThem,
    selfText: selfText + forThem,
    tone: "info",
  };
}

export function reduce(state: ChipsState, action: ChipsAction): ReduceResult<ChipsState> {
  return playMove(state, action);
}

export function legalActions(state: ChipsState, seat: SeatId): ChipsAction[] {
  if (state.phase !== "betting" || state.paused || state.winner !== null) return [];
  const offered: ChipsAction[] = legalBets(state, seat);
  if (offered.length > 0) offered.push({ t: "allIn" });
  return offered;
}

export function validate(state: ChipsState, seat: SeatId, action: ChipsAction): string | null {
  if (legalActions(state, seat).length === 0) return state.paused ? "paused" : "not-your-turn";
  if (!action || typeof action !== "object") return "illegal-action";
  if (action.t === "allIn") return null;
  return validateBet(state, seat, action);
}

export function currentSeat(state: ChipsState): SeatId | null {
  if (state.phase !== "betting" || state.winner !== null) return null;
  return bettor(state);
}

/* ============================================================
   The leader's moves
   ============================================================ */

const isSeat = (state: ChipsState, v: unknown): v is SeatId =>
  typeof v === "number" && Number.isInteger(v) && v >= 0 && v < state.seats;

/**
 * Shape and legality in one, because the action is arbitrary JSON off a
 * socket — nothing about it can be trusted before this has looked.
 */
export function validateAdmin(state: ChipsState, raw: unknown): string | null {
  if (!raw || typeof raw !== "object") return "illegal-action";
  const a = raw as Partial<Record<string, unknown>> & { t?: unknown };
  if (state.winner !== null) return "game-over";
  switch (a.t) {
    case "awardPot": {
      if (state.phase !== "showdown") return "not-a-showdown";
      const i = a.pot;
      if (typeof i !== "number" || !Number.isInteger(i) || i < 0 || i >= state.pots.length) {
        return "illegal-action";
      }
      if (state.awarded[i] !== null) return "already-awarded";
      const winners = a.winners;
      if (!Array.isArray(winners) || winners.length === 0) return "illegal-action";
      if (new Set(winners).size !== winners.length) return "illegal-action";
      const eligible = state.pots[i]!.eligible;
      if (!winners.every((w) => isSeat(state, w) && eligible.includes(w))) return "illegal-action";
      return null;
    }
    case "actFor": {
      if (!isSeat(state, a.seat)) return "illegal-action";
      if (currentSeat(state) !== a.seat) return "not-their-turn";
      const action = a.action as ChipsAction | undefined;
      if (!action || typeof action !== "object") return "illegal-action";
      // Only what nobody would argue with: a check, a call or a fold. A
      // leader betting somebody else's chips is not a thing a table allows.
      if (action.t !== "check" && action.t !== "fold" && action.t !== "call") return "illegal-action";
      return validate({ ...state, paused: false }, a.seat, action);
    }
    case "adjustStack": {
      if (!isSeat(state, a.seat)) return "illegal-action";
      if (state.phase !== "handOver") return "hand-in-play";
      const to = a.to;
      if (typeof to !== "number" || !Number.isInteger(to) || to < 0 || to > MAX_STACK) {
        return "illegal-action";
      }
      return null;
    }
    case "rebuy": {
      if (!isSeat(state, a.seat)) return "illegal-action";
      if (!state.rebuys) return "no-rebuys";
      if (state.phase !== "handOver") return "hand-in-play";
      if ((state.stacks[a.seat] ?? 0) > 0) return "still-has-chips";
      return null;
    }
    case "moveButton": {
      if (!isSeat(state, a.seat)) return "illegal-action";
      if (state.phase === "handOver") return null;
      // Mid-hand only before anybody has acted: the blinds are re-posted.
      if (state.phase === "betting" && state.street === "preflop" && Object.keys(state.actedAt).length === 0) {
        return a.seat in state.folded ? null : "not-in-hand";
      }
      return "hand-in-play";
    }
    case "pause":
      return state.paused ? "illegal-action" : null;
    case "resume":
      return state.paused ? null : "illegal-action";
    case "sitOut":
      if (!isSeat(state, a.seat)) return "illegal-action";
      return state.sittingOut.includes(a.seat) ? "illegal-action" : null;
    case "sitIn":
      if (!isSeat(state, a.seat)) return "illegal-action";
      return state.sittingOut.includes(a.seat) ? null : "illegal-action";
    default:
      return "illegal-action";
  }
}

/** Assumes `validateAdmin` passed. */
export function reduceAdmin(state: ChipsState, raw: unknown, now = 0): ReduceResult<ChipsState> {
  const a = raw as ChipsAdminAction;
  const hand = state.hand;
  switch (a.t) {
    case "awardPot": {
      const events: GameEvent[] = [];
      let next = payPot(state, a.pot, a.winners, false, events);
      if (next.awarded.every((x) => x !== null)) next = finishHand(next);
      return { state: next, events };
    }
    case "actFor": {
      return playMove(state, a.action, "leader");
    }
    case "adjustStack": {
      const from = state.stacks[a.seat] ?? 0;
      const next = withLog(
        { ...state, stacks: { ...state.stacks, [a.seat]: a.to } },
        { hand, k: "adjust", seat: a.seat, from, to: a.to },
      );
      return {
        state: next,
        events: [
          {
            t: "announce",
            seat: a.seat,
            actor: a.seat,
            text: `had their stack set to ${a.to} (was ${from})`,
            selfText: `had your stack set to ${a.to} (was ${from})`,
            tone: "info",
          },
        ],
      };
    }
    case "rebuy": {
      const amount = state.startingStack;
      const next = withLog(
        {
          ...state,
          stacks: { ...state.stacks, [a.seat]: (state.stacks[a.seat] ?? 0) + amount },
          boughtIn: { ...state.boughtIn, [a.seat]: (state.boughtIn[a.seat] ?? 0) + amount },
        },
        { hand, k: "rebuy", seat: a.seat, amount },
      );
      return {
        state: next,
        events: [
          {
            t: "announce",
            seat: a.seat,
            actor: a.seat,
            text: `buys back in for ${amount}`,
            selfText: `buy back in for ${amount}`,
            tone: "info",
          },
        ],
      };
    }
    case "moveButton": {
      const logged = withLog(state, { hand, k: "button", seat: a.seat });
      const events: GameEvent[] = [
        { t: "announce", seat: a.seat, actor: a.seat, text: "has the button", selfText: "have the button", tone: "info" },
      ];
      if (state.phase === "handOver") return { state: { ...logged, buttonNext: a.seat }, events };
      // Before anyone has acted: hand the blinds back and post them again.
      const dealt = dealtSeats(state);
      const stacks = { ...state.stacks };
      for (const s of dealt) stacks[s] = (stacks[s] ?? 0) + (state.totalCommitted[s] ?? 0);
      const redealt = dealHand({ ...logged, stacks }, a.seat, dealt);
      return { state: redealt.state, events: [...events, ...redealt.events] };
    }
    case "pause":
    case "resume": {
      const paused = a.t === "pause";
      // The blind clock counts playing time. It starts with the first deal,
      // so a pause before that has nothing to stop or restart.
      const clock =
        state.blindMinutes <= 0 || state.hand === 0
          ? state.clock
          : paused
            ? stopClock(state.clock, now)
            : startClock(state.clock, now);
      return {
        state: withLog({ ...state, paused, clock }, { hand, k: "pause", paused }),
        events: [{ t: "announce", text: paused ? "The table is paused" : "Play on", tone: "info" }],
      };
    }
    case "sitOut":
    case "sitIn": {
      const out = a.t === "sitOut";
      const sittingOut = out
        ? [...state.sittingOut, a.seat]
        : state.sittingOut.filter((s) => s !== a.seat);
      return {
        state: withLog({ ...state, sittingOut }, { hand, k: "sit", seat: a.seat, out }),
        events: [
          {
            t: "announce",
            seat: a.seat,
            actor: a.seat,
            text: out ? "sits out" : "sits back in",
            selfText: out ? "sit out" : "sit back in",
            tone: "info",
          },
        ],
      };
    }
  }
}

/** The seat an admin move is made on behalf of, if it is one. */
export function actsFor(_state: ChipsState, raw: unknown): SeatId | null {
  const a = raw as { t?: unknown; seat?: unknown };
  return a && a.t === "actFor" && typeof a.seat === "number" ? a.seat : null;
}

/* ============================================================
   Definition
   ============================================================ */

/** Never actually seated: the game is humans only. It exists because the
 * type asks for bots, and the platform's own test loops play them. */
const passiveBot = {
  id: "passive",
  choose(state: ChipsState, seat: SeatId): ChipsAction {
    const offered = legalActions(state, seat);
    return offered.find((a) => a.t === "check") ?? offered.find((a) => a.t === "call") ?? { t: "fold" };
  },
  thinkMs: () => 0,
};

export function createPokerChips(opts: ChipsOptions): GameDefinition<ChipsState, ChipsAction> {
  return {
    id: "pokerchips",
    name: "Poker Chips",
    minSeats: MIN_SEATS,
    maxSeats: MAX_SEATS,
    setup: makeSetup(opts),
    timed: true,
    reduce,
    legalActions,
    validate,
    pieces: () => ({}),
    placements: () => ({}),
    // Nothing is hidden: every chip is on the table for all to see.
    playerView: (state) => state,
    currentSeat,
    isOver: (state) => state.winner !== null,
    startRound,
    isRoundOver: (state) => state.phase === "handOver",
    undoable: true,
    admin: { validate: validateAdmin, reduce: reduceAdmin, actsFor },
    bots: { casual: passiveBot, steady: passiveBot, sharp: passiveBot },
  };
}
