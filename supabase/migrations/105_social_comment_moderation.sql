-- ============================================================
-- 105_social_comment_moderation.sql — agente que revisa los comentarios
--                                     de Facebook e Instagram
--
-- Requiere 080, 085 y 079. Idempotente y no borra datos.
--
-- 1. social_moderation_settings: modo por cuenta (apagado por defecto)
--    y lista de palabras que siempre se ocultan (NULL = lista de la app).
-- 2. social_comment_moderation: un registro por comentario revisado.
--    Solo escribe el service role; la app lee por /api/social/moderation,
--    que revisa el rol (admin o Community Manager).
-- 3. notifications: tipo nuevo 'comment_alert'.
-- 4. ai_usage_log: modo nuevo 'comment_moderation'.
-- ============================================================

-- ---- 1. Configuración ------------------------------------------------
CREATE TABLE IF NOT EXISTS social_moderation_settings (
  account_id UUID PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
  mode TEXT NOT NULL DEFAULT 'off' CHECK (mode IN ('off', 'observe', 'on')),
  words TEXT[],
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE social_moderation_settings ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS social_moderation_settings_select ON social_moderation_settings;
CREATE POLICY social_moderation_settings_select ON social_moderation_settings FOR SELECT
  USING (is_account_member(account_id, 'admin'));

-- ---- 2. Historial ------------------------------------------------------
CREATE TABLE IF NOT EXISTS social_comment_moderation (
  channel TEXT NOT NULL CHECK (channel IN ('instagram', 'messenger')),
  comment_id TEXT NOT NULL,
  account_id UUID NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  post_id TEXT,
  commenter_name TEXT,
  comment_text TEXT,
  -- Modo con el que se revisó: 'observe' solo anota, 'on' actúa.
  mode TEXT NOT NULL CHECK (mode IN ('observe', 'on')),
  -- insulto, spam, reclamo, duda, critica, consulta, elogio, otro.
  -- NULL = la IA no respondió.
  category TEXT,
  matched_word TEXT,
  -- Lo que decidió el agente y lo que realmente pasó.
  wants_hide BOOLEAN NOT NULL DEFAULT false,
  wants_dm BOOLEAN NOT NULL DEFAULT false,
  hidden BOOLEAN NOT NULL DEFAULT false,
  hide_error TEXT,
  dm_status TEXT CHECK (dm_status IN ('sent', 'already', 'failed')),
  -- Motivo del aviso al Community Manager (NULL = sin aviso).
  alert_reason TEXT,
  -- Cambio hecho a mano con "Volver a mostrar" u "Ocultar".
  reviewed_by UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  reviewed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (channel, comment_id)
);

CREATE INDEX IF NOT EXISTS idx_social_comment_moderation_account
  ON social_comment_moderation (account_id, created_at DESC);

ALTER TABLE social_comment_moderation ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS social_comment_moderation_select ON social_comment_moderation;
CREATE POLICY social_comment_moderation_select ON social_comment_moderation FOR SELECT
  USING (is_account_member(account_id, 'admin'));
-- Sin políticas de escritura: solo el service role.

-- ---- 3. Avisos -----------------------------------------------------------
ALTER TABLE notifications DROP CONSTRAINT IF EXISTS notifications_type_check;
ALTER TABLE notifications ADD CONSTRAINT notifications_type_check
  CHECK (type IN ('conversation_assigned', 'comment_alert'));

-- ---- 4. Uso de IA ----------------------------------------------------------
ALTER TABLE ai_usage_log DROP CONSTRAINT IF EXISTS ai_usage_log_mode_check;
ALTER TABLE ai_usage_log ADD CONSTRAINT ai_usage_log_mode_check
  CHECK (mode IN (
    'auto_reply', 'draft', 'flow_collect', 'context_classification',
    'memory', 'learning', 'self_review', 'eval', 'comment_moderation'));
