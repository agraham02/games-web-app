"use client";

/** Poker Chips' sheets: the leader's table tools, the hand history, and which hand beats which. */

import { useState } from "react";
import type { SeatId } from "@/engine/types";
import { handHistory, undoPreview } from "@/games/pokerchips/describe";
import { MAX_STACK, validateAdmin } from "@/games/pokerchips/rules";
import type { ChipsAdminAction, ChipsState } from "@/games/pokerchips/types";
import { InfoSheet } from "@/ui/disclosure";
import { HandRankingsIntro, HandRankingsList, PokerGlossary } from "@/ui/poker/HandRankings";
import { Button } from "@/ui/primitives/Button";
import { NumberStepper } from "@/ui/primitives/NumberStepper";
import { chips, type NameOf } from "./pieces";

/**
 * The hands, best first, with an example of each. The cards are real and on
 * the table, so nothing is lit: this is the list to settle "does a flush
 * beat a straight?" with.
 */
export function HandRankingsSheet({ open, onClose }: { open: boolean; onClose: () => void }) {
  return (
    <InfoSheet open={open} title="Hand rankings" onClose={onClose} side="right">
      <HandRankingsIntro />
      <HandRankingsList />
      <PokerGlossary />
    </InfoSheet>
  );
}

export function HistorySheet({
  open,
  onClose,
  state,
  name,
}: {
  open: boolean;
  onClose: () => void;
  state: ChipsState;
  name: NameOf;
}) {
  const { hands, trimmed } = handHistory(state, name);
  return (
    <InfoSheet open={open} title="Hand history" onClose={onClose} side="right">
      {hands.length === 0 ? (
        <p className="text-sm text-bone-400">Nothing yet: the first hand has not been dealt.</p>
      ) : (
        <div className="flex flex-col gap-4">
          {hands.map((h) => (
            <section key={h.hand} aria-label={`Hand ${h.hand}`} className="flex flex-col gap-1">
              <span className="eyebrow">Hand {h.hand}</span>
              <ol className="flex flex-col gap-0.5 text-xs text-bone-300">
                {h.lines.map((line, i) => (
                  <li key={i}>{line}</li>
                ))}
              </ol>
            </section>
          ))}
          {trimmed ? <p className="text-[11px] text-bone-500">Older hands are no longer kept.</p> : null}
        </div>
      )}
    </InfoSheet>
  );
}

export function ToolsSheet({
  open,
  onClose,
  state,
  name,
  canUndo,
  onUndo,
  onAdmin,
  footer,
}: {
  open: boolean;
  onClose: () => void;
  state: ChipsState;
  name: NameOf;
  canUndo: boolean;
  onUndo: () => void;
  onAdmin: (action: ChipsAdminAction) => void;
  /** Whatever the table adds at the bottom (a shared phone's "End the night"). */
  footer?: React.ReactNode;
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
                  <span className="tnum text-sm text-bone-300">{chips(state.stacks[seat] ?? 0)}</span>
                </div>
                {editingThis ? (
                  <div className="flex flex-col items-center gap-2">
                    <NumberStepper
                      value={value}
                      min={0}
                      max={MAX_STACK}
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

        {footer}
      </div>
    </InfoSheet>
  );
}
