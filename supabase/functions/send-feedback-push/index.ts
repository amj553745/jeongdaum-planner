// 정다움 국어 학습 플래너 · 선생님 피드백 웹 푸시 발송 Edge Function
//
// 호출 경로: teacher_comments INSERT 트리거(public.jd_notify_teacher_comment)
//            또는 error_note_comments INSERT 트리거(public.jd_notify_error_note_comment,
//            payload.kind = 'error_note')
//            → POST /functions/v1/send-feedback-push  (헤더 x-push-secret)
//
// 필요한 시크릿(Project Settings → Edge Functions → Secrets)
//   VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY, VAPID_SUBJECT, PUSH_WEBHOOK_SECRET
//   (SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY 는 Supabase 가 자동으로 주입)
//
// 이 함수는 JWT 검증 없이(verify_jwt=false) 배포하되, x-push-secret 으로 호출 주체를 확인합니다.
import webpush from "npm:web-push@3.6.7";

const APP_URL = "https://amj553745.github.io/jeongdaum-planner/";
const DEFAULT_TITLE = "안민정 선생님 피드백";
const ERROR_NOTE_TITLE_SUFFIX = " 오답노트 피드백";
const MAX_BODY_LEN = 120;

function resolveSecretKey(): string {
  // 새 API 키 체계: SUPABASE_SECRET_KEYS = {"default":"sb_secret_..."}
  const multi = Deno.env.get("SUPABASE_SECRET_KEYS");
  if (multi) {
    try {
      const parsed = JSON.parse(multi) as Record<string, string>;
      const key = parsed?.default ?? Object.values(parsed ?? {})[0];
      if (key) return String(key);
    } catch {
      // ignore and fall through to legacy variables
    }
  }
  return Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ??
    Deno.env.get("SUPABASE_SECRET_KEY") ?? Deno.env.get("SB_SECRET_KEY") ?? "";
}

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SERVICE_KEY = resolveSecretKey();
const VAPID_PUBLIC_KEY = Deno.env.get("VAPID_PUBLIC_KEY") ?? "";
const VAPID_PRIVATE_KEY = Deno.env.get("VAPID_PRIVATE_KEY") ?? "";
const VAPID_SUBJECT = Deno.env.get("VAPID_SUBJECT") ?? "mailto:lovemj_2002@naver.com";
const PUSH_WEBHOOK_SECRET = Deno.env.get("PUSH_WEBHOOK_SECRET") ?? "";

type PushSubscriptionRow = {
  id: string;
  student_id: string;
  endpoint: string;
  p256dh: string;
  auth: string;
};

type WebhookPayload = {
  comment_id?: string;
  note_id?: string;
  student_id?: string;
  author?: string;
  body?: string;
  kind?: string;
};

function json(status: number, body: Record<string, unknown>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
}

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function summarizeComment(text: string): string {
  const clean = String(text ?? "").replace(/\s+/g, " ").trim();
  if (!clean) return "새 피드백이 등록되었어요. 앱에서 확인해 보세요.";
  if (clean.length <= MAX_BODY_LEN) return clean;
  return clean.slice(0, MAX_BODY_LEN - 1) + "…";
}

function feedbackTitle(author: string): string {
  const name = (author || "").trim() || "안민정 선생님";
  if (name.endsWith("선생님")) return name + " 피드백";
  return name + " 선생님 피드백";
}

function errorNoteFeedbackTitle(author: string): string {
  const name = (author || "").trim() || "안민정 선생님";
  if (name.endsWith("선생님")) return name + ERROR_NOTE_TITLE_SUFFIX;
  return name + " 선생님" + ERROR_NOTE_TITLE_SUFFIX;
}

function restHeaders(): Record<string, string> {
  const headers: Record<string, string> = {
    apikey: SERVICE_KEY,
    "Content-Type": "application/json",
  };
  // 새 sb_secret_ 키는 apikey 헤더로만 보냅니다. (Bearer 로 보내면 JWT 파서가 거부)
  if (!SERVICE_KEY.startsWith("sb_secret_")) {
    headers.Authorization = "Bearer " + SERVICE_KEY;
  }
  return headers;
}

