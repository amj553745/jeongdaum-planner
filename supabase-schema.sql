-- =====================================================================
-- 정다움 국어 학습 플래너 · Supabase 스키마 / RLS / 실시간 / 예시 데이터
-- 사용법: Supabase 대시보드 → SQL Editor → New query 에 이 파일 전체를
--         붙여넣고 [Run] 한 번 누르면 됩니다. (여러 번 실행해도 안전합니다)
--
-- · 로그인/회원가입 없이 학원 링크에서 바로 쓰는 구조라서
--   anon + authenticated 역할에 public 테이블 읽기/쓰기를 열어 둡니다.
--   (링크와 publishable key를 아는 사람은 누구나 편집할 수 있으므로
--    개인정보·민감정보는 넣지 마세요.)
-- =====================================================================

-- 0) 확장
create extension if not exists pgcrypto;

-- 1) updated_at 자동 갱신 트리거 함수
create or replace function public.jd_set_updated_at()
returns trigger
language plpgsql
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

-- 2) 테이블
create table if not exists public.students (
  id          text primary key,                 -- 예: 's1'
  name        text not null,                    -- 학생 이름
  grade       text not null default '',         -- 학년 (예: '고2')
  code        text not null default '',         -- 4자리 코드 (예: '1024')
  sort_order  integer not null default 0,       -- 목록 정렬 순서
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);

create table if not exists public.tasks (
  id                text primary key,           -- 예: 't1' / 't_...'
  student_id        text not null references public.students(id) on delete cascade,
  day               date not null,              -- 학습 날짜 (예: 2026-12-16)
  cat               text not null default '인강', -- 분류: 인강/독서/문학/언매·문법/어휘/모의고사
  text              text not null,              -- 할 일 내용
  done              boolean not null default false,
  by_role           text not null default 'student' check (by_role in ('student', 'teacher')),
  edited_by_teacher boolean not null default false,
  sort_order        bigint not null default 0,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now()
);
create index if not exists tasks_student_idx on public.tasks (student_id);
create index if not exists tasks_day_idx on public.tasks (day);

create table if not exists public.vocab_items (
  id           text primary key,                -- 예: 's1_v1' / 'v_...'
  student_id   text not null references public.students(id) on delete cascade,
  cat          text not null default '독서어휘', -- 한자성어/고전어휘/독서어휘/문학개념 등
  word         text not null,
  hanja        text not null default '',
  hanja_detail text not null default '',
  meaning      text not null default '',
  example      text not null default '',
  mastered     boolean not null default false,
  wrong_count  integer not null default 0,
  sort_order   bigint not null default 0,       -- 반복 어휘장 노출 순서
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now()
);
create index if not exists vocab_items_student_idx on public.vocab_items (student_id, sort_order);

create table if not exists public.teacher_comments (
  id         text primary key,                  -- 예: 'c_...'
  student_id text not null references public.students(id) on delete cascade,
  author     text not null default '안민정 선생님',
  body       text not null default '',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists teacher_comments_student_idx on public.teacher_comments (student_id, created_at desc);

-- 3) updated_at 트리거
drop trigger if exists trg_students_updated_at on public.students;
create trigger trg_students_updated_at
  before update on public.students
  for each row execute function public.jd_set_updated_at();

drop trigger if exists trg_tasks_updated_at on public.tasks;
create trigger trg_tasks_updated_at
  before update on public.tasks
  for each row execute function public.jd_set_updated_at();

drop trigger if exists trg_vocab_items_updated_at on public.vocab_items;
create trigger trg_vocab_items_updated_at
  before update on public.vocab_items
  for each row execute function public.jd_set_updated_at();

drop trigger if exists trg_teacher_comments_updated_at on public.teacher_comments;
create trigger trg_teacher_comments_updated_at
  before update on public.teacher_comments
  for each row execute function public.jd_set_updated_at();

-- 4) 권한 (publishable key = anon 역할)
grant usage on schema public to anon, authenticated;
grant select, insert, update, delete on public.students        to anon, authenticated;
grant select, insert, update, delete on public.tasks           to anon, authenticated;
grant select, insert, update, delete on public.vocab_items     to anon, authenticated;
grant select, insert, update, delete on public.teacher_comments to anon, authenticated;

-- 5) RLS: 회원가입 없이 링크로 바로 사용 → anon/authenticated 전체 허용
alter table public.students         enable row level security;
alter table public.tasks            enable row level security;
alter table public.vocab_items      enable row level security;
alter table public.teacher_comments enable row level security;

