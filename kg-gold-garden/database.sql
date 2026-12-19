-- KG Gold Garden: the site's permanent storage (Supabase, free plan).
-- Run once in Supabase > SQL Editor. Safe to run again.
-- The table holds the whole site's saved data (bookings, codes, sign-ups,
-- gold rate, reminders). Only the server, using the SERVICE key, can touch it.

create table if not exists public.app_data (
  name text primary key,
  value jsonb not null,
  updated_at timestamptz not null default now()
);

-- every change keeps the previous version for 60 days, so a mistake can be undone
create table if not exists public.app_data_history (
  id bigint generated always as identity primary key,
  name text not null,
  value jsonb not null,
  saved_at timestamptz not null default now()
);
create index if not exists app_data_history_name_saved_idx on public.app_data_history (name, saved_at desc);

alter table public.app_data enable row level security;
alter table public.app_data_history enable row level security;

create or replace function public.app_data_touch() returns trigger
language plpgsql set search_path = public as $$
begin
  new.updated_at := now();
  if tg_op = 'UPDATE' then
    insert into public.app_data_history (name, value) values (old.name, old.value);
    delete from public.app_data_history
      where name = old.name and saved_at < now() - interval '60 days';
  end if;
  return new;
end $$;

drop trigger if exists app_data_touch on public.app_data;
create trigger app_data_touch before insert or update on public.app_data
  for each row execute function public.app_data_touch();

revoke all on public.app_data, public.app_data_history from anon, authenticated;
revoke all on function public.app_data_touch() from public, anon, authenticated;