async function deleteSubscription(endpoint: string): Promise<void> {
  try {
    await fetch(
      `${SUPABASE_URL}/rest/v1/push_subscriptions?endpoint=eq.${encodeURIComponent(endpoint)}`,
      { method: "DELETE", headers: { ...restHeaders(), Prefer: "return=minimal" } },
    );
  } catch (e) {
    console.error("failed to delete expired subscription", (e as Error)?.message);
  }
}

Deno.serve(async (req: Request): Promise<Response> => {
  if (req.method === "OPTIONS") return new Response("ok", { status: 204 });
  if (req.method !== "POST") return json(405, { error: "method_not_allowed" });

  const provided = req.headers.get("x-push-secret") ?? "";
  if (!PUSH_WEBHOOK_SECRET || !timingSafeEqual(provided, PUSH_WEBHOOK_SECRET)) {
    return json(401, { error: "unauthorized" });
  }

  let payload: WebhookPayload;
  try {
    payload = await req.json();
  } catch {
    return json(400, { error: "invalid_json" });
  }

  const studentId = String(payload.student_id ?? "").trim();
  const bodyText = String(payload.body ?? "").trim();
  if (!studentId || !bodyText) {
    return json(200, { ok: true, sent: 0, removed: 0, failed: 0, total: 0, skipped: true });
  }

  if (!SUPABASE_URL || !SERVICE_KEY) return json(500, { error: "supabase_env_missing" });
  if (!VAPID_PUBLIC_KEY || !VAPID_PRIVATE_KEY) return json(500, { error: "vapid_not_configured" });

  try {
    webpush.setVapidDetails(VAPID_SUBJECT, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY);
  } catch (e) {
    console.error("setVapidDetails failed", (e as Error)?.message);
    return json(500, { error: "vapid_invalid" });
  }

  const listUrl = `${SUPABASE_URL}/rest/v1/push_subscriptions` +
    `?select=id,student_id,endpoint,p256dh,auth&student_id=eq.${encodeURIComponent(studentId)}`;
  let subs: PushSubscriptionRow[] = [];
  try {
    const listRes = await fetch(listUrl, { headers: restHeaders() });
    if (!listRes.ok) {
      console.error("subscription lookup failed", listRes.status);
      return json(502, { error: "subscription_lookup_failed", status: listRes.status });
    }
    const data = await listRes.json();
    subs = Array.isArray(data) ? data : [];
  } catch (e) {
    console.error("subscription lookup error", (e as Error)?.message);
    return json(502, { error: "subscription_lookup_failed" });
  }

  if (subs.length === 0) {
    return json(200, { ok: true, sent: 0, removed: 0, failed: 0, total: 0 });
  }

  // 오답노트 댓글(kind = 'error_note')은 제목·태그를 구분하고, 기존 teacher_comments 알림은 그대로 유지합니다.
  const isErrorNote = String(payload.kind ?? "") === "error_note";
  const notification = {
    title: isErrorNote
      ? errorNoteFeedbackTitle(String(payload.author ?? ""))
      : feedbackTitle(String(payload.author ?? "")),
    body: summarizeComment(bodyText),
    url: APP_URL,
    tag: (isErrorNote ? "jd-error-note-" : "jd-feedback-") + studentId,
    comment_id: String(payload.comment_id ?? ""),
    ...(isErrorNote ? { note_id: String(payload.note_id ?? "") } : {}),
  };
  const notificationText = JSON.stringify(notification);

  let sent = 0;
  let removed = 0;
  let failed = 0;
  const errorStatuses: number[] = [];

  for (const row of subs) {
    const subscription = {
      endpoint: row.endpoint,
      keys: { p256dh: row.p256dh, auth: row.auth },
    };
    try {
      await webpush.sendNotification(subscription, notificationText, {
        TTL: 60 * 60 * 24,
        urgency: "high",
      });
      sent += 1;
    } catch (err) {
      const status = Number((err as { statusCode?: number })?.statusCode ?? 0);
      if (status === 404 || status === 410) {
        // 기기에서 구독이 만료·해지된 경우: 다음 발송 때 다시 시도하지 않도록 정리
        await deleteSubscription(row.endpoint);
        removed += 1;
      } else {
        failed += 1;
        if (errorStatuses.length < 5) errorStatuses.push(status);
        console.error("push send failed", status, (err as Error)?.message);
      }
    }
  }

  return json(200, {
    ok: true,
    sent,
    removed,
    failed,
    total: subs.length,
    ...(failed > 0 ? { error_statuses: errorStatuses } : {}),
  });
});
