// @vitest-environment node

/**
 * The claim under test is a security property, not a rendering one: after
 * redaction, nothing a viewer receives names a piece they are not allowed
 * to identify. So the assertions here are mostly of the form "this real id
 * appears nowhere in the payload", checked against real game states rather
 * than hand-built fixtures — a fixture can only ever contain the leaks I
 * already thought of.
 */

import { describe, expect, it } from "vitest";
import { createRng } from "@/engine/rng";
import type { GameDefinition, GameEvent, PieceId, PlacementMap } from "@/engine/types";
import type { MindMeldState } from "@/games/mindmeld/types";
import { createSpades } from "@/games/spades/rules";
import { createPoker } from "@/games/poker/rules";
import { createDominoes } from "@/games/dominoes/rules";
import { createRummy } from "@/games/rummy/rules";
import { GAME_IDS, GAMES, type GameId } from "./registry";
import { GameSession } from "./GameSession";
import { TestClock } from "./clock";
import { isSentinel, projectEvents, redactPlacements, withFacing } from "./redact";
import { PROTOCOL_VERSION, type ServerMessage } from "./protocol";
import { RoomRegistry } from "@/server/RoomRegistry";
import type { Connection } from "@/server/RoomRuntime";
import { makePeer, Router, type Peer } from "@/server/router";

/** Deals a real game and returns the true placements plus piece meta. */
function dealt(definition: ReturnType<typeof createSpades>, seats: number, seed: number) {
  const rng = createRng(seed);
  const base = definition.setup({ seats, rng });
  const { state } = definition.startRound!(base, rng);
  return { state, meta: definition.pieces(state) };
}

describe("redactPlacements", () => {
  it("replaces every face-down id and keeps every face-up one", () => {
    const spades = createSpades();
    const { state, meta } = dealt(spades, 4, 909);
    const truth = spades.placements(state, 0);
    const { placements } = redactPlacements(truth, meta);

    for (const [id, p] of Object.entries(truth)) {
      if (p.faceUp) expect(placements[id]).toBeDefined();
      else expect(placements[id]).toBeUndefined();
    }
    // Nothing survives that is neither a real face-up piece nor a stand-in.
    for (const id of Object.keys(placements)) {
      expect(isSentinel(id) || truth[id]?.faceUp).toBeTruthy();
    }
  });

  it("leaks no opponent card id at all, for any viewer", () => {
    // The headline property. Spades deals every card to a hand, so for a
    // given viewer exactly one hand may appear and three must not.
    const spades = createSpades();
    const { state, meta } = dealt(spades, 4, 4242);

    for (const viewer of [0, 1, 2, 3]) {
      const { placements } = redactPlacements(spades.placements(state, viewer), meta);
      const wire = JSON.stringify(placements);
      for (const seat of [0, 1, 2, 3]) {
        if (seat === viewer) continue;
        for (const card of state.hands[seat]!) {
          expect(wire).not.toContain(card);
        }
      }
    }
  });

  it("hides poker's undealt deck and the burnt cards", () => {
    // Poker is the game whose `playerView` returns the whole future runout
    // intact, so the placement path has to be airtight independently.
    const poker = createPoker();
    const rng = createRng(77);
    const base = poker.setup({ seats: 4, rng });
    const { state } = poker.startRound!(base, rng);
    const meta = poker.pieces(state);

    const truth = poker.placements(state, 0);
    const { placements } = redactPlacements(truth, meta);
    const wire = JSON.stringify(placements);

    const concealed = Object.entries(truth).filter(([, p]) => !p.faceUp);
    expect(concealed.length).toBeGreaterThan(0);
    for (const [id] of concealed) expect(wire).not.toContain(`"${id}"`);
  });

  it("hides the dominoes boneyard", () => {
    const dominoes = createDominoes();
    const rng = createRng(31);
    const base = dominoes.setup({ seats: 4, rng });
    const { state } = dominoes.startRound!(base, rng);
    const meta = dominoes.pieces(state);

    const { placements } = redactPlacements(dominoes.placements(state, 0), meta);
    const wire = JSON.stringify(placements);
    for (const tile of state.boneyard) expect(wire).not.toContain(`"${tile}"`);
  });

  it("preserves layout exactly — same slots, same counts, same order", () => {
    // Redaction must be invisible to the eye. If it changed `index` or
    // `count` the fan maths would spread differently and an opponent's
    // hand would visibly differ from a real one.
    const spades = createSpades();
    const { state, meta } = dealt(spades, 4, 5150);
    const truth = spades.placements(state, 0);
    const { placements } = redactPlacements(truth, meta);

    expect(Object.keys(placements)).toHaveLength(Object.keys(truth).length);

    const shape = (m: PlacementMap) =>
      Object.values(m)
        .map((p) => `${p.zone}:${p.seat ?? "-"}:${p.group ?? "-"}:${p.index}/${p.count}:${p.faceUp}`)
        .sort();
    expect(shape(placements)).toEqual(shape(truth));
  });

  it("gives every stand-in the right piece kind so it renders as itself", () => {
    // A hidden domino must still be domino-shaped: the piece layer picks
    // its renderer from `kind`.
    const dominoes = createDominoes();
    const rng = createRng(8);
    const base = dominoes.setup({ seats: 4, rng });
    const { state } = dominoes.startRound!(base, rng);
    const meta = dominoes.pieces(state);

    const { meta: standIns } = redactPlacements(dominoes.placements(state, 0), meta);
    expect(Object.keys(standIns).length).toBeGreaterThan(0);
    for (const m of Object.values(standIns)) expect(m.kind).toBe("tile");
  });
});

