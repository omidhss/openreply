import { readCache, writeCache } from "@/lib/client-cache";

/**
 * An account's recent Instagram posts, for thumbnails.
 *
 * Instagram takes seconds to answer, so the dashboard asks as soon as it opens
 * and the campaign pages share that answer: calls made while one is running
 * join it, and a result is reused for a minute.
 */

export interface RecentPost {
  id: string;
  caption?: string;
  media_type: string;
  media_url?: string;
  thumbnail_url?: string;
  permalink?: string;
  timestamp: string;
}

const REUSE_MS = 60_000;
export const POSTS_MAX_AGE_MS = 15 * 60 * 1000;

const running = new Map<string, Promise<RecentPost[] | null>>();
const loaded = new Map<string, { posts: RecentPost[]; at: number }>();

/** The post picker's copy of an account's library. */
export function postLibraryKey(accountId?: string | null) {
  return `ig-posts:${accountId ?? "default"}`;
}

async function request(accountId: string): Promise<RecentPost[] | null> {
  try {
    const res = await fetch(
      `/api/instagram/posts?instagramAccountId=${accountId}&limit=50`
    );
    const payload = await res.json();
    if (!payload.success) return null;
    const posts = payload.data as RecentPost[];
    loaded.set(accountId, { posts, at: Date.now() });
    // Gives the picker something to show at once. It still loads the full
    // library itself, so never replace a copy it already has.
    const key = postLibraryKey(accountId);
    if (!readCache(key, 0).data) writeCache(key, posts);
    return posts;
  } catch {
    return null;
  }
}

/** Resolves to null when the posts can't be loaded. */
export function loadRecentPosts(accountId: string): Promise<RecentPost[] | null> {
  const recent = loaded.get(accountId);
  if (recent && Date.now() - recent.at < REUSE_MS) {
    return Promise.resolve(recent.posts);
  }
  const current = running.get(accountId);
  if (current) return current;
  const next = request(accountId).finally(() => running.delete(accountId));
  running.set(accountId, next);
  return next;
}
