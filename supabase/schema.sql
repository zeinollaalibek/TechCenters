-- Таблица заявок на резидентство и подписок на запуск направлений.
-- Выполнить в Supabase SQL Editor. Доступ только через service key с сервера (RLS включён, политик для anon нет).
create table if not exists public.residency_applications (
  id uuid primary key,
  public_id text,
  created_at timestamptz not null default now(),
  kind text not null check (kind in ('application', 'waitlist')),
  direction text not null check (direction in ('medtech', 'gamedev', 'hardware', 'ai')),
  email text not null,
  applicant_name text,
  project_name text,
  payload jsonb not null default '{}'::jsonb,
  files jsonb not null default '[]'::jsonb,
  score smallint,            -- балл диагностики MedTech (0..31), заявителю не показывается
  score_breakdown jsonb,
  segment text,              -- Рассматриваем / Резерв / Нет
  status text not null default 'Новая заявка'
);
create index if not exists residency_applications_created_idx on public.residency_applications (created_at desc);
create index if not exists residency_applications_dir_idx on public.residency_applications (direction, kind);
alter table public.residency_applications enable row level security;

-- Приватный бакет для питч-деков и скриншотов. Лимиты дублируют проверки сервера: до 10 МБ, только PDF и картинки.
-- Браузер грузит файлы сюда по подписанным ссылкам из /api/upload, политик для anon нет.
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('residency-files', 'residency-files', false, 10485760, array['application/pdf', 'image/png', 'image/jpeg', 'image/webp'])
on conflict (id) do update set public = false, file_size_limit = excluded.file_size_limit, allowed_mime_types = excluded.allowed_mime_types;

-- Счётчики ограничения частоты для /api/chat и /api/apply. Ключ: название счётчика и хеш IP, сам IP не хранится.
create table if not exists public.rate_limits (
  key text not null,
  window_start timestamptz not null,
  hits integer not null default 0,
  primary key (key, window_start)
);
alter table public.rate_limits enable row level security;

create or replace function public.rate_limit_hit(p_key text, p_limit integer, p_window_seconds integer)
returns table (allowed boolean, retry_after integer)
language plpgsql
set search_path = ''
as $$
declare
  ws timestamptz := to_timestamp(floor(extract(epoch from now()) / p_window_seconds) * p_window_seconds);
  h integer;
begin
  insert into public.rate_limits as r (key, window_start, hits) values (p_key, ws, 1)
  on conflict (key, window_start) do update set hits = r.hits + 1
  returning r.hits into h;
  if random() < 0.01 then
    delete from public.rate_limits where window_start < now() - interval '1 day';
  end if;
  return query select h <= p_limit, greatest(1, ceil(extract(epoch from ws) + p_window_seconds - extract(epoch from now())))::integer;
end;
$$;
-- По умолчанию функцию может вызвать кто угодно, включая anon. Оставляем только service_role.
revoke execute on function public.rate_limit_hit(text, integer, integer) from public, anon, authenticated;
grant execute on function public.rate_limit_hit(text, integer, integer) to service_role;

-- Права на таблицы явно: в новых проектах Supabase они не выдаются автоматически.
-- Сервер (service_role) читает и пишет, anon и authenticated не получают ничего.
revoke all on public.residency_applications, public.rate_limits from anon, authenticated;
grant select, insert, update, delete on public.residency_applications, public.rate_limits to service_role;