describe("projectEvents", () => {
  const hand = (seat: number, index: number, count: number, faceUp: boolean) => ({
    zone: "hand" as const,
    seat,
    index,
    count,
    faceUp,
  });

  it("swaps the id of a piece hidden before and after", () => {
    const before: PlacementMap = { "S-A": hand(3, 0, 2, false) };
    const after: PlacementMap = { "S-A": hand(3, 0, 2, false) };
    const events: GameEvent[] = [{ t: "flip", piece: "S-A", faceUp: false }];

    const out = projectEvents(events, before, after);
    expect(JSON.stringify(out)).not.toContain("S-A");
    expect(out).toHaveLength(1);
  });

  it("passes a piece that was public all along straight through", () => {
    const before: PlacementMap = { "S-A": { zone: "trick", index: 0, count: 1, faceUp: true } };
    const after = before;
    const events: GameEvent[] = [{ t: "highlight", piece: "S-A", on: true }];

    expect(projectEvents(events, before, after)).toEqual(events);
  });

  it("rides an unmask in front when a concealed piece is revealed", () => {
    // The case the whole design turns on: an opponent playing from a hand
    // the viewer has only ever seen the back of.
    const before: PlacementMap = {
      "S-A": hand(3, 1, 3, false),
      "S-K": hand(3, 0, 3, false),
    };
    const after: PlacementMap = {
      "S-A": { zone: "trick", index: 0, count: 1, faceUp: true },
      "S-K": hand(3, 0, 2, false),
    };
    const events: GameEvent[] = [{ t: "play", piece: "S-A", from: 3, to: "trick", faceUp: true }];

    const out = projectEvents(events, before, after);
    expect(out).toHaveLength(2);
    expect(out[0]).toEqual({
      t: "unmask",
      piece: "S-A",
      at: hand(3, 1, 3, false),
      // The stand-in the viewer is holding in that slot, which it replaces.
      replaces: "#hand:3:-:1",
    });
    // The play must name the REAL card, because the unmask just put that
    // exact id on the board for it to fly out of.
    expect(out[1]).toEqual({ t: "play", piece: "S-A", from: 3, to: "trick", faceUp: true });
    // The card still in hand stays anonymous.
    expect(JSON.stringify(out)).not.toContain("S-K");
  });

  it("unmasks at the position the piece is leaving, not the one it lands on", () => {
    // If it used the destination the card would appear on the table and
    // then animate nowhere — the fly-out is the entire point.
    const before: PlacementMap = { "D6-3": hand(2, 4, 7, false) };
    const after: PlacementMap = { "D6-3": { zone: "line", index: 0, count: 1, faceUp: true } };
    const out = projectEvents([{ t: "play", piece: "D6-3", from: 2, to: "line", faceUp: true }], before, after);

    expect(out[0]).toMatchObject({ t: "unmask", at: { zone: "hand", seat: 2, index: 4 } });
  });

  it("handles a multi-piece event, concealing only what stays concealed", () => {
    const before: PlacementMap = {
      "S-A": { zone: "trick", index: 0, count: 2, faceUp: true },
      "S-K": hand(1, 0, 1, false),
    };
    const after: PlacementMap = {
      "S-A": { zone: "collected", seat: 1, index: 0, count: 2, faceUp: false },
      "S-K": { zone: "collected", seat: 1, index: 1, count: 2, faceUp: false },
    };
    const out = projectEvents([{ t: "collect", pieces: ["S-A", "S-K"], to: 1 }], before, after);

    const wire = JSON.stringify(out);
    // S-A was public before the collect, so naming it is not a leak — the
    // viewer watched it get played. S-K never was.
    expect(wire).not.toContain("S-K");
  });

  it("conceals a piece that was not on the table before the batch at all", () => {
    // The case that leaked every poker hole card. "Not placed yet, so
    // nothing to conceal" is wrong for a deal: the card is face-down in
    // somebody else's hand the moment it lands, and naming it in the deal
    // event hands it over regardless of `faceUp: false`.
    const before: PlacementMap = {};
    const after: PlacementMap = { "H10": hand(1, 0, 2, false) };
    const out = projectEvents(
      [{ t: "deal", piece: "H10", to: 1, faceUp: false }],
      before,
      after,
    );
    expect(JSON.stringify(out)).not.toContain("H10");
    // And it is still a deal to seat 1 — the motion is unchanged, only
    // the identity is withheld.
    expect(out[0]).toMatchObject({ t: "deal", to: 1, faceUp: false });
  });

  it("still names a card dealt face-up to the viewer themselves", () => {
    const before: PlacementMap = {};
    const after: PlacementMap = { "HQ": hand(0, 0, 2, true) };
    const out = projectEvents([{ t: "deal", piece: "HQ", to: 0, faceUp: true }], before, after);
    expect(out).toEqual([{ t: "deal", piece: "HQ", to: 0, faceUp: true }]);
  });

  it("conceals a whole poker deal from every seat but the one it belongs to", () => {
    // End to end against the game that exposed the bug. Poker used to
    // place no cards at all before dealing, which is what made its
    // pre-batch placements empty and took the unsafe branch; it parks the
    // deck in the stub now, and this still has to hold.
    const poker = createPoker();
    const rng = createRng(31337);
    const base = poker.setup({ seats: 4, rng });
    const { state: after, events } = poker.startRound!(base, rng);

    for (const viewer of [0, 1, 2, 3]) {
      const out = projectEvents(
        events,
        poker.placements(base, viewer),
        poker.placements(after, viewer),
      );
      const wire = JSON.stringify(out);
      for (const [id, owner] of Object.entries(after.cardOwner)) {
        if (typeof owner !== "number" || owner === viewer) continue;
        expect(wire).not.toContain(`"${id}"`);
      }
    }
  });

  it("makes a shuffled pile anonymous without saying which stand-in is which", () => {
    // Two tiles the viewer watched on the line, swept, shuffled and dealt
    // to opponents. The viewer holds them under their real ids, so the deal
    // needs stand-ins the table has — but a stand-in paired with a real id
    // would say whose hand that tile went to. Dealing them in either order
    // must look exactly the same to the viewer.
    const line = (index: number) => ({ zone: "line" as const, index, count: 2, faceUp: true });
    const before: PlacementMap = { "6-6": line(0), "6-5": line(1) };
    const after: PlacementMap = { "6-6": hand(1, 0, 1, false), "6-5": hand(2, 0, 1, false) };
    const deal = (first: PieceId, second: PieceId): GameEvent[] => [
      { t: "sweep", pieces: ["6-6", "6-5"], to: "boneyard" },
      { t: "shuffle", seed: 1 },
      { t: "deal", piece: first, to: first === "6-6" ? 1 : 2, faceUp: false },
      { t: "deal", piece: second, to: second === "6-6" ? 1 : 2, faceUp: false },
    ];
    const one = projectEvents(deal("6-6", "6-5"), before, after);
    const other = projectEvents(deal("6-5", "6-6"), before, after);

    const mask = one.find((e) => e.t === "mask");
    expect(mask).toBeDefined();
    // Every deal aims at a stand-in the mask put on the table.
    const added = new Set(mask!.t === "mask" ? mask!.add.map((a) => a.piece) : []);
    for (const e of one) if (e.t === "deal") expect(added.has(e.piece)).toBe(true);
    // And nothing after the sweep can tell the two orders apart, except
    // the seats — which the deal says anyway.
    const blind = (events: GameEvent[]) =>
      events.slice(1).map((e) => (e.t === "deal" ? { ...e, to: 0 } : e));
    expect(blind(other)).toEqual(blind(one));
  });

  it("never emits a real id for a piece the viewer cannot see, across a real deal", () => {
    // End to end against a genuine Spades deal: take the events a real
    // round produces and assert the projection for seat 0 names no card
    // belonging to anyone else that is still face-down.
    const spades = createSpades();
    const rng = createRng(2024);
    const base = spades.setup({ seats: 4, rng });
    const beforeState = base;
    const { state: afterState, events } = spades.startRound!(base, rng);

    const before = spades.placements(beforeState, 0);
    const after = spades.placements(afterState, 0);
    const out = projectEvents(events, before, after);
    const wire = JSON.stringify(out);

    for (const seat of [1, 2, 3]) {
      for (const card of afterState.hands[seat]!) {
        expect(wire).not.toContain(`"${card}"`);
      }
    }
  });
});

