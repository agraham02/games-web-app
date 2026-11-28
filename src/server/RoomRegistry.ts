/**
 * Every live room in the process, plus the identity table behind them.
 *
 * Rooms are in memory and die with the process, which is the right trade
 * for something whose longest-lived object is deleted a minute after the
 * last person leaves. Nothing here is worth a database; what it IS worth is
 * an injected clock, so the minute can be tested in a millisecond.
 *
 * ## Identity
 *
 * A client presents a `token` it generated and kept in `localStorage`. The
 * registry maps that to a `SessionId` — a separate, server-minted, public
 * id — and hands back the same one every time. That mapping is the whole of
 * "reconnection is identity-based, not first-to-reconnect": the returning
 * browser is recognisably the same person, so the seat reserved for it is
 * still theirs, while a stranger presenting a fresh token is simply
 * somebody new.
 *
 * The token never leaves this table. Only the SessionId is ever put on the
 * wire, because the roster is broadcast to everyone in the room and a token
 * in a roster is a credential handed to every other player.
 */

import { randomInt } from "node:crypto";
import { createRng, randomSeed, type Rng } from "@/engine/rng";
import { MOVE_CODE_LENGTH, MOVE_CODE_LOCK_MS, MOVE_CODE_MISSES, MOVE_CODE_TTL_MS } from "@/session/protocol";
import { createRoom, isWellFormedCode, makeCode, type Room, type RoomCode, type SessionId } from "@/session/room";
import { realClock, type Clock, type TimerHandle } from "@/session/clock";
import { RoomRuntime } from "./RoomRuntime";
import { log } from "./log";
import type { StoredPhoto } from "./photo";

/**
 * How long a room with nobody connected survives. Straight from the spec.
 * A grace period rather than an instant delete because the commonest way to
 * have zero connected members is everybody refreshing at once after a
 * deploy, and deleting the room out from under them would turn a blink into
 * a lost game.
 *
 * Mostly a backstop now. Each member who drops gets `LOBBY_GRACE_MS` (20s)
 * and then leaves, and a room nobody is left in is destroyed on the spot
 * (`displace`) — so an emptied room is normally gone well inside this. What
 * it still catches is a room left holding only unanswered knocks.
 */
export const EMPTY_ROOM_TTL_MS = 60_000;

/**
 * How long an empty room is kept while a humans-only game is on in it: the
 * game is the table's chips, and everybody's phone being away (a dinner
 * break, a dead router) is not the end of it. See `endIfAllBots`.
 */
export const ABSENT_TABLE_TTL_MS = 60 * 60_000;

/** Enough attempts that exhausting them means something is genuinely wrong. */
const CODE_ATTEMPTS = 50;

/**
 * How many identities to remember before forgetting the oldest idle ones.
 *
 * The identity table is the one structure here with no natural end: a
 * room is reaped a minute after it empties, but `sessionFor` minted and
 * kept an entry for every distinct token ever presented, for the life of
 * the process. The rate limit is per-connection, so a client cycling
 * tokens — or simply a long-lived server — grows it without bound.
 *
 * An identity that is not in a room is worth nothing except the ability
 * to reclaim a seat, and there is no seat to reclaim, so those are the
 * ones to drop. Anybody in a room is kept regardless of how many there
 * are: forgetting them is what would actually cost somebody their seat.
 *
 * Generous against the ~10 players this is built for, and still bounded.
 */
const MAX_IDLE_IDENTITIES = 5_000;

/** One member's code for moving to another device. */
interface MoveCode {
  pin: string;
  expiresAt: number;
}

export interface RegistryOptions {
  clock?: Clock;
  /** Seeded for tests; a real deployment wants a fresh one. */
  seed?: number;
  /** How long a dropped lobby member is kept (`LOBBY_GRACE_MS` by default). */
  graceMs?: number;
}

