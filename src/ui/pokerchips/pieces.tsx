"use client";

/**
 * The parts of a Poker Chips table: the pot, whose turn it is, everybody's
 * stack, and the panel under your thumb for whatever the hand needs next.
 *
 * `ChipsScreen` lays them out. They take plain state and callbacks, so a
 * room's phone, a table screen on the wall and a phone passed round the
 * table are the same pieces.
 */

import { useEffect, useState } from "react";
import type { SeatId } from "@/engine/types";
import { amountToCall, betLevel, betRange, positionBadge } from "@/games/_shared/holdemBetting";
import { blindStatus, type Blinds } from "@/games/pokerchips/blinds";
import { boardHint, logLine, potShowing } from "@/games/pokerchips/describe";
import { dealable, legalActions, potName } from "@/games/pokerchips/rules";
import type { ChipsAction, ChipsAdminAction, ChipsState } from "@/games/pokerchips/types";
import { BetControls } from "@/ui/poker/BetControls";
import { AnimatedNumber } from "@/ui/primitives/AnimatedNumber";
import { Button } from "@/ui/primitives/Button";
import { useMediaQuery } from "@/ui/useMediaQuery";

export const chips = (n: number) => Math.round(n).toLocaleString();

export type NameOf = (seat: SeatId) => string;

/* ============================================================
   The middle of the table
   ============================================================ */

export function PotBanner({ state, now, large = false }: { state: ChipsState; now: number; large?: boolean }) {
  const pot = potShowing(state);
  return (
    <section aria-label="Pot" className="flex flex-col items-center gap-1 pt-2 short:gap-0 short:pt-0">
      <span className="eyebrow">Pot</span>
      <AnimatedNumber
        value={pot}
        format={chips}
        className={`tnum font-title font-light text-brass-200 ${large ? "text-[clamp(4rem,12vw,9rem)] leading-none" : "text-5xl short:text-3xl"}`}
      />
      {state.phase === "betting" && betLevel(state) > 0 ? (
        <span className={`tnum text-bone-400 ${large ? "text-lg" : "text-xs"}`}>
          Bet to match: {chips(betLevel(state))}
        </span>
      ) : null}
      <BlindLine state={state} now={now} large={large} />
    </section>
  );
}

const blindsText = (b: Blinds) =>
  `${chips(b.smallBlind)}/${chips(b.bigBlind)}${b.ante > 0 ? `, ante ${chips(b.ante)}` : ""}`;

/**
 * The blind timer: counting down to the next level, then saying the next
 * hand is dearer. `now` is the driver's time when this state was read.
 */
function BlindLine({ state, now, large }: { state: ChipsState; now: number; large: boolean }) {
  const status = blindStatus(state, now);
  if (!status) return null;
  const className = `tnum text-center ${large ? "text-lg" : "text-xs"}`;
  const due = (
    <span className={`${className} font-bold text-warn`}>Blinds go up next hand: {blindsText(status.next)}</span>
  );
  if (status.kind === "due") return due;
  return (
    <Countdown
      key={`${now}:${status.msLeft}:${status.running}`}
      msLeft={status.msLeft}
      running={status.running}
      done={due}
    >
      {(left) => (
        <span className={`${className} text-bone-400`}>
          Blinds {blindsText(status.next)} in {left}
          {status.running ? "" : " (clock stopped)"}
        </span>
      )}
    </Countdown>
  );
}

