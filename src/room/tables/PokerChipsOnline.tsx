"use client";

/**
 * Poker Chips, in a room: your phone is your chips.
 *
 * Unlike every other table this is not drawn on the felt (`GameHost`):
 * there are no pieces to place, and a phone held at a real table wants one
 * plain column — the pot and whose turn it is at the top, everybody's
 * stack in the middle, and your own stack and buttons under your thumb.
 * It reads the server's frame directly; nothing here is predicted, because
 * nothing is animated and every move is a number.
 *
 * The leader's moves (awarding pots, undo, the housekeeping in "Table
 * tools") go out as `admin`/`undo` messages, and are enabled by the same
 * `validateAdmin` the server will hold them to.
 */

import { useEffect, useMemo, useRef, useState } from "react";
import { Settings as SettingsIcon, SlidersHorizontal } from "lucide-react";
import type { SeatId } from "@/engine/types";
import {
  amountToCall,
  betLevel,
  betRange,
  positionBadge,
} from "@/games/_shared/holdemBetting";
import { boardHint, logLine, potShowing, stageLabel, undoPreview } from "@/games/pokerchips/describe";
import { dealable, legalActions, potName, validateAdmin } from "@/games/pokerchips/rules";
import type { ChipsAction, ChipsAdminAction, ChipsState } from "@/games/pokerchips/types";
import { GAMES } from "@/session/registry";
import type { ClientMessage, FrameView } from "@/session/protocol";
import {
  SettingsSheet,
  SOUND_SETTING,
  VIBRATION_SETTING,
  useGameSettings,
  type GameSetting,
} from "@/table/gameSettings";
import { useTableSounds } from "@/table/tableSounds";
import { useYourTurnCue } from "@/table/yourTurn";
import { announce, GameToaster, InfoSheet } from "@/ui/disclosure";
import { BetControls } from "@/ui/poker/BetControls";
import { AnimatedNumber } from "@/ui/primitives/AnimatedNumber";
import { Button } from "@/ui/primitives/Button";
import { NumberStepper } from "@/ui/primitives/NumberStepper";
import { useWakeLock } from "@/ui/useWakeLock";
import { SettleUp } from "../SettleUp";
import type { OnlineTableProps } from "../tables";
import { TableMenu } from "./TableMenu";

/** The shared switches, saying what they do at THIS table: there is no slam
 * here, only the nudge when it is your turn. */
const SETTINGS: readonly GameSetting[] = [
  { ...SOUND_SETTING, description: "A chime when it is your turn." },
  { ...VIBRATION_SETTING, description: "A buzz when it is your turn, on phones that support it." },
];

/** A second press inside this long is a double tap, not a second decision. */
const DOUBLE_TAP_MS = 500;
/** How long a position that has been answered ignores another answer: time
 * for the server to reply, and short enough to try again if it never does. */
const REPLY_WAIT_MS = 3000;

const chips = (n: number) => Math.round(n).toLocaleString();

