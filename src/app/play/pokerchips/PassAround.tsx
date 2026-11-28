"use client";

/**
 * Poker Chips on one phone, passed round the table (or a tablet left in the
 * middle of it): no room, no server. The table shows whoever is on turn and
 * their buttons; whoever holds the phone says who won each pot. The night is
 * saved on the device after every move.
 */

import Link from "next/link";
import { useMemo, useState } from "react";
import { ArrowDown, ArrowUp, Plus, X } from "lucide-react";
import type { GameEvent, SeatId } from "@/engine/types";
import { MAX_SEATS, MIN_SEATS } from "@/games/pokerchips/rules";
import { MAX_NAME_LENGTH } from "@/session/room";
import { EndGameAction } from "@/table/gameSettings";
import { announce, InfoSheet } from "@/ui/disclosure";
import { SettleUp } from "@/room/SettleUp";
import { ChipsScreen } from "@/ui/pokerchips/ChipsScreen";
import {
  applyMove,
  newNight,
  nightRows,
  nightSettlement,
  playerPlaceholder,
  seatedNames,
  type LocalNight,
  type NightMove,
} from "@/ui/pokerchips/localNight";
import { NightSummary } from "@/ui/pokerchips/NightSummary";
import { keepNames, lastNames, useLocalNight } from "@/ui/pokerchips/nightStore";
import { Button, buttonVariants } from "@/ui/primitives/Button";
import { SetupShell } from "@/ui/primitives/SetupShell";
import { GameOptions, type SetupValue } from "@/ui/setup/GameOptions";
import { saveSetup, useSavedSetup } from "@/ui/setup/savedSetup";
import { useMediaQuery } from "@/ui/useMediaQuery";
import { useWakeLock } from "@/ui/useWakeLock";

export function PassAround() {
  const [night, setNight] = useLocalNight();
  // Nothing until the device has been read: a game in progress must not
  // flash the setup screen first.
  if (night === undefined) return null;
  if (night === null) return <NightSetup onStart={setNight} />;
  if (night.ended) return <NightResults night={night} onChange={setNight} />;
  return <NightTable night={night} onChange={setNight} />;
}

/* ============================================================
   Setting up
   ============================================================ */

function NightSetup({ onStart }: { onStart: (night: LocalNight) => void }) {
  const [names, setNames] = useState<string[]>(() => {
    const kept = lastNames();
    return kept.length >= MIN_SEATS ? kept : ["", ""];
  });
  // Held here as well as saved: the buy-in is never kept between visits.
  const [saved] = useSavedSetup("pokerchips");
  const [chosen, setChosen] = useState<SetupValue | null>(null);
  const setup = chosen ?? saved;

  const playing = seatedNames(names);
  const repeated = new Set(playing.map((n) => n.toLowerCase())).size !== playing.length;

  const move = (from: number, to: number) => {
    const next = [...names];
    const [name] = next.splice(from, 1);
    next.splice(to, 0, name!);
    setNames(next);
  };

  const start = () => {
    keepNames(names);
    const now = Date.now();
    onStart(newNight(playing, setup.settings, now % 0x7fffffff, now).night);
  };

  return (
    <SetupShell
      game="pokerchips"
      footer={
        <>
          {repeated ? (
            <p role="status" className="text-xs font-medium text-bone-300">
              Two players have the same name.
            </p>
          ) : null}
          <Button tone="primary" className="w-full max-w-xs" disabled={repeated} onClick={start}>
            Start the night
          </Button>
          <Link href="/" className="text-link">
            ← Back
          </Link>
        </>
      }
    >
      <div className="flex w-full flex-col gap-3">
        <span className="caps text-brass-300">One phone, passed round</span>
        <h1 className="font-title text-[clamp(2.6rem,10vw,3.8rem)] leading-[0.98] font-light tracking-tight text-bone-50 text-balance">
          Poker Chips
        </h1>
        <p className="text-sm leading-[1.8] font-light text-bone-300 text-pretty">
          Play with a real deck, and let this phone keep the chips. Pass it to whoever is on turn; at a showdown,
          tap who won. It is saved on this phone after every move.
        </p>
      </div>

      <section aria-label="Players" className="flex w-full flex-col gap-2 rounded-md border border-bone-50/10 p-5">
        <span className="text-xs font-bold text-bone-200">Players, in seat order clockwise</span>
        <ol className="flex flex-col gap-2">
          {names.map((name, i) => (
            <li key={i} className="flex items-center gap-1.5">
              <input
                value={name}
                maxLength={MAX_NAME_LENGTH}
                placeholder={playerPlaceholder(i)}
                aria-label={`Name of player ${i + 1}`}
                autoComplete="off"
                onChange={(e) => setNames(names.map((n, j) => (j === i ? e.target.value : n)))}
                className="min-w-0 flex-1 rounded-lg bg-black/30 px-3 py-2.5 text-base text-bone-50 ring-1 ring-bone-50/16 outline-none placeholder:text-bone-500 focus:ring-brass-400"
              />
              <RowButton label={`Move ${playing[i]} up`} disabled={i === 0} onClick={() => move(i, i - 1)}>
                <ArrowUp size={15} aria-hidden />
              </RowButton>
              <RowButton
                label={`Move ${playing[i]} down`}
                disabled={i === names.length - 1}
                onClick={() => move(i, i + 1)}
              >
                <ArrowDown size={15} aria-hidden />
              </RowButton>
              <RowButton
                label={`Remove ${playing[i]}`}
                disabled={names.length <= MIN_SEATS}
                onClick={() => setNames(names.filter((_, j) => j !== i))}
              >
                <X size={15} aria-hidden />
              </RowButton>
            </li>
          ))}
        </ol>
        <Button size="sm" disabled={names.length >= MAX_SEATS} onClick={() => setNames([...names, ""])}>
          <Plus size={13} aria-hidden /> Add a player
        </Button>
      </section>

      <div className="w-full rounded-md border border-bone-50/10 p-5">
        <GameOptions
          game="pokerchips"
          // The room's form, for its buy-in: the money is worked out here too.
          mode="room"
          showPlayers={false}
          value={setup}
          onChange={(next) => {
            setChosen(next);
            saveSetup("pokerchips", next);
          }}
        />
      </div>
    </SetupShell>
  );
}

