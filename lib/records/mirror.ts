/**
 * 「채널」(영업관리 기록) 수신함 병행 전송
 * - 슬랙으로 보낸 글·파일을 같은 내용으로 수신함에도 보낸다.
 * - 환경변수(RECORDS_INBOX_URL, RECORDS_INBOX_TOKEN)가 없으면 아무것도 하지 않는다.
 * - 어떤 경우에도 예외를 밖으로 던지지 않는다. 슬랙 발송과 응답을 막지 않는다.
 * - 슬랙 끄기: SLACK_DELIVERY_ENABLED=0 이면 슬랙 발송 없이 이 경로로만 보낸다(기본값은 켜짐).
 *   꺼진 상태에서는 전송 실패가 곧 알림 유실이라 재시도하고 텔레그램으로 알린다.
 * - 안내서: F:\master_polarad\mobile-sales\docs\RECORDS_SENDER_GUIDE.md
 */

import { createHash } from "node:crypto";

/** 이 서비스의 이름. 새 대상의 핸들·sourceId에 쓴다. */
const SERVICE = "client";

export type RecordsGroup = "startpackage" | "client";

export type MirrorFileInput = {
  name: string;
  bytes: Uint8Array;
};

export type MirrorGroup = { title: string; items: [string, string][] };

export type MirrorInput = {
  group: RecordsGroup;
  channelId: string;
  /** 슬랙 ts. 파일처럼 ts를 알 수 없으면 슬랙 파일 ID. 슬랙이 꺼졌거나 슬랙 채널이 아니면 비운다 */
  ts?: string;
  /** 슬랙 ts가 없을 때의 고유 이벤트 ID. 없으면 내용 해시와 10분 구간으로 만든다 */
  eventId?: string;
  /** 슬랙 없이 답글을 달 때 원글의 sourceId(nativeSourceId로 만든다) */
  replyToSourceId?: string;
  projectTitle: string;
  kind: string;
  title: string;
  text?: string;
  groups?: MirrorGroup[];
  alert?: boolean;
  replyToTs?: string;
  files?: MirrorFileInput[];
};

const BASE_TIMEOUT_MS = 5000;
const MAX_FILE_BYTES = 50 * 1024 * 1024;

/** 수신함 안내서 2-1의 허용 형식. 확장자에서 MIME을 정한다(확장자와 MIME 불일치 방지). */
const MIME_BY_EXT: Record<string, string> = {
  pdf: "application/pdf",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  heic: "image/heic",
  txt: "text/plain",
  ai: "application/illustrator",
  eps: "application/postscript",
  psd: "image/vnd.adobe.photoshop",
  zip: "application/zip",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  doc: "application/msword",
  xls: "application/vnd.ms-excel",
  ppt: "application/vnd.ms-powerpoint",
  hwp: "application/x-hwp",
  hwpx: "application/hwp+zip",
  mp4: "video/mp4",
  m4a: "audio/mp4",
  mp3: "audio/mpeg",
  wav: "audio/wav",
};

export function classifyFile(
  name: string,
  size: number,
): { ok: true; mime: string } | { ok: false; reason: string } {
  if (size > MAX_FILE_BYTES) return { ok: false, reason: "too_large" };
  if (size <= 0) return { ok: false, reason: "empty" };
  const dot = name.lastIndexOf(".");
  const ext = dot >= 0 ? name.slice(dot + 1).toLowerCase() : "";
  const mime = MIME_BY_EXT[ext];
  if (!mime) return { ok: false, reason: "blocked_type" };
  return { ok: true, mime };
}

const cut = (value: unknown, max: number): string =>
  String(value ?? "").slice(0, max);

