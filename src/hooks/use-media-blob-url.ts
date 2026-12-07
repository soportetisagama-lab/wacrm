"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  isProxiedMediaUrl,
  loadMediaBlob,
  MediaResponseError,
} from "@/lib/media/blob-cache";

export type MediaLoadStatus = "idle" | "loading" | "ready" | "error";

interface MediaBlobUrlState {
  /** Ready-to-render URL: the original for public media, an object URL for proxied. */
  src: string | null;
  status: MediaLoadStatus;
  /** Starts the load over after a final failure (e.g. the user taps it). */
  retry: () => void;
}

/** Waits between automatic retries of a transient failure. */
const RETRY_DELAYS_MS = [2000, 5000, 10000] as const;

/**
 * Refusals that won't change by asking again (expired at Meta, gone,
 * forbidden). Anything else — offline, a 5xx while the proxy is still
 * pulling a just-arrived file from Meta — is worth retrying.
 */
function isDefinitiveFailure(error: unknown): boolean {
  return (
    error instanceof MediaResponseError &&
    [400, 401, 403, 404, 410].includes(error.status)
  );
}

/** A settled load, tagged with the URL it belongs to. */
interface ResolvedMedia {
  url: string;
  objectUrl: string | null;
  failed: boolean;
}

/**
 * Resolve a `messages.media_url` into something an `<img>` can render.
 *
 * Public `chat-media` URLs are handed straight back — the browser fetches
 * and caches them itself. Inbound `/api/whatsapp/media/*` URLs are pulled
 * through `loadMediaBlob` (credentialed, cached, de-duplicated) and turned
 * into an object URL that is revoked when the URL changes or the component
 * unmounts.
 *
 * Only use this for images. Video and audio must keep their plain URL so
 * the element streams instead of buffering up to 16 MB before it plays.
 */
export function useMediaBlobUrl(url: string | undefined): MediaBlobUrlState {
  const [resolved, setResolved] = useState<ResolvedMedia | null>(null);
  // Bumped to re-run the load effect (automatic or manual retry).
  const [attempt, setAttempt] = useState(0);
  const autoRetriesRef = useRef<{ url?: string; count: number }>({ count: 0 });

  useEffect(() => {
    if (!url || !isProxiedMediaUrl(url)) return;
    if (autoRetriesRef.current.url !== url) {
      autoRetriesRef.current = { url, count: 0 };
    }

    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    // Held in a local rather than read back off state, because that is
    // exactly the bug this replaces: the previous implementation's cleanup
    // closed over a `src` that was still null when the effect ran, so no
    // object URL was ever revoked.
    let objectUrl: string | null = null;

    loadMediaBlob(url)
      .then((blob) => {
        if (cancelled) return;
        autoRetriesRef.current.count = 0;
        objectUrl = URL.createObjectURL(blob);
        setResolved({ url, objectUrl, failed: false });
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        // Failures are never cached by loadMediaBlob, so a later attempt
        // genuinely goes back to the network.
        const retries = autoRetriesRef.current;
        if (
          !isDefinitiveFailure(error) &&
          retries.count < RETRY_DELAYS_MS.length
        ) {
          const delay = RETRY_DELAYS_MS[retries.count];
          retries.count += 1;
          timer = setTimeout(() => setAttempt((n) => n + 1), delay);
          return;
        }
        setResolved({ url, objectUrl: null, failed: true });
      });

    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [url, attempt]);

  const retry = useCallback(() => {
    autoRetriesRef.current = { url, count: 0 };
    setResolved(null);
    setAttempt((n) => n + 1);
  }, [url]);

  if (!url) return { src: null, status: "idle", retry };

  // Nothing to load for a public URL — derived here rather than pushed
  // through state so the first paint already has the image.
  if (!isProxiedMediaUrl(url)) return { src: url, status: "ready", retry };

  // A result for a *previous* URL is stale; the new URL's load is already
  // in flight, so report loading rather than flashing the old image.
  if (resolved?.url === url) {
    return resolved.failed
      ? { src: null, status: "error", retry }
      : { src: resolved.objectUrl, status: "ready", retry };
  }

  return { src: null, status: "loading", retry };
}
