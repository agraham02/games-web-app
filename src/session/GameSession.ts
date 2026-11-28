/**
 * The game loop, with no React in it.
 *
 * This is `useGameRuntime`'s progression half, lifted out whole. What
 * stayed behind in the hook is presentation: the choreographer, the
 * placement store, and the two holds that gate when a SUMMARY is allowed
 * to appear. What moved here is everything that decides what actually
 * happens — dealing, reducing, whose turn is next, and when a bot acts.
 *
 * Three changes from the hook's version, and only three:
 *
 *  1. `setTimeout` became an injected `Clock`, so a test can play a whole
 *     match out in microseconds and a server can be driven by its own
 *     timers.
 *  2. `seat === HERO` became `isSeatLive(seat)` — "is a connected human
 *     sitting here". Offline that is true for seat 0 alone, which is the
 *     old behaviour exactly; online it is true for whichever seats are
 *     claimed. This one substitution is what makes N humans possible.
 *  3. `submit` takes the acting seat and refuses a seat that is not on
 *     turn. `reduce` itself has never checked — poker's fold applies to
 *     `state.toAct[0]` no matter who sent it — so a networked client
 *     could otherwise act for somebody else.
 *
 * The pacing rule the hook's header describes is preserved exactly, and
 * it is why `settled()` is a separate call rather than the session simply
 * running itself: a bot's turn is computed only once the PREVIOUS turn
 * has finished being shown. `reduce` is synchronous and cheap, so nothing
 * stops this class from playing an entire match in a tight loop; the
 * driver calling `settled()` is what paces it to what a player is
 * actually watching. A server, having no animation to wait for, calls
 * `settled()` as soon as it has broadcast — so the same code paces a
 * browser off animation and a server off its clock.
 */

import type {
  BotContext,
  BotDifficulty,
  GameDefinition,
  GameEvent,
  PieceId,
  PieceMeta,
  SeatId,
} from "@/engine/types";
import { HERO } from "@/engine/types";
import { createRng, randomSeed, type Rng } from "@/engine/rng";
import { realClock, type Clock, type TimerHandle } from "./clock";
import { extractRound } from "./structural";

/**
 * Dead air between one turn settling and the next being revealed, on top
 * of whatever a bot's own `thinkMs` already adds. Without a deliberate
 * pause the next move starts the instant the last frame lands, leaving no
 * beat to actually read what just happened.
 */
export const DEFAULT_TURN_HOLD_MS = 900;

/**
 * How long a person gets to make a move that is no choice at all before it
 * is made for them — `GameDefinition.forcedMove` (the user, 2026-09-29;
 * five seconds at first, thirty since 2026-10-01).
 * Counted from when they could first make it: offline that is when the
 * session settles, after the animation; online the driver adds how long
 * the frame that handed it over takes to play (`deadlineLeadMs`).
 */
export const FORCED_MOVE_MS = 30_000;

/**
 * How much longer than the clock on screen the session waits before it
 * makes a timed-out move. The clock a person is shown ends here; a move
 * they make as it empties still has a round trip to travel. The same
 * allowance Rummy's claim race gives (`CLAIM_GRACE_MS`).
 */
export const TURN_GRACE_MS = 900;

/** How many positions back an undoable game can be taken (`undo`). */
export const UNDO_LIMIT = 100;

/**
 * Whose move the turn timer is counting, and when the clock everybody is
 * shown runs out — in the session clock's time. The session acts
 * `TURN_GRACE_MS` after `endsAt`; a forced move, which is no choice, acts
 * at `endsAt` exactly.
 */
export interface TurnClock {
  seat: SeatId;
  /** New with every position: a new key is a new clock. */
  key: string;
  /** A full clock's worth. */
  totalMs: number;
  endsAt: number;
}

/**
 * One batch of things that happened, handed to whoever is driving.
 *
 * Deliberately NOT carrying the resulting state. The driver reads
 * `snapshot()` when it settles, which is what the hook has always done
 * (`setState(stateRef.current)` inside `onIdle`) and is the behaviour that
 * survives two batches being queued back to back — the frame's own state
 * would be the older of the two. When the wire needs a state payload it is
 * a per-viewer REDACTION of `snapshot()` computed at send time, not this.
 */
/**
 * One move and where it came from. `by` separates the moves a seat made from
 * the ones made FOR it - a bot's turn, the turn clock, a forced draw - which
 * the seat number alone cannot: offline, seat 0 is both the person and the
 * seat a forced draw is made for.
 */
export interface MoveRecord<A> {
  seat: SeatId;
  action: A;
  by?: "player" | "bot" | "timeout" | "forced";
}