/** 슬랙 mrkdwn을 수신함 화면용 평문으로 바꾼다(멘션 제거, 링크 풀어쓰기, 굵게 표시 제거). */
export function cleanMrkdwn(input: string): string {
  return String(input ?? "")
    .replace(/<@[A-Z0-9]+>/g, "")
    .replace(/<!(?:here|channel|everyone)[^>]*>/g, "")
    .replace(/<(https?:[^|>]+)\|([^>]+)>/g, "$2 ($1)")
    .replace(/<(https?:[^>]+)>/g, "$1")
    .replace(/\*([^*\n]+)\*/g, "$1")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

type SlackBlock = {
  type?: string;
  text?: { text?: string };
  fields?: { text?: string }[];
};

/** 슬랙 text·blocks를 수신함의 title·text·groups로 바꾼다. */
export function slackToRecordsContent(
  text: string,
  blocks?: unknown[],
): { title: string; text: string; groups: MirrorGroup[] } {
  const list = (Array.isArray(blocks) ? blocks : []) as SlackBlock[];
  const header = list.find((b) => b?.type === "header")?.text?.text;
  const sectionTexts = list
    .filter((b) => b?.type === "section" && b.text?.text)
    .map((b) => cleanMrkdwn(b.text!.text!))
    .filter(Boolean);

  const fallbackLines = cleanMrkdwn(text).split("\n");
  const title = cut(
    cleanMrkdwn(header ?? "") ||
      sectionTexts[0]?.split("\n")[0] ||
      fallbackLines[0] ||
      "알림",
    200,
  );

  const items: [string, string][] = [];
  for (const block of list) {
    if (block?.type !== "section" || !Array.isArray(block.fields)) continue;
    for (const field of block.fields) {
      const raw = String(field?.text ?? "");
      const match = raw.match(/^\*(.+?):?\*\n?([\s\S]*)$/);
      const label = match ? cleanMrkdwn(match[1]) : "내용";
      const value = match ? match[2].trim() : cleanMrkdwn(raw);
      if (value) items.push([cut(label, 80), cut(value, 4000)]);
    }
  }

  let body: string[];
  if (list.length > 0) {
    body = sectionTexts.filter(
      (t) => t !== title && t.split("\n")[0] !== title,
    );
  } else {
    body = [fallbackLines.slice(1).join("\n").trim()].filter(Boolean);
  }

  const groups: MirrorGroup[] = [];
  for (let i = 0; i < items.length && groups.length < 20; i += 60) {
    groups.push({ title: "내용", items: items.slice(i, i + 60) });
  }
  return { title, text: cut(body.join("\n\n"), 8000), groups };
}

// 같은 서버 프로세스 안에서 채널 생성 때 정한 한글 제목을 기억한다.
const titleCache = new Map<string, string>();

export function rememberProjectTitle(channelId: string, title: string) {
  if (channelId && title) titleCache.set(channelId, cut(title, 120));
}

export function recallProjectTitle(channelId: string): string | undefined {
  return titleCache.get(channelId);
}

/** 슬랙 발송 스위치. SLACK_DELIVERY_ENABLED 가 0·false·off·no 면 끈다. 없으면 켜짐. */
export function isSlackDeliveryEnabled(): boolean {
  const value = String(process.env.SLACK_DELIVERY_ENABLED ?? "")
    .trim()
    .toLowerCase();
  return !["0", "false", "off", "no"].includes(value);
}

/** 슬랙 채널 ID 모양(C·G·D로 시작). 아니면 「채널」 전용 핸들(client:...)이다. */
export function isSlackChannelId(value: string): boolean {
  return /^[CGD][A-Z0-9_]+$/.test(String(value ?? ""));
}

const hash16 = (value: string): string =>
  createHash("sha1").update(value).digest("hex").slice(0, 16);

/**
 * 슬랙 채널이 없는 새 대상의 핸들(client:<고유ID>). 같은 입력이면 항상 같은 값이고 DB의 채널 ID 칸에 그대로 저장된다.
 * id가 짧은 영숫자(userId 등)면 그대로, 아니면 해시를 쓴다.
 */
export function nativeChannelHandle(id: string): string {
  const raw = String(id ?? "").trim();
  return /^[A-Za-z0-9_-]{1,80}$/.test(raw)
    ? `${SERVICE}:${raw}`
    : `${SERVICE}:${hash16(raw.toLowerCase())}`;
}

/** project key: 슬랙 채널 ID는 slack:<ID>, 전용 핸들은 그 값 그대로 */
export function projectKeyFor(handle: string): string {
  return isSlackChannelId(handle) ? `slack:${handle}` : handle;
}

/** 슬랙 없이 쓰는 sourceId. 같은 이벤트면 항상 같은 값이다. */
export function nativeSourceId(handle: string, eventId: string): string {
  return cut(`${SERVICE}:${hash16(handle)}:${eventId}`, 120);
}

const CONTENT_BUCKET_MS = 10 * 60 * 1000;

function buildSourceId(input: MirrorInput, now: number): string {
  const channel = input.channelId;
  if (input.ts) return cut(`slack:${channel}:${input.ts}`, 120);
  if (input.eventId) return nativeSourceId(channel, input.eventId);
  const body = JSON.stringify([
    input.kind,
    input.title,
    input.text ?? "",
    input.groups ?? [],
  ]);
  // 같은 호출을 다시 보내면 같은 값, 같은 문구를 10분 뒤에 다시 보내면 새 글이 된다.
  return nativeSourceId(
    channel,
    `${hash16(body)}:${Math.floor(now / CONTENT_BUCKET_MS)}`,
  );
}

/** 파일의 고유 이벤트 ID: 같은 채널·제목·바이트면 같은 값(파일명의 시각은 영향 없음) */
export function fileEventId(title: string, bytes: Uint8Array): string {
  const digest = createHash("sha1").update(bytes).digest("hex").slice(0, 16);
  return `file:${hash16(title)}:${digest}`;
}

export function isMirrorEnabled(): boolean {
  return Boolean(
    process.env.RECORDS_INBOX_URL && process.env.RECORDS_INBOX_TOKEN,
  );
}

function logFailure(detail: unknown) {
  // 상태 코드와 오류 코드만 남긴다. 토큰·본문·개인정보 금지.
  console.error(
    "[records-mirror]",
    String((detail as Error)?.message ?? detail).slice(0, 120),
  );
}

async function readErrorCode(res: Response): Promise<string> {
  try {
    const body = (await res.json()) as { error?: unknown };
    return typeof body?.error === "string" ? body.error.slice(0, 40) : "";
  } catch {
    return "";
  }
}

const escapeHtml = (value: string) =>
  value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

const ALERT_COOLDOWN_MS = 10 * 60 * 1000;
let lastAlertAt = 0;

type AlertSender = (title: string, message: string) => Promise<unknown>;
let alertSender: AlertSender | null = null;

/** 알림 전송 함수를 바꾼다(시험용). 기본은 관리자 텔레그램. */
export function setRecordsAlertSender(sender: AlertSender | null) {
  alertSender = sender;
}

/** 슬랙이 꺼진 상태의 전송 실패·설정 누락을 관리자 텔레그램으로 알린다(본문·개인정보 제외). */
export async function alertRecordsFailure(
  reason: string,
  context: { projectKey?: string; kind?: string } = {},
  now: number = Date.now(),
): Promise<void> {
  try {
    if (now - lastAlertAt < ALERT_COOLDOWN_MS) return;
    lastAlertAt = now;
    const send: AlertSender =
      alertSender ??
      (await import("@polarad/lib/telegram/admin")).sendAdminAlert;
    const lines = [
      `사유: ${escapeHtml(reason.slice(0, 200))}`,
      context.projectKey ? `프로젝트: ${escapeHtml(context.projectKey)}` : "",
      context.kind ? `종류: ${escapeHtml(context.kind)}` : "",
      "슬랙 꺼짐 상태라 알림이 사라질 수 있습니다.",
    ].filter(Boolean);
    await send(
      "[polarad-client/records-mirror] 「채널」 전송 실패",
      lines.join("\n"),
    );
  } catch {
    // 알림 실패는 더 이상 보고할 곳이 없다.
  }
}

/** 알림 쿨다운 초기화(시험용) */
export function resetRecordsAlertCooldown() {
  lastAlertAt = 0;
}

type SendResult =
  { ok: true } | { ok: false; retryable: boolean; detail: string };

async function sendOnce(
  input: MirrorInput,
  base: string,
  token: string,
  timeoutMs: number,
  sourceId: string,
): Promise<SendResult> {
  try {
    const url = base.trim().replace(/\/+$/, "");
    const signal = AbortSignal.timeout(timeoutMs);
    const auth = { authorization: `Bearer ${token.trim()}` };

    const fileIds: string[] = [];
    const notes: string[] = [];
    for (const file of input.files ?? []) {
      const kind = classifyFile(file.name, file.bytes.byteLength);
      if (!kind.ok) {
        notes.push(`첨부 · ${file.name}`);
        continue;
      }
      if (fileIds.length >= 10) {
        notes.push(`첨부 · ${file.name}`);
        continue;
      }
      const res = await fetch(`${url}/v1/files`, {
        method: "POST",
        signal,
        headers: {
          ...auth,
          "content-type": kind.mime,
          "x-file-name": encodeURIComponent(file.name.slice(0, 200)),
        },
        body: file.bytes as unknown as BodyInit,
      });
      if (!res.ok) {
        const code = await readErrorCode(res);
        // 서버·빈도 제한 오류는 바깥 재시도에 맡기고, 형식·크기 거절은 그 파일만 뺀다.
        if (res.status >= 500 || res.status === 429) {
          return {
            ok: false,
            retryable: true,
            detail: `file ${res.status} ${code}`,
          };
        }
        logFailure(`file ${res.status} ${code}`);
        notes.push(`첨부 · ${file.name}`);
        continue;
      }
      const json = (await res.json()) as { fileId?: string };
      if (json.fileId) fileIds.push(json.fileId);
    }

    const text = [input.text ?? "", ...notes].filter(Boolean).join("\n");
    const payload: Record<string, unknown> = {
      sourceId,
      project: {
        key: cut(projectKeyFor(input.channelId), 120),
        title: cut(input.projectTitle || input.channelId, 120),
        group: input.group,
      },
      kind: cut(input.kind || "알림", 20),
      title: cut(input.title || "알림", 200),
      alert: Boolean(input.alert),
      fileIds,
    };
    if (text) payload.text = cut(text, 8000);
    if (input.groups?.length) payload.groups = input.groups.slice(0, 20);
    if (input.replyToTs) {
      payload.replyToSourceId = cut(
        `slack:${input.channelId}:${input.replyToTs}`,
        120,
      );
    } else if (input.replyToSourceId) {
      payload.replyToSourceId = cut(input.replyToSourceId, 120);
    }

    const res = await fetch(`${url}/v1/messages`, {
      method: "POST",
      signal,
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      const code = await readErrorCode(res);
      return {
        ok: false,
        retryable: res.status >= 500 || res.status === 429,
        detail: `message ${res.status} ${code}`,
      };
    }
    return { ok: true };
  } catch (error) {
    // 시간 초과·네트워크 오류는 다시 시도할 만하다.
    return {
      ok: false,
      retryable: true,
      detail: String((error as Error)?.message ?? error).slice(0, 120),
    };
  }
}

const RETRY_DELAYS_MS = [1000, 3000];

/**
 * 수신함에 글(과 파일)을 보낸다. 실패해도 던지지 않는다.
 * 파일 하나가 실패하면 그 파일만 빼고 본문 끝에 「첨부 · 파일명」으로 남긴다.
 * 슬랙이 켜져 있으면 한 번만 시도하고, 꺼져 있으면 3회 시도 뒤 텔레그램으로 알린다.
 * 같은 호출 안의 재시도는 같은 sourceId를 쓰므로 수신함에서 중복이 막힌다.
 */
export async function mirrorToRecords(
  input: MirrorInput,
  options: {
    timeoutMs?: number;
    now?: number;
    sleep?: (ms: number) => Promise<void>;
  } = {},
): Promise<boolean> {
  const base = process.env.RECORDS_INBOX_URL;
  const token = process.env.RECORDS_INBOX_TOKEN;
  const critical = !isSlackDeliveryEnabled();
  if (!base || !token) {
    if (critical) {
      logFailure("config missing");
      await alertRecordsFailure(
        "RECORDS_INBOX_URL·RECORDS_INBOX_TOKEN 미설정",
        { projectKey: projectKeyFor(input.channelId), kind: input.kind },
        options.now,
      );
    }
    return false;
  }
  try {
    const sourceId = buildSourceId(input, options.now ?? Date.now());
    const sleep =
      options.sleep ??
      ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    const attempts = critical ? RETRY_DELAYS_MS.length + 1 : 1;
    let last = "";
    for (let i = 0; i < attempts; i += 1) {
      const result = await sendOnce(
        input,
        base,
        token,
        options.timeoutMs ?? BASE_TIMEOUT_MS,
        sourceId,
      );
      if (result.ok) return true;
      last = result.detail;
      logFailure(last);
      if (!result.retryable || i === attempts - 1) break;
      await sleep(RETRY_DELAYS_MS[i]);
    }
    if (critical) {
      await alertRecordsFailure(
        last,
        { projectKey: projectKeyFor(input.channelId), kind: input.kind },
        options.now,
      );
    }
    return false;
  } catch (error) {
    logFailure(error);
    return false;
  }
}

type RequestContext = { waitUntil?: (promise: Promise<unknown>) => void };

function vercelWaitUntil(): RequestContext["waitUntil"] | undefined {
  try {
    const holder = (globalThis as Record<symbol, unknown>)[
      Symbol.for("@vercel/request-context")
    ] as { get?: () => RequestContext | undefined } | undefined;
    return holder?.get?.()?.waitUntil;
  } catch {
    return undefined;
  }
}

/**
 * 응답 뒤에도 끝까지 돌도록 Vercel waitUntil에 맡긴다(@vercel/functions와 같은 방식).
 * waitUntil이 없는 곳(스크립트·로컬)에서는 5초 제한으로 짧게 기다린다.
 * 슬랙이 꺼져 있으면 설정 누락도 알려야 하므로 환경변수가 없어도 진행한다.
 */
export async function mirrorInBackground(
  makeInput: () => MirrorInput | Promise<MirrorInput | null> | null,
): Promise<void> {
  const critical = !isSlackDeliveryEnabled();
  if (!isMirrorEnabled() && !critical) return;
  const waitUntil = vercelWaitUntil();
  const job = (async () => {
    try {
      const input = await makeInput();
      if (!input) return;
      const fileBytes = (input.files ?? []).reduce(
        (n, f) => n + f.bytes.byteLength,
        0,
      );
      const timeoutMs = waitUntil
        ? Math.min(
            60_000,
            BASE_TIMEOUT_MS + Math.ceil(fileBytes / (1024 * 1024)) * 2000,
          )
        : BASE_TIMEOUT_MS;
      await mirrorToRecords(input, { timeoutMs });
    } catch (error) {
      logFailure(error);
    }
  })();
  if (waitUntil) {
    try {
      waitUntil(job);
      return;
    } catch {
      // waitUntil 실패 시 아래에서 직접 기다린다.
    }
  }
  await job;
}