export class RoomRegistry {
  private readonly rooms = new Map<RoomCode, RoomRuntime>();
  private readonly sessions = new Map<string, SessionId>();
  /** Which room a session is in, so a socket message needs no room code. */
  private readonly located = new Map<SessionId, RoomCode>();
  /** Live move codes, one per member (`issueMoveCode`). */
  private readonly moveCodes = new Map<SessionId, MoveCode>();
  /** Wrong guesses per room, and until when it is shut to them. */
  private readonly moveMisses = new Map<RoomCode, { misses: number; lockedUntil: number }>();
  private readonly reapers = new Map<RoomCode, TimerHandle>();
  /** Told whenever a room goes, whatever the reason. See `onRoomDestroyed`. */
  private readonly destroyListeners: Array<(code: RoomCode) => void> = [];

  private readonly clock: Clock;
  private readonly rng: Rng;
  private readonly graceMs: number | undefined;
  private nextSession = 1;

  constructor(opts: RegistryOptions = {}) {
    this.clock = opts.clock ?? realClock;
    this.rng = createRng(opts.seed ?? randomSeed());
    this.graceMs = opts.graceMs;
  }

  /**
   * Hears about every room that is destroyed. The router needs it for the
   * people knocking on a private room, who are not members and so are not
   * attached to it: without being told, a knock on a room that had been
   * reaped waited forever on an answer from nobody.
   */
  onRoomDestroyed(listener: (code: RoomCode) => void): void {
    this.destroyListeners.push(listener);
  }

  /* ---------- identity ---------- */

  /**
   * The public id for a token, minting one on first sight.
   *
   * Deliberately never returns the token itself, and deliberately not a
   * hash of it either — a hash is still derived from the secret, and an id
   * that can be checked against a guessed token is a token oracle.
   */
  sessionFor(token: string): SessionId {
    const existing = this.sessions.get(token);
    if (existing) {
      // Touched: a `Map` keeps insertion order, so re-inserting moves
      // this to the young end and keeps `forgetIdleIdentities` honest
      // about which entries are actually idle.
      this.sessions.delete(token);
      this.sessions.set(token, existing);
      return existing;
    }
    const session = `s${this.nextSession++}-${this.rng.int(0xffffff).toString(36)}`;
    this.sessions.set(token, session);
    if (this.sessions.size > MAX_IDLE_IDENTITIES) this.forgetIdleIdentities();
    return session;
  }

  /**
   * The public id for a token this process has already seen, or null.
   * Unlike `sessionFor` it never mints one and never touches the entry, so
   * merely ASKING (the home page's rejoin check) creates nothing.
   */
  peekSession(token: string): SessionId | null {
    return this.sessions.get(token) ?? null;
  }

  /**
   * Drops the least recently seen identities that are not in a room.
   *
   * Forgetting one costs only the ability to reclaim a seat with that
   * token — and an identity in no room has no seat — so this is a cache
   * eviction rather than a logout. Anyone currently in a room is skipped
   * however old their entry is.
   */
  private forgetIdleIdentities(): void {
    const target = Math.floor(MAX_IDLE_IDENTITIES / 2);
    for (const [token, session] of this.sessions) {
      if (this.sessions.size <= target) break;
      if (this.located.has(session)) continue;
      this.sessions.delete(token);
    }
  }

  /**
   * Makes `token` another way of being `session`.
   *
   * Moving to a new device is this and nothing more: the new browser's own
   * token now names the old one's identity, so the seat, the hand and the
   * room are simply its own. No secret changes hands — each device keeps its
   * own token — and the token's old identity (minted a moment ago, in no
   * room) is left to nobody.
   */
  rebind(token: string, session: SessionId): void {
    this.sessions.delete(token);
    this.sessions.set(token, session);
  }

