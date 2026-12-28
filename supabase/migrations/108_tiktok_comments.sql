-- ============================================================
-- 108_tiktok_comments.sql — comentarios de TikTok en "Redes"
--
-- Requiere 080, 085, 087 y 105. Idempotente y no borra datos.
--
-- 1. 'tiktok' como canal en el historial del agente y en las respuestas.
-- 2. social_channel_configs.hide_bad_comments: interruptor propio de
--    TikTok (encendido por defecto). No lee ni cambia el modo del agente
--    de Facebook e Instagram (social_moderation_settings).
-- ============================================================

ALTER TABLE social_comment_moderation DROP CONSTRAINT IF EXISTS social_comment_moderation_channel_check;
ALTER TABLE social_comment_moderation ADD CONSTRAINT social_comment_moderation_channel_check
  CHECK (channel IN ('instagram', 'messenger', 'tiktok'));

ALTER TABLE social_comment_replies DROP CONSTRAINT IF EXISTS social_comment_replies_channel_check;
ALTER TABLE social_comment_replies ADD CONSTRAINT social_comment_replies_channel_check
  CHECK (channel IN ('instagram', 'messenger', 'tiktok'));

ALTER TABLE social_channel_configs ADD COLUMN IF NOT EXISTS hide_bad_comments BOOLEAN NOT NULL DEFAULT true;
