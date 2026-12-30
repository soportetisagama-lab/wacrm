'use client';

import { FlaskConical } from 'lucide-react';
import { PageHero } from '@/components/layout/page-hero';
import { RequireRole } from '@/components/auth/require-role';
import { ProbarBotChat } from '@/components/probar-bot/probar-bot-chat';
import { ProbarComentario } from '@/components/probar-bot/probar-comentario';
import { ProbarNavidad } from '@/components/probar-bot/probar-navidad';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';

// Simulador del bot de WhatsApp, solo para administradores (la API
// /api/probar-bot también lo exige). Nada sale por WhatsApp: ver
// lib/modo-prueba.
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
          subtitle="Chatea como si fueras un cliente y mira cómo responde el bot real: bienvenida, menús, flujos e IA. No se envía nada por WhatsApp, no se deriva a asesores, no se crean leads y la prueba no aparece en la Bandeja ni en los reportes."
        />
        <Tabs defaultValue="chat">
          <TabsList>
            <TabsTrigger value="chat">Chat de WhatsApp</TabsTrigger>
            <TabsTrigger value="comentario">Comentario FB/IG</TabsTrigger>
            <TabsTrigger value="navidad">🎆 Año Nuevo</TabsTrigger>
          </TabsList>
          <TabsContent value="chat" className="mt-4">
            <ProbarBotChat />
          </TabsContent>
          <TabsContent value="comentario" className="mt-4">
            <ProbarComentario />
          </TabsContent>
          <TabsContent value="navidad" className="mt-4">
            <ProbarNavidad />
          </TabsContent>
        </Tabs>
      </div>
    </RequireRole>
  );
}
