-- =============================================================================
-- AI Personal Trainer – WhatsApp Platform
-- Supabase schema: database, row-level security, storage and core business logic
--
-- Conventions
--   * Every business row carries trainer_id = auth.users.id of the owning trainer.
--     Trainers only ever see their own rows (multi-trainer isolation via RLS).
--   * Clients can optionally log in to the client portal; clients.auth_user_id
--     links them to auth.users and grants read access to their own records.
--   * n8n / the AI agent / the video worker use the SERVICE ROLE key, which
--     bypasses RLS. They must always set trainer_id explicitly.
--   * Money is numeric(12,2) + ISO-4217 currency. Currencies are never summed
--     together except through fx_rates in reporting views.
--   * Storage paths: {trainer_id}/{client_id}/{...}. Storage policies rely on it.
-- =============================================================================

create extension if not exists pg_trgm    with schema extensions;  -- fuzzy client-name lookup
create extension if not exists btree_gist with schema extensions;  -- double-booking exclusion

-- -----------------------------------------------------------------------------
-- Enums
-- -----------------------------------------------------------------------------
create type public.client_status     as enum ('active', 'paused', 'archived');
create type public.payment_status    as enum ('pending', 'paid', 'failed', 'refunded', 'cancelled');
create type public.payment_method    as enum ('cash', 'bank_transfer', 'card', 'stripe_link', 'other');
create type public.package_status    as enum ('active', 'exhausted', 'expired', 'cancelled');
create type public.booking_status    as enum ('scheduled', 'confirmed', 'completed', 'cancelled', 'no_show');
create type public.booking_source    as enum ('trainer_whatsapp', 'client_whatsapp', 'dashboard', 'client_portal', 'google_calendar');
create type public.video_status      as enum ('uploaded', 'processing', 'analysed', 'needs_review', 'failed');
create type public.plan_status       as enum ('draft', 'approved', 'sent', 'archived');
create type public.goal_status       as enum ('active', 'achieved', 'abandoned');
create type public.note_source       as enum ('text', 'voice', 'session_summary', 'dashboard');
create type public.reminder_type     as enum ('session', 'payment_due', 'renewal', 'missed_session', 'custom');
create type public.reminder_status   as enum ('pending', 'sent', 'failed', 'cancelled');
create type public.msg_direction     as enum ('inbound', 'outbound');
create type public.msg_type          as enum ('text', 'audio', 'video', 'image', 'document', 'interactive', 'template');
create type public.report_type       as enum ('weekly', 'monthly', 'custom');

-- -----------------------------------------------------------------------------
-- Shared helpers
-- -----------------------------------------------------------------------------
create or replace function public.set_updated_at()
returns trigger language plpgsql as $$
begin
  new.updated_at := now();
  return new;
end $$;

-- =============================================================================
-- 1. Trainers (one row per trainer account)
-- =============================================================================
create table public.trainers (
  id                 uuid primary key references auth.users(id) on delete cascade,
  full_name          text not null,
  business_name      text,
  whatsapp_number    text unique,                     -- E.164, the trainer's own number
  wa_phone_number_id text,                            -- Meta Cloud API phone number id of the bot line
  timezone           text not null default 'Asia/Dubai',
  default_currency   char(3) not null default 'AED' check (default_currency ~ '^[A-Z]{3}$'),
  default_session_minutes int not null default 60 check (default_session_minutes between 15 and 240),
  branding           jsonb not null default '{}'::jsonb,  -- logo path, colours for PDF reports
  stripe_account_id  text,
  google_calendar_id text,
  data_retention_days int,                            -- null = keep until deleted
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now()
);
create trigger trainers_updated_at before update on public.trainers
  for each row execute function public.set_updated_at();

-- =============================================================================
-- 2. Clients (the "client folder" root – everything else hangs off this)
-- =============================================================================
create table public.clients (
  id                  uuid primary key default gen_random_uuid(),
  trainer_id          uuid not null references public.trainers(id) on delete cascade,
  full_name           text not null,
  aliases             text[] not null default '{}',   -- nicknames the trainer uses ("Ads", "Adam K")
  phone               text,                           -- E.164, used by the client WhatsApp assistant
  email               text,
  date_of_birth       date,
  gender              text,
  experience_level    text check (experience_level in ('beginner', 'intermediate', 'advanced')),
  physical_limitations text,                          -- disclosed injuries/limitations (sensitive)
  available_equipment text[] not null default '{}',
  status              public.client_status not null default 'active',
  consent_given_at    timestamptz,                    -- onboarding consent (data + video processing)
  consent_details     jsonb not null default '{}'::jsonb,
  auth_user_id        uuid unique references auth.users(id) on delete set null, -- client portal login
  deleted_at          timestamptz,                    -- soft delete; hard purge via purge_client()
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now(),
  unique (trainer_id, phone)
);
create index clients_trainer_idx   on public.clients (trainer_id) where deleted_at is null;
create index clients_name_trgm_idx on public.clients using gin (full_name extensions.gin_trgm_ops);
create trigger clients_updated_at before update on public.clients
  for each row execute function public.set_updated_at();

