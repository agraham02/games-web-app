/**
 * The room as one member is shown it, and the way back.
 *
 * `roomViewOf` is what the server sends (`RoomRuntime.viewFor` is it plus
 * the parts only a running server knows: photos, slow links, a dropped
 * phone's grace). It lives here, beside the room's state machine, so that a
 * phone can work out the lobby it is about to be sent exactly as the server
 * will — see `predictRoom.ts`.
 *
 * `roomFromView` goes the other way, for the lobby only: a member's view
 * holds everything a lobby command reads (who is here and in what order,
 * the plan, the game and its settings), so the room rebuilt from it gives
 * the same answer to `applyCommand` as the real one.
 */

import type { ChatMode } from "./chat";
import type { ClientMessage, MemberView, RoomView, SettlementView, TallyView } from "./protocol";
import { isGameId } from "./registry";
import {
  isIdle,
  isTableScreen,
  lobbySeats,
  mayContinueRound,
  openSeats,
  orderedMembers,
  seatingOrder,
  seatingPlan,
  seatOf,
  teamOfSeat,
  type Member,
  type Room,
  type RoomCommand,
  type SessionId,
} from "./room";

/** What a view says that the room itself does not hold. */
export interface ViewExtras {
  photoOf: (session: SessionId) => string | null;
  weakOf: (session: SessionId) => boolean;
  /** Connected, or inside the grace a dropped phone is given. */
  connectedOf: (member: Member) => boolean;
  chatModeOf: (session: SessionId) => ChatMode;
  settlement: SettlementView | null;
  tally: TallyView | null;
}

/**
 * The room as one member is allowed to see it.
 *
 * `pending` is the field that matters: it carries the names of people
 * knocking on a private room, and only the leader — the one person who
 * can act on them — is shown the list.
 */
export function roomViewOf(room: Room, session: SessionId, extras: ViewExtras): RoomView {
  const isLeader = room.leader === session;
  const game = room.game;

  // In seating order: the roster IS the seating plan (`seatingPlan`), and
  // the table screens, who have no place in it, come after.
  const plan = seatingPlan(room);
  const screens = orderedMembers(room).filter((m) => isTableScreen(room, m.session));
  const members: MemberView[] = [...seatingOrder(room), ...screens].map((m) => {
    const seat = seatOf(room, m.session);
    return {
      session: m.session,
      name: m.name,
      connected: extras.connectedOf(m),
      photo: extras.photoOf(m.session),
      idle: isIdle(room, m.session),
      weak: extras.weakOf(m.session),
      seat,
      spectating: Boolean(game?.present.includes(m.session)) && seat === null,
      // The seat decides the side: the one they hold in a running game,
      // or the one the plan gives them for the next.
      team: teamOfSeat(room, game ? (seat ?? -1) : plan.indexOf(m.session)),
      isLeader: room.leader === m.session,
      screen: isTableScreen(room, m.session),
    };
  });

  return {
    code: room.code,
    privacy: room.privacy,
    you: session,
    youAreLeader: isLeader,
    members,
    seatPlan: plan,
    arranged: room.seatPlan ?? null,
    pending: isLeader ? Object.values(room.pending).map((p) => ({ session: p.session, name: p.name })) : [],
    gameId: room.gameId,
    settings: room.settings,
    seats: lobbySeats(room),
    difficulty: room.difficulty,
    gameRunning: game !== null,
    openSeats: openSeats(room),
    inGame: Boolean(game?.present.includes(session)),
    youMayContinue: mayContinueRound(room, session),
    settlement: extras.settlement,
    tally: extras.tally,
    chat: extras.chatModeOf(session),
    turnTimer: room.turnTimer,
    profanityFilter: room.profanityFilter,
  };
}

/**
 * The lobby a view describes, as a room — or null while a game is running,
 * whose seats and presence a view does not fully carry.
 *
 * Members keep the view's order as their join order. That is the seating
 * order rather than the order people came in, and the two only differ in
 * who would inherit leadership if the leader left: no lobby command this
 * is used for reads it.
 */
export function roomFromView(view: RoomView): Room | null {
  if (view.gameRunning) return null;
  const members: Record<SessionId, Member> = {};
  view.members.forEach((m, i) => {
    members[m.session] = {
      session: m.session,
      name: m.name,
      connected: m.connected,
      joinedAt: i,
      ...(m.screen ? { screen: true } : {}),
    };
  });
  const leader = view.members.find((m) => m.isLeader)?.session ?? view.you;
  return {
    code: view.code,
    createdAt: 0,
    privacy: view.privacy,
    leader,
    members,
    pending: Object.fromEntries(view.pending.map((p) => [p.session, { ...p, requestedAt: 0 }])),
    gameId: view.gameId,
    settings: view.settings,
    seats: view.seats,
    difficulty: view.difficulty,
    game: null,
    ...(view.arranged ? { seatPlan: view.arranged } : {}),
    turnTimer: view.turnTimer,
    profanityFilter: view.profanityFilter,
  };
}

/** The extras a view already carries, to rebuild a view after a command. */
export function extrasOfView(view: RoomView): ViewExtras {
  const bySession = new Map(view.members.map((m) => [m.session, m]));
  return {
    photoOf: (s) => bySession.get(s)?.photo ?? null,
    weakOf: (s) => bySession.get(s)?.weak ?? false,
    connectedOf: (m) => m.connected,
    chatModeOf: () => view.chat,
    settlement: view.settlement,
    tally: view.tally,
  };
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
export function toCommand(message: ClientMessage): RoomCommand | null {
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
