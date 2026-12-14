-- Diet / nutrition plans per client (created and sent from WhatsApp or the dashboard).
create table if not exists public.diet_plans (
  id              uuid primary key default gen_random_uuid(),
  trainer_id      uuid not null references public.trainers(id) on delete cascade,
  client_id       uuid not null references public.clients(id) on delete cascade,
  title           text not null,
  content         text not null,                      -- the plan, WhatsApp-formatted text
  status          public.plan_status not null default 'draft',
  generated_by_ai boolean not null default false,
  sent_at         timestamptz,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now()
);
create index if not exists diet_plans_client_idx on public.diet_plans (client_id, created_at desc);

drop trigger if exists diet_plans_updated_at on public.diet_plans;
create trigger diet_plans_updated_at before update on public.diet_plans
  for each row execute function public.set_updated_at();

alter table public.diet_plans enable row level security;
drop policy if exists trainer_owns on public.diet_plans;
create policy trainer_owns on public.diet_plans for all
  using (trainer_id = (select auth.uid()))
  with check (trainer_id = (select auth.uid()));
drop policy if exists portal_read on public.diet_plans;
create policy portal_read on public.diet_plans for select
  using (public.is_portal_client(client_id) and status in ('approved', 'sent'));
