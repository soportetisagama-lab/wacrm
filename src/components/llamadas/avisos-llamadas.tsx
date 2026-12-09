'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { toast } from 'sonner';
import { Loader2, PhoneCall, PhoneOff } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { useAuth } from '@/hooks/use-auth';

// Avisos del CRM de las llamadas programadas (flujo de fin de semana,
// lib/finde-llamada). Montado una vez en el shell del dashboard:
//   - Asesor: "Llamar ahora a [nombre]" a la hora acordada, con "Ya llamé".
//   - Líderes (LIDERES_LLAMADA): llamadas escaladas a los 15 min sin hacer.
// Si el servidor responde { activo: false } (FINDE_LLAMADA apagado) deja
// de consultar y no muestra nada.

interface Aviso {
  id: string;
  tipo: 'llamar' | 'escalada';
  nombre: string;
  hora: string;
  conversation_id: string;
  asesor: string | null;
}

const CADA_MS = 30_000;

export function AvisosLlamadas() {
  const { user } = useAuth();
  const userId = user?.id;
  const [avisos, setAvisos] = useState<Aviso[]>([]);
  const [apagado, setApagado] = useState(false);
  const [marcando, setMarcando] = useState<string | null>(null);

  const cargar = useCallback(async () => {
    try {
      const res = await fetch('/api/llamadas/avisos', { cache: 'no-store' });
      if (!res.ok) return;
      const data = (await res.json()) as { activo?: boolean; avisos?: Aviso[] };
      if (data.activo !== true) {
        setApagado(true);
        setAvisos([]);
        return;
      }
      setAvisos(data.avisos ?? []);
    } catch {
      // Sin red: se reintenta en la próxima vuelta.
    }
  }, []);

  useEffect(() => {
    if (!userId || apagado) return;
    const primera = window.setTimeout(() => void cargar(), 0);
    const id = window.setInterval(() => {
      if (document.visibilityState === 'visible') void cargar();
    }, CADA_MS);
    return () => {
      window.clearTimeout(primera);
      window.clearInterval(id);
    };
  }, [userId, apagado, cargar]);

  const yaLlame = async (id: string) => {
    setMarcando(id);
    try {
      const res = await fetch(`/api/llamadas/${id}/llamado`, { method: 'POST' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(data?.error ?? 'No se pudo marcar la llamada.');
        return;
      }
      setAvisos((prev) => prev.filter((a) => a.id !== id));
      toast.success('Llamada marcada como hecha.');
    } finally {
      setMarcando(null);
    }
  };

  if (avisos.length === 0) return null;

  return (
    <div className="pointer-events-none fixed bottom-4 right-4 z-50 flex w-[min(22rem,calc(100vw-2rem))] flex-col gap-2">
      {avisos.map((a) => (
        <div
          key={`${a.tipo}-${a.id}`}
          role="alert"
          className="pointer-events-auto rounded-2xl border border-primary/40 bg-card p-4 shadow-lg"
        >
          <div className="flex items-start gap-3">
            <div
              className={
                a.tipo === 'llamar'
                  ? 'flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-primary/15 text-primary'
                  : 'flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-destructive/15 text-destructive'
              }
            >
              {a.tipo === 'llamar' ? <PhoneCall className="h-5 w-5" /> : <PhoneOff className="h-5 w-5" />}
            </div>
            <div className="min-w-0 flex-1">
              <p className="text-sm font-semibold text-foreground">
                {a.tipo === 'llamar' ? `Llamar ahora a ${a.nombre}` : `Llamada sin hacer: ${a.nombre}`}
              </p>
              <p className="text-xs text-muted-foreground">
                {a.tipo === 'llamar'
                  ? `El cliente pidió que lo llamen a las ${a.hora}.`
                  : `Programada a las ${a.hora}${a.asesor ? ` · asesor: ${a.asesor}` : ' · sin asesor asignado'}. Pasaron 15 minutos sin marcar "Ya llamé".`}
              </p>
              <div className="mt-3 flex gap-2">
                <Button size="sm" onClick={() => void yaLlame(a.id)} disabled={marcando === a.id}>
                  {marcando === a.id && <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />}
                  Ya llamé
                </Button>
                <Link
                  href={`/inbox?c=${a.conversation_id}`}
                  className="inline-flex h-8 items-center rounded-lg border border-border px-3 text-sm font-medium text-foreground transition-colors hover:bg-accent"
                >
                  Abrir chat
                </Link>
              </div>
            </div>
          </div>
        </div>
      ))}
    </div>
  );
}