describe("playerView — what the redacted STATE may contain", () => {
  /**
   * `placements` redaction protects the board; this protects the state
   * payload that rides alongside it, which every game screen reads for its
   * own UI. Two games were shipping the entire future of the deal here —
   * poker's `deck` and rummy's `stock` are the undrawn cards IN ORDER,
   * which is worth strictly more than seeing somebody's hand.
   *
   * Both went unnoticed for the same reason: single-player never sends a
   * view anywhere, so the only consumer was a bot, and nobody suspects a
   * bot of reading ahead.
   */

  it("spades: a viewer's own hand is visible and nobody else's is", () => {
    const spades = createSpades();
    const { state } = dealt(spades, 4, 606);

    for (const viewer of [0, 1, 2, 3]) {
      const view = spades.playerView(state, viewer);
      expect(view.hands[viewer]).toEqual(state.hands[viewer]);
      for (const seat of [0, 1, 2, 3]) {
        if (seat === viewer) continue;
        for (const card of state.hands[seat]!) {
          expect(JSON.stringify(view.hands[seat])).not.toContain(card);
        }
      }
    }
  });

  it("rummy: the stock is masked but its depth is preserved", () => {
    const rummy = createRummy();
    const rng = createRng(818);
    const base = rummy.setup({ seats: 4, rng });
    // `startRound` deals nothing any more — it parks on the dealer's own
    // hand-size choice, whoever the dealer is — so the cards only exist
    // once that choice is made.
    const opened = rummy.startRound!(base, rng).state;
    const state = rummy.reduce(opened, { t: "chooseDealSize", size: 7 }).state;

    expect(state.stock.length).toBeGreaterThan(0);
    const view = rummy.playerView(state, 0);

    for (const card of state.stock) {
      expect(JSON.stringify(view.stock)).not.toContain(`"${card}"`);
    }
    // Depth is legitimately public — a player can see how deep the pile is.
    expect(view.stock).toHaveLength(state.stock.length);
    // And distinct, because `legalActions` builds a Set from it: collapsing
    // them to one id would misreport the stock as nearly empty.
    expect(new Set(view.stock).size).toBe(state.stock.length);
  });

  it("poker: the undealt runout is masked but its depth is preserved", () => {
    const poker = createPoker();
    const rng = createRng(909);
    const base = poker.setup({ seats: 4, rng });
    const { state } = poker.startRound!(base, rng);

    expect(state.deck.length).toBeGreaterThan(0);
    const view = poker.playerView(state, 0);

    for (const card of state.deck) {
      expect(JSON.stringify(view.deck)).not.toContain(`"${card}"`);
    }
    expect(view.deck).toHaveLength(state.deck.length);
    expect(new Set(view.deck).size).toBe(state.deck.length);
  });

  it("poker: heads-up, the opponent's hand cannot be deduced by elimination", () => {
    // The sharpest form of the leak, and the reason `cardOwner` matters
    // as much as `deck` did. A player does not need to be TOLD an
    // opponent's cards if they can name every other card in the deck:
    // whatever is left over is the hand. With two seats that is exact.
    const poker = createPoker();
    const rng = createRng(5);
    const base = poker.setup({ seats: 2, rng });
    const { state } = poker.startRound!(base, rng);

    const view = poker.playerView(state, 0);
    const nameable = new Set(
      Object.keys(view.cardOwner).filter((id) => !id.startsWith("??")),
    );
    const unnameable = Object.keys(state.cardOwner)
      .filter((id) => !nameable.has(id))
      .sort();
    const opponentHand = Object.entries(state.cardOwner)
      .filter(([, owner]) => owner === 1)
      .map(([id]) => id)
      .sort();

    expect(opponentHand).toHaveLength(2);
    // The set seat 0 cannot name has to be BIGGER than seat 1's hand —
    // the stub and the burns have to be in there too, or elimination
    // does the leaking that redaction was supposed to prevent.
    expect(unnameable).not.toEqual(opponentHand);
    expect(unnameable.length).toBeGreaterThan(opponentHand.length + 40);
  });

  it("dominoes: the boneyard stays face down", () => {
    const dominoes = createDominoes();
    const rng = createRng(1234);
    const base = dominoes.setup({ seats: 4, rng });
    const { state } = dominoes.startRound!(base, rng);

    const view = dominoes.playerView(state, 0);
    for (const tile of state.boneyard) {
      expect(JSON.stringify(view.boneyard)).not.toContain(`"${tile}"`);
    }
    expect(view.boneyard).toHaveLength(state.boneyard.length);
  });
});

