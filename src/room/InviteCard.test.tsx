// @vitest-environment jsdom

import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { encode } from "uqr";
import { InviteCard } from "./InviteCard";

const codes = () => screen.queryAllByRole("img", { name: /qr code/i });

/** The squares a drawn code paints, as "x,y". */
const drawn = (svg: Element) =>
  new Set([...svg.querySelector("path")!.getAttribute("d")!.matchAll(/M(\d+) (\d+)/g)].map((m) => `${m[1]},${m[2]}`));

describe("the invite", () => {
  it("draws the room's own link as a QR code, module for module", () => {
    render(<InviteCard code="ABCD" />);
    const qr = encode(`${window.location.origin}/room/ABCD`, { border: 4, ecc: "M" });
    const want = new Set<string>();
    qr.data.forEach((row, y) => row.forEach((dark, x) => dark && want.add(`${x},${y}`)));
    expect(drawn(codes()[0]!)).toEqual(want);
    expect(codes()[0]!.getAttribute("viewBox")).toBe(`0 0 ${qr.size} ${qr.size}`);
  });

  it("keeps the code behind a button in a table's settings", () => {
    render(<InviteCard code="ABCD" compact />);
    expect(codes()).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: /qr code/i }));
    expect(codes()).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: /hide qr/i }));
    expect(codes()).toHaveLength(0);
  });
});
