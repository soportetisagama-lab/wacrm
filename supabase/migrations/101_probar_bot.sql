-- ============================================================
-- 101_probar_bot.sql — simulador "Probar bot" (solo administradores)
--
-- El administrador chatea como si fuera un cliente y el bot real (flujos
-- + IA) le responde. La conversación de prueba:
--   * se marca con `es_prueba = true` (contacto y conversación). El código
--     bloquea con esa marca todo efecto real (envíos a Meta, derivación a
--     XLR8, alertas ATC, push, webhooks, Meta CAPI, aprendizaje de la IA).
--   * queda oculta para TODOS los usuarios por RLS (bandeja, contactos,
--     panel, reportes, difusiones, realtime): solo la lee el servidor
--     (service role) a través de /api/probar-bot.
--   * sus notas del simulador ("[Prueba] Aquí se derivaría…") van en
--     `prueba_bot_notas`, no en `messages`, para que la IA no las lea.
--
-- Idempotente: se puede ejecutar más de una vez.
-- ============================================================

-- ---- 1. Marcas -----------------------------------------------------------
ALTER TABLE contacts ADD COLUMN IF NOT EXISTS es_prueba BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE conversations ADD COLUMN IF NOT EXISTS es_prueba BOOLEAN NOT NULL DEFAULT false;

-- Una conversación nueva de un contacto de prueba también es de prueba,
-- la cree quien la cree.
CREATE OR REPLACE FUNCTION conversations_hereda_prueba()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NOT COALESCE(NEW.es_prueba, false) THEN
    SELECT COALESCE(c.es_prueba, false) INTO NEW.es_prueba
    FROM contacts c WHERE c.id = NEW.contact_id;
    NEW.es_prueba := COALESCE(NEW.es_prueba, false);
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_conversations_hereda_prueba ON conversations;
CREATE TRIGGER trg_conversations_hereda_prueba
  BEFORE INSERT ON conversations
  FOR EACH ROW EXECUTE FUNCTION conversations_hereda_prueba();

-- ---- 2. Ocultas para los usuarios (RLS) ----------------------------------
-- RESTRICTIVE: se suma a las políticas existentes. El service role no
-- pasa por RLS, así que el servidor sigue viéndolas. `messages` queda
-- cubierta sola: su política lee `conversations` con su propia RLS.
DROP POLICY IF EXISTS conversations_sin_prueba ON conversations;
CREATE POLICY conversations_sin_prueba ON conversations
  AS RESTRICTIVE FOR ALL TO authenticated
  USING (es_prueba = false)
  WITH CHECK (es_prueba = false);

DROP POLICY IF EXISTS contacts_sin_prueba ON contacts;
CREATE POLICY contacts_sin_prueba ON contacts
  AS RESTRICTIVE FOR ALL TO authenticated
  USING (es_prueba = false)
  WITH CHECK (es_prueba = false);

-- ---- 3. Notas del simulador ----------------------------------------------
CREATE TABLE IF NOT EXISTS prueba_bot_notas (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id UUID NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  texto TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_prueba_bot_notas_conversation
  ON prueba_bot_notas (conversation_id, created_at);

-- Solo el servidor (service role) la usa: RLS activo y sin políticas.
ALTER TABLE prueba_bot_notas ENABLE ROW LEVEL SECURITY;

-- ============================================================
-- Validación manual:
--   1. Abrir /probar-bot como administrador y escribir "hola": llega la
--      bienvenida y no sale ningún mensaje por WhatsApp.
--   2. La conversación no aparece en la Bandeja de nadie (tampoco del
--      administrador) ni en Contactos:
--        SELECT id FROM conversations WHERE es_prueba;  -- (editor SQL)
--   3. "Reiniciar" borra contacto, conversación, mensajes y notas.
-- ============================================================
