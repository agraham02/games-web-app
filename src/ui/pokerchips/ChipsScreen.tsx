"use client";

/**
 * A Poker Chips table, whoever is showing it.
 *
 * Unlike every other table this is not drawn on the felt (`GameHost`):
 * there are no pieces to place, and a phone held at a real table wants one
 * plain column — the pot and whose turn it is at the top, everybody's
 * stack in the middle, and your own stack and buttons under your thumb.
 *
 * Three screens are this one component:
 *  - your own phone in a room (`seat` is yours);
 *  - one phone passed round the table (`shared`: it plays whoever is on
 *    turn);
 *  - a screen the table watches (`seat` null, `wide`): the same facts large,
 *    in two columns, with the leader's panels if the leader is the one
 *    holding it.
 *
 * It reads the state it is given and reports presses; the room's server or
 * the phone's own engine decides what they do (in a room, the move is shown
 * at once: `predictChips`). The leader's buttons are enabled by the same
 * `validateAdmin` the engine will hold them to.
 */

import { useEffect, useRef, useState } from "react";
import { History, ListOrdered, Settings as SettingsIcon, SlidersHorizontal } from "lucide-react";
import type { SeatId } from "@/engine/types";
import { stageLabel, stageNews, undoPreview, type Stage, type StageNews } from "@/games/pokerchips/describe";
import type { ChipsAction, ChipsAdminAction, ChipsState } from "@/games/pokerchips/types";
import { GAMES } from "@/session/registry";
import { GameToaster } from "@/ui/disclosure";
import { RoundIntro } from "@/ui/phases/PhaseScreens";
import { Button } from "@/ui/primitives/Button";
import { useKeyboardInset } from "@/ui/useKeyboardInset";
import {
  AwardPanel,
  chips,
  HandOverPanel,
  HeroPanel,
  PotBanner,
  SeatList,
  StatusLine,
  type NameOf,
} from "./pieces";
import { HandRankingsSheet, HistorySheet, ToolsSheet } from "./sheets";

/** A second press inside this long is a double tap, not a second decision. */
const DOUBLE_TAP_MS = 500;
/** How long a position that has been answered ignores another answer: time
 * for the server to reply, and short enough to try again if it never does. */
const REPLY_WAIT_MS = 3000;
/** How long a new street is announced over the table: long enough to read
 * two lines, short enough not to be in the way of the first bet. */
const STAGE_NEWS_MS = 1800;

/**
 * The announcement for the hand moving on, while it shows. Every screen at
 * the table works it out for itself from the positions it is shown, so
 * everybody sees it at once and nothing has to be sent for it.
 */
function useStageNews(state: ChipsState): { open: boolean; news: StageNews | null } {
  const stage: Stage = { hand: state.hand, phase: state.phase, street: state.street };
  const key = `${stage.hand}:${stage.phase}:${stage.street}`;
  const [seen, setSeen] = useState<{ key: string; stage: Stage }>({ key, stage });
  // The last announcement, kept after it closes so its words stay put
  // while it fades out.
  const [news, setNews] = useState<StageNews | null>(null);
  const [open, setOpen] = useState(false);
  // Worked out while rendering (React's "adjusting state when a prop
  // changes"), so the announcement is up in the same paint as the street.
  if (seen.key !== key) {
    const next = stageNews(seen.stage, state);
    setSeen({ key, stage });
    if (next) setNews(next);
    // An undo closes one that is showing: what it said is no longer so.
    setOpen(next !== null);
  }
  useEffect(() => {
    if (!open) return;
    const timer = setTimeout(() => setOpen(false), STAGE_NEWS_MS);
    return () => clearTimeout(timer);
  }, [open, news]);
  return { open, news };
}

export interface ChipsScreenProps {
  state: ChipsState;
  /** Changes with every new position, even one that looks the same. */
  position: unknown;
  /** The driver's time when this position was read, for the blind clock. */
  now: number;
  /** The seat this screen plays, or null when it watches or is shared. */
  seat: SeatId | null;
  /** One phone for the whole table: it plays whoever is on turn. */
  shared?: boolean;
  /** A big screen the table watches. */
  wide?: boolean;
  name: NameOf;
  /** Seats whose person is not connected. */
  away: ReadonlySet<SeatId>;
  /** Whether this screen may make the table's moves. */
  runsTable: boolean;
  leaderName: string;
  canUndo: boolean;
  onAction: (action: ChipsAction) => void;
  onAdmin: (action: ChipsAdminAction) => void;
  onUndo: () => void;
  onDeal: () => void;
  onSettings: () => void;
  /** What replaces the panel once one player holds every chip. */
  gameOver: React.ReactNode | null;
  /** More header buttons (a room's chat). */
  corner?: React.ReactNode;
  /** More at the bottom of Table tools. */
  toolsFooter?: React.ReactNode;
}

