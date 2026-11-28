/**
 * Turns raw socket traffic into room commands.
 *
 * Deliberately knows nothing about `ws`. It takes a `Connection` — an
 * object with `send`, `close` and `bufferedAmount` — which means the whole
 * server can be driven from a test with a fake one, no ports and no
 * sockets, and the adversarial cases the spec asks for (malformed frames,
 * out-of-turn moves, a stale token, two clients racing) are ordinary
 * function calls.
 *
 * The rule everything here follows: **a client is never trusted with
 * anything but its own token.** It does not say which room it is in, which
 * seat it holds, or who it is. Those come from the registry, keyed off the
 * token it presented. A message that tried to name them would be a message
 * that could name somebody else's.
 */

import {
  errorText,
  moveRefusedText,
  moveTagOf,
  parseClientMessage,
  PROTOCOL_VERSION,
  type ClientMessage,
  type MoveTag,
  type ServerErrorCode,
} from "@/session/protocol";
import { isGameId } from "@/session/registry";
import { holdsSeat, type RoomCommand, type SessionId } from "@/session/room";
import type { Connection } from "./RoomRuntime";
import type { RoomRegistry } from "./RoomRegistry";
import { log } from "./log";

/**
 * A generous ceiling — real play is a handful of messages per turn, and
 * anything near this is either a bug or somebody probing. Enforced per
 * connection so one misbehaving client cannot spend anybody else's budget.
 */
const MAX_MESSAGES_PER_WINDOW = 120;
const RATE_WINDOW_MS = 10_000;

/**
 * A payload beyond this is refused unread.
 *
 * Measured in BYTES, which `String.length` is not — it counts UTF-16
 * code units, so a message of astral-plane characters is up to four
 * times the size this thought it was checking. `Buffer.byteLength` is
 * the real number. The transport has its own, larger ceiling
 * (`MAX_FRAME_BYTES`), which is what stops a huge frame being assembled
 * at all; this is the protocol's own view of "nothing we send is
 * remotely this big".
 */
const MAX_MESSAGE_BYTES = 64 * 1024;

export interface Peer {
  connection: Connection;
  /** Null until a valid `hello` has been seen. */
  session: SessionId | null;
  /**
   * The token that `hello` presented — kept only so a move to another
   * device can point it at somebody else's identity (`claimCode`). Never
   * sent anywhere.
   */
  token: string | null;
  windowStartedAt: number;
  countInWindow: number;
}

export function makePeer(connection: Connection, now: number): Peer {
  return { connection, session: null, token: null, windowStartedAt: now, countInWindow: 0 };
}

export class Router {
  /**
   * Peers who have knocked on a private room and are waiting to be let in.
   *
   * They cannot be attached to the room yet — they are not members, and
   * attaching would put them in the roster the leader has not agreed to.
   * But their socket has to be findable at the moment approval lands, or
   * being approved does nothing observable and they sit on a waiting screen
   * forever while their membership quietly exists without them.
   */
  private readonly awaiting = new Map<SessionId, { peer: Peer; code: string }>();

  constructor(
    private readonly registry: RoomRegistry,
    private readonly now: () => number,
  ) {
    registry.onRoomDestroyed((code) => this.roomGone(code));
  }

  /**
   * Tells everybody still knocking on a room that it has gone. They are not
   * members, so nothing the room does reaches them — and the reaper used to
   * take a room out from under a knock with nobody saying so.
   */
  private roomGone(code: string): void {
    for (const [session, waiting] of this.awaiting) {
      if (waiting.code !== code) continue;
      this.awaiting.delete(session);
      waiting.peer.connection.send({ t: "left", reason: "room-closed" });
    }
  }

