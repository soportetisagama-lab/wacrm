-- ============================================================
-- 102_llamadas_programadas.sql — flujo de fin de semana (Retail)
--
-- Del sábado 12:30 al lunes 08:00 el bot pide los datos del cliente y la
-- hora a la que prefiere que lo llamen el lunes (lib/finde-llamada). La
-- llamada queda aquí:
--   * pendiente  → a la hora programada el CRM avisa al asesor asignado
--                  ("Llamar ahora a …", botón "Ya llamé").
--   * llamado    → el asesor (o un líder) marcó "Ya llamé".
--   * escalado   → pasaron 15 min sin marcar (o el chat no tenía asesor):
--                  aviso en el CRM a los líderes (LIDERES_LLAMADA).
--
-- Solo se usa con FINDE_LLAMADA=1 (apagado por defecto). El simulador
-- "Probar bot" nunca escribe aquí. Requiere la 101.
-- Idempotente: se puede ejecutar más de una vez.
-- ============================================================

CREATE TABLE IF NOT EXISTS llamadas_programadas (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  contact_id UUID NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
  conversation_id UUID NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  hora_programada TIMESTAMPTZ NOT NULL,
  -- Datos que extrajo la IA: nombre, tipo (producto|proyecto), detalle,
  -- rubro, ubicacion (lima|provincia), ciudad.
  datos JSONB NOT NULL DEFAULT '{}'::jsonb,
  estado TEXT NOT NULL DEFAULT 'pendiente'
    CHECK (estado IN ('pendiente', 'llamado', 'escalado')),
  asignado_a UUID NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  avisado_at TIMESTAMPTZ NULL,
  llamado_at TIMESTAMPTZ NULL,
  llamado_por UUID NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  escalado_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- El cron busca las pendientes cuya hora llegó.
CREATE INDEX IF NOT EXISTS idx_llamadas_programadas_pendientes
  ON llamadas_programadas (hora_programada)
  WHERE estado = 'pendiente';

-- Panel "Llamadas de hoy" y etiqueta de la Bandeja.
CREATE INDEX IF NOT EXISTS idx_llamadas_programadas_cuenta_hora
  ON llamadas_programadas (account_id, hora_programada);

CREATE INDEX IF NOT EXISTS idx_llamadas_programadas_conversation
  ON llamadas_programadas (conversation_id);

-- Una sola llamada pendiente por conversación.
CREATE UNIQUE INDEX IF NOT EXISTS uq_llamadas_programadas_pendiente
  ON llamadas_programadas (conversation_id)
  WHERE estado = 'pendiente';

-- RLS: los miembros de la cuenta pueden leer; las escrituras las hace
-- solo el servidor (service role), que valida quién marca "Ya llamé".
ALTER TABLE llamadas_programadas ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS llamadas_programadas_select ON llamadas_programadas;
CREATE POLICY llamadas_programadas_select ON llamadas_programadas FOR SELECT
  USING (is_account_member(account_id, 'agent'));

-- ============================================================
-- Validación manual:
--   SELECT estado, count(*) FROM llamadas_programadas GROUP BY 1;
-- ============================================================
