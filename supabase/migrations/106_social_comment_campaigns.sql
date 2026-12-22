-- ============================================================
-- 106_social_comment_campaigns.sql — campañas por palabra en los
--                                    comentarios de Facebook e Instagram
--
-- Requiere 079 (is_account_member) y 085. Idempotente y no borra datos.
--
-- Cuando un comentario trae una de las palabras de una campaña encendida
-- y vigente ("navidad"), se responde con los textos de esa campaña en
-- lugar de los generales (social_channel_configs, 085).
-- Solo escribe el service role por /api/social/campaigns, que revisa el rol.
-- ============================================================

CREATE TABLE IF NOT EXISTS social_comment_campaigns (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  keywords TEXT[] NOT NULL,
  public_text TEXT NOT NULL,
  private_text TEXT NOT NULL,
  -- Días de Lima, ambos incluidos. NULL = sin límite.
  starts_on DATE,
  ends_on DATE,
  enabled BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_social_comment_campaigns_account
  ON social_comment_campaigns (account_id, created_at DESC);

ALTER TABLE social_comment_campaigns ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS social_comment_campaigns_select ON social_comment_campaigns;
CREATE POLICY social_comment_campaigns_select ON social_comment_campaigns FOR SELECT
  USING (is_account_member(account_id, 'admin'));
-- Sin políticas de escritura: solo el service role.
