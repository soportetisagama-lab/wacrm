-- ============================================================
-- 109_social_complaints.sql — registro de reclamos de "Redes" (solo Inox)
--
-- Un registro por comentario clasificado como reclamo, de cualquier línea
-- y red (Facebook, Instagram, TikTok), con los datos del cliente y el
-- seguimiento que anota quien lo atiende. Solo escribe y lee el service
-- role a través de /api/social/complaints, que revisa el rol (admin o
-- Community Manager). Idempotente y no borra datos.
-- ============================================================

CREATE TABLE IF NOT EXISTS social_complaints (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id UUID NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  -- Línea donde se dejó el comentario: 'inox', 'castor', 'maxi', 'retail'…
  line TEXT NOT NULL,
  channel TEXT NOT NULL CHECK (channel IN ('instagram', 'messenger', 'tiktok')),
  comment_id TEXT NOT NULL,
  commenter_name TEXT,
  comment_text TEXT,
  commented_at TIMESTAMPTZ NOT NULL,
  -- Lo que anota quien lo atiende.
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'in_progress', 'resolved')),
  customer_name TEXT,
  customer_phone TEXT,
  note TEXT,
  handled_by UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  handled_by_name TEXT,
  handled_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (account_id, line, channel, comment_id)
);

CREATE INDEX IF NOT EXISTS idx_social_complaints_account
  ON social_complaints (account_id, commented_at DESC);

-- Sin políticas: nadie la lee ni la escribe desde el navegador.
ALTER TABLE social_complaints ENABLE ROW LEVEL SECURITY;
