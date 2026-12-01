"use client";

import { useEffect, useRef, useCallback, useState } from "react";
import type { Message, Conversation } from "@/types";
import { useRealtimeHub, type RealtimeEvent } from "@/hooks/use-realtime-hub";

interface UseRealtimeOptions {
  /**
   * Kept for API compatibility. All consumers now share the single
   * dashboard channel owned by RealtimeHubProvider, so the name is not
   * used to open a channel anymore.
   */
  channelName?: string;
  onMessageEvent?: (event: RealtimeEvent<Message>) => void;
  onConversationEvent?: (event: RealtimeEvent<Conversation>) => void;
  enabled?: boolean;
}

/**
 * Messages + conversations realtime for a page. Listens on the shared
 * dashboard channel (see use-realtime-hub.tsx) instead of opening its
 * own, so the database only fans these changes out once per tab.
 */
export function useRealtime({
  onMessageEvent,
  onConversationEvent,
  enabled = true,
}: UseRealtimeOptions) {
  const hub = useRealtimeHub();
  const [detached, setDetached] = useState(false);

  // Store latest callbacks in refs to avoid re-registering when the
  // parent re-renders with fresh closures. Assigned inside an effect
  // so the mutation doesn't happen during render (React 19's refs
  // rule) — listeners only read `.current` inside async Realtime
  // callbacks, which always run after the render that updates it.
  const onMessageRef = useRef(onMessageEvent);
  const onConversationRef = useRef(onConversationEvent);
  useEffect(() => {
    onMessageRef.current = onMessageEvent;
    onConversationRef.current = onConversationEvent;
  });

  const active = enabled && !detached;
  const { onMessage, onConversation } = hub;

  useEffect(() => {
    if (!active) return;
    const offMessage = onMessage((e) => onMessageRef.current?.(e));
    const offConversation = onConversation((e) => onConversationRef.current?.(e));
    return () => {
      offMessage();
      offConversation();
    };
  }, [active, onMessage, onConversation]);

  const unsubscribe = useCallback(() => {
    setDetached(true);
  }, []);

  return { isConnected: active && hub.isConnected, unsubscribe };
}
