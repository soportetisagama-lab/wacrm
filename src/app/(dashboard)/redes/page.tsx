'use client';

import { useTranslations } from 'next-intl';

import { SocialHub } from '@/components/redes/social-hub';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { useAuth } from '@/hooks/use-auth';
import { canModerateComments } from '@/lib/auth/roles';

export default function RedesPage() {
  const { accountRole } = useAuth();
  const t = useTranslations('Redes');
  if (!accountRole) return null;
  if (!canModerateComments(accountRole)) {
    return (
      <Alert>
        <AlertDescription>{t('noAccess')}</AlertDescription>
      </Alert>
    );
  }
  return <SocialHub />;
}