export function PokerChipsOnline({ api, room, frame, corner }: OnlineTableProps) {
  const state = frame.state as ChipsState;
  const me = frame.seat;
  const away = useMemo(() => new Set(frame.botSeats), [frame.botSeats]);
  const runsTable = room.youMayContinue;
  const leaderName = room.members.find((m) => m.isLeader)?.name ?? "the leader";
  // Nobody here is a bot: a seat somebody left is empty, and says so.
  const name = (seat: SeatId) =>
    seat === me ? "You" : (frame.seatNames[seat] ?? `Seat ${seat + 1} (empty)`);

  const [prefs, setPref] = useGameSettings("pokerchips", SETTINGS);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [toolsOpen, setToolsOpen] = useState(false);

  const onTurn = frame.currentSeat;
  const yourTurn = me !== null && onTurn === me && !state.paused;
  useTableSounds({ sound: prefs.sound !== false });
  useYourTurnCue({ yourTurn, vibration: prefs.vibration !== false });
  useWakeLock(me !== null);

  useAnnouncements(frame, me);

  // One press per position. On a slow connection a second tap would be taken
  // as the NEXT decision (checking the flop you meant to check once before
  // it), and a double-tapped Undo takes back two moves.
  const lastPress = useRef<{ frame: FrameView; at: number } | null>(null);
  const once = (message: ClientMessage) => {
    const last = lastPress.current;
    const now = Date.now();
    if (last) {
      const since = now - last.at;
      if (since < DOUBLE_TAP_MS || (last.frame === frame && since < REPLY_WAIT_MS)) return;
    }
    lastPress.current = { frame, at: now };
    api.send(message);
  };
  const send = (action: ChipsAction) => once({ t: "action", action });
  const admin = (action: ChipsAdminAction) => once({ t: "admin", action });
  const undo = () => once({ t: "undo" });

  return (
    <main data-game="pokerchips" className="flex h-svh flex-col bg-felt-950 text-bone-100">
      <GameToaster top={64} />

      <header className="flex items-center gap-2 border-b border-bone-50/8 px-4 py-2.5">
        <h1 className="sr-only">{GAMES.pokerchips.name}</h1>
        {/* The street first: it is what the table looks up to check. Two
            short lines, because the leader's buttons share this row on a
            narrow phone. */}
        <div className="flex min-w-0 flex-1 flex-col">
          <span className="truncate text-base font-bold text-brass-200">
            {state.paused ? "Paused" : stageLabel(state)}
          </span>
          <span className="tnum truncate text-xs text-bone-400">
            {state.hand > 0 ? `Hand ${state.hand} · ` : ""}
            {state.smallBlind}/{state.bigBlind}
            {state.ante > 0 ? ` · ante ${state.ante}` : ""}
          </span>
        </div>
        {runsTable && frame.canUndo ? (
          <Button
            size="sm"
            className="tracking-normal normal-case"
            onClick={undo}
            title={`Undo ${undoPreview(state, name) ?? "the last move"}`}
          >
            Undo
          </Button>
        ) : null}
        {runsTable ? (
          <Button size="sm" aria-label="Table tools" title="Table tools" onClick={() => setToolsOpen(true)}>
            <SlidersHorizontal size={16} aria-hidden />
          </Button>
        ) : null}
        {corner}
        <Button size="sm" aria-label="Settings" title="Settings" onClick={() => setSettingsOpen(true)}>
          <SettingsIcon size={16} aria-hidden />
        </Button>
      </header>

      <div className="mx-auto flex min-h-0 w-full max-w-xl flex-1 flex-col gap-4 overflow-y-auto px-4 py-4">
        <PotBanner state={state} />
        <StatusLine
          state={state}
          me={me}
          name={name}
          away={away}
          runsTable={runsTable}
          leaderName={leaderName}
          onActFor={(seat, action) => admin({ t: "actFor", seat, action })}
        />
        <SeatList state={state} me={me} name={name} away={away} />
      </div>

      <footer className="border-t border-bone-50/8 bg-felt-900/80 px-4 pt-3 pb-[max(env(safe-area-inset-bottom),12px)]">
        <div className="mx-auto w-full max-w-xl">
        {frame.isOver ? (
          <GameOver state={state} name={name} room={room} />
        ) : state.phase === "showdown" ? (
          <AwardPanel state={state} name={name} runsTable={runsTable} leaderName={leaderName} onAward={admin} />
        ) : state.phase === "handOver" ? (
          <HandOverPanel
            state={state}
            me={me}
            name={name}
            runsTable={runsTable}
            leaderName={leaderName}
            onDeal={() => once({ t: "nextRound" })}
            onRebuy={(seat) => admin({ t: "rebuy", seat })}
          />
        ) : me !== null ? (
          <HeroPanel state={state} me={me} yourTurn={yourTurn} onAction={send} />
        ) : (
          <p className="py-2 text-center text-sm text-bone-400">You are watching.</p>
        )}
        </div>
      </footer>

      {runsTable ? (
        <ToolsSheet
          open={toolsOpen}
          onClose={() => setToolsOpen(false)}
          state={state}
          name={name}
          canUndo={frame.canUndo === true}
          onUndo={undo}
          onAdmin={admin}
        />
      ) : null}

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
    </main>
  );
}

/**
 * The table's news as toasts: each move, said once. Taken from the frame's
 * own `announce` events, so the words are the game's.
 */
