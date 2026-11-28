/**
 * No-limit hold'em BETTING, with no cards in it.
 *
 * Blinds and antes, whose turn it is, how much a seat may bet, when a
 * street is over, and how the pot splits into side pots — everything about
 * the chips and nothing about the cards. Poker Chips (real cards on a real
 * table, phones as chips) is built on this; digital Poker deals the cards
 * around the same rules.
 *
 * Every function is pure and generic over `B extends BettingState`, so a
 * game's own state can carry its own fields beside these and get them back
 * untouched.
 *
 * Seat numbering runs anticlockwise (table/geometry.ts): seat N+1 is the
 * player to seat N's left, the direction every "next to act" walk moves.
 *
 * Three rules here are deliberately the real ones, where digital Poker's
 * first engine had simplified them:
 *
 *  1. A SHORT ALL-IN reopens raising only for a seat that has not acted
 *     since the last full raise — or that now faces, in total, at least a
 *     full raise since it last acted (several short all-ins can add up to
 *     one). See `mayRaise`.
 *  2. A seat that cannot cover the call is offered the call (all in), never
 *     a "raise" to less than the bet it faces.
 *  3. Once at most one seat can still put chips in, and it already matches
 *     everyone, nobody is asked anything more: the board just runs out.
 *
 * And one convention real rooms use: preflop, the amount to match is never
 * less than the full big blind, even when the big blind was short and
 * posted all in for less.
 */

import type { SeatId } from "@/engine/types";

export type Street = "preflop" | "flop" | "turn" | "river";

export const STREETS: readonly Street[] = ["preflop", "flop", "turn", "river"];

export interface BettingState {
  seats: number;
  smallBlind: number;
  bigBlind: number;
  /** Paid by every seat dealt in, before the blinds; 0 for none. Dead
   * money: it builds the pot but is not part of any seat's street bet. */
  ante: number;
  button: SeatId;
  /** Chips NOT yet committed to this hand. Mid-hand, 0 usually means all
   * in, not busted. */
  stacks: Record<SeatId, number>;
  street: Street;
  /** Has an entry for exactly the seats dealt into this hand — its keys are
   * who is in the hand, for the whole of it (`dealtSeats`). */
  folded: Record<SeatId, boolean>;
  /** This street only. */
  streetCommitted: Record<SeatId, number>;
  /** The whole hand, antes included — side pots are layered off this. */
  totalCommitted: Record<SeatId, number>;
  /** The size of the last FULL bet or raise this street: what the next
   * raise has to add, at least. */
  lastRaiseSize: number;
  /** Full bets and raises this street. Public: anyone can count them. */
  raisesThisStreet: number;
  /**
   * The bet level each seat last acted INTO this street (check, call, bet
   * or raise; posting a blind is not acting). Absent = has not acted.
   * It is what decides whether a short all-in has reopened the raising
   * for a seat (`mayRaise`).
   */
  actedAt: Record<SeatId, number>;
  /** Seats still owed a decision this street; `toAct[0]` is on turn. */
  toAct: SeatId[];
}

export type BetAction =
  | { t: "fold" }
  | { t: "check" }
  | { t: "call" }
  /** Nobody has bet yet this street. `to` is the seat's TOTAL for the
   * street once it lands, not the chips added. */
  | { t: "bet"; to: number }
  /** Somebody has. Same total-not-delta shape. */
  | { t: "raise"; to: number };

/** What one action did — enough to say it out loud and to log it. */
export interface BetStep {
  seat: SeatId;
  kind: BetAction["t"];
  /** The seat's street total afterwards. */
  to: number;
  /** Chips this action put in. */
  added: number;
  allIn: boolean;
  /** A bet or raise big enough to reopen the betting. */
  full: boolean;
}

export interface Post {
  seat: SeatId;
  kind: "ante" | "smallBlind" | "bigBlind";
  amount: number;
  allIn: boolean;
}

export interface PotLayer {
  amount: number;
  /** Seats still in who covered this layer — its winner comes from these. */
  eligible: SeatId[];
}

/* ============================================================
   Seat walks
   ============================================================ */

