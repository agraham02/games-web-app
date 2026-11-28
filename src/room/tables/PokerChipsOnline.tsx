"use client";

/**
 * Poker Chips, in a room: your phone is your chips.
 *
 * The screen is `ChipsScreen`; this is where it meets the room. It reads the
 * server's frame directly — no `useOnlineRuntime`, because there is nothing
 * to animate — and sends moves, the leader's table moves (`admin`, `undo`)
 * and the next deal. Somebody watching on a big screen (a TV, a tablet
 * propped on the table) gets the table view.
 *
 * Every move but undo shows at once (`predictChips`): the position is
 * worked out here by the game's own rules and drawn until the server's
 * answer replaces it. A bet is numbered (`MoveTag`), and stops being guessed
 * the moment a frame says the server has dealt with it, so a second tap made
 * on the guess (checking the next street straight away) is never shown
 * twice or lost.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { SeatId } from "@/engine/types";
import type { ChipsAction, ChipsAdminAction, ChipsState } from "@/games/pokerchips/types";
import type { FrameView } from "@/session/protocol";
import {
  SettingsSheet,
  SOUND_SETTING,
  VIBRATION_SETTING,
  useGameSettings,
  type GameSetting,
} from "@/table/gameSettings";
import { useTableSounds } from "@/table/tableSounds";
import { useYourTurnCue } from "@/table/yourTurn";
import { announce } from "@/ui/disclosure";
import { ChipsScreen } from "@/ui/pokerchips/ChipsScreen";
import { predictChips, type ChipsMove } from "@/ui/pokerchips/predictChips";
import { Button } from "@/ui/primitives/Button";
import { useMediaQuery } from "@/ui/useMediaQuery";
import { useWakeLock } from "@/ui/useWakeLock";
import { ChipsTally } from "../ChipsTally";
import { SettleUp } from "../SettleUp";
import type { OnlineTableProps } from "../tables";
import { nextReqId, type RoomApi } from "../useRoom";
import { TableMenu } from "./TableMenu";

/** The shared switches, saying what they do at THIS table: there is no slam
 * here, only the nudge when it is your turn. */
const SETTINGS: readonly GameSetting[] = [
  { ...SOUND_SETTING, description: "A chime when it is your turn." },
  { ...VIBRATION_SETTING, description: "A buzz when it is your turn, on phones that support it." },
];

/** Big enough to be read across a table: a TV, a laptop or a tablet. */
const TABLE_SCREEN = "(min-width: 900px) and (min-height: 480px)";

export function PokerChipsOnline({ api, room, frame, corner }: OnlineTableProps) {
  const me = frame.seat;
  const guessed = useGuesses(api, frame);
  const state = guessed.state;
  const away = useMemo(() => new Set(frame.botSeats), [frame.botSeats]);
  const runsTable = room.youMayContinue;
  const leaderName = room.members.find((m) => m.isLeader)?.name ?? "the leader";
  // Nobody here is a bot: a seat somebody left is empty, and says so.
  const name = (seat: SeatId) =>
    seat === me ? "You" : (frame.seatNames[seat] ?? `Seat ${seat + 1} (empty)`);

  const [prefs, setPref] = useGameSettings("pokerchips", SETTINGS);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const bigScreen = useMediaQuery(TABLE_SCREEN);

  const yourTurn = me !== null && frame.currentSeat === me && !state.paused;
  useTableSounds({ sound: prefs.sound !== false });
  useYourTurnCue({ yourTurn, vibration: prefs.vibration !== false });
  useWakeLock(true);

  useAnnouncements(frame, me);


  return (
    // The table's colours for its sheets too, which are drawn beside it.
    <div data-game="pokerchips" className="contents">
      <ChipsScreen
        state={state}
        position={state}
        now={frame.serverNow ?? 0}
        seat={me}
        wide={me === null && bigScreen}
        name={name}
        away={away}
        runsTable={runsTable}
        leaderName={leaderName}
        canUndo={frame.canUndo === true}
        onAction={(action) => (me === null ? undefined : guessed.act(me, action))}
        onAdmin={guessed.admin}
        onUndo={() => api.send({ t: "undo" })}
        onDeal={guessed.deal}
        onSettings={() => setSettingsOpen(true)}
        corner={corner}
        gameOver={
          frame.isOver ? (
            <div className="flex max-h-[60svh] flex-col items-center gap-4 overflow-y-auto py-2">
              <p className="text-lg font-bold text-brass-200">
                {state.winner !== null
                  ? `${name(state.winner)} ${state.winner === me ? "win" : "wins"} every chip`
                  : "Game over"}
              </p>
              {room.tally ? <ChipsTally tally={room.tally} you={room.you} /> : null}
              {room.settlement ? <SettleUp settlement={room.settlement} you={room.you} /> : null}
              {/* This table does not end by itself when people step away
                  (it holds their chips), so the winner's panel ends it. */}
              {room.youAreLeader ? (
                <Button tone="primary" className="w-full shrink-0" onClick={api.endGame}>
                  Back to the lobby
                </Button>
              ) : null}
            </div>
          ) : null
        }
      />

      <SettingsSheet
        open={settingsOpen}
        onClose={() => setSettingsOpen(false)}
        settings={SETTINGS}
        values={prefs}
        onChange={setPref}
        actions={
          <TableMenu
            code={room.code}
            spectator={me === null}
            leader={room.youAreLeader}
            onStepAway={api.exitGame}
            onEndGame={api.endGame}
            onCloseRoom={api.closeRoom}
            moveCode={api.moveCode}
            onMoveCode={api.requestMoveCode}
            seatNote="Your seat and chips are kept. Nobody plays for you: the table waits, and the leader can check or fold for you."
          />
        }
      />
    </div>
  );
}

