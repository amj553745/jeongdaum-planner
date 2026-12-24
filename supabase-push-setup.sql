-- =====================================================================
-- 정다움 국어 학습 플래너 · 선생님 피드백 웹 푸시 알림 설정
-- 사용법: Supabase 대시보드 → SQL Editor → New query 에 이 파일 전체를 붙여넣고 [Run].
--         커밋 전에 __PUSH_WEBHOOK_SECRET__ 자리를 실제 웹훅 시크릿으로 바꿔 실행하세요.
--         (시크릿 원문은 저장소·문서에 남기지 않습니다. 여러 번 실행해도 안전합니다)
--
-- 구성
--   1) pg_net 확장 (DB 트리거에서 Edge Function으로 HTTP 요청 전송)
--   2) public.push_subscriptions  — 학생 기기별 웹 푸시 구독 정보
--   3) public.jd_notify_teacher_comment() + AFTER INSERT 트리거
--      — teacher_comments 에 새 코멘트가 저장되면 Edge Function `send-feedback-push` 호출
-- =====================================================================

-- 0) 확장
create extension if not exists pg_net with schema extensions;

-- 1) 웹 푸시 구독 테이블
create table if not exists public.push_subscriptions (
  id         text primary key default gen_random_uuid()::text,
  student_id text not null references public.students(id) on delete cascade,
  endpoint   text not null unique,               -- 브라우저 푸시 서비스 엔드포인트 (기기·브라우저당 1개)
  p256dh     text not null,                      -- 구독 공개키
  auth       text not null,                      -- 구독 인증 시크릿
  user_agent text not null default '',           -- 어떤 기기/브라우저인지 참고용
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists push_subscriptions_student_idx on public.push_subscriptions (student_id);

drop trigger if exists trg_push_subscriptions_updated_at on public.push_subscriptions;
create trigger trg_push_subscriptions_updated_at
  before update on public.push_subscriptions
  for each row execute function public.jd_set_updated_at();

-- 2) 권한 + RLS (기존 앱과 같은 anon/authenticated 오픈 정책)
--    · service_role: Edge Function(send-feedback-push)이 구독 목록 조회·만료 구독 삭제를 할 때 사용
--      (service_role 은 RLS 를 우회하므로 별도 정책 없이 테이블 권한만 부여)
grant select, insert, update, delete on public.push_subscriptions to anon, authenticated, service_role;

alter table public.push_subscriptions enable row level security;

drop policy if exists "planner_open_access" on public.push_subscriptions;
create policy "planner_open_access" on public.push_subscriptions
  for all to anon, authenticated using (true) with check (true);

-- 3) 새 선생님 코멘트 → Edge Function 호출 트리거 함수
--    · body 가 비어 있거나 예시 시드 코멘트(c_seed_…)면 건너뜁니다.
--    · x-push-secret 헤더로 Edge Function 이 호출 주체를 확인합니다.
create or replace function public.jd_notify_teacher_comment()
returns trigger
language plpgsql
security definer
set search_path = public, extensions, pg_temp
as $$
declare
  v_url     text := 'https://zjdmmlfozirkisuwacaf.supabase.co/functions/v1/send-feedback-push';
  v_secret  text := '__PUSH_WEBHOOK_SECRET__';
begin
  if coalesce(trim(new.body), '') = '' then
    return new;
  end if;
  if new.id like 'c_seed_%' then
    return new;
  end if;

  -- pg_net 은 요청을 큐에 넣고 바로 돌아옵니다. 실패해도 코멘트 저장을 막지 않습니다.
  perform net.http_post(
    url := v_url,
    body := jsonb_build_object(
      'comment_id', new.id,
      'student_id', new.student_id,
      'author', coalesce(new.author, '안민정 선생님'),
      'body', new.body
    ),
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-push-secret', v_secret
    ),
    timeout_milliseconds := 5000
  );
  return new;
exception when others then
  raise warning 'jd_notify_teacher_comment failed: %', sqlerrm;
  return new;
end;
$$;

revoke all on function public.jd_notify_teacher_comment() from public, anon, authenticated;

drop trigger if exists trg_teacher_comments_push on public.teacher_comments;
create trigger trg_teacher_comments_push
  after insert on public.teacher_comments
  for each row execute function public.jd_notify_teacher_comment();
