/**
 * The room and lobby, as a pure state machine.
 *
 * Shaped deliberately like the engine's own `reduce`: a command goes in,
 * a new room and a list of effects come out, and nothing in here touches a
 * socket, a timer or a `GameSession`. That is what makes the awkward parts
 * of this feature — a leader disconnecting mid-hand, two people racing for
 * the last seat, a private-room approval landing after the requester has
 * already gone — testable as plain function calls instead of as a
 * choreography of real connections.
 *
 * The one distinction worth reading before changing anything here is
 * between the three ways a seat can be "not being played by a human", and
 * why they are not the same thing:
 *
 *   - **Unowned** (`seatOwner[i] === null`): nobody has ever claimed it, or
 *     its owner left the room. Free for the taking.
 *   - **Reserved but absent**: owned by someone who disconnected or backed
 *     out to the lobby. A bot plays it and it is NOT up for grabs — this
 *     is what stops a returning player finding a stranger holding their
 *     hand and their score.
 *   - **Live**: owned by someone connected who is currently looking at the
 *     table.
 *
 * Only the third is played by a human, which is exactly what
 * `isSeatLive` reports to `GameSession`.
 */

import type { BotDifficulty, SeatId } from "@/engine/types";
import type { Rng } from "@/engine/rng";
import { clampSeats, gameEntry, teamIndexOf, type GameId, type RawSettings } from "./registry";

export type SessionId = string;
export type RoomCode = string;
export type Privacy = "public" | "private";

export const MAX_NAME_LENGTH = 20;

/**
 * How many people a room needs before it will start a game.
 *
 * A room with one person in it is a single-player game with extra steps —
 * and worse than the offline one, because every bot turn makes a round
 * trip. The lobby says so and offers the solo screens instead; this is the
 * authority behind that, since a client can be told anything.
 *
 * Counted over CONNECTED members, which is what "here" means everywhere
 * else in this file (`connectedCount`, `seatMembers`) — a member whose
 * phone is asleep gets a bot seat the moment the deal happens, so counting
 * them would let a room start exactly the game this rule exists to
 * prevent.
 */
export const MIN_ROOM_PLAYERS = 2;

/**
 * The most people one room will hold.
 *
 * Comfortably above the ten seats of the largest game, because spectators
 * are real and a room is allowed to have more people in it than chairs.
 * It exists so that the number is BOUNDED at all: a room is an in-memory
 * object on a single process, every member is broadcast to on every
 * roster change, and nothing anywhere said no.
 */
export const MAX_ROOM_MEMBERS = 24;

/**
 * How long somebody who dropped out of the lobby stays a member.
 *
 * The lobby holds nothing for anybody (the user, 2026-09-29): somebody who
 * leaves it simply leaves, and there is no "Away" row waiting for them. But
 * the server cannot tell leaving from a refresh, a phone locking, or the
 * host switching apps to send the code — all of them are just a socket
 * closing — so an unexpected drop gets this long to come back, and nothing
 * on anybody's screen says it happened. Leaving on purpose (Leave, or
 * navigating away inside the app, which sends `bye`) skips it.
 *
 * Only for people with nothing to hold: a seat in a running game is kept
 * for its owner exactly as before (see `holdsSeat`).
 */
export const LOBBY_GRACE_MS = 20_000;

/**
 * The turn timer (the user, 2026-09-29): how long a person has to make each
 * move before one is made for them. On in every new room at 30 seconds; the
 * leader may switch it off or pick 5 to 60 seconds in steps of 5, and it is
 * fixed for the length of a game.
 */
export const TURN_TIMER_DEFAULT_S = 30;
export const TURN_TIMER_MIN_S = 5;
export const TURN_TIMER_MAX_S = 60;
export const TURN_TIMER_STEP_S = 5;

export interface TurnTimer {
  on: boolean;
  /** Kept while it is off, so switching it back on restores it. */
  seconds: number;
}

/** A requested length, snapped to a step and clamped, or null if it is not a number. */
export function cleanTurnSeconds(raw: unknown): number | null {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return null;
  const stepped = Math.round(raw / TURN_TIMER_STEP_S) * TURN_TIMER_STEP_S;
  return Math.max(TURN_TIMER_MIN_S, Math.min(TURN_TIMER_MAX_S, stepped));
}

/**
 * Codes are uppercase and skip I and O, which are the two letters people
 * reliably mistype as 1 and 0 when reading a code off someone else's
 * screen. 24^4 is still 331,776 rooms.
 */
export const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ";
export const CODE_LENGTH = 4;

/** Longer than any real seating plan (members + seats); refuses junk. */
const MAX_PLAN_LENGTH = 64;

export interface Member {
  session: SessionId;
  name: string;
  connected: boolean;
  /** Ordering for seat assignment and for who inherits leadership. */
  joinedAt: number;
  /**
   * This device is a screen for the table (a TV, a tablet propped up): it
   * watches and is never dealt in. Only means something in a humans-only
   * game (`isTableScreen`).
   */
  screen?: boolean;
}

export interface PendingRequest {
  session: SessionId;
  name: string;
  requestedAt: number;
}

