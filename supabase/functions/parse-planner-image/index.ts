// 정다움 국어 학습 플래너 · 플래너 사진/캡처 자동 인식 Edge Function
//
// 호출: POST /functions/v1/parse-planner-image  (verify_jwt=false)
// 입력 JSON: { imageBase64: string, mimeType: string, todayKst?: string, weekDates?: string[], categories?: string[] }
// 출력 JSON: { ok: true, items: [{ day, cat, text, done }], note: string, model: string }
// 오류 JSON: { ok: false, error: string, message: string }  (400 / 413 / 429 / 502)
//
// 필요한 시크릿: GEMINI_API_KEY (Supabase Project Settings → Edge Functions → Secrets)
// 모델: gemini-flash-lite-latest (응답 modelVersion 예: gemini-3.5-flash-lite)
//   무료 티어에서 이미지 입력(vision)과 responseMimeType: application/json 을 지원하는 Flash-Lite 계열.
//   메인 Flash(gemini-3.5-flash)는 무료 티어에서 응답이 17~67초로 길어 모바일 미니앱 요청 한도(10초)를
//   넘기므로, 짧은 시간에 응답하는 Flash-Lite를 먼저 쓰고 실패하면 gemini-3.1-flash-lite로 넘어갑니다.

const GEMINI_API_KEY = Deno.env.get("GEMINI_API_KEY") ?? "";
const GEMINI_BASE = "https://generativelanguage.googleapis.com/v1beta/models";

const PRIMARY_MODEL = "gemini-flash-lite-latest";
const FALLBACK_MODEL = "gemini-3.1-flash-lite";

// 미니앱 백엔드 요청 한도(10초) 안에 답하기 위한 전체 예산.
const TOTAL_BUDGET_MS = 8500;
const PRIMARY_TIMEOUT_MS = 6000;

const DEFAULT_CATEGORIES = ["인강", "독서", "문학", "언매·문법", "어휘", "모의고사"];
const ALLOWED_MIME = new Set(["image/jpeg", "image/png", "image/webp"]);
const ALLOWED_ORIGINS = new Set(["https://amj553745.github.io"]);

const MAX_BASE64_CHARS = 6 * 1024 * 1024; // 약 4.5MB 이미지
const MAX_IMAGE_BYTES = 4.5 * 1024 * 1024;
const MAX_ITEMS = 60;
const MAX_TEXT_LEN = 80;
const MAX_NOTE_LEN = 300;

const WEEKDAY_KO = ["일", "월", "화", "수", "목", "금", "토"];

const SYSTEM_PROMPT =
  "너는 한국어 국어 학습 플래너 사진·캡처에서 학습 할 일을 정확하게 읽어 구조화하는 도우미다. " +
  "이미지에 실제로 보이는 글자만 근거로 판단하고, 보이지 않는 내용을 지어내지 않는다.";

// ── 공통 도우미 ────────────────────────────────────────────────────────────
function corsHeaders(origin: string | null): Record<string, string> {
  const h: Record<string, string> = {
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
  if (origin) h["Access-Control-Allow-Origin"] = origin;
  return h;
}

function isAllowedOrigin(origin: string | null): boolean {
  if (!origin) return true; // 서버 간 호출(미니앱 백엔드 등)은 Origin 헤더가 없습니다.
  if (ALLOWED_ORIGINS.has(origin)) return true;
  return /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
}

function jsonResponse(
  status: number,
  body: Record<string, unknown>,
  origin: string | null,
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...corsHeaders(isAllowedOrigin(origin) ? origin : null),
    },
  });
}

function fail(
  status: number,
  code: string,
  message: string,
  origin: string | null,
): Response {
  return jsonResponse(status, { ok: false, error: code, message }, origin);
}

function kstTodayKey(): string {
  const kst = new Date(Date.now() + 9 * 3600 * 1000);
  return kst.toISOString().slice(0, 10);
}

function isDateKey(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [y, m, d] = value.split("-").map(Number);
  if (y < 2000 || y > 2100 || m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function weekdayKoOf(key: string): string {
  const [y, m, d] = key.split("-").map(Number);
  return WEEKDAY_KO[new Date(Date.UTC(y, m - 1, d)).getUTCDay()];
}

function addDays(key: string, n: number): string {
  const [y, m, d] = key.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d) + n * 86400000);
  return dt.toISOString().slice(0, 10);
}