/* ============================================================
   The invariant, over every game and every frame of a match
   ============================================================ */

/**
 * Everything above this point checks a FIELD. That is how poker's leak
 * survived being fixed: `playerView` was taught to mask `state.deck`, a
 * test was written asserting `view.deck` held no real ids, and the same
 * cards went on shipping under `state.cardOwner` — which nobody was
 * looking at, because the bug had been found somewhere else. The test
 * was shaped like the bug instead of like the rule.
 *
 * So this asserts the rule: **no id the viewer may not identify appears
 * anywhere in the frame they are sent** — state, placements and events
 * together, every frame of a real match, in all five games, for an
 * opponent and for a spectator.
 *
 * "May not identify" is read off the game's own `placements(state,
 * viewer)`, the same source `redactPlacements` consults, so a game that
 * changes its mind about what is face-down brings this test with it
 * rather than needing to be kept in step by hand.
 */

/**
 * Where a piece id can actually hide in each part of a frame.
 *
 * `state` and `events` are searched as raw JSON, because a game's state
 * has no fixed shape and an event's payload is half game-specific — a
 * structural walk would have to know all five.
 *
 * `placements` is searched by KEY ONLY, and that is exact rather than
 * lenient: not one field of `Placement` is typed `PieceId` (they are
 * zone, seat, index, count and presentation), so the key is the entire
 * identity channel. Searching its values instead produces false
 * positives that look alarming and are not — `ownerTag` holds a player's
 * two-letter initials, so a bot called Sam tags cards "SA" and a blunt
 * substring search reports the Ace of Spades leaking on every board
 * meld in Rummy.
 */
