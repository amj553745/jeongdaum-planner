-- =====================================================================
-- 정다움 국어 학습 플래너 · 아침 기상 미션(사진 인증) 설정
-- 사용법: Supabase 대시보드 → SQL Editor → New query 에 이 파일 전체를 붙여넣고 [Run].
--         (Management API 로 실행해도 됩니다. 여러 번 실행해도 안전합니다)
--
-- 구성
--   1) Storage 버킷 `wakeup-missions` (public, 10MB, 이미지 5종)
--      + storage.objects RLS 정책 (기존 오답노트 버킷과 같은 오픈 구조)
--   2) public.wakeup_missions — 기상 미션 사진 1장 = 1행
--   3) captured_at / mission_date 를 서버(KST 기준)가 강제로 기록하는 트리거
--   4) 권한 + RLS (기존 앱과 같은 planner_open_access 정책)
--   5) 실시간(Realtime) 발행 등록
-- =====================================================================

-- 1) Storage 버킷 wakeup-missions ------------------------------------
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'wakeup-missions',
  'wakeup-missions',
  true,
  10485760,
  array['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif']
)
on conflict (id) do update
  set name = excluded.name,
      public = excluded.public,
      file_size_limit = excluded.file_size_limit,
      allowed_mime_types = excluded.allowed_mime_types;

grant select, insert, update, delete on storage.objects to anon, authenticated, service_role;

drop policy if exists "wakeup_missions_storage_select" on storage.objects;
create policy "wakeup_missions_storage_select" on storage.objects
  for select to anon, authenticated, service_role
  using (bucket_id = 'wakeup-missions');

drop policy if exists "wakeup_missions_storage_insert" on storage.objects;
create policy "wakeup_missions_storage_insert" on storage.objects
  for insert to anon, authenticated, service_role
  with check (bucket_id = 'wakeup-missions');

drop policy if exists "wakeup_missions_storage_update" on storage.objects;
create policy "wakeup_missions_storage_update" on storage.objects
  for update to anon, authenticated, service_role
  using (bucket_id = 'wakeup-missions')
  with check (bucket_id = 'wakeup-missions');

drop policy if exists "wakeup_missions_storage_delete" on storage.objects;
create policy "wakeup_missions_storage_delete" on storage.objects
  for delete to anon, authenticated, service_role
  using (bucket_id = 'wakeup-missions');

-- 2) 테이블 wakeup_missions ------------------------------------------
create table if not exists public.wakeup_missions (
  id                 text primary key,                 -- 예: 'wm_...'
  student_id         text not null references public.students(id) on delete cascade,
  mission_date       date not null default ((now() at time zone 'Asia/Seoul')::date),
  image_url          text not null,                    -- 공개 버킷 public URL
  storage_path       text not null default '',         -- 예: '{student_id}/{mission_id}.jpg'
  captured_at        timestamptz not null default now(), -- 서버 기준 인증 시각 (기기 시계 조작 방지)
  client_captured_at timestamptz,                      -- 파일 lastModified 등 참고용 보조 기록 (NULL 허용)
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now()
);

create index if not exists wakeup_missions_student_idx
  on public.wakeup_missions (student_id, mission_date desc, captured_at desc);
create index if not exists wakeup_missions_date_idx
  on public.wakeup_missions (mission_date desc, captured_at desc);

-- captured_at · mission_date 는 클라이언트가 보낸 값과 무관하게 서버가 기록합니다.
-- (기기 시계를 돌려도 인증 시각·날짜가 바뀌지 않도록 방지)
create or replace function public.jd_wakeup_force_server_time()
returns trigger
language plpgsql
as $$
begin
  new.captured_at := now();
  new.mission_date := (now() at time zone 'Asia/Seoul')::date;
  return new;
end;
$$;

drop trigger if exists trg_wakeup_missions_server_time on public.wakeup_missions;
create trigger trg_wakeup_missions_server_time
  before insert on public.wakeup_missions
  for each row execute function public.jd_wakeup_force_server_time();

drop trigger if exists trg_wakeup_missions_updated_at on public.wakeup_missions;
create trigger trg_wakeup_missions_updated_at
  before update on public.wakeup_missions
  for each row execute function public.jd_set_updated_at();

-- 3) 권한 + RLS (기존 앱과 같은 anon/authenticated 오픈 정책) ----------
grant select, insert, update, delete on public.wakeup_missions to anon, authenticated, service_role;

alter table public.wakeup_missions enable row level security;

drop policy if exists "planner_open_access" on public.wakeup_missions;
create policy "planner_open_access" on public.wakeup_missions
  for all to anon, authenticated using (true) with check (true);

-- 4) 실시간(Realtime) 발행 + DELETE 이벤트에 전체 컬럼 포함 ----------
alter table public.wakeup_missions replica identity full;

do $$
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    begin
      if not exists (
        select 1 from pg_publication_tables
        where pubname = 'supabase_realtime'
          and schemaname = 'public'
          and tablename = 'wakeup_missions'
      ) then
        alter publication supabase_realtime add table public.wakeup_missions;
      end if;
    exception when duplicate_object then
      null;
    end;
  end if;
end $$;
