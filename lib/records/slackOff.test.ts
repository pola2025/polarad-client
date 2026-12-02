/**
 * 실행: node --test lib/records/slackOff.test.ts   (Node 22.18 이상, 타입 제거 실행)
 * 슬랙 끄기 스위치(SLACK_DELIVERY_ENABLED) 시험. `@/` 별칭과 슬랙 SDK는 로더 훅으로 대신한다.
 */
import assert from "node:assert/strict";
import { register } from "node:module";
import { afterEach, beforeEach, describe, it } from "node:test";

const root = new URL("../../", import.meta.url).href;
const hooks = `
export async function resolve(specifier, context, next) {
  if (specifier === "@slack/web-api") {
    return { url: "data:text/javascript,export class WebClient { constructor(){ return globalThis.__slack; } }", shortCircuit: true };
  }
  if (specifier.startsWith("@/")) {
    return next(${JSON.stringify(root)} + specifier.slice(2) + ".ts", context);
  }
  return next(specifier, context);
}`;
register(`data:text/javascript,${encodeURIComponent(hooks)}`, import.meta.url);

type Slack = {
  calls: string[];
  chat: { postMessage: () => Promise<unknown> };
  files: { uploadV2: () => Promise<unknown> };
  conversations: Record<string, () => Promise<unknown>>;
  users: { lookupByEmail: () => Promise<unknown> };
};
const slackStub: Slack = {
  calls: [],
  chat: {
    postMessage: async () => {
      slackStub.calls.push("postMessage");
      return { ok: true, ts: "1764650000.123456", channel: "C0123ABCDEF" };
    },
  },
  files: {
    uploadV2: async () => {
      slackStub.calls.push("uploadV2");
      return { ok: true };
    },
  },
  conversations: {
    create: async () => {
      slackStub.calls.push("create");
      return { ok: true, channel: { id: "C0NEWCHANNEL" } };
    },
    list: async () => {
      slackStub.calls.push("list");
      return { ok: true, channels: [] };
    },
    info: async () => ({ channel: { name: "x" } }),
    invite: async () => ({}),
  },
  users: { lookupByEmail: async () => ({}) },
};
(globalThis as Record<string, unknown>).__slack = slackStub;
process.env.SLACK_BOT_TOKEN = "xoxb-test";

const mirror = (await import(new URL("./mirror.ts", import.meta.url).href)) as {
  mirrorToRecords: (
    input: Record<string, unknown>,
    options?: Record<string, unknown>,
  ) => Promise<boolean>;
  setRecordsAlertSender: (
    fn: ((title: string, message: string) => Promise<unknown>) | null,
  ) => void;
  resetRecordsAlertCooldown: () => void;
  isSlackChannelId: (v: string) => boolean;
  nativeChannelHandle: (id: string) => string;
};
const slack = (await import(
  new URL("../slack/index.ts", import.meta.url).href
)) as {
  createSubmissionChannel: (p: Record<string, unknown>) => Promise<string | null>;
  postMessage: (p: Record<string, unknown>) => Promise<boolean>;
  uploadSensitiveFileToSlack: (p: Record<string, unknown>) => Promise<boolean>;
};

type Call = { url: string; init: { body: unknown } };
const realFetch = globalThis.fetch;
const realError = console.error;
const realLog = console.log;
let calls: Call[] = [];
let responses: (() => Response)[] = [];
let alerts: { title: string; message: string }[] = [];

const json = (status: number, body: unknown) => () =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
const messages = () =>
  calls
    .filter((c) => c.url.endsWith("/v1/messages"))
    .map((c) => JSON.parse(String(c.init.body)));

