-- ============================================================
-- 104_social_comment_context.sql — contexto del comentario en el chat
--
-- Requiere 080 y 085. Guarda qué comentó la persona y en qué chat
-- quedó, para mostrarlo en el panel derecho de la bandeja junto con la
-- publicación. La app funciona igual antes de ejecutarla: solo no
-- muestra la tarjeta.
--
-- Idempotente: IF NOT EXISTS y solo completa filas sin chat.
-- ============================================================

ALTER TABLE social_comment_replies
  ADD COLUMN IF NOT EXISTS conversation_id UUID REFERENCES conversations(id) ON DELETE SET NULL;
ALTER TABLE social_comment_replies ADD COLUMN IF NOT EXISTS comment_text TEXT;
ALTER TABLE social_comment_replies ADD COLUMN IF NOT EXISTS commenter_name TEXT;

CREATE INDEX IF NOT EXISTS idx_social_comment_replies_conversation
  ON social_comment_replies (conversation_id) WHERE conversation_id IS NOT NULL;

-- Chats que ya existían: el mensaje privado enviado identifica el chat.
UPDATE social_comment_replies r
   SET conversation_id = m.conversation_id
  FROM messages m
 WHERE r.conversation_id IS NULL
   AND r.private_message_id IS NOT NULL
   AND m.message_id = r.private_message_id;