function useAnnouncements(frame: OnlineTableProps["frame"], me: SeatId | null) {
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

/* ============================================================
   The middle of the table
   ============================================================ */

function PotBanner({ state }: { state: ChipsState }) {
  const pot = potShowing(state);
  return (
    <section aria-label="Pot" className="flex flex-col items-center gap-1 pt-2">
      <span className="eyebrow">Pot</span>
      <AnimatedNumber value={pot} format={chips} className="tnum font-title text-5xl font-light text-brass-200" />
      {state.phase === "betting" && betLevel(state) > 0 ? (
        <span className="tnum text-xs text-bone-400">Bet to match: {betLevel(state).toLocaleString()}</span>
      ) : null}
    </section>
  );
}

function StatusLine({
  state,
  me,
  name,
  away,
  runsTable,
  leaderName,
  onActFor,
}: {
  state: ChipsState;
  me: SeatId | null;
  name: (seat: SeatId) => string;
  away: Set<SeatId>;
  runsTable: boolean;
  leaderName: string;
  onActFor: (seat: SeatId, action: ChipsAction) => void;
}) {
  const hint = boardHint(state);
  const seat = state.phase === "betting" ? (state.toAct[0] ?? null) : null;
  let line: string | null = null;
  if (state.paused) line = `${leaderName === "the leader" ? "The leader" : leaderName} paused the table.`;
  else if (seat !== null && seat === me) line = "Your turn.";
  else if (seat !== null) line = away.has(seat) ? `${name(seat)} is not connected.` : `Waiting on ${name(seat)}.`;

  // A player whose phone died is still at the table: the leader may check,
  // call or fold for them — never bet their chips.
  const forThem =
    runsTable && seat !== null && seat !== me && away.has(seat) && !state.paused
      ? legalActions(state, seat).filter((a) => a.t === "check" || a.t === "call" || a.t === "fold")
      : [];

  return (
    <section aria-live="polite" className="flex flex-col items-center gap-2 text-center">
      {line ? (
        <p className={`text-base font-semibold ${seat === me && !state.paused ? "text-brass-200" : "text-bone-200"}`}>
          {line}
        </p>
      ) : null}
      {hint ? <p className="text-sm text-bone-400">{hint}</p> : null}
      {forThem.length > 0 ? (
        <div className="flex flex-wrap justify-center gap-2">
          {forThem.map((a) => (
            <Button key={a.t} size="sm" onClick={() => onActFor(seat!, a)}>
              {a.t === "call" ? `Call ${amountToCall(state, seat!)}` : a.t === "check" ? "Check" : "Fold"} for{" "}
              {name(seat!)}
            </Button>
          ))}
        </div>
      ) : null}
    </section>
  );
}

function SeatList({
  state,
  me,
  name,
  away,
}: {
  state: ChipsState;
  me: SeatId | null;
  name: (seat: SeatId) => string;
  away: Set<SeatId>;
}) {
  const onTurn = state.phase === "betting" ? state.toAct[0] : undefined;
  const seats = Array.from({ length: state.seats }, (_, s) => s);
  return (
    <ul aria-label="Players" className="flex flex-col gap-1.5">
      {seats.map((seat) => {
        const inHand = seat in state.folded;
        const folded = state.folded[seat] === true;
        const allIn = inHand && !folded && (state.stacks[seat] ?? 0) === 0 && state.phase !== "handOver";
        const bet = state.phase === "betting" ? (state.streetCommitted[seat] ?? 0) : 0;
        const badge = state.phase !== "handOver" || state.hand > 0 ? positionBadge(state, seat) : null;
        const status = state.sittingOut.includes(seat)
          ? "Sitting out"
          : folded
            ? "Folded"
            : allIn
              ? "All in"
              : !inHand && (state.stacks[seat] ?? 0) === 0
                ? "Out of chips"
                : null;
        return (
          <li
            key={seat}
            className={`flex items-center gap-3 rounded-xl px-3 py-2.5 ring-1 ${
              onTurn === seat ? "bg-brass-400/12 ring-brass-400/60" : "bg-bone-50/4 ring-bone-50/8"
            } ${folded || status === "Sitting out" ? "opacity-55" : ""}`}
          >
            <span className="flex min-w-0 flex-1 items-center gap-2">
              <span className={`truncate font-semibold ${seat === me ? "text-brass-200" : "text-bone-100"}`}>
                {name(seat)}
              </span>
              {badge ? (
                <span className="rounded-full bg-brass-400 px-1.5 py-0.5 text-[10px] font-extrabold text-felt-950">
                  {badge}
                </span>
              ) : null}
              {away.has(seat) ? (
                <span className="text-[11px] font-semibold text-warn">not connected</span>
              ) : null}
            </span>
            {status ? <span className="text-xs text-bone-400">{status}</span> : null}
            {bet > 0 ? (
              <span className="tnum rounded-full bg-felt-800 px-2 py-0.5 text-xs font-bold text-brass-200">
                bet {bet.toLocaleString()}
              </span>
            ) : null}
            <span className="tnum w-20 text-right font-bold text-bone-100">
              {(state.stacks[seat] ?? 0).toLocaleString()}
            </span>
          </li>
        );
      })}
    </ul>
  );
}

/* ============================================================
   Under your thumb
   ============================================================ */

function HeroPanel({
  state,
  me,
  yourTurn,
  onAction,
}: {
  state: ChipsState;
  me: SeatId;
  yourTurn: boolean;
  onAction: (action: ChipsAction) => void;
}) {
  const stack = state.stacks[me] ?? 0;
  const inThisStreet = state.streetCommitted[me] ?? 0;
  const legal = yourTurn ? legalActions(state, me) : [];
  const has = (t: ChipsAction["t"]) => legal.some((a) => a.t === t);
  const range = has("bet") || has("raise") ? betRange(state, me) : null;

  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-end justify-between">
        <div className="flex flex-col">
          <span className="eyebrow">Your stack</span>
          <AnimatedNumber value={stack} format={chips} className="tnum font-title text-4xl font-light text-bone-50" />
        </div>
        {inThisStreet > 0 ? (
          <div className="flex flex-col items-end">
            <span className="eyebrow">Your bet</span>
            <span className="tnum text-xl font-bold text-brass-200">{inThisStreet.toLocaleString()}</span>
          </div>
        ) : null}
      </div>
      {yourTurn && legal.length > 0 ? (
        <BetControls
          // A fresh bar for every decision: a half-set raise must not
          // survive into the next street.
          key={`${state.hand}:${state.street}:${state.log.length}`}
          canFold={has("fold")}
          canCheck={has("check")}
          canCall={has("call")}
          range={range}
          verb={has("bet") ? "bet" : "raise"}
          toCall={amountToCall(state, me)}
          stack={stack}
          pot={potShowing(state)}
          bigBlind={state.bigBlind}
          onAction={onAction}
        />
      ) : null}
    </div>
  );
}

