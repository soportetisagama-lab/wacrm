-- ============================================================
-- 100_realtime_publicacion.sql
-- Reduce la carga de Supabase Realtime (CPU de la BD):
--   * flow_runs sale de la publicación supabase_realtime. Ningún
--     cliente escucha flow_runs por postgres_changes (verificado con
--     grep en src/), y cada avance de un flujo era un cambio más que
--     Realtime tenía que decodificar y evaluar.
-- Idempotente: solo actúa si la tabla sigue en la publicación.
-- Deshacer: ALTER PUBLICATION supabase_realtime ADD TABLE public.flow_runs;
-- ============================================================

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_publication_tables
    WHERE pubname = 'supabase_realtime'
      AND schemaname = 'public'
      AND tablename = 'flow_runs'
  ) THEN
    ALTER PUBLICATION supabase_realtime DROP TABLE public.flow_runs;
  END IF;
END $$;

-- ------------------------------------------------------------
-- EJECUTAR SOLO DESPUÉS DEL DEPLOY del cambio que pasa la presencia
-- a consultas periódicas (use-presence.ts ya no usa postgres_changes).
-- Antes del deploy, las pestañas abiertas con la versión anterior
-- siguen escuchando member_presence y sus puntos de "conectado"
-- dejarían de actualizarse en vivo.
-- Deshacer: ALTER PUBLICATION supabase_realtime ADD TABLE public.member_presence;
-- ------------------------------------------------------------
-- DO $$
-- BEGIN
--   IF EXISTS (
--     SELECT 1 FROM pg_publication_tables
--     WHERE pubname = 'supabase_realtime'
--       AND schemaname = 'public'
--       AND tablename = 'member_presence'
--   ) THEN
--     ALTER PUBLICATION supabase_realtime DROP TABLE public.member_presence;
--   END IF;
-- END $$;
