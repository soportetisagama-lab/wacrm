-- ============================================================
-- Derivación automática: marca "en curso".
--
-- conversations.derivacion_en_curso_at guarda el turno del chat mientras
-- se deriva y se borra al terminar. Si el servidor se reinicia a mitad,
-- la marca queda y el barrido (lib/derivacion-auto.ts, recuperarCortadas)
-- devuelve el chat a la cola. Sin esta columna todo funciona como antes.
--
-- Idempotente. Igual para las 5 líneas.
-- ============================================================

ALTER TABLE conversations ADD COLUMN IF NOT EXISTS derivacion_en_curso_at TIMESTAMPTZ NULL;

CREATE INDEX IF NOT EXISTS conversations_derivacion_en_curso_idx
  ON conversations (updated_at)
  WHERE derivacion_en_curso_at IS NOT NULL;

NOTIFY pgrst, 'reload schema';
