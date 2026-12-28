'use client';

import { useCallback, useEffect, useState } from 'react';
import { format, parseISO } from 'date-fns';
import { ExternalLink, Loader2, Pencil } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';

import { Skeleton } from '@/components/dashboard/skeleton';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { CHANNEL_LABEL } from '@/lib/channels/types';
import type { Complaint, ComplaintStatus } from '@/lib/social/complaints';
import { cn } from '@/lib/utils';

const STATUSES: ComplaintStatus[] = ['pending', 'in_progress', 'resolved'];
const BADGE: Record<ComplaintStatus, 'destructive' | 'default' | 'secondary'> =
  {
    pending: 'destructive',
    in_progress: 'default',
    resolved: 'secondary',
  };

/** Where to find the person: their profile, or the comment on Facebook. */
function personUrl(c: Complaint): string | null {
  if (c.channel === 'messenger')
    return `https://www.facebook.com/${encodeURIComponent(c.comment_id)}`;
  const user = c.commenter_name?.match(/^@([\w.]+)$/)?.[1];
  if (!user) return null;
  return c.channel === 'tiktok'
    ? `https://www.tiktok.com/@${user}`
    : `https://www.instagram.com/${user}`;
}

type Draft = {
  status: ComplaintStatus;
  customer_name: string;
  customer_phone: string;
  note: string;
};