-- =============================================================================
-- 3. Payments, packages, invoices
-- =============================================================================
create table public.session_packages (
  id                 uuid primary key default gen_random_uuid(),
  trainer_id         uuid not null references public.trainers(id) on delete cascade,
  client_id          uuid not null references public.clients(id) on delete cascade,
  name               text,                            -- "10-session pack"
  sessions_total     int not null check (sessions_total > 0),
  sessions_used      int not null default 0 check (sessions_used >= 0),
  sessions_remaining int generated always as (sessions_total - sessions_used) stored,
  price              numeric(12,2) not null check (price >= 0),
  currency           char(3) not null check (currency ~ '^[A-Z]{3}$'),
  status             public.package_status not null default 'active',
  starts_on          date not null default current_date,
  expires_on         date,
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now(),
  check (sessions_used <= sessions_total)
);
create index packages_client_idx on public.session_packages (client_id, status, starts_on);
create trigger packages_updated_at before update on public.session_packages
  for each row execute function public.set_updated_at();

create table public.payments (
  id                 uuid primary key default gen_random_uuid(),
  trainer_id         uuid not null references public.trainers(id) on delete cascade,
  client_id          uuid not null references public.clients(id) on delete cascade,
  package_id         uuid references public.session_packages(id) on delete set null,
  amount             numeric(12,2) not null check (amount > 0),
  currency           char(3) not null check (currency ~ '^[A-Z]{3}$'),
  status             public.payment_status not null default 'pending',
  method             public.payment_method,
  due_on             date,
  paid_at            timestamptz,
  stripe_payment_link_id   text,
  stripe_payment_intent_id text unique,
  stripe_checkout_url      text,
  notes              text,
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now(),
  check (status <> 'paid' or paid_at is not null)
);
create index payments_trainer_idx on public.payments (trainer_id, status, paid_at desc);
create index payments_client_idx  on public.payments (client_id, created_at desc);
create trigger payments_updated_at before update on public.payments
  for each row execute function public.set_updated_at();

create table public.invoices (
  id              uuid primary key default gen_random_uuid(),
  trainer_id      uuid not null references public.trainers(id) on delete cascade,
  client_id       uuid not null references public.clients(id) on delete cascade,
  payment_id      uuid references public.payments(id) on delete set null,
  invoice_number  text not null,
  amount          numeric(12,2) not null check (amount >= 0),
  currency        char(3) not null check (currency ~ '^[A-Z]{3}$'),
  issued_on       date not null default current_date,
  pdf_path        text,                               -- storage: invoices/{trainer}/{client}/{id}.pdf
  created_at      timestamptz not null default now(),
  unique (trainer_id, invoice_number)
);

-- Exchange rates for optional consolidated reporting (records stay in original currency)
create table public.fx_rates (
  rate_date      date not null,
  base_currency  char(3) not null,
  quote_currency char(3) not null,
  rate           numeric(18,8) not null check (rate > 0),
  primary key (rate_date, base_currency, quote_currency)
);

-- =============================================================================
-- 4. Availability & bookings
-- =============================================================================
create table public.availability_rules (
  id          uuid primary key default gen_random_uuid(),
  trainer_id  uuid not null references public.trainers(id) on delete cascade,
  weekday     smallint not null check (weekday between 0 and 6),  -- 0 = Sunday
  start_time  time not null,
  end_time    time not null,
  check (end_time > start_time)
);

create table public.availability_exceptions (       -- holidays, blocked hours, extra slots
  id          uuid primary key default gen_random_uuid(),
  trainer_id  uuid not null references public.trainers(id) on delete cascade,
  starts_at   timestamptz not null,
  ends_at     timestamptz not null,
  is_available boolean not null default false,        -- false = blocked, true = extra availability
  reason      text,
  check (ends_at > starts_at)
);