/**
 * The table's news as toasts: each move, said once. Taken from the frame's
 * own `announce` events, so the words are the game's.
 */
function useAnnouncements(frame: FrameView, me: SeatId | null) {
  const seen = useRef<number | null>(null);
  useEffect(() => {
    const prev = seen.current;
    seen.current = frame.seq;
    // The first frame is a position, not news: a reconnect must not replay it.
    if (prev === null || prev >= frame.seq) return;
    for (const e of frame.events) {
      if (e.t !== "announce") continue;
      const mine = e.actor !== undefined && e.actor === me;
      const who = e.actor === undefined ? "" : mine ? "You " : `${frame.seatNames[e.actor] ?? "Someone"} `;
      const text = mine && e.selfText ? e.selfText : e.text;
      announce(`${who}${text}`, mine ? (e.selfTone ?? e.tone) : e.tone);
    }
  }, [frame, me]);
}

interface Guess {
  move: ChipsMove;
  /** A bet's number (`MoveTag.n`): answered once a frame has handled it. */
  n?: number;
  /** Anything else: answered by the next position, or refused by id. */
  seq: number;
  reqId?: string;
}

function newEpoch(): string {
  return typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID().slice(0, 8)
    : Date.now().toString(36);
}

/**
 * This phone's moves the server has not answered yet, drawn over the
 * newest position — see the file's doc.
 */
function useGuesses(api: RoomApi, frame: FrameView) {
  const [epoch] = useState(newEpoch);
  const count = useRef(0);
  const [guesses, setGuesses] = useState<Guess[]>([]);
  // The server's clock now, for a guess that reads it (the blind timer):
  // the frame's own time, plus how long ago it came.
  const arrived = useRef(0);
  useEffect(() => {
    arrived.current = Date.now();
  }, [frame.seq]);
  const serverNow = () => (frame.serverNow ?? 0) + (Date.now() - arrived.current);

  const refused = api.refusedMove;
  const answered = useCallback(
    (g: Guess) =>
      g.n !== undefined
        ? (frame.handled?.epoch === epoch && frame.handled.n >= g.n) ||
          (refused?.move.epoch === epoch && refused.move.n === g.n)
        : frame.seq > g.seq || (g.reqId !== undefined && g.reqId === api.refusedReq),
    [frame, epoch, refused, api.refusedReq],
  );

  // Answered guesses go. Worked out the same way for drawing (below), so
  // the frame that answers one is never drawn with it on top.
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setGuesses((list) => (list.some(answered) ? list.filter((g) => !answered(g)) : list));
  }, [answered]);

  const base = frame.state as ChipsState;
  const state = useMemo(() => {
    let s = base;
    for (const g of guesses) {
      if (answered(g)) continue;
      // A guess that no longer fits (somebody else moved first) is left to
      // the server, which will say what became of it.
      s = predictChips(s, g.move, frame.serverNow ?? 0) ?? s;
    }
    return s;
  }, [base, guesses, answered, frame.serverNow]);

  const guess = (g: Guess) => setGuesses((list) => [...list, g]);

  const act = (seat: number, action: ChipsAction) => {
    const n = ++count.current;
    if (predictChips(state, { t: "action", seat, action }, serverNow())) {
      guess({ move: { t: "action", seat, action }, n, seq: frame.seq });
    }
    api.send({ t: "action", action, n, epoch });
  };
  const admin = (action: ChipsAdminAction) => {
    const reqId = nextReqId();
    if (predictChips(state, { t: "admin", action }, serverNow())) {
      guess({ move: { t: "admin", action }, seq: frame.seq, reqId });
    }
    api.send({ t: "admin", action, reqId });
  };
  const deal = () => {
    const reqId = nextReqId();
    if (predictChips(state, { t: "deal" }, serverNow())) guess({ move: { t: "deal" }, seq: frame.seq, reqId });
    api.send({ t: "nextRound", reqId });
  };
  return { state, act, admin, deal };
}