function frameNames(
  payload: { state: unknown; placements: PlacementMap; events: GameEvent[] },
  id: PieceId,
): boolean {
  const quoted = `"${id}"`;
  if (Object.keys(payload.placements).includes(id)) return true;
  return (
    (JSON.stringify(payload.state) ?? "").includes(quoted) ||
    JSON.stringify(payload.events).includes(quoted)
  );
}

/**
 * State a game may keep in the clear even though its placements are
 * face-down, because the cards passed through public view on their way
 * there. Concealing these would be theatre — every player watched them
 * land, and an attentive one has them written down.
 *
 * Narrow on purpose. Anything added here needs the same argument made
 * out loud: not "the UI does not show it" but "everyone already saw it".
 */
type PublicKeys = string[] | ((state: Record<string, unknown>) => string[]);

const PUBLIC_ONCE_SEEN: Partial<Record<GameId, PublicKeys>> = {
  /** Tricks already taken — every card was played face-up to win them. */
  spades: ["won"],
  /**
   * A mandatory pickup and the discards that came with it. Taking from
   * the pile in Rummy 500 is done openly and takes everything above the
   * card you want, so the whole pool was face-up in front of the table
   * before it reached anybody's hand.
   */
  rummy: ["mandatory"],
  /**
   * A challenged play, turned face up in the middle of the table for
   * everybody to read before the loser swallows it. Keeping those ids
   * identified is the whole point of a reveal — it is the one moment in BS
   * when the truth is public — and `placements` says so too, which is what
   * makes the redaction layer send them out under their real names.
   *
   * Conditional, and that is the entire point. The cards are public for
   * exactly as long as they are face up in the middle of the table, which
   * is the span `pendingTake` marks. Once the loser has swept them into
   * their hand they are hidden again — and an unconditional exemption here
   * meant this suite deleted the key before it looked, so it could not see
   * that `playerView` went on naming four cards in a known opponent's hand
   * after every resolved challenge. A hatch that is open wider than the
   * argument for it is a hatch that hides the next bug.
   */
  bs: (state) => (state.pendingTake !== null ? ["reveal"] : []),
};

function withoutPublicHistory(state: unknown, gameId: GameId): unknown {
  const rule = PUBLIC_ONCE_SEEN[gameId];
  if (!rule || typeof state !== "object" || state === null) return state;
  const copy = { ...(state as Record<string, unknown>) };
  const drop = typeof rule === "function" ? rule(copy) : rule;
  for (const key of drop) delete copy[key];
  return copy;
}

/** Every piece id in a game's `PUBLIC_ONCE_SEEN` part of its state. */
function publicHistory(state: unknown, gameId: GameId): string[] {
  const rule = PUBLIC_ONCE_SEEN[gameId];
  if (!rule || typeof state !== "object" || state === null) return [];
  const record = state as Record<string, unknown>;
  const keys = typeof rule === "function" ? rule(record) : rule;
  const out: string[] = [];
  const walk = (value: unknown) => {
    if (typeof value === "string") out.push(value);
    else if (Array.isArray(value)) value.forEach(walk);
    else if (value && typeof value === "object") Object.values(value).forEach(walk);
  };
  for (const key of keys) walk(record[key]);
  return out;
}

/** The piece ids an event names, in order. */
function namesOf(event: GameEvent): PieceId[] {
  switch (event.t) {
    case "deal":
    case "draw":
    case "play":
    case "move":
    case "flip":
    case "highlight":
      return [event.piece];
    case "collect":
    case "sweep":
      return event.pieces;
    case "slam":
      return [event.piece, ...event.shake];
    default:
      return [];
  }
}

describe("facing, from a seat that is not zero", () => {
  /**
   * Every game writes `faceUp: seat === HERO` when it deals, because
   * offline that is exactly right. Online it is right for one player and
   * wrong for everybody else — and the symptom is not a leak but its
   * opposite: a seat-2 player watched all thirteen of their own cards
   * deal face DOWN, then snap face up when the batch reconciled.
   *
   * Nothing caught it. The unit tests all deal to seat 0, the redaction
   * tests only ever ask whether too MUCH was shown, and the browser test
   * counts nameable ids rather than looking at them.
   */
  for (const gameId of GAME_IDS) {
    it(`${gameId}: a player is dealt their own cards face up wherever they sit`, () => {
      const entry = GAMES[gameId];
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const definition = entry.create(entry.parse({})) as GameDefinition<any, any>;
      const rng = createRng(7);
      const base = definition.setup({ seats: 4, rng });
      const opened = definition.startRound?.(base, rng);
      if (!opened) return; // A game that deals nothing has nothing to face.

      for (const viewer of [1, 2, 3]) {
        const truth = definition.placements(opened.state, viewer);
        const projected = projectEvents(
          opened.events,
          definition.placements(base, viewer),
          truth,
        );

        for (const event of projected) {
          if (event.t !== "deal" && event.t !== "draw" && event.t !== "flip") continue;
          const landed = truth[event.piece];
          if (!landed) continue;
          // The event and the board it reconciles against must agree, or
          // the deal animates one way and then corrects itself.
          expect({ piece: event.piece, faceUp: event.faceUp }).toEqual({
            piece: event.piece,
            faceUp: landed.faceUp,
          });
        }
      }
    });
  }
});

