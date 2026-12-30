'use client';

import { FlaskConical } from 'lucide-react';
import { PageHero } from '@/components/layout/page-hero';
import { RequireRole } from '@/components/auth/require-role';
import { ProbarNavidad } from '@/components/probar-bot/probar-navidad';

// Prueba de los mensajes de Año Nuevo, solo para administradores (la API
// /api/probar-bot/navidad también lo exige). Nada sale por WhatsApp.
export default function ProbarBotPage() {
  return (
    <RequireRole
      min="admin"
      fallback={
        <p className="text-sm text-muted-foreground">
          Esta sección es solo para administradores.
        </p>
      }
    >
      <div className="space-y-4">
        <PageHero
          icon={FlaskConical}
          title="Probar bot"
          subtitle="🎆 Año Nuevo: escribe como si fueras un cliente y mira los mensajes del 31 de diciembre al 3 de enero. No se envía nada por WhatsApp."
        />
        <ProbarNavidad />
      </div>
    </RequireRole>
  );
}
