// @vitest-environment node

/**
 * `predictRoom` held to the truth: through the real router, the lobby a page
 * predicts for its own request must be exactly the room the server then
 * sends it. A prediction that drifts would show a change and then take it
 * back, which is worse than waiting.
 */

import { beforeEach, describe, expect, it } from "vitest";
import { TestClock } from "@/session/clock";
import { PROTOCOL_VERSION, type ClientMessage, type RoomView, type ServerMessage } from "@/session/protocol";
import { RoomRegistry } from "@/server/RoomRegistry";
import type { Connection } from "@/server/RoomRuntime";
import { makePeer, Router, type Peer } from "@/server/router";
import { predictCreatedRoom, predictRoom } from "./predictRoom";

class FakeConnection implements Connection {
  readonly sent: ServerMessage[] = [];
  send(message: ServerMessage): void {
    this.sent.push(message);
  }
  close(): void {}
  bufferedAmount(): number {
    return 0;
  }
  room(): RoomView {
    const last = [...this.sent].reverse().find((m) => m.t === "room");
    if (!last || last.t !== "room") throw new Error("no room yet");
    return last.room;
  }
}

describe("predictRoom", () => {
  let clock: TestClock;
  let router: Router;

  beforeEach(() => {
    clock = new TestClock();
    router = new Router(new RoomRegistry({ clock, seed: 7 }), () => clock.now());
  });

  function person(token: string) {
    const conn = new FakeConnection();
    const peer: Peer = makePeer(conn, clock.now());
    router.onMessage(peer, JSON.stringify({ t: "hello", token, protocol: PROTOCOL_VERSION }));
    const hello = conn.sent.find((m) => m.t === "hello");
    return { peer, conn, session: hello && hello.t === "hello" ? hello.session : "" };
  }
  type Person = ReturnType<typeof person>;

  const say = (who: Person, message: ClientMessage) => router.onMessage(who.peer, JSON.stringify(message));

  /** Sends `message` as `who`, checking the page's guess against the answer. */
  function predicted(who: Person, message: ClientMessage) {
    const before = who.conn.room();
    const guess = predictRoom(before, message);
    expect(guess, `${message.t} should be predicted`).not.toBeNull();
    say(who, message);
    expect(who.conn.room()).toEqual(guess);
  }

  /** A room of three, Ada leading, set up for `gameId`. */
  function threeInRoom(gameId = "spades", seats = 4) {
    const ada = person("ada");
    say(ada, {
      t: "createRoom",
      name: "Ada",
      code: "WXYZ",
      game: { gameId: gameId as never, settings: {}, seats, difficulty: "steady" },
    });
    const bo = person("bo");
    say(bo, { t: "joinRoom", code: "WXYZ", name: "Bo" });
    const cy = person("cy");
    say(cy, { t: "joinRoom", code: "WXYZ", name: "Cy" });
    return { ada, bo, cy };
  }

  it("draws a room being made exactly as the server first sends it", () => {
    const ada = person("ada");
    const game = { gameId: "rummy" as const, settings: { target: 500 }, seats: 3, difficulty: "sharp" as const };
    const guess = predictCreatedRoom({ code: "QRST", you: ada.session, name: "  Ada  ", game });
    say(ada, { t: "createRoom", name: "  Ada  ", code: "QRST", game });
    expect(ada.conn.room()).toEqual(guess);
  });

  it("matches the server for every lobby setting the leader changes", () => {
    const { ada } = threeInRoom();
    predicted(ada, { t: "setPrivacy", privacy: "private" });
    predicted(ada, { t: "setPrivacy", privacy: "public" });
    predicted(ada, { t: "setTurnTimer", on: true, seconds: 45 });
    predicted(ada, { t: "setTurnTimer", on: false });
    predicted(ada, { t: "setProfanityFilter", on: false });
    predicted(ada, { t: "selectGame", gameId: "spades", settings: { target: 300 }, seats: 4, difficulty: "sharp" });
    // Fewer seats than people: somebody waits to watch.
    predicted(ada, { t: "selectGame", gameId: "rummy", settings: {}, seats: 2, difficulty: "casual" });
    predicted(ada, { t: "selectGame", gameId: "dominoes", settings: {}, seats: 4, difficulty: "steady" });
    // A humans-only game: everybody here sits down, and nobody else.
    predicted(ada, { t: "selectGame", gameId: "pokerchips", settings: {}, seats: 0, difficulty: "steady" });
  });

  it("matches the server for seating, names and table screens", () => {
    const { ada, bo, cy } = threeInRoom();
    const plan = ada.conn.room().seatPlan;
    predicted(ada, { t: "arrangeSeats", plan: [null, plan[2]!, plan[0]!, plan[1]!] });
    predicted(bo, { t: "rename", name: "Bobby" });
    predicted(ada, { t: "selectGame", gameId: "pokerchips", settings: {}, seats: 0, difficulty: "steady" });
    predicted(cy, { t: "setScreen", on: true });
    predicted(cy, { t: "setScreen", on: false });
  });

  it("matches the server for letting people in, and turning them away", () => {
    const { ada } = threeInRoom();
    predicted(ada, { t: "setPrivacy", privacy: "private" });
    const dee = person("dee");
    say(dee, { t: "joinRoom", code: "WXYZ", name: "Dee" });
    const eve = person("eve");
    say(eve, { t: "joinRoom", code: "WXYZ", name: "Eve" });
    predicted(ada, { t: "approve", session: dee.session });
    predicted(ada, { t: "deny", session: eve.session });
  });

  it("matches the server for handing over the lead and removing somebody", () => {
    const { ada, bo, cy } = threeInRoom();
    predicted(ada, { t: "promote", session: bo.session });
    predicted(bo, { t: "kick", session: cy.session });
  });

  it("matches the server for stepping away from a running table", () => {
    const { ada, bo } = threeInRoom();
    say(ada, { t: "startGame" });
    predicted(bo, { t: "exitGame" });
    predicted(ada, { t: "exitGame" });
  });

  it("predicts nothing the room would refuse, or that it decides by chance", () => {
    const { bo } = threeInRoom();
    const view = bo.conn.room();
    // Not the leader.
    expect(predictRoom(view, { t: "setPrivacy", privacy: "private" })).toBeNull();
    // Random, or dealt by the server.
    expect(predictRoom(view, { t: "shuffleSeats" })).toBeNull();
    expect(predictRoom(view, { t: "startGame" })).toBeNull();
  });
});