export interface GameParticipation {
  gameId: GameId;
  seats: number;
  /** Index is the SeatId. See the header on what `null` means. */
  seatOwner: (SessionId | null)[];
  /**
   * Who is currently looking at the table, players and spectators alike.
   * Kept separate from `seatOwner` because backing out to the lobby has to
   * surrender presence WITHOUT surrendering the seat.
   *
   * A disconnected player stays in here on purpose: it is what makes a
   * refresh put them straight back at the table rather than into a lobby
   * they then have to re-enter.
   */
  present: SessionId[];
  /**
   * Seat holders who let the turn timer run out twice in a row: a bot plays
   * for them, exactly as when they drop, until they say they are back (or
   * simply make a move). They are still connected and still looking at the
   * table — which is why this is its own list rather than `present`.
   */
  idle?: SessionId[];
}

export interface Room {
  code: RoomCode;
  createdAt: number;
  privacy: Privacy;
  leader: SessionId;
  members: Record<SessionId, Member>;
  pending: Record<SessionId, PendingRequest>;
  gameId: GameId | null;
  settings: RawSettings;
  seats: number;
  difficulty: BotDifficulty;
  game: GameParticipation | null;
  /**
   * The seating plan the leader arranged: who sits in each seat, seat 0
   * first and clockwise from there, with `null` for a seat a bot plays.
   * Absent until somebody arranges it. Read it through `seatingPlan`,
   * which squares it with who is actually here and how many seats the game
   * has, so joins, departures and a change of game need no bookkeeping.
   */
  seatPlan?: (SessionId | null)[];
  /** See `TurnTimer`. */
  turnTimer: TurnTimer;
  /**
   * Whether rude words are masked in chat and refused in Mind Meld (`lib/profanity`).
   * On in every new room; the leader may switch it off, between games.
   */
  profanityFilter: boolean;
}

export type RoomError =
  | "not-leader"
  | "not-a-member"
  | "name-required"
  | "name-taken"
  | "needs-approval"
  | "no-such-request"
  | "no-game-selected"
  | "needs-two-players"
  | "game-not-online"
  | "game-already-running"
  | "no-game-running"
  | "not-in-game"
  | "cannot-target-self"
  | "bad-seat-count"
  | "bad-seat-plan"
  | "bad-turn-timer"
  | "room-full";

export type RoomEffect =
  | { t: "startSession"; gameId: GameId; settings: RawSettings; seats: number; difficulty: BotDifficulty }
  | { t: "stopSession"; reason: "ended-by-leader" | "all-bots" | "room-closed" }
  /** Surfaced to everyone in the room as a toast. Past tense, names the actor. */
  | { t: "notice"; text: string }
  /**
   * The room is over: tell everybody in it, and let it go. Always after any
   * `stopSession` in the same command, so a game played for money has been
   * settled by the time anybody is told (the settlement rides on the news).
   */
  | { t: "close"; by: string };

export type RoomResult =
  | { ok: true; room: Room; effects: RoomEffect[] }
  | { ok: false; error: RoomError };

export type RoomCommand =
  | { t: "join"; name: string }
  | { t: "approve"; session: SessionId }
  | { t: "deny"; session: SessionId }
  /** The REQUESTER taking their own knock back. Not leader-gated. */
  | { t: "withdraw" }
  | { t: "leave" }
  | { t: "rename"; name: string }
  | { t: "promote"; session: SessionId }
  | { t: "kick"; session: SessionId }
  | { t: "setPrivacy"; privacy: Privacy }
  | {
      t: "selectGame";
      gameId: GameId;
      settings: RawSettings;
      seats: number;
      difficulty: BotDifficulty;
    }
  /** The whole seating plan, as the leader has just arranged it. */
  | { t: "arrangeSeats"; plan: (SessionId | null)[] }
  | { t: "shuffleSeats" }
  | { t: "startGame" }
  | {
      t: "enterGame";
      /**
       * What they are asking for. Spectating is opt-in per the spec, so
       * "spectator" means "do not seat me even if a seat is free" — without
       * it, the only way to watch would be to wait for a full table.
       *
       * Defaults to taking a seat, because that is what somebody pressing
       * "join the game" almost always means.
       */
      as?: "player" | "spectator";
    }
  | { t: "exitGame" }
  | { t: "endGame" }
  /** Leader only: ends the room itself, for everybody in it. */
  | { t: "closeRoom" }
  /** Leader only, between games: the turn timer on or off, and how long. */
  | { t: "setTurnTimer"; on?: boolean; seconds?: number }
  /** Leader only, between games: rude words masked in chat and refused in Mind Meld. */
  | { t: "setProfanityFilter"; on: boolean }
  /** Your own device, between games: a table screen that is not dealt in. */
  | { t: "setScreen"; on: boolean }
  /**
   * Server only, never from the wire: the actor let the turn timer run out
   * twice in a row (`RoomRuntime` counts). A bot takes their seat.
   */
  | { t: "markIdle" }
  /** The actor is back at their seat after being marked idle. */
  | { t: "resume" }
  | { t: "setConnected"; connected: boolean };

