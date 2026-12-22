'use client';

import { useEffect, useState } from 'react';
import { Bot, Sparkles, Settings2, BarChart3, Brain, MessageSquareWarning } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { Tabs, TabsList, TabsTrigger, TabsContent } from '@/components/ui/tabs';
import { AiPlayground } from '@/components/agents/ai-playground';
import { AiUsageCard } from '@/components/agents/ai-usage';
import { AiLearning } from '@/components/agents/ai-learning';
import { CommentAgent } from '@/components/agents/comment-agent';
import { AiConfig } from '@/components/settings/ai-config';
import { useAuth } from '@/hooks/use-auth';
import { canEditSettings, canModerateComments } from '@/lib/auth/roles';

type Tab = 'playground' | 'setup' | 'usage' | 'learning' | 'comments';

export default function AgentsPage() {
  const { accountRole } = useAuth();
  const t = useTranslations('Agents.learning');
  const tComments = useTranslations('Agents.comments');
  // The Community Manager only gets the comment agent, no bot settings.
  const commentsOnly =
    !!accountRole && canModerateComments(accountRole) && !canEditSettings(accountRole);
  const canViewUsage = accountRole ? canEditSettings(accountRole) : false;
  const [tab, setTab] = useState<Tab>('playground');
  const [decided, setDecided] = useState(false);

  // Land first-time users on Setup, returning users on the Playground.
  // Comment alerts link straight to ?tab=comments.
  useEffect(() => {
    if (commentsOnly) return;
    let cancelled = false;
    const wanted = new URLSearchParams(window.location.search).get('tab');
    (async () => {
      try {
        const res = await fetch('/api/ai/config');
        const data = await res.json().catch(() => ({}));
        if (!cancelled) {
          setTab(wanted === 'comments' ? 'comments' : data?.configured ? 'playground' : 'setup');
        }
      } catch {
        if (!cancelled) setTab('setup');
      } finally {
        if (!cancelled) setDecided(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [commentsOnly]);

  if (commentsOnly) {
    return (
      <div>
        <div className="mb-6 flex items-center gap-2">
          <MessageSquareWarning className="h-6 w-6 text-primary" />
          <h1 className="text-2xl font-bold tracking-tight text-foreground">
            {tComments('tab')}
          </h1>
        </div>
        <CommentAgent />
      </div>
    );
  }

  return (
    <div>
      <div className="flex items-center gap-2">
        <Bot className="h-6 w-6 text-primary" />
        <h1 className="text-2xl font-bold tracking-tight text-foreground">
          AI Agents
        </h1>
      </div>
      <p className="mt-1 text-sm text-muted-foreground">
        Your bring-your-own-key AI agent — set it up, then test it in the
        playground before it replies to customers in the inbox.
      </p>

      {decided && accountRole && (
        <Tabs
          value={tab}
          onValueChange={(v) => setTab(v as Tab)}
          className="mt-6"
        >
          <TabsList>
            <TabsTrigger value="playground">
              <Sparkles className="mr-1.5 h-4 w-4" /> Playground
            </TabsTrigger>
            <TabsTrigger value="setup">
              <Settings2 className="mr-1.5 h-4 w-4" /> Setup
            </TabsTrigger>
            {canViewUsage && (
              <TabsTrigger value="usage">
                <BarChart3 className="mr-1.5 h-4 w-4" /> Usage
              </TabsTrigger>
            )}
            {canViewUsage && (
              <TabsTrigger value="learning">
                <Brain className="mr-1.5 h-4 w-4" /> {t('tab')}
              </TabsTrigger>
            )}
            {canViewUsage && (
              <TabsTrigger value="comments">
                <MessageSquareWarning className="mr-1.5 h-4 w-4" /> {tComments('tab')}
              </TabsTrigger>
            )}
          </TabsList>

          <TabsContent value="playground" className="mt-4">
            <AiPlayground onGoToSetup={() => setTab('setup')} />
          </TabsContent>

          <TabsContent value="setup" className="mt-4">
            <AiConfig />
          </TabsContent>

          {canViewUsage && (
            <TabsContent value="usage" className="mt-4">
              <AiUsageCard />
            </TabsContent>
          )}

          {canViewUsage && (
            <TabsContent value="learning" className="mt-4">
              <AiLearning />
            </TabsContent>
          )}

          {canViewUsage && (
            <TabsContent value="comments" className="mt-4">
              <CommentAgent />
            </TabsContent>
          )}
        </Tabs>
      )}
    </div>
  );
}
