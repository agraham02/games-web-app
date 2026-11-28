/** A room's `NightSummary`: the server's chip tally, said from this chair. */

import type { TallyView } from "@/session/protocol";
import type { SessionId } from "@/session/room";
import { NightSummary } from "@/ui/pokerchips/NightSummary";

export function ChipsTally({ tally, you, className }: { tally: TallyView; you: SessionId; className?: string }) {
  return (
    <NightSummary
      className={className}
      rows={tally.rows.map((r, i) => ({
        key: `${r.session}:${i}`,
        name: r.session === you ? "You" : r.name,
        earlier: r.earlier,
        bought: r.bought,
        final: r.final,
        yours: r.session === you,
      }))}
    />
  );
}
