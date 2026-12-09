'use client';

import { PhoneCall } from 'lucide-react';
import { PageHero } from '@/components/layout/page-hero';
import { RequireRole } from '@/components/auth/require-role';
import { LlamadasHoy } from '@/components/llamadas/llamadas-hoy';

// Panel "Llamadas de hoy" (flujo de fin de semana, lib/finde-llamada):
// el asesor ve las suyas ordenadas por hora; líderes y administradores,
// todas.
export default function LlamadasPage() {
  return (
    <RequireRole
      min="agent"
      fallback={<p className="text-sm text-muted-foreground">Esta sección es para asesores y líderes.</p>}
    >
      <div className="space-y-4">
        <PageHero
          icon={PhoneCall}
          title="Llamadas de hoy"
          subtitle="Clientes que escribieron el fin de semana y eligieron una hora para que los llamemos. A la hora acordada recibes un aviso; marca Ya llamé al terminar. Si pasan 15 minutos sin marcarla, se avisa a los líderes."
        />
        <LlamadasHoy />
      </div>
    </RequireRole>
  );
}