  /**
   * A code for moving `session` to another device, or null if they are in no
   * room — there would be nothing to move to. Replaces their last one.
   *
   * Four digits, unique among the room's live ones so a code names one
   * member, and from the system's own randomness rather than the room's
   * seeded one (which exists to make a deal replayable).
   */
  issueMoveCode(session: SessionId): { pin: string; expiresInMs: number } | null {
    const code = this.located.get(session);
    if (!code) return null;
    const now = this.clock.now();
    const taken = new Set<string>();
    for (const [other, entry] of this.moveCodes) {
      if (other !== session && entry.expiresAt > now && this.located.get(other) === code) taken.add(entry.pin);
    }
    let pin: string;
    do pin = String(randomInt(10 ** MOVE_CODE_LENGTH)).padStart(MOVE_CODE_LENGTH, "0");
    while (taken.has(pin));
    this.moveCodes.set(session, { pin, expiresAt: now + MOVE_CODE_TTL_MS });
    return { pin, expiresInMs: MOVE_CODE_TTL_MS };
  }

  /**
   * Whose code this is, for the room: the member it was issued to, and it is
   * spent. Null for anything else — wrong, used, expired, no such room, or a
   * room that has had too many wrong guesses (`MOVE_CODE_MISSES`) — and every
   * one of them counts as a miss against the room.
   */
  claimMoveCode(roomCode: RoomCode, pin: string): SessionId | null {
    const room = roomCode.toUpperCase();
    const now = this.clock.now();
    const state = this.moveMisses.get(room) ?? { misses: 0, lockedUntil: 0 };
    if (state.lockedUntil > now) return null;

    for (const [session, entry] of this.moveCodes) {
      if (entry.expiresAt <= now) {
        this.moveCodes.delete(session);
        continue;
      }
      if (this.located.get(session) !== room || entry.pin !== pin) continue;
      this.moveCodes.delete(session);
      this.moveMisses.delete(room);
      return session;
    }

    const misses = state.lockedUntil !== 0 && state.lockedUntil <= now ? 1 : state.misses + 1;
    this.moveMisses.set(
      room,
      misses >= MOVE_CODE_MISSES ? { misses: 0, lockedUntil: now + MOVE_CODE_LOCK_MS } : { misses, lockedUntil: 0 },
    );
    return null;
  }

  roomOf(session: SessionId): RoomRuntime | null {
    const code = this.located.get(session);
    return code ? (this.rooms.get(code) ?? null) : null;
  }

  get(code: RoomCode): RoomRuntime | null {
    return this.rooms.get(code.toUpperCase()) ?? null;
  }

  get size(): number {
    return this.rooms.size;
  }

  codes(): RoomCode[] {
    return [...this.rooms.keys()];
  }

  /**
   * A member's photo by its id, in whichever room it is. Asked of every room
   * rather than indexed: there are only ever a handful, and an index is one
   * more thing to keep in step as members come and go.
   */
  findPhoto(id: string): StoredPhoto | null {
    for (const runtime of this.rooms.values()) {
      const photo = runtime.photoById(id);
      if (photo) return photo;
    }
    return null;
  }

  /* ---------- lifecycle ---------- */

  /**
   * A new room, under `wanted` if it is a well-formed code nobody holds
   * (the page that asked is already showing it), else under a fresh one.
   */
  create(leader: SessionId, leaderName: string, wanted?: RoomCode): RoomRuntime {
    const code = wanted !== undefined && isWellFormedCode(wanted) && !this.rooms.has(wanted) ? wanted : this.freshCode();
    const room: Room = createRoom({
      code,
      leader,
      leaderName,
      now: this.clock.now(),
    });
    const runtime = new RoomRuntime({
      room,
      clock: this.clock,
      rng: this.rng,
      onEmpty: (c) => this.scheduleReap(c),
      onDeparted: (s) => this.displace(s),
      graceMs: this.graceMs,
    });
    this.rooms.set(code, runtime);
    this.located.set(leader, code);
    log.info("room created", { room: code, session: leader });
    return runtime;
  }