function mondayOf(key: string): string {
  const [y, m, d] = key.split("-").map(Number);
  const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  const diff = dow === 0 ? -6 : 1 - dow;
  return addDays(key, diff);
}

function sniffImageMime(bytes: Uint8Array): string {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (
    bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 &&
    bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a
  ) return "image/png";
  if (
    bytes.length >= 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
    bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
  ) return "image/webp";
  return "";
}

function decodeBase64ToBytes(b64: string): Uint8Array | null {
  try {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

// ── 모델 응답 정제 ─────────────────────────────────────────────────────────
const CATEGORY_ALIASES: Record<string, string> = {
  "인강": "인강",
  "강의": "인강",
  "인터넷강의": "인강",
  "인터넷 강의": "인강",
  "온라인 강의": "인강",
  "독서": "독서",
  "비문학": "독서",
  "독서지문": "독서",
  "문학": "문학",
  "언매·문법": "언매·문법",
  "언매": "언매·문법",
  "문법": "언매·문법",
  "언매/문법": "언매·문법",
  "언매 문법": "언매·문법",
  "언어와 매체": "언매·문법",
  "언어와매체": "언매·문법",
  "화법과 작문": "언매·문법",
  "화작": "언매·문법",
  "어휘": "어휘",
  "단어": "어휘",
  "한자성어": "어휘",
  "모의고사": "모의고사",
  "모의": "모의고사",
  "모고": "모의고사",
  "기출": "모의고사",
  "기출문제": "모의고사",
};

function normalizeCategory(raw: unknown, cats: string[]): string {
  const s = String(raw ?? "").normalize("NFC").replace(/\s+/g, " ").trim();
  if (cats.includes(s)) return s;
  const compact = s.replace(/\s+/g, "");
  const byCompact = CATEGORY_ALIASES[compact];
  if (byCompact && cats.includes(byCompact)) return byCompact;
  const mapped = CATEGORY_ALIASES[s];
  if (mapped && cats.includes(mapped)) return mapped;
  return cats.includes("독서") ? "독서" : cats[0];
}

function cleanTaskText(raw: unknown): string {
  let s = String(raw ?? "").normalize("NFC").replace(/\s+/g, " ").trim();
  // 앞쪽의 불릿·체크 표시 제거 (예: "✓ ", "□ ", "[V] ", "V ", "- ")
  s = s.replace(/^(?:[-•·*∙>]+|\[[ xX✓✔vV]?\]|[✓✔✅☑☐□☑◻◼]|(?:V|O|X)(?=\s))+\s*/, "");
  s = s.replace(/^[\s:：·\-]+/, "").trim();
  if (s.length > MAX_TEXT_LEN) s = s.slice(0, MAX_TEXT_LEN).trim();
  return s;
}

function coerceDone(raw: unknown): boolean {
  if (raw === true) return true;
  if (typeof raw === "string") {
    const s = raw.trim().toLowerCase();
    return s === "true" || s === "1" || s === "o" || s === "v" || s === "✓" || s === "✔" || s === "완료";
  }
  if (typeof raw === "number") return raw === 1;
  return false;
}

type PlannerItem = { day: string; cat: string; text: string; done: boolean };

function sanitizeItems(
  raw: unknown,
  todayKst: string,
  cats: string[],
): PlannerItem[] {
  const out: PlannerItem[] = [];
  const seen = new Set<string>();
  if (!Array.isArray(raw)) return out;
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const e = entry as Record<string, unknown>;
    const text = cleanTaskText(e.text);
    if (!text) continue;
    const day = isDateKey(e.day) ? e.day : todayKst;
    const cat = normalizeCategory(e.cat, cats);
    const done = coerceDone(e.done);
    const key = day + "|" + text;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ day, cat, text, done });
    if (out.length >= MAX_ITEMS) break;
  }
  return out;
}

function buildResponseSchema(cats: string[]) {
  return {
    type: "OBJECT",
    properties: {
      items: {
        type: "ARRAY",
        items: {
          type: "OBJECT",
          properties: {
            day: { type: "STRING" },
            cat: { type: "STRING", enum: cats },
            text: { type: "STRING" },
            done: { type: "BOOLEAN" },
          },
          required: ["day", "cat", "text", "done"],
          propertyOrdering: ["day", "cat", "text", "done"],
        },
      },
      note: { type: "STRING" },
    },
    required: ["items", "note"],
    propertyOrdering: ["items", "note"],
  };
}

