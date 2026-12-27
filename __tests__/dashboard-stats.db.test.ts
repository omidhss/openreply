/**
 * Dashboard numbers, tested against a real Postgres.
 *
 * The route reads the week's messages and all clicks once, then works out the
 * day, week and month figures itself. These tests pin the edges of those
 * periods. Skipped without TEST_DATABASE_URL (see tracked-link-order.db.test.ts).
 * Everything lives in a throwaway Postgres schema that is dropped at the end.
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { Client } from "pg";
import { PrismaPg } from "@prisma/adapter-pg";
import { NextRequest } from "next/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { PrismaClient } from "../app/generated/prisma/client";

const DATABASE_URL = process.env.TEST_DATABASE_URL;
const MIGRATIONS_DIR = path.join(__dirname, "..", "prisma", "migrations");

const state = vi.hoisted(() => ({
  db: undefined as unknown as import("../app/generated/prisma/client").PrismaClient,
  userId: "user_stats" as string | null,
}));

vi.mock("@/lib/db/client", () => ({
  get prisma() {
    return state.db;
  },
}));
vi.mock("@/lib/auth", () => ({
  getCurrentUserId: async () => state.userId,
}));

import { GET } from "../app/api/dashboard/stats/route";

const schema = `dashboard_stats_${randomBytes(4).toString("hex")}`;
let sql: Client;

// Local time, like the route. The week reaches back past the start of the month.
const NOW = new Date(2026, 5, 4, 15, 0, 0);
const TODAY = new Date(2026, 5, 4);
const WEEK = new Date(2026, 4, 28);
const MONTH = new Date(2026, 5, 1);
const justBefore = (date: Date) => new Date(date.getTime() - 1);

async function stats(query = "") {
  const res = await GET(
    new NextRequest(`http://localhost/api/dashboard/stats${query}`)
  );
  return { status: res.status, body: await res.json() };
}

describe.skipIf(!DATABASE_URL)("dashboard stats on a real Postgres", () => {
  beforeAll(async () => {
    sql = new Client({ connectionString: DATABASE_URL });
    await sql.connect();
    await sql.query(`CREATE SCHEMA "${schema}"`);
    await sql.query(`SET search_path TO "${schema}"`);
    const dirs = readdirSync(MIGRATIONS_DIR, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
    for (const dir of dirs) {
      await sql.query(
        readFileSync(path.join(MIGRATIONS_DIR, dir, "migration.sql"), "utf8")
      );
    }
    state.db = new PrismaClient({
      adapter: new PrismaPg({ connectionString: DATABASE_URL }, { schema }),
    });

    vi.useFakeTimers({ toFake: ["Date"], now: NOW });

    const db = state.db;
    await db.user.create({
      data: { id: "user_stats", name: "Ada Lovelace", email: "ada@test.dev" },
    });
    await db.workspace.create({
      data: {
        id: "ws",
        name: "Stats",
        ownerId: "user_stats",
        dmsSentThisPeriod: 7,
        members: { create: { userId: "user_stats", role: "OWNER" } },
      },
    });
    for (const [id, connectedAt] of [
      ["older", new Date(2026, 0, 1)],
      ["newer", new Date(2026, 1, 1)],
    ] as const) {
      await db.instagramAccount.create({
        data: {
          id,
          workspaceId: "ws",
          instagramId: `ig_${id}`,
          username: id,
          accessToken: "token",
          connectedAt,
        },
      });
      await db.automation.create({
        data: {
          id: `campaign_${id}`,
          workspaceId: "ws",
          instagramAccountId: id,
          name: id,
          keywords: ["LINK"],
          dmMessage: "hi",
        },
      });
      await db.trackedLink.create({
        data: {
          id: `link_${id}`,
          workspaceId: "ws",
          automationId: `campaign_${id}`,
          slug: `slug_${id}`,
          destinationUrl: "https://example.com",
        },
      });
    }

    const logs = [
      ["newer", "SENT", TODAY],
      ["newer", "SENT", NOW],
      ["older", "SENT", justBefore(TODAY)],
      ["newer", "SENT", MONTH],
      ["newer", "SENT", justBefore(MONTH)],
      ["newer", "SENT", WEEK],
      ["newer", "SENT", justBefore(WEEK)],
      ["newer", "FAILED", TODAY],
      ["newer", "SKIPPED_DEDUP", TODAY],
      ["newer", "FAILED", justBefore(MONTH)],
    ] as const;
    await db.dmLog.createMany({
      data: logs.map(([account, status, createdAt], i) => ({
        workspaceId: "ws",
        automationId: `campaign_${account}`,
        instagramAccountId: account,
        commenterId: `person_${i % 4}`,
        commentText: "LINK",
        commentId: `comment_${i}`,
        matchedKeyword: "LINK",
        status,
        createdAt,
      })),
    });

    // One person on both sides of the month start, and one only before it.
    await db.linkClick.createMany({
      data: (
        [
          ["a", MONTH],
          ["a", justBefore(MONTH)],
          ["b", justBefore(MONTH)],
        ] as const
      ).map(([recipientHash, createdAt]) => ({
        workspaceId: "ws",
        automationId: "campaign_newer",
        instagramAccountId: "newer",
        trackedLinkId: "link_newer",
        recipientHash,
        createdAt,
      })),
    });
  }, 60_000);

  afterAll(async () => {
    vi.useRealTimers();
    await state.db?.$disconnect();
    await sql?.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await sql?.end();
  });

  it("counts each period from its first millisecond", async () => {
    const { body } = await stats();
    expect(body.data).toMatchObject({
      dmsSentToday: 2,
      dmsSentWeek: 6,
      dmsSentMonth: 4,
      totalDMs: 7,
      dmsFailedMonth: 1,
      dmsSkippedMonth: 1,
      contactsCount: 4,
      clicksThisMonth: 1,
      totalClicks: 2,
      ctrThisMonth: 25,
    });
    // 29 May to 4 June: the chart is six days back plus today.
    expect(
      body.data.dailyDMs.map((day: { count: number }) => day.count)
    ).toEqual([0, 0, 1, 1, 0, 1, 2]);
  });

  it("returns the workspace, first name and newest account", async () => {
    const { body } = await stats();
    expect(body.data.workspace).toEqual({ name: "Stats", dmsSentThisPeriod: 7 });
    expect(body.data.userName).toBe("Ada");
    expect(Object.keys(body.data.instagramAccount)).toEqual([
      "id",
      "username",
      "instagramId",
      "provider",
      "tokenExpiresAt",
      "webhookSubscribed",
    ]);
    expect(body.data.instagramAccount.id).toBe("newer");
    expect(
      body.data.instagramAccounts.map((account: { id: string }) => account.id)
    ).toEqual(["newer", "older"]);
  });

  it("limits the numbers to the chosen account", async () => {
    const { body } = await stats("?instagramAccountId=older");
    expect(body.data).toMatchObject({
      selectedInstagramAccountId: "older",
      totalAutomations: 1,
      dmsSentToday: 0,
      dmsSentWeek: 1,
      totalDMs: 1,
      totalClicks: 0,
    });
  });

  it("rejects a signed-out visitor", async () => {
    state.userId = null;
    const { status } = await stats();
    state.userId = "user_stats";
    expect(status).toBe(401);
  });
});
