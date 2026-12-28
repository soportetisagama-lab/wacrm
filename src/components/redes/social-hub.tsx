'use client';

import { useCallback, useEffect, useState } from 'react';
import { format, parseISO } from 'date-fns';
import {
  ExternalLink,
  Eye,
  EyeOff,
  Loader2,
  MessagesSquare,
  RefreshCw,
  Reply,
} from 'lucide-react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';

import { Skeleton } from '@/components/dashboard/skeleton';
import { commentOutcome } from '@/components/agents/comment-outcome';
import { PageHero } from '@/components/layout/page-hero';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Textarea } from '@/components/ui/textarea';
import { CHANNEL_LABEL } from '@/lib/channels/types';
import type { HubComment, HubLine } from '@/lib/social/hub';
import { cn } from '@/lib/utils';
import { ComplaintRegister } from './complaint-register';

const REFRESH_MS = 60_000;
const REPLY_MAX = 900;

/** Each line's own color, only as a dot next to its name. */
const LINE_DOT: Record<string, string> = {
  inox: 'bg-blue-500',
  castor: 'bg-zinc-400',
  maxi: 'bg-fuchsia-600',
  retail: 'bg-orange-500',
  industrial: 'bg-blue-900',
};

const VIEWS = ['all', 'complaints', 'hidden'] as const;
type View = (typeof VIEWS)[number];

const CATEGORIES = [
  'insulto',
  'spam',
  'reclamo',
  'duda',
  'critica',
  'consulta',
  'elogio',
  'otro',
] as const;

const keyOf = (i: HubComment) => `${i.line}:${i.channel}:${i.comment_id}`;

function inView(item: HubComment, view: View): boolean {
  if (view === 'complaints')
    return item.category === 'reclamo' || !!item.alert_reason;
  if (view === 'hidden') return item.hidden;
  return true;
}

