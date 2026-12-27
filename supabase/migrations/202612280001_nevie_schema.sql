create extension if not exists pgcrypto;

create table if not exists public.movies (
  id uuid primary key default gen_random_uuid(),
  title text not null,
  description text not null default '',
  age_rating text not null default '0+' check (age_rating in ('0+','6+','12+','16+','18+')),
  kind text not null default 'movie' check (kind in ('movie','part','series')),
  collection text not null default '',
  season integer not null default 0 check (season >= 0),
  episode integer not null default 0 check (episode >= 0),
  video_key text,
  video_url text,
  poster_url text,
  created_at timestamptz not null default now()
);

create index if not exists movies_created_at_idx on public.movies (created_at desc);
create index if not exists movies_collection_idx on public.movies (collection);

alter table public.movies enable row level security;

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('nevie-videos', 'nevie-videos', true, 52428800, array['video/mp4','video/webm','video/quicktime','video/x-matroska'])
on conflict (id) do update set public = true;
