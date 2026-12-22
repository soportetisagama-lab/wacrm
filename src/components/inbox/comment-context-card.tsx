"use client";

import { useEffect, useState } from "react";
import { format } from "date-fns";
import { MessageSquareQuote } from "lucide-react";
import { useTranslations } from "next-intl";
import type { CommentContext } from "@/lib/social/comment-context";

/**
 * Right-panel section for Facebook / Instagram chats that began with a
 * comment: what the person wrote and on which post. Renders nothing for
 * any other chat. Mount with `key={conversationId}`.
 */
export function CommentContextCard({ conversationId }: { conversationId: string }) {
  const t = useTranslations("Inbox.sidebar");
  const [comments, setComments] = useState<CommentContext[]>([]);

  useEffect(() => {
    let cancelled = false;
    fetch(`/api/social/comment-context?conversation_id=${encodeURIComponent(conversationId)}`)
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { comments?: CommentContext[] } | null) => {
        if (!cancelled) setComments(data?.comments ?? []);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [conversationId]);

  if (comments.length === 0) return null;

  return (
    <>
      <div className="my-4 border-t border-border" />
      <div>
        <div className="flex items-center gap-2 px-1 text-xs font-medium uppercase tracking-wider text-muted-foreground">
          <MessageSquareQuote className="h-3 w-3" />
          {t("commentSource")}
        </div>
        <div className="mt-2 space-y-2">
          {comments.map((c) => (
            <div key={c.id} className="rounded-lg bg-muted px-3 py-2">
              <p className="whitespace-pre-wrap break-words text-sm text-foreground">
                {c.text ? `“${c.text}”` : t("commentUnavailable")}
              </p>
              <p className="mt-1 text-xs text-muted-foreground">
                {format(new Date(c.createdAt), "dd/MM/yyyy HH:mm")}
              </p>
              {(c.post.text || c.post.imageUrl || c.post.url) && (
                <div className="mt-2 border-t border-border pt-2">
                  <p className="text-xs font-medium text-muted-foreground">{t("commentPost")}</p>
                  {c.post.imageUrl && (
                    // Meta CDN link that expires: not worth optimizing.
                    // eslint-disable-next-line @next/next/no-img-element
                    <img
                      src={c.post.imageUrl}
                      alt=""
                      referrerPolicy="no-referrer"
                      className="mt-1 max-h-40 w-full rounded-md object-cover"
                    />
                  )}
                  {c.post.text && (
                    <p className="mt-1 line-clamp-4 break-words text-xs text-foreground">{c.post.text}</p>
                  )}
                  {c.post.url && (
                    <a
                      href={c.post.url}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="mt-1 inline-block text-xs font-medium text-primary hover:underline"
                    >
                      {t("viewPost")}
                    </a>
                  )}
                </div>
              )}
            </div>
          ))}
        </div>
      </div>
    </>
  );
}
