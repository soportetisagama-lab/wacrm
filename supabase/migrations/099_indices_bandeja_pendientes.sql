-- ============================================================
-- 099_indices_bandeja_pendientes.sql
-- Índices para la Bandeja y el conteo "Te faltan responder N chats"
-- (/api/reminders/pending-replies, llamada cada 10 min por usuario).
--   * messages: hilo de una conversación ordenado por fecha y el
--     último mensaje customer/agent por conversación.
--   * conversations: chats abiertos/pendientes asignados, recientes.
-- CONCURRENTLY: no bloquea escrituras. NO va dentro de BEGIN/COMMIT:
-- ejecutar cada sentencia por separado en el editor SQL.
-- Idempotente (IF NOT EXISTS). Deshacer: DROP INDEX CONCURRENTLY ...
-- ============================================================

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_messages_conversation_created
  ON public.messages (conversation_id, created_at DESC);

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_conversations_pendientes
  ON public.conversations (assigned_agent_id, last_message_at DESC)
  WHERE status IN ('open', 'pending') AND assigned_agent_id IS NOT NULL;

ANALYZE public.messages;
ANALYZE public.conversations;
