import { createHmac, randomBytes } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { PrismaPg } from "@prisma/adapter-pg";
import { QueueEvents, type Worker } from "bullmq";
import { NextRequest } from "next/server";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { PrismaClient } from "@/app/generated/prisma/client";

const state = vi.hoisted(() => ({ db: undefined as unknown as PrismaClient, workspaceId: "" }));
vi.mock("@/lib/db/client", () => ({ get prisma() { return state.db; } }));
vi.mock("@/lib/workspace-access", () => ({
  canManageWorkspace: () => true,
  getCurrentWorkspaceContext: async () => ({ role: "OWNER", workspaceId: state.workspaceId }),
}));
vi.mock("@/lib/auth", () => ({ getCurrentWorkspaceId: async () => state.workspaceId }));

import { PATCH, POST as createCampaign } from "@/app/api/automations/route";
import { GET as listStories } from "@/app/api/instagram/stories/route";
import { GET as listLogs } from "@/app/api/logs/route";
import { POST as webhook } from "@/app/api/zernio/webhook/[workspaceId]/route";
import { pauseExpiredCampaigns } from "@/lib/campaigns/schedule";
import { formatRomeInput, parseRomeInput } from "@/lib/campaigns/rome-time";
import { encryptToken } from "@/lib/meta/oauth";
import { getDMQueue, getRedisConnection, type DmQueueJob } from "@/lib/queue/client";
import { reviewAdComments } from "@/lib/polling/ad-review";
import { adMediaFor, reconcileComments } from "@/lib/polling/comment-reconciler";
import { createDMWorker } from "@/lib/queue/dm-worker";

const dbUrl = process.env.TEST_DATABASE_URL;
const redisUrl = process.env.TEST_REDIS_URL;
const suffix = randomBytes(5).toString("hex");
const schema = `instagram_campaigns_${suffix}`;
const igId = `ig_${suffix}`;
const webhookSecret = "test-webhook-only";
let accountId: string;
let sql: Client;
let connected = false;
let worker: Worker<DmQueueJob>;
let events: QueueEvents;
let follows: boolean | null = null;
let beforeFollowCheck: (() => Promise<unknown>) | undefined;
const sends: string[] = [];
let rejectPublicOnce = false;
const poll: Record<string, { id: string; createdTime: string; message: string; from: { id: string } }[]> = {};
async function receiveComment(id: string, media: string, post: string | null, text: string, createdAt = new Date()) {
  const raw = JSON.stringify({
    id: "event-" + id, event: "comment.received", account: { id: "zernio-test", platform: "instagram" },
    comment: { id, platformPostId: media, text, author: { id: "reader-" + id }, createdAt,
      ad: post ? { id: "campaign-ad", originalMediaId: post } : null },
  });
  const result = await webhook(new Request("http://localhost/api/zernio/webhook/test", {
    method: "POST", body: raw, headers: { "x-zernio-signature": createHmac("sha256", webhookSecret).update(raw).digest("hex") },
  }), { params: Promise.resolve({ workspaceId: state.workspaceId }) });
  expect(result.status).toBe(200);
  return getDMQueue().getJob("comment_" + igId + "_" + id);
}

const sent: { message: string; buttons?: { payload?: string }[] }[] = [];

