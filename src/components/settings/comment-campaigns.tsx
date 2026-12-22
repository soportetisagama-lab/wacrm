'use client';

import { useCallback, useEffect, useState } from 'react';
import { Loader2, Pencil, Plus } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';

import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import { CAMPAIGN_TEMPLATES, nextDay, type CampaignTemplate } from '@/lib/social/campaign-templates';

interface Campaign {
  id: string;
  name: string;
  keywords: string[];
  public_text: string;
  private_text: string;
  starts_on: string | null;
  ends_on: string | null;
  enabled: boolean;
}

/** The form; `keywords` as typed, separated by commas. */
interface Draft {
  id?: string;
  name: string;
  keywords: string;
  public_text: string;
  private_text: string;
  starts_on: string;
  ends_on: string;
  enabled: boolean;
}

const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Lima' }).format(new Date());
const shortDay = (day: string) => day.split('-').reverse().join('/');

const EMPTY: Draft = {
  name: '',
  keywords: '',
  public_text: '',
  private_text: '',
  starts_on: '',
  ends_on: '',
  enabled: true,
};

function fromTemplate(tpl: CampaignTemplate): Draft {
  return {
    ...EMPTY,
    name: tpl.name,
    keywords: tpl.keywords.join(', '),
    public_text: tpl.public_text,
    private_text: tpl.private_text,
    ends_on: tpl.endsOn ? nextDay(tpl.endsOn, today()) : '',
  };
}

function toDraft(c: Campaign): Draft {
  return { ...c, keywords: c.keywords.join(', '), starts_on: c.starts_on ?? '', ends_on: c.ends_on ?? '' };
}

/**
 * Settings → Redes sociales: replies for comments with a given word
 * ("navidad"). Rendered inside SocialConfig, which only admins open.
 */