function RowButton({
  label,
  disabled,
  onClick,
  children,
}: {
  label: string;
  disabled: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      disabled={disabled}
      onClick={onClick}
      className="flex h-10 w-9 shrink-0 items-center justify-center rounded-lg text-bone-300 ring-1 ring-bone-50/14 hover:bg-bone-50/8 hover:text-bone-50 disabled:opacity-30"
    >
      {children}
    </button>
  );
}

/* ============================================================
   Playing
   ============================================================ */

const NOBODY: ReadonlySet<SeatId> = new Set();

function NightTable({ night, onChange }: { night: LocalNight; onChange: (night: LocalNight | null) => void }) {
  const [menuOpen, setMenuOpen] = useState(false);
  // When the position on screen was reached, for the blind clock.
  const [at, setAt] = useState(() => Date.now());
  const wide = useMediaQuery("(min-width: 900px) and (min-height: 480px)");
  useWakeLock(true);

  const { state } = night;
  const name = useMemo(() => (seat: SeatId) => night.names[seat] ?? `Seat ${seat + 1}`, [night.names]);

  const play = (move: NightMove) => {
    const now = Date.now();
    const next = applyMove(night, move, now);
    if (!next) return;
    setAt(now);
    onChange(next.night);
    say(next.events, name);
  };
  const end = () => {
    setMenuOpen(false);
    onChange({ ...night, ended: true });
  };

  return (
    // The table's colours for its sheets too, which are drawn beside it.
    <div data-game="pokerchips" className="contents">
      <ChipsScreen
        state={state}
        position={state}
        now={at}
        seat={null}
        shared
        wide={wide}
        name={name}
        away={NOBODY}
        runsTable
        leaderName="the leader"
        canUndo={night.history.length > 0}
        onAction={(action) => play({ t: "action", action })}
        onAdmin={(action) => play({ t: "admin", action })}
        onUndo={() => play({ t: "undo" })}
        onDeal={() => play({ t: "deal" })}
        onSettings={() => setMenuOpen(true)}
        toolsFooter={<EndTheNight onEnd={end} />}
        gameOver={
          state.winner !== null ? (
            <div className="flex flex-col items-center gap-3 py-2">
              <p className="text-lg font-bold text-brass-200">{name(state.winner)} wins every chip</p>
              <Button tone="primary" className="w-full" onClick={end}>
                See the results
              </Button>
            </div>
          ) : null
        }
      />

      <InfoSheet open={menuOpen} title="This night" onClose={() => setMenuOpen(false)} side="right">
        <div className="flex flex-col gap-3">
          <p className="text-sm text-bone-300">
            Saved on this phone after every move: leaving this page keeps it.
          </p>
          <Link href="/" className={buttonVariants({})}>
            Back to the games
          </Link>
          <EndTheNight onEnd={end} />
        </div>
      </InfoSheet>
    </div>
  );
}

function EndTheNight({ onEnd }: { onEnd: () => void }) {
  return (
    <EndGameAction
      onEnd={onEnd}
      tone="danger"
      label="End the night"
      question="End the night and see the results?"
      note="You can still come back to the table."
      confirmLabel="End the night"
      cancelLabel="Keep playing"
    />
  );
}

/** The table's news, said as toasts, by name: nobody here is "you". */
function say(events: readonly GameEvent[], name: (seat: SeatId) => string) {
  for (const e of events) {
    if (e.t !== "announce") continue;
    announce(e.actor === undefined ? e.text : `${name(e.actor)} ${e.text}`, e.tone);
  }
}

/* ============================================================
   The end of the night
   ============================================================ */

function NightResults({ night, onChange }: { night: LocalNight; onChange: (night: LocalNight | null) => void }) {
  const settlement = nightSettlement(night);
  const over = night.state.winner !== null;
  return (
    <SetupShell
      game="pokerchips"
      footer={
        <>
          {over ? null : (
            <Button tone="primary" className="w-full max-w-xs" onClick={() => onChange({ ...night, ended: false })}>
              Back to the table
            </Button>
          )}
          {/* A flex column, so the button is as wide as the one above it. */}
          <div className="flex w-full max-w-xs flex-col">
            <EndGameAction
              onEnd={() => onChange(null)}
              size="sm"
              label="Start a new night"
              question="Start a new night?"
              note="These results are cleared from this phone."
              confirmLabel="New night"
              cancelLabel="Keep them"
            />
          </div>
          <Link href="/" className="text-link">
            ← Back to the games
          </Link>
        </>
      }
    >
      <h1 className="font-title text-[clamp(2.4rem,9vw,3.4rem)] leading-none font-light text-bone-50">
        The night&rsquo;s results
      </h1>
      <NightSummary rows={nightRows(night)} />
      {settlement ? <SettleUp settlement={settlement} you="" /> : null}
    </SetupShell>
  );
}