const clockText = (ms: number) => {
  const s = Math.ceil(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};

/** Counts `msLeft` down on this screen's own clock from when it appeared. */
function Countdown({
  msLeft,
  running,
  done,
  children,
}: {
  msLeft: number;
  running: boolean;
  done: React.ReactNode;
  children: (left: string) => React.ReactNode;
}) {
  const [left, setLeft] = useState(msLeft);
  useEffect(() => {
    if (!running) return;
    const started = Date.now();
    const t = setInterval(() => setLeft(Math.max(0, msLeft - (Date.now() - started))), 500);
    return () => clearInterval(t);
  }, [msLeft, running]);
  return left <= 0 ? done : children(clockText(left));
}

export function StatusLine({
  state,
  me,
  name,
  away,
  runsTable,
  pausedBy,
  shared = false,
  large = false,
  onActFor,
}: {
  state: ChipsState;
  me: SeatId | null;
  name: NameOf;
  away: ReadonlySet<SeatId>;
  runsTable: boolean;
  /** Who is said to have paused the table: a name, "The leader", or null
   * on a phone the table shares. */
  pausedBy: string | null;
  /** On a shared phone the line says whose turn it is, to hand it to them. */
  shared?: boolean;
  large?: boolean;
  onActFor: (seat: SeatId, action: ChipsAction) => void;
}) {
  const hint = boardHint(state);
  const seat = state.phase === "betting" ? (state.toAct[0] ?? null) : null;
  let line: string | null = null;
  if (state.paused) line = pausedBy === null ? "The table is paused." : `${pausedBy} paused the table.`;
  else if (seat !== null && seat === me) line = "Your turn.";
  else if (seat !== null && shared) line = `${name(seat)}'s turn.`;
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
        <p
          className={`font-semibold ${large ? "text-3xl" : "text-base"} ${seat === me && !state.paused ? "text-brass-200" : "text-bone-200"}`}
        >
          {line}
        </p>
      ) : null}
      {hint ? <p className={`text-bone-400 ${large ? "text-xl" : "text-sm"}`}>{hint}</p> : null}
      {forThem.length > 0 ? (
        <div className="flex flex-wrap justify-center gap-2">
          {forThem.map((a) => (
            <Button key={a.t} size="sm" onClick={() => onActFor(seat!, a)}>
              {a.t === "call" ? `Call ${chips(amountToCall(state, seat!))}` : a.t === "check" ? "Check" : "Fold"} for{" "}
              {name(seat!)}
            </Button>
          ))}
        </div>
      ) : null}
    </section>
  );
}

export function SeatList({
  state,
  me,
  name,
  away,
  large = false,
}: {
  state: ChipsState;
  me: SeatId | null;
  name: NameOf;
  away: ReadonlySet<SeatId>;
  large?: boolean;
}) {
  const onTurn = state.phase === "betting" ? state.toAct[0] : undefined;
  const seats = Array.from({ length: state.seats }, (_, s) => s);
  return (
    <ul
      aria-label="Players"
      className={large ? "grid w-full grid-cols-1 content-start gap-2 xl:grid-cols-2" : "flex flex-col gap-1.5"}
    >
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
            aria-current={onTurn === seat ? "true" : undefined}
            className={`flex items-center gap-3 rounded-xl px-3 ring-1 ${large ? "py-4 text-xl" : "py-2.5 short:py-1.5"} ${
              onTurn === seat ? "bg-brass-400/12 ring-brass-400/60" : "bg-bone-50/4 ring-bone-50/8"
            } ${folded || status === "Sitting out" ? "opacity-55" : ""}`}
          >
            <span className="flex min-w-0 flex-1 items-center gap-2">
              <span className={`truncate font-semibold ${seat === me ? "text-brass-200" : "text-bone-100"}`}>
                {name(seat)}
              </span>
              {badge ? (
                <span
                  className={`rounded-full bg-brass-400 px-1.5 py-0.5 font-extrabold text-felt-950 ${large ? "text-sm" : "text-[10px]"}`}
                >
                  {badge}
                </span>
              ) : null}
              {away.has(seat) ? (
                <span className={`font-semibold text-warn ${large ? "text-sm" : "text-[11px]"}`}>not connected</span>
              ) : null}
            </span>
            {status ? <span className={`text-bone-400 ${large ? "text-base" : "text-xs"}`}>{status}</span> : null}
            {bet > 0 ? (
              <span
                className={`tnum rounded-full bg-felt-800 px-2 py-0.5 font-bold text-brass-200 ${large ? "text-base" : "text-xs"}`}
              >
                bet {chips(bet)}
              </span>
            ) : null}
            <span className={`tnum text-right font-bold text-bone-100 ${large ? "w-28 text-2xl" : "w-20"}`}>
              {chips(state.stacks[seat] ?? 0)}
            </span>
          </li>
        );
      })}
    </ul>
  );
}