describe("the whole frame, every game, every turn", () => {
  const SEATS: Record<GameId, number> = {
    spades: 4,
    dominoes: 4,
    poker: 6,
    pokerchips: 4,
    lrc: 6,
    rummy: 4,
    bs: 4,
    chromaly: 4,
    mindmeld: 6,
  };

  /**
   * LRC is the one game with nothing to hide: chips and dice are face-up
   * on the table and there is no hand to conceal. Asserted rather than
   * skipped, so if it ever grows a hidden zone this test says so instead
   * of quietly continuing to pass on an empty search.
   */
  const CONCEALS: Record<GameId, boolean> = {
    spades: true,
    dominoes: true,
    poker: true,
    // The cards are real and on the table; the app holds only chips.
    pokerchips: false,
    lrc: false,
    rummy: true,
    bs: true,
    chromaly: true,
    // Pieces: none. Its one secret is a typed word, which no piece check can
    // see - `a word nobody may read yet never leaves the server` below does.
    mindmeld: false,
  };

  /**
   * Plays a whole bot match and hands every frame to `visit`, once per
   * viewer: an opponent's seat and a spectator.
   */
  /** The settings of the case under test: set by each `it` before it plays. */
  let caseSettings: Record<string, unknown> = {};

  function everyFrame(
    gameId: GameId,
    visit: (frame: {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      definition: GameDefinition<any, any>;
      viewer: number;
      events: readonly GameEvent[];
      truthBefore: PlacementMap;
      truthAfter: PlacementMap;
      after: unknown;
      meta: ReturnType<GameSession<unknown, unknown>["pieceMeta"]>;
    }) => void,
  ) {
    const entry = GAMES[gameId];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const definition = entry.create(entry.parse(caseSettings)) as GameDefinition<any, any>;
    const clock = new TestClock();
    const session = new GameSession({
      definition,
      seats: SEATS[gameId],
      seed: 99,
      clock,
      // Every seat a bot, so the clock alone plays the match out.
      isSeatLive: () => false,
      turnHoldMs: () => 0,
    });

    let previous: unknown = session.snapshot();
    session.setEmit((frame) => {
      const after = session.snapshot();
      // -1 is `SPECTATOR_SEAT`: a viewer number matching no seat, which
      // is how a spectator gets a table with every hand face down.
      for (const viewer of [-1, 1]) {
        visit({
          definition,
          viewer,
          events: frame.events,
          truthBefore: definition.placements(previous, viewer),
          truthAfter: definition.placements(after, viewer),
          after,
          meta: session.pieceMeta(),
        });
      }
      previous = after;
    });

    session.start();
    for (let turn = 0; turn < 300 && !definition.isOver(session.snapshot()); turn++) {
      session.settled();
      clock.advance(10);
      if (definition.isRoundOver?.(session.snapshot())) session.nextRound();
    }
  }

  /**
   * Every game as it plays by default, plus Chromaly with every house rule on:
   * a hand swap, a hand pass and Shuffle Hands move cards between HIDDEN hands,
   * which no other game does, and the default rules never reach them.
   */
  const CASES: Array<{ gameId: GameId; label: string; settings: Record<string, unknown> }> = [
    ...GAME_IDS.map((gameId) => ({ gameId, label: gameId, settings: {} })),
    {
      gameId: "chromaly",
      label: "chromaly (every rule on)",
      settings: {
        drawToMatch: true,
        stacking: "same",
        plusFour: "free",
        jumpIn: true,
        sevenZero: true,
        doubles: true,
        shuffleHands: true,
      },
    },
  ];

  for (const { gameId, label, settings } of CASES) {
    it(`${label}: names nothing an opponent or a spectator may not identify`, () => {
      caseSettings = settings;
      const leaks: string[] = [];
      let checked = 0;

      everyFrame(gameId, ({ definition, viewer, events, truthBefore, truthAfter, after, meta }) => {
        const forbidden = Object.entries(truthAfter)
          .filter(([, placement]) => !placement.faceUp)
          .map(([id]) => id);
        if (forbidden.length === 0) return;
        checked++;

        const projected = projectEvents(events, truthBefore, truthAfter);
        // What a batch may still name on its way to hiding it: a piece
        // the viewer could already read, or one the table has on public
        // record (a won trick, whose every card was played face up). Only
        // until a shuffle — after one, naming a card says whose hand it
        // went to. Judged from the board and the game's own public state,
        // NOT from the events' claims, or a game that played face up by
        // mistake would be excused by its own mistake.
        const cut = projected.findIndex((e) => e.t === "shuffle");
        const early = cut < 0 ? projected : projected.slice(0, cut);
        const late = cut < 0 ? [] : projected.slice(cut);
        const view = definition.playerView(after, viewer);
        const seen = new Set([
          ...Object.entries(truthBefore).filter(([, p]) => p.faceUp).map(([id]) => id),
          ...publicHistory(view, gameId),
        ]);

        const payload = {
          state: withoutPublicHistory(view, gameId),
          placements: redactPlacements(truthAfter, meta).placements,
          events: late,
        };
        for (const id of forbidden) {
          const named =
            frameNames(payload, id) ||
            (!seen.has(id) && JSON.stringify(early).includes(`"${id}"`));
          if (named) leaks.push(`viewer ${viewer} was sent ${id}`);
        }
      });

      // Guards the guard: a game that dealt nothing would pass vacuously.
      if (CONCEALS[gameId]) expect(checked).toBeGreaterThan(20);
      else expect(checked).toBe(0);
      expect(leaks.slice(0, 5)).toEqual([]);
    });

    it(`${label}: every event aims at a piece the viewer's table is holding`, () => {
      caseSettings = settings;
      /**
       * `moveTo` does nothing to a piece the store is not tracking, so an
       * event renamed to a stand-in the viewer never had is a silent
       * no-op: the piece does not move, and the reconcile teleports it.
       * That is what hid the last card of every Spades trick from the
       * player who led it, and sent every collected trick nowhere.
       *
       * Scoped to pieces that were ON the table before the batch. Poker
       * places nothing before its first deal, so that deal has no pile to
       * fly from at all — a known gap, and not this one.
       *
       * A piece the viewer could read before a shuffle — a tile off the
       * Dominoes line, a revealed BS card — has to go anonymous at it, and
       * the stand-in it is dealt as must be one the `mask` put on the table.
       */
      const misses: string[] = [];
      const blanks: string[] = [];
      let masks = 0;
      const cues = new Set<string>();

      everyFrame(gameId, ({ viewer, events, truthBefore, truthAfter }) => {
        for (const e of events) if (e.t === "cue") cues.add(e.kind);
        const projected = projectEvents(events, truthBefore, truthAfter);
        const held = new Set(Object.keys(redactPlacements(truthBefore, {}).placements));
        const aligned = projected.filter((e) => e.t !== "unmask" && e.t !== "mask");
        expect(aligned).toHaveLength(events.length);

        let at = 0;
        for (const event of projected) {
          if (event.t === "mask") {
            masks++;
            for (const id of event.drop) held.delete(id);
            for (const { piece } of event.add) held.add(piece);
            continue;
          }
          if (event.t === "unmask") {
            // Dropped, not kept: anything addressing the replaced stand-in
            // later in the batch would be a no-op on a real table too.
            if (event.replaces) held.delete(event.replaces);
            held.add(event.piece);
            continue;
          }
          const raw = events[at++]!;
          const names = namesOf(event);
          namesOf(raw).forEach((real, i) => {
            if (!truthBefore[real]) return;
            if (!held.has(names[i]!)) misses.push(`viewer ${viewer}: ${raw.t} ${real} as ${names[i]}`);
          });
          // A stand-in has no face; drawn face up it is a blank card.
          if (event.t === "play" && event.faceUp && isSentinel(event.piece)) {
            blanks.push(`viewer ${viewer}: ${event.piece}`);
          }
        }
      });

      expect(misses.slice(0, 5)).toEqual([]);
      expect(blanks.slice(0, 5)).toEqual([]);
      // Guards the guard: these two re-deal pieces the viewer could read.
      if (gameId === "dominoes" || gameId === "bs" || label.includes("every rule")) {
        expect(masks).toBeGreaterThan(0);
      }
      // Guards the guard: the point of the every-rule case is hands changing
      // places while hidden, so it must have seen all three ways it happens.
      if (label.includes("every rule")) {
        expect([...cues]).toEqual(expect.arrayContaining(["swap", "pass", "shuffleHands"]));
      }
    });
  }

  /**
   * Mind Meld's secret is not a piece: a word somebody has typed and not yet
   * had revealed. Every check above looks for pieces, so none of them could see
   * it leave; this one reads the serialised view and every event a viewer is
   * sent, and fails if a word its owner locked in and the table has not been
   * shown yet is anywhere in them - the owner's own view excepted, which is
   * theirs to read.
   */
  it("mindmeld: a word nobody may read yet never leaves the server", () => {
    caseSettings = {};
    const leaks: string[] = [];
    let hidden = 0;

    everyFrame("mindmeld", ({ definition, viewer, events, after }) => {
      const raw = after as MindMeldState;
      // What the table has been shown: a word already on any chain or reveal is public.
      const shown = new Set<string>();
      for (const pair of raw.pairs) for (const w of pair.chain) shown.add(w);
      for (const r of raw.reveal ?? []) {
        shown.add(r.a);
        shown.add(r.b);
      }
      // Nor is a word the viewer typed themselves: a pair that is about to meld
      // has the same word twice, and one of them is the viewer's to read.
      if (viewer >= 0 && raw.locks[viewer]) shown.add(raw.locks[viewer]!);
      const sent = JSON.stringify({ view: definition.playerView(after, viewer), events });
      for (let seat = 0; seat < raw.seats; seat++) {
        const word = raw.locks[seat];
        if (word === null || word === undefined || seat === viewer || shown.has(word)) continue;
        hidden++;
        // As a VALUE: a word that is also a field's name ("window") is not a leak.
        const asValue = new RegExp(`${JSON.stringify(word).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?!:)`);
        const found = asValue.exec(sent);
        if (found) {
          leaks.push(
            `viewer ${viewer} was sent seat ${seat}'s "${word}": …${sent.slice(Math.max(0, found.index - 70), found.index + 30)}…`,
          );
        }
      }
    });

    // Guards the guard: a match that never held a word back would pass vacuously.
    expect(hidden).toBeGreaterThan(20);
    expect(leaks.slice(0, 5)).toEqual([]);
  });
});