export function CommentCampaigns({ repliesOn }: { repliesOn: boolean }) {
  const t = useTranslations('Settings.social.campaigns');
  const [campaigns, setCampaigns] = useState<Campaign[] | null>(null);
  const [state, setState] = useState<'loading' | 'ready' | 'missing' | 'failed'>('loading');
  const [draft, setDraft] = useState<Draft | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const res = await fetch('/api/social/campaigns', { cache: 'no-store' });
      if (!res.ok) throw new Error();
      const data = (await res.json()) as { ready: boolean; campaigns: Campaign[] };
      setCampaigns(data.campaigns);
      setState(data.ready ? 'ready' : 'missing');
    } catch {
      setState('failed');
    }
  }, []);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load();
  }, [load]);

  function open(next: Draft) {
    setConfirmDelete(false);
    setDraft(next);
  }

  async function send(request: () => Promise<Response>, done: string): Promise<boolean> {
    setBusy(true);
    try {
      const res = await request();
      if (!res.ok) {
        const data = (await res.json().catch(() => null)) as { error?: string } | null;
        toast.error(data?.error ?? t('saveFailed'));
        return false;
      }
      toast.success(done);
      await load();
      return true;
    } catch {
      toast.error(t('saveFailed'));
      return false;
    } finally {
      setBusy(false);
    }
  }

  const save = (d: Draft) =>
    send(
      () =>
        fetch('/api/social/campaigns', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ...d, keywords: d.keywords.split(',') }),
        }),
      t('saved'),
    );

  const remove = (id: string) =>
    send(() => fetch(`/api/social/campaigns?id=${encodeURIComponent(id)}`, { method: 'DELETE' }), t('deleted'));

  function statusOf(c: Campaign): { label: string; active: boolean } {
    const day = today();
    if (!c.enabled) return { label: t('statusOff'), active: false };
    if (c.ends_on && c.ends_on < day) return { label: t('statusEnded'), active: false };
    if (c.starts_on && c.starts_on > day) return { label: t('statusScheduled'), active: false };
    return repliesOn ? { label: t('statusActive'), active: true } : { label: t('statusOff'), active: false };
  }

  function datesOf(c: Campaign): string {
    if (c.starts_on && c.ends_on) return t('datesRange', { from: shortDay(c.starts_on), to: shortDay(c.ends_on) });
    if (c.starts_on) return t('datesFrom', { from: shortDay(c.starts_on) });
    if (c.ends_on) return t('datesTo', { to: shortDay(c.ends_on) });
    return t('datesNone');
  }

  const set = (patch: Partial<Draft>) => setDraft((d) => (d ? { ...d, ...patch } : d));

  return (
    <Card>
      <CardHeader>
        <CardTitle>{t('title')}</CardTitle>
        <CardDescription>{t('description')}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {state === 'loading' && <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />}
        {(state === 'missing' || state === 'failed') && (
          <Alert>
            <AlertDescription>{t(state === 'missing' ? 'migrationMissing' : 'loadFailed')}</AlertDescription>
          </Alert>
        )}
        {state === 'ready' && (
          <>
            {!repliesOn && (
              <Alert>
                <AlertDescription>{t('repliesOff')}</AlertDescription>
              </Alert>
            )}
            {campaigns?.length === 0 && <p className="text-sm text-muted-foreground">{t('empty')}</p>}
            {campaigns?.map((c) => {
              const status = statusOf(c);
              return (
                <div key={c.id} className="flex items-start gap-3 rounded-lg border border-border p-3">
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <p className="text-sm font-medium break-words text-foreground">{c.name}</p>
                      <Badge variant={status.active ? 'default' : 'secondary'}>{status.label}</Badge>
                    </div>
                    <p className="text-xs break-words text-muted-foreground">
                      {t('whenSays', { words: c.keywords.join(', ') })}
                    </p>
                    <p className="text-xs text-muted-foreground">{datesOf(c)}</p>
                  </div>
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    disabled={busy}
                    aria-label={t('editNamed', { name: c.name })}
                    onClick={() => open(toDraft(c))}
                  >
                    <Pencil className="h-4 w-4" />
                  </Button>
                  <Switch
                    checked={c.enabled}
                    disabled={busy}
                    aria-label={t('enableNamed', { name: c.name })}
                    onCheckedChange={(enabled) => void save({ ...toDraft(c), enabled })}
                  />
                </div>
              );
            })}
            <div className="space-y-2">
              <p className="text-xs text-muted-foreground">{t('startFrom')}</p>
              <div className="flex flex-wrap gap-2">
                {CAMPAIGN_TEMPLATES.map((tpl) => (
                  <Button key={tpl.key} variant="outline" size="sm" onClick={() => open(fromTemplate(tpl))}>
                    {t(`template.${tpl.key}`)}
                  </Button>
                ))}
                <Button variant="outline" size="sm" onClick={() => open(EMPTY)}>
                  <Plus className="h-4 w-4" />
                  {t('blank')}
                </Button>
              </div>
            </div>
          </>
        )}
      </CardContent>

      <Dialog open={draft !== null} onOpenChange={(isOpen) => !isOpen && !busy && setDraft(null)}>
        {draft && (
          <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-lg">
            <DialogHeader>
              <DialogTitle>{t(draft.id ? 'editTitle' : 'newTitle')}</DialogTitle>
              <DialogDescription>{t('formHint')}</DialogDescription>
            </DialogHeader>
            <form
              className="space-y-4"
              onSubmit={(e) => {
                e.preventDefault();
                void save(draft).then((ok) => ok && setDraft(null));
              }}
            >
              <div className="space-y-2">
                <Label htmlFor="campaign-name">{t('name')}</Label>
                <Input
                  id="campaign-name"
                  required
                  maxLength={60}
                  value={draft.name}
                  onChange={(e) => set({ name: e.target.value })}
                />
              </div>
              <div className="space-y-2">
                <Label htmlFor="campaign-keywords">{t('keywords')}</Label>
                <Input
                  id="campaign-keywords"
                  required
                  value={draft.keywords}
                  onChange={(e) => set({ keywords: e.target.value })}
                />
                <p className="text-xs text-muted-foreground">{t('keywordsHint')}</p>
              </div>
              <div className="space-y-2">
                <Label htmlFor="campaign-public">{t('publicText')}</Label>
                <Textarea
                  id="campaign-public"
                  required
                  rows={2}
                  maxLength={900}
                  value={draft.public_text}
                  onChange={(e) => set({ public_text: e.target.value })}
                />
              </div>
              <div className="space-y-2">
                <Label htmlFor="campaign-private">{t('privateText')}</Label>
                <Textarea
                  id="campaign-private"
                  required
                  rows={4}
                  maxLength={900}
                  value={draft.private_text}
                  onChange={(e) => set({ private_text: e.target.value })}
                />
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div className="space-y-2">
                  <Label htmlFor="campaign-from">{t('startsOn')}</Label>
                  <Input
                    id="campaign-from"
                    type="date"
                    value={draft.starts_on}
                    onChange={(e) => set({ starts_on: e.target.value })}
                  />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="campaign-to">{t('endsOn')}</Label>
                  <Input
                    id="campaign-to"
                    type="date"
                    value={draft.ends_on}
                    onChange={(e) => set({ ends_on: e.target.value })}
                  />
                </div>
              </div>
              <div className="flex items-center justify-between gap-4 rounded-lg border border-border p-3">
                <Label htmlFor="campaign-enabled">{t('enabled')}</Label>
                <Switch
                  id="campaign-enabled"
                  checked={draft.enabled}
                  onCheckedChange={(enabled) => set({ enabled })}
                />
              </div>
              <div className="flex flex-wrap items-center justify-end gap-2">
                {draft.id && (
                  <Button
                    type="button"
                    variant={confirmDelete ? 'destructive' : 'ghost'}
                    className="mr-auto"
                    disabled={busy}
                    onClick={() => {
                      if (!confirmDelete) setConfirmDelete(true);
                      else void remove(draft.id!).then((ok) => ok && setDraft(null));
                    }}
                  >
                    {t(confirmDelete ? 'confirmDelete' : 'delete')}
                  </Button>
                )}
                <Button type="button" variant="outline" disabled={busy} onClick={() => setDraft(null)}>
                  {t('cancel')}
                </Button>
                <Button type="submit" disabled={busy}>
                  {busy && <Loader2 className="h-4 w-4 animate-spin" />}
                  {t('save')}
                </Button>
              </div>
            </form>
          </DialogContent>
        )}
      </Dialog>
    </Card>
  );
}
