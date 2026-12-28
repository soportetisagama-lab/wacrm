'use client';

import { useCallback, useEffect, useState } from 'react';
import { format, parseISO } from 'date-fns';
import {
  Check,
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
import { CHANNEL_LABEL, type SocialChannel } from '@/lib/channels/types';
import type { HubComment, HubLine } from '@/lib/social/hub';
import { cn } from '@/lib/utils';
import { ComplaintRegister } from './complaint-register';
import { NETWORK_STYLE, NetworkGlyph, NetworkPill } from './network-mark';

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

/** Facebook first, then the order of the subtitle. */
const NETWORKS = [
  'messenger',
  'instagram',
  'tiktok',
] as const satisfies readonly SocialChannel[];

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

const CATEGORY_TINT: Partial<Record<string, string>> = {
  consulta: 'bg-sky-500/15 text-sky-700 [[data-mode=dark]_&]:text-sky-300',
  duda: 'bg-amber-500/15 text-amber-700 [[data-mode=dark]_&]:text-amber-300',
  critica:
    'bg-orange-500/15 text-orange-700 [[data-mode=dark]_&]:text-orange-300',
  elogio:
    'bg-emerald-500/15 text-emerald-700 [[data-mode=dark]_&]:text-emerald-300',
};

/** "@torosil" → "T". */
const initialOf = (name: string | null) =>
  name?.match(/[\p{L}\p{N}]/u)?.[0].toUpperCase() ?? '?';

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
  const [network, setNetwork] = useState<'all' | SocialChannel>('all');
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
  const ofNetwork = ofLine.filter(
    (i) => network === 'all' || i.channel === network
  );
  const shown = ofNetwork.filter((i) => inView(i, view));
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
                aria-label={t('network')}
                className="grid grid-cols-2 gap-3 py-2 lg:grid-cols-4"
              >
                {(['all', ...NETWORKS] as const).map((n) => {
                  const list = ofLine.filter(
                    (i) => n === 'all' || i.channel === n
                  );
                  const complaints = list.filter((i) =>
                    inView(i, 'complaints')
                  ).length;
                  return (
                    <button
                      key={n}
                      type="button"
                      aria-pressed={network === n}
                      onClick={() => setNetwork(n)}
                      className={cn(
                        'focus-visible:ring-ring ring-offset-background relative isolate flex items-center gap-3 overflow-hidden rounded-2xl p-3 text-left text-white shadow-sm ring-offset-2 transition hover:-translate-y-0.5 hover:shadow-lg focus-visible:ring-2 focus-visible:outline-none motion-reduce:transform-none sm:p-4',
                        n === 'all' && 'bg-primary text-primary-foreground',
                        network === n
                          ? 'ring-foreground/70 ring-2'
                          : network !== 'all' && 'opacity-60 hover:opacity-100'
                      )}
                      style={
                        n === 'all'
                          ? undefined
                          : { background: NETWORK_STYLE[n].background }
                      }
                    >
                      <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-white/20 sm:h-12 sm:w-12">
                        {n === 'all' ? (
                          <MessagesSquare aria-hidden className="h-6 w-6" />
                        ) : (
                          <NetworkGlyph
                            channel={n}
                            className="h-6 w-6 sm:h-7 sm:w-7"
                          />
                        )}
                      </span>
                      <span className="min-w-0">
                        <span className="block truncate text-sm font-semibold">
                          {n === 'all' ? t('allNetworks') : CHANNEL_LABEL[n]}
                        </span>
                        <span className="block text-2xl leading-tight font-extrabold tabular-nums">
                          {list.length}
                        </span>
                        <span className="block text-xs leading-tight">
                          {t('complaintCount', { count: complaints })}
                        </span>
                      </span>
                      {n !== 'all' && (
                        <NetworkGlyph
                          channel={n}
                          className="pointer-events-none absolute -right-4 -bottom-5 -z-10 h-24 w-24 opacity-15"
                        />
                      )}
                    </button>
                  );
                })}
              </div>
            )}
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
                    {ofNetwork.filter((i) => inView(i, v)).length})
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
            <>
              {shown.length === 0 ? (
                <Card>
                  <CardContent>
                    <p className="text-muted-foreground py-10 text-center text-sm">
                      {t('empty')}
                    </p>
                  </CardContent>
                </Card>
              ) : (
                <ul className="space-y-3">
                  {shown.map((item) => {
                    const key = keyOf(item);
                    const category = CATEGORIES.find(
                      (c) => c === item.category
                    );
                    const net = NETWORK_STYLE[item.channel];
                    return (
                      <li
                        key={key}
                        className={cn(
                          'bg-card ring-foreground/10 relative overflow-hidden rounded-2xl py-4 pr-4 pl-5 shadow-sm ring-1 transition-shadow hover:shadow-md',
                          category === 'reclamo' && 'ring-destructive/40'
                        )}
                      >
                        <span
                          aria-hidden
                          className="absolute inset-y-0 left-0 w-1.5"
                          style={{ background: net.bar }}
                        />
                        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:gap-4">
                          <div className="flex min-w-0 flex-1 gap-3">
                            <span
                              aria-hidden
                              className="text-foreground relative flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-base font-bold"
                              style={{
                                background: `color-mix(in oklab, ${net.accent} 18%, transparent)`,
                              }}
                            >
                              {initialOf(item.commenter_name)}
                              <span
                                className="ring-card absolute -right-1 -bottom-1 flex h-5 w-5 items-center justify-center rounded-full text-white ring-2"
                                style={{ background: net.background }}
                              >
                                <NetworkGlyph
                                  channel={item.channel}
                                  className="h-3 w-3"
                                />
                              </span>
                            </span>
                            <div className="min-w-0 flex-1">
                              <div className="text-muted-foreground flex flex-wrap items-center gap-2 text-xs">
                                <span className="text-foreground text-sm font-semibold break-all">
                                  {item.commenter_name ?? tc('noName')}
                                </span>
                                <NetworkPill channel={item.channel} />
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
                                <Badge
                                  variant={
                                    category === 'reclamo' ||
                                    category === 'insulto'
                                      ? 'destructive'
                                      : 'secondary'
                                  }
                                  className={
                                    category && CATEGORY_TINT[category]
                                  }
                                >
                                  {tc(`category.${category ?? 'none'}`)}
                                </Badge>
                                <span>
                                  {format(
                                    parseISO(item.created_at),
                                    'dd/MM HH:mm'
                                  )}
                                </span>
                              </div>
                              <p className="text-foreground mt-1.5 text-base break-words">
                                {item.comment_text
                                  ? `“${item.comment_text}”`
                                  : tc('noText')}
                              </p>
                              <p className="text-muted-foreground mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
                                <span className="inline-flex items-center gap-1">
                                  {item.hidden ? (
                                    <EyeOff
                                      aria-hidden
                                      className="h-3.5 w-3.5"
                                    />
                                  ) : (
                                    <Eye aria-hidden className="h-3.5 w-3.5" />
                                  )}
                                  {commentOutcome(item, tc)}
                                </span>
                                {item.answered && (
                                  <span className="inline-flex items-center gap-1 font-medium text-emerald-700 [[data-mode=dark]_&]:text-emerald-400">
                                    <Check
                                      aria-hidden
                                      className="h-3.5 w-3.5"
                                    />
                                    {t('answered')}
                                  </span>
                                )}
                              </p>
                            </div>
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
            </>
          )}
        </>
      )}
    </div>
  );
}
