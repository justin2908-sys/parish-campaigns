-- The raffle prize draw.
--  * raffle_draws        one per raffle: the prizes, whether the public page is shown, and (once locked) the frozen list of tickets with its fingerprint
--  * raffle_draw_picks   one per prize drawn: the public-number round that was named BEFORE it existed, then the winning ticket
--  * campaigns.draw_locked_at   ticket sales are closed from this moment
-- The database itself refuses to change or remove a result, or to change the list once a prize has been drawn.
-- Additive only: two new tables, one new column, two functions and their triggers.
alter table public.campaigns add column if not exists draw_locked_at timestamptz;

create table if not exists public.raffle_draws (
  campaign_id    uuid primary key references public.campaigns(id) on delete cascade,
  org_id         uuid not null references public.organizations(id),
  published      boolean not null default false,
  prizes         jsonb not null default '[]'::jsonb,   -- amounts in the order they are drawn (smallest first)
  locked_at      timestamptz,
  locked_by      uuid,
  entries        jsonb,        -- ticket numbers in the draw, sorted
  entry_payments jsonb,        -- ticket number -> payment id, so the office can find the winner
  fingerprint    text,
  entry_count    integer,
  log            jsonb not null default '[]'::jsonb,
  created_at     timestamptz not null default now()
);

create table if not exists public.raffle_draw_picks (
  id           uuid primary key default gen_random_uuid(),
  campaign_id  uuid not null references public.campaigns(id),
  k            integer not null,           -- 1 = the first prize drawn
  amount       numeric(10,2) not null,
  round        bigint not null,            -- the public-number round named when the button was pressed
  requested_at timestamptz not null default now(),
  requested_by uuid,
  ticket       text,
  randomness   text,
  payment_id   uuid,
  drawn_at     timestamptz,
  unique (campaign_id, k)
);

create or replace function public.raffle_pick_guard() returns trigger
language plpgsql set search_path = public as $$
begin
  if tg_op = 'DELETE' then raise exception 'A prize draw cannot be removed.'; end if;
  if old.ticket is not null then raise exception 'A drawn result cannot be changed.'; end if;
  if new.campaign_id <> old.campaign_id or new.k <> old.k or new.round <> old.round or new.amount <> old.amount or new.requested_at <> old.requested_at then
    raise exception 'The prize, its amount and its public-number round cannot be changed.';
  end if;
  return new;
end $$;
drop trigger if exists raffle_pick_guard on public.raffle_draw_picks;
create trigger raffle_pick_guard before update or delete on public.raffle_draw_picks
  for each row execute function public.raffle_pick_guard();

create or replace function public.raffle_draw_guard() returns trigger
language plpgsql set search_path = public as $$
begin
  if exists (select 1 from public.raffle_draw_picks p where p.campaign_id = old.campaign_id) then
    if tg_op = 'DELETE' then raise exception 'A raffle that has been drawn cannot be removed.'; end if;
    if new.entries is distinct from old.entries or new.fingerprint is distinct from old.fingerprint or new.prizes is distinct from old.prizes
       or new.locked_at is distinct from old.locked_at or new.entry_payments is distinct from old.entry_payments then
      raise exception 'The list and prizes cannot change once a prize has been drawn.';
    end if;
  end if;
  if tg_op = 'DELETE' then return old; end if;
  return new;
end $$;
drop trigger if exists raffle_draw_guard on public.raffle_draws;
create trigger raffle_draw_guard before update or delete on public.raffle_draws
  for each row execute function public.raffle_draw_guard();

alter table public.raffle_draws enable row level security;
alter table public.raffle_draw_picks enable row level security;
revoke all on public.raffle_draws, public.raffle_draw_picks from anon, authenticated;
grant select, insert, update, delete on public.raffle_draws to service_role;
grant select, insert, update on public.raffle_draw_picks to service_role;
revoke all on function public.raffle_pick_guard(), public.raffle_draw_guard() from public, anon, authenticated;
grant execute on function public.raffle_pick_guard(), public.raffle_draw_guard() to service_role;