describe("the session's seed never reaches a table", () => {
  // Found 2026-10-02: every `shuffle` carried the session's seed, and
  // Dominoes' state carried it too. With it and the public rng, a player
  // replayed `setup` + `startRound` and read every opponent's hand.
  // Through the real router, so every message a socket is sent is checked
  // — frames, rooms, clocks — not just what `projectEvents` returns.
  class Recorder implements Connection {
    readonly sent: ServerMessage[] = [];
    send(message: ServerMessage): void {
      this.sent.push(message);
    }
    close(): void {}
    bufferedAmount(): number {
      return 0;
    }
  }

  for (const gameId of GAME_IDS) {
    it(`${gameId}: sends no seed but zero`, () => {
      const clock = new TestClock();
      const registry = new RoomRegistry({ clock, seed: 4242 });
      const router = new Router(registry, () => clock.now());
      const say = (peer: Peer, message: unknown) => router.onMessage(peer, JSON.stringify(message));
      const adaConn = new Recorder();
      const boConn = new Recorder();
      const ada = makePeer(adaConn, 0);
      const bo = makePeer(boConn, 0);
      say(ada, { t: "hello", token: "ada", protocol: PROTOCOL_VERSION });
      say(ada, { t: "createRoom", name: "Ada" });
      const code = (adaConn.sent.find((m) => m.t === "room") as Extract<ServerMessage, { t: "room" }>).room.code;
      say(bo, { t: "hello", token: "bo", protocol: PROTOCOL_VERSION });
      say(bo, { t: "joinRoom", code, name: "Bo" });
      say(ada, { t: "selectGame", gameId, settings: {}, seats: 4, difficulty: "steady" });
      say(ada, { t: "startGame" });
      // Both people's moves made for them by the turn timer, and two rounds
      // continued, so later deals are checked as well as the first.
      for (let i = 0; i < 400; i++) {
        clock.advance(5_000);
        if (i % 40 === 39) say(ada, { t: "nextRound" });
      }

      const wire = JSON.stringify([...adaConn.sent, ...boConn.sent]);
      const seeds = [...wire.matchAll(/"seed":(-?\d+)/g)].map((m) => Number(m[1]));
      expect(wire.includes('"t":"frame"'), "no frame was sent").toBe(true);
      expect(seeds.filter((s) => s !== 0)).toEqual([]);
    });
  }
});

