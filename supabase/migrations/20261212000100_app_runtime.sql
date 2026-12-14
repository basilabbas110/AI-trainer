-- =============================================================================
-- Runtime additions used by the server, the video worker and the dashboard
-- =============================================================================

-- Video job queue fields
alter table public.videos
  add column exercise_hint text,                    -- what the trainer said ("squat", "RDL")
  add column error         text,
  add column attempts      int not null default 0,
  add column locked_at     timestamptz;

-- Google Calendar connection. The refresh token lives in its own table with RLS
-- enabled and no policies, so only the server (service role) can read it.
alter table public.trainers add column google_connected_at timestamptz;
create table public.trainer_secrets (
  trainer_id           uuid primary key references public.trainers(id) on delete cascade,
  google_refresh_token text,
  updated_at           timestamptz not null default now()
);
alter table public.trainer_secrets enable row level security;

-- Reminders are idempotent: one row per logical reminder
alter table public.reminders add column dedupe_key text unique;

-- Progress photos sent over WhatsApp or uploaded in the dashboard
create table public.client_photos (
  id           uuid primary key default gen_random_uuid(),
  trainer_id   uuid not null references public.trainers(id) on delete cascade,
  client_id    uuid not null references public.clients(id) on delete cascade,
  storage_path text not null,                       -- client-images/{trainer}/{client}/{id}.jpg
  caption      text,
  taken_on     date not null default current_date,
  created_at   timestamptz not null default now()
);
create index client_photos_client_idx on public.client_photos (client_id, taken_on desc);
alter table public.client_photos enable row level security;
create policy trainer_owns on public.client_photos for all
  using (trainer_id = (select auth.uid())) with check (trainer_id = (select auth.uid()));
create policy portal_read on public.client_photos for select using (public.is_portal_client(client_id));

-- Short-term conversation memory for the WhatsApp agents (service role only: RLS on, no policies)
create table public.agent_sessions (
  phone       text primary key,
  role        text not null check (role in ('trainer', 'client')),
  trainer_id  uuid references public.trainers(id) on delete cascade,
  client_id   uuid references public.clients(id) on delete cascade,
  messages    jsonb not null default '[]'::jsonb,
  updated_at  timestamptz not null default now()
);
alter table public.agent_sessions enable row level security;

-- Video worker: atomically claim the next video to analyse (stale locks are retried, max 3 attempts)
create or replace function public.claim_next_video()
returns setof public.videos
language sql security definer set search_path = public as $$
  update public.videos v
     set status = 'processing', locked_at = now(), attempts = v.attempts + 1
   where v.id = (
     select id from public.videos
      where attempts < 3
        and (status = 'uploaded'
             or (status = 'processing' and locked_at < now() - interval '15 minutes'))
      order by created_at
      for update skip locked
      limit 1)
  returning v.*;
$$;
revoke execute on function public.claim_next_video() from public, anon, authenticated;

-- New auth users: trainers sign up in the dashboard (role 'trainer');
-- clients sign in to the portal with a magic link (role 'client') and are
-- linked to their client folder by e-mail.
create or replace function public.handle_new_user()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if coalesce(new.raw_user_meta_data->>'role', 'trainer') = 'client' then
    update public.clients
       set auth_user_id = new.id
     where lower(email) = lower(new.email)
       and auth_user_id is null
       and deleted_at is null;
  else
    insert into public.trainers (id, full_name)
    values (new.id, coalesce(new.raw_user_meta_data->>'full_name', split_part(new.email, '@', 1)))
    on conflict (id) do nothing;
  end if;
  return new;
end $$;

create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_new_user();

-- Session reminders are maintained by the database, so bookings made from WhatsApp,
-- the dashboard or the client portal all get them. Rescheduling or cancelling
-- cancels the pending reminder; restoring a booking re-arms it.
create or replace function public.sync_session_reminders()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  v_phone text;
  v_at    timestamptz;
begin
  if tg_op = 'UPDATE' and (old.starts_at is distinct from new.starts_at or new.status not in ('scheduled', 'confirmed')) then
    update public.reminders set status = 'cancelled'
     where booking_id = new.id and status = 'pending' and type = 'session';
  end if;

  if new.status in ('scheduled', 'confirmed') and new.starts_at > now() then
    select phone into v_phone from public.clients where id = new.client_id;
    if v_phone is not null then
      v_at := new.starts_at - interval '24 hours';
      if v_at < now() then v_at := new.starts_at - interval '2 hours'; end if;
      if v_at > now() then
        insert into public.reminders (trainer_id, client_id, booking_id, type, recipient, scheduled_for, dedupe_key)
        values (new.trainer_id, new.client_id, new.id, 'session', 'client', v_at,
                'session:' || new.id || ':' || extract(epoch from new.starts_at)::bigint)
        on conflict (dedupe_key) do update
          set status = 'pending', scheduled_for = excluded.scheduled_for
          where public.reminders.status = 'cancelled';
      end if;
    end if;
  end if;
  return new;
end $$;

create trigger bookings_session_reminders
  after insert or update of starts_at, status on public.bookings
  for each row execute function public.sync_session_reminders();