create table public.booking_series (                 -- recurring sessions ("every Mon & Wed 5pm")
  id          uuid primary key default gen_random_uuid(),
  trainer_id  uuid not null references public.trainers(id) on delete cascade,
  client_id   uuid not null references public.clients(id) on delete cascade,
  rrule       text not null,                          -- RFC 5545, e.g. FREQ=WEEKLY;BYDAY=MO,WE
  start_time  time not null,
  duration_minutes int not null check (duration_minutes between 15 and 240),
  starts_on   date not null,
  ends_on     date,
  active      boolean not null default true,
  created_at  timestamptz not null default now()
);

create table public.bookings (
  id               uuid primary key default gen_random_uuid(),
  trainer_id       uuid not null references public.trainers(id) on delete cascade,
  client_id        uuid not null references public.clients(id) on delete cascade,
  series_id        uuid references public.booking_series(id) on delete set null,
  package_id       uuid references public.session_packages(id) on delete set null, -- set on completion
  starts_at        timestamptz not null,
  ends_at          timestamptz not null,
  status           public.booking_status not null default 'scheduled',
  source           public.booking_source not null default 'trainer_whatsapp',
  location         text,
  google_event_id  text,
  cancelled_reason text,
  rescheduled_from uuid references public.bookings(id) on delete set null,
  attended_at      timestamptz,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  check (ends_at > starts_at),
  -- Double-booking prevention: no two live bookings for one trainer may overlap.
  constraint bookings_no_overlap exclude using gist (
    trainer_id with =,
    tstzrange(starts_at, ends_at, '[)') with &&
  ) where (status in ('scheduled', 'confirmed'))
);
create index bookings_trainer_time_idx on public.bookings (trainer_id, starts_at);
create index bookings_client_idx       on public.bookings (client_id, starts_at desc);
create trigger bookings_updated_at before update on public.bookings
  for each row execute function public.set_updated_at();

-- Automatic session deduction: when a booking becomes 'completed' it consumes one
-- session from the client's oldest active package; reverting the status refunds it.
create or replace function public.handle_booking_completion()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  v_pkg uuid;
begin
  -- became completed
  if new.status = 'completed' and (tg_op = 'INSERT' or old.status <> 'completed') then
    if new.package_id is null then
      select id into v_pkg
        from public.session_packages
       where client_id = new.client_id
         and status = 'active'
         and sessions_used < sessions_total
         and (expires_on is null or expires_on >= (new.starts_at)::date)
       order by starts_on, created_at
       limit 1
       for update;
      new.package_id := v_pkg;   -- may stay null → shows up as "unpaid session"
    end if;

    if new.package_id is not null then
      update public.session_packages
         set sessions_used = sessions_used + 1,
             status = case when sessions_used + 1 >= sessions_total
                           then 'exhausted'::public.package_status else status end
       where id = new.package_id;
    end if;
    new.attended_at := coalesce(new.attended_at, new.starts_at);

  -- was completed, no longer is (correction)
  elsif tg_op = 'UPDATE' and old.status = 'completed' and new.status <> 'completed'
        and old.package_id is not null then
    update public.session_packages
       set sessions_used = greatest(sessions_used - 1, 0),
           status = case when status = 'exhausted' then 'active'::public.package_status else status end
     where id = old.package_id;
    new.package_id := null;
    new.attended_at := null;
  end if;

  return new;
end $$;

create trigger bookings_completion
  before insert or update of status on public.bookings
  for each row execute function public.handle_booking_completion();

-- =============================================================================
-- 5. Exercises, videos and AI analysis
-- =============================================================================
create table public.exercises (
  id          uuid primary key default gen_random_uuid(),
  trainer_id  uuid references public.trainers(id) on delete cascade, -- null = global catalogue
  name        text not null,                         -- "Barbell Back Squat"
  category    text,                                  -- "Squats", "Hinge", "Press"
  aliases     text[] not null default '{}',
  primary_muscles text[] not null default '{}',
  created_at  timestamptz not null default now()
);
create unique index exercises_name_uniq on public.exercises (coalesce(trainer_id, '00000000-0000-0000-0000-000000000000'::uuid), lower(name));

create table public.videos (
  id               uuid primary key default gen_random_uuid(),
  trainer_id       uuid not null references public.trainers(id) on delete cascade,
  client_id        uuid not null references public.clients(id) on delete cascade,
  exercise_id      uuid references public.exercises(id) on delete set null, -- confirmed exercise
  booking_id       uuid references public.bookings(id) on delete set null,
  storage_path     text not null,                    -- client-videos/{trainer}/{client}/{video}.mp4
  thumbnail_path   text,
  wa_media_id      text,
  duration_seconds numeric(8,2),
  recorded_at      timestamptz,
  status           public.video_status not null default 'uploaded',
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now()
);
create index videos_client_exercise_idx on public.videos (client_id, exercise_id, created_at desc);
create trigger videos_updated_at before update on public.videos
  for each row execute function public.set_updated_at();