/* ============================================================
   What the hand needs next
   ============================================================ */

/** The stack and the betting buttons of the seat this screen is playing. */
export function HeroPanel({
  state,
  seat,
  owner,
  canAct,
  onAction,
}: {
  state: ChipsState;
  seat: SeatId;
  /** Whose these are, on a phone the table shares; absent on your own. */
  owner?: string;
  canAct: boolean;
  onAction: (action: ChipsAction) => void;
}) {
  const stack = state.stacks[seat] ?? 0;
  const inThisStreet = state.streetCommitted[seat] ?? 0;
  const legal = canAct ? legalActions(state, seat) : [];
  const has = (t: ChipsAction["t"]) => legal.some((a) => a.t === t);
  const range = has("bet") || has("raise") ? betRange(state, seat) : null;
  // The `short:` breakpoint: a phone on its side.
  const short = useMediaQuery("(max-height: 559.98px)");

  return (
    <div className="flex flex-col gap-3 short:gap-2">
      <div className="flex items-end justify-between gap-3">
        <div className="flex min-w-0 flex-col">
          <span className="eyebrow truncate">{owner ? `${owner}'s stack` : "Your stack"}</span>
          <AnimatedNumber
            value={stack}
            format={chips}
            className="tnum font-title text-4xl font-light text-bone-50 short:text-2xl"
          />
        </div>
        {inThisStreet > 0 ? (
          <div className="flex flex-col items-end">
            <span className="eyebrow">{owner ? "Bet" : "Your bet"}</span>
            <span className="tnum text-xl font-bold text-brass-200">{chips(inThisStreet)}</span>
          </div>
        ) : null}
      </div>
      {canAct && legal.length > 0 ? (
        <BetControls
          // A fresh bar for every decision: a half-set raise must not
          // survive into the next street.
          key={`${state.hand}:${state.street}:${state.log.length}`}
          canFold={has("fold")}
          canCheck={has("check")}
          canCall={has("call")}
          range={range}
          verb={has("bet") ? "bet" : "raise"}
          toCall={amountToCall(state, seat)}
          stack={stack}
          pot={potShowing(state)}
          bigBlind={state.bigBlind}
          compact={short}
          onAction={onAction}
        />
      ) : null}
    </div>
  );
}

export function AwardPanel({
  state,
  name,
  runsTable,
  leaderName,
  onAward,
}: {
  state: ChipsState;
  name: NameOf;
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
  name: NameOf;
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
        <span className="tnum">{chips(current.pot.amount)}</span>)? Pick more than one to split it.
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
        {picked.length > 1
          ? `Split between ${picked.length}`
          : picked.length === 1
            ? `Pay ${name(picked[0]!)}`
            : "Pick the winner"}
      </Button>
    </div>
  );
}

export function HandOverPanel({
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
  name: NameOf;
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
              Rebuy {name(seat)} ({chips(state.startingStack)})
            </Button>
          ))}
        </div>
      ) : null}
      {runsTable ? (
        <Button tone="primary" disabled={!canDeal || state.paused} onClick={onDeal}>
          {state.paused ? "Resume play to deal" : canDeal ? `Deal hand ${state.hand + 1}` : "Needs 2 players with chips"}
        </Button>
      ) : (
        <p className="py-1 text-center text-sm text-bone-400">Waiting for {leaderName} to deal the next hand.</p>
      )}
    </div>
  );
}
