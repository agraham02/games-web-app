"use client";

/**
 * Where a one-phone night is kept: this device's `localStorage`, saved after
 * every move, so a refresh or a closed tab picks the game up where it was.
 * Never sent anywhere.
 *
 * The same shape as `ui/setup/savedSetup.ts`: a module cache read once and
 * `useSyncExternalStore`, because the server has no storage — its snapshot is
 * "not read yet" (`undefined`), which the page shows nothing for, rather
 * than flashing the setup screen over a game in progress. Storage may be
 * missing or refuse (a private window): the in-memory copy still plays.
 */

import { useCallback, useSyncExternalStore } from "react";
import type { LocalNight } from "./localNight";

const KEY = "table-games:pokerchips:night";
const NAMES_KEY = "table-games:pokerchips:names";
/** Undo steps kept across a reload: each is a whole position. */
const STORED_HISTORY = 30;

let cache: LocalNight | null | undefined;
const listeners = new Set<() => void>();

/** What was saved, or null for nothing usable. */
export function parseNight(raw: string | null): LocalNight | null {
  if (!raw) return null;
  try {
    const night = JSON.parse(raw) as Partial<LocalNight> | null;
    const usable =
      night !== null &&
      typeof night === "object" &&
      night.v === 1 &&
      Array.isArray(night.names) &&
      night.names.every((n) => typeof n === "string") &&
      typeof night.settings === "object" &&
      night.settings !== null &&
      typeof night.seed === "number" &&
      Array.isArray(night.history) &&
      typeof night.state === "object" &&
      night.state !== null &&
      night.state.seats === night.names.length &&
      Array.isArray(night.state.log);
    return usable ? (night as LocalNight) : null;
  } catch {
    return null;
  }
}

function read(): LocalNight | null {
  if (cache === undefined) {
    let raw: string | null = null;
    try {
      raw = window.localStorage.getItem(KEY);
    } catch {
      /* Unreadable storage: nothing saved. */
    }
    cache = parseNight(raw);
  }
  return cache;
}

export function writeNight(night: LocalNight | null): void {
  cache = night;
  try {
    if (night) {
      const stored = { ...night, history: night.history.slice(-STORED_HISTORY) };
      window.localStorage.setItem(KEY, JSON.stringify(stored));
    } else {
      window.localStorage.removeItem(KEY);
    }
  } catch {
    /* Not kept beyond this page; still played. */
  }
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** The night on this device; null for none, undefined before it is read. */
export function useLocalNight(): [LocalNight | null | undefined, (night: LocalNight | null) => void] {
  const night = useSyncExternalStore(subscribe, read, () => undefined);
  const set = useCallback((next: LocalNight | null) => writeNight(next), []);
  return [night, set];
}

/** Who played last time, to start the next night's list with. */
export function lastNames(): string[] {
  try {
    const raw = JSON.parse(window.localStorage.getItem(NAMES_KEY) ?? "null") as unknown;
    return Array.isArray(raw) ? raw.filter((n): n is string => typeof n === "string").slice(0, 10) : [];
  } catch {
    return [];
  }
}

export function keepNames(names: readonly string[]): void {
  try {
    window.localStorage.setItem(NAMES_KEY, JSON.stringify(names));
  } catch {
    /* Not remembered. */
  }
}

/** Test seam: drop the in-memory copy so the next read goes to storage. */
export function resetNightCache(): void {
  cache = undefined;
}
