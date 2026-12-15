-- =============================================================================
-- telegram-support: database setup
-- Supabase Dashboard -> SQL Editor -> New query -> paste everything -> Run
-- =============================================================================

-- 1. USERS: one profile row per account -----------------------------------------
create table public.users (
  id uuid primary key references auth.users (id) on delete cascade,
  email text,
  full_name text not null default '',
  created_at timestamptz not null default now()
);

alter table public.users enable row level security;

create policy "Users read their own profile" on public.users
  for select to authenticated using (auth.uid() = id);

create policy "Users update their own profile" on public.users
  for update to authenticated using (auth.uid() = id) with check (auth.uid() = id);

-- The app may only change the name; rows are created by the trigger below
revoke insert, update on public.users from anon, authenticated;
grant update (full_name) on public.users to authenticated;

-- Creates the profile row whenever someone signs up
create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.users (id, email, full_name)
  values (new.id, new.email, coalesce(new.raw_user_meta_data->>'full_name', ''));
  return new;
end;
$$;

create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_new_user();

-- 2. SUPPORT SESSIONS: one conversation between a user and your team ------------
-- Enums (fixed lists of values) also show up as exact TypeScript types when you
-- generate types in Step 3
create type public.session_status as enum ('bot_active', 'needs_admin', 'admin_active', 'resolved');
create type public.message_role as enum ('user', 'bot', 'admin');

create table public.support_sessions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.users (id) on delete cascade,
  status public.session_status not null default 'bot_active',
  telegram_topic_id bigint unique,          -- the Telegram topic for this chat
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- A user can have many closed ('resolved') chats but only ONE open chat at a time.
-- The database rejects a second open chat, even if the app sends two inserts at once.
create unique index one_open_session_per_user
  on public.support_sessions (user_id) where status <> 'resolved';

alter table public.support_sessions enable row level security;

create policy "Users read their own sessions" on public.support_sessions
  for select to authenticated using (auth.uid() = user_id);

create policy "Users start their own sessions" on public.support_sessions
  for insert to authenticated with check (auth.uid() = user_id and status = 'bot_active');

create policy "Users can only ask for a human" on public.support_sessions
  for update to authenticated
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id and status in ('bot_active', 'needs_admin'));

-- The app may only set these columns; telegram_topic_id is written by the edge function
revoke insert, update on public.support_sessions from anon, authenticated;
grant insert (user_id, status) on public.support_sessions to authenticated;
grant update (status, updated_at) on public.support_sessions to authenticated;

-- 3. SUPPORT MESSAGES ------------------------------------------------------------
create table public.support_messages (
  id uuid primary key default gen_random_uuid(),
  session_id uuid not null references public.support_sessions (id) on delete cascade,
  sender_id uuid references public.users (id) on delete set null,  -- null for bot and agent
  role public.message_role not null,
  content text not null check (char_length(content) between 1 and 4000),
  created_at timestamptz not null default now(),
  constraint user_messages_have_sender check (role <> 'user' or sender_id is not null)
);

create index support_messages_session_idx on public.support_messages (session_id, created_at);

alter table public.support_messages enable row level security;

create policy "Users read messages in their sessions" on public.support_messages
  for select to authenticated
  using (session_id in (select id from public.support_sessions where user_id = auth.uid()));

-- The app writes the user's messages and the FAQ bot's answers.
-- Agent ('admin') messages can only come from the edge function (service role).
create policy "Users write messages in their open sessions" on public.support_messages
  for insert to authenticated
  with check (
    session_id in (select id from public.support_sessions where user_id = auth.uid() and status <> 'resolved')
    and ((role = 'user' and sender_id = auth.uid()) or (role = 'bot' and sender_id is null))
  );

-- 4. FAQ ANSWERS FOR THE BOT -----------------------------------------------------
create table public.faq_responses (
  id uuid primary key default gen_random_uuid(),
  question text not null unique,
  answer text not null
);

alter table public.faq_responses enable row level security;

create policy "Signed-in users read FAQs" on public.faq_responses
  for select to authenticated using (true);

insert into public.faq_responses (question, answer) values
  ('Where is my order?', 'You can follow your order from the Orders tab. If it hasn''t moved in 48 hours, tap "Speak to an agent".'),
  ('How do I get a refund?', 'Refunds are processed within 5 working days of approval. Tell us your order number and we''ll start it.'),
  ('What are your opening hours?', 'Our team replies every day from 8 AM to 10 PM. Messages sent outside those hours are answered first thing.');

-- 5. PUSH TOKENS: one row per phone ----------------------------------------------
create table public.user_push_tokens (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.users (id) on delete cascade,
  expo_push_token text not null unique,
  platform text,
  updated_at timestamptz not null default now()
);

alter table public.user_push_tokens enable row level security;

-- Users can find and remove their own tokens (on sign-out). Postgres needs the read
-- policy too: without it, the delete finds no rows and silently does nothing.
-- Tokens are saved through the function below.
create policy "Users read their own tokens" on public.user_push_tokens
  for select to authenticated using (auth.uid() = user_id);

create policy "Users delete their own tokens" on public.user_push_tokens
  for delete to authenticated using (auth.uid() = user_id);

-- Saves this phone's token for the signed-in user. If another account used this
-- phone before, the token moves to the current user.
create or replace function public.save_push_token(p_token text, p_platform text)
returns void
language sql
security definer
set search_path = ''
as $$
  insert into public.user_push_tokens (user_id, expo_push_token, platform, updated_at)
  values (auth.uid(), p_token, p_platform, now())
  on conflict (expo_push_token)
  do update set user_id = auth.uid(), platform = excluded.platform, updated_at = now();
$$;

revoke execute on function public.save_push_token(text, text) from public, anon;
grant execute on function public.save_push_token(text, text) to authenticated;

-- 6. NOTIFICATIONS: the in-app inbox; each new row is also sent as a push ---------
create table public.notifications (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.users (id) on delete cascade,
  title text not null,
  body text not null,
  route text,                                -- screen to open when tapped, e.g. /support-chat
  is_read boolean not null default false,
  created_at timestamptz not null default now()
);

create index notifications_user_idx on public.notifications (user_id, created_at desc);

alter table public.notifications enable row level security;

create policy "Users read their own notifications" on public.notifications
  for select to authenticated using (auth.uid() = user_id);

create policy "Users mark their own notifications read" on public.notifications
  for update to authenticated using (auth.uid() = user_id) with check (auth.uid() = user_id);

-- The app may only flip is_read; notifications are created by the edge function
revoke insert, update on public.notifications from anon, authenticated;
grant update (is_read) on public.notifications to authenticated;

-- 7. REALTIME: live chat replies, status changes and new notifications -----------
alter publication supabase_realtime
  add table public.support_messages, public.support_sessions, public.notifications;

-- 8. TABLE ACCESS ----------------------------------------------------------------
-- New Supabase projects keep every new table closed until you grant access to it.
-- Grants decide WHO can use a table; the policies above decide WHICH ROWS they see.
-- The app (signed-in users). What it may insert or update is also set in sections 1-6:
grant select on public.users, public.support_sessions, public.support_messages,
  public.faq_responses, public.user_push_tokens, public.notifications to authenticated;
grant insert on public.support_messages to authenticated;
grant delete on public.user_push_tokens to authenticated;

-- The edge functions (server only):
grant select, insert, update, delete on public.users, public.support_sessions,
  public.support_messages, public.faq_responses, public.user_push_tokens,
  public.notifications to service_role;