function AwardPanel({
  state,
  name,
  runsTable,
  leaderName,
  onAward,
}: {
  state: ChipsState;
  name: (seat: SeatId) => string;
  runsTable: boolean;
  leaderName: string;
  onAward: (action: ChipsAdminAction) => void;
}) {
  // One pot at a time, the last side pot first — the order a dealer pays
  // them in, because a side pot's winner is shown down first.
  const open = state.pots
    .map((pot, index) => ({ pot, index }))
    .filter(({ index }) => state.awarded[index] === null)
    .reverse();
  const current = open[0];
  if (!current) return null;
  if (!runsTable) {
    return (
      <p className="py-2 text-center text-sm text-bone-300">
        {leaderName} is saying who won the {potName(state, current.index)}.
      </p>
    );
  }
  // Keyed by the pot, so the next pot starts with nobody picked.
  return <PotPicker key={current.index} state={state} index={current.index} name={name} onAward={onAward} />;
}

function PotPicker({
  state,
  index,
  name,
  onAward,
}: {
  state: ChipsState;
  index: number;
  name: (seat: SeatId) => string;
  onAward: (action: ChipsAdminAction) => void;
}) {
  const current = { pot: state.pots[index]!, index };
  const [picked, setPicked] = useState<SeatId[]>([]);
  const toggle = (seat: SeatId) =>
    setPicked((p) => (p.includes(seat) ? p.filter((s) => s !== seat) : [...p, seat]));

  return (
    <div className="flex flex-col gap-3">
      <p className="text-center text-sm text-bone-300">
        {/* "the pot", "the main pot", but plain "side pot 1". */}
        Who won {potName(state, current.index).startsWith("side") ? "" : "the "}
        <span className="font-bold text-bone-100">{potName(state, current.index)}</span> (
        <span className="tnum">{current.pot.amount.toLocaleString()}</span>)? Pick more than one to split it.
      </p>
      <div className="grid grid-cols-2 gap-2">
        {current.pot.eligible.map((seat) => (
          <button
            key={seat}
            type="button"
            aria-pressed={picked.includes(seat)}
            onClick={() => toggle(seat)}
            className={`min-h-12 rounded-xl px-3 text-base font-bold ring-1 ${
              picked.includes(seat)
                ? "bg-brass-400/25 text-brass-200 ring-brass-400"
                : "bg-bone-50/8 text-bone-100 ring-bone-50/18"
            }`}
          >
            {name(seat)}
          </button>
        ))}
      </div>
      <Button
        tone="primary"
        disabled={picked.length === 0}
        onClick={() => onAward({ t: "awardPot", pot: current.index, winners: picked })}
      >
        {picked.length > 1 ? `Split between ${picked.length}` : picked.length === 1 ? `Pay ${name(picked[0]!)}` : "Pick the winner"}
      </Button>
    </div>
  );
}

