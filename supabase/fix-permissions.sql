-- =============================================================================
-- telegram-support: permissions fix (15 Dec 2026)
-- For anyone who ran schema.sql before this date. Safe to run more than once.
-- Supabase Dashboard -> SQL Editor -> New query -> paste everything -> Run
--
-- Fixes:
-- 1. "permission denied for table ..." (42501) on new Supabase projects
-- 2. Signing out didn't remove the phone's push token
-- =============================================================================

drop policy if exists "Users read their own tokens" on public.user_push_tokens;
create policy "Users read their own tokens" on public.user_push_tokens
  for select to authenticated using (auth.uid() = user_id);

-- TABLE ACCESS
-- New Supabase projects keep every new table closed until you grant access to it.
-- Grants decide WHO can use a table; the policies decide WHICH ROWS they see.
-- The app (signed-in users). The other insert and update rights are already in schema.sql:
grant select on public.users, public.support_sessions, public.support_messages,
  public.faq_responses, public.user_push_tokens, public.notifications to authenticated;
grant insert on public.support_messages to authenticated;
grant delete on public.user_push_tokens to authenticated;

-- The edge functions (server only):
grant select, insert, update, delete on public.users, public.support_sessions,
  public.support_messages, public.faq_responses, public.user_push_tokens,
  public.notifications to service_role;
