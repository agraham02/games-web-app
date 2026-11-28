/**
 * The lobby after your own change, shown before the server has answered.
 *
 * The same idea as `session/predict.ts` for moves, and the same reason it
 * can be exact: the room is a pure state machine (`session/room.ts`), and a
 * member's view of the lobby holds everything a lobby command reads. So the
 * page rebuilds the room from what it was shown (`roomFromView`), runs the
 * command through the server's own `applyCommand`, and draws the result
 * with the server's own `roomViewOf`. A command the room would refuse is not
 * predicted: the refusal comes back and is said, and nothing moved.
 *
 * What is not predicted waits for the server, as before:
 *  - anything random (`shuffleSeats`) or dealt (`startGame`);
 *  - anything while a game runs, whose seats a view does not fully carry —
 *    except stepping away from the table, which only ever means the lobby;
 *  - entering a game, which needs the table's position from the server.
 *
 * `useRoom` keeps each prediction until the server answers that request
 * (`ack`, or an `error` with its `reqId`), re-applying it on top of every
 * room that arrives meanwhile, so somebody else's change does not wipe
 * yours off the screen for the moment before the server gets to it.
 *
 * `predictRoom.test.ts` holds this to the truth: through the real router,
 * every prediction must equal the room the server then sends.
 */

import type { ClientMessage, GameChoice, RoomView } from "@/session/protocol";
import { applyCommand, createRoom, type RoomCommand } from "@/session/room";
import { roomFromView, roomViewOf, toCommand, extrasOfView } from "@/session/roomView";

/** Lobby commands whose result the page can work out for itself. */
const PREDICTED = new Set<RoomCommand["t"]>([
  "rename",
  "promote",
  "kick",
  "approve",
  "deny",
  "setPrivacy",
  "selectGame",
  "arrangeSeats",
  "setTurnTimer",
  "setProfanityFilter",
  "setScreen",
]);

/** The room `view` would become once `message` is taken, or null to wait. */
export function predictRoom(view: RoomView, message: ClientMessage): RoomView | null {
  if (message.t === "exitGame") {
    // Back to the lobby. The seat stays theirs (a bot plays it), so nothing
    // else about the room changes.
    if (!view.inGame) return null;
    return {
      ...view,
      inGame: false,
      // Dealing the next round is for somebody at the table.
      youMayContinue: false,
      members: view.members.map((m) => (m.session === view.you ? { ...m, spectating: false } : m)),
    };
  }
  const command = toCommand(message);
  if (!command || !PREDICTED.has(command.t)) return null;
  const room = roomFromView(view);
  if (!room) return null;
  const result = applyCommand(room, command, { actor: view.you, now: Date.now() });
  if (!result.ok) return null;
  const extras = extrasOfView(view);
  if (command.t === "approve") {
    // They knocked from a page that is still open, and the server attaches
    // it the moment they are let in.
    const before = extras.connectedOf;
    extras.connectedOf = (m) => (m.session === command.session ? true : before(m));
  }
  return roomViewOf(result.room, view.you, extras);
}

/**
 * The lobby of a room this page is making, as the server will send it:
 * `code` is the one the page asked for, `you` this page's own id (or a
 * stand-in before the server has said it).
 */
export function predictCreatedRoom(opts: {
  code: string;
  you: string;
  name: string;
  game?: GameChoice;
}): RoomView {
  // Named as `Router.createRoom` names it.
  const name = opts.name.trim().slice(0, 20) || "Player";
  let room = createRoom({ code: opts.code, leader: opts.you, leaderName: name, now: 0 });
  if (opts.game) {
    const set = applyCommand(room, { t: "selectGame", ...opts.game }, { actor: opts.you, now: 0 });
    if (set.ok) room = set.room;
  }
  return roomViewOf(room, opts.you, {
    photoOf: () => null,
    weakOf: () => false,
    connectedOf: () => true,
    chatModeOf: () => "open",
    settlement: null,
    tally: null,
  });
}