function HandOverPanel({
  state,
  me,
  name,
  runsTable,
  leaderName,
  onDeal,
  onRebuy,
}: {
  state: ChipsState;
  me: SeatId | null;
  name: (seat: SeatId) => string;
  runsTable: boolean;
  leaderName: string;
  onDeal: () => void;
  onRebuy: (seat: SeatId) => void;
}) {
  // What each pot did, in the log's own words ("Bo won 340", "You and Bo
  // split 20"): a net figure says +0 for a split, which tells nobody anything.
  const won = state.log.filter((e) => e.hand === state.hand && e.k === "award").map((e) => logLine(e, name));
  const canDeal = dealable(state).length >= 2;
  const busted = Array.from({ length: state.seats }, (_, s) => s).filter((s) => (state.stacks[s] ?? 0) === 0);

  return (
    <div className="flex flex-col gap-3">
      {won.length > 0 ? <p className="tnum text-center text-sm text-bone-200">{won.join(" · ")}</p> : null}
      {me !== null && (state.stacks[me] ?? 0) === 0 ? (
        <p className="text-center text-sm text-bone-400">
          You are out of chips.
          {state.rebuys ? (runsTable ? " Buy back in below." : ` Ask ${leaderName} to buy you back in.`) : ""}
        </p>
      ) : null}
      {runsTable && state.rebuys && busted.length > 0 ? (
        <div className="flex flex-wrap justify-center gap-2">
          {busted.map((seat) => (
            <Button key={seat} size="sm" onClick={() => onRebuy(seat)}>
              Rebuy {name(seat)} ({state.startingStack.toLocaleString()})
            </Button>
          ))}
        </div>
      ) : null}
      {runsTable ? (
        <Button tone="primary" disabled={!canDeal} onClick={onDeal}>
          {canDeal ? `Deal hand ${state.hand + 1}` : "Needs 2 players with chips"}
        </Button>
      ) : (
        <p className="py-1 text-center text-sm text-bone-400">Waiting for {leaderName} to deal the next hand.</p>
      )}
    </div>
  );
}

function GameOver({
  state,
  name,
  room,
}: {
  state: ChipsState;
  name: (seat: SeatId) => string;
  room: OnlineTableProps["room"];
}) {
  return (
    <div className="flex flex-col items-center gap-3 py-2">
      <p className="text-lg font-bold text-brass-200">
        {state.winner !== null ? `${name(state.winner)} ${state.winner === room.members.find((m) => m.session === room.you)?.seat ? "win" : "wins"} every chip` : "Game over"}
      </p>
      {room.settlement ? <SettleUp settlement={room.settlement} you={room.you} /> : null}
    </div>
  );
}

/* ============================================================
   The leader's tools
   ============================================================ */

