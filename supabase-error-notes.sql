-- =====================================================================
-- 정다움 국어 학습 플래너 · 오답노트(사진 업로드) + 댓글 피드백 설정
-- 사용법: Supabase 대시보드 → SQL Editor → New query 에 이 파일 전체를 붙여넣고 [Run].
--         커밋 전에 __PUSH_WEBHOOK_SECRET__ 자리를 실제 웹훅 시크릿으로 바꿔 실행하세요.
--         (시크릿 원문은 저장소·문서에 남기지 않습니다. 여러 번 실행해도 안전합니다)
--
-- 구성
--   1) Storage 버킷 `error-notes` (public, 10MB, 이미지 5종)
--      + storage.objects RLS 정책 (기존 앱과 같은 anon/authenticated 오픈 구조)
--   2) public.error_notes         — 학생이 올린 오답노트 사진 1장 = 1행
--   3) public.error_note_comments — 오답노트 댓글 (선생님 피드백 / 학생 질문)
--   4) 실시간(Realtime) 발행 등록
--   5) error_note_comments INSERT → 선생님 댓글이면 send-feedback-push 호출
-- =====================================================================

-- 0) 확장
create extension if not exists pg_net with schema extensions;

-- 1) Storage 버킷 error-notes -----------------------------------------
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'error-notes',
  'error-notes',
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

drop policy if exists "error_notes_storage_select" on storage.objects;
create policy "error_notes_storage_select" on storage.objects
  for select to anon, authenticated, service_role
  using (bucket_id = 'error-notes');

drop policy if exists "error_notes_storage_insert" on storage.objects;
create policy "error_notes_storage_insert" on storage.objects
  for insert to anon, authenticated, service_role
  with check (bucket_id = 'error-notes');

drop policy if exists "error_notes_storage_update" on storage.objects;
create policy "error_notes_storage_update" on storage.objects
  for update to anon, authenticated, service_role
  using (bucket_id = 'error-notes')
  with check (bucket_id = 'error-notes');

drop policy if exists "error_notes_storage_delete" on storage.objects;
create policy "error_notes_storage_delete" on storage.objects
  for delete to anon, authenticated, service_role
  using (bucket_id = 'error-notes');

-- 2) 테이블 error_notes ----------------------------------------------
create table if not exists public.error_notes (
  id           text primary key,                 -- 예: 'en_...'
  student_id   text not null references public.students(id) on delete cascade,
  category     text not null default '독서',      -- 독서/문학/언매·문법/모의고사/기타
  memo         text not null default '',
  image_url    text not null,                    -- 공개 버킷 public URL
  storage_path text not null default '',         -- 예: '{student_id}/{note_id}.jpg'
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now()
);
create index if not exists error_notes_student_idx on public.error_notes (student_id, created_at desc);

-- 3) 테이블 error_note_comments --------------------------------------
create table if not exists public.error_note_comments (
  id         text primary key,                   -- 예: 'ec_...'
  note_id    text not null references public.error_notes(id) on delete cascade,
  student_id text not null references public.students(id) on delete cascade,
  author     text not null default '안민정 선생님',
  by_role    text not null default 'teacher' check (by_role in ('teacher', 'student')),
  body       text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists error_note_comments_note_idx on public.error_note_comments (note_id, created_at asc);
create index if not exists error_note_comments_student_idx on public.error_note_comments (student_id, created_at desc);

-- updated_at 트리거
drop trigger if exists trg_error_notes_updated_at on public.error_notes;
create trigger trg_error_notes_updated_at
  before update on public.error_notes
  for each row execute function public.jd_set_updated_at();

drop trigger if exists trg_error_note_comments_updated_at on public.error_note_comments;
create trigger trg_error_note_comments_updated_at
  before update on public.error_note_comments
  for each row execute function public.jd_set_updated_at();

-- 4) 권한 + RLS (기존 앱과 같은 anon/authenticated 오픈 정책) ----------
grant select, insert, update, delete on public.error_notes         to anon, authenticated, service_role;
grant select, insert, update, delete on public.error_note_comments to anon, authenticated, service_role;

alter table public.error_notes         enable row level security;
alter table public.error_note_comments enable row level security;

drop policy if exists "planner_open_access" on public.error_notes;
create policy "planner_open_access" on public.error_notes
  for all to anon, authenticated using (true) with check (true);

drop policy if exists "planner_open_access" on public.error_note_comments;
create policy "planner_open_access" on public.error_note_comments
  for all to anon, authenticated using (true) with check (true);

-- 5) 실시간(Realtime) 발행 + DELETE 이벤트에 전체 컬럼 포함 ----------
alter table public.error_notes         replica identity full;
alter table public.error_note_comments replica identity full;

do $$
declare
  t text;
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    foreach t in array array['error_notes', 'error_note_comments'] loop
      begin
        if not exists (
          select 1 from pg_publication_tables
          where pubname = 'supabase_realtime'
            and schemaname = 'public'
            and tablename = t
        ) then
          execute format('alter publication supabase_realtime add table public.%I', t);
        end if;
      exception when duplicate_object then
        null;
      end;
    end loop;
  end if;
end $$;

-- 6) 선생님 오답노트 댓글 → Edge Function(send-feedback-push) 호출 ----
--    · by_role = 'teacher' 이고 body 가 비어 있지 않을 때만 발송합니다.
--    · x-push-secret 헤더로 Edge Function 이 호출 주체를 확인합니다.
--    · kind = 'error_note' 로 보내 함수가 오답노트 피드백 제목을 쓰게 합니다.
create or replace function public.jd_notify_error_note_comment()
returns trigger
language plpgsql
security definer
set search_path = public, extensions, pg_temp
as $$
declare
  v_url     text := 'https://zjdmmlfozirkisuwacaf.supabase.co/functions/v1/send-feedback-push';
  v_secret  text := '__PUSH_WEBHOOK_SECRET__';
begin
  if new.by_role is distinct from 'teacher' then
    return new;
  end if;
  if coalesce(trim(new.body), '') = '' then
    return new;
  end if;
  if new.id like 'ec_seed_%' then
    return new;
  end if;

  -- pg_net 은 요청을 큐에 넣고 바로 돌아옵니다. 실패해도 댓글 저장을 막지 않습니다.
  perform net.http_post(
    url := v_url,
    body := jsonb_build_object(
      'comment_id', new.id,
      'note_id',    new.note_id,
      'student_id', new.student_id,
      'author',     coalesce(new.author, '안민정 선생님'),
      'body',       new.body,
      'kind',       'error_note'
    ),
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-push-secret', v_secret
    ),
    timeout_milliseconds := 5000
  );
  return new;
exception when others then
  raise warning 'jd_notify_error_note_comment failed: %', sqlerrm;
  return new;
end;
$$;

revoke all on function public.jd_notify_error_note_comment() from public, anon, authenticated;

drop trigger if exists trg_error_note_comments_push on public.error_note_comments;
create trigger trg_error_note_comments_push
  after insert on public.error_note_comments
  for each row execute function public.jd_notify_error_note_comment();