drop policy if exists "planner_open_access" on public.students;
create policy "planner_open_access" on public.students
  for all to anon, authenticated using (true) with check (true);

drop policy if exists "planner_open_access" on public.tasks;
create policy "planner_open_access" on public.tasks
  for all to anon, authenticated using (true) with check (true);

drop policy if exists "planner_open_access" on public.vocab_items;
create policy "planner_open_access" on public.vocab_items
  for all to anon, authenticated using (true) with check (true);

drop policy if exists "planner_open_access" on public.teacher_comments;
create policy "planner_open_access" on public.teacher_comments
  for all to anon, authenticated using (true) with check (true);

-- 6) 실시간(Realtime) 발행 + DELETE 이벤트에 전체 컬럼 포함
alter table public.students         replica identity full;
alter table public.tasks            replica identity full;
alter table public.vocab_items      replica identity full;
alter table public.teacher_comments replica identity full;

do $$
declare
  t text;
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    foreach t in array array['students', 'tasks', 'vocab_items', 'teacher_comments'] loop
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

-- 7) 예시 데이터 시드 (이미 있는 행은 건드리지 않음)
insert into public.students (id, name, grade, code, sort_order) values
  ('s1', '김서연', '고2', '1024', 1),
  ('s2', '박지훈', '고3', '2048', 2),
  ('s3', '이수빈', '고1', '3091', 3)
on conflict (id) do nothing;

insert into public.tasks (id, student_id, day, cat, text, done, by_role, edited_by_teacher, sort_order, updated_at) values
  ('t1',  's1', '2026-12-14', '인강',      '현대시 개념완성 1강 수강',            true,  'student', false, 1,  '2026-12-14 19:10:00+09'),
  ('t2',  's1', '2026-12-15', '독서',      '인문 지문 2개 구조도 그리기',          true,  'student', false, 2,  '2026-12-15 20:05:00+09'),
  ('t3',  's1', '2026-12-16', '인강',      '현대시 개념완성 2강 수강',            true,  'student', false, 3,  '2026-12-16 10:15:00+09'),
  ('t4',  's1', '2026-12-16', '어휘',      '필수 한자성어 20개 암기',             false, 'teacher', false, 4,  '2026-12-16 09:00:00+09'),
  ('t5',  's1', '2026-12-17', '인강',      '현대시 개념완성 3강 수강',            false, 'student', false, 5,  '2026-12-16 09:00:00+09'),
  ('t6',  's1', '2026-12-18', '독서',      '과학·기술 지문 2개 풀기',             false, 'student', false, 6,  '2026-12-16 09:00:00+09'),
  ('t7',  's1', '2026-12-19', '모의고사',  '주간 복습 + 틀린 선지 정리',           false, 'teacher', false, 7,  '2026-12-16 09:00:00+09'),
  ('t8',  's2', '2026-12-14', '인강',      '독서 기출분석 3강 완강',              true,  'student', false, 8,  '2026-12-14 18:20:00+09'),
  ('t9',  's2', '2026-12-16', '인강',      '독서 기출분석 4강 완강',              true,  'student', false, 9,  '2026-12-16 11:05:00+09'),
  ('t10', 's2', '2026-12-16', '모의고사',  '26학년도 6평 오답 3문항 근거 적기',    false, 'student', true,  10, '2026-12-16 11:20:00+09'),
  ('t11', 's2', '2026-12-17', '언매·문법', '음운 변동 프린트 1회독',              false, 'student', false, 11, '2026-12-16 09:30:00+09'),
  ('t12', 's3', '2026-12-15', '문학',      '고전시가 필수 작품 2편 정리',          true,  'student', false, 12, '2026-12-15 17:40:00+09'),
  ('t13', 's3', '2026-12-16', '어휘',      '국어 필수 개념어 15개 체크',           true,  'student', false, 13, '2026-12-16 11:55:00+09'),
  ('t14', 's3', '2026-12-18', '문학',      '현대소설 서술상 특징 정리',            false, 'student', false, 14, '2026-12-16 10:00:00+09')
on conflict (id) do nothing;