function seatOrderFromInclusive(from: SeatId, seats: number): SeatId[] {
  return Array.from({ length: seats }, (_, i) => (from + i) % seats);
}

/** Every seat, starting immediately LEFT of `from`, once round the table. */
export function seatOrderAfter(from: SeatId, seats: number): SeatId[] {
  return seatOrderFromInclusive((from + 1) % seats, seats);
}

function nextInList(list: readonly SeatId[], from: SeatId, seats: number): SeatId {
  const set = new Set(list);
  let s = from;
  for (let i = 0; i < seats; i++) {
    s = (s + 1) % seats;
    if (set.has(s)) return s;
  }
  return from;
}

/* ============================================================
   Who is in the hand
   ============================================================ */

export function dealtSeats(b: Pick<BettingState, "folded">): SeatId[] {
  return Object.keys(b.folded)
    .map(Number)
    .sort((x, y) => x - y);
}

export function isHeadsUp(b: Pick<BettingState, "folded">): boolean {
  return dealtSeats(b).length === 2;
}

/** Still able to WIN: dealt in and not folded, all-in seats included. */
export function contestingSeats(b: Pick<BettingState, "folded">): SeatId[] {
  return dealtSeats(b).filter((s) => !b.folded[s]);
}

/** Still able to put chips in: contesting, with chips behind. */
export function actableSeats(b: Pick<BettingState, "folded" | "stacks">): SeatId[] {
  return contestingSeats(b).filter((s) => (b.stacks[s] ?? 0) > 0);
}

export function isAllIn(b: Pick<BettingState, "folded" | "stacks">, seat: SeatId): boolean {
  return seat in b.folded && !b.folded[seat] && (b.stacks[seat] ?? 0) === 0;
}

/* ============================================================
   Blinds and the button
   ============================================================ */

/** Heads-up, the button IS the small blind — the one inversion hold'em
 * has. Postflop order needs no matching branch: the seat after the button
 * is then the big blind, who correctly acts first. */
export function smallBlindOf(button: SeatId, dealt: readonly SeatId[], seats: number): SeatId {
  if (dealt.length === 2) return button;
  return nextInList(dealt, button, seats);
}

export function bigBlindOf(button: SeatId, dealt: readonly SeatId[], seats: number): SeatId {
  return nextInList(dealt, smallBlindOf(button, dealt, seats), seats);
}

export function smallBlindSeat(b: Pick<BettingState, "button" | "folded" | "seats">): SeatId {
  return smallBlindOf(b.button, dealtSeats(b), b.seats);
}

export function bigBlindSeat(b: Pick<BettingState, "button" | "folded" | "seats">): SeatId {
  return bigBlindOf(b.button, dealtSeats(b), b.seats);
}

/** The next seat in `eligible` after `from` — the button's move each hand,
 * skipping anyone not being dealt in. */
export function nextButton(from: SeatId, eligible: readonly SeatId[], seats: number): SeatId {
  return nextInList(eligible, from, seats);
}

/** One badge per seat: dealer first, then the blinds. Heads-up the button
 * shows just "D" (it is also the small blind — one disc at a real table). */
export function positionBadge(
  b: Pick<BettingState, "button" | "folded" | "seats">,
  seat: SeatId,
): "D" | "SB" | "BB" | null {
  if (!(seat in b.folded)) return null;
  if (seat === b.button) return "D";
  if (seat === smallBlindSeat(b)) return "SB";
  if (seat === bigBlindSeat(b)) return "BB";
  return null;
}

/* ============================================================
   Amounts
   ============================================================ */

export function highestStreetCommitted(b: Pick<BettingState, "streetCommitted">): number {
  return Math.max(0, ...Object.values(b.streetCommitted));
}

/**
 * The street total a seat has to reach to stay in. Preflop it is never
 * less than the full big blind — a short big blind who posted all in for
 * less does not make the hand cheaper for everyone else.
 */
export function betLevel(b: Pick<BettingState, "street" | "streetCommitted" | "bigBlind">): number {
  const highest = highestStreetCommitted(b);
  return b.street === "preflop" ? Math.max(highest, b.bigBlind) : highest;
}