describe("slack delivery switch (client)", () => {
  beforeEach(() => {
    calls = [];
    responses = [];
    alerts = [];
    slackStub.calls = [];
    process.env.RECORDS_INBOX_URL = "https://inbox.test";
    process.env.RECORDS_INBOX_TOKEN = "rib_secret";
    delete process.env.SLACK_DELIVERY_ENABLED;
    mirror.resetRecordsAlertCooldown();
    mirror.setRecordsAlertSender(async (title, message) => {
      alerts.push({ title, message });
    });
    globalThis.fetch = (async (url: string, init: Call["init"]) => {
      calls.push({ url: String(url), init });
      const next = responses.shift();
      if (next) return next();
      return String(url).endsWith("/v1/files")
        ? json(201, { fileId: "f_1", size: 3 })()
        : json(202, { id: "m", duplicate: false })();
    }) as unknown as typeof fetch;
    console.error = () => {};
    console.log = () => {};
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
    console.error = realError;
    console.log = realLog;
    delete process.env.SLACK_DELIVERY_ENABLED;
    mirror.setRecordsAlertSender(null);
  });

  it("default (unset) still sends to Slack and the inbox", async () => {
    await slack.postMessage({ channelId: "C0123ABCDEF", text: "안녕" });
    assert.deepEqual(slackStub.calls, ["postMessage"]);
    assert.equal(
      messages()[0].sourceId,
      "slack:C0123ABCDEF:1764650000.123456",
    );
  });

  for (const value of ["0", "false", "OFF", " no "]) {
    it(`off(${value}): skips Slack and keeps the stored slack: key`, async () => {
      process.env.SLACK_DELIVERY_ENABLED = value;
      assert.equal(
        await slack.postMessage({ channelId: "C0123ABCDEF", text: "안녕" }),
        true,
      );
      assert.deepEqual(slackStub.calls, []);
      const [body] = messages();
      assert.equal(body.project.key, "slack:C0123ABCDEF");
      assert.match(body.sourceId, /^client:[0-9a-f]{16}:/);
    });
  }

  it("off: creates a native project client:<userId> with the client name as title", async () => {
    process.env.SLACK_DELIVERY_ENABLED = "0";
    const params = {
      clientName: "주식회사 폴라",
      userName: "홍길동",
      userEmail: "a@b.co",
      userPhone: "01012345678",
      userId: "cmabc123",
    };
    const first = await slack.createSubmissionChannel(params);
    const second = await slack.createSubmissionChannel(params);
    assert.equal(first, "client:cmabc123");
    assert.equal(second, first);
    assert.equal(mirror.isSlackChannelId(first as string), false);
    assert.deepEqual(slackStub.calls, []);
    const [a, b] = messages();
    assert.deepEqual(a.project, {
      key: "client:cmabc123",
      title: "주식회사 폴라",
      group: "client",
    });
    assert.equal(b.sourceId, a.sourceId);
  });

  it("off: file upload goes to the inbox only; same bytes give the same sourceId", async () => {
    process.env.SLACK_DELIVERY_ENABLED = "0";
    for (const fileName of ["a.png", "b.png"]) {
      await slack.uploadSensitiveFileToSlack({
        channelId: "client:cmabc123",
        buffer: Buffer.from("abc"),
        fileName,
        title: "신분증",
      });
    }
    assert.deepEqual(slackStub.calls, []);
    const [a, b] = messages();
    assert.deepEqual(a.fileIds, ["f_1"]);
    assert.equal(b.sourceId, a.sourceId);
  });

  it("native handles go inbox-only even when Slack is on (rollback safe)", async () => {
    await slack.postMessage({ channelId: "client:cmabc123", text: "안녕" });
    assert.deepEqual(slackStub.calls, []);
    assert.equal(messages().length, 1);
  });

  const input = {
    group: "client",
    channelId: "C0123ABCDEF",
    projectTitle: "t",
    kind: "알림",
    title: "제목",
    text: "비밀 본문",
  };

  it("off: retries 5xx with the same sourceId then succeeds", async () => {
    process.env.SLACK_DELIVERY_ENABLED = "0";
    responses.push(json(503, { error: "x" }), json(503, { error: "x" }));
    const ok = await mirror.mirrorToRecords(input, {
      sleep: async () => {},
      now: 1_700_000_000_000,
    });
    assert.equal(ok, true);
    const ids = messages().map((m) => m.sourceId);
    assert.equal(ids.length, 3);
    assert.equal(new Set(ids).size, 1);
    assert.equal(alerts.length, 0);
  });

  it("off: Telegram alert with name tag after the last failure, no body in it", async () => {
    process.env.SLACK_DELIVERY_ENABLED = "0";
    for (let i = 0; i < 3; i += 1) responses.push(json(503, { error: "x" }));
    const ok = await mirror.mirrorToRecords(input, { sleep: async () => {} });
    assert.equal(ok, false);
    assert.equal(messages().length, 3);
    assert.equal(alerts.length, 1);
    assert.ok(alerts[0].title.startsWith("[polarad-client/records-mirror]"));
    assert.ok(alerts[0].message.includes("message 503"));
    assert.ok(!alerts[0].message.includes("비밀 본문"));
  });

  it("off: 4xx is not retried but alerts; env missing alerts", async () => {
    process.env.SLACK_DELIVERY_ENABLED = "0";
    responses.push(json(403, { error: "forbidden_group" }));
    await mirror.mirrorToRecords(input, { sleep: async () => {} });
    assert.equal(messages().length, 1);
    assert.equal(alerts.length, 1);

    mirror.resetRecordsAlertCooldown();
    delete process.env.RECORDS_INBOX_TOKEN;
    await mirror.mirrorToRecords(input, { sleep: async () => {} });
    assert.equal(alerts.length, 2);
  });

  it("on: failure is not retried and sends no alert (parallel mode unchanged)", async () => {
    responses.push(json(503, { error: "x" }));
    await mirror.mirrorToRecords({ ...input, ts: "1.2" });
    assert.equal(messages().length, 1);
    assert.equal(alerts.length, 0);
  });

  it("nativeChannelHandle uses plain ids and hashes odd ones", () => {
    assert.equal(mirror.nativeChannelHandle("cm_1-x"), "client:cm_1-x");
    assert.match(mirror.nativeChannelHandle("A@B.co"), /^client:[0-9a-f]{16}$/);
  });
});
