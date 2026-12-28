import { CHANNEL_LABEL, type SocialChannel } from '@/lib/channels/types';
import { cn } from '@/lib/utils';

/**
 * The networks' own colors, the same on every line. `messenger` is shown
 * as Facebook here: these are comments on the page, not Messenger chats.
 */
export const NETWORK_STYLE: Record<
  SocialChannel,
  { background: string; accent: string; bar: string }
> = {
  messenger: {
    background: 'linear-gradient(135deg, #1877F2, #0B5FCC)',
    accent: '#1877F2',
    bar: '#1877F2',
  },
  instagram: {
    background: 'linear-gradient(45deg, #E8590C, #DD2A7B 45%, #8134AF)',
    accent: '#DD2A7B',
    bar: 'linear-gradient(#8134AF, #DD2A7B, #E8590C)',
  },
  tiktok: {
    background: 'linear-gradient(135deg, #111111, #2A2A2E)',
    accent: '#FE2C55',
    bar: 'linear-gradient(#25F4EE, #FE2C55)',
  },
};

const TIKTOK_NOTE =
  'M16.6 3c.3 2.2 1.6 3.6 3.9 3.8v3.1c-1.4.1-2.6-.3-3.9-1.1v5.9c0 3.7-2.8 6.3-6.2 6.3-3.3 0-6-2.6-6-5.9 0-3.6 3.1-6.3 6.8-5.8v3.3c-1.7-.4-3.5.8-3.5 2.5 0 1.4 1.1 2.6 2.6 2.6 1.6 0 2.8-1.1 2.8-3.2V3h3.5Z';

/** White logo, to sit on the network's color. */
export function NetworkGlyph({
  channel,
  className,
}: {
  channel: SocialChannel;
  className?: string;
}) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="currentColor"
      aria-hidden="true"
      className={className}
    >
      {channel === 'messenger' && (
        <path d="M13.7 21.5v-8.1h2.8l.5-3.4h-3.3V7.9c0-1 .4-1.8 1.9-1.8h1.6V3.2c-.4-.1-1.4-.2-2.5-.2-2.7 0-4.5 1.6-4.5 4.5V10H7.2v3.4h3v8.1h3.5Z" />
      )}
      {channel === 'instagram' && (
        <>
          <g fill="none" stroke="currentColor" strokeWidth="2.2">
            <rect x="3.5" y="3.5" width="17" height="17" rx="5" />
            <circle cx="12" cy="12" r="4" />
          </g>
          <circle cx="17.2" cy="6.8" r="1.2" />
        </>
      )}
      {channel === 'tiktok' && (
        <>
          <path d={TIKTOK_NOTE} fill="#25F4EE" transform="translate(-.9 -.7)" />
          <path d={TIKTOK_NOTE} fill="#FE2C55" transform="translate(.9 .7)" />
          <path d={TIKTOK_NOTE} />
        </>
      )}
    </svg>
  );
}

/** Logo + name on the network's own color. */
export function NetworkPill({
  channel,
  className,
}: {
  channel: SocialChannel;
  className?: string;
}) {
  return (
    <span
      className={cn(
        'inline-flex shrink-0 items-center gap-1 rounded-full py-0.5 pr-2 pl-1.5 text-xs font-semibold text-white ring-1 ring-white/15',
        className
      )}
      style={{ background: NETWORK_STYLE[channel].background }}
    >
      <NetworkGlyph channel={channel} className="h-3.5 w-3.5" />
      {CHANNEL_LABEL[channel]}
    </span>
  );
}
