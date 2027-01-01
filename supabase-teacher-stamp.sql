-- =====================================================================
-- 정다움 국어 학습 플래너 · 선생님 확인 스티커(도장)
-- 사용법: Supabase 대시보드 → SQL Editor → New query 에 이 파일 전체를 붙여넣고 [Run].
--         (Management API 로 실행해도 됩니다. 여러 번 실행해도 안전합니다)
--
-- 구성
--   1) public.tasks / public.wakeup_missions 에
--      teacher_checked boolean not null default false,
--      teacher_checked_at timestamptz 컬럼 추가
--   2) 기존 권한 + RLS(planner_open_access) 확인 (없을 때만 다시 만듦)
--   3) replica identity full + supabase_realtime 발행 확인
--      (두 설정 모두 테이블의 새 컬럼을 포함하므로 따로 컬럼을 나열하지 않습니다)
--
-- 기존 데이터는 건드리지 않습니다. 새 컬럼의 기본값은 false / NULL 이라
-- 이미 있던 tasks · wakeup_missions 행은 모두 '확인 전' 상태가 됩니다.
-- =====================================================================

-- 1) 컬럼 추가 (여러 번 실행해도 안전) --------------------------------
alter table public.tasks
  add column if not exists teacher_checked boolean not null default false,
  add column if not exists teacher_checked_at timestamptz;

alter table public.wakeup_missions
  add column if not exists teacher_checked boolean not null default false,
  add column if not exists teacher_checked_at timestamptz;

comment on column public.tasks.teacher_checked is '선생님이 확인 도장을 찍었는지 여부';
comment on column public.tasks.teacher_checked_at is '선생님이 확인 도장을 찍은 시각';
comment on column public.wakeup_missions.teacher_checked is '선생님이 확인 도장을 찍었는지 여부';
comment on column public.wakeup_missions.teacher_checked_at is '선생님이 확인 도장을 찍은 시각';

-- 2) 권한 + RLS 확인 (기존 planner_open_access 정책 유지) ------------
grant usage on schema public to anon, authenticated;
grant select, insert, update, delete on public.tasks           to anon, authenticated, service_role;
grant select, insert, update, delete on public.wakeup_missions to anon, authenticated, service_role;

alter table public.tasks           enable row level security;
alter table public.wakeup_missions enable row level security;

do $$
begin
  if not exists (
    select 1 from pg_policies
    where schemaname = 'public' and tablename = 'tasks' and policyname = 'planner_open_access'
  ) then
    execute 'create policy "planner_open_access" on public.tasks for all to anon, authenticated using (true) with check (true)';
  end if;
  if not exists (
    select 1 from pg_policies
    where schemaname = 'public' and tablename = 'wakeup_missions' and policyname = 'planner_open_access'
  ) then
    execute 'create policy "planner_open_access" on public.wakeup_missions for all to anon, authenticated using (true) with check (true)';
  end if;
end $$;

-- 3) 실시간(Realtime) 발행 + DELETE 이벤트에 전체 컬럼 포함 ----------
alter table public.tasks           replica identity full;
alter table public.wakeup_missions replica identity full;

do $$
declare
  t text;
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    foreach t in array array['tasks', 'wakeup_missions'] loop
      if not exists (
        select 1 from pg_publication_tables
        where pubname = 'supabase_realtime'
          and schemaname = 'public'
          and tablename = t
      ) then
        execute format('alter publication supabase_realtime add table public.%I', t);
      end if;
    end loop;
  end if;
end $$;
