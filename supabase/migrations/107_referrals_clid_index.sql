-- 107: índice para la consulta de anuncios (ctwa_clid) por cuenta y fecha.
-- Hoy recorre la tabla completa cada vez (en Retail, ~89.000 veces).
-- No cambia datos ni permisos. Se puede ejecutar más de una vez.
-- Para deshacer: DROP INDEX IF EXISTS public.idx_conversation_referrals_account_clid;
CREATE INDEX IF NOT EXISTS idx_conversation_referrals_account_clid
  ON public.conversation_referrals (account_id, created_at DESC)
  WHERE ctwa_clid IS NOT NULL;