/**
 * Chips this seat needs to add to stay in — never more than the most any
 * opponent still in could have in this street. That cap only ever bites on
 * the big-blind convention above: heads-up against a big blind all in for
 * less than a full blind, the small blind matches what the big blind has
 * in, not a big blind nobody posted.
 */
export function amountToCall(b: BettingState, seat: SeatId): number {
  const reach = Math.max(
    0,
    ...contestingSeats(b)
      .filter((s) => s !== seat)
      .map((s) => (b.streetCommitted[s] ?? 0) + (b.stacks[s] ?? 0)),
  );
  return Math.max(0, Math.min(betLevel(b), reach) - (b.streetCommitted[seat] ?? 0));
}

/** The pot: every chip committed this hand, antes and all. */
export function potTotal(b: Pick<BettingState, "totalCommitted">): number {
  return Object.values(b.totalCommitted).reduce((n, v) => n + v, 0);
}

/**
 * The [min, max] street total a bet or raise may take this seat to. `max`
 * is the whole stack (all in); `min` is a full bet or raise, clamped down
 * to `max` when the seat cannot afford one — its only bet-shaped move is
 * then to shove for less.
 */
export function betRange(b: BettingState, seat: SeatId): { min: number; max: number } {
  const already = b.streetCommitted[seat] ?? 0;
  const max = already + (b.stacks[seat] ?? 0);
  const level = betLevel(b);
  const minTo = level === 0 ? b.bigBlind : level + b.lastRaiseSize;
  return { min: Math.min(max, minTo), max };
}

/**
 * Whether this seat may bet or raise at all right now — the short all-in
 * rule. A seat that has not acted this street always may. One that has may
 * raise again only if what it faces now, since it last acted, adds up to
 * at least a full raise; a short all-in alone does not reopen it.
 */
export function mayRaise(b: BettingState, seat: SeatId): boolean {
  const stack = b.stacks[seat] ?? 0;
  const already = b.streetCommitted[seat] ?? 0;
  const level = betLevel(b);
  // Rule 2: a raise has to put in more than the call. A stack that only
  // covers the call (or less) can call, all in — never "raise".
  if (already + stack <= level) return false;
  // Nobody left who could call it: everyone else still in is all in.
  if (!actableSeats(b).some((s) => s !== seat)) return false;
  const acted = b.actedAt[seat];
  if (acted === undefined) return true;
  return level - acted >= b.lastRaiseSize;
}

/* ============================================================
   Side pots and splits
   ============================================================ */

/**
 * Layers the pot by contribution level. Folded chips build a layer but a
 * folded seat cannot win it. A layer with one eligible seat is that seat's
 * own uncalled chips coming back — no separate refund rule is needed.
 */
export function computePots(
  totalCommitted: Record<SeatId, number>,
  folded: Record<SeatId, boolean>,
): PotLayer[] {
  const seats = Object.keys(totalCommitted).map(Number);
  const levels = [...new Set(seats.map((s) => totalCommitted[s] ?? 0).filter((n) => n > 0))].sort(
    (x, y) => x - y,
  );
  const layers: PotLayer[] = [];
  let prev = 0;
  for (const level of levels) {
    const covering = seats.filter((s) => (totalCommitted[s] ?? 0) >= level);
    const amount = (level - prev) * covering.length;
    const eligible = covering.filter((s) => !folded[s]);
    if (amount > 0) {
      // Every chip has to land somewhere. A layer nobody still in covered
      // (only folded seats put chips this high) belongs with the layer
      // below it, whose eligible seats are what is left to win it.
      //
      // And a layer the SAME players can win as the one below is the same
      // pot. Only a folded player's chips make the break between them —
      // somebody who put in 10 and folded — and calling that a "side pot"
      // tells the table there is something to decide twice when there is not.
      const below = layers[layers.length - 1];
      const same = below && below.eligible.length === eligible.length && below.eligible.every((s, i) => s === eligible[i]);
      if (below && (eligible.length === 0 || same)) below.amount += amount;
      else layers.push({ amount, eligible });
    }
    prev = level;
  }
  return layers;
}

