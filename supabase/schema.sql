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

-- Приватный бакет для питч-деков и скриншотов.
insert into storage.buckets (id, name, public) values ('residency-files', 'residency-files', false)
on conflict (id) do nothing;