export interface RoomContext {
  actor: SessionId;
  now: number;
  /** Only `shuffleSeats` needs one. Never `Math.random`. */
  rng?: Rng;
}

/* ============================================================
   Construction
   ============================================================ */

export function makeCode(rng: Rng): RoomCode {
  let out = "";
  for (let i = 0; i < CODE_LENGTH; i++) out += CODE_ALPHABET[rng.int(CODE_ALPHABET.length)];
  return out;
}

/** Whether `code` is one `makeCode` could have made. */
export function isWellFormedCode(code: string): boolean {
  return code.length === CODE_LENGTH && [...code].every((c) => CODE_ALPHABET.includes(c));
}

export function createRoom(opts: {
  code: RoomCode;
  leader: SessionId;
  leaderName: string;
  now: number;
}): Room {
  return {
    code: opts.code,
    createdAt: opts.now,
    privacy: "public",
    leader: opts.leader,
    members: {
      [opts.leader]: {
        session: opts.leader,
        name: opts.leaderName,
        connected: true,
        joinedAt: opts.now,
      },
    },
    pending: {},
    gameId: null,
    settings: {},
    seats: 0,
    difficulty: "steady",
    game: null,
    turnTimer: { on: true, seconds: TURN_TIMER_DEFAULT_S },
    profanityFilter: true,
  };
}

/* ============================================================
   Reads
   ============================================================ */

/**
 * How many seats the lobby lays out. A humans-only game has no number to
 * pick: everybody in the room sits down, so it is the room's size — and the
 * roster never shows a bot row for a seat nobody is in.
 */
export function lobbySeats(room: Room): number {
  if (room.gameId && gameEntry(room.gameId).humansOnly) {
    // Capped at the most the game seats, never raised to its least: one
    // person alone in the room is one row, not themselves and a bot.
    const players = Object.keys(room.members).filter((s) => !isTableScreen(room, s));
    return Math.min(gameEntry(room.gameId).maxSeats, players.length);
  }
  return room.seats;
}

/**
 * Whether this member is a screen for the table rather than a player: they
 * asked to be, and the chosen game has one (a humans-only game, where
 * everyone else here sits down).
 */
export function isTableScreen(room: Room, session: SessionId): boolean {
  if (!room.gameId || !gameEntry(room.gameId).humansOnly) return false;
  return room.members[session]?.screen === true;
}

/** People here who would play: connected, and not a table screen. */
export function connectedPlayers(room: Room): number {
  return Object.values(room.members).filter((m) => m.connected && !isTableScreen(room, m.session)).length;
}

/**
 * Whether the room holds this member's place while they are disconnected: a
 * seat to come back to, or a table screen while its game is on (a TV whose
 * network blinks must come back as the screen, not leave the room).
 */
export function isKept(room: Room, session: SessionId): boolean {
  return holdsSeat(room, session) || (room.game !== null && isTableScreen(room, session));
}

export function orderedMembers(room: Room): Member[] {
  return Object.values(room.members).sort((a, b) => a.joinedAt - b.joinedAt);
}

/**
 * Who sits where when a game is dealt: one entry per seat, seat 0 first
 * and clockwise from there, `null` for a seat a bot plays — and then
 * anybody who does not fit, who will watch.
 *
 * The leader's `seatPlan` is the starting point, squared with the room as
 * it is now: somebody no longer here leaves a bot seat; somebody not in the
 * plan (joined since) takes the first bot seat, or waits at the end; the
 * plan grows or shrinks to the game's seat count; and nobody is left
 * watching while a bot has a seat they could take. Join order alone used to
 * decide the seats, with no way to change them or to put a bot between two
 * people (the user asked for both, 2026-09-26).
 *
 * In a partnership game the seat IS the team: this app's partners sit
 * across, seats 0/2 against 1/3 (`teamOfSeat`).
 *
 * Leadership is NOT inherited in this order; that stays `orderedMembers`,
 * the longest-standing member, whatever the seats.
 */
export function seatingPlan(room: Room): (SessionId | null)[] {
  const seats = Math.max(0, lobbySeats(room));
  const seen = new Set<SessionId>();
  const kept = (room.seatPlan ?? []).map((s) => {
    if (s === null || !room.members[s] || seen.has(s) || isTableScreen(room, s)) return null;
    seen.add(s);
    return s;
  });
  const table: (SessionId | null)[] = kept.slice(0, seats);
  while (table.length < seats) table.push(null);
  const waiting = kept.slice(seats).filter((s): s is SessionId => s !== null);
  for (const m of orderedMembers(room)) {
    if (!seen.has(m.session) && !isTableScreen(room, m.session)) waiting.push(m.session);
  }
  // Nobody watches while a bot holds a seat they could have.
  for (let i = 0; i < table.length && waiting.length > 0; i++) {
    if (table[i] === null) table[i] = waiting.shift()!;
  }
  return [...table, ...waiting];
}

/** The members in seating order: `seatingPlan` without the bot seats. */
export function seatingOrder(room: Room): Member[] {
  return seatingPlan(room)
    .filter((s): s is SessionId => s !== null)
    .map((s) => room.members[s]!);
}

