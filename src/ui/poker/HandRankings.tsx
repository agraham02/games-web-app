"use client";

/**
 * Poker's hands, best first: each one's name, one plain sentence, and five
 * cards that make it. For both poker games — digital Poker lights the hand
 * you hold; Poker Chips, played with real cards, only lists them.
 *
 * The cards are small faces drawn here rather than the table's `CardFace`,
 * which is built at hand size for the felt: these sit five to a row in a
 * phone-width sheet and only need a rank and a suit to be read. The cards
 * that only fill out the five (a pair's three kickers) are dimmed, so the
 * eye goes to the ones that make the hand.
 */

import { isRed, parseCard, SUIT_GLYPH, SUIT_NAME } from "@/games/_shared/cards";
import { HAND_CATEGORY_INFO, type HandCategory } from "@/games/poker/hand";

function MiniCard({ id, dim = false }: { id: string; dim?: boolean }) {
  const { suit, rank } = parseCard(id);
  return (
    <span
      className={`tnum inline-flex h-9 w-7 flex-col items-center justify-center rounded-[5px] bg-bone-50 text-[13px] leading-none font-bold ring-1 ring-felt-950/15 ${
        dim ? "opacity-35 saturate-0" : "shadow-e1"
      }`}
      style={{ color: isRed(suit) ? "var(--color-suit-red)" : "var(--color-suit-ink)" }}
    >
      <span>{rank}</span>
      <span aria-hidden className="text-[12px]">
        {SUIT_GLYPH[suit]}
      </span>
    </span>
  );
}

const spoken = (id: string) => {
  const { suit, rank } = parseCard(id);
  return `${rank} of ${SUIT_NAME[suit]}`;
};

function exampleLabel(example: readonly string[], makes: number): string {
  const hand = `For example: ${example.slice(0, makes).map(spoken).join(", ")}`;
  const rest = example.slice(makes);
  return rest.length ? `${hand}; with ${rest.map(spoken).join(", ")} not counting` : hand;
}

export function HandRankingsList({ current = null }: { current?: HandCategory | null }) {
  return (
    <ol aria-label="Hands, best first" className="flex flex-col gap-2">
      {HAND_CATEGORY_INFO.map((entry, i) => {
        const lit = entry.category === current;
        return (
          <li
            key={entry.category}
            aria-current={lit ? "true" : undefined}
            className={`flex flex-col gap-2 rounded-xl px-3 py-2.5 ${
              lit ? "bg-brass-400/20 ring-1 ring-brass-400/50" : "bg-bone-50/4"
            }`}
          >
            <div className="flex items-baseline gap-2">
              <span className="tnum w-4 shrink-0 text-xs font-bold text-bone-500">{i + 1}</span>
              <div className="flex min-w-0 flex-col">
                <span className={`text-sm font-semibold ${lit ? "text-brass-300" : "text-bone-100"}`}>
                  {entry.name}
                  {lit ? <span className="ml-2 text-[11px] font-bold text-brass-300">your hand</span> : null}
                </span>
                <span className="text-xs text-bone-400">{entry.meaning}</span>
              </div>
            </div>
            <div role="img" aria-label={exampleLabel(entry.example, entry.makes)} className="ml-6 flex gap-1">
              {entry.example.map((id, at) => (
                <MiniCard key={id} id={id} dim={at >= entry.makes} />
              ))}
            </div>
          </li>
        );
      })}
    </ol>
  );
}

/** What the list is about, said once above it. */
export function HandRankingsIntro() {
  return (
    <p className="mb-3 text-xs text-bone-400">
      Best hand at the top. You make your best five cards from your two and the five on the table. If two
      players have the same hand, the higher cards win.
    </p>
  );
}

/** Plain-words meanings for the words a poker table uses without explaining. */
export const POKER_GLOSSARY: ReadonlyArray<readonly [string, string]> = [
  ["Dealer (D)", "Marks who deals this hand. It moves one seat each hand, and whoever holds it acts last after the flop."],
  ["Small blind (SB) and big blind (BB)", "The two players left of the dealer must put chips in before seeing their cards, so every hand has something to win."],
  ["Current bet", "What everyone still in has to have put in this round. Each round — before the flop, the flop, the turn, the river — starts again at nothing."],
  ["Check", "Stay in without putting chips in. Only possible when nobody has bet this round."],
  ["Call", "Put in just enough to match the current bet."],
  ["Bet / Raise to", "Put chips in, or more than the current bet; everyone else must match it or fold."],
  ["Fold", "Give up the hand. You lose what you have already put in, but nothing more."],
  ["All in", "Putting in every chip you have. You can only win as much from each player as you put in yourself."],
  ["Side pot", "When someone is all in, the chips they could not match go into a separate pot they cannot win."],
];

export function PokerGlossary() {
  return (
    <>
      <h4 className="mt-5 mb-2 font-display text-[13px] tracking-wide text-brass-300">Table words</h4>
      <dl className="flex flex-col gap-1.5">
        {POKER_GLOSSARY.map(([term, meaning]) => (
          <div key={term} className="rounded-lg bg-bone-50/4 px-3 py-2">
            <dt className="text-sm font-semibold text-bone-100">{term}</dt>
            <dd className="text-[11px] text-bone-400">{meaning}</dd>
          </div>
        ))}
      </dl>
    </>
  );
}