export function ChipsScreen({
  state,
  position,
  now,
  seat,
  shared = false,
  wide = false,
  name,
  away,
  runsTable,
  leaderName,
  canUndo,
  onAction,
  onAdmin,
  onUndo,
  onDeal,
  onSettings,
  gameOver,
  corner,
  toolsFooter,
}: ChipsScreenProps) {
  const [toolsOpen, setToolsOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [rankingsOpen, setRankingsOpen] = useState(false);
  const stageAnnouncement = useStageNews(state);
  // While a figure is being typed into the betting bar, the page stops at
  // the top of the on-screen keyboard, so the field is above it rather than
  // under it. The page itself cannot scroll (`body` does not), so nothing
  // else would move it.
  const [typing, setTyping] = useState(false);
  const keyboard = useKeyboardInset(typing);

  // One press per position. On a slow connection a second tap would be taken
  // as the NEXT decision (checking the flop you meant to check once before
  // it), and a double-tapped Undo takes back two moves.
  const lastPress = useRef<{ position: unknown; at: number } | null>(null);
  const once = (press: () => void) => {
    const last = lastPress.current;
    const at = Date.now();
    if (last) {
      const since = at - last.at;
      if (since < DOUBLE_TAP_MS || (last.position === position && since < REPLY_WAIT_MS)) return;
    }
    lastPress.current = { position, at };
    press();
  };
  const act = (action: ChipsAction) => once(() => onAction(action));
  const admin = (action: ChipsAdminAction) => once(() => onAdmin(action));
  const undo = () => once(onUndo);
  const deal = () => once(onDeal);

  const onTurn = state.phase === "betting" ? (state.toAct[0] ?? null) : null;
  const pausedBy = shared ? null : leaderName === "the leader" ? "The leader" : leaderName;

  const pot = <PotBanner state={state} now={now} large={wide} />;
  const status = (
    <StatusLine
      state={state}
      me={seat}
      name={name}
      away={away}
      runsTable={runsTable}
      pausedBy={pausedBy}
      shared={shared}
      large={wide}
      onActFor={(forSeat, action) => admin({ t: "actFor", seat: forSeat, action })}
    />
  );
  const seats = <SeatList state={state} me={seat} name={name} away={away} large={wide} />;

  // The seat whose stack and buttons are here: yours, or on a shared phone
  // whoever the table is waiting on.
  const heroSeat = shared ? onTurn : seat;

  const panel = gameOver ? (
    gameOver
  ) : state.phase === "showdown" ? (
    <AwardPanel state={state} name={name} runsTable={runsTable} leaderName={leaderName} onAward={admin} />
  ) : state.phase === "handOver" ? (
    <HandOverPanel
      state={state}
      me={seat}
      name={name}
      runsTable={runsTable}
      leaderName={leaderName}
      onDeal={deal}
      onRebuy={(rebuying) => admin({ t: "rebuy", seat: rebuying })}
    />
  ) : heroSeat !== null ? (
    <HeroPanel
      state={state}
      seat={heroSeat}
      owner={shared ? name(heroSeat) : undefined}
      canAct={onTurn === heroSeat && !state.paused}
      onAction={act}
    />
  ) : wide ? null : (
    <p className="py-2 text-center text-sm text-bone-400">You are watching.</p>
  );

  // The two references, side by side under the players: which hand beats
  // which (real cards are on the table), and what has happened tonight.
  const references = (
    <div className="flex flex-wrap items-center justify-center gap-x-6 gap-y-1 self-center">
      <button
        type="button"
        onClick={() => setRankingsOpen(true)}
        className="text-link inline-flex min-h-9 items-center gap-1.5"
      >
        <ListOrdered size={13} aria-hidden /> Hand rankings
      </button>
      <button
        type="button"
        onClick={() => setHistoryOpen(true)}
        className="text-link inline-flex min-h-9 items-center gap-1.5"
      >
        <History size={13} aria-hidden /> Hand history
      </button>
    </div>
  );

  return (
    <main
      data-game="pokerchips"
      className="relative flex h-svh flex-col bg-felt-950 text-bone-100"
      style={typing ? { paddingTop: keyboard.top, paddingBottom: keyboard.bottom } : undefined}
    >
      <GameToaster top={64} />

      <header className="flex items-center gap-2 border-b border-bone-50/8 px-4 py-2.5">
        <h1 className="sr-only">{GAMES.pokerchips.name}</h1>
        {/* The street first: it is what the table looks up to check. Two
            short lines, because the leader's buttons share this row on a
            narrow phone. */}
        <div className="flex min-w-0 flex-1 flex-col">
          <span className={`truncate font-bold text-brass-200 ${wide ? "text-2xl" : "text-base"}`}>
            {state.paused ? "Paused" : stageLabel(state)}
          </span>
          <span className={`tnum truncate text-bone-400 ${wide ? "text-base" : "text-xs"}`}>
            {state.hand > 0 ? `Hand ${state.hand} · ` : ""}
            {chips(state.smallBlind)}/{chips(state.bigBlind)}
            {state.ante > 0 ? ` · ante ${chips(state.ante)}` : ""}
          </span>
        </div>
        {runsTable && canUndo ? (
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
        <Button size="sm" aria-label="Settings" title="Settings" onClick={onSettings}>
          <SettingsIcon size={16} aria-hidden />
        </Button>
      </header>

      {wide ? (
        <div className="grid min-h-0 flex-1 grid-cols-[minmax(0,1fr)_minmax(0,1.1fr)] gap-8 overflow-y-auto px-8 py-6">
          <div className="flex min-w-0 flex-col justify-center gap-8">
            {pot}
            {status}
            {panel ? <div className="mx-auto w-full max-w-md">{panel}</div> : null}
          </div>
          <div className="flex min-w-0 flex-col justify-center gap-3">
            {seats}
            {references}
          </div>
        </div>
      ) : (
        // A phone held upright stacks the table over your buttons. On its
        // side there is no height for that — the buttons alone covered every
        // player — so they sit beside it.
        <div className="flex min-h-0 flex-1 flex-col short:landscape:flex-row">
          <div className="mx-auto flex min-h-0 w-full max-w-xl flex-1 flex-col gap-4 overflow-y-auto px-4 py-4 short:landscape:gap-2 short:landscape:py-2">
            {pot}
            {status}
            {seats}
            {references}
          </div>
          {/* Never so tall (nine names to pick a winner from) that the
              table above it is gone: it scrolls inside itself instead. */}
          <footer
            onFocus={(e) => {
              if (e.target instanceof HTMLInputElement) setTyping(true);
            }}
            onBlur={(e) => {
              if (e.target instanceof HTMLInputElement) setTyping(false);
            }}
            className="max-h-[78svh] overflow-y-auto border-t border-bone-50/8 bg-felt-900/80 px-4 pt-3 pb-[max(env(safe-area-inset-bottom),12px)] short:landscape:max-h-none short:landscape:flex short:landscape:w-[min(46%,24rem)] short:landscape:shrink-0 short:landscape:flex-col short:landscape:overflow-y-auto short:landscape:border-t-0 short:landscape:border-l short:landscape:pt-2 short:landscape:pr-[max(env(safe-area-inset-right),16px)]">
            {/* `my-auto` rather than `justify-center`: a panel taller than
                the column pins to its top and scrolls. */}
            <div className="mx-auto w-full max-w-xl short:landscape:my-auto">{panel}</div>
          </footer>
        </div>
      )}

      {/* Over everything and catching no taps: the table can still be
          played through it, and it goes by itself. */}
      <RoundIntro
        show={stageAnnouncement.open}
        eyebrow={stageAnnouncement.news?.eyebrow ?? ""}
        title={stageAnnouncement.news?.title ?? ""}
        detail={stageAnnouncement.news?.detail}
      />

      <HandRankingsSheet open={rankingsOpen} onClose={() => setRankingsOpen(false)} />
      <HistorySheet open={historyOpen} onClose={() => setHistoryOpen(false)} state={state} name={name} />
      {runsTable ? (
        <ToolsSheet
          open={toolsOpen}
          onClose={() => setToolsOpen(false)}
          state={state}
          name={name}
          canUndo={canUndo}
          onUndo={undo}
          onAdmin={admin}
          footer={toolsFooter}
        />
      ) : null}
    </main>
  );
}