/**
 * Which side seat `index` of the plan plays for — 0 or 1 — in a game with
 * partnerships, or null where there are none (or it is not a seat). The
 * seat decides it: partners sit across, seats 0/2 against 1/3.
 */
export function teamOfSeat(room: Room, index: number): number | null {
  if (!room.gameId || !gameEntry(room.gameId).teams(room.settings)) return null;
  return index >= 0 && index < lobbySeats(room) ? teamIndexOf(room.gameId, index) : null;
}

export function connectedCount(room: Room): number {
  return Object.values(room.members).filter((m) => m.connected).length;
}

/**
 * "Is a connected human currently sitting at this seat?" — the single
 * question `GameSession` asks, and the reason the three seat states in the
 * header are modelled apart.
 */
export function isSeatLive(room: Room, seat: SeatId): boolean {
  const game = room.game;
  if (!game) return false;
  const owner = game.seatOwner[seat];
  if (!owner) return false;
  const member = room.members[owner];
  return Boolean(member?.connected) && game.present.includes(owner) && !isIdle(room, owner);
}

/** Marked idle by the turn timer: a bot is playing their seat. See `idle`. */
export function isIdle(room: Room, session: SessionId): boolean {
  return room.game?.idle?.includes(session) ?? false;
}

/**
 * Who may deal the next round: the party leader, while they are at the
 * table (the user's rule, 2026-09-25). Everyone else sees "waiting for the
 * leader".
 *
 * But never a table that nobody can move on. A leader who drops has their
 * leadership handed on already (see `reassignLeader`), but one who steps
 * away to the lobby keeps it and cannot see the round's end, so while the
 * leader is not at the table any seated player who is may continue.
 */
export function mayContinueRound(room: Room, session: SessionId): boolean {
  const game = room.game;
  if (!game) return false;
  // Idle is not here: a leader the turn timer has given up on cannot be
  // what the table waits on.
  const here = (s: SessionId) =>
    Boolean(room.members[s]?.connected) && game.present.includes(s) && !isIdle(room, s);
  if (session === room.leader) return here(session);
  if (here(room.leader)) return false;
  return seatOf(room, session) !== null && here(session);
}

/**
 * Does this member have a seat in the running game waiting for them?
 *
 * The line between a member the room keeps while they are gone and one it
 * lets go of (`LOBBY_GRACE_MS`): a seat is theirs to come back to, and a bot
 * holds it meanwhile, but a lobby row or a spectator's view holds nothing.
 */
export function holdsSeat(room: Room, session: SessionId): boolean {
  return room.game?.seatOwner.includes(session) ?? false;
}

export function seatOf(room: Room, session: SessionId): SeatId | null {
  const idx = room.game?.seatOwner.indexOf(session) ?? -1;
  return idx === -1 ? null : idx;
}

export function isSpectator(room: Room, session: SessionId): boolean {
  const game = room.game;
  if (!game) return false;
  return game.present.includes(session) && seatOf(room, session) === null;
}

/** Every seat still open to a newcomer — never one merely being sat out. */
export function openSeats(room: Room): SeatId[] {
  const game = room.game;
  if (!game) return [];
  const out: SeatId[] = [];
  for (let i = 0; i < game.seats; i++) if (game.seatOwner[i] === null) out.push(i);
  return out;
}

export function nameTaken(room: Room, name: string, except?: SessionId): boolean {
  const wanted = name.trim().toLowerCase();
  return Object.values(room.members).some(
    (m) => m.session !== except && m.name.toLowerCase() === wanted,
  );
}

export function cleanName(raw: string): string {
  // Collapse whitespace so " Sam " and "Sam" cannot both exist, and so a
  // name of nothing but spaces fails the emptiness check below.
  return raw.replace(/\s+/g, " ").trim().slice(0, MAX_NAME_LENGTH);
}

/* ============================================================
   Internals
   ============================================================ */

function fail(error: RoomError): RoomResult {
  return { ok: false, error };
}

function nameOf(room: Room, session: SessionId): string {
  return room.members[session]?.name ?? "Someone";
}

/**
 * Hands leadership to the longest-standing connected member, falling back
 * to the longest-standing member of any kind.
 *
 * A disconnected leader does NOT get it back on reconnect. Leadership is
 * about who is steering the room right now, and silently yanking it back
 * out of someone's hands the moment a phone reconnects would be worse than
 * asking them to hand it over.
 *
 * Nor does a leader lose it by dropping with no seat to hold. They are in
 * their `LOBBY_GRACE_MS`, which the driver gives exactly those members, and
 * look exactly as they did meanwhile — crown included. Taking it at the
 * drop made a refresh a silent demotion: the crown jumped to somebody else
 * while the old leader still showed as present, and was not theirs when
 * they were back a second later. If the grace runs out they `leave`, and
 * that hands it on.
 */
