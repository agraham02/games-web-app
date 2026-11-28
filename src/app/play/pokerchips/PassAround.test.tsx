// @vitest-environment jsdom

/**
 * One phone, round the table: set up, play a hand to a showdown, award it,
 * end the night — through the real page, as it is tapped.
 */

import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { seatedNames } from "@/ui/pokerchips/localNight";
import { resetNightCache } from "@/ui/pokerchips/nightStore";
import { PassAround } from "./PassAround";

beforeEach(() => {
  window.localStorage.clear();
  resetNightCache();
  // Past the double-tap guard between presses.
  vi.useFakeTimers({ toFake: ["Date"] });
});
afterEach(() => {
  vi.useRealTimers();
});

let clock = Date.parse("2026-11-28T20:00:00Z");

/** Taps a button, a second after whatever was tapped last. */
function tap(name: string | RegExp, within_?: HTMLElement) {
  clock += 1000;
  vi.setSystemTime(clock);
  const scope = within_ ? within(within_) : screen;
  act(() => {
    fireEvent.click(scope.getByRole("button", { name }));
  });
}

function setUpThree() {
  tap(/add a player/i);
  ["Ada", "Bo", "Cy"].forEach((name, i) => {
    fireEvent.change(screen.getByLabelText(`Name of player ${i + 1}`), { target: { value: name } });
  });
}

describe("Poker Chips on one phone", () => {
  it("fills in a blank name", () => {
    expect(seatedNames([" Ada ", "", "  "])).toEqual(["Ada", "Player 2", "Player 3"]);
  });

  it("will not start with two players of one name", () => {
    render(<PassAround />);
    fireEvent.change(screen.getByLabelText("Name of player 1"), { target: { value: "Sam" } });
    fireEvent.change(screen.getByLabelText("Name of player 2"), { target: { value: "sam " } });
    expect(screen.getByRole("button", { name: /start the night/i })).toBeDisabled();
    expect(screen.getByRole("status")).toHaveTextContent("same name");
  });

  it("plays a hand to a showdown, pays it, and shows the night's results", () => {
    const view = render(<PassAround />);
    setUpThree();
    tap(/start the night/i);

    // Somebody is on turn, and the panel is theirs.
    expect(screen.getByText(/'s turn\.$/)).toBeInTheDocument();
    tap(/^call 10/i);
    tap(/^call 5/i);
    tap("Check");
    for (let street = 0; street < 3; street++) {
      for (let seat = 0; seat < 3; seat++) tap("Check");
    }

    expect(screen.getByText(/who won/i)).toBeInTheDocument();
    tap("Bo");
    tap("Pay Bo");
    expect(screen.getByText(/Bo won 30/)).toBeInTheDocument();

    // A closed tab comes back to the same table.
    view.unmount();
    resetNightCache();
    render(<PassAround />);
    expect(screen.getByRole("button", { name: /deal hand 2/i })).toBeInTheDocument();

    tap("Table tools");
    tap("End the night");
    tap("End the night");
    expect(screen.getByRole("heading", { name: /results/i })).toBeInTheDocument();
    const bo = screen.getByRole("row", { name: /^Bo /i });
    expect(bo).toHaveTextContent("1,020");
    expect(bo).toHaveTextContent("+20");

    tap(/back to the table/i);
    expect(screen.getByRole("button", { name: /deal hand 2/i })).toBeInTheDocument();
  });
});