create table public.video_analyses (
  id                   uuid primary key default gen_random_uuid(),
  trainer_id           uuid not null references public.trainers(id) on delete cascade,
  video_id             uuid not null references public.videos(id) on delete cascade,
  client_id            uuid not null references public.clients(id) on delete cascade,
  detected_exercise_id uuid references public.exercises(id) on delete set null,
  detected_variation   text,
  recognition_confidence numeric(4,3) check (recognition_confidence between 0 and 1),
  rep_count            int check (rep_count >= 0),
  rep_count_confidence numeric(4,3) check (rep_count_confidence between 0 and 1),
  overall_score        numeric(5,2) check (overall_score between 0 and 100),
  scores               jsonb not null default '{}'::jsonb,
    -- {"posture":85,"range_of_motion":76,"stability":90,"movement_control":77}
  strengths            text[] not null default '{}',
  issues               jsonb not null default '[]'::jsonb,
    -- [{"label":"knee valgus","severity":"medium","t_start":4.2,"t_end":5.1,"cue":"push knees out"}]
  coaching_feedback    text,
  quality_flags        text[] not null default '{}',
    -- 'low_recognition_confidence','poor_camera_angle','body_obstructed','low_light','partial_reps'
  compared_to_analysis_id uuid references public.video_analyses(id) on delete set null,
  comparison           jsonb,                         -- deltas vs previous video of same exercise
  pose_data_path       text,                          -- raw MediaPipe keypoints (storage), optional
  model_version        text not null,                 -- e.g. 'mediapipe-0.10+gpt-x+scorer-v1'
  -- Trainer review: AI output is never final until reviewed or explicitly accepted
  reviewed_at          timestamptz,
  reviewed_by          uuid references auth.users(id),
  trainer_overrides    jsonb,                         -- corrected exercise, reps, scores, feedback
  visible_to_client    boolean not null default false,
  created_at           timestamptz not null default now()
);
create index analyses_client_idx on public.video_analyses (client_id, detected_exercise_id, created_at desc);

-- =============================================================================
-- 6. Training logs, progress, measurements, goals, notes
-- =============================================================================
create table public.workout_plans (
  id           uuid primary key default gen_random_uuid(),
  trainer_id   uuid not null references public.trainers(id) on delete cascade,
  client_id    uuid not null references public.clients(id) on delete cascade,
  title        text not null,
  goal         text,
  status       public.plan_status not null default 'draft',
  generated_by_ai boolean not null default true,
  generation_inputs jsonb,                            -- goals/equipment/limitations snapshot used
  starts_on    date,
  ends_on      date,
  approved_at  timestamptz,
  sent_at      timestamptz,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now()
);
create trigger plans_updated_at before update on public.workout_plans
  for each row execute function public.set_updated_at();

create table public.workout_plan_items (
  id           uuid primary key default gen_random_uuid(),
  trainer_id   uuid not null references public.trainers(id) on delete cascade,
  plan_id      uuid not null references public.workout_plans(id) on delete cascade,
  day_label    text not null,                         -- "Day 1 – Lower body"
  position     int not null,
  exercise_id  uuid not null references public.exercises(id),
  sets         int,
  reps         text,                                  -- "8-10", "AMRAP"
  target_weight_kg numeric(6,2),
  rest_seconds int,
  notes        text
);
create index plan_items_plan_idx on public.workout_plan_items (plan_id, day_label, position);

create table public.exercise_sets (                   -- every logged set → progress history
  id            uuid primary key default gen_random_uuid(),
  trainer_id    uuid not null references public.trainers(id) on delete cascade,
  client_id     uuid not null references public.clients(id) on delete cascade,
  exercise_id   uuid not null references public.exercises(id),
  booking_id    uuid references public.bookings(id) on delete set null,
  plan_item_id  uuid references public.workout_plan_items(id) on delete set null,
  video_id      uuid references public.videos(id) on delete set null,
  performed_on  date not null default current_date,
  set_number    int not null check (set_number > 0),
  reps          int check (reps >= 0),
  weight_kg     numeric(6,2) check (weight_kg >= 0),
  rpe           numeric(3,1) check (rpe between 1 and 10),
  created_at    timestamptz not null default now()
);
create index sets_client_exercise_idx on public.exercise_sets (client_id, exercise_id, performed_on);