export interface SessionFrame<A> {
  /** Monotonic per session. The wire uses it to spot a client falling behind. */
  seq: number;
  events: GameEvent[];
  /** Who acted and what they did, or null for a deal. */
  lastAction: MoveRecord<A> | null;
  /**
   * Non-null only on a round's opening deal, carrying that round's number.
   * Published as the deal is DISPATCHED rather than derived from state
   * afterwards, so a "Round N" title card can ride over the deal instead
   * of appearing once it has already finished.
   */
  dealtRound: number | null;
  /**
   * Set on the move the turn timer made for this seat, because they did not
   * make one in time — what a driver counts to decide that somebody has
   * walked away.
   */
  timedOut?: SeatId;
}

export type SubmitResult =
  | {
      ok: true;
      /**
       * False when `reduce` legitimately produced nothing to show — a
       * Spades `look`, which changes real state but moves no piece.
       *
       * This is NOT a rejection, and keeping the two apart matters: the
       * action was applied and the state moved on. It exists because a
       * driver that paces off animation will never settle a batch with
       * nothing in it (`useChoreographer.push` bails on an empty array
       * without calling `onIdle`), so on `false` the driver has to settle
       * the session itself or the game silently stops.
       */
      animated: boolean;
    }
  /**
   * `illegal-action` is the game's own `validate` refusing the action
   * itself, as opposed to `not-your-turn` refusing the SEAT. Kept
   * distinct because they mean different things to a client: one is a
   * race it lost, the other is a move it should never have offered.
   */
  | { ok: false; reason: "not-your-turn" | "game-over" | "round-over" | "illegal-action" };

export interface GameSessionOptions<S, A> {
  definition: GameDefinition<S, A>;
  seats: number;
  /** Omit for a fresh random game; pass a fixed value to replay one exactly. */
  seed?: number;
  /** Per-seat bot difficulty, index-aligned. Live seats are ignored. */
  difficulty?: BotDifficulty[];
  clock?: Clock;
  /**
   * "Is a connected human sitting in this seat?" A seat that is not live
   * is played by its bot. Defaults to seat 0 alone, which is offline
   * single-player and the behaviour every existing game already has.
   *
   * Read fresh on every turn rather than captured once, because online it
   * changes mid-hand: a player disconnects and their seat becomes a bot's
   * between one turn and the next.
   */
  isSeatLive?: (seat: SeatId) => boolean;
  /**
   * Resolved milliseconds to hold between a turn settling and the next
   * being revealed. A function, not a number, because the browser resolves
   * it against a live speed control and the reduced-motion setting, both
   * of which can change between turns.
   *
   * Receives the position and the seat about to act so a driver can let
   * the GAME have an opinion about this particular beat — see
   * `GameDefinition.turnHold`. The driver stays in charge of WHEN: it is
   * the one that folds in playback time, the speed multiplier and reduced
   * motion around whatever the game asks for.
   */
  turnHoldMs?: (state: S, seat: SeatId) => number;
  /**
   * How long from now until a live seat can actually act — the driver's
   * estimate of what is still playing on their screen. Added to a forced
   * move's `FORCED_MOVE_MS`, so the wait is theirs rather than
   * spent watching the move that handed them the turn.
   *
   * Offline it is nothing: the browser settles when the animation has
   * finished, so the wait starts where the player's does. The server
   * settles the moment it broadcasts, and passes the last frame's playback.
   */
  deadlineLeadMs?: () => number;
  /**
   * The turn timer: how long a live seat gets for each move, or null for as
   * long as it likes. The driver's (a room's setting); offline never passes
   * one. A game's own `deadline?()` takes precedence — Rummy's claim race
   * and BS's challenge window keep their own clocks.
   */
  turnTimerMs?: () => number | null;
  /**
   * What a seat's connection costs it, in ms — added to its turn clock and
   * to a forced move's wait, so a slow link does not eat into the time a
   * player has to think (the user, 2026-10-02). The server's measure of
   * that seat's round trip; offline nothing. Not added to a game's own
   * deadline: Rummy's claim race and BS's window are timed against bots,
   * and stretching them for one seat would change who wins the race.
   */
  latencyMs?: (seat: SeatId) => number;
  /**
   * When false a bot's turn is computed as soon as it is reachable but
   * never auto-revealed — the driver must call `advance()`. Dev affordance
   * for stepping a game one turn at a time.
   */
  autoAdvance?: boolean;
  /**
   * Where frames go. Optional at construction and rewireable via
   * `setEmit`, because a driver often cannot supply it yet: the browser
   * builds its choreographer after the session exists, and a server
   * re-points this when a room's set of listeners changes.
   */
  emit?: (frame: SessionFrame<A>) => void;
}

