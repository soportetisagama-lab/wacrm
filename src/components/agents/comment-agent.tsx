'use client';

import { useCallback, useEffect, useState } from 'react';
import { format, parseISO } from 'date-fns';
import { Eye, EyeOff, ExternalLink, Loader2, Plus, RefreshCw, X } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';

import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { ProbarComentario } from '@/components/probar-bot/probar-comentario';
import { Skeleton } from '@/components/dashboard/skeleton';
import { cn } from '@/lib/utils';

const MODES = ['off', 'observe', 'on'] as const;
type Mode = (typeof MODES)[number];

type Category =
  | 'insulto'
  | 'spam'
  | 'reclamo'
  | 'duda'
  | 'critica'
  | 'consulta'
  | 'elogio'
  | 'otro';

interface Item {
  channel: 'instagram' | 'messenger';
  comment_id: string;
  commenter_name: string | null;
  comment_text: string | null;
  mode: 'observe' | 'on';
  category: Category | null;
  wants_hide: boolean;
  wants_dm: boolean;
  hidden: boolean;
  hide_error: string | null;
  alert_reason: string | null;
  dm_status: 'sent' | 'already' | 'failed' | null;
  reviewed_at: string | null;
  created_at: string;
}

interface State {
  ready: boolean;
  can_edit: boolean;
  mode: Mode;
  words: string[];
  has_community_manager: boolean;
  items: Item[];
}

/**
 * "Comentarios" tab of Agentes IA: what the comment agent did with each
 * Facebook / Instagram comment. Admins and the Community Manager can hide
 * or show one by hand; only admins see the switch and the word list.
 */
