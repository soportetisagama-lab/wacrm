"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import type { RealtimeChannel } from "@supabase/supabase-js";

import { createClient } from "@/lib/supabase/client";
import type { Conversation, Message } from "@/types";

export interface RealtimeEvent<T> {
  eventType: "INSERT" | "UPDATE" | "DELETE";
  new: T;
  old: Partial<T>;
}

type Listener<T> = (event: RealtimeEvent<T>) => void;

interface RealtimeHub {
  /** True while the shared channel is SUBSCRIBED. */
  isConnected: boolean;
  /** Register a messages listener; returns the unsubscribe function. */
  onMessage: (fn: Listener<Message>) => () => void;
  /** Register a conversations listener; returns the unsubscribe function. */
  onConversation: (fn: Listener<Conversation>) => () => void;
}

const RealtimeHubContext = createContext<RealtimeHub | null>(null);

/**
 * Owns the ONE Supabase Realtime channel for `messages` and
 * `conversations` postgres_changes in the dashboard. Mount once in the
 * dashboard shell. Every consumer (Bandeja via useRealtime, the total
 * unread count, the assigned-message notifier) registers a listener
 * here instead of opening its own channel — each extra channel was a
 * full extra set of realtime.subscription rows and WAL fan-out in the
 * database for the very same events. Filtering stays in the client
 * (RLS already scopes what each user receives).
 *
 * Reconnects are handled by supabase-js (the channel rejoins on its
 * own); `isConnected` mirrors the channel status so the Bandeja keeps
 * its reconnect resync.
 */
export function RealtimeHubProvider({ children }: { children: ReactNode }) {
  const [isConnected, setIsConnected] = useState(false);
  const messageListeners = useRef(new Set<Listener<Message>>());
  const conversationListeners = useRef(new Set<Listener<Conversation>>());

  useEffect(() => {
    const supabase = createClient();
    const channel: RealtimeChannel = supabase
      .channel("dashboard-realtime")
      .on(
        "postgres_changes",
        { event: "*", schema: "public", table: "messages" },
        (payload) => {
          const event: RealtimeEvent<Message> = {
            eventType: payload.eventType as RealtimeEvent<Message>["eventType"],
            new: payload.new as Message,
            old: payload.old as Partial<Message>,
          };
          for (const fn of messageListeners.current) {
            try {
              fn(event);
            } catch (err) {
              console.error("[RealtimeHub] message listener error:", err);
            }
          }
        },
      )
      .on(
        "postgres_changes",
        { event: "*", schema: "public", table: "conversations" },
        (payload) => {
          const event: RealtimeEvent<Conversation> = {
            eventType: payload.eventType as RealtimeEvent<Conversation>["eventType"],
            new: payload.new as Conversation,
            old: payload.old as Partial<Conversation>,
          };
          for (const fn of conversationListeners.current) {
            try {
              fn(event);
            } catch (err) {
              console.error("[RealtimeHub] conversation listener error:", err);
            }
          }
        },
      )
      .subscribe((status) => {
        setIsConnected(status === "SUBSCRIBED");
      });

    return () => {
      supabase.removeChannel(channel);
      setIsConnected(false);
    };
  }, []);

  const onMessage = useCallback((fn: Listener<Message>) => {
    messageListeners.current.add(fn);
    return () => {
      messageListeners.current.delete(fn);
    };
  }, []);

  const onConversation = useCallback((fn: Listener<Conversation>) => {
    conversationListeners.current.add(fn);
    return () => {
      conversationListeners.current.delete(fn);
    };
  }, []);

  const value = useMemo(
    () => ({ isConnected, onMessage, onConversation }),
    [isConnected, onMessage, onConversation],
  );

  return (
    <RealtimeHubContext.Provider value={value}>
      {children}
    </RealtimeHubContext.Provider>
  );
}

/** The shared realtime hub. Throws outside `RealtimeHubProvider`. */
export function useRealtimeHub(): RealtimeHub {
  const hub = useContext(RealtimeHubContext);
  if (!hub) {
    throw new Error("useRealtimeHub must be used inside RealtimeHubProvider");
  }
  return hub;
}