export class GameSession<S, A> {
  readonly definition: GameDefinition<S, A>;
  readonly rng: Rng;

  private readonly clock: Clock;
  private readonly opts: GameSessionOptions<S, A>;
  private readonly meta: Record<PieceId, PieceMeta>;

  private state: S;
  private seq = 0;
  private last: MoveRecord<A> | null = null;
  /** Set while a deadline is submitting a forced move, so `submit` can say so. */
  private forcing = false;

  private holdTimer: TimerHandle | null = null;
  /** A live seat's deadline, when its game declared one. */
  private deadlineTimer: TimerHandle | null = null;
  /**
   * When the wait currently being counted down actually began.
   *
   * Keyed by whatever the game called it, so being asked again about the
   * same wait resumes it rather than restarting it. See
   * `GameDefinition.deadline`'s `key`.
   */
  private deadlineAnchor: { key: string; at: number; ms: number } | null = null;
  /**
   * The last move made for somebody, why, and the position it was made
   * from. See `autoPlayed`.
   */
  private lastAuto: { seat: SeatId; at: number; kind: "forced" | "timeout"; before: S } | null = null;
  /** The clock being shown for the move in hand, if the turn timer is on. */
  private shownClock: TurnClock | null = null;
  /** A bot turn that `settled()` has decided on but not yet revealed. */
  private pending: S | null = null;
  private disposed = false;
  /**
   * Every position an undoable game has moved on from, newest last, capped
   * at `UNDO_LIMIT`. Snapshots rather than a replayed action log: states
   * are immutable, so keeping one costs a pointer, and a snapshot cannot
   * drift from what a replay would have rebuilt.
   */
  private history: Array<{ state: S; last: MoveRecord<A> | null }> = [];

  constructor(opts: GameSessionOptions<S, A>) {
    this.opts = opts;
    this.definition = opts.definition;
    this.clock = opts.clock ?? realClock;
    this.rng = createRng(opts.seed ?? randomSeed());
    this.state = opts.definition.setup({
      seats: opts.seats,
      rng: this.rng,
      difficulty: opts.difficulty,
    });
    this.meta = opts.definition.pieces(this.state);
  }

  /**
   * Retunes the knobs a driver is allowed to change mid-game.
   *
   * `autoAdvance` is genuinely live: DevPanel's manual-mode toggle flips
   * it between turns, and a session that captured it once at construction
   * would ignore the switch until the next rematch. `difficulty` is here
   * for symmetry and for the server, where a seat can change hands
   * mid-match — nothing in the offline app retunes it today.
   *
   * Deliberately narrow. Everything else (the definition, the seat count,
   * the seed) is identity: changing it means a different game, which is a
   * new session, not a reconfigured one.
   */
  configure(next: { autoAdvance?: boolean; difficulty?: BotDifficulty[] }): void {
    if (next.autoAdvance !== undefined) this.opts.autoAdvance = next.autoAdvance;
    if (next.difficulty !== undefined) this.opts.difficulty = next.difficulty;
  }

  /** The TRUE state. Redaction is a send-time concern, never this. */
  snapshot(): S {
    return this.state;
  }

  /** Fixed for the whole game — computed once, exactly as the hook did. */
  pieceMeta(): Record<PieceId, PieceMeta> {
    return this.meta;
  }

  get pendingReveal(): boolean {
    return this.pending !== null;
  }

  get autoAdvance(): boolean {
    return this.opts.autoAdvance !== false;
  }

  private isLive(seat: SeatId): boolean {
    return this.opts.isSeatLive ? this.opts.isSeatLive(seat) : seat === HERO;
  }

  /**
   * Points the session at a new frame consumer. Safe to call at any time;
   * frames emitted before anything is wired are dropped, which is correct
   * — nothing had asked for them yet.
   */
  setEmit(emit: (frame: SessionFrame<A>) => void): void {
    this.opts.emit = emit;
  }

  /** Replaces the turn-hold resolver. See `GameSessionOptions.turnHoldMs`. */
  setTurnHoldResolver(turnHoldMs: (state: S, seat: SeatId) => number): void {
    this.opts.turnHoldMs = turnHoldMs;
  }

  private emit(events: GameEvent[], dealtRound: number | null, timedOut?: SeatId): void {
    const frame: SessionFrame<A> = { seq: ++this.seq, events, lastAction: this.last, dealtRound };
    if (timedOut !== undefined) frame.timedOut = timedOut;
    this.opts.emit?.(frame);
  }

