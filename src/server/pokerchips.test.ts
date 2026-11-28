// @vitest-environment node

/**
 * Poker Chips through the real server, in process: the paths that exist
 * only for a humans-only game with a leader — who may award a pot, who may
 * undo, who may act for whom, and that a dropped player's turn WAITS.
 */

import { beforeEach, describe, expect, it } from "vitest";
import { TestClock } from "@/session/clock";
import { PROTOCOL_VERSION, type FrameView, type ServerMessage } from "@/session/protocol";
import type { ChipsAction, ChipsState } from "@/games/pokerchips/types";
import { predictChips, type ChipsMove } from "@/ui/pokerchips/predictChips";
import { ABSENT_TABLE_TTL_MS, EMPTY_ROOM_TTL_MS, RoomRegistry } from "./RoomRegistry";
import type { Connection } from "./RoomRuntime";
import { makePeer, Router, type Peer } from "./router";

class FakeConnection implements Connection {
  readonly sent: ServerMessage[] = [];
  send(message: ServerMessage): void {
    this.sent.push(message);
  }
  close(): void {}
  bufferedAmount(): number {
    return 0;
  }
  last<T extends ServerMessage["t"]>(t: T): Extract<ServerMessage, { t: T }> | undefined {
    return [...this.sent].reverse().find((m) => m.t === t) as Extract<ServerMessage, { t: T }> | undefined;
  }
}

