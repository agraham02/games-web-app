"use client";

/**
 * A no-limit betting bar, for any game that bets chips: Fold · Check or
 * Call · Bet or Raise · All in, with a stepper and quick sizes for the bet.
 *
 * Plain numbers in, one action out. It knows nothing about cards or about
 * which game it is in, so Poker Chips (and, next, digital Poker's own panel)
 * can share it. The figures it needs are the betting engine's
 * (`_shared/holdemBetting.ts`); the caller works them out.
 */

import { useEffect, useState } from "react";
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
  onAction: (action: BarAction) => void;
}

/** How long an armed All in waits for its second tap. */
const ARM_MS = 3000;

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
  onAction,
}: BetControlsProps) {
  const [sizing, setSizing] = useState(false);
  const [amount, setAmount] = useState(range?.min ?? 0);
  // All in is a real-money-sized tap on a phone: it takes two. The first
  // arms it, and it disarms itself if the second does not come.
  const [armed, setArmed] = useState(false);
  useEffect(() => {
    if (!armed) return;
    const t = setTimeout(() => setArmed(false), ARM_MS);
    return () => clearTimeout(t);
  }, [armed]);

  const callAllIn = canCall && toCall >= stack;
  const Verb = verb === "bet" ? "Bet" : "Raise to";

  // Every choice the same size and weight: the button you are shown first
  // is not the one you are being told to press.
  const choice =
    "flex min-h-14 flex-1 flex-col items-center justify-center rounded-xl bg-bone-50/8 px-2 py-2.5 text-base font-bold text-bone-100 ring-1 ring-bone-50/18 hover:bg-brass-400/15 hover:text-brass-300 active:bg-brass-400/20 short:min-h-11 short:py-1.5";

  return (
    <div className="flex w-full flex-col gap-3">
      {sizing && range ? (
        <div className="flex flex-col items-center gap-2 rounded-2xl bg-felt-950/50 p-3 ring-1 ring-bone-50/8">
          <NumberStepper
            value={amount}
            min={range.min}
            max={range.max}
            step={bigBlind}
            snap
            editable
            onChange={setAmount}
            label="chips"
            format={(v) => v.toLocaleString()}
          />
          <div className="flex w-full gap-2">
            {betPresets(pot, range).map((preset) => (
              <button
                key={preset.label}
                type="button"
                onClick={() => setAmount(preset.to)}
                className="min-h-10 flex-1 rounded-full bg-bone-50/6 px-3 text-xs font-bold text-bone-300 ring-1 ring-bone-50/14 hover:bg-brass-400/15 hover:text-brass-300"
              >
                {preset.label}
              </button>
            ))}
          </div>
          <div className="flex w-full gap-2">
            <button type="button" onClick={() => setSizing(false)} className={choice}>
              Back
            </button>
            <button
              type="button"
              onClick={() => onAction(verb === "bet" ? { t: "bet", to: amount } : { t: "raise", to: amount })}
              className={`${choice} bg-brass-400/18 text-brass-200 ring-brass-400/50`}
            >
              <span className="tnum">
                {Verb} {amount.toLocaleString()}
              </span>
              {amount >= range.max ? <span className="text-[11px] font-semibold text-warn">all in</span> : null}
            </button>
          </div>
        </div>
      ) : (
        <div className="grid grid-cols-2 gap-2">
          {canFold ? (
            <button type="button" onClick={() => onAction({ t: "fold" })} className={choice}>
              Fold
            </button>
          ) : null}
          {canCheck ? (
            <button type="button" onClick={() => onAction({ t: "check" })} className={choice}>
              Check
            </button>
          ) : null}
          {canCall ? (
            <button type="button" onClick={() => onAction({ t: "call" })} className={choice}>
              <span className="tnum">Call {toCall.toLocaleString()}</span>
              {callAllIn ? <span className="text-[11px] font-semibold text-warn">all in</span> : null}
            </button>
          ) : null}
          {range ? (
            <button
              type="button"
              onClick={() => {
                setAmount(range.min);
                setSizing(true);
              }}
              className={choice}
            >
              {verb === "bet" ? "Bet…" : "Raise…"}
            </button>
          ) : null}
          {range ? (
            <button
              type="button"
              onClick={() => {
                if (!armed) return setArmed(true);
                setArmed(false);
                onAction({ t: "allIn" });
              }}
              // Beside Raise when that leaves no gap, across the row when it does.
              className={`${choice} ${[canFold, canCheck, canCall, true].filter(Boolean).length % 2 === 0 ? "col-span-2" : ""} ${armed ? "bg-warn/20 text-bone-50 ring-warn" : ""}`}
            >
              <span className="tnum">{armed ? `Tap again: all in for ${range.max.toLocaleString()}` : "All in"}</span>
            </button>
          ) : null}
        </div>
      )}
    </div>
  );
}