  /**
   * The turn timer's clock for the move the table is waiting on, or null.
   * A pull rather than a callback: every arm and clear happens inside
   * `settled()`, so a driver that reads this after settling sees the final
   * answer and never a clear-then-rearm flicker.
   */
  get turnClock(): TurnClock | null {
    return this.shownClock;
  }

  /**
   * Deals the opening round and starts the loop. A game with rounds has
   * nothing to pace until its deal lands, so that goes straight out as a
   * frame; a game that sets up fully in `setup` (LRC) has nothing to
   * animate and settles immediately.
   */
  start(): void {
    if (this.definition.startRound) this.pushDeal();
    else this.settled();
  }

  private pushDeal(): void {
    if (!this.definition.startRound) return;
    // A new round is the game moving on, exactly as a move is: a hold or a
    // deadline armed for the round that just ended belongs to a position
    // nobody is at any more.
    this.clearHold();
    this.clearDeadline();
    const { state: next, events } = this.definition.startRound(this.state, this.rng, this.clock.now());
    // A deal the game turned down (Poker Chips, paused or short of players)
    // is only its reason, said: no new round, and nothing to take back.
    if (next === this.state) {
      this.emit(events, null);
      return;
    }
    // The very first deal has nothing before it worth going back to.
    if (this.seq > 0) this.remember();
    this.state = next;
    this.last = null;
    this.emit(events, extractRound(next));
  }

  /** Keeps the position about to be moved on from, for `undo`. */
  private remember(): void {
    if (!this.definition.undoable) return;
    this.history.push({ state: this.state, last: this.last });
    if (this.history.length > UNDO_LIMIT) this.history.shift();
  }

  /** Whether `undo` has anything to take back. */
  get canUndo(): boolean {
    return this.history.length > 0;
  }

  /**
   * Takes back the last move — a seat's, the leader's, or a deal — and
   * goes back to exactly the position before it. Only for a game that
   * declares itself `undoable`; who may ask is the driver's to decide.
   *
   * Emitted as an ordinary frame whose only event says so: there is nothing
   * to animate, only a position to show and a table to tell. The caller
   * settles it.
   */
  undo(): boolean {
    if (this.disposed) return false;
    const prev = this.history.pop();
    if (!prev) return false;
    this.clearDeadline();
    this.clearHold();
    this.pending = null;
    this.state = prev.state;
    this.last = prev.last;
    this.emit([{ t: "announce", text: "The last move was undone", tone: "info" }], null);
    return true;
  }

  /**
   * A move for the table rather than a seat (`GameDefinition.admin`) — the
   * leader's. Gated only by the game's own `admin.validate`; whether the
   * sender may make one at all is the driver's call.
   */
  submitAdmin(action: unknown): SubmitResult {
    const admin = this.definition.admin;
    if (!admin) return { ok: false, reason: "illegal-action" };
    if (this.definition.isOver(this.state)) return { ok: false, reason: "game-over" };
    if (admin.validate(this.state, action) !== null) return { ok: false, reason: "illegal-action" };
    this.clearDeadline();
    this.clearHold();
    this.remember();
    const { state: next, events } = admin.reduce(this.state, action, this.clock.now());
    this.state = next;
    this.last = null;
    this.emit(events, null);
    return { ok: true, animated: events.length > 0 };
  }

