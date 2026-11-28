"use client";

/**
 * A no-limit betting bar, for any game that bets chips.
 *
 * Laid out by importance (the user, 2026-11-28: "steppers … and then
 * secondary fold and check buttons"):
 *
 *  1. the amount you would bet, large, with − and + either side of it;
 *  2. quick sizes for it (½ pot, Pot, All in), small;
 *  3. ONE primary button that bets that amount, saying the amount;
 *  4. Fold and Check (or Call) under it, quieter, side by side.
 *
 * So the number you are choosing and the button that commits it sit
 * together, and nothing has to be opened first to bet. A seat that cannot
 * bet or raise (it can only call, or call all in) has no amount to choose:
 * there Check or Call is the main button and Fold sits beside it.
 *
 * Plain numbers in, one action out. It knows nothing about cards or about
 * which game it is in; the figures are the betting engine's
 * (`_shared/holdemBetting.ts`), worked out by the caller.
 */

import { useState } from "react";
import type { BetAction } from "@/games/_shared/holdemBetting";
import { NumberStepper } from "@/ui/primitives/NumberStepper";

/** Quick sizes for a bet or raise, clamped to what the seat may do. */
export function betPresets(pot: number, range: { min: number; max: number }) {
  const clamp = (n: number) => Math.max(range.min, Math.min(range.max, Math.round(n)));
  return [
    { label: "½ pot", to: clamp(pot * 0.5) },
    { label: "Pot", to: clamp(pot) },
    { label: "All in", to: range.max },
  ];
}

export type BarAction = BetAction | { t: "allIn" };

export interface BetControlsProps {
  /** What the legal moves are, from the engine. */
  canFold: boolean;
  canCheck: boolean;
  canCall: boolean;
  /** The bet or raise range, or null when this seat may not bet or raise. */
  range: { min: number; max: number } | null;
  /** "bet" when nobody has bet yet this street, else "raise". */
  verb: "bet" | "raise";
  toCall: number;
  /** Chips behind: a call of all of them is said as all in. */
  stack: number;
  pot: number;
  bigBlind: number;
  /** A phone on its side: the same bar, in less height. */
  compact?: boolean;
  onAction: (action: BarAction) => void;
}

const n = (v: number) => v.toLocaleString();

export function BetControls({
  canFold,
  canCheck,
  canCall,
  range,
  verb,
  toCall,
  stack,
  pot,
  bigBlind,
  compact = false,
  onAction,
}: BetControlsProps) {
  const [amount, setAmount] = useState(range?.min ?? 0);
  const callAllIn = canCall && toCall >= stack;
  const allIn = range !== null && amount >= range.max;

  const primary = `flex w-full flex-col items-center justify-center rounded-2xl bg-linear-to-b from-brass-300 to-brass-500 px-4 font-extrabold text-felt-950 shadow-e2 hover:from-brass-200 hover:to-brass-400 active:from-brass-400 active:to-brass-500 ${compact ? "min-h-12 py-1.5" : "min-h-16 py-2"}`;
  const secondary = `flex min-w-0 flex-1 flex-col items-center justify-center rounded-xl bg-bone-50/6 px-2 text-base font-semibold text-bone-200 ring-1 ring-bone-50/16 hover:bg-bone-50/12 hover:text-bone-50 active:bg-bone-50/16 ${compact ? "min-h-11 py-1" : "min-h-13 py-2"}`;

  const fold = canFold ? (
    <button type="button" onClick={() => onAction({ t: "fold" })} className={secondary}>
      Fold
    </button>
  ) : null;
  const checkOrCall = (style: string) =>
    canCheck ? (
      <button type="button" onClick={() => onAction({ t: "check" })} className={style}>
        Check
      </button>
    ) : canCall ? (
      <button type="button" onClick={() => onAction({ t: "call" })} className={style}>
        <span className="tnum">Call {n(toCall)}</span>
        {callAllIn ? <span className="text-[11px] font-bold opacity-80">all in</span> : null}
      </button>
    ) : null;

  // Nothing to size: call (or check) is the decision, fold the other one.
  if (!range) {
    return (
      <div className="flex w-full flex-col gap-2">
        {checkOrCall(primary + " text-lg")}
        {fold ? <div className="flex gap-2">{fold}</div> : null}
      </div>
    );
  }

  const Verb = verb === "bet" ? "Bet" : "Raise to";
  // Lit: the size the amount is at. Two that come to the same amount (half
  // the pot and the pot, both below the least raise) light only the first.
  const presets = betPresets(pot, range);
  const picked = presets.findIndex((p) => p.to === amount);
  return (
    <div className={`flex w-full flex-col ${compact ? "gap-1.5" : "gap-2.5"}`}>
      <div className="flex flex-col items-center gap-2">
        <NumberStepper
          value={amount}
          min={range.min}
          max={range.max}
          step={bigBlind}
          snap
          editable
          onChange={setAmount}
          label="chips"
          format={n}
          size={compact ? "sm" : "lg"}
        />
        <div className="flex w-full justify-center gap-2">
          {presets.map((preset, i) => (
            <button
              key={preset.label}
              type="button"
              aria-pressed={i === picked}
              onClick={() => setAmount(preset.to)}
              className={`min-h-9 flex-1 rounded-full px-3 text-xs font-bold ring-1 ${
                i === picked
                  ? "bg-brass-400/18 text-brass-200 ring-brass-400/60"
                  : "bg-bone-50/4 text-bone-300 ring-bone-50/12 hover:bg-brass-400/12 hover:text-brass-300"
              }`}
            >
              {preset.label}
            </button>
          ))}
        </div>
      </div>

      <button
        type="button"
        onClick={() => onAction(verb === "bet" ? { t: "bet", to: amount } : { t: "raise", to: amount })}
        className={primary}
      >
        <span className={`tnum ${compact ? "text-base" : "text-lg"}`}>
          {allIn ? `All in · ${n(amount)}` : `${Verb} ${n(amount)}`}
        </span>
      </button>

      <div className="flex gap-2">
        {fold}
        {checkOrCall(secondary)}
      </div>
    </div>
  );
}
