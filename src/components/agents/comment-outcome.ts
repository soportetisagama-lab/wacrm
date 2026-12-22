import type { useTranslations } from 'next-intl';

import type { ReviewedComment } from '@/lib/social/comment-inbox';

type Outcome = Pick<
  ReviewedComment,
  'mode' | 'reviewed_at' | 'wants_hide' | 'wants_dm' | 'alert_reason' | 'hidden' | 'dm_status' | 'hide_error'
>;

/** What the agent did with a comment — or would have done, in "Observación". */
export function commentOutcome(
  item: Outcome,
  t: ReturnType<typeof useTranslations<'Agents.comments'>>,
): string {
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