  /**
   * The driver has finished showing the last frame. Decide what happens
   * next — and note that all three stopping cases simply return: a game
   * that is over, a round waiting on the player to continue, and a live
   * seat's turn all park the loop until something external moves it. Only
   * a bot's turn schedules anything.
   */
  settled(): void {
    if (this.disposed) return;
    const current = this.state;

    // Every path below either arms a deadline for the position we are in
    // now, or is a position that deserves none - so the honest thing is to
    // start from none. Without this, a deadline armed for a live seat
    // outlived the turn it belonged to: the seat drops mid-window, the
    // liveness edge settles, a bot answers for them in a beat, play moves
    // on - and ten seconds later the orphan fired into a CURRENT window the
    // seat was legitimately entitled to, declining a challenge nobody had
    // been shown. `scheduleDeadline` re-arms immediately below when the
    // position still wants one.
    this.clearDeadline();

    if (this.definition.isOver(current)) return;
    // Checked AFTER isOver: the last round of a match is both, and the
    // match ending is the one that matters.
    if (this.definition.isRoundOver?.(current)) return;

    const seat = this.definition.currentSeat(current);
    if (seat === null) return;
    if (this.isLive(seat)) {
      // Waiting on a person — but not necessarily forever. A game may
      // declare that this seat has a deadline, and if it does, letting it
      // pass acts for them. See `GameDefinition.deadline`: it exists
      // because a table where several seats are entitled at once cannot
      // be unblocked by any one of their browsers.
      this.scheduleDeadline(seat);
      return;
    }

    this.pending = current;
    if (!this.autoAdvance) return; // Wait for an explicit advance().

    // Asking twice for the same position must not arm two timers.
    //
    // It is asked twice in ordinary play: `submit` emits even when a
    // reduce produced no events, so a driver that settles on every frame
    // AND honours the `animated: false` contract calls this twice in a
    // row — which is exactly what the room server does, and there are 33
    // no-op `reduce` paths across the five games to trigger it. The
    // second call used to overwrite `holdTimer` and leak the first; the
    // leaked one then fired, nulled the handle to a live timer, and a bot
    // turn revealed with no hold at all while `advance()` ran a spare
    // time.
    //
    // A hold already armed is a hold for this same position — `submit`
    // and `nextRound` both clear it by moving the game on — so the
    // correct answer to being asked again is to let the first one stand.
    // The deadline branch above is already idempotent for the same
    // reason: `scheduleDeadline` clears before it arms.
    if (this.holdTimer !== null) return;

    const hold = this.opts.turnHoldMs
      ? this.opts.turnHoldMs(current, seat)
      : DEFAULT_TURN_HOLD_MS;
    this.holdTimer = this.clock.setTimeout(() => {
      this.holdTimer = null;
      this.advance();
    }, hold);
  }

  /**
   * Reveals the pending bot turn now. A no-op if nothing is pending, so it
   * is safe to wire to a "skip the wait" affordance as well as to the dev
   * step button — in ordinary play it collapses the hold rather than
   * firing the turn twice.
   */
  advance(): void {
    if (this.holdTimer !== null) {
      this.clock.clearTimeout(this.holdTimer);
      this.holdTimer = null;
    }
    const current = this.pending;
    if (!current) return;
    this.pending = null;
    // The position this turn was scheduled FOR, not merely the latest one.
    // A bot turn is stashed while the table waits out its hold, and in that
    // window somebody else may legitimately act - BS hands the seat on turn
    // its plays while a challenge window is open, precisely so a person can
    // play over the top of one. Reducing the stale snapshot then assigned it
    // wholesale over `this.state` and broadcast it, silently undoing the move
    // that had just been made. Whoever moved has already re-armed whatever
    // the new position deserves, so dropping this one loses nothing.
    if (current !== this.state) return;
    this.revealBotTurn(current);
  }

  /**
   * Computes one bot's turn RIGHT NOW — against the state as it actually
   * stands, not a snapshot taken when the turn was first scheduled.
   */
  private revealBotTurn(current: S): void {
    const seat = this.definition.currentSeat(current);
    if (seat === null || this.isLive(seat)) return;

    const bot = this.botFor(seat);
    // The REDACTED state, never the real one: a bot for seat N sees
    // view(N) and nothing more. `reduce` still runs against the truth —
    // the bot only CHOOSES from what it can legitimately see.
    const view = this.definition.playerView(current, seat);
    const thinkMs = bot.thinkMs(view, seat, this.rng);
    const action = bot.choose(view, seat, this.rng, this.botContext());
    // `think` rides first in the same batch, so playback waits out that
    // beat before the move itself animates.
    this.playFor(seat, action, [{ t: "think", seat, ms: thinkMs }]);
  }

  private botContext(): BotContext {
    return { isLive: (seat) => this.isLive(seat) };
  }

  private botFor(seat: SeatId) {
    return this.definition.bots[this.opts.difficulty?.[seat] ?? "steady"];
  }

  /**
   * Makes a move for a seat as a BOT makes one: straight to `reduce`, past
   * `validate` and `completeAction`, which exist to vet what arrives off a
   * socket. That difference is load-bearing for a timed-out move — Spades'
   * `completeAction` stamps any submitted Blind Nil vote as a person's firm
   * choice, so a vote made for somebody who never voted would overrule their
   * partner; the bot's own `defer` is the honest answer.
   */
  private playFor(seat: SeatId, action: A, lead: GameEvent[], timedOut?: SeatId): void {
    this.remember();
    const { state: next, events } = this.definition.reduce(this.state, action);
    this.state = next;
    this.last = { seat, action, by: timedOut === undefined ? "bot" : "timeout" };
    this.emit([...lead, ...events], null, timedOut);
  }