insert into public.vocab_items (id, student_id, cat, word, hanja, hanja_detail, meaning, example, mastered, wrong_count, sort_order) values
  ('s1_v1', 's1', '고전어휘', '괴괴하다', '',       '',                                    '쓸쓸할 정도로 아주 조용하다',                         '밤이 깊어 사방이 괴괴하였다.',                       false, 1, 1),
  ('s1_v2', 's1', '한자성어', '아전인수', '我田引水', '我 나 아 · 田 밭 전 · 引 끌 인 · 水 물 수',  '자기 논에 물 대기. 자기에게만 이롭게 함',           '그의 주장은 지나친 아전인수격 해석이다.',             true,  0, 2),
  ('s1_v3', 's1', '독서어휘', '귀추',     '歸趨',    '歸 돌아갈 귀 · 趨 나아갈 추',              '일이 돌아가는 형편이나 결말',                        '논의의 귀추가 주목된다.',                            false, 2, 3),
  ('s1_v4', 's1', '문학개념', '선경후정', '先景後情', '先 먼저 선 · 景 볕 경 · 後 뒤 후 · 情 뜻 정', '먼저 경치를 묘사하고 뒤에 정서를 드러내는 방식',     '강호 시조에서 자주 쓰이는 시상 전개 방식이다.',       false, 0, 4),
  ('s1_v5', 's1', '독서어휘', '인과',     '因果',    '因 인할 인 · 果 열매 과',                  '원인과 결과',                                      '현상의 인과 관계를 정확히 파악해야 한다.',           true,  0, 5),
  ('s2_v1', 's2', '고전어휘', '괴괴하다', '',       '',                                    '쓸쓸할 정도로 아주 조용하다',                         '밤이 깊어 사방이 괴괴하였다.',                       false, 1, 1),
  ('s2_v2', 's2', '한자성어', '아전인수', '我田引水', '我 나 아 · 田 밭 전 · 引 끌 인 · 水 물 수',  '자기 논에 물 대기. 자기에게만 이롭게 함',           '그의 주장은 지나친 아전인수격 해석이다.',             true,  0, 2),
  ('s2_v3', 's2', '독서어휘', '귀추',     '歸趨',    '歸 돌아갈 귀 · 趨 나아갈 추',              '일이 돌아가는 형편이나 결말',                        '논의의 귀추가 주목된다.',                            false, 2, 3),
  ('s2_v4', 's2', '문학개념', '선경후정', '先景後情', '先 먼저 선 · 景 볕 경 · 後 뒤 후 · 情 뜻 정', '먼저 경치를 묘사하고 뒤에 정서를 드러내는 방식',     '강호 시조에서 자주 쓰이는 시상 전개 방식이다.',       false, 0, 4),
  ('s2_v5', 's2', '독서어휘', '인과',     '因果',    '因 인할 인 · 果 열매 과',                  '원인과 결과',                                      '현상의 인과 관계를 정확히 파악해야 한다.',           true,  0, 5),
  ('s3_v1', 's3', '고전어휘', '괴괴하다', '',       '',                                    '쓸쓸할 정도로 아주 조용하다',                         '밤이 깊어 사방이 괴괴하였다.',                       false, 1, 1),
  ('s3_v2', 's3', '한자성어', '아전인수', '我田引水', '我 나 아 · 田 밭 전 · 引 끌 인 · 水 물 수',  '자기 논에 물 대기. 자기에게만 이롭게 함',           '그의 주장은 지나친 아전인수격 해석이다.',             true,  0, 2),
  ('s3_v3', 's3', '독서어휘', '귀추',     '歸趨',    '歸 돌아갈 귀 · 趨 나아갈 추',              '일이 돌아가는 형편이나 결말',                        '논의의 귀추가 주목된다.',                            false, 2, 3),
  ('s3_v4', 's3', '문학개념', '선경후정', '先景後情', '先 먼저 선 · 景 볕 경 · 後 뒤 후 · 情 뜻 정', '먼저 경치를 묘사하고 뒤에 정서를 드러내는 방식',     '강호 시조에서 자주 쓰이는 시상 전개 방식이다.',       false, 0, 4),
  ('s3_v5', 's3', '독서어휘', '인과',     '因果',    '因 인할 인 · 果 열매 과',                  '원인과 결과',                                      '현상의 인과 관계를 정확히 파악해야 한다.',           true,  0, 5)
on conflict (id) do nothing;

insert into public.teacher_comments (id, student_id, author, body) values
  ('c_seed_s1', 's1', '안민정 선생님', '수·목에 인강 밀리지 않게 챙기고, 금요일 비문학 오답 꼭 확인하자!'),
  ('c_seed_s2', 's2', '안민정 선생님', '인강 밀리지 않게 하루 1강씩만 꾸준히 가자.'),
  ('c_seed_s3', 's3', '안민정 선생님', '잘하고 있어요! 주말에 고전시가 어휘 한 번 훑어보자.')
on conflict (id) do nothing;
