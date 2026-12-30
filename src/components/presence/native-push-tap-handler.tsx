"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";
import { PushNotifications } from "@capacitor/push-notifications";

import { PENDING_REPLIES_URL, openInboxChat, openPendingReplies } from "@/lib/inbox/inbox-url";

/**
 * NativePushTapHandler — headless, Android wrapper only. Opens what a
 * tapped push is about: its chat (`conversationId`) or its page (`route`),
 * see sendPushToUser's callers. The plugin keeps the tap that started the
 * app until this listener exists, so it works with the app closed too.
 */
export function NativePushTapHandler() {
  const router = useRouter();

  useEffect(() => {
    const handle = PushNotifications.addListener("pushNotificationActionPerformed", ({ notification }) => {
      const data = (notification.data ?? {}) as { conversationId?: string; route?: string };
      if (data.conversationId) openInboxChat(router, data.conversationId);
      else if (data.route === PENDING_REPLIES_URL) openPendingReplies(router);
      else if (data.route && /^\/[^/]/.test(data.route)) router.push(data.route);
    });
    handle.catch((err) => console.error("[native-push] tap listener failed:", err));
    return () => {
      handle.then((h) => h.remove()).catch(() => {});
    };
  }, [router]);

  return null;
}