  /**
   * The turn timer ran out on a live seat: make their move for them — the
   * game's `timeoutAction` where it has one (Poker checks or folds, never
   * spending a player's chips), else what a bot would play — and say so.
   */
  private expireTurn(seat: SeatId): void {
    if (this.disposed) return;
    const state = this.state;
    if (this.definition.isOver(state) || this.definition.isRoundOver?.(state)) return;
    if (this.definition.currentSeat(state) !== seat || !this.isLive(seat)) return;
    const action =
      this.definition.timeoutAction?.(state, seat) ??
      this.botFor(seat).choose(this.definition.playerView(state, seat), seat, this.rng, this.botContext());
    this.clearHold();
    this.lastAuto = { seat, at: this.clock.now(), kind: "timeout", before: state };
    // The table's toast — "Ada ran out of time", "You ran out of time" — so
    // a move nobody saw them make explains itself (the user, 2026-10-01).
    this.playFor(
      seat,
      action,
      [{ t: "announce", seat, actor: seat, text: "ran out of time", tone: "info", selfTone: "bad" }],
      seat,
    );
  }

  /**
   * A human's move. Unlike the hook's `submitAction` this names the seat
   * and checks it: `reduce` applies an action to whoever is on turn
   * regardless of who sent it, so without this gate a networked client
   * could fold someone else's hand.
   *
   * Returns a result rather than throwing — a rejected action is an
   * ordinary thing for a server to answer, not an exceptional one.
   */
  submit(seat: SeatId, action: A): SubmitResult {
    if (this.definition.isOver(this.state)) return { ok: false, reason: "game-over" };
    if (this.definition.isRoundOver?.(this.state)) return { ok: false, reason: "round-over" };
    // Asked of `legalActions` rather than `currentSeat`, and the
    // difference is one game wide. For four of the five the two are the
    // same question — verified across whole matches in
    // `GameSession.test.ts`, some eight thousand seat-turns of it — and
    // `currentSeat` is the cheaper way to ask.
    //
    // Rummy is the exception, and it is why the gate moved. A claim
    // window is a RACE: a card is discarded and every eligible seat may
    // grab it, so more than one seat is entitled to act at the same
    // instant. `currentSeat` can only name one of them (it names whoever
    // the pacing should wait on), and gating on it meant a human at any
    // other eligible seat watched the claim bar appear and did nothing
    // when they pressed it.
    //
    // `legalActions(state, seat)` is the honest question — "is there
    // something this seat may do right now" — and it is the same
    // function the UI already builds its action bar from, so the button
    // and the gate cannot disagree about what is allowed.
    if (this.definition.legalActions(this.state, seat).length === 0) {
      return { ok: false, reason: "not-your-turn" };
    }

    // ...and then whether the thing that arrived is one of them.
    //
    // The gate above answers "may this seat act", which is the question
    // the turn loop cares about. It says nothing about the action itself,
    // and online the action is arbitrary JSON off a socket — `reduce`
    // would otherwise believe a stranger about which card is in their
    // hand, or hand poker a bet of `"abc"`. See
    // `GameDefinition.validate`, which is where each game says what
    // well-formed means for it.
    if (this.definition.validate?.(this.state, seat, action)) {
      return { ok: false, reason: "illegal-action" };
    }

    // Anything random in the action is re-resolved here, against the
    // session's own generator, and whatever the client sent is thrown
    // away. Doing it unconditionally rather than only when the value
    // looks missing is the point: a client that can supply a roll can
    // supply a good one.
    const resolved = this.definition.completeAction
      ? this.definition.completeAction(this.state, action, seat, this.rng)
      : action;

    // Whatever was about to be done on somebody's behalf is moot: the
    // state has moved. `settled()` re-arms one if the new position still
    // wants it.
    this.clearDeadline();
    this.clearHold();
    this.remember();

    const { state: next, events } = this.definition.reduce(this.state, resolved);
    this.state = next;
    this.last = { seat, action: resolved, by: this.forcing ? "forced" : "player" };
    this.emit(events, null);
    return { ok: true, animated: events.length > 0 };
  }

  /** Deals the next round. No-op unless a round is genuinely over. */
  nextRound(): void {
    if (!this.definition.isRoundOver?.(this.state)) return;
    if (this.definition.isOver(this.state)) return;
    this.pushDeal();
  }

  /**
   * DEV ONLY — assigns state wholesale, deciding nothing, so the dev
   * panel's state editor can reach a shape legal play would take minutes
   * to get to.
   *
   * Split from `replaceState` because a browser driver has to reconcile
   * the table against the new state BEFORE anything is scheduled off it,
   * and that ordering is the driver's to own.
   */
  adoptState(next: S): void {
    this.state = next;
  }

  /** `adoptState` plus the settle a caller with nothing to reconcile wants. */
  replaceState(next: S): void {
    this.adoptState(next);
    this.settled();
  }

