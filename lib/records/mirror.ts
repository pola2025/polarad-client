/**
 * 「채널」(영업관리 기록) 수신함 병행 전송
 * - 슬랙으로 보낸 글·파일을 같은 내용으로 수신함에도 보낸다.
 * - 환경변수(RECORDS_INBOX_URL, RECORDS_INBOX_TOKEN)가 없으면 아무것도 하지 않는다.
 * - 어떤 경우에도 예외를 밖으로 던지지 않는다. 슬랙 발송과 응답을 막지 않는다.
 * - 안내서: F:\master_polarad\mobile-sales\docs\RECORDS_SENDER_GUIDE.md
 */

export type RecordsGroup = "startpackage" | "client";

export type MirrorFileInput = {
  name: string;
  bytes: Uint8Array;
};

export type MirrorGroup = { title: string; items: [string, string][] };

export type MirrorInput = {
  group: RecordsGroup;
  channelId: string;
  /** 슬랙 ts. 파일처럼 ts를 알 수 없으면 슬랙 파일 ID */
  ts: string;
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

/**
 * 수신함에 글(과 파일)을 보낸다. 실패해도 던지지 않는다.
 * 파일 하나가 실패하면 그 파일만 빼고 본문 끝에 「첨부 · 파일명」으로 남긴다.
 */
export async function mirrorToRecords(
  input: MirrorInput,
  options: { timeoutMs?: number } = {},
): Promise<void> {
  const base = process.env.RECORDS_INBOX_URL;
  const token = process.env.RECORDS_INBOX_TOKEN;
  if (!base || !token) return;
  try {
    const url = base.trim().replace(/\/+$/, "");
    const signal = AbortSignal.timeout(options.timeoutMs ?? BASE_TIMEOUT_MS);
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
        logFailure(`file ${res.status} ${await readErrorCode(res)}`);
        notes.push(`첨부 · ${file.name}`);
        continue;
      }
      const json = (await res.json()) as { fileId?: string };
      if (json.fileId) fileIds.push(json.fileId);
    }

    const text = [input.text ?? "", ...notes].filter(Boolean).join("\n");
    const channel = input.channelId;
    const payload: Record<string, unknown> = {
      sourceId: cut(`slack:${channel}:${input.ts}`, 120),
      project: {
        key: cut(`slack:${channel}`, 120),
        title: cut(input.projectTitle || channel, 120),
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
      payload.replyToSourceId = cut(`slack:${channel}:${input.replyToTs}`, 120);
    }

    const res = await fetch(`${url}/v1/messages`, {
      method: "POST",
      signal,
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (!res.ok)
      logFailure(`message ${res.status} ${await readErrorCode(res)}`);
  } catch (error) {
    logFailure(error);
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
 * resolveInput은 슬랙 응답 뒤 별도로 제목을 찾아야 할 때 쓴다.
 */
export async function mirrorInBackground(
  makeInput: () => MirrorInput | Promise<MirrorInput | null> | null,
): Promise<void> {
  if (!isMirrorEnabled()) return;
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
