'use client';

import { List, Sparkles } from 'lucide-react';
import { cn } from '@/lib/utils';
import type { InteractiveMessagePayload } from '@/lib/whatsapp/interactive';

export interface MensajePrueba {
  id: string;
  tipo: 'mensaje' | 'nota';
  sender_type: 'customer' | 'agent' | 'bot' | 'sistema';
  content_type: string;
  content_text: string | null;
  media_url: string | null;
  filename: string | null;
  interactive_payload: InteractiveMessagePayload | null;
  interactive_reply_id: string | null;
  ai_generated: boolean;
  created_at: string;
}

type Opcion = { id: string; title: string };

function hora(iso: string): string {
  try {
    return new Date(iso).toLocaleTimeString('es-PE', { hour: '2-digit', minute: '2-digit' });
  } catch {
    return '';
  }
}

export function Burbuja({
  m,
  onOpcion,
  onAbrirLista,
}: {
  m: MensajePrueba;
  onOpcion: (op: Opcion) => void;
  onAbrirLista: (m: MensajePrueba) => void;
}) {
  if (m.tipo === 'nota') {
    return (
      <div className="flex justify-center py-1">
        <p className="max-w-[90%] rounded-lg border border-dashed border-amber-500/50 bg-amber-500/10 px-3 py-1.5 text-center text-xs text-amber-700 dark:text-amber-300">
          {m.content_text}
        </p>
      </div>
    );
  }

  const cliente = m.sender_type === 'customer';
  const payload = !cliente ? m.interactive_payload : null;
  const cuerpo = payload?.body ?? m.content_text;

  return (
    <div className={cn('flex', cliente ? 'justify-end' : 'justify-start')}>
      <div className={cn('flex max-w-[85%] flex-col gap-1 sm:max-w-[70%]', cliente ? 'items-end' : 'items-start')}>
        <div
          className={cn(
            'rounded-2xl px-3 py-2 text-sm shadow-sm',
            cliente
              ? 'rounded-tr-sm bg-primary text-primary-foreground'
              : 'rounded-tl-sm bg-card text-foreground',
            m.id.startsWith('temp-') && 'opacity-70',
          )}
        >
          {payload?.header && <p className="mb-1 font-semibold">{payload.header}</p>}
          {m.media_url && m.content_type === 'image' && (
            // eslint-disable-next-line @next/next/no-img-element
            <img src={m.media_url} alt="" className="mb-1 max-h-64 rounded-lg object-cover" />
          )}
          {m.media_url && m.content_type === 'sticker' && (
            // eslint-disable-next-line @next/next/no-img-element
            <img src={m.media_url} alt="Sticker" className="mb-1 h-32 w-32 object-contain" />
          )}
          {m.media_url && m.content_type === 'audio' && (
            <audio controls src={m.media_url} className="mb-1 h-10 w-64 max-w-full" />
          )}
          {m.media_url && !['image', 'sticker', 'audio'].includes(m.content_type) && (
            <a
              href={m.media_url}
              target="_blank"
              rel="noreferrer"
              className="mb-1 block text-xs underline"
            >
              {m.filename || `Archivo (${m.content_type})`}
            </a>
          )}
          {cliente && m.interactive_reply_id && (
            <span className="mb-0.5 block text-[10px] uppercase tracking-wide opacity-80">↩ Opción tocada</span>
          )}
          {cuerpo && <p className="whitespace-pre-wrap break-words">{cuerpo}</p>}
          {payload?.footer && <p className="mt-1 text-xs text-muted-foreground">{payload.footer}</p>}
          <p className={cn('mt-1 flex items-center justify-end gap-1 text-[10px]', cliente ? 'opacity-80' : 'text-muted-foreground')}>
            {m.ai_generated && (
              <span className="inline-flex items-center gap-0.5 font-medium text-primary">
                <Sparkles className="h-3 w-3" /> IA
              </span>
            )}
            {hora(m.created_at)}
          </p>
        </div>

        {payload?.kind === 'buttons' && (
          <div className="flex w-full flex-col gap-1">
            {payload.buttons.map((b) => (
              <button
                key={b.id}
                type="button"
                onClick={() => onOpcion({ id: b.id, title: b.title })}
                className="w-full rounded-xl border border-border bg-card px-3 py-1.5 text-sm font-medium text-primary shadow-sm transition-colors hover:bg-accent"
              >
                {b.title}
              </button>
            ))}
          </div>
        )}
        {payload?.kind === 'list' && (
          <button
            type="button"
            onClick={() => onAbrirLista(m)}
            className="flex w-full items-center justify-center gap-1.5 rounded-xl border border-border bg-card px-3 py-1.5 text-sm font-medium text-primary shadow-sm transition-colors hover:bg-accent"
          >
            <List className="h-4 w-4" /> {payload.button_label}
          </button>
        )}
      </div>
    </div>
  );
}
