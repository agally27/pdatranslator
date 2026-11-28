-- PDA Companion – explicit Data API grants
--
-- Supabase can grant API roles access to every new public table automatically
-- ("Grant API access to new tables automatically"). Supabase recommends turning
-- that off. This migration grants exactly what the app needs, so it works with
-- the setting on or off:
--
--   anon           – read the shared knowledge base only. No access to any
--                    personal table, even if the automatic grant is on.
--   authenticated  – read/write its own rows in personal tables (Row Level
--                    Security still limits every statement to the owner) and
--                    read the knowledge base.
--
-- The service role bypasses grants and RLS and is used only server-side.

grant usage on schema public to anon, authenticated;

-- Personal tables: signed-in users only, rows restricted by RLS.
revoke all on table
  public.profiles,
  public.user_settings,
  public.child_profiles,
  public.communication_preferences,
  public.translations,
  public.translation_feedback,
  public.saved_translations,
  public.conversations,
  public.messages
from anon;

grant select, insert, update, delete on table
  public.profiles,
  public.user_settings,
  public.child_profiles,
  public.communication_preferences,
  public.translations,
  public.translation_feedback,
  public.saved_translations,
  public.conversations,
  public.messages
to authenticated;

-- Shared knowledge base: read-only for everyone (RLS shows published and placeholder rows).
revoke all on table public.knowledge_articles from anon, authenticated;
grant select on table public.knowledge_articles to anon, authenticated;