/**
 * Splits one pot between `winners`: evenly, with any odd chip(s) going one
 * at a time to the winners in seat order starting LEFT of the button — the
 * standard odd-chip rule.
 */
export function splitPot(
  amount: number,
  winners: readonly SeatId[],
  button: SeatId,
  seats: number,
): Record<SeatId, number> {
  const out: Record<SeatId, number> = {};
  if (winners.length === 0) return out;
  const per = Math.floor(amount / winners.length);
  const remainder = amount % winners.length;
  const ordered = seatOrderAfter(button, seats).filter((s) => winners.includes(s));
  ordered.forEach((s, i) => {
    out[s] = per + (i < remainder ? 1 : 0);
  });
  return out;
}

/* ============================================================
   Starting a hand
   ============================================================ */

/**
 * Deals a hand's chips in: antes, then blinds, then the preflop queue.
 * `dealt` is who is in (stack > 0, not sitting out) — at least two seats.
 * Everything hand-scoped is reset; the rest of `b` rides through.
 */
export function startHand<B extends BettingState>(
  b: B,
  button: SeatId,
  dealt: readonly SeatId[],
): { state: B; posts: Post[] } {
  const stacks = { ...b.stacks };
  const folded: Record<SeatId, boolean> = {};
  const streetCommitted: Record<SeatId, number> = {};
  const totalCommitted: Record<SeatId, number> = {};
  for (const s of dealt) {
    folded[s] = false;
    streetCommitted[s] = 0;
    totalCommitted[s] = 0;
  }
  const posts: Post[] = [];
  const take = (seat: SeatId, amount: number, kind: Post["kind"], toStreet: boolean) => {
    const paid = Math.min(amount, stacks[seat] ?? 0);
    if (paid <= 0) return;
    stacks[seat] = (stacks[seat] ?? 0) - paid;
    totalCommitted[seat] = (totalCommitted[seat] ?? 0) + paid;
    if (toStreet) streetCommitted[seat] = (streetCommitted[seat] ?? 0) + paid;
    posts.push({ seat, kind, amount: paid, allIn: stacks[seat] === 0 });
  };

  if (b.ante > 0) {
    for (const s of seatOrderAfter(button, b.seats).filter((x) => dealt.includes(x))) {
      take(s, b.ante, "ante", false);
    }
  }
  take(smallBlindOf(button, dealt, b.seats), b.smallBlind, "smallBlind", true);
  take(bigBlindOf(button, dealt, b.seats), b.bigBlind, "bigBlind", true);

  let next: B = {
    ...b,
    button,
    stacks,
    street: "preflop",
    folded,
    streetCommitted,
    totalCommitted,
    lastRaiseSize: b.bigBlind,
    raisesThisStreet: 0,
    actedAt: {},
    toAct: [],
  };
  next = { ...next, toAct: settleQueue(next, preflopOrder(next)) };
  return { state: next, posts };
}

/** Preflop: UTG (left of the big blind) first; heads-up, the button. */
export function preflopOrder(b: BettingState): SeatId[] {
  const eligible = new Set(actableSeats(b));
  const order = isHeadsUp(b)
    ? seatOrderFromInclusive(b.button, b.seats)
    : seatOrderAfter(bigBlindSeat(b), b.seats);
  return order.filter((s) => eligible.has(s));
}

/** Every later street: the first live seat left of the button. */
export function postflopOrder(b: BettingState): SeatId[] {
  const eligible = new Set(actableSeats(b));
  return seatOrderAfter(b.button, b.seats).filter((s) => eligible.has(s));
}

/**
 * The queue with nobody in it who has nothing to decide (rule 3). Once
 * one player is left in, nobody is. Once at most one seat still has chips
 * behind and it already matches the most anyone else put in this street,
 * there is no one to bet against: the street — and every street after
 * it — closes on its own.
 */
