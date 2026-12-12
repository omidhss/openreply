import type { PrismaClient } from "@/app/generated/prisma/client";
import { isCampaignOpen } from "@/lib/campaigns/schedule";
import { parseCommentEvents } from "@/lib/meta/webhook";
import { matchKeywords } from "@/lib/utils/keyword-matcher";
import { normalizeZernioEvent } from "@/lib/zernio/normalize-event";

// Review only. Never write mappings, re-run webhooks, enqueue jobs or send.
export async function reviewAdComments(
  db: Pick<PrismaClient, "instagramAccount" | "automation" | "dmLog">,
  workspaceId: string,
  connectionId: string,
  payloads: unknown[],
  now = Date.now(),
) {
  const account = await db.instagramAccount.findFirstOrThrow({
    where: { id: connectionId, workspaceId, provider: "ZERNIO" },
    select: { instagramId: true, zernioAccountId: true },
  });
  const campaigns = await db.automation.findMany({
    where: { workspaceId, instagramAccountId: connectionId, trigger: "COMMENT" },
    select: {
      id: true, postId: true, matchAnyPost: true, matchAnyWord: true,
      keywords: true, wholeWordMatch: true, createdAt: true, isActive: true,
      enabledAt: true, scheduleStartsAt: true, expiresAt: true,
    },
  });
  const comments = new Map<string, ReturnType<typeof parseCommentEvents>[number]>();
  for (const payload of payloads) {
    const normalized = normalizeZernioEvent({ payload, account });
    if (!normalized) continue;
    for (const c of parseCommentEvents(normalized)) {
      if (c.originalMediaId) comments.set(c.commentId, c);
    }
  }
  const tracked = new Set((await db.dmLog.findMany({
    where: { workspaceId, instagramAccountId: connectionId, commentId: { in: [...comments.keys()] } },
    select: { commentId: true },
  })).map(row => row.commentId));

  return [...comments.values()].map(c => {
    const time = c.triggeredAt;
    const ids = { commentId: c.commentId, mediaId: c.mediaId, originalMediaId: c.originalMediaId };
    if (tracked.has(c.commentId)) return { ...ids, status: "already_tracked" };
    if (!time || time > now || now - time >= 72 * 3600000)
      return { ...ids, status: "outside_review_window" };
    const matches = campaigns.filter(a =>
      (a.postId === c.originalMediaId || a.postId === c.mediaId || a.matchAnyPost) &&
      a.createdAt.getTime() <= time && isCampaignOpen(a, time, now) &&
      (a.matchAnyWord || matchKeywords(c.commentText, a.keywords, a.wholeWordMatch).matched));
    if (matches.length !== 1 || matches[0].postId !== c.originalMediaId)
      return { ...ids, status: "no_unique_original_campaign" };
    return { ...ids, status: "manual_review", automationId: matches[0].id };
  });
}