  /**
   * The boundary between one client's message and the process.
   *
   * Everything a socket can reach is behind this, and it is a `try` for a
   * blunt reason: before it existed there was nothing at all. A room
   * command that threw — and one did, on a team index of `-1`, which a
   * leader is entirely allowed to send — escaped `applyCommand`, escaped
   * this router, escaped the `ws` message listener, and became an uncaught
   * exception that took every live room in the process with it. One
   * player's malformed frame ended everybody else's game.
   *
   * Catching leaves consistent state rather than papering over a mess:
   * `RoomRuntime.command` assigns `this.room` only after `applyCommand`
   * has returned, so a throw part-way through leaves the room exactly as
   * it was. The client is told, the server logs it, and the other five
   * people at the table never find out.
   */
  onMessage(peer: Peer, raw: string): void {
    try {
      this.route(peer, raw);
    } catch (error) {
      log.error("message handler threw", {
        session: peer.session ?? undefined,
        error: error instanceof Error ? error.message : String(error),
      });
      this.fail(peer, "bad-message", "that request could not be handled", undefined, moveTagOf(raw));
    }
  }

  private route(peer: Peer, raw: string): void {
    if (Buffer.byteLength(raw, "utf8") > MAX_MESSAGE_BYTES) {
      this.fail(peer, "bad-message", "message too large");
      return;
    }
    if (this.rateLimited(peer)) {
      // A numbered move is still answered as one, so the page that showed
      // it takes it back now rather than when it stops waiting.
      this.fail(peer, "rate-limited", "slow down", undefined, moveTagOf(raw));
      return;
    }

    const message = parseClientMessage(raw);
    if (!message) {
      // Malformed input is answered, not tolerated silently and not fatal:
      // a garbled frame from a flaky client should not cost somebody their
      // seat, and an answer is what makes a probe legible in the logs.
      this.fail(peer, "bad-message", "unrecognised message");
      return;
    }

    if (message.t === "ping") {
      // Echoed, so the client can time the round trip (`clockSync`).
      peer.connection.send(message.sent === undefined ? { t: "pong" } : { t: "pong", sent: message.sent });
      return;
    }

    if (message.t === "hello") {
      this.hello(peer, message.token, message.protocol);
      return;
    }

    const session = peer.session;
    if (!session) {
      this.fail(peer, "bad-message", "say hello first", message.reqId, tagOf(message));
      return;
    }

    if (message.t === "createRoom") {
      this.createRoom(peer, session, message.name, message.reqId);
      return;
    }

    if (message.t === "joinRoom") {
      this.joinRoom(peer, session, message.code, message.name, message.reqId);
      return;
    }

    if (message.t === "claimCode") {
      this.claimCode(peer, session, message.code, message.pin, message.reqId);
      return;
    }

    if (message.t === "withdraw") {
      this.withdraw(peer, session);
      return;
    }

    if (message.t === "bye") {
      this.bye(peer, session);
      return;
    }

    const runtime = this.registry.roomOf(session);
    if (!runtime) {
      this.fail(peer, "no-room", "you are not in a room", message.reqId, tagOf(message));
      return;
    }

    switch (message.t) {
      case "moveCode": {
        const issued = this.registry.issueMoveCode(session);
        if (!issued) {
          this.fail(peer, "no-room", errorText("no-room"), message.reqId);
          return;
        }
        peer.connection.send({ t: "moveCode", ...issued });
        return;
      }

      case "action": {
        const tag = tagOf(message);
        const result = runtime.submitAction(session, message.action, tag);
        if (!result.ok) {
          // An out-of-turn or illegal move is an ordinary answer, not a
          // disconnect. The client's own view is stale or its user was
          // quick; either way the authoritative board is unchanged and the
          // next frame will put them right.
          //
          // `move-refused` rather than `bad-message`, which is what this
          // used to send: a client switching on `code` could not tell a
          // lost race from a parse failure, so it could not sensibly
          // decide which of the two is worth interrupting somebody over.
          //
          // Except the one refusal that is not a disagreement: the move
          // they pressed had just been made for them (a forced move's wait,
          // or their clock, ran out). Nothing to say — but a page that
          // already showed the move it pressed has to take it back, so a
          // numbered move is still answered, quietly.
          if (result.silent && !tag) return;
          peer.connection.send({
            t: "error",
            code: "move-refused",
            message: moveRefusedText(result.error),
            reqId: message.reqId,
            ...(tag ? { move: tag } : {}),
            ...(result.silent ? { quiet: true as const } : {}),
          });
        }
        return;
      }

      case "admin":
      case "undo": {
        const result =
          message.t === "admin" ? runtime.submitAdmin(session, message.action) : runtime.undo(session);
        if (!result.ok) this.fail(peer, "move-refused", moveRefusedText(result.error), message.reqId);
        return;
      }

      case "nextRound":
        // Answered rather than swallowed. It used to return nothing at
        // all on refusal, so a spectator (or somebody whose round had
        // already been continued by another player) pressed Continue and
        // got silence — the one case `move-refused` was invented for.
        if (!runtime.nextRound(session)) {
          this.fail(peer, "move-refused", moveRefusedText("not-in-game"), message.reqId);
        }
        return;

      case "leaveRoom": {
        const ok = runtime.command(session, { t: "leave" });
        if (!ok.ok) {
          this.fail(peer, ok.error, errorText(ok.error), message.reqId);
          return;
        }
        // Told first, let go of second: `left` goes down this peer's own
        // socket, but the roster broadcast inside `detach` must not.
        peer.connection.send({ t: "left", reason: "left" });
        // Forgetting the room is not the same as the room forgetting them.
        // Without this the socket stayed in the runtime's fan-out map, so a
        // departed player kept receiving roster updates for a room they had
        // left — and `useRoom` acts on a `room` message, so the next thing
        // anybody did in that room dragged them back into its lobby.
        //
        // It also strands the room itself: `onEmpty` is reachable only
        // through here, so a room everybody politely LEFT (as opposed to
        // dropping out of) was never handed to the reaper and held its code
        // and its memory for the life of the process.
        runtime.detach(session, peer.connection);
        this.registry.displace(session);
        return;
      }

      case "chat": {
        const refused = runtime.chat(session, { text: message.text, quick: message.quick });
        if (refused) this.fail(peer, refused, errorText(refused), message.reqId);
        return;
      }

      case "setPhoto":
        if (!runtime.setPhoto(session, message.image)) {
          this.fail(peer, "photo-rejected", errorText("photo-rejected"), message.reqId);
          return;
        }
        runtime.broadcastRoom();
        return;

      case "closeRoom": {
        const result = runtime.command(session, { t: "closeRoom" });
        if (!result.ok) {
          this.fail(peer, result.error, errorText(result.error), message.reqId);
          return;
        }
        // Everybody has been told and let go of (`RoomRuntime.closeOut`);
        // this forgets them and the room, and tells anybody still knocking.
        this.registry.destroy(runtime.code);
        return;
      }

      default: {
        const command = toCommand(message);
        if (!command) {
          this.fail(peer, "bad-message", "unrecognised message", message.reqId);
          return;
        }
        const result = runtime.command(session, command);
        if (!result.ok) {
          this.fail(peer, result.error, errorText(result.error), message.reqId);
          return;
        }
        // A kick has to reach the person kicked, who is about to stop being
        // addressable through this room at all.
        if (command.t === "kick") {
          runtime.send(command.session, { t: "left", reason: "kicked" });
          // Unconditional detach — whichever socket they hold, they are out.
          runtime.detach(command.session);
          this.registry.displace(command.session);
        }
        // Approval is the moment a waiting socket becomes a member's
        // socket. Without this the membership exists and the person never
        // hears about it.
        if (command.t === "approve") this.admit(command.session, runtime.code);
        if (command.t === "deny") {
          const waiting = this.awaiting.get(command.session);
          waiting?.peer.connection.send({ t: "left", reason: "denied" });
          this.awaiting.delete(command.session);
        }
        runtime.broadcastRoom();
        if (command.t === "enterGame") runtime.sendCurrentFrame(session);
        return;
      }
    }
  }