function buildUserPrompt(
  todayKst: string,
  weekDates: string[],
  cats: string[],
): string {
  const weekLine = weekDates
    .map((d) => `${d}(${weekdayKoOf(d)})`)
    .join(", ");
  return [
    "아래 이미지는 학생의 국어 학습 플래너(종이 플래너 사진, 굿노트·노션·캘린더 캡처 등)다.",
    "이미지에 적힌 국어 학습 할 일 항목을 모두 추출해 정해진 JSON 스키마로만 답하라.",
    "",
    "규칙:",
    "1. items: 이미지에서 읽히는 학습 할 일마다 하나씩. 날짜·요일 머리글, 제목, 잡담, 시간표 숫자처럼 할 일이 아닌 글자는 넣지 않는다.",
    "2. day: \"YYYY-MM-DD\" 형식.",
    "   - 사진에 날짜가 적혀 있으면 그 날짜를 쓴다.",
    "   - 날짜 없이 요일만 있으면(예: 토, 토요일, 일요일) 아래 이번 주 날짜 목록에서 그 요일의 날짜를 고른다.",
    "   - 날짜와 요일을 전혀 알 수 없으면 todayKst를 쓴다.",
    "   - 오늘 날짜(todayKst): " + todayKst,
    "   - 이번 주 월요일~일요일 날짜: " + weekLine,
    "   - 이미지에 '다음 주'처럼 주차가 적혀 있고 날짜도 적혀 있으면 이미지의 날짜를 그대로 쓴다.",
    "3. cat: 다음 카테고리 중 가장 알맞은 것 하나를 목록에 적힌 글자 그대로 쓴다: " + cats.join(", ") + ".",
    "   - 인강: 인터넷 강의 수강·완강·복습",
    "   - 독서: 비문학·독서 지문 풀이, 기출 분석",
    "   - 문학: 문학 작품·개념 학습",
    "   - 언매·문법: 언어와 매체, 문법, 화법과 작문",
    "   - 어휘: 단어·한자성어·어휘 암기",
    "   - 모의고사: 모의고사·기출 시험 풀이와 오답 정리",
    "4. text: 할 일 내용만 간결하게 원문 표현 그대로 적는다(예: \"강민철 새기분 3강\", \"24년 6월 모의고사 오답 정리\"). 체크 표시·불릿·날짜·요일 표기는 빼고 80자 이내로 쓴다.",
    "5. done: 이미지에 완료 표시(체크 ✓, V, O, 취소선, 형광펜·색칠 완료 표시)가 분명히 보이면 true, 아니면 false. 빈 체크박스(□)는 false.",
    "6. note: 날짜를 추정했거나, 글자가 흐려 확실하지 않거나, 할 일이 아닌 내용을 뺐다면 그 사실을 한국어 한 줄로 적는다. 없으면 빈 문자열 \"\".",
    "7. 이미지에 국어 학습 할 일이 하나도 없으면 items를 빈 배열로 두고 note에 그 이유를 적는다.",
  ].join("\n");
}

type GeminiCallResult = {
  status: number;
  ok: boolean;
  data: Record<string, unknown> | null;
  text: string;
};

async function callGemini(
  model: string,
  body: Record<string, unknown>,
  timeoutMs: number,
): Promise<GeminiCallResult> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(`${GEMINI_BASE}/${model}:generateContent`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": GEMINI_API_KEY },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });
    const text = await res.text();
    let data: Record<string, unknown> | null = null;
    try {
      data = JSON.parse(text) as Record<string, unknown>;
    } catch {
      data = null;
    }
    return { status: res.status, ok: res.ok, data, text };
  } catch (e) {
    return { status: 0, ok: false, data: null, text: String((e as Error)?.name || e) };
  } finally {
    clearTimeout(timer);
  }
}

function extractModelText(data: Record<string, unknown> | null): { text: string; finish: string } {
  const cand = ((data?.candidates as unknown[]) || [])[0] as Record<string, unknown> | undefined;
  const content = (cand?.content as Record<string, unknown>) || {};
  const parts = (content.parts as Array<Record<string, unknown>>) || [];
  const text = parts.map((p) => (typeof p?.text === "string" ? p.text : "")).join("");
  const finish = String(cand?.finishReason ?? "");
  return { text, finish };
}