/** "Redes": comments of every line, to filter, answer, hide or show. */
export function SocialHub() {
  const t = useTranslations('Redes');
  const tc = useTranslations('Agents.comments');
  const [data, setData] = useState<{
    lines: HubLine[];
    items: HubComment[];
  } | null>(null);
  const [failed, setFailed] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [line, setLine] = useState('all');
  const [view, setView] = useState<View>('all');
  const [section, setSection] = useState<'comments' | 'register'>('comments');
  const [busy, setBusy] = useState<string | null>(null);
  const [replyTo, setReplyTo] = useState<string | null>(null);
  const [text, setText] = useState('');

  const load = useCallback(async () => {
    try {
      const res = await fetch('/api/social/hub');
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
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') void load();
    }, REFRESH_MS);
    return () => clearInterval(timer);
  }, [load]);

  async function refresh() {
    setRefreshing(true);
    await load();
    setRefreshing(false);
  }

  async function act(item: HubComment, action: 'hide' | 'show' | 'reply') {
    const key = keyOf(item);
    setBusy(key);
    try {
      const res = await fetch('/api/social/hub', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          line: item.line,
          action,
          channel: item.channel,
          comment_id: item.comment_id,
          ...(action === 'reply' ? { text } : {}),
        }),
      });
      const json = await res.json().catch(() => null);
      if (!res.ok) {
        toast.error(json?.error ?? tc('saveFailed'));
        return;
      }
      const patch: Partial<HubComment> =
        action === 'reply'
          ? { answered: true }
          : {
              hidden: action === 'hide',
              hide_error: null,
              reviewed_at: new Date().toISOString(),
            };
      setData(
        (d) =>
          d && {
            ...d,
            items: d.items.map((i) =>
              keyOf(i) === key ? { ...i, ...patch } : i
            ),
          }
      );
      if (action === 'reply') {
        setReplyTo(null);
        setText('');
      }
      toast.success(
        action === 'reply'
          ? t('replied')
          : action === 'hide'
            ? tc('nowHidden')
            : tc('nowVisible')
      );
    } catch {
      toast.error(tc('saveFailed'));
    } finally {
      setBusy(null);
    }
  }

  const items = data?.items ?? [];
  const ofLine = items.filter((i) => line === 'all' || i.line === line);
  const shown = ofLine.filter((i) => inView(i, view));
  const down = data?.lines.filter((l) => l.status === 'error') ?? [];
  const labelOf = (id: string) =>
    data?.lines.find((l) => l.id === id)?.label ?? id;
  const selected = data?.lines.find((l) => l.id === line);

  return (
    <div className="space-y-4">
      <PageHero
        icon={MessagesSquare}
        title={t('title')}
        subtitle={t('subtitle')}
        actions={
          <Button
            variant="outline"
            size="sm"
            disabled={refreshing}
            onClick={refresh}
          >
            <RefreshCw
              className={cn('h-4 w-4', refreshing && 'animate-spin')}
            />
            {tc('refresh')}
          </Button>
        }
      />

      {failed && (
        <Alert>
          <AlertDescription>{tc('loadFailed')}</AlertDescription>
        </Alert>
      )}
      {!data && !failed && <Skeleton className="h-64 w-full" />}

      {data && (
        <>
          <div
            role="group"
            aria-label={t('title')}
            className="flex flex-wrap gap-2"
          >
            {(['comments', 'register'] as const).map((s) => (
              <Button
                key={s}
                variant={section === s ? 'default' : 'outline'}
                aria-pressed={section === s}
                onClick={() => setSection(s)}
              >
                {t(`section.${s}`)}
              </Button>
            ))}
          </div>
          <div className="space-y-2">
            <div
              role="group"
              aria-label={t('line')}
              className="flex flex-wrap gap-2"
            >
              {[{ id: 'all', label: t('allLines') }, ...data.lines].map((l) => (
                <Button
                  key={l.id}
                  size="sm"
                  variant={line === l.id ? 'default' : 'outline'}
                  aria-pressed={line === l.id}
                  onClick={() => setLine(l.id)}
                >
                  {l.id !== 'all' && (
                    <span
                      aria-hidden
                      className={cn(
                        'h-2 w-2 rounded-full',
                        LINE_DOT[l.id] ?? 'bg-muted-foreground'
                      )}
                    />
                  )}
                  {l.label}
                </Button>
              ))}
            </div>
            {section === 'comments' && (
              <div
                role="group"
                aria-label={t('show')}
                className="flex flex-wrap gap-2"
              >
                {VIEWS.map((v) => (
                  <Button
                    key={v}
                    size="sm"
                    variant={view === v ? 'secondary' : 'ghost'}
                    aria-pressed={view === v}
                    onClick={() => setView(v)}
                  >
                    {t(`view.${v}`)} (
                    {ofLine.filter((i) => inView(i, v)).length})
                  </Button>
                ))}
              </div>
            )}
          </div>

          {down.length > 0 && (
            <Alert>
              <AlertDescription>
                {t('linesDown', { lines: down.map((l) => l.label).join(', ') })}
              </AlertDescription>
            </Alert>
          )}
          {selected?.status === 'ok' &&
            (!selected.connected || selected.mode === 'off') && (
              <Alert>
                <AlertDescription>
                  {t(selected.connected ? 'agentOff' : 'notConnected')}
                </AlertDescription>
              </Alert>
            )}

          {section === 'register' ? (
            <ComplaintRegister
              line={line}
              labelOf={labelOf}
              dotOf={(id) => LINE_DOT[id] ?? 'bg-muted-foreground'}
              refreshKey={data}
            />
          ) : (
            <Card>
              <CardContent>
                {shown.length === 0 ? (
                  <p className="text-muted-foreground py-10 text-center text-sm">
                    {t('empty')}
                  </p>
                ) : (
                  <ul className="divide-border divide-y">
                    {shown.map((item) => {
                      const key = keyOf(item);
                      const category = CATEGORIES.find(
                        (c) => c === item.category
                      );
                      return (
                        <li key={key} className="py-3">
                          <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:gap-4">
                            <div className="min-w-0 flex-1">
                              <div className="text-muted-foreground flex flex-wrap items-center gap-2 text-xs">
                                <Badge variant="outline" className="gap-1.5">
                                  <span
                                    aria-hidden
                                    className={cn(
                                      'h-2 w-2 rounded-full',
                                      LINE_DOT[item.line] ??
                                        'bg-muted-foreground'
                                    )}
                                  />
                                  {labelOf(item.line)}
                                </Badge>
                                <span className="text-foreground font-medium">
                                  {item.commenter_name ?? tc('noName')}
                                </span>
                                <span>{CHANNEL_LABEL[item.channel]}</span>
                                <span>
                                  {format(
                                    parseISO(item.created_at),
                                    'dd/MM HH:mm'
                                  )}
                                </span>
                                <Badge
                                  variant={
                                    category === 'reclamo'
                                      ? 'destructive'
                                      : 'secondary'
                                  }
                                >
                                  {tc(`category.${category ?? 'none'}`)}
                                </Badge>
                              </div>
                              <p className="text-foreground mt-1 text-sm break-words">
                                {item.comment_text
                                  ? `“${item.comment_text}”`
                                  : tc('noText')}
                              </p>
                              <p className="text-muted-foreground mt-1 text-xs">
                                {[
                                  commentOutcome(item, tc),
                                  item.answered && t('answered'),
                                ]
                                  .filter(Boolean)
                                  .join(' · ')}
                              </p>
                            </div>
                            <div className="flex shrink-0 items-center gap-2">
                              {item.channel === 'messenger' && (
                                <a
                                  href={`https://www.facebook.com/${encodeURIComponent(item.comment_id)}`}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  aria-label={tc('open')}
                                  title={tc('open')}
                                  className="text-muted-foreground hover:text-foreground rounded-md p-2"
                                >
                                  <ExternalLink className="h-4 w-4" />
                                </a>
                              )}
                              <Button
                                variant="outline"
                                size="sm"
                                disabled={busy !== null}
                                aria-expanded={replyTo === key}
                                onClick={() => {
                                  setText('');
                                  setReplyTo(replyTo === key ? null : key);
                                }}
                              >
                                <Reply className="h-4 w-4" />
                                {t('reply')}
                              </Button>
                              <Button
                                variant="outline"
                                size="sm"
                                disabled={busy !== null}
                                onClick={() =>
                                  act(item, item.hidden ? 'show' : 'hide')
                                }
                              >
                                {busy === key && replyTo !== key ? (
                                  <Loader2 className="h-4 w-4 animate-spin" />
                                ) : item.hidden ? (
                                  <Eye className="h-4 w-4" />
                                ) : (
                                  <EyeOff className="h-4 w-4" />
                                )}
                                {item.hidden ? tc('show') : tc('hide')}
                              </Button>
                            </div>
                          </div>
                          {replyTo === key && (
                            <form
                              className="mt-3 space-y-2"
                              onSubmit={(e) => {
                                e.preventDefault();
                                void act(item, 'reply');
                              }}
                            >
                              <Textarea
                                autoFocus
                                rows={2}
                                value={text}
                                maxLength={REPLY_MAX}
                                onChange={(e) => setText(e.target.value)}
                                placeholder={t('replyPlaceholder')}
                                aria-label={t('replyPlaceholder')}
                              />
                              <div className="flex flex-wrap items-center justify-between gap-2">
                                <p className="text-muted-foreground text-xs">
                                  {t('replyHint', { line: labelOf(item.line) })}
                                </p>
                                <Button
                                  type="submit"
                                  size="sm"
                                  disabled={busy !== null || !text.trim()}
                                >
                                  {busy === key && (
                                    <Loader2 className="h-4 w-4 animate-spin" />
                                  )}
                                  {t('send')}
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
          )}
        </>
      )}
    </div>
  );
}
