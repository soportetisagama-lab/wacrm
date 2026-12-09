'use client';

import { useState } from 'react';
import Link from 'next/link';
import { toast } from 'sonner';
import { Loader2, PhoneCall } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { useLlamadasHoy, type LlamadaHoy } from '@/hooks/use-llamadas-hoy';

const ESTADO: Record<LlamadaHoy['estado'], { texto: string; clase: string }> = {
  pendiente: { texto: 'Pendiente', clase: 'bg-primary/15 text-foreground' },
  llamado: { texto: 'Llamado', clase: 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300' },
  escalado: { texto: 'Escalado a líderes', clase: 'bg-destructive/15 text-destructive' },
};

export function LlamadasHoy() {
  const { activo, todas, llamadas, cargando, recargar } = useLlamadasHoy();
  const [marcando, setMarcando] = useState<string | null>(null);

  const yaLlame = async (id: string) => {
    setMarcando(id);
    try {
      const res = await fetch(`/api/llamadas/${id}/llamado`, { method: 'POST' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(data?.error ?? 'No se pudo marcar la llamada.');
        return;
      }
      toast.success('Llamada marcada como hecha.');
      await recargar();
    } finally {
      setMarcando(null);
    }
  };

  if (cargando) {
    return (
      <div className="flex justify-center py-12 text-muted-foreground">
        <Loader2 className="h-5 w-5 animate-spin" />
      </div>
    );
  }
  if (!activo) {
    return (
      <p className="rounded-2xl border border-border bg-card p-6 text-sm text-muted-foreground">
        Las llamadas programadas del fin de semana no están activas en esta línea.
      </p>
    );
  }
  if (llamadas.length === 0) {
    return (
      <p className="rounded-2xl border border-border bg-card p-6 text-sm text-muted-foreground">
        {todas ? 'Hoy no hay llamadas programadas.' : 'Hoy no tienes llamadas programadas.'}
      </p>
    );
  }

  return (
    <div className="overflow-hidden rounded-2xl border border-border bg-card">
      <ul className="divide-y divide-border">
        {llamadas.map((l) => (
          <li key={l.id} className="flex flex-wrap items-center gap-3 px-4 py-3">
            <div className="flex h-10 w-16 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-sm font-semibold text-primary">
              {l.hora}
            </div>
            <div className="min-w-0 flex-1">
              <p className="truncate text-sm font-semibold text-foreground">{l.nombre}</p>
              <p className="truncate text-xs text-muted-foreground">
                {[l.telefono, l.resumen, todas ? (l.asesor ? `Asesor: ${l.asesor}` : 'Sin asesor asignado') : null]
                  .filter(Boolean)
                  .join(' · ')}
              </p>
            </div>
            <span className={cn('rounded-full px-2 py-0.5 text-[11px] font-medium', ESTADO[l.estado].clase)}>
              {ESTADO[l.estado].texto}
            </span>
            <div className="flex gap-2">
              <Link
                href={`/inbox?c=${l.conversation_id}`}
                className="inline-flex h-8 items-center rounded-lg border border-border px-3 text-sm font-medium text-foreground transition-colors hover:bg-accent"
              >
                Abrir chat
              </Link>
              {l.estado !== 'llamado' && (
                <Button size="sm" onClick={() => void yaLlame(l.id)} disabled={marcando === l.id}>
                  {marcando === l.id ? (
                    <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />
                  ) : (
                    <PhoneCall className="mr-1.5 h-4 w-4" />
                  )}
                  Ya llamé
                </Button>
              )}
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}