function reassignLeader(room: Room): Room {
  const leader = room.members[room.leader];
  // A table screen gives the lead up at once: nothing at a table should wait
  // for a TV to come back.
  if (leader && (leader.connected || !isKept(room, room.leader))) return room;
  const candidates = orderedMembers(room).filter((m) => m.session !== room.leader);
  const next = candidates.find((m) => m.connected) ?? candidates[0];
  if (!next) return room;
  return { ...room, leader: next.session };
}

/**
 * Drops a session out of the game entirely — presence AND its seat claim.
 * For leaving or being removed from the ROOM, never for backing out to the
 * lobby, which keeps the claim.
 */
function releaseFromGame(room: Room, session: SessionId): Room {
  if (!room.game) return room;
  return {
    ...room,
    game: {
      ...room.game,
      seatOwner: room.game.seatOwner.map((o) => (o === session ? null : o)),
      present: room.game.present.filter((s) => s !== session),
      idle: room.game.idle?.filter((s) => s !== session),
    },
  };
}

/** Takes a session off the idle list, if it is on it. */
function clearIdle(room: Room, session: SessionId): Room {
  if (!room.game || !isIdle(room, session)) return room;
  return { ...room, game: { ...room.game, idle: room.game.idle!.filter((s) => s !== session) } };
}

/**
 * Ends a running game once no seat has a live human in it.
 *
 * A humans-only game (Poker Chips) is the exception: there is no bot table to
 * play on without anybody, and it is the only record of everyone's chips. A
 * lost WiFi network, or two phones locking at a heads-up table, must not wipe
 * a night's stacks, so it waits however many are away and ends only once no
 * seat belongs to anybody. How long an empty room is kept for it is the
 * registry's (`ABSENT_TABLE_TTL_MS`).
 *
 * Checked after every command that can change who is where, rather than on
 * a timer, because "everybody left" can be reached from a disconnect, a
 * back-out, a kick or a leave, and a bot table playing on to a winner in an
 * empty room is nobody's idea of a running game.
 */
function endIfAllBots(room: Room, effects: RoomEffect[], why = "Everyone left — game ended"): Room {
  if (!room.game) return room;
  if (gameEntry(room.game.gameId).humansOnly) {
    if (room.game.seatOwner.some((owner) => owner !== null)) return room;
  } else {
    for (let i = 0; i < room.game.seats; i++) if (isSeatLive(room, i)) return room;
  }
  effects.push({ t: "stopSession", reason: "all-bots" });
  effects.push({ t: "notice", text: why });
  return { ...room, game: null };
}

/**
 * Seats the room's members for a fresh game, as the seating plan says.
 *
 * Only the connected are seated: a planned seat whose person is away goes
 * to whoever was waiting for one, and failing that to a bot. Everyone who
 * does not fit becomes a spectator, per the spec's fill-seats-then-overflow
 * rule. Teams need nothing of their own here, because the seat is the team.
 */
function seatMembers(
  room: Room,
  seats: number,
): { seatOwner: (SessionId | null)[]; present: SessionId[] } {
  const here = (session: SessionId | null): session is SessionId =>
    session !== null && Boolean(room.members[session]?.connected);
  const plan = seatingPlan({ ...room, seats });
  const seatOwner: (SessionId | null)[] = plan.slice(0, seats).map((s) => (here(s) ? s : null));
  const waiting = plan.slice(seats).filter(here);
  for (let i = 0; i < seatOwner.length && waiting.length > 0; i++) {
    if (seatOwner[i] === null) seatOwner[i] = waiting.shift()!;
  }
  const present = seatingOrder(room)
    .filter((m) => m.connected)
    .map((m) => m.session);

  return { seatOwner, present };
}

/* ============================================================
   The reducer
   ============================================================ */