  /**
   * Drops any scheduled turn without ending the session.
   *
   * Deliberately reversible, and that is the whole point: React StrictMode
   * runs a mount as mount -> cleanup -> mount against the SAME hook state,
   * so an unmount cleanup that permanently killed the session would hand
   * the second mount a dead one and freeze the game in dev. This clears
   * the timer and leaves the session able to keep playing; `dispose` is
   * the permanent one, for a server that is genuinely finished.
   */
  /**
   * Arms the deadline for a live seat, if its game gave it one.
   *
   * Deliberately only ever armed for the seat `currentSeat` names. Where
   * several seats are entitled at once — Rummy's claim race — unblocking
   * that one seat is enough: the next becomes current and gets its own
   * deadline, so the table is guaranteed to keep moving without a timer
   * per seat.
   */
  private scheduleDeadline(seat: SeatId): void {
    this.clearDeadline();
    // Liveness is the session's to know, and a race's deadline can depend
    // on it: Rummy's ring is the soonest BOT's arrival, never another
    // person's (see `claimDeadlineMs`).
    const asked = this.definition.deadline?.(this.state, seat, (s) => this.isLive(s)) ?? null;
    // Counted from the end of the frame's playback where the game asks (see
    // `afterPlayback`), as the turn timer and a forced move always are.
    const own =
      asked?.afterPlayback === true
        ? { ...asked, ms: asked.ms + Math.max(0, this.opts.deadlineLeadMs?.() ?? 0) }
        : asked;
    const forced = own ? null : this.forcedDeadline(seat);
    const turn = own ? null : this.turnDeadline(seat);
    // A forced move and a turn clock can both apply; the sooner wins. The
    // timer times every move, forced or not, so under a clock shorter than
    // FORCED_MOVE_MS a forced move runs out of time like any other (and
    // counts toward going idle); the forced wait is the backstop for a table
    // with the timer off or longer. At a tie the forced move goes first: the
    // turn's own deadline carries the grace on top.
    const kind: "own" | "forced" | "turn" | null = own
      ? "own"
      : forced && (!turn || forced.ms <= turn.ms)
        ? "forced"
        : turn
          ? "turn"
          : null;
    const due = kind === "own" ? own : kind === "forced" ? forced : kind === "turn" ? turn : null;
    if (!due || !kind) {
      this.deadlineAnchor = null;
      return;
    }

    // How long is actually LEFT of this wait, not how long it was worth
    // when it started.
    //
    // A deadline is re-armed on every settle and a settle happens on
    // every frame, so a wait that spans other people's moves used to
    // restart from full each time one arrived. In BS that is the normal
    // case: a window is answered seat by seat, and each answer is a
    // frame, so the person at the back of the queue had their ten seconds
    // silently reset by everybody ahead of them - and reconnecting reset
    // them again, which is a free extension for anybody who refreshes.
    // Games that give a key get the original span counted down; games
    // that do not keep the old behaviour exactly.
    //
    // Counted down from the span it was given when it STARTED, not the span
    // the game or driver would give it now. A forced move's span includes
    // what was left of the last frame's playback, and that shrinks as the
    // frame plays: re-derived on a re-settle, the elapsed lead came off
    // twice — once as time spent, once as lead gone.
    let ms = due.ms;
    if (due.key !== undefined) {
      const now = this.clock.now();
      if (this.deadlineAnchor?.key === due.key) {
        ms = Math.max(0, this.deadlineAnchor.ms - (now - this.deadlineAnchor.at));
      } else {
        this.deadlineAnchor = { key: due.key, at: now, ms: due.ms };
      }
    } else {
      this.deadlineAnchor = null;
    }
    // What everybody is shown, while the turn timer is on: the turn's own
    // clock, or a forced move's wait where that is the sooner — it is public
    // anyway. A game's own wait draws its own ring.
    const anchor = this.deadlineAnchor;
    const timerOn = (this.opts.turnTimerMs?.() ?? null) !== null;
    if (anchor && timerOn && kind !== "own") {
      const shownMs = kind === "turn" ? anchor.ms - TURN_GRACE_MS : anchor.ms;
      this.shownClock = {
        seat,
        key: anchor.key,
        totalMs: kind === "turn" ? turn!.totalMs : FORCED_MOVE_MS,
        endsAt: anchor.at + shownMs,
      };
    }

    this.deadlineTimer = this.clock.setTimeout(() => {
      this.deadlineTimer = null;
      if (kind === "turn") {
        this.expireTurn(seat);
        return;
      }
      // Through `submit`, not `reduce`, so an action that has become
      // illegal in the meantime is refused exactly as a client's would be
      // — the seat may have acted a moment before this fired.
      const before = this.state;
      this.forcing = kind === "forced";
      let result: SubmitResult;
      try {
        result = this.submit(seat, (due as { action: A }).action);
      } finally {
        this.forcing = false;
      }
      if (result.ok && kind === "forced") this.lastAuto = { seat, at: this.clock.now(), kind: "forced", before };
      if (result.ok && !result.animated) this.settled();
    }, ms);
  }