export function CommentAgent() {
  const t = useTranslations('Agents.comments');
  const [state, setState] = useState<State | null>(null);
  const [failed, setFailed] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [word, setWord] = useState('');

  const load = useCallback(async () => {
    try {
      const res = await fetch('/api/social/moderation');
      const json = await res.json().catch(() => null);
      if (!res.ok || !json) throw new Error();
      setState(json);
      setFailed(false);
    } catch {
      setFailed(true);
    }
  }, []);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load();
  }, [load]);

  async function refresh() {
    setRefreshing(true);
    await load();
    setRefreshing(false);
  }

  async function save(patch: { mode?: Mode; words?: string[] }): Promise<boolean> {
    setSaving(true);
    try {
      const res = await fetch('/api/social/moderation', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
      });
      const json = await res.json().catch(() => null);
      if (!res.ok) {
        toast.error(json?.error ?? t('saveFailed'));
        return false;
      }
      setState((s) =>
        s ? { ...s, mode: json?.mode ?? s.mode, words: json?.words ?? s.words } : s,
      );
      toast.success(t('saved'));
      return true;
    } catch {
      toast.error(t('saveFailed'));
      return false;
    } finally {
      setSaving(false);
    }
  }

  async function addWord() {
    const clean = word.trim();
    if (!clean || !state) return;
    if (await save({ words: [...state.words, clean] })) setWord('');
  }

  async function setHidden(item: Item, hidden: boolean) {
    const key = `${item.channel}:${item.comment_id}`;
    setBusy(key);
    try {
      const res = await fetch('/api/social/moderation/action', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ channel: item.channel, comment_id: item.comment_id, hidden }),
      });
      const json = await res.json().catch(() => null);
      if (!res.ok) {
        toast.error(json?.error ?? t('saveFailed'));
        return;
      }
      setState((s) =>
        s
          ? {
              ...s,
              items: s.items.map((i) =>
                i.channel === item.channel && i.comment_id === item.comment_id
                  ? { ...i, hidden, hide_error: null, reviewed_at: new Date().toISOString() }
                  : i,
              ),
            }
          : s,
      );
      toast.success(hidden ? t('nowHidden') : t('nowVisible'));
    } catch {
      toast.error(t('saveFailed'));
    } finally {
      setBusy(null);
    }
  }

  function outcome(item: Item): string {
    if (item.mode === 'observe' && !item.reviewed_at) {
      if (item.wants_hide) return item.wants_dm ? t('wouldHideAndWrite') : t('wouldHide');
      if (!item.wants_dm) return t('wouldKeep');
      return item.alert_reason ? t('wouldAlert') : t('wouldAnswer');
    }
    const parts = [item.hidden ? t('hidden') : t('visible')];
    if (item.dm_status) parts.push(t(`dm.${item.dm_status}`));
    if (item.hide_error) parts.push(t('hideFailed'));
    if (item.reviewed_at) parts.push(t('byHand'));
    return parts.join(' · ');
  }

  if (failed && !state) {
    return (
      <Alert>
        <AlertDescription className="flex items-center justify-between gap-3">
          {t('loadFailed')}
          <Button variant="outline" size="sm" onClick={refresh}>
            {t('retry')}
          </Button>
        </AlertDescription>
      </Alert>
    );
  }
  if (!state) return <Skeleton className="h-64 w-full" />;
  if (!state.ready) {
    return (
      <Alert>
        <AlertDescription>{t('notReady')}</AlertDescription>
      </Alert>
    );
  }

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader>
          <CardTitle>{t('title')}</CardTitle>
          <CardDescription>{t('description')}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div role="group" aria-label={t('title')} className="flex flex-wrap gap-2">
            {MODES.map((m) => (
              <Button
                key={m}
                size="sm"
                variant={state.mode === m ? 'default' : 'outline'}
                aria-pressed={state.mode === m}
                disabled={!state.can_edit || saving}
                onClick={() => state.mode !== m && save({ mode: m })}
              >
                {t(`mode.${m}`)}
              </Button>
            ))}
          </div>
          <p className="text-sm text-muted-foreground">{t(`modeHint.${state.mode}`)}</p>
          {!state.has_community_manager && (
            <Alert>
              <AlertDescription>{t('noCommunityManager')}</AlertDescription>
            </Alert>
          )}
        </CardContent>
      </Card>

      {/* This line has no "Probar bot" page: the tester lives here. */}
      {state.can_edit && <ProbarComentario />}

      <Card>
        <CardHeader className="flex flex-row items-start justify-between gap-3">
          <div className="space-y-1">
            <CardTitle>{t('historyTitle')}</CardTitle>
            <CardDescription>{t('historyDescription')}</CardDescription>
          </div>
          <Button variant="outline" size="sm" disabled={refreshing} onClick={refresh}>
            <RefreshCw className={cn('h-4 w-4', refreshing && 'animate-spin')} />
            {t('refresh')}
          </Button>
        </CardHeader>
        <CardContent>
          {state.items.length === 0 ? (
            <p className="py-8 text-center text-sm text-muted-foreground">{t('empty')}</p>
          ) : (
            <ul className="divide-y divide-border">
              {state.items.map((item) => {
                const key = `${item.channel}:${item.comment_id}`;
                const label = item.category ? t(`category.${item.category}`) : t('category.none');
                return (
                  <li key={key} className="flex flex-col gap-2 py-3 sm:flex-row sm:items-center sm:gap-4">
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                        <span className="font-medium text-foreground">
                          {item.commenter_name ?? t('noName')}
                        </span>
                        <span>{item.channel === 'instagram' ? 'Instagram' : 'Facebook'}</span>
                        <span>{format(parseISO(item.created_at), 'dd/MM HH:mm')}</span>
                        <Badge variant={item.category === 'reclamo' ? 'destructive' : 'secondary'}>
                          {label}
                        </Badge>
                      </div>
                      <p className="mt-1 text-sm break-words text-foreground">
                        {item.comment_text ? `“${item.comment_text}”` : t('noText')}
                      </p>
                      <p className="mt-1 text-xs text-muted-foreground">{outcome(item)}</p>
                    </div>
                    <div className="flex shrink-0 items-center gap-2">
                      {item.channel === 'messenger' && (
                        <a
                          href={`https://www.facebook.com/${encodeURIComponent(item.comment_id)}`}
                          target="_blank"
                          rel="noopener noreferrer"
                          aria-label={t('open')}
                          title={t('open')}
                          className="rounded-md p-2 text-muted-foreground hover:text-foreground"
                        >
                          <ExternalLink className="h-4 w-4" />
                        </a>
                      )}
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={busy === key}
                        onClick={() => setHidden(item, !item.hidden)}
                      >
                        {busy === key ? (
                          <Loader2 className="h-4 w-4 animate-spin" />
                        ) : item.hidden ? (
                          <Eye className="h-4 w-4" />
                        ) : (
                          <EyeOff className="h-4 w-4" />
                        )}
                        {item.hidden ? t('show') : t('hide')}
                      </Button>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </CardContent>
      </Card>

      {state.can_edit && (
        <Card>
          <CardHeader>
            <CardTitle>{t('wordsTitle')}</CardTitle>
            <CardDescription>{t('wordsDescription')}</CardDescription>
          </CardHeader>
          <CardContent className="space-y-3">
            <form
              className="flex gap-2"
              onSubmit={(e) => {
                e.preventDefault();
                void addWord();
              }}
            >
              <Input
                value={word}
                maxLength={40}
                onChange={(e) => setWord(e.target.value)}
                placeholder={t('wordPlaceholder')}
                aria-label={t('wordPlaceholder')}
              />
              <Button type="submit" disabled={saving || !word.trim()}>
                <Plus className="h-4 w-4" />
                {t('add')}
              </Button>
            </form>
            <div className="flex flex-wrap gap-2">
              {state.words.map((w) => (
                <Badge key={w} variant="secondary" className="gap-1">
                  {w}
                  <button
                    type="button"
                    disabled={saving}
                    aria-label={t('removeWord', { word: w })}
                    onClick={() => save({ words: state.words.filter((x) => x !== w) })}
                    className="rounded-full p-0.5 hover:text-destructive"
                  >
                    <X className="h-3 w-3" />
                  </button>
                </Badge>
              ))}
            </div>
          </CardContent>
        </Card>
      )}
    </div>
  );
}