  /** Records that a session now belongs to a room, and cancels any reaper. */
  place(session: SessionId, code: RoomCode): void {
    this.located.set(session, code);
    this.cancelReap(code);
  }

  /**
   * Forgets which room a session is in — they have left it — and destroys
   * that room if they were the last one in it.
   *
   * A room with no members is not a room anybody can come back to: its
   * leader is gone, and the next person in would be joining a stranger's
   * settings. It used to wait out `EMPTY_ROOM_TTL_MS` regardless. A knock
   * still waiting on it keeps it for the reaper, which tells the knocker.
   */
  displace(session: SessionId): void {
    const code = this.located.get(session);
    this.located.delete(session);
    this.moveCodes.delete(session);
    if (!code) return;
    const runtime = this.rooms.get(code);
    if (!runtime) return;
    const { members, pending } = runtime.room;
    if (Object.keys(members).length === 0 && Object.keys(pending).length === 0) {
      this.destroy(code);
    }
  }

  private freshCode(): RoomCode {
    for (let i = 0; i < CODE_ATTEMPTS; i++) {
      const code = makeCode(this.rng);
      if (!this.rooms.has(code)) return code;
    }
    // 331,776 possible codes: reaching here means the process is holding an
    // implausible number of rooms, and failing loudly beats looping forever.
    throw new Error("could not allocate a free room code");
  }

  /* ---------- expiry ---------- */

  /**
   * Starts the countdown on an empty room. Rearming an existing timer would
   * let a flapping connection keep a dead room alive indefinitely, so an
   * already-scheduled reap is left exactly where it is.
   */
  private scheduleReap(code: RoomCode): void {
    if (this.reapers.has(code)) return;
    const ttl = this.rooms.get(code)?.waitsForPeople ? ABSENT_TABLE_TTL_MS : EMPTY_ROOM_TTL_MS;
    log.info("room empty, scheduling reap", { room: code });
    const handle = this.clock.setTimeout(() => {
      this.reapers.delete(code);
      const runtime = this.rooms.get(code);
      if (!runtime) return;
      // Re-checked rather than assumed: somebody may have reconnected
      // during the grace period, and the whole point of the grace period is
      // that they are allowed to.
      if (this.connectedIn(runtime) > 0) return;
      this.destroy(code);
    }, ttl);
    this.reapers.set(code, handle);
  }

  private cancelReap(code: RoomCode): void {
    const handle = this.reapers.get(code);
    if (handle === undefined) return;
    this.clock.clearTimeout(handle);
    this.reapers.delete(code);
  }

  /**
   * Is anybody connected to any room right now — or is there a table waiting
   * for its people to come back?
   *
   * The question `KeepAwake` asks: a service should stay awake while a person
   * is in it, and while a game it has promised to keep is waiting (which the
   * reaper bounds at `ABSENT_TABLE_TTL_MS`), and not a moment longer.
   */
  keepsServerAwake(): boolean {
    for (const runtime of this.rooms.values()) {
      if (this.connectedIn(runtime) > 0 || runtime.waitsForPeople) return true;
    }
    return false;
  }

  private connectedIn(runtime: RoomRuntime): number {
    return Object.values(runtime.room.members).filter((m) => m.connected).length;
  }

  destroy(code: RoomCode): void {
    const runtime = this.rooms.get(code);
    if (!runtime) return;
    log.info("room destroyed", { room: code });
    for (const session of Object.keys(runtime.room.members)) {
      this.located.delete(session);
      this.moveCodes.delete(session);
    }
    this.moveMisses.delete(code);
    runtime.dispose();
    this.rooms.delete(code);
    this.cancelReap(code);
    for (const listener of this.destroyListeners) listener(code);
  }

  /** Test/shutdown affordance — leaves no timers behind. */
  disposeAll(): void {
    for (const code of [...this.rooms.keys()]) this.destroy(code);
    this.sessions.clear();
    this.located.clear();
    this.moveCodes.clear();
    this.moveMisses.clear();
  }
}
