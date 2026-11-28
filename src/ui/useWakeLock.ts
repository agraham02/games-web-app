"use client";

/**
 * Keeps the screen on while `active` — a phone that is somebody's chips
 * must not go dark between their turns.
 *
 * The Screen Wake Lock API. A browser releases the lock whenever the page
 * is hidden, so it is asked for again each time the page comes back. Where
 * the API is missing (older Safari) or refused (low battery), this quietly
 * does nothing: a screen that sleeps is a nuisance, not a broken game.
 */

import { useEffect } from "react";

interface WakeLockSentinelLike {
  release(): Promise<void>;
}

export function useWakeLock(active: boolean): void {
  useEffect(() => {
    if (!active || typeof navigator === "undefined") return;
    const api = (navigator as Navigator & {
      wakeLock?: { request(type: "screen"): Promise<WakeLockSentinelLike> };
    }).wakeLock;
    if (!api) return;

    let lock: WakeLockSentinelLike | null = null;
    let cancelled = false;
    const take = () => {
      if (document.visibilityState !== "visible") return;
      api
        .request("screen")
        .then((l) => {
          if (cancelled) void l.release().catch(() => {});
          else lock = l;
        })
        .catch(() => {});
    };
    take();
    document.addEventListener("visibilitychange", take);
    return () => {
      cancelled = true;
      document.removeEventListener("visibilitychange", take);
      void lock?.release().catch(() => {});
    };
  }, [active]);
}
