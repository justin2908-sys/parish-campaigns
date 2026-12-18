-- Raffle draw: consolation prizes that are goods (a hamper, a bottle...), drawn after the cash prizes (2026-12-18).
--  * raffle_draws.extras   the names of the consolation prizes in the order they are drawn, for example ["Hamper","Hamper"]
-- Their picks use the same table as the cash prizes (k continues after the last cash prize, amount 0).
-- Additive only: one new column, and the existing guard now also protects the new column once a prize has been drawn.
alter table public.raffle_draws add column if not exists extras jsonb not null default '[]'::jsonb;

create or replace function public.raffle_draw_guard() returns trigger
language plpgsql set search_path = public as $$
begin
  if exists (select 1 from public.raffle_draw_picks p where p.campaign_id = old.campaign_id) then
    if tg_op = 'DELETE' then raise exception 'A raffle that has been drawn cannot be removed.'; end if;
    if new.entries is distinct from old.entries or new.fingerprint is distinct from old.fingerprint or new.prizes is distinct from old.prizes
       or new.extras is distinct from old.extras
       or new.locked_at is distinct from old.locked_at or new.entry_payments is distinct from old.entry_payments then
      raise exception 'The list and prizes cannot change once a prize has been drawn.';
    end if;
  end if;
  if tg_op = 'DELETE' then return old; end if;
  return new;
end $$;
revoke all on function public.raffle_draw_guard() from public, anon, authenticated;
grant execute on function public.raffle_draw_guard() to service_role;