  /**
   * The turn timer's wait for a live seat's move: `turnTimerMs` once the
   * frame that handed them the move has played (`deadlineLeadMs`), and
   * `TURN_GRACE_MS` more before acting, for the round trip. Keyed like a
   * forced move's, so a re-settle over the same position resumes it.
   */
  private turnDeadline(seat: SeatId): { ms: number; key: string; totalMs: number } | null {
    const totalMs = this.opts.turnTimerMs?.() ?? null;
    if (totalMs === null) return null;
    const lead = this.leadFor(seat);
    return { ms: lead + totalMs + TURN_GRACE_MS, key: `turn:${this.seq}:${seat}`, totalMs };
  }

  /**
   * How long from now until this seat can act: what is still playing on
   * screens (`deadlineLeadMs`), and what its connection costs it
   * (`latencyMs`). Counted once, when a wait starts — the anchor keeps it.
   */
  private leadFor(seat: SeatId): number {
    return (
      Math.max(0, this.opts.deadlineLeadMs?.() ?? 0) + Math.max(0, this.opts.latencyMs?.(seat) ?? 0)
    );
  }

  /**
   * The wait for a forced move (`GameDefinition.forcedMove`), in the same
   * shape as a game's own deadline so it rides the same machinery.
   *
   * Keyed by the emitted-frame counter: `submit` emits even for a move that
   * animates nothing, so `seq` changes exactly when the position does, and a
   * re-settle for the same position — somebody else dropping or coming back
   * — resumes this countdown instead of handing out a fresh one.
   */
  private forcedDeadline(seat: SeatId): { ms: number; action: A; key: string } | null {
    const action = this.definition.forcedMove?.(this.state, seat) ?? null;
    if (action === null) return null;
    return { ms: this.leadFor(seat) + FORCED_MOVE_MS, action, key: `forced:${this.seq}:${seat}` };
  }

  /**
   * Was `action` — just refused — this seat's own press of a move made for
   * them within the last `withinMs`, arriving second? And if so, why was
   * the move made?
   *
   * For a driver deciding what to say about a refusal. A person who pressed
   * their last card a moment after it was played for them made the same
   * move, and telling them "it is not your turn" would be both true and
   * baffling ("forced"). One whose clock ran out ("timeout") has already
   * been told so by the frame that made the move.
   *
   * Only a press aimed at the position the move was made FROM: one the game
   * would have taken there. Anything else is a refusal in its own right,
   * however soon it came — an invalid meld tried just after the clock drew
   * for them, still on turn, deserves its "no" like any other.
   */
  autoPlayed(seat: SeatId, withinMs: number, action: A): "forced" | "timeout" | null {
    const last = this.lastAuto;
    if (!last || last.seat !== seat || this.clock.now() - last.at > withinMs) return null;
    const wouldHaveTaken =
      this.definition.legalActions(last.before, seat).length > 0 &&
      !this.definition.validate?.(last.before, seat, action);
    return wouldHaveTaken ? last.kind : null;
  }

  /**
   * Forgets a bot turn that was waiting out its hold.
   *
   * `settled()`'s idempotency guard already states that "a hold already
   * armed is a hold for this same position - `submit` and `nextRound` both
   * clear it by moving the game on". Neither actually did, so a hold armed
   * for a position the game had left stayed armed over the new one.
   */
  private clearHold(): void {
    this.pending = null;
    if (this.holdTimer === null) return;
    this.clock.clearTimeout(this.holdTimer);
    this.holdTimer = null;
  }

  private clearDeadline(): void {
    this.shownClock = null;
    if (this.deadlineTimer === null) return;
    this.clock.clearTimeout(this.deadlineTimer);
    this.deadlineTimer = null;
  }

  cancelScheduled(): void {
    if (this.holdTimer !== null) {
      this.clock.clearTimeout(this.holdTimer);
      this.holdTimer = null;
    }
    this.clearDeadline();
    this.pending = null;
  }

  /** Ends the session for good. Later `settled()` calls do nothing. */
  dispose(): void {
    this.cancelScheduled();
    this.disposed = true;
  }
}