create table public.body_measurements (
  id            uuid primary key default gen_random_uuid(),
  trainer_id    uuid not null references public.trainers(id) on delete cascade,
  client_id     uuid not null references public.clients(id) on delete cascade,
  measured_on   date not null default current_date,
  weight_kg     numeric(5,2),
  body_fat_pct  numeric(4,1),
  measurements  jsonb not null default '{}'::jsonb,   -- {"waist_cm":82,"chest_cm":101}
  created_at    timestamptz not null default now()
);
create index measurements_client_idx on public.body_measurements (client_id, measured_on);

create table public.goals (
  id           uuid primary key default gen_random_uuid(),
  trainer_id   uuid not null references public.trainers(id) on delete cascade,
  client_id    uuid not null references public.clients(id) on delete cascade,
  title        text not null,                         -- "Squat 100 kg"
  exercise_id  uuid references public.exercises(id),
  target_value numeric(10,2),
  target_unit  text,
  target_date  date,
  status       public.goal_status not null default 'active',
  achieved_at  timestamptz,
  created_at   timestamptz not null default now()
);

create table public.trainer_notes (
  id            uuid primary key default gen_random_uuid(),
  trainer_id    uuid not null references public.trainers(id) on delete cascade,
  client_id     uuid not null references public.clients(id) on delete cascade,
  booking_id    uuid references public.bookings(id) on delete set null,
  source        public.note_source not null default 'text',
  body          text not null,                        -- note text or voice transcript
  structured    jsonb,                                -- AI-extracted fields from the voice note
  voice_path    text,                                 -- voice-notes/{trainer}/{client}/{id}.ogg
  visible_to_client boolean not null default false,
  created_at    timestamptz not null default now()
);
create index notes_client_idx on public.trainer_notes (client_id, created_at desc);
create index notes_fts_idx on public.trainer_notes using gin (to_tsvector('english', body));

create table public.session_summaries (
  id          uuid primary key default gen_random_uuid(),
  trainer_id  uuid not null references public.trainers(id) on delete cascade,
  booking_id  uuid not null unique references public.bookings(id) on delete cascade,
  client_id   uuid not null references public.clients(id) on delete cascade,
  summary     text not null,
  highlights  jsonb not null default '{}'::jsonb,
  sent_to_client_at timestamptz,
  created_at  timestamptz not null default now()
);

create table public.reports (
  id            uuid primary key default gen_random_uuid(),
  trainer_id    uuid not null references public.trainers(id) on delete cascade,
  client_id     uuid references public.clients(id) on delete cascade, -- null = business report
  type          public.report_type not null,
  period_start  date not null,
  period_end    date not null,
  content       jsonb not null default '{}'::jsonb,
  pdf_path      text,                                 -- reports/{trainer}/{client}/{id}.pdf
  sent_at       timestamptz,
  created_at    timestamptz not null default now()
);

-- =============================================================================
-- 7. Reminders, WhatsApp message log, agent audit trail
-- =============================================================================
create table public.reminders (
  id             uuid primary key default gen_random_uuid(),
  trainer_id     uuid not null references public.trainers(id) on delete cascade,
  client_id      uuid references public.clients(id) on delete cascade,
  booking_id     uuid references public.bookings(id) on delete cascade,
  payment_id     uuid references public.payments(id) on delete cascade,
  package_id     uuid references public.session_packages(id) on delete cascade,
  type           public.reminder_type not null,
  recipient      text not null check (recipient in ('trainer', 'client')),
  scheduled_for  timestamptz not null,
  status         public.reminder_status not null default 'pending',
  sent_at        timestamptz,
  wa_template    text,                                -- approved Meta template name
  payload        jsonb not null default '{}'::jsonb,
  error          text,
  created_at     timestamptz not null default now()
);
create index reminders_due_idx on public.reminders (scheduled_for) where status = 'pending';

create table public.whatsapp_messages (
  id              uuid primary key default gen_random_uuid(),
  trainer_id      uuid not null references public.trainers(id) on delete cascade,
  client_id       uuid references public.clients(id) on delete set null, -- resolved client, if any
  wa_message_id   text not null unique,               -- idempotency for webhook retries
  direction       public.msg_direction not null,
  from_number     text not null,
  to_number       text not null,
  type            public.msg_type not null,
  body            text,
  transcript      text,                               -- for audio
  media_path      text,
  detected_intent text,                               -- create_client, book_session, log_payment...
  sent_at         timestamptz not null default now()
);
create index wa_messages_trainer_idx on public.whatsapp_messages (trainer_id, sent_at desc);