  /**
   * Guarded for the same reason as `onMessage`, and with less recourse: a
   * socket closing is not a request anybody is waiting on an answer to, so
   * a throw here would be a crash with no user-visible cause at all.
   */
  onClose(peer: Peer): void {
    if (!peer.session) return;
    try {
      // Only if this socket is the one holding the request. `detach`
      // below takes the same care and for the same reason: two tabs under
      // one identity means the second overwrites the first's entry, and
      // deleting unconditionally here let a closing tab wipe the live
      // tab's place in the queue. The leader's approval then found
      // nothing waiting and the person sat on the waiting screen forever,
      // a member of a room that never told them so.
      const waiting = this.awaiting.get(peer.session);
      if (waiting && waiting.peer === peer) this.awaiting.delete(peer.session);

      const runtime = this.registry.roomOf(peer.session);
      runtime?.detach(peer.session, peer.connection);
    } catch (error) {
      log.error("close handler threw", {
        session: peer.session,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /**
   * Connects somebody the leader has just approved.
   *
   * Silently does nothing if they have gone, and that is correct rather
   * than merely tolerable: the membership is already recorded, so when they
   * come back their `hello` finds the room and lets them straight in. The
   * spec's "approved after the requester disconnected" case needs no
   * special handling anywhere — it falls out of admitting the identity
   * rather than the socket.
   */
  /**
   * Takes a peer out of whatever room it is currently in, if any.
   *
   * One person is in one room. Nothing downstream — not the registry's
   * `located` map, not a seat reservation, not the roster — is built to
   * represent somebody in two, and the failure mode if they are is quiet:
   * two rooms both broadcasting at one socket, each overwriting the
   * other's view of where its owner is.
   */
  private leaveCurrentRoom(peer: Peer, session: SessionId): void {
    // An unanswered knock counts as being somewhere, and used not to.
    // `roomOf` is null for a pending requester — they are deliberately
    // not in `located` — so knocking on A and then joining B left the
    // request on A standing. A's leader approving it later yanked the
    // person into A while they were a member, possibly seated, in B:
    // exactly the two-rooms-at-once state this function exists to
    // prevent.
    this.withdrawQuietly(session);

    const existing = this.registry.roomOf(session);
    if (!existing) return;
    existing.command(session, { t: "leave" });
    existing.detach(session, peer.connection);
    this.registry.displace(session);
  }

  /** `withdraw` without telling them — they are on their way elsewhere. */
  private withdrawQuietly(session: SessionId): void {
    const waiting = this.awaiting.get(session);
    if (!waiting) return;
    this.awaiting.delete(session);
    this.registry.get(waiting.code)?.command(session, { t: "withdraw" });
  }

  /**
   * Takes back a knock on a private room.
   *
   * Handled before the "are you in a room" check, because a pending
   * requester deliberately is NOT — they are parked in `awaiting`, which
   * is the whole reason this needs its own path.
   *
   * Without it, "Never mind" only navigated: the request stayed on the
   * leader's list and in `awaiting`, so approving it later pulled the
   * person into a room they had explicitly declined — and, if they had
   * joined another room meanwhile, into a second one at the same time.
   */
  private withdraw(peer: Peer, session: SessionId): void {
    if (!this.awaiting.has(session)) return;
    this.withdrawQuietly(session);
    peer.connection.send({ t: "left", reason: "left" });
  }

  /**
   * The tab is leaving the room's page on purpose and about to hang up.
   *
   * Somebody with a seat in a running game keeps it: the close that follows
   * detaches them and a bot plays on until they come back, as it always
   * has. Anybody else — the lobby, a spectator, a knock — goes now, rather
   * than sitting in everybody's roster for `LOBBY_GRACE_MS` looking as
   * though they were still there.
   *
   * Silent, and answered with nothing: the page that sent it is gone.
   */
  private bye(peer: Peer, session: SessionId): void {
    this.withdrawQuietly(session);
    const runtime = this.registry.roomOf(session);
    if (!runtime || holdsSeat(runtime.room, session)) return;
    runtime.command(session, { t: "leave" });
    runtime.detach(session, peer.connection);
    this.registry.displace(session);
  }

  private admit(session: SessionId, code: string): void {
    const waiting = this.awaiting.get(session);
    this.awaiting.delete(session);
    const runtime = this.registry.get(code);
    // Located only once there is something to be located IN. Placing
    // first put a requester who had already gone - or whose room had been
    // reaped out from under them - into `located` pointing at a room they
    // were never attached to, which is the one map the whole
    // "one person is one room" invariant is read from.
    if (!runtime || !waiting) return;
    this.registry.place(session, code);
    runtime.attach(session, waiting.peer.connection);
  }

  /* ---------- handlers ---------- */

  /**
   * Establishes who is speaking, and — if that identity is already in a
   * room — puts them straight back into it.
   *
   * This single path covers every kind of return: a refresh, a dropped
   * connection, an accidental back button. None of them need special
   * handling because none of them are distinguishable from the server's
   * side, and none of them should be.
   */
  private hello(peer: Peer, token: string, protocol: number): void {
    if (protocol !== PROTOCOL_VERSION) {
      // Refused rather than best-effort: a mismatched client will
      // misinterpret frames in ways that look like game bugs.
      this.fail(peer, "protocol-mismatch", `protocol ${PROTOCOL_VERSION} required`);
      peer.connection.close();
      return;
    }

    const session = this.registry.sessionFor(token);

    // A socket may only speak for one identity at a time.
    //
    // Nothing stops a client sending a second `hello` with a different
    // token, and when it did, `peer.session` was simply overwritten — so
    // the room still held the FIRST session against this very socket, and
    // `onClose` later detached the second. The first was never detached,
    // ever, and the consequences were all permanent: it stayed
    // `connected`, so `isSeatLive` stayed true and a bot never took the
    // seat; `connectedCount` never reached zero, so the room was never
    // reaped; and every frame went on being pushed into a closed socket.
    //
    // Detaching the outgoing identity here is the same courtesy
    // `leaveCurrentRoom` does for a peer changing rooms — it keeps "who
    // the room thinks is holding this socket" true, which is the invariant
    // the whole connection-lifecycle suite exists to defend.
    if (peer.session && peer.session !== session) {
      const previous = this.registry.roomOf(peer.session);
      previous?.detach(peer.session, peer.connection);
      // The knock goes too. Dropping only the `awaiting` entry left the
      // request itself sitting on the leader's list, where approving it
      // could never reach anybody - the socket it belonged to now speaks
      // for somebody else.
      this.withdrawQuietly(peer.session);
    }

    peer.session = session;
    peer.token = token;
    const runtime = this.registry.roomOf(session);
    peer.connection.send({
      t: "hello",
      session,
      protocol: PROTOCOL_VERSION,
      inRoom: runtime !== null,
    });

    if (!runtime) return; // A token nobody has seen in a room is simply new.

    log.info("session returned", { room: runtime.code, session });
    this.registry.place(session, runtime.code);
    // `attach` re-marks them connected, re-broadcasts the roster and
    // replays the table's current position — the seat they own is still
    // theirs because nothing ever gave it away.
    runtime.attach(session, peer.connection);
  }

  /**
   * Moves a member to this device, given the room's code and the one-time
   * code they were shown.
   *
   * What changes is who this browser's token IS: from here on it names the
   * member's own identity, so everything that was theirs — seat, hand,
   * place in the roster — is simply this device's, and the usual hello path
   * takes over from there. `attach` supersedes the first device's socket
   * (`superseded`), which is the same screen a second tab gets, with its
   * "Play here instead" to take it back.
   *
   * Whatever this device was doing is dropped first, as a join does it: it
   * may have been sitting in a room of its own.
   */
  private claimCode(peer: Peer, session: SessionId, code: string, pin: string, reqId?: string): void {
    const target = this.registry.claimMoveCode(code, pin);
    const runtime = target ? this.registry.roomOf(target) : null;
    if (!target || !runtime || !peer.token) {
      this.fail(peer, "bad-move-code", errorText("bad-move-code"), reqId);
      return;
    }

    if (target !== session) {
      this.leaveCurrentRoom(peer, session);
      this.registry.rebind(peer.token, target);
      peer.session = target;
    }
    log.info("moved device", { room: runtime.code, session: target });
    peer.connection.send({ t: "hello", session: target, protocol: PROTOCOL_VERSION, inRoom: true });
    this.registry.place(target, runtime.code);
    runtime.attach(target, peer.connection);
  }

  private createRoom(peer: Peer, session: SessionId, name: string, reqId?: string): void {
    this.leaveCurrentRoom(peer, session);

    const runtime = this.registry.create(session, name.trim().slice(0, 20) || "Player");
    this.registry.place(session, runtime.code);
    runtime.attach(session, peer.connection);
    void reqId;
  }

  private joinRoom(
    peer: Peer,
    session: SessionId,
    code: string,
    name: string,
    reqId?: string,
  ): void {
    const runtime = this.registry.get(code);
    if (!runtime) {
      this.fail(peer, "no-such-room", "no room with that code", reqId);
      return;
    }

    // Checked before joining, not after: a client that skips the UI and
    // sends `joinRoom` while already seated somewhere would otherwise be a
    // member of two rooms at once, holding a seat in each.
    //
    // But only once the join is known to work. Leaving first and THEN being
    // refused — a full room, a name already taken there — left somebody in
    // no room at all while their screen still showed the one they had been
    // in, every button on it answering "you are not in a room". A refused
    // join leaves them where they were, like a code with no room behind it.
    if (this.registry.roomOf(session) !== runtime) {
      const refused = runtime.joinRefusal(session, name);
      if (refused) {
        this.fail(peer, refused, errorText(refused), reqId);
        return;
      }
      this.leaveCurrentRoom(peer, session);
    }

    const result = runtime.command(session, { t: "join", name });
    if (!result.ok) {
      this.fail(peer, result.error, errorText(result.error), reqId);
      return;
    }

    // A private room queues the request instead of admitting them, so they
    // are told to wait rather than being handed a roster they are not in.
    if (runtime.room.pending[session]) {
      this.awaiting.set(session, { peer, code: runtime.code });
      peer.connection.send({ t: "pending", code: runtime.code });
      runtime.broadcastRoom();
      return;
    }

    this.registry.place(session, runtime.code);
    runtime.attach(session, peer.connection);
  }

  /* ---------- plumbing ---------- */

  private rateLimited(peer: Peer): boolean {
    const now = this.now();
    if (now - peer.windowStartedAt > RATE_WINDOW_MS) {
      peer.windowStartedAt = now;
      peer.countInWindow = 0;
    }
    peer.countInWindow += 1;
    return peer.countInWindow > MAX_MESSAGES_PER_WINDOW;
  }

  /** `move` names the numbered move refused, if this was one (`MoveTag`). */
  private fail(peer: Peer, code: ServerErrorCode, message: string, reqId?: string, move?: MoveTag): void {
    peer.connection.send({ t: "error", code, message, reqId, ...(move ? { move } : {}) });
  }
}

/** A numbered move's tag, for its answer — refused or not. See `MoveTag`. */
function tagOf(message: ClientMessage): MoveTag | undefined {
  return message.t === "action" && message.n !== undefined && message.epoch !== undefined
    ? { epoch: message.epoch, n: message.n }
    : undefined;
}

/**
 * Maps the remaining wire messages onto room commands.
 *
 * A near-identity mapping, and kept explicit anyway: the two vocabularies
 * are allowed to diverge (the wire has `leaveRoom`, the machine has
 * `leave`; the machine has `setConnected`, which no client may ever send)
 * and a blanket cast would quietly hand clients the ones they should not
 * have.
 */
function toCommand(message: ClientMessage): RoomCommand | null {
  switch (message.t) {
    case "rename":
      return { t: "rename", name: message.name };
    case "promote":
      return { t: "promote", session: message.session };
    case "kick":
      return { t: "kick", session: message.session };
    case "approve":
      return { t: "approve", session: message.session };
    case "deny":
      return { t: "deny", session: message.session };
    case "setPrivacy":
      return { t: "setPrivacy", privacy: message.privacy };
    case "selectGame":
      // The parser lets any string through as a game id because the list
      // of games lives in the registry, not the wire format. This is where
      // it actually gets checked.
      return isGameId(message.gameId)
        ? {
            t: "selectGame",
            gameId: message.gameId,
            settings: message.settings,
            seats: message.seats,
            difficulty: message.difficulty,
          }
        : null;
    case "arrangeSeats":
      return { t: "arrangeSeats", plan: message.plan };
    case "shuffleSeats":
      return { t: "shuffleSeats" };
    case "startGame":
      return { t: "startGame" };
    case "enterGame":
      return { t: "enterGame", as: message.as };
    case "exitGame":
      return { t: "exitGame" };
    case "endGame":
      return { t: "endGame" };
    case "setTurnTimer":
      return { t: "setTurnTimer", on: message.on, seconds: message.seconds };
    case "setProfanityFilter":
      return { t: "setProfanityFilter", on: message.on };
    case "setScreen":
      return { t: "setScreen", on: message.on };
    case "resume":
      return { t: "resume" };
    default:
      return null;
  }
}
