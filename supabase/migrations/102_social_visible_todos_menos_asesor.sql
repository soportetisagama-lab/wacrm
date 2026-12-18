-- ============================================================
-- 102: chats de Facebook (Messenger), Instagram y TikTok visibles para
-- todos los roles MENOS el Asesor (agent).
--
-- Antes (080/084/087): solo owner/admin y Community Manager, salvo
-- "Mostrar estos chats también a los asesores" (show_to_agents), que los
-- abría a todos, también a los asesores.
--
-- Ahora (orden de gerencia, 18/12):
--   - owner, admin, gerencia, jefe_linea, atc, viewer y analista los ven
--     siempre (la ATC los atiende con el filtro "Canal: Meta" de la bandeja).
--   - Community Manager: igual que antes (Messenger, Instagram y TikTok).
--   - Asesor (agent): NUNCA, aunque el chat esté asignado a él (la
--     derivación automática se lo asigna y crea el lead en XLR8; lo atiende
--     por WhatsApp) y aunque show_to_agents esté encendido.
-- El espejo en TypeScript es canViewChannel() en src/lib/channels/types.ts.
--
-- Solo cambia can_view_social_channel(). Las políticas que la usan
-- (conversations/contacts/messages_channel_visibility, 080 y 098) no se
-- tocan. No depende de is_community_manager() (083): lee profiles directo,
-- así se puede ejecutar en cualquier línea. En una línea sin 080 la
-- función queda creada pero ninguna política la usa (sin efecto).
--
-- Idempotente: CREATE OR REPLACE. Ejecutar en el editor SQL de Supabase
-- de cada línea. Si después se vuelve a ejecutar 084 o 087, ejecuta este
-- archivo otra vez (esas migraciones reescriben la misma función).
-- ============================================================

CREATE OR REPLACE FUNCTION can_view_social_channel(
  target_account_id UUID,
  target_channel TEXT
) RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT
    target_channel IS NULL
    OR target_channel = 'whatsapp'
    OR EXISTS (
      SELECT 1
      FROM profiles p
      WHERE p.user_id = auth.uid()
        AND p.account_id = target_account_id
        AND (
          p.account_role::text IN ('owner', 'admin', 'gerencia', 'jefe_linea', 'atc', 'viewer', 'analista')
          OR (
            p.account_role::text = 'community_manager'
            AND target_channel IN ('messenger', 'instagram', 'tiktok')
          )
        )
    );
$$;

ALTER FUNCTION can_view_social_channel(UUID, TEXT) OWNER TO postgres;
GRANT EXECUTE ON FUNCTION can_view_social_channel(UUID, TEXT) TO authenticated, service_role;

-- ---- Verificación (opcional) -------------------------------------------
-- Como Asesor (agent): la bandeja no muestra ningún chat de Facebook ni de
-- Instagram, ni abriéndolo por URL (?c=<id>).
-- Como ATC: el filtro "Canal" de la bandeja muestra Meta con esos chats.