function parseModelJson(text: string): Record<string, unknown> | null {
  const cleaned = text.trim().replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/g, "").trim();
  try {
    const v = JSON.parse(cleaned);
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    const start = cleaned.indexOf("{");
    const end = cleaned.lastIndexOf("}");
    if (start >= 0 && end > start) {
      try {
        const v = JSON.parse(cleaned.slice(start, end + 1));
        return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
      } catch {
        return null;
      }
    }
    return null;
  }
}

// ── 메인 핸들러 ────────────────────────────────────────────────────────────
Deno.serve(async (req: Request): Promise<Response> => {
  const origin = req.headers.get("origin");
  if (req.method === "OPTIONS") {
    if (!isAllowedOrigin(origin)) return new Response("forbidden", { status: 403 });
    return new Response(null, { status: 204, headers: corsHeaders(origin) });
  }
  if (req.method !== "POST") {
    return jsonResponse(405, { ok: false, error: "method_not_allowed", message: "POST 요청만 지원합니다." }, origin);
  }
  if (!isAllowedOrigin(origin)) {
    return fail(403, "forbidden_origin", "허용되지 않은 출처의 요청입니다.", null);
  }
  if (!GEMINI_API_KEY) {
    return fail(500, "server_not_configured", "AI 인식 서버가 아직 설정되지 않았어요.", origin);
  }

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return fail(400, "invalid_json", "요청 형식이 올바르지 않습니다.", origin);
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return fail(400, "invalid_body", "요청 형식이 올바르지 않습니다.", origin);
  }
  const p = body as Record<string, unknown>;

  // 1) 이미지 데이터 검증
  let rawB64 = typeof p.imageBase64 === "string" ? p.imageBase64.trim() : "";
  let declaredMime = typeof p.mimeType === "string" ? p.mimeType.trim().toLowerCase() : "";
  if (!rawB64) {
    return fail(400, "missing_image", "사진 데이터가 필요합니다.", origin);
  }
  if (rawB64.startsWith("data:")) {
    const m = /^data:([^;,]+);base64,/i.exec(rawB64);
    if (!m) return fail(400, "invalid_image", "사진 데이터 형식이 올바르지 않습니다.", origin);
    if (!declaredMime) declaredMime = m[1].trim().toLowerCase();
    rawB64 = rawB64.slice(m[0].length);
  }
  rawB64 = rawB64.replace(/\s+/g, "");
  if (declaredMime === "image/jpg" || declaredMime === "image/pjpeg") declaredMime = "image/jpeg";
  if (declaredMime && !ALLOWED_MIME.has(declaredMime)) {
    if (declaredMime === "image/heic" || declaredMime === "image/heif") {
      return fail(400, "unsupported_mime", "HEIC 사진은 브라우저에서 JPG로 바꾸지 못했어요. JPG·PNG 사진으로 다시 시도해 주세요.", origin);
    }
    return fail(400, "unsupported_mime", "JPG·PNG·WEBP 사진만 인식할 수 있습니다.", origin);
  }
  if (rawB64.length > MAX_BASE64_CHARS) {
    return fail(413, "image_too_large", "사진이 너무 큽니다. 최대 4.5MB까지 인식할 수 있습니다.", origin);
  }
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(rawB64)) {
    return fail(400, "invalid_image", "사진 데이터 형식이 올바르지 않습니다.", origin);
  }
  const bytes = decodeBase64ToBytes(rawB64);
  if (!bytes || bytes.length === 0) {
    return fail(400, "invalid_image", "사진 데이터를 읽지 못했습니다.", origin);
  }
  if (bytes.length > MAX_IMAGE_BYTES) {
    return fail(413, "image_too_large", "사진이 너무 큽니다. 최대 4.5MB까지 인식할 수 있습니다.", origin);
  }
  const sniffed = sniffImageMime(bytes);
  if (!sniffed) {
    return fail(400, "invalid_image_type", "지원하지 않는 이미지 형식입니다. JPG·PNG·WEBP 사진을 보내 주세요.", origin);
  }

  // 2) 날짜·카테고리 파라미터 정리
  const todayKst = isDateKey(p.todayKst) ? p.todayKst : kstTodayKey();
  let weekDates: string[] = [];
  if (Array.isArray(p.weekDates)) {
    for (const d of p.weekDates) {
      if (isDateKey(d) && !weekDates.includes(d)) weekDates.push(d);
      if (weekDates.length >= 14) break;
    }
  }
  if (!weekDates.length) {
    const mon = mondayOf(todayKst);
    for (let i = 0; i < 7; i++) weekDates.push(addDays(mon, i));
  }
  let cats = DEFAULT_CATEGORIES.slice();
  if (Array.isArray(p.categories)) {
    const picked = p.categories
      .map((c) => String(c ?? "").normalize("NFC").trim())
      .filter((c) => DEFAULT_CATEGORIES.includes(c));
    if (picked.length) cats = Array.from(new Set(picked));
  }

  // 3) Gemini 호출 (짧은 예산 안에서 기본 모델 → 대체 모델)
  const prompt = buildUserPrompt(todayKst, weekDates, cats);
  const schema = buildResponseSchema(cats);
  const geminiPayload = {
    systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
    contents: [{
      role: "user",
      parts: [
        { text: prompt },
        { inline_data: { mime_type: sniffed, data: rawB64 } },
      ],
    }],
    generationConfig: {
      responseMimeType: "application/json",
      responseSchema: schema,
      temperature: 0.1,
      maxOutputTokens: 2048,
    },
  };

  const started = Date.now();
  const deadline = started + TOTAL_BUDGET_MS;
  const attempts: Array<{ model: string; timeout: number }> = [
    { model: PRIMARY_MODEL, timeout: PRIMARY_TIMEOUT_MS },
    { model: FALLBACK_MODEL, timeout: TOTAL_BUDGET_MS },
  ];

  let lastStatus = 0;
  let lastError = "";
  let success: { model: string; data: Record<string, unknown>; text: string; finish: string } | null = null;

  for (const attempt of attempts) {
    const remaining = deadline - Date.now();
    if (remaining < 700) break;
    const timeout = Math.max(700, Math.min(attempt.timeout, remaining));
    const result = await callGemini(attempt.model, geminiPayload, timeout);
    lastStatus = result.status;
    if (result.ok && result.data) {
      const { text, finish } = extractModelText(result.data);
      success = { model: attempt.model, data: result.data, text, finish };
      break;
    }
    const errObj = (result.data?.error as Record<string, unknown>) || {};
    lastError = `${result.status} ${String(errObj.status ?? errObj.message ?? result.text).slice(0, 200)}`;
    console.error("gemini call failed", attempt.model, lastError);
    // 429(모델별 무료 한도) · 404 · 5xx · 타임아웃은 다음 모델을 한 번 더 시도합니다.
  }

  if (!success) {
    if (lastStatus === 429) {
      return fail(429, "gemini_quota", "지금 AI 인식 사용량이 한도에 도달했어요. 1~2분 뒤 다시 시도해 주세요.", origin);
    }
    return fail(502, "gemini_unavailable", "AI 인식 서버가 지금 붐비거나 응답이 늦어요. 잠시 후 다시 시도해 주세요.", origin);
  }

  const parsed = parseModelJson(success.text);
  if (!parsed) {
    console.error("gemini response was not JSON", success.finish, success.text.slice(0, 200));
    return fail(
      502,
      "invalid_model_output",
      success.finish === "MAX_TOKENS"
        ? "사진에 내용이 너무 많아 모두 읽지 못했어요. 사진을 나눠서 다시 시도해 주세요."
        : "AI가 사진 내용을 정리하지 못했어요. 사진을 다시 찍거나 잠시 후 다시 시도해 주세요.",
      origin,
    );
  }

  const items = sanitizeItems(parsed.items, todayKst, cats);
  const note = typeof parsed.note === "string"
    ? parsed.note.normalize("NFC").replace(/\s+/g, " ").trim().slice(0, MAX_NOTE_LEN)
    : "";
  const modelVersion = typeof success.data.modelVersion === "string" ? success.data.modelVersion : "";

  return jsonResponse(200, {
    ok: true,
    items,
    note,
    model: modelVersion || success.model,
    elapsed_ms: Date.now() - started,
  }, origin);
});