describe("withFacing", () => {
  const at = (zone: "hand" | "discard", seat: number, faceUp: boolean) => ({ zone, seat, index: 0, count: 1, faceUp });

  it("turns a deal face up when it ends face up in the hand it went to", () => {
    const out = withFacing({ t: "deal", piece: "AS", to: 1, faceUp: false }, { AS: at("hand", 1, true) });
    expect(out).toMatchObject({ faceUp: true });
  });

  it("leaves a draw face down when the card is played away in the same batch", () => {
    // Chromaly, draw-until-playable under Force Play: drawn and played in one go.
    const out = withFacing({ t: "draw", piece: "AS", from: "deck", to: 2, faceUp: false }, { AS: at("discard", 0, true) });
    expect(out).toMatchObject({ faceUp: false });
  });

  it("shows a draw played away in the same batch when it went into the viewer's own hand", () => {
    // Face down, the hero's own drawn Skip landed as a back - whose wheel reads as a wild.
    const out = withFacing(
      { t: "draw", piece: "AS", from: "deck", to: 0, faceUp: false },
      { AS: at("discard", 0, true), KH: at("hand", 0, true) },
    );
    expect(out).toMatchObject({ faceUp: true });
  });

  it("keeps it down when the card ends face down, even from the viewer's own hand", () => {
    const out = withFacing(
      { t: "draw", piece: "AS", from: "deck", to: 0, faceUp: false },
      { AS: at("discard", 0, false), KH: at("hand", 0, true) },
    );
    expect(out).toMatchObject({ faceUp: false });
  });
});
