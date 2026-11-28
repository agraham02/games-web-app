"use client";

/**
 * How somebody gets into this room: the code, large, the link, and a QR code
 * a friend across the table can point a camera at.
 *
 * The lobby used to show the code with a copy button that copied the four
 * letters — which the other person then had to type into a form somewhere.
 * The link is what gets sent in a message: it opens the room's own
 * invitation. Share, where the browser has it, hands the link to the
 * phone's own share sheet; Copy is always there, because Share is not
 * everywhere (and never on an insecure origin, which is exactly where this
 * gets tested — a phone hitting a laptop's dev server).
 *
 * The QR code is always out on a wide screen, where there is room for it,
 * and behind a button on a phone.
 *
 * The lobby shows it on top; a table's Settings sheet shows it compact, so
 * somebody can be invited mid-game.
 */

import { Check, Link2, QrCode as QrIcon, Share } from "lucide-react";
import { useEffect, useState, useSyncExternalStore } from "react";
import { Button } from "@/ui/primitives/Button";
import { QrCode } from "./QrCode";

const never = () => () => {};

export function InviteCard({ code, compact = false }: { code: string; compact?: boolean }) {
  const [copied, setCopied] = useState(false);
  // After mount: the server has no `navigator`, and a button that appears
  // only in the browser would be a hydration mismatch.
  const [canShare, setCanShare] = useState(false);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setCanShare(typeof navigator !== "undefined" && typeof navigator.share === "function");
  }, []);

  // The server renders no link: it does not know what address it is read at.
  const origin = useSyncExternalStore(never, () => window.location.origin, () => null);
  const [showQr, setShowQr] = useState(false);
  const link = () => `${window.location.origin}/room/${code}`;

  const copy = () => {
    // Best effort: clipboard access is refused on insecure origins. The
    // code is on screen in large type either way.
    void navigator.clipboard
      ?.writeText(link())
      .then(() => {
        setCopied(true);
        setTimeout(() => setCopied(false), 1500);
      })
      .catch(() => {});
  };

  const share = () => {
    void navigator
      .share({ title: "Join my table", text: `Room ${code}`, url: link() })
      .catch(() => {
        /* Dismissed, or refused: nothing to say. */
      });
  };

  const buttons = (
    <div className="flex flex-wrap justify-center gap-2">
      <Button size="sm" onClick={copy} aria-label={`Copy the link to room ${code}`}>
        {copied ? <Check size={12} /> : <Link2 size={12} />}
        {copied ? "Copied" : "Copy link"}
      </Button>
      {canShare ? (
        <Button size="sm" onClick={share}>
          <Share size={12} /> Share
        </Button>
      ) : null}
      <Button
        size="sm"
        aria-expanded={showQr}
        className={compact ? undefined : "sm:hidden"}
        onClick={() => setShowQr((v) => !v)}
      >
        <QrIcon size={12} /> {showQr ? "Hide QR" : "QR code"}
      </Button>
    </div>
  );
  const url = origin ? `${origin}/room/${code}` : null;

  if (compact) {
    return (
      <div className="flex w-full flex-col items-center gap-2 py-2">
        <span className="eyebrow">Room code</span>
        <span className="font-title text-4xl font-light tracking-[0.28em] text-brass-200">{code}</span>
        {buttons}
        {showQr && url ? <QrCode text={url} className="mt-1 size-44" /> : null}
      </div>
    );
  }

  // The lobby's: a card of its own, the code beside its buttons on anything
  // wider than a phone.
  return (
    <div className="flex w-full flex-col items-center gap-4 rounded-2xl border border-bone-50/14 bg-bone-50/6 shadow-e2 backdrop-blur-md px-5 py-5 sm:flex-row sm:justify-between sm:px-6">
      <div className="flex flex-col items-center gap-4 sm:items-start">
        <div className="flex flex-col items-center gap-1.5 sm:items-start">
          <span className="eyebrow">Room code</span>
          <span className="font-title text-5xl leading-none font-light tracking-[0.28em] text-brass-200 transition-colors duration-700 sm:text-6xl">
            {code}
          </span>
        </div>
        {buttons}
      </div>
      {url ? <QrCode text={url} className={`size-44 sm:block sm:size-32 sm:shrink-0 ${showQr ? "block" : "hidden"}`} /> : null}
    </div>
  );
}