create table public.agent_actions (                   -- what the AI did, for audit and undo
  id            uuid primary key default gen_random_uuid(),
  trainer_id    uuid not null references public.trainers(id) on delete cascade,
  message_id    uuid references public.whatsapp_messages(id) on delete set null,
  tool          text not null,                        -- 'create_client','book_session',...
  input         jsonb not null,
  output        jsonb,
  success       boolean not null,
  error         text,
  created_at    timestamptz not null default now()
);
create index agent_actions_trainer_idx on public.agent_actions (trainer_id, created_at desc);

-- =============================================================================
-- 8. Views for the dashboard and the AI agent
--    security_invoker = on → views respect the caller's RLS.
-- =============================================================================
create view public.client_session_balance with (security_invoker = on) as
select c.trainer_id, c.id as client_id, c.full_name,
       coalesce(sum(p.sessions_total)     filter (where p.status in ('active','exhausted')), 0) as sessions_purchased,
       coalesce(sum(p.sessions_used)      filter (where p.status in ('active','exhausted')), 0) as sessions_used,
       coalesce(sum(p.sessions_remaining) filter (where p.status = 'active'), 0)               as sessions_remaining
  from public.clients c
  left join public.session_packages p on p.client_id = c.id
 where c.deleted_at is null
 group by c.trainer_id, c.id, c.full_name;

-- Per-currency monthly financials (never mixes currencies)
create view public.monthly_financials with (security_invoker = on) as
select trainer_id,
       date_trunc('month', coalesce(paid_at, created_at))::date as month,
       currency,
       sum(amount) filter (where status = 'paid')    as received,
       sum(amount) filter (where status = 'pending') as outstanding,
       count(distinct client_id) filter (where status = 'paid') as paying_clients
  from public.payments
 group by 1, 2, 3;

create view public.client_payment_status with (security_invoker = on) as
select distinct on (p.client_id)
       p.trainer_id, p.client_id, c.full_name, p.amount, p.currency, p.status,
       p.method, coalesce(p.paid_at, p.created_at) as latest_payment_at
  from public.payments p
  join public.clients c on c.id = p.client_id
 order by p.client_id, coalesce(p.paid_at, p.created_at) desc;

-- Daily best set per exercise → progress graphs ("Adam's squat over 3 months")
create view public.exercise_progress with (security_invoker = on) as
select trainer_id, client_id, exercise_id, performed_on,
       max(weight_kg)                                   as top_weight_kg,
       sum(coalesce(reps,0) * coalesce(weight_kg,0))    as volume_kg,
       count(*)                                         as sets,
       max(weight_kg * (1 + reps / 30.0)) filter (where reps between 1 and 12) as est_1rm_kg
  from public.exercise_sets
 group by 1, 2, 3, 4;

create view public.personal_records with (security_invoker = on) as
select distinct on (client_id, exercise_id)
       trainer_id, client_id, exercise_id, weight_kg, reps, performed_on
  from public.exercise_sets
 where weight_kg is not null
 order by client_id, exercise_id, weight_kg desc, reps desc, performed_on;

-- Form score trend: trainer override wins over AI score
create view public.form_score_history with (security_invoker = on) as
select a.trainer_id, a.client_id,
       coalesce((a.trainer_overrides->>'exercise_id')::uuid, a.detected_exercise_id) as exercise_id,
       a.created_at,
       coalesce((a.trainer_overrides->>'overall_score')::numeric, a.overall_score)   as overall_score,
       a.reviewed_at is not null as reviewed,
       a.video_id
  from public.video_analyses a
 where cardinality(a.quality_flags) = 0 or a.reviewed_at is not null;

