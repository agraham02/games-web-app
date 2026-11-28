/**
 * The end of a Poker Chips night: what each player bought in for, what they
 * finished with, and the difference. Chips only — who pays whom, when the
 * chips were money, is `SettleUp`'s.
 */

import { chips } from "./pieces";

export interface NightRow {
  key: string;
  name: string;
  /** Who sat in this seat before them. */
  earlier?: readonly string[];
  /** Every chip bought: the starting stack and any rebuys. */
  bought: number;
  final: number;
  yours?: boolean;
}

export function NightSummary({ rows, className }: { rows: readonly NightRow[]; className?: string }) {
  const ordered = [...rows].sort((a, b) => b.final - b.bought - (a.final - a.bought));
  return (
    <section aria-label="Chip summary" className={`flex w-full flex-col gap-2 ${className ?? ""}`}>
      <span className="eyebrow">Chips</span>
      <table className="w-full border-separate border-spacing-y-1 text-left">
        <thead>
          <tr className="text-[11px] font-semibold text-bone-400">
            {/* The names get the room: on a small phone the headings had
                it, and "Bartholomew" read "Bartho…". */}
            <th scope="col" className="w-[40%] px-2 font-semibold">
              Player
            </th>
            <th scope="col" className="px-2 text-right font-semibold">
              Bought
            </th>
            <th scope="col" className="px-2 text-right font-semibold">
              Ended
            </th>
            <th scope="col" className="px-2 text-right font-semibold">
              +/−
            </th>
          </tr>
        </thead>
        <tbody>
          {ordered.map((row) => {
            const net = row.final - row.bought;
            const cell = `tnum py-1.5 px-2 text-right text-[13px] ${row.yours ? "bg-brass-400/12" : "bg-bone-50/5"}`;
            return (
              <tr key={row.key}>
                <th
                  scope="row"
                  className={`max-w-0 rounded-l-lg py-1.5 px-2 text-[13px] font-semibold text-bone-100 ${row.yours ? "bg-brass-400/12" : "bg-bone-50/5"}`}
                >
                  <span className="block truncate">{row.name}</span>
                  {row.earlier && row.earlier.length > 0 ? (
                    <span className="block truncate text-[11px] font-normal text-bone-400">
                      after {row.earlier.join(", ")}
                    </span>
                  ) : null}
                </th>
                <td className={`${cell} text-bone-300`}>{chips(row.bought)}</td>
                <td className={`${cell} text-bone-100`}>{chips(row.final)}</td>
                <td
                  className={`${cell} rounded-r-lg font-bold ${net > 0 ? "text-win" : net < 0 ? "text-bone-300" : "text-bone-400"}`}
                >
                  {net > 0 ? "+" : net < 0 ? "−" : ""}
                  {chips(Math.abs(net))}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </section>
  );
}
