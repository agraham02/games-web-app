"use client";

/**
 * A QR code for a link, drawn as one SVG path from `uqr`'s matrix: black on
 * white with its quiet zone, whatever the screen around it, because that is
 * what a phone camera reads reliably.
 */

import { useMemo } from "react";
import { encode } from "uqr";

/** The quiet zone a scanner expects, in modules. */
const BORDER = 4;

export function QrCode({ text, className }: { text: string; className?: string }) {
  const { path, size } = useMemo(() => {
    const qr = encode(text, { border: BORDER, ecc: "M" });
    let d = "";
    qr.data.forEach((row, y) =>
      row.forEach((dark, x) => {
        if (dark) d += `M${x} ${y}h1v1h-1z`;
      }),
    );
    return { path: d, size: qr.size };
  }, [text]);
  return (
    <svg
      viewBox={`0 0 ${size} ${size}`}
      role="img"
      aria-label="QR code that opens this room"
      shapeRendering="crispEdges"
      className={`rounded-md ${className ?? ""}`}
    >
      <rect width={size} height={size} fill="#fff" />
      <path d={path} fill="#000" />
    </svg>
  );
}