function ToolsSheet({
  open,
  onClose,
  state,
  name,
  canUndo,
  onUndo,
  onAdmin,
}: {
  open: boolean;
  onClose: () => void;
  state: ChipsState;
  name: (seat: SeatId) => string;
  canUndo: boolean;
  onUndo: () => void;
  onAdmin: (action: ChipsAdminAction) => void;
}) {
  const [editing, setEditing] = useState<SeatId | null>(null);
  const [value, setValue] = useState(0);
  const ok = (a: ChipsAdminAction) => validateAdmin(state, a) === null;
  const preview = undoPreview(state, name);

  return (
    <InfoSheet open={open} title="Table tools" onClose={onClose} side="right">
      <div className="flex flex-col gap-5">
        <section className="flex flex-col gap-2">
          <Button disabled={!canUndo} onClick={onUndo}>
            Undo
          </Button>
          <p className="text-center text-xs text-bone-400">
            {canUndo && preview ? `Takes back: ${preview}.` : "Nothing to take back."}
          </p>
          <Button onClick={() => onAdmin(state.paused ? { t: "resume" } : { t: "pause" })}>
            {state.paused ? "Resume play" : "Pause the table"}
          </Button>
        </section>

        <section className="flex flex-col gap-2">
          <span className="eyebrow">Players</span>
          {Array.from({ length: state.seats }, (_, seat) => seat).map((seat) => {
            const sitting = state.sittingOut.includes(seat);
            const editingThis = editing === seat;
            return (
              <div key={seat} className="flex flex-col gap-2 rounded-xl bg-bone-50/4 p-3 ring-1 ring-bone-50/8">
                <div className="flex items-center justify-between gap-2">
                  <span className="truncate font-semibold">{name(seat)}</span>
                  <span className="tnum text-sm text-bone-300">{(state.stacks[seat] ?? 0).toLocaleString()}</span>
                </div>
                {editingThis ? (
                  <div className="flex flex-col items-center gap-2">
                    <NumberStepper
                      value={value}
                      min={0}
                      max={10_000_000}
                      step={state.bigBlind}
                      editable
                      onChange={setValue}
                      label="chips"
                      size="sm"
                    />
                    <div className="flex w-full gap-2">
                      <Button size="sm" className="flex-1" onClick={() => setEditing(null)}>
                        Cancel
                      </Button>
                      <Button
                        size="sm"
                        tone="primary"
                        className="flex-1"
                        onClick={() => {
                          onAdmin({ t: "adjustStack", seat, to: value });
                          setEditing(null);
                        }}
                      >
                        Save
                      </Button>
                    </div>
                  </div>
                ) : (
                  <div className="flex flex-wrap gap-1.5">
                    <Button
                      size="xs"
                      disabled={!ok({ t: "adjustStack", seat, to: 0 })}
                      title="Between hands only"
                      onClick={() => {
                        setValue(state.stacks[seat] ?? 0);
                        setEditing(seat);
                      }}
                    >
                      Set stack
                    </Button>
                    {state.rebuys ? (
                      <Button size="xs" disabled={!ok({ t: "rebuy", seat })} onClick={() => onAdmin({ t: "rebuy", seat })}>
                        Rebuy
                      </Button>
                    ) : null}
                    <Button
                      size="xs"
                      disabled={!ok({ t: "moveButton", seat })}
                      onClick={() => onAdmin({ t: "moveButton", seat })}
                    >
                      Give the button
                    </Button>
                    <Button size="xs" onClick={() => onAdmin(sitting ? { t: "sitIn", seat } : { t: "sitOut", seat })}>
                      {sitting ? "Sit in" : "Sit out"}
                    </Button>
                  </div>
                )}
              </div>
            );
          })}
          <p className="text-xs text-bone-500">
            Stacks can be set between hands. To fix a mistake, change both players so the total stays the same:
            the money at the end is worked out from it. Sitting out starts from the next hand. The button can
            move between hands, or before anybody has acted.
          </p>
        </section>

        {state.log.length > 0 ? (
          <section className="flex flex-col gap-1">
            <span className="eyebrow">This hand</span>
            <ol className="flex flex-col gap-0.5 text-xs text-bone-300">
              {state.log
                .filter((e) => e.hand === state.hand)
                .map((e, i) => (
                  <li key={i}>{logLine(e, name)}</li>
                ))}
            </ol>
          </section>
        ) : null}
      </div>
    </InfoSheet>
  );
}