-- =============================================================================
-- 9. RPC functions used by the AI agent (call with the trainer's JWT or service role)
-- =============================================================================

-- Resolve "Adam" → client(s). Returns ranked candidates so the agent can ask
-- "Adam K or Adam R?" instead of guessing.
create or replace function public.find_client(p_trainer_id uuid, p_query text)
returns table (client_id uuid, full_name text, similarity real)
language sql stable security invoker set search_path = public, extensions as $$
  select c.id, c.full_name,
         greatest(similarity(c.full_name, p_query),
                  coalesce((select max(similarity(a, p_query)) from unnest(c.aliases) a), 0)) as sim
    from public.clients c
   where c.trainer_id = p_trainer_id
     and c.deleted_at is null
     and (c.full_name % p_query
          or c.full_name ilike p_query || '%'
          or exists (select 1 from unnest(c.aliases) a where a ilike p_query))
   order by sim desc
   limit 5;
$$;

-- "Add a new client called Adam. He's paid 1,500 AED for 10 sessions."
create or replace function public.create_client_with_package(
  p_trainer_id uuid,
  p_full_name  text,
  p_phone      text default null,
  p_sessions   int default null,
  p_price      numeric default null,
  p_currency   char(3) default null,
  p_paid       boolean default true,
  p_method     public.payment_method default null
) returns jsonb
language plpgsql security invoker set search_path = public as $$
declare
  v_client  uuid;
  v_package uuid;
  v_payment uuid;
  v_currency char(3);
begin
  select coalesce(p_currency, default_currency) into v_currency
    from public.trainers where id = p_trainer_id;

  insert into public.clients (trainer_id, full_name, phone)
  values (p_trainer_id, p_full_name, p_phone)
  returning id into v_client;

  if p_sessions is not null then
    insert into public.session_packages (trainer_id, client_id, name, sessions_total, price, currency)
    values (p_trainer_id, v_client, p_sessions || '-session pack', p_sessions, coalesce(p_price, 0), v_currency)
    returning id into v_package;
  end if;

  if p_price is not null and p_price > 0 then
    insert into public.payments (trainer_id, client_id, package_id, amount, currency, status, method, paid_at)
    values (p_trainer_id, v_client, v_package, p_price, v_currency,
            case when p_paid then 'paid'::public.payment_status else 'pending' end,
            p_method, case when p_paid then now() end)
    returning id into v_payment;
  end if;

  return jsonb_build_object('client_id', v_client, 'package_id', v_package, 'payment_id', v_payment);
end $$;

-- Is a slot free? Checks working hours, exceptions and existing bookings.
create or replace function public.is_slot_available(p_trainer_id uuid, p_starts_at timestamptz, p_ends_at timestamptz)
returns boolean language sql stable security invoker set search_path = public as $$
  with tz as (select timezone from public.trainers where id = p_trainer_id),
  local as (
    select (p_starts_at at time zone tz.timezone) as s, (p_ends_at at time zone tz.timezone) as e from tz
  )
  select
    -- inside working hours or an explicit extra-availability window
    (exists (select 1 from public.availability_rules r, local
              where r.trainer_id = p_trainer_id
                and r.weekday = extract(dow from local.s)
                and local.s::time >= r.start_time and local.e::time <= r.end_time
                and local.s::date = local.e::date)
     or exists (select 1 from public.availability_exceptions x
                 where x.trainer_id = p_trainer_id and x.is_available
                   and p_starts_at >= x.starts_at and p_ends_at <= x.ends_at))
    -- not blocked
    and not exists (select 1 from public.availability_exceptions x
                     where x.trainer_id = p_trainer_id and not x.is_available
                       and tstzrange(x.starts_at, x.ends_at) && tstzrange(p_starts_at, p_ends_at))
    -- not already booked
    and not exists (select 1 from public.bookings b
                     where b.trainer_id = p_trainer_id and b.status in ('scheduled','confirmed')
                       and tstzrange(b.starts_at, b.ends_at) && tstzrange(p_starts_at, p_ends_at));
$$;

-- Right-to-erasure: removes all DB rows for a client (cascades). Storage objects
-- under {trainer_id}/{client_id}/ must be deleted by the caller via the Storage API.
create or replace function public.purge_client(p_client_id uuid)
returns void language plpgsql security invoker set search_path = public as $$
begin
  delete from public.clients where id = p_client_id;
end $$;

-- =============================================================================
-- 10. Row-level security
-- =============================================================================

-- Client-portal helper: is the logged-in user this client?
create or replace function public.is_portal_client(p_client_id uuid)
returns boolean language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.clients
                  where id = p_client_id and auth_user_id = (select auth.uid()) and deleted_at is null);
$$;

alter table public.trainers enable row level security;
create policy trainer_self on public.trainers
  for all using (id = (select auth.uid())) with check (id = (select auth.uid()));