function settleQueue(b: BettingState, queue: SeatId[]): SeatId[] {
  if (contestingSeats(b).length <= 1) return [];
  const actable = actableSeats(b);
  if (actable.length === 0) return [];
  if (actable.length === 1) {
    const only = actable[0]!;
    const othersHigh = Math.max(
      0,
      ...contestingSeats(b)
        .filter((s) => s !== only)
        .map((s) => b.streetCommitted[s] ?? 0),
    );
    if ((b.streetCommitted[only] ?? 0) >= othersHigh) return [];
  }
  return queue;
}

/* ============================================================
   Acting
   ============================================================ */

/** Who is on turn, or null when the street (or hand) needs no one. */
export function bettor(b: Pick<BettingState, "toAct">): SeatId | null {
  return b.toAct[0] ?? null;
}

/**
 * What `seat` may do now. A bet or raise is listed once, at its minimum —
 * a continuous range cannot be enumerated; `validateBet` checks the rest.
 */
export function legalBets(b: BettingState, seat: SeatId): BetAction[] {
  if (bettor(b) !== seat) return [];
  const out: BetAction[] = [];
  // No fold while a check is free: it is never a real choice
  // ([[no-free-choice-buttons]]).
  if (amountToCall(b, seat) === 0) out.push({ t: "check" });
  else out.push({ t: "fold" }, { t: "call" });
  if (mayRaise(b, seat)) {
    const range = betRange(b, seat);
    out.push(betLevel(b) === 0 ? { t: "bet", to: range.min } : { t: "raise", to: range.min });
  }
  return out;
}

/**
 * The action gate ([[turn-gate-vs-action-gate]]). `to` arrives off a
 * socket as arbitrary JSON: a NaN that slipped past here would turn every
 * stack at the table into NaN, so finiteness is checked before anything
 * compares it.
 */
export function validateBet(b: BettingState, seat: SeatId, action: BetAction): string | null {
  const offered = legalBets(b, seat);
  if (offered.length === 0) return "not-your-turn";
  if (!action || typeof action !== "object") return "illegal-action";
  if (!offered.some((a) => a.t === action.t)) return "illegal-action";
  if (action.t === "bet" || action.t === "raise") {
    if (typeof action.to !== "number" || !Number.isFinite(action.to)) return "illegal-action";
    if (!Number.isInteger(action.to)) return "illegal-action";
    const range = betRange(b, seat);
    if (action.to < range.min || action.to > range.max) return "illegal-action";
  }
  return null;
}

/** The all-in button: a bet or raise of everything where one is allowed,
 * otherwise a call of everything. Null when the seat is not on turn. */
export function allInAction(b: BettingState, seat: SeatId): BetAction | null {
  if (bettor(b) !== seat) return null;
  if (mayRaise(b, seat)) {
    const { max } = betRange(b, seat);
    return betLevel(b) === 0 ? { t: "bet", to: max } : { t: "raise", to: max };
  }
  return amountToCall(b, seat) > 0 ? { t: "call" } : { t: "check" };
}

/**
 * Applies one action by the seat on turn. Assumes `validateBet` passed;
 * anything it would refuse comes back unchanged with a null step.
 */