describe("Poker Chips in a room", () => {
  let clock: TestClock;
  let registry: RoomRegistry;
  let router: Router;

  beforeEach(() => {
    clock = new TestClock();
    registry = new RoomRegistry({ clock, seed: 4242 });
    router = new Router(registry, () => clock.now());
  });

  function peerFor(token: string): { peer: Peer; conn: FakeConnection } {
    const conn = new FakeConnection();
    const peer = makePeer(conn, clock.now());
    router.onMessage(peer, JSON.stringify({ t: "hello", token, protocol: PROTOCOL_VERSION }));
    return { peer, conn };
  }
  const send = (peer: Peer, message: unknown) => router.onMessage(peer, JSON.stringify(message));

  /** Ada (leader), Bo and Cy at a three-handed table. */
  function table(settings: Record<string, unknown> = {}) {
    const ada = peerFor("ada");
    send(ada.peer, { t: "createRoom", name: "Ada" });
    const code = ada.conn.last("room")!.room.code;
    // Alone in the room: one row, never a bot beside them.
    send(ada.peer, { t: "selectGame", gameId: "pokerchips", settings, seats: 6, difficulty: "steady" });
    expect(ada.conn.last("room")!.room.seatPlan).toEqual([registry.sessionFor("ada")]);
    const bo = peerFor("bo");
    send(bo.peer, { t: "joinRoom", code, name: "Bo" });
    const cy = peerFor("cy");
    send(cy.peer, { t: "joinRoom", code, name: "Cy" });
    // The lobby lays out exactly the people here, with no bot rows.
    send(ada.peer, { t: "selectGame", gameId: "pokerchips", settings, seats: 6, difficulty: "steady" });
    expect(ada.conn.last("room")!.room.seats).toBe(3);
    send(ada.peer, { t: "startGame" });
    const people = { ada, bo, cy };
    const frameOf = (p: { conn: FakeConnection }) => p.conn.last("frame")!.frame as FrameView;
    const stateOf = (p: { conn: FakeConnection }) => frameOf(p).state as ChipsState;
    /** The person whose turn it is. */
    const onTurn = () => {
      const seat = frameOf(ada).currentSeat;
      return Object.values(people).find((p) => frameOf(p).seat === seat)!;
    };
    return { ...people, code, frameOf, stateOf, onTurn };
  }

  it("seats everyone here and nobody else", () => {
    const t = table();
    const f = t.frameOf(t.ada);
    expect(f.seatNames).toHaveLength(3);
    expect(f.botSeats).toEqual([]);
    expect(new Set([t.frameOf(t.ada).seat, t.frameOf(t.bo).seat, t.frameOf(t.cy).seat]).size).toBe(3);
  });

  it("lets only the leader undo, and undo puts the position back", () => {
    const t = table();
    const before = t.stateOf(t.ada);
    const mover = t.onTurn();
    send(mover.peer, { t: "action", action: { t: "fold" } });
    expect(t.stateOf(t.ada).log.length).toBeGreaterThan(before.log.length);
    expect(t.frameOf(t.ada).canUndo).toBe(true);

    send(t.bo.peer, { t: "undo" });
    expect(t.bo.conn.last("error")?.code).toBe("move-refused");
    send(t.ada.peer, { t: "undo" });
    expect(t.stateOf(t.ada)).toEqual(before);
    // And the whole table is told.
    expect(t.frameOf(t.bo).events).toContainEqual(
      expect.objectContaining({ t: "announce", text: "The last move was undone" }),
    );
  });

  it("waits for a player who drops on their turn, and lets the leader act for them", () => {
    const t = table();
    let mover = t.onTurn();
    if (mover === t.ada) {
      // Make it somebody else's turn first.
      send(t.ada.peer, { t: "action", action: { t: "call" } });
      mover = t.onTurn();
    }
    const seat = t.frameOf(mover).seat!;
    // The leader may not act for somebody who is right here.
    send(t.ada.peer, { t: "admin", action: { t: "actFor", seat, action: { t: "fold" } } });
    expect(t.ada.conn.last("error")?.code).toBe("move-refused");

    router.onClose(mover.peer);
    // A long wait, and still nothing has moved: no bot takes the seat.
    clock.advance(120_000);
    expect(t.frameOf(t.ada).currentSeat).toBe(seat);
    expect(t.frameOf(t.ada).botSeats).toContain(seat);

    send(t.ada.peer, { t: "admin", action: { t: "actFor", seat, action: { t: "fold" } } });
    expect(t.stateOf(t.ada).folded[seat]).toBe(true);
  });

  it("stops at a showdown until the leader says who won", () => {
    const t = table();
    // Everybody in, then checked down.
    for (let i = 0; i < 3; i++) {
      const p = t.onTurn();
      const legal = t.stateOf(p);
      const toCall = (legal.streetCommitted[t.frameOf(p).seat!] ?? 0) < 10 ? "call" : "check";
      send(p.peer, { t: "action", action: { t: toCall } });
    }
    for (let i = 0; i < 9; i++) send(t.onTurn().peer, { t: "action", action: { t: "check" } });
    const s = t.stateOf(t.ada);
    expect(s.phase).toBe("showdown");

    send(t.bo.peer, { t: "admin", action: { t: "awardPot", pot: 0, winners: [0] } });
    expect(t.bo.conn.last("error")?.code).toBe("move-refused");
    expect(t.stateOf(t.ada).phase).toBe("showdown");

    send(t.ada.peer, { t: "admin", action: { t: "awardPot", pot: 0, winners: [s.pots[0]!.eligible[0]!] } });
    expect(t.stateOf(t.ada).phase).toBe("handOver");
    // And the next hand waits for the leader: no auto-continue.
    clock.advance(120_000);
    expect(t.stateOf(t.ada).phase).toBe("handOver");
    send(t.ada.peer, { t: "nextRound" });
    expect(t.stateOf(t.ada).hand).toBe(2);
  });

  it("keeps the table when every phone drops, and gives it back", () => {
    const t = table();
    const before = t.stateOf(t.ada).stacks;
    for (const p of [t.ada, t.bo, t.cy]) router.onClose(p.peer);
    // Long past the point an ordinary game would have ended and been reaped.
    clock.advance(EMPTY_ROOM_TTL_MS * 10);
    expect(registry.get(t.code)?.room.game).toBeTruthy();
    // The host stays awake for it.
    expect(registry.keepsServerAwake()).toBe(true);

    const back = peerFor("bo");
    const frame = back.conn.last("frame")!.frame as FrameView;
    expect((frame.state as ChipsState).stacks).toEqual(before);
  });

  it("lets the room go once nobody has come back for an hour", () => {
    const t = table();
    for (const p of [t.ada, t.bo, t.cy]) router.onClose(p.peer);
    clock.advance(ABSENT_TABLE_TTL_MS + 1);
    expect(registry.get(t.code)).toBeNull();
    expect(registry.keepsServerAwake()).toBe(false);
  });

  it("carries the server clock, and raises the blinds from it", () => {
    const t = table({ blindMinutes: 10, bigBlind: 10 });
    expect(t.frameOf(t.ada).serverNow).toBe(clock.now());
    clock.advance(11 * 60_000);
    send(t.onTurn().peer, { t: "action", action: { t: "fold" } });
    send(t.onTurn().peer, { t: "action", action: { t: "fold" } });
    send(t.ada.peer, { t: "nextRound" });
    expect(t.stateOf(t.ada).bigBlind).toBe(20);
    expect(t.frameOf(t.ada).serverNow).toBe(clock.now());
  });

  it("sums the night up when the game ends, money or not", () => {
    const t = table();
    const mover = t.onTurn();
    send(mover.peer, { t: "action", action: { t: "fold" } });
    // Mid-hand: the hand is called off, so everybody has what they bought.
    send(t.ada.peer, { t: "endGame" });
    const room = t.ada.conn.last("room")!.room;
    expect(room.settlement).toBeNull();
    expect(room.tally!.rows.map((r) => [r.name, r.bought, r.final]).sort()).toEqual([
      ["Ada", 1000, 1000],
      ["Bo", 1000, 1000],
      ["Cy", 1000, 1000],
    ]);
    // And a new game starts clean.
    send(t.ada.peer, { t: "startGame" });
    expect(t.ada.conn.last("room")!.room.tally).toBeNull();
  });

  it("unsettles a finished game when its last award is undone, and settles it again", () => {
    // No rebuys and two players all in: one award ends the game.
    const ada = peerFor("ada");
    send(ada.peer, { t: "createRoom", name: "Ada" });
    const code = ada.conn.last("room")!.room.code;
    const bo = peerFor("bo");
    send(bo.peer, { t: "joinRoom", code, name: "Bo" });
    const settings = { rebuys: false, buyIn: 2000 };
    send(ada.peer, { t: "selectGame", gameId: "pokerchips", settings, seats: 2, difficulty: "steady" });
    send(ada.peer, { t: "startGame" });
    const frame = () => ada.conn.last("frame")!.frame as FrameView;
    const mover = () => ((bo.conn.last("frame")!.frame as FrameView).seat === frame().currentSeat ? bo : ada);
    send(mover().peer, { t: "action", action: { t: "allIn" } });
    send(mover().peer, { t: "action", action: { t: "call" } });
    const roomNow = () => ada.conn.last("room")!.room;

    send(ada.peer, { t: "admin", action: { t: "awardPot", pot: 0, winners: [0] } });
    expect(frame().isOver).toBe(true);
    expect(roomNow().tally!.rows.map((r) => r.final).sort()).toEqual([0, 2000]);
    const first = roomNow().settlement!.payments[0]!;

    send(ada.peer, { t: "undo" });
    expect(frame().isOver).toBe(false);
    expect(roomNow().tally).toBeNull();
    expect(roomNow().settlement).toBeNull();

    send(ada.peer, { t: "admin", action: { t: "awardPot", pot: 0, winners: [1] } });
    expect(roomNow().settlement!.payments[0]).toMatchObject({ from: first.to, to: first.from });
  });

  it("names a seat that changed hands after both its players", () => {
    const t = table();
    send(t.onTurn().peer, { t: "action", action: { t: "fold" } });
    send(t.onTurn().peer, { t: "action", action: { t: "fold" } });
    send(t.cy.peer, { t: "leaveRoom" });
    const dee = peerFor("dee");
    send(dee.peer, { t: "joinRoom", code: t.code, name: "Dee" });
    send(dee.peer, { t: "enterGame" });
    send(t.ada.peer, { t: "closeRoom" });
    const left = dee.conn.last("left")!;
    const seatRow = left.tally!.rows.find((r) => r.name === "Dee")!;
    expect(seatRow.earlier).toEqual(["Cy"]);
    expect(left.tally!.rows.reduce((n, r) => n + r.final, 0)).toBe(3000);
  });

  describe("a phone's guess at its own move", () => {
    /**
     * Sends `move` as `who` and checks the guess the phone would show
     * (`predictChips`) against the position the server then sends — or that
     * it did not guess at all, when `guessed` is false.
     */
    function guessed(t: ReturnType<typeof table>, who: { peer: Peer; conn: FakeConnection }, move: ChipsMove) {
      const guess = predictChips(t.stateOf(who), move, clock.now());
      expect(guess, `${JSON.stringify(move)} should be guessed`).not.toBeNull();
      const wire =
        move.t === "action"
          ? { t: "action", action: move.action }
          : move.t === "admin"
            ? { t: "admin", action: move.action }
            : { t: "nextRound" };
      send(who.peer, wire);
      expect(t.stateOf(who)).toEqual(guess);
    }

    it("matches the server through bets, a showdown, a deal and a walkover", () => {
      const t = table();
      const act = (action: ChipsAction) => {
        const p = t.onTurn();
        guessed(t, p, { t: "action", seat: t.frameOf(p).seat!, action });
      };
      // Pre-flop: a call, a raise, calls round to it.
      act({ t: "call" });
      act({ t: "raise", to: 40 });
      act({ t: "call" });
      act({ t: "call" });
      // The flop: a bet and a fold, then checks to the river.
      act({ t: "check" });
      act({ t: "bet", to: 30 });
      act({ t: "fold" });
      act({ t: "call" });
      for (let i = 0; i < 4; i++) act({ t: "check" });
      expect(t.stateOf(t.ada).phase).toBe("showdown");

      // The leader's award, and the next deal.
      const eligible = t.stateOf(t.ada).pots[0]!.eligible;
      guessed(t, t.ada, { t: "admin", action: { t: "awardPot", pot: 0, winners: [eligible[0]!] } });
      expect(t.stateOf(t.ada).phase).toBe("handOver");
      guessed(t, t.ada, { t: "deal" });

      // Everybody folds to one player: paid at once, the hand over.
      act({ t: "fold" });
      act({ t: "fold" });
      expect(t.stateOf(t.ada).phase).toBe("handOver");
    });

    it("matches the server for the leader's table moves", () => {
      const t = table({ rebuys: true });
      guessed(t, t.ada, { t: "admin", action: { t: "pause" } });
      guessed(t, t.ada, { t: "admin", action: { t: "resume" } });
      // A hand folded out, then the between-hands moves.
      t.onTurn();
      for (let i = 0; i < 2; i++) {
        const p = t.onTurn();
        guessed(t, p, { t: "action", seat: t.frameOf(p).seat!, action: { t: "fold" } });
      }
      guessed(t, t.ada, { t: "admin", action: { t: "adjustStack", seat: 1, to: 900 } });
      guessed(t, t.ada, { t: "admin", action: { t: "moveButton", seat: 2 } });
      guessed(t, t.ada, { t: "admin", action: { t: "sitOut", seat: 1 } });
      guessed(t, t.ada, { t: "admin", action: { t: "sitIn", seat: 1 } });
      guessed(t, t.ada, { t: "deal" });
    });

    it("leaves alone what it cannot know: the first deal's button, and undo", () => {
      const t = table();
      expect(predictChips({ ...t.stateOf(t.ada), phase: "handOver", hand: 0 }, { t: "deal" }, 0)).toBeNull();
      // A move out of turn is the server's to refuse, not the phone's to show.
      const notOnTurn = [t.ada, t.bo, t.cy].find((p) => p !== t.onTurn())!;
      const seat = t.frameOf(notOnTurn).seat!;
      expect(predictChips(t.stateOf(notOnTurn), { t: "action", seat, action: { t: "fold" } }, 0)).toBeNull();
    });
  });
});