function request(method: string, body: unknown, id?: string) {
  return new NextRequest(`http://localhost/api/automations${id ? `?id=${id}` : ""}`, {
    method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
}

async function campaign(overrides: Record<string, unknown>) {
  const res = await createCampaign(request("POST", {
    instagramAccountId: accountId, name: "Campaign test", keywords: ["offer"],
    dmMessage: "Your offer", trigger: "DM_KEYWORD", ...overrides,
  }));
  const result = await res.json();
  expect(res.status, JSON.stringify(result)).toBe(201);
  return result.data as { id: string; expiresAt: string | null; enabledAt: string | null };
}

async function receive(mid: string, { text = "offer", metadata, sender = "person", createdAt = new Date() }: {
  text?: string | null; metadata?: Record<string, unknown>; sender?: string; createdAt?: Date;
} = {}) {
  const raw = JSON.stringify({
    id: `${suffix}_${mid}`, event: "message.received", account: { id: "zernio-test", platform: "instagram" },
    conversation: { participantId: sender },
    message: { platformMessageId: mid, conversationId: `inbox-${sender}`, direction: "incoming", text, sender: { id: sender }, sentAt: createdAt },
    metadata: metadata ?? null,
  });
  const res = await webhook(new Request("http://localhost/api/zernio/webhook/test", {
    method: "POST", body: raw, headers: { "x-zernio-signature": createHmac("sha256", webhookSecret).update(raw).digest("hex") },
  }), { params: Promise.resolve({ workspaceId: state.workspaceId }) });
  expect(res.status).toBe(200);
  const id = metadata?.postbackPayload ? `postback_${igId}_${sender}_${mid}` : `message_${igId}_${Buffer.from(mid).toString("base64url")}`;
  return getDMQueue().getJob(id);
}

async function finish(job: Awaited<ReturnType<typeof receive>>) {
  expect(job).toBeDefined();
  await job!.waitUntilFinished(events, 10_000);
}

describe("Europe/Rome campaign times", () => {
  it("round-trips winter and summer and rejects ambiguous or nonexistent times", () => {
    expect(parseRomeInput("2026-11-09T10:00")?.toISOString()).toBe("2026-11-09T09:00:00.000Z");
    const summer = parseRomeInput("2026-07-09T10:00");
    expect(summer?.toISOString()).toBe("2026-07-09T08:00:00.000Z");
    expect(formatRomeInput(summer!)).toBe("2026-07-09T10:00");
    expect(parseRomeInput("2026-03-29T02:30")).toBeNull();
    expect(parseRomeInput("2026-10-25T02:30")).toBeNull();
    expect(parseRomeInput("2026-02-30T10:00")).toBeNull();
  });
});

describe.skipIf(!dbUrl || !redisUrl)("Zernio automation through PostgreSQL and Redis", () => {
  beforeAll(async () => {
    vi.stubEnv("REDIS_URL", redisUrl);
    vi.stubEnv("ENCRYPTION_KEY", "a".repeat(64));
    sql = new Client({ connectionString: dbUrl });
    await sql.connect();
    connected = true;
    await sql.query(`CREATE SCHEMA "${schema}"; SET search_path TO "${schema}"`);
    const root = path.resolve(__dirname, "../prisma/migrations");
    for (const migration of readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory()).sort((a, b) => a.name.localeCompare(b.name))) {
      await sql.query(readFileSync(path.join(root, migration.name, "migration.sql"), "utf8"));
    }
    state.db = new PrismaClient({ adapter: new PrismaPg({ connectionString: dbUrl, options: `-c search_path=${schema}` }, { schema }) });
    const owner = await state.db.user.create({ data: {} });
    const workspace = await state.db.workspace.create({ data: { name: "Isolated triggers", ownerId: owner.id } });
    state.workspaceId = workspace.id;
    const account = await state.db.instagramAccount.create({ data: {
      workspaceId: workspace.id, provider: "ZERNIO", accessToken: "", instagramId: igId,
      zernioAccountId: "zernio-test", username: "test_account",
    } });
    accountId = account.id;
    await state.db.zernioConnection.create({ data: {
      workspaceId: workspace.id, apiKey: encryptToken("fake-key"), webhookId: "test-webhook", webhookSecret: encryptToken(webhookSecret),
    } });
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      const target = new URL(url);
      expect(target.origin).toBe("https://zernio.com");
      if (target.pathname.startsWith("/api/v1/inbox/comments/")) {
        const media = target.pathname.split("/")[5];
        if (init?.method !== "POST") return Response.json({ comments: poll[media] ?? [] });
        const body = JSON.parse(String(init.body));
        if (rejectPublicOnce && body.commentId === "partial") {
          rejectPublicOnce = false;
          return new Response(null, { status: 429 });
        }
        sends.push(target.pathname.endsWith("private-reply") ? target.pathname : target.pathname + "/" + body.commentId + "/public");
        return Response.json({ data: { commentId: "reply", messageId: "dm" } });
      }
      if (target.pathname.endsWith("/instagram/stories")) return Response.json({ data: [
        { id: "story-1", mediaType: "IMAGE", timestamp: "2026-11-09T10:00:00Z" },
        { id: "story-2", mediaType: null, timestamp: null, mediaUrl: null },
      ] });
      if (target.pathname.includes("/follow-status/")) {
        await beforeFollowCheck?.();
        return Response.json({ isFollower: follows });
      }
      expect(target.pathname).toMatch(/^\/api\/v1\/inbox\/conversations\/inbox-[^/]+\/messages$/);
      if (init?.method === "GET") return Response.json({ messages: [
        { id: "lookup-story", storyReply: { storyId: "story-1" } },
        { id: "unrelated-message", storyReply: { storyId: "another-story" } },
      ] });
      expect(init?.method).toBe("POST");
      sent.push(JSON.parse(String(init?.body)));
      return Response.json({ messageId: `out-${sent.length}` });
    }));
    events = new QueueEvents("dm-processing", { connection: getRedisConnection() });
    await events.waitUntilReady();
    worker = createDMWorker();
    await worker.waitUntilReady();
  }, 30_000);

  afterAll(async () => {
    try {
      await worker?.close();
      await events?.close();
      if (events) {
        await getDMQueue().close();
        getRedisConnection().disconnect();
      }
      await state.db?.$disconnect();
      if (connected) {
        await sql.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
        await sql.end();
      }
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  });

  it("lets one signed Story reply trigger both campaign types, with independent cooldowns", async () => {
    const dm = await campaign({ dmMessage: "DM reply", cooldownMinutes: 30 });
    const story = await campaign({ trigger: "STORY_REPLY", storyId: "story-1", dmMessage: "Story reply" });
    const list = await listStories(new NextRequest(`http://localhost/api/instagram/stories?instagramAccountId=${accountId}`));
    expect((await list.json()).data[0].id).toBe("story-1");
    const metadata = { storyReply: { storyId: "story-1", storyUrl: "https://example.com/story" } };
    const first = await receive("one", { metadata });
    await finish(first);
    expect(sent.map((s) => s.message).sort()).toEqual(["DM reply", "Story reply"]);
    const logResponse = await listLogs(new NextRequest("http://localhost/api/logs?status=SENT"));
    const logResult = await logResponse.json();
    expect(logResult.data.pagination.total).toBe(2);
    expect(logResult.data.logs.map((log: { automationId: string }) => log.automationId).sort()).toEqual([dm.id, story.id].sort());
    await first!.remove();
    await finish(await receive("one", { metadata }));
    expect(sent).toHaveLength(2);

    await Promise.all(["two", "three"].map(async (mid) => finish(await receive(mid, { metadata: { storyReply: { storyId: "other" } } }))));
    expect(sent).toHaveLength(2);
    const logs = await state.db.dmLog.findMany({ where: { automationId: dm.id, status: "SKIPPED_DEDUP" } });
    expect(logs).toHaveLength(2);
    expect(await state.db.dmLog.count({ where: { automationId: story.id } })).toBe(1);

    await Promise.all(["four", "five"].map(async (mid) => finish(await receive(mid, { sender: "second-person" }))));
    expect(sent).toHaveLength(3);
    expect(sent.at(-1)?.message).toBe("DM reply");
    await finish(await receive("lookup-story"));
    expect(sent).toHaveLength(4);
    expect(sent.at(-1)?.message).toBe("Story reply");
    await state.db.automation.updateMany({ data: { isActive: false } });
  });

  it("requires an actual verified follow on the matching person's Story prompt", async () => {
    sent.length = 0;
    const gated = await campaign({ trigger: "STORY_REPLY", matchAnyWord: true, keywords: [],
      requireFollow: true, dmMessage: "Protected reply", followPromptMessage: "Please follow", followReminderMessage: "Please follow and try again", cooldownMinutes: 10 });
    follows = null;
    await finish(await receive("gated", { text: "hello", metadata: { storyReply: true } }));
    expect(sent.map((s) => s.message)).toEqual(["Please follow"]);
    const payload = sent[0].buttons?.[0]?.payload;
    expect(payload).toMatch(new RegExp(`^followcheck:${gated.id}:`));
    const tap = { postbackPayload: payload };
    await finish(await receive("tap-wrong-user", { text: null, metadata: tap, sender: "other-person" }));
    await finish(await receive("tap-unknown", { text: null, metadata: tap }));
    follows = false;
    await finish(await receive("tap-not-following", { text: null, metadata: tap }));
    expect(sent.map(item => item.message)).toEqual([
      "Please follow", "Please follow and try again", "Please follow and try again",
    ]);
    expect((await getDMQueue().getDelayed()).filter(job => job.name === "process-postback")).toHaveLength(0);
    expect(sent.at(-1)?.buttons?.[0]?.payload).toBe(payload);
    const reminderCount = sent.length;
    follows = true;
    await finish(await receive("tap-verified", { text: null, metadata: tap }));
    await finish(await receive("tap-replayed", { text: null, metadata: tap }));
    expect(sent.at(-1)?.message).toBe("Protected reply");
    expect(sent).toHaveLength(reminderCount + 1);
    const retiredCheck = await getDMQueue().add("process-postback", {
      instagramAccountId: igId, accountConnectionId: accountId,
      userId: "person", payload: payload!, followRecheck: true, followRecheckAttempt: 1,
    });
    await retiredCheck.waitUntilFinished(events, 10_000);
    expect(sent).toHaveLength(reminderCount + 1);
    expect(await receive("empty", { text: null, metadata: { storyReply: true } })).toBeUndefined();
    await finish(await receive("mention", { metadata: { isStoryMention: true, storyReply: true } }));
    expect(sent).toHaveLength(reminderCount + 1);
    await state.db.automation.updateMany({ data: { isActive: false } });
  });

  it("pauses at expiration, discards queued work from the old run and requires explicit re-enable", async () => {
    sent.length = 0;
    const scheduled = await campaign({ durationMinutes: 10, isActive: false,
      followUpEnabled: true, followUpMessage: "Delayed follow-up", followUpDelayMinutes: 60 });
    expect(scheduled.expiresAt).toBeNull();
    const enable = async () => {
      const res = await PATCH(request("PATCH", { isActive: true }, scheduled.id));
      expect(res.status).toBe(200);
      const { data } = await res.json();
      expect(Date.parse(data.expiresAt) - Date.parse(data.enabledAt)).toBe(10 * 60_000);
    };
    await enable();
    await worker.pause();
    const queued = await receive("queued-before-expiry");
    await state.db.automation.update({ where: { id: scheduled.id }, data: { expiresAt: new Date(Date.now() - 1) } });
    expect((await pauseExpiredCampaigns(state.workspaceId)).count).toBe(1);
    const edited = await PATCH(request("PATCH", { durationMinutes: 20, name: "Still paused" }, scheduled.id));
    expect((await edited.json()).data.isActive).toBe(false);
    await PATCH(request("PATCH", { durationMinutes: 10 }, scheduled.id));
    await enable();
    worker.resume();
    await finish(queued);
    expect(sent).toHaveLength(0);
    await finish(await receive("new-run"));
    expect(sent).toHaveLength(1);

    await PATCH(request("PATCH", { requireFollow: true }, scheduled.id));
    beforeFollowCheck = () => state.db.automation.update({ where: { id: scheduled.id }, data: { expiresAt: new Date(Date.now() - 1) } });
    try {
      await finish(await receive("expiry-during-lookup"));
      expect(sent).toHaveLength(1);
    } finally {
      beforeFollowCheck = undefined;
    }
    const followUp = (await getDMQueue().getDelayed()).find((job) => job.id?.startsWith(`followup_${scheduled.id}_`));
    expect(followUp).toBeDefined();
    await followUp!.promote();
    await finish(followUp);
    expect(sent).toHaveLength(1);
  });

  it("honors a fixed Rome start time and refuses to enable a fixed end in the past", async () => {
    sent.length = 0;
    const starts = formatRomeInput(new Date(Date.now() + 10 * 60_000));
    const ends = formatRomeInput(new Date(Date.now() + 20 * 60_000));
    const future = await campaign({ scheduleStartsAt: starts, scheduleEndsAt: ends });
    expect(future.expiresAt).toBe(parseRomeInput(ends)?.toISOString());
    await finish(await receive("before-fixed-start"));
    expect(sent).toHaveLength(0);

    const elapsed = await campaign({ isActive: false,
      scheduleEndsAt: formatRomeInput(new Date(Date.now() - 10 * 60_000)) });
    expect((await PATCH(request("PATCH", { isActive: true }, elapsed.id))).status).toBe(400);
  });

  it("routes the six ad and three organic examples, deduplicates and recovers only new ad comments", async () => {
    const base = { workspaceId: state.workspaceId, instagramAccountId: accountId, dmMessage: "test",
      publicReplyEnabled: true, publicReplyMessage: "check inbox", enabledAt: new Date() };
    await state.db.automation.createMany({ data: [
      { ...base, name: "Study", postId: "study", keywords: ["Study"] },
      { ...base, name: "CEnT", postId: "cent", keywords: ["CEnT-S", "cent_s"] },
    ] });
    const samples = ["CEnT-s", "CEnT-S", "CEnT-S", "CEnT-s", "Study", "study", "Study", "Cent-s", "cent_s"];
    await Promise.all(samples.map(async (text, i) => {
      const post = text.toLowerCase() === "study" ? "study" : "cent";
      const media = i < 6 ? "ad-" + post : post;
      const id = "case-" + i;
      const job = await receiveComment(id, media, i < 6 ? post : null, text);
      await finish(job);
      for (const action of ["private-reply", "public"]) {
        expect(sends).toContain("/api/v1/inbox/comments/" + media + "/" + id + "/" + action);
      }
    }));
    expect(sends).toHaveLength(18);
    const repeated = await receiveComment("case-0", "ad-cent", "cent", "cent-s");
    await finish(repeated);
    await repeated!.remove();
    await finish(await receiveComment("case-0", "ad-cent", "cent", "cent-s"));
    await finish(await receiveComment("wrong", "ad-cent", "cent", "study"));
    await finish(await receiveComment("unrelated", "unknown", "unknown-post", "study"));
    await finish(await receiveComment("past", "ad-study", "study", "study", new Date(0)));
    expect(sends).toHaveLength(18);
    await finish(await receiveComment("second", "ad2", "study", "Study"));
    const ads = await adMediaFor(state.workspaceId, igId);
    expect(ads.find(a => a.mediaId === "ad2")?.firstCommentId).toBe("second");
    expect(ads.filter(a => a.postId === "study").map(a => a.mediaId).sort()).toEqual(["ad-study", "ad2"]);
    expect(await adMediaFor("unrelated", igId)).toEqual([]);
    expect(await adMediaFor(state.workspaceId, "another-account")).toEqual([]);
    poll.ad2 = ["historical", "undated", "missed", "second"].map(id => ({
      id, message: "study", from: { id: "reader-" + id },
      createdTime: id === "undated" ? "" : new Date(Date.now() - (id === "historical" ? 60000 : 0)).toISOString(),
    }));
    await reconcileComments();
    await vi.waitFor(async () => {
      expect(await state.db.dmLog.count({ where: { commentId: "missed", status: "SENT", publicReplySentAt: { not: null } } })).toBe(1);
    }, { timeout: 5000 });
    await reconcileComments();
    expect(sends).toHaveLength(22);
    expect(sends.filter(x => x.includes("/ad2/missed/"))).toHaveLength(2);
  }, 30000);

  it("handles a burst of concurrent ad deliveries with duplicate webhooks", async () => {
    await state.db.automation.create({ data: {
      workspaceId: state.workspaceId, instagramAccountId: accountId, dmMessage: "test",
      publicReplyEnabled: true, publicReplyMessage: "check inbox", name: "burst",
      postId: "burst", keywords: ["offer"],
    } });
    const count = 60;
    const durations: number[] = [];
    const acknowledgements: number[] = [];
    const start = performance.now();
    const seen = new Set<string>();
    const onComplete = (job: { id?: string }) => {
      if (!job.id?.startsWith("comment_" + igId + "_load-")) return;
      seen.add(job.id);
      durations.push(performance.now() - start);
    };
    worker.on("completed", onComplete);
    try {
      await Promise.all(Array.from({ length: count }, async (_, i) => {
        const id = "load-" + i;
        const push = () => receiveComment(id, "ad-burst-" + (i % 3), "burst", "offer");
        await Promise.all(i % 3 === 0 ? [push(), push()] : [push()]);
        acknowledgements.push(performance.now() - start);
      }));
      await vi.waitFor(() => expect(seen.size).toBe(count), { timeout: 15000, interval: 20 });
    } finally {
      worker.off("completed", onComplete);
    }
    const elapsed = Math.max(...durations);
    const calls = sends.filter(url => url.includes("/ad-burst-"));
    expect(new Set(calls).size).toBe(2 * count);
    expect(calls).toHaveLength(2 * count);
    expect(await state.db.dmLog.count({ where: {
      commentId: { startsWith: "load-" }, status: "SENT", publicReplySentAt: { not: null },
    } })).toBe(count);
    const quantile = (values: number[], p: number) => Math.round(values.sort((a,b) => a-b)[Math.ceil(values.length * p) - 1]);
    console.log("ad-burst-ms", {
      elapsed: Math.round(elapsed), p50: quantile(durations, .5), p95: quantile(durations, .95),
      receiptP95: quantile(acknowledgements, .95),
    });
  }, 30000);

  it("only previews untracked recent comments for the selected connection and unique campaign", async () => {
    const now = Date.now();
    const history = (id: string, time: number, post = "review-post") => ({
      id: "event-" + id, event: "comment.received", account: { id: "zernio-test", platform: "instagram" },
      comment: { id, platformPostId: "review-ad", text: "Review", author: { id: "reader" },
        createdAt: new Date(time).toISOString(), ad: { originalMediaId: post } },
    });
    const data = {
      workspaceId: state.workspaceId, instagramAccountId: accountId, dmMessage: "test",
      name: "Review only", postId: "review-post", keywords: ["review"], createdAt: new Date(now - 3600000),
    };
    const a = await state.db.automation.create({ data });
    await state.db.dmLog.create({ data: {
      workspaceId: state.workspaceId, instagramAccountId: accountId, automationId: a.id,
      commentId: "tracked", commenterId: "reader", commentText: "Review", dmDeliveryUnconfirmed: true,
    } });
    const test = history("candidate", now);
    const before = sends.length;
    const rows = await state.db.$transaction(async tx => {
      await tx.$executeRaw`SET TRANSACTION READ ONLY`;
      return reviewAdComments(tx, state.workspaceId, accountId, [
        test, test, history("expired", 0), history("tracked", now), history("wrong", now, "other"),
        { ...test, account: { id: "another", platform: "instagram" } },
      ], now);
    }, { isolationLevel: "RepeatableRead" });
    expect(rows.map(r => r.status)).toEqual([
      "manual_review", "outside_review_window", "already_tracked", "no_unique_original_campaign",
    ]);
    await state.db.automation.create({ data });
    expect((await reviewAdComments(state.db, state.workspaceId, accountId, [test], now))[0].status)
      .toBe("no_unique_original_campaign");
    expect(sends).toHaveLength(before);
    expect(await state.db.dmLog.count({ where: { commentId: "candidate" } })).toBe(0);
  });

  it("recovers a rejected public reply without repeating the successful DM", async () => {
    await state.db.automation.create({ data: {
      workspaceId: state.workspaceId, instagramAccountId: accountId, dmMessage: "test",
      publicReplyEnabled: true, publicReplyMessage: "check inbox", name: "partial",
      postId: "partial-post", keywords: ["retry"],
    } });
    const created = new Date();
    rejectPublicOnce = true;
    await finish(await receiveComment("partial", "partial-ad", "partial-post", "Retry", created));
    const calls = () => sends.filter(url => url.includes("/partial-ad/partial/"));
    expect(calls()).toEqual(["/api/v1/inbox/comments/partial-ad/partial/private-reply"]);
    poll["partial-ad"] = [{ id: "partial", message: "retry", createdTime: created.toISOString(), from: { id: "reader-partial" } }];
    await reconcileComments();
    await vi.waitFor(() => expect(calls()).toHaveLength(2), { timeout: 5000 });
    expect(calls()[1]).toBe("/api/v1/inbox/comments/partial-ad/partial/public");
    await vi.waitFor(async () => expect(await state.db.dmLog.count({ where: {
      commentId: "partial", status: "SENT", publicReplySentAt: { not: null }, attempts: 1,
    } })).toBe(1));
  }, 15000);
});