export function applyCommand(room: Room, command: RoomCommand, ctx: RoomContext): RoomResult {
  const { actor, now } = ctx;
  const effects: RoomEffect[] = [];
  const isMember = Boolean(room.members[actor]);
  const isLeader = room.leader === actor;

  const requireMember = (): RoomError | null => (isMember ? null : "not-a-member");
  const requireLeader = (): RoomError | null =>
    !isMember ? "not-a-member" : isLeader ? null : "not-leader";

  switch (command.t) {
    /* ---------- membership ---------- */

    case "join": {
      const name = cleanName(command.name);
      if (!name) return fail("name-required");

      // A refresh in the lobby arrives as a fresh join from a session the
      // room already knows. Treating it as an error would make an ordinary
      // page reload look like a failure; treating it as a reconnect is
      // both simpler and what the spec asks for.
      if (isMember) {
        if (nameTaken(room, name, actor)) return fail("name-taken");
        return {
          ok: true,
          room: {
            ...room,
            members: {
              ...room.members,
              [actor]: { ...room.members[actor]!, name, connected: true },
            },
          },
          effects,
        };
      }

      if (nameTaken(room, name)) return fail("name-taken");

      // Checked for newcomers only: somebody already in the room is
      // reconnecting, and a cap that refused THEM would turn a full room
      // into one nobody could rejoin after a dropped socket.
      if (Object.keys(room.members).length >= MAX_ROOM_MEMBERS) return fail("room-full");

      // Nobody left to ask means nobody to wait for: a knock on an emptied
      // private room could never be answered.
      if (room.privacy === "private" && room.members[room.leader]) {
        return {
          ok: true,
          room: {
            ...room,
            pending: { ...room.pending, [actor]: { session: actor, name, requestedAt: now } },
          },
          effects: [{ t: "notice", text: `${name} asked to join` }],
        };
      }

      return {
        ok: true,
        room: {
          ...room,
          // A room everybody has left still names its last leader, and
          // `reassignLeader` has nobody to hand it to. Whoever arrives next
          // takes it, or they would be in a room nobody can start.
          leader: room.members[room.leader] ? room.leader : actor,
          members: {
            ...room.members,
            [actor]: { session: actor, name, connected: true, joinedAt: now },
          },
        },
        effects: [{ t: "notice", text: `${name} joined` }],
      };
    }

    case "approve": {
      const err = requireLeader();
      if (err) return fail(err);
      const request = room.pending[command.session];
      if (!request) return fail("no-such-request");
      // The requester may well have given up and closed the tab by now.
      // Admitting them anyway is correct and cheap: the membership is
      // waiting if they come back, and nothing here depends on them
      // being live to receive it.
      if (nameTaken(room, request.name)) return fail("name-taken");

      const pending = { ...room.pending };
      delete pending[command.session];
      return {
        ok: true,
        room: {
          ...room,
          pending,
          members: {
            ...room.members,
            [command.session]: {
              session: command.session,
              name: request.name,
              // Truthful until the socket says otherwise: the runtime
              // reconciles this against whether they are actually attached.
              connected: false,
              joinedAt: now,
            },
          },
        },
        effects: [{ t: "notice", text: `${request.name} was let in` }],
      };
    }

    case "deny": {
      const err = requireLeader();
      if (err) return fail(err);
      if (!room.pending[command.session]) return fail("no-such-request");
      const pending = { ...room.pending };
      delete pending[command.session];
      return { ok: true, room: { ...room, pending }, effects };
    }

    case "withdraw": {
      // Deliberately not leader-gated, and deliberately not an error when
      // there is nothing to withdraw: a person cancelling their own
      // request may well be doing it just as the leader approves them,
      // and either outcome is fine.
      if (!room.pending[actor]) return { ok: true, room, effects };
      const pending = { ...room.pending };
      delete pending[actor];
      return { ok: true, room: { ...room, pending }, effects };
    }

    case "leave":
    case "kick": {
      const target = command.t === "leave" ? actor : command.session;
      if (command.t === "kick") {
        const err = requireLeader();
        if (err) return fail(err);
        if (target === actor) return fail("cannot-target-self");
      }
      if (!room.members[target]) return fail("not-a-member");

      const name = nameOf(room, target);
      const members = { ...room.members };
      delete members[target];

      // Leaving the room releases the seat outright, unlike backing out to
      // the lobby. The spec reserves a seat for a player who disconnects or
      // steps away; someone who is no longer in the room at all is neither,
      // and holding seats for departed strangers would let a room strand
      // itself with no way to seat anybody.
      let next = releaseFromGame({ ...room, members }, target);
      next = reassignLeader(next);
      effects.push({
        t: "notice",
        text: command.t === "kick" ? `${name} was removed` : `${name} left`,
      });
      next = endIfAllBots(next, effects);
      return { ok: true, room: next, effects };
    }

    case "rename": {
      const err = requireMember();
      if (err) return fail(err);
      const name = cleanName(command.name);
      if (!name) return fail("name-required");
      if (nameTaken(room, name, actor)) return fail("name-taken");
      const was = nameOf(room, actor);
      return {
        ok: true,
        room: {
          ...room,
          members: { ...room.members, [actor]: { ...room.members[actor]!, name } },
        },
        effects: was === name ? [] : [{ t: "notice", text: `${was} is now ${name}` }],
      };
    }

    case "setConnected": {
      if (!isMember) return fail("not-a-member");
      let next: Room = {
        ...room,
        members: {
          ...room.members,
          [actor]: { ...room.members[actor]!, connected: command.connected },
        },
      };
      if (!command.connected) {
        next = reassignLeader(next);
        next = endIfAllBots(next, effects);
      }
      return { ok: true, room: next, effects };
    }

    /* ---------- leader powers ---------- */

    case "promote": {
      const err = requireLeader();
      if (err) return fail(err);
      if (!room.members[command.session]) return fail("not-a-member");
      if (command.session === actor) return fail("cannot-target-self");
      return {
        ok: true,
        room: { ...room, leader: command.session },
        effects: [{ t: "notice", text: `${nameOf(room, command.session)} is now the leader` }],
      };
    }

    case "setPrivacy": {
      const err = requireLeader();
      if (err) return fail(err);
      return { ok: true, room: { ...room, privacy: command.privacy }, effects };
    }

    case "selectGame": {
      const err = requireLeader();
      if (err) return fail(err);
      // The same guard `startGame` carries, and missing here for no
      // reason: the lobby stays reachable during a match (that is what
      // "Step away" goes back to), and its game picker was gated only on
      // being leader. Switching mid-match left `room.game` and the live
      // `GameSession` on the OLD game while every client's room view
      // described the new one — so the screen swapped to a different
      // table component and rendered it against frames from a game it
      // knows nothing about. Changing the seat count was the same shape,
      // re-laying the geometry for a table that does not exist.
      if (room.game) return fail("game-already-running");
      const entry = gameEntry(command.gameId);
      if (!entry.online) return fail("game-not-online");
      const settings = entry.parse(command.settings);
      // The GAME's bounds under these settings, not the entry's: Caribbean
      // dominoes is four-handed whatever the entry allows (`seatBounds`).
      const seats = clampSeats(command.gameId, settings, Math.round(command.seats));
      if (!Number.isFinite(seats)) return fail("bad-seat-count");
      return {
        ok: true,
        room: {
          ...room,
          gameId: command.gameId,
          settings,
          seats,
          difficulty: command.difficulty,
        },
        effects,
      };
    }

    case "arrangeSeats": {
      const err = requireLeader();
      if (err) return fail(err);
      // Seats are dealt INTO a game: `seatMembers` reads the plan once, at
      // `startGame`, and the running session keeps what it was given. A
      // change mid-match would move the lobby's list and not the table,
      // which looks like it worked and does nothing — worse than a refusal.
      if (room.game) return fail("game-already-running");
      const plan: unknown = command.plan;
      if (!Array.isArray(plan) || plan.length > MAX_PLAN_LENGTH) return fail("bad-seat-plan");
      const seen = new Set<SessionId>();
      for (const s of plan as unknown[]) {
        if (s === null) continue;
        if (typeof s !== "string" || !room.members[s] || seen.has(s)) return fail("bad-seat-plan");
        seen.add(s);
      }
      // Stored squared with the room, so what everybody sees is what will
      // be dealt (`seatingPlan`).
      return {
        ok: true,
        room: { ...room, seatPlan: seatingPlan({ ...room, seatPlan: command.plan }) },
        effects,
      };
    }

    case "shuffleSeats": {
      const err = requireLeader();
      if (err) return fail(err);
      if (room.game) return fail("game-already-running");
      const rng = ctx.rng;
      if (!rng) return fail("no-game-selected");
      // The bot seats shuffle too, so people and bots end up mixed. So do
      // the people past the last seat: they are only watching because the
      // table is full, and a shuffle that always left the same latecomers
      // out would be no shuffle for them. (Either there are bot seats or
      // there are people waiting, never both — `seatingPlan` fills one
      // from the other — so the whole plan is one pool.)
      const shuffled = rng.shuffle(seatingPlan(room));
      return {
        ok: true,
        room: { ...room, seatPlan: seatingPlan({ ...room, seatPlan: shuffled }) },
        effects: [{ t: "notice", text: "Seats were shuffled" }],
      };
    }

    /* ---------- the game ---------- */

    case "startGame": {
      const err = requireLeader();
      if (err) return fail(err);
      if (!room.gameId) return fail("no-game-selected");
      // The guard that resolves two people hitting Start at once. A room's
      // commands are serialised on one thread, so the second caller
      // genuinely observes the first one's game and is refused rather than
      // stacking a second session on top of it.
      if (room.game) return fail("game-already-running");
      const entry = gameEntry(room.gameId);
      if (!entry.online) return fail("game-not-online");
      // See MIN_ROOM_PLAYERS. Deliberately checked here rather than only in
      // the lobby: the button is disabled there, but a disabled button is a
      // courtesy and this is the rule.
      if (connectedPlayers(room) < MIN_ROOM_PLAYERS) return fail("needs-two-players");

      // A humans-only game seats exactly the people here, in the leader's
      // order, and never a bot (`GameEntry.humansOnly`): the seat count is
      // whoever came, not a number picked in the lobby.
      const humans = entry.humansOnly
        ? seatingOrder(room)
            .filter((m) => m.connected)
            .map((m) => m.session)
        : null;
      const seats = humans
        ? clampSeats(room.gameId, room.settings, humans.length)
        : clampSeats(room.gameId, room.settings, room.seats || entry.defaultSeats);
      // Table screens go to the table too, to watch it.
      const screens = orderedMembers(room)
        .filter((m) => m.connected && isTableScreen(room, m.session))
        .map((m) => m.session);
      const { seatOwner, present } = humans
        ? { seatOwner: humans.slice(0, seats), present: [...humans, ...screens] }
        : seatMembers(room, seats);

      return {
        ok: true,
        room: { ...room, seats, game: { gameId: room.gameId, seats, seatOwner, present } },
        effects: [
          {
            t: "startSession",
            gameId: room.gameId,
            // The room's filter is the game's: Mind Meld's own switch is solo-only.
            settings: { ...room.settings, familySafe: room.profanityFilter },
            seats,
            difficulty: room.difficulty,
          },
          { t: "notice", text: `${entry.name} started` },
        ],
      };
    }

    case "enterGame": {
      const memberErr = requireMember();
      if (memberErr) return fail(memberErr);
      if (!room.game) return fail("no-game-running");
      const game = room.game;

      // Already seated: this is a reclaim, and it must not cost them the
      // seat they own. Being present again is the whole of it — the bot
      // stops playing because `isSeatLive` starts answering true. Asking
      // to come in is also saying they are back, if the timer said not.
      if (game.present.includes(actor)) return { ok: true, room: clearIdle(room, actor), effects };

      const mine = game.seatOwner.indexOf(actor);
      if (mine !== -1) {
        return {
          ok: true,
          room: clearIdle({ ...room, game: { ...game, present: [...game.present, actor] } }, actor),
          effects: [{ t: "notice", text: `${nameOf(room, actor)} came back` }],
        };
      }

      // Asking to watch is honoured even with seats going spare. Asking to
      // play and finding none is the spec's other route to the same place.
      const free = command.as === "spectator" ? undefined : openSeats(room)[0];
      const seatOwner = [...game.seatOwner];
      if (free !== undefined) seatOwner[free] = actor;
      return {
        ok: true,
        room: { ...room, game: { ...game, seatOwner, present: [...game.present, actor] } },
        effects: [
          {
            t: "notice",
            // Named honestly: a full table makes you a spectator whether or
            // not that is what you asked for.
            text:
              free !== undefined
                ? `${nameOf(room, actor)} sat down`
                : `${nameOf(room, actor)} is watching`,
          },
        ],
      };
    }

    case "exitGame": {
      const memberErr = requireMember();
      if (memberErr) return fail(memberErr);
      if (!room.game) return fail("no-game-running");
      if (!room.game.present.includes(actor)) return fail("not-in-game");

      // Presence goes, the seat claim stays — a bot picks the hand up and
      // holds it until they come back.
      let next: Room = clearIdle(
        {
          ...room,
          game: { ...room.game, present: room.game.present.filter((s) => s !== actor) },
        },
        actor,
      );
      const seat = seatOf(room, actor);
      effects.push({
        t: "notice",
        text: seat === null ? `${nameOf(room, actor)} stopped watching` : `${nameOf(room, actor)} stepped away`,
      });
      next = endIfAllBots(next, effects);
      return { ok: true, room: next, effects };
    }

    case "endGame": {
      const err = requireLeader();
      if (err) return fail(err);
      if (!room.game) return fail("no-game-running");
      return {
        ok: true,
        room: { ...room, game: null },
        effects: [
          { t: "stopSession", reason: "ended-by-leader" },
          { t: "notice", text: "The game was ended" },
        ],
      };
    }

    case "setTurnTimer": {
      const err = requireLeader();
      if (err) return fail(err);
      // Fixed for the length of a game, like the game's own options: the
      // session was built with it.
      if (room.game) return fail("game-already-running");
      let seconds = room.turnTimer.seconds;
      if (command.seconds !== undefined) {
        const clean = cleanTurnSeconds(command.seconds);
        if (clean === null) return fail("bad-turn-timer");
        seconds = clean;
      }
      const on = typeof command.on === "boolean" ? command.on : room.turnTimer.on;
      return { ok: true, room: { ...room, turnTimer: { on, seconds } }, effects };
    }

    case "setProfanityFilter": {
      const err = requireLeader();
      if (err) return fail(err);
      // Fixed for the length of a game, like the turn timer: Mind Meld's rules
      // were built with it.
      if (room.game) return fail("game-already-running");
      return { ok: true, room: { ...room, profanityFilter: command.on === true }, effects };
    }

    case "setScreen": {
      const memberErr = requireMember();
      if (memberErr) return fail(memberErr);
      // Seats are dealt at the start; a change now would move nothing.
      if (room.game) return fail("game-already-running");
      const on = command.on === true;
      return {
        ok: true,
        room: { ...room, members: { ...room.members, [actor]: { ...room.members[actor]!, screen: on } } },
        effects,
      };
    }

    case "markIdle": {
      if (!room.game || !holdsSeat(room, actor) || isIdle(room, actor)) return fail("not-in-game");
      let next: Room = {
        ...room,
        game: { ...room.game, idle: [...(room.game.idle ?? []), actor] },
      };
      effects.push({ t: "notice", text: `A bot is playing for ${nameOf(room, actor)}` });
      // The user's call (2026-10-01): a table nobody real is playing ends,
      // whether they left or simply walked away from it.
      next = endIfAllBots(next, effects, "Everyone is away — game ended");
      return { ok: true, room: next, effects };
    }

    case "resume": {
      if (!isIdle(room, actor)) return { ok: true, room, effects };
      effects.push({ t: "notice", text: `${nameOf(room, actor)} is back` });
      return { ok: true, room: clearIdle(room, actor), effects };
    }

    case "closeRoom": {
      const err = requireLeader();
      if (err) return fail(err);
      // A game in progress stops first, exactly as End game stops it — which
      // is what settles one played for money before anybody is told.
      if (room.game) effects.push({ t: "stopSession", reason: "room-closed" });
      effects.push({ t: "close", by: nameOf(room, actor) });
      return { ok: true, room: { ...room, game: null }, effects };
    }
  }
}