export function applyBet<B extends BettingState>(
  b: B,
  action: BetAction,
): { state: B; step: BetStep | null } {
  const seat = bettor(b);
  if (seat === null || validateBet(b, seat, action) !== null) return { state: b, step: null };
  const level = betLevel(b);
  const rest = b.toAct.slice(1);

  if (action.t === "fold") {
    const next: B = { ...b, folded: { ...b.folded, [seat]: true } };
    return {
      state: { ...next, toAct: settleQueue(next, rest) },
      step: { seat, kind: "fold", to: b.streetCommitted[seat] ?? 0, added: 0, allIn: false, full: false },
    };
  }

  const stacks = { ...b.stacks };
  const streetCommitted = { ...b.streetCommitted };
  const totalCommitted = { ...b.totalCommitted };
  const put = (amount: number) => {
    stacks[seat] = (stacks[seat] ?? 0) - amount;
    streetCommitted[seat] = (streetCommitted[seat] ?? 0) + amount;
    totalCommitted[seat] = (totalCommitted[seat] ?? 0) + amount;
  };

  if (action.t === "check" || action.t === "call") {
    const added = Math.min(amountToCall(b, seat), stacks[seat] ?? 0);
    put(added);
    const next: B = {
      ...b,
      stacks,
      streetCommitted,
      totalCommitted,
      actedAt: { ...b.actedAt, [seat]: level },
    };
    return {
      state: { ...next, toAct: settleQueue(next, rest) },
      step: {
        seat,
        kind: added > 0 ? "call" : "check",
        to: streetCommitted[seat]!,
        added,
        allIn: added > 0 && stacks[seat] === 0,
        full: false,
      },
    };
  }

  // Bet or raise.
  const to = action.to;
  const added = to - (b.streetCommitted[seat] ?? 0);
  put(added);
  const increment = to - level;
  const full = level === 0 ? to >= b.bigBlind : increment >= b.lastRaiseSize;
  const allIn = stacks[seat] === 0;

  // Everyone still able to act who now owes chips must answer, in order
  // from the bettor's left. After a full raise that is everyone; after a
  // short all-in it is the same set (only those below the new level) — the
  // difference is whether they may raise again, which `mayRaise` decides.
  const next: B = {
    ...b,
    stacks,
    streetCommitted,
    totalCommitted,
    lastRaiseSize: full ? Math.max(increment, b.bigBlind) : b.lastRaiseSize,
    raisesThisStreet: full ? b.raisesThisStreet + 1 : b.raisesThisStreet,
    actedAt: { ...b.actedAt, [seat]: to },
  };
  const owing = new Set(
    actableSeats(next).filter((s) => s !== seat && (streetCommitted[s] ?? 0) < to),
  );
  const queue = seatOrderAfter(seat, b.seats).filter((s) => owing.has(s));
  return {
    state: { ...next, toAct: settleQueue(next, queue) },
    step: { seat, kind: action.t, to, added, allIn, full },
  };
}

/* ============================================================
   Closing a street
   ============================================================ */

/**
 * Where the hand stands once nobody is on turn:
 *  - "betting"   someone still owes a decision this street
 *  - "won"       everyone else folded
 *  - "showdown"  the river's betting is over (or nobody can bet any more
 *                and every street has been run out)
 *  - "street"    this street is over; `nextStreet` starts the next one
 */
export function handStage(b: BettingState): "betting" | "won" | "showdown" | "street" {
  if (b.toAct.length > 0) return "betting";
  if (contestingSeats(b).length <= 1) return "won";
  if (b.street === "river") return "showdown";
  return "street";
}

/** Opens the next street: street bets cleared, the raise size back to the
 * big blind, and the queue from the button's left. */
export function nextStreet<B extends BettingState>(b: B): B {
  const i = STREETS.indexOf(b.street);
  const street = STREETS[Math.min(i + 1, STREETS.length - 1)]!;
  const streetCommitted: Record<SeatId, number> = {};
  for (const s of dealtSeats(b)) streetCommitted[s] = 0;
  const next: B = {
    ...b,
    street,
    streetCommitted,
    lastRaiseSize: b.bigBlind,
    raisesThisStreet: 0,
    actedAt: {},
    toAct: [],
  };
  return { ...next, toAct: settleQueue(next, postflopOrder(next)) };
}

/**
 * Advances through every street nobody can bet on — an all-in runout —
 * stopping at the first that needs a decision, or at the end of the hand.
 * Returns the streets it opened, for a game that wants to say so.
 */
export function runToDecision<B extends BettingState>(b: B): { state: B; opened: Street[] } {
  let s = b;
  const opened: Street[] = [];
  while (handStage(s) === "street") {
    s = nextStreet(s);
    opened.push(s.street);
  }
  return { state: s, opened };
}

/** Chips on the table and behind, together: constant for a whole hand. */
export function chipsInPlay(b: Pick<BettingState, "stacks" | "totalCommitted">): number {
  const behind = Object.values(b.stacks).reduce((n, v) => n + v, 0);
  return behind + potTotal(b);
}
