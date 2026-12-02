"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";
import {
  nextExpiryStep,
  requestSessionRefresh,
  RETRY_DELAY_MS,
} from "./sessionExpirySchedule";

// Keeps the session alive while the tab is open, and reloads once it ends.
// - refreshable sessions: shortly before the access token expires, ask the
//   server to refresh it (GET /api/auth/session) and track the new expiry;
//   if the refresh failed for good, reload so the page renders signed out.
// - other sessions: reload when the access token expires (as before).
export function SessionExpiryWatcher({
  expiresAt,
  refreshable = false,
}: {
  expiresAt: number;
  refreshable?: boolean;
}) {
  const router = useRouter();

  useEffect(() => {
    let timerId: ReturnType<typeof setTimeout> | undefined;
    let cancelled = false;
    let current = expiresAt;

    const retryOrReload = () => {
      if (Date.now() >= current) {
        location.reload();
      } else {
        timerId = setTimeout(schedule, RETRY_DELAY_MS);
      }
    };

    const refresh = async () => {
      // If the token already lapsed (e.g. the tab was asleep), the page was
      // rendered without a usable session and must re-render afterwards.
      const lapsed = Date.now() >= current;
      let next: number | null;
      try {
        next = await requestSessionRefresh();
      } catch {
        if (!cancelled) retryOrReload();
        return;
      }
      if (cancelled) return;
      if (next === null) {
        location.reload(); // refresh failed for good: back to sign-in
      } else if (next > current) {
        current = next;
        if (lapsed) router.refresh();
        schedule();
      } else {
        retryOrReload(); // not renewed this time (transient IdP issue)
      }
    };

    const schedule = () => {
      if (cancelled) return;
      const step = nextExpiryStep(current, Date.now(), refreshable);
      if (step.action === "reload") location.reload();
      else if (step.action === "wait")
        timerId = setTimeout(schedule, step.delayMs);
      else void refresh();
    };

    schedule();
    return () => {
      cancelled = true;
      clearTimeout(timerId);
    };
  }, [expiresAt, refreshable, router]);

  return null;
}
