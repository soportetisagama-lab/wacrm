"use client";

import { useCallback, useEffect, useState } from "react";

import { createClient } from "@/lib/supabase/client";
import { useAuth } from "@/hooks/use-auth";
import {
  derivePresence,
  type PresenceRow,
  type PresenceStatus,
  type StoredPresence,
} from "@/lib/presence";

// How often the viewer re-derives presence locally. The online→offline
// transition fires NO database event (it's just the clock passing the
// staleness threshold), so without this tick a member who closes their
// tab would appear online forever. ~15s keeps "offline" responsive
// without busy-spinning.
const RE_DERIVE_MS = 15_000;

// How often the viewer re-reads `member_presence` (polling replaces the
// old postgres_changes subscription; see the effect below).
const POLL_MS = 30_000;

type PresenceMap = Map<string, PresenceRow>;

interface UsePresenceResult {
  /** Derived status for one member (defaults to offline if unseen). */
  getPresence: (userId: string) => PresenceStatus;
  /** Raw row for tooltips ("last seen …"). */
  getRow: (userId: string) => PresenceRow | undefined;
  /**
   * The clock value the hook is currently deriving against. Pass this
   * to `presenceLabel` / `formatLastSeen` so labels stay in lockstep
   * with the dots (both advance on the same ~15s re-derive tick).
   */
  now: number;
}

/**
 * Live presence for every member of the caller's account. Reads the
 * `member_presence` table (RLS-scoped to the account) every POLL_MS
 * and on tab focus, and re-derives "offline" on a local timer.
 *
 * Account comes from useAuth; pass `enabled: false` to opt a consumer
 * out (e.g. while a parent sheet is closed).
 */
export function usePresence(enabled = true): UsePresenceResult {
  const { accountId } = useAuth();

  // Presence rows keyed by user_id, held in immutable state — each
  // update replaces the Map so React renders and the derived getters
  // recompute. No ref/version dance needed.
  const [rows, setRows] = useState<PresenceMap>(() => new Map());

  // `now` ticks so derivePresence re-evaluates staleness over time.
  const [now, setNow] = useState(() => Date.now());

  const active = enabled && !!accountId;

  useEffect(() => {
    if (!active || !accountId) return;

    const supabase = createClient();
    let cancelled = false;

    // Poll the presence table instead of listening to postgres_changes:
    // every heartbeat is an UPDATE, and fanning each one out over
    // Realtime to every open tab was one of the heaviest loads on the
    // database. A snapshot every POLL_MS (plus on tab focus) keeps the
    // dots accurate within the OFFLINE_AFTER_MS window.
    let inFlight = false;
    let lastFetchAt = 0;
    const load = async () => {
      if (cancelled || inFlight) return;
      // Coalesce visibilitychange + focus firing together.
      if (Date.now() - lastFetchAt < 1_000) return;
      inFlight = true;
      lastFetchAt = Date.now();
      const { data, error } = await supabase
        .from("member_presence")
        .select("user_id, status, last_seen_at")
        .eq("account_id", accountId);
      inFlight = false;
      if (cancelled) return;
      if (error) {
        console.error("[usePresence] fetch error:", error.message);
        return;
      }
      const next: PresenceMap = new Map();
      for (const r of data ?? []) {
        next.set(r.user_id as string, {
          status: r.status as StoredPresence,
          last_seen_at: r.last_seen_at as string,
        });
      }
      setRows(next);
      setNow(Date.now());
    };

    void load();
    const poll = setInterval(() => {
      // Hidden tabs skip the poll; returning to the tab refetches.
      if (typeof document !== "undefined" && document.hidden) return;
      void load();
    }, POLL_MS);

    const onReturn = () => {
      if (!document.hidden) void load();
    };
    document.addEventListener("visibilitychange", onReturn);
    window.addEventListener("focus", onReturn);

    const tick = setInterval(() => setNow(Date.now()), RE_DERIVE_MS);

    return () => {
      cancelled = true;
      clearInterval(tick);
      clearInterval(poll);
      document.removeEventListener("visibilitychange", onReturn);
      window.removeEventListener("focus", onReturn);
    };
  }, [active, accountId]);

  const getRow = useCallback(
    (userId: string): PresenceRow | undefined => rows.get(userId),
    [rows],
  );

  const getPresence = useCallback(
    (userId: string): PresenceStatus => {
      const row = rows.get(userId);
      return derivePresence(row?.status, row?.last_seen_at, now);
    },
    [rows, now],
  );

  return { getPresence, getRow, now };
}