-- Trainer-owned tables: full access to own rows only
do $$
declare t text;
begin
  foreach t in array array[
    'clients','session_packages','payments','invoices','availability_rules',
    'availability_exceptions','booking_series','bookings','videos','video_analyses',
    'workout_plans','workout_plan_items','exercise_sets','body_measurements','goals',
    'trainer_notes','session_summaries','reports','reminders','whatsapp_messages','agent_actions'
  ] loop
    execute format('alter table public.%I enable row level security', t);
    execute format(
      'create policy trainer_owns on public.%I for all
         using (trainer_id = (select auth.uid()))
         with check (trainer_id = (select auth.uid()))', t);
  end loop;
end $$;

-- Client portal: read-only access to their own, client-appropriate data
create policy portal_read on public.clients           for select using (auth_user_id = (select auth.uid()));
create policy portal_read on public.bookings          for select using (public.is_portal_client(client_id));
create policy portal_read on public.session_packages  for select using (public.is_portal_client(client_id));
create policy portal_read on public.payments          for select using (public.is_portal_client(client_id));
create policy portal_read on public.invoices          for select using (public.is_portal_client(client_id));
create policy portal_read on public.exercise_sets     for select using (public.is_portal_client(client_id));
create policy portal_read on public.body_measurements for select using (public.is_portal_client(client_id));
create policy portal_read on public.goals             for select using (public.is_portal_client(client_id));
create policy portal_read on public.reports           for select using (public.is_portal_client(client_id));
create policy portal_read on public.session_summaries for select using (public.is_portal_client(client_id));
create policy portal_read on public.videos            for select using (public.is_portal_client(client_id));
create policy portal_read on public.workout_plans     for select
  using (public.is_portal_client(client_id) and status in ('approved','sent'));
create policy portal_read on public.workout_plan_items for select
  using (exists (select 1 from public.workout_plans p
                  where p.id = plan_id and public.is_portal_client(p.client_id)
                    and p.status in ('approved','sent')));
create policy portal_read on public.video_analyses    for select
  using (public.is_portal_client(client_id) and visible_to_client and reviewed_at is not null);
create policy portal_read on public.trainer_notes     for select
  using (public.is_portal_client(client_id) and visible_to_client);

-- Exercise catalogue: everyone signed in reads global rows; trainers manage their own
alter table public.exercises enable row level security;
create policy exercises_read on public.exercises for select
  using (trainer_id is null or trainer_id = (select auth.uid())
         or exists (select 1 from public.clients c
                     where c.auth_user_id = (select auth.uid()) and c.trainer_id = exercises.trainer_id));
create policy exercises_write on public.exercises for all
  using (trainer_id = (select auth.uid())) with check (trainer_id = (select auth.uid()));

alter table public.fx_rates enable row level security;
create policy fx_read on public.fx_rates for select to authenticated using (true);

-- =============================================================================
-- 11. Storage buckets (all private) + policies
--     Path layout: {trainer_id}/{client_id}/{file}
-- =============================================================================
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types) values
  ('client-videos', 'client-videos', false, 524288000,  -- 500 MB
     array['video/mp4','video/quicktime','video/3gpp','video/webm']),
  ('voice-notes',   'voice-notes',   false, 26214400,
     array['audio/ogg','audio/mpeg','audio/mp4','audio/aac','audio/amr','audio/webm']),
  ('client-images', 'client-images', false, 20971520,
     array['image/jpeg','image/png','image/webp','image/heic']),
  ('reports',       'reports',       false, 20971520, array['application/pdf']),
  ('invoices',      'invoices',      false, 10485760, array['application/pdf'])
on conflict (id) do nothing;

create policy storage_trainer_all on storage.objects for all to authenticated
  using (bucket_id in ('client-videos','voice-notes','client-images','reports','invoices')
         and (storage.foldername(name))[1] = (select auth.uid())::text)
  with check (bucket_id in ('client-videos','voice-notes','client-images','reports','invoices')
              and (storage.foldername(name))[1] = (select auth.uid())::text);

create policy storage_portal_read on storage.objects for select to authenticated
  using (bucket_id in ('client-videos','reports','invoices')
         and public.is_portal_client(((storage.foldername(name))[2])::uuid));

-- =============================================================================
-- 12. Seed: global exercise catalogue
-- =============================================================================
insert into public.exercises (name, category, aliases, primary_muscles) values
  ('Barbell Back Squat',  'Squats',   array['squat','back squat'],          array['quads','glutes']),
  ('Front Squat',         'Squats',   array['front squat'],                 array['quads','core']),
  ('Goblet Squat',        'Squats',   array['goblet'],                      array['quads','glutes']),
  ('Conventional Deadlift','Hinge',   array['deadlift','DL'],               array['hamstrings','glutes','back']),
  ('Romanian Deadlift',   'Hinge',    array['RDL'],                         array['hamstrings','glutes']),
  ('Barbell Bench Press', 'Press',    array['bench','bench press'],         array['chest','triceps']),
  ('Overhead Press',      'Press',    array['OHP','military press'],        array['shoulders','triceps']),
  ('Leg Press',           'Machine',  array['leg press'],                   array['quads','glutes']),
  ('Pull-up',             'Pull',     array['pullup','chin-up'],            array['lats','biceps']),
  ('Barbell Row',         'Pull',     array['bent over row','row'],         array['back','biceps']),
  ('Hip Thrust',          'Hinge',    array['glute bridge','hip thrust'],   array['glutes']),
  ('Walking Lunge',       'Lunge',    array['lunge','lunges'],              array['quads','glutes'])
on conflict do nothing;
