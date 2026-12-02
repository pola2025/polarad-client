/**
 * 실행: node --test lib/records/mirror.test.ts   (Node 22.18 이상, 타입 제거 실행)
 * 이 프로젝트에는 시험 도구가 없어 node:test를 쓴다.
 */
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";

type Mirror = {
  mirrorToRecords: (
    input: Record<string, unknown>,
    options?: { timeoutMs?: number },
  ) => Promise<void>;
  mirrorInBackground: (
    make: () => Record<string, unknown> | null,
  ) => Promise<void>;
  classifyFile: (name: string, size: number) => { ok: boolean; mime?: string };
  slackToRecordsContent: (
    text: string,
    blocks?: unknown[],
  ) => { title: string; text: string; groups: { items: string[][] }[] };
  rememberProjectTitle: (channelId: string, title: string) => void;
  recallProjectTitle: (channelId: string) => string | undefined;
};

const mirror = (await import(
  new URL("./mirror.ts", import.meta.url).href
)) as Mirror;

type Call = {
  url: string;
  init: { headers: Record<string, string>; body: unknown };
};
const realFetch = globalThis.fetch;
const realError = console.error;
let calls: Call[] = [];
let responses: (() => Response)[] = [];
let logged: string[] = [];

const json = (status: number, body: unknown) => () =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

const base = {
  group: "client",
  channelId: "C_CLIENT",
  ts: "1764650000.123456",
  projectTitle: "주식회사 폴라",
  kind: "알림",
  title: "제목",
};

describe("records mirror (client)", () => {
  beforeEach(() => {
    calls = [];
    responses = [];
    logged = [];
    delete process.env.RECORDS_INBOX_URL;
    delete process.env.RECORDS_INBOX_TOKEN;
    globalThis.fetch = (async (url: string, init: Call["init"]) => {
      calls.push({ url: String(url), init });
      const next = responses.shift();
      return next ? next() : json(202, { id: "m", duplicate: false })();
    }) as unknown as typeof fetch;
    console.error = (...args: unknown[]) => {
      logged.push(args.join(" "));
    };
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
    console.error = realError;
  });

  const enable = () => {
    process.env.RECORDS_INBOX_URL = "https://inbox.test";
    process.env.RECORDS_INBOX_TOKEN = "rib_secret";
  };

  it("does nothing without env vars", async () => {
    await mirror.mirrorInBackground(() => ({ ...base }));
    assert.equal(calls.length, 0);
  });

  it("posts slack-keyed message with Korean project title", async () => {
    enable();
    await mirror.mirrorToRecords({ ...base, kind: "자료 제출" });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "https://inbox.test/v1/messages");
    assert.equal(calls[0].init.headers.authorization, "Bearer rib_secret");
    const body = JSON.parse(String(calls[0].init.body));
    assert.equal(body.sourceId, "slack:C_CLIENT:1764650000.123456");
    assert.deepEqual(body.project, {
      key: "slack:C_CLIENT",
      title: "주식회사 폴라",
      group: "client",
    });
  });

  it("never throws and keeps tokens out of the log when the inbox fails", async () => {
    enable();
    responses.push(json(500, { error: "internal" }));
    await mirror.mirrorToRecords({ ...base });
    globalThis.fetch = (async () => {
      throw new Error("network down");
    }) as unknown as typeof fetch;
    await mirror.mirrorToRecords({ ...base });
    assert.ok(logged.every((line) => line.startsWith("[records-mirror]")));
    assert.ok(logged.length >= 2);
    assert.ok(!logged.join("\n").includes("rib_secret"));
  });

  it("uploads original bytes first and attaches fileIds", async () => {
    enable();
    responses.push(
      json(201, { fileId: "f_1", size: 3 }),
      json(202, { id: "m" }),
    );
    const bytes = new Uint8Array([1, 2, 3]);
    await mirror.mirrorToRecords({
      ...base,
      files: [{ name: "사업자등록증.pdf", bytes }],
    });
    assert.equal(calls[0].url, "https://inbox.test/v1/files");
    assert.equal(calls[0].init.headers["content-type"], "application/pdf");
    assert.equal(
      calls[0].init.headers["x-file-name"],
      encodeURIComponent("사업자등록증.pdf"),
    );
    assert.equal(calls[0].init.body, bytes);
    assert.deepEqual(JSON.parse(String(calls[1].init.body)).fileIds, ["f_1"]);
  });

  it("drops disallowed file types and notes them at the end of the text", async () => {
    enable();
    await mirror.mirrorToRecords({
      ...base,
      text: "본문",
      files: [{ name: "run.exe", bytes: new Uint8Array([1]) }],
    });
    assert.equal(calls.length, 1);
    const body = JSON.parse(String(calls[0].init.body));
    assert.deepEqual(body.fileIds, []);
    assert.equal(body.text, "본문\n첨부 · run.exe");
    assert.equal(mirror.classifyFile("a.svg", 10).ok, false);
    assert.equal(mirror.classifyFile("a.png", 51 * 1024 * 1024).ok, false);
    assert.equal(mirror.classifyFile("a.HWPX", 10).ok, true);
  });

  it("converts slack blocks without hiding values", () => {
    const out = mirror.slackToRecordsContent("📋 새 클라이언트 자료 제출", [
      {
        type: "header",
        text: { type: "plain_text", text: "📋 새 클라이언트 자료 제출" },
      },
      {
        type: "section",
        fields: [
          { type: "mrkdwn", text: "*클라이언트명:*\n주식회사 폴라" },
          { type: "mrkdwn", text: "*연락처:*\n010-1234-5678" },
        ],
      },
    ]);
    assert.equal(out.title, "📋 새 클라이언트 자료 제출");
    assert.deepEqual(out.groups[0].items, [
      ["클라이언트명", "주식회사 폴라"],
      ["연락처", "010-1234-5678"],
    ]);
  });

  it("remembers the Korean title chosen at channel creation", () => {
    mirror.rememberProjectTitle("C_NEW", "한글 업체명");
    assert.equal(mirror.recallProjectTitle("C_NEW"), "한글 업체명");
  });
});