/** "Reclamos": who complained, who is dealing with it and how it ended. */
export function ComplaintRegister({
  line,
  labelOf,
  dotOf,
  refreshKey,
}: {
  line: string;
  labelOf: (line: string) => string;
  dotOf: (line: string) => string;
  /** Changes when the comments were read again. */
  refreshKey: unknown;
}) {
  const t = useTranslations('Redes.complaints');
  const [data, setData] = useState<{
    ready: boolean;
    items: Complaint[];
  } | null>(null);
  const [failed, setFailed] = useState(false);
  const [status, setStatus] = useState<'all' | ComplaintStatus>('all');
  const [editing, setEditing] = useState<string | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  /** The complaint as it was when the form was opened. */
  const [before, setBefore] = useState<Complaint | null>(null);
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    try {
      const res = await fetch('/api/social/complaints');
      const json = await res.json().catch(() => null);
      if (!res.ok || !json) throw new Error();
      setData(json);
      setFailed(false);
    } catch {
      setFailed(true);
    }
  }, []);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load();
  }, [load, refreshKey]);

  async function save(c: Complaint) {
    if (!draft) return;
    const { id } = c;
    // Only what changed: somebody else may be editing the same complaint.
    const changes = Object.fromEntries(
      Object.entries(draft).filter(([k, v]) => v !== (c[k as keyof Draft] ?? '')),
    );
    if (Object.keys(changes).length === 0) {
      setEditing(null);
      return;
    }
    setSaving(true);
    try {
      const res = await fetch('/api/social/complaints', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id, ...changes }),
      });
      const json = await res.json().catch(() => null);
      if (!res.ok || !json) {
        toast.error(json?.error ?? t('saveFailed'));
        return;
      }
      setData(
        (d) =>
          d && {
            ...d,
            items: d.items.map((i) => (i.id === id ? { ...i, ...json } : i)),
          }
      );
      setEditing(null);
      toast.success(t('saved'));
    } catch {
      toast.error(t('saveFailed'));
    } finally {
      setSaving(false);
    }
  }

  if (!data) {
    return failed ? (
      <Alert>
        <AlertDescription>{t('loadFailed')}</AlertDescription>
      </Alert>
    ) : (
      <Skeleton className="h-64 w-full" />
    );
  }
  if (!data.ready) {
    return (
      <Alert>
        <AlertDescription>{t('notReady')}</AlertDescription>
      </Alert>
    );
  }

  const ofLine = data.items.filter((i) => line === 'all' || i.line === line);
  const shown = ofLine.filter((i) => status === 'all' || i.status === status);

  return (
    <div className="space-y-4">
      <div
        role="group"
        aria-label={t('status')}
        className="flex flex-wrap gap-2"
      >
        {(['all', ...STATUSES] as const).map((s) => (
          <Button
            key={s}
            size="sm"
            variant={status === s ? 'secondary' : 'ghost'}
            aria-pressed={status === s}
            onClick={() => setStatus(s)}
          >
            {t(`filter.${s}`)} (
            {ofLine.filter((i) => s === 'all' || i.status === s).length})
          </Button>
        ))}
      </div>
      <Card>
        <CardContent>
          {shown.length === 0 ? (
            <p className="text-muted-foreground py-10 text-center text-sm">
              {t('empty')}
            </p>
          ) : (
            <ul className="divide-border divide-y">
              {shown.map((c) => {
                const url = personUrl(c);
                const contact = [c.customer_name, c.customer_phone]
                  .filter(Boolean)
                  .join(' · ');
                return (
                  <li key={c.id} className="py-3">
                    <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:gap-4">
                      <div className="min-w-0 flex-1">
                        <div className="text-muted-foreground flex flex-wrap items-center gap-2 text-xs">
                          <Badge variant={BADGE[c.status]}>
                            {t(`filter.${c.status}`)}
                          </Badge>
                          <Badge variant="outline" className="gap-1.5">
                            <span
                              aria-hidden
                              className={cn(
                                'h-2 w-2 rounded-full',
                                dotOf(c.line)
                              )}
                            />
                            {labelOf(c.line)}
                          </Badge>
                          {url ? (
                            <a
                              href={url}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="text-foreground inline-flex items-center gap-1 font-medium hover:underline"
                            >
                              {c.commenter_name ?? t('noName')}
                              <ExternalLink aria-hidden className="h-3 w-3" />
                            </a>
                          ) : (
                            <span className="text-foreground font-medium">
                              {c.commenter_name ?? t('noName')}
                            </span>
                          )}
                          <span>{CHANNEL_LABEL[c.channel]}</span>
                          <span>
                            {format(
                              parseISO(c.commented_at),
                              'dd/MM/yyyy HH:mm'
                            )}
                          </span>
                        </div>
                        <p className="text-foreground mt-1 text-sm break-words">
                          “{c.comment_text ?? ''}”
                        </p>
                        <p className="text-muted-foreground mt-1 text-xs">
                          {t('customer')}: {contact || t('noContact')}
                        </p>
                        {c.note && (
                          <p className="text-muted-foreground mt-1 text-xs break-words whitespace-pre-wrap">
                            {t('note')}: {c.note}
                          </p>
                        )}
                        {c.handled_at && (
                          <p className="text-muted-foreground mt-1 text-xs">
                            {t('handledBy', {
                              name: c.handled_by_name ?? '—',
                              date: format(
                                parseISO(c.handled_at),
                                'dd/MM HH:mm'
                              ),
                            })}
                          </p>
                        )}
                      </div>
                      <Button
                        variant="outline"
                        size="sm"
                        className="shrink-0"
                        disabled={saving}
                        aria-expanded={editing === c.id}
                        onClick={() => {
                          setEditing(editing === c.id ? null : c.id);
                          setBefore(c);
                          setDraft({
                            status: c.status,
                            customer_name: c.customer_name ?? '',
                            customer_phone: c.customer_phone ?? '',
                            note: c.note ?? '',
                          });
                        }}
                      >
                        <Pencil className="h-4 w-4" />
                        {t('attend')}
                      </Button>
                    </div>
                    {editing === c.id && draft && (
                      <form
                        className="border-border mt-3 space-y-3 rounded-lg border p-3"
                        onSubmit={(e) => {
                          e.preventDefault();
                          if (before) void save(before);
                        }}
                      >
                        <div
                          role="group"
                          aria-label={t('status')}
                          className="flex flex-wrap gap-2"
                        >
                          {STATUSES.map((s) => (
                            <Button
                              key={s}
                              type="button"
                              size="sm"
                              variant={
                                draft.status === s ? 'default' : 'outline'
                              }
                              aria-pressed={draft.status === s}
                              onClick={() => setDraft({ ...draft, status: s })}
                            >
                              {t(`filter.${s}`)}
                            </Button>
                          ))}
                        </div>
                        <div className="grid gap-3 sm:grid-cols-2">
                          <div className="space-y-1">
                            <Label htmlFor={`name-${c.id}`}>
                              {t('customerName')}
                            </Label>
                            <Input
                              id={`name-${c.id}`}
                              maxLength={120}
                              value={draft.customer_name}
                              onChange={(e) =>
                                setDraft({
                                  ...draft,
                                  customer_name: e.target.value,
                                })
                              }
                            />
                          </div>
                          <div className="space-y-1">
                            <Label htmlFor={`phone-${c.id}`}>
                              {t('customerPhone')}
                            </Label>
                            <Input
                              id={`phone-${c.id}`}
                              type="tel"
                              maxLength={30}
                              value={draft.customer_phone}
                              onChange={(e) =>
                                setDraft({
                                  ...draft,
                                  customer_phone: e.target.value,
                                })
                              }
                            />
                          </div>
                        </div>
                        <div className="space-y-1">
                          <Label htmlFor={`note-${c.id}`}>{t('note')}</Label>
                          <Textarea
                            id={`note-${c.id}`}
                            rows={2}
                            maxLength={1000}
                            value={draft.note}
                            placeholder={t('notePlaceholder')}
                            onChange={(e) =>
                              setDraft({ ...draft, note: e.target.value })
                            }
                          />
                        </div>
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <p className="text-muted-foreground text-xs">
                            {t('internalHint')}
                          </p>
                          <Button type="submit" size="sm" disabled={saving}>
                            {saving && (
                              <Loader2 className="h-4 w-4 animate-spin" />
                            )}
                            {t('save')}
                          </Button>
                        </div>
                      </form>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
