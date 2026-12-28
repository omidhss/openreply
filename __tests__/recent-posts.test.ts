import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const posts = [{ id: "p1", media_type: "IMAGE", timestamp: "2026-01-01" }];
let store: Map<string, string>;
let fetchMock: ReturnType<typeof vi.fn>;

async function load() {
  vi.resetModules();
  return import("../lib/recent-posts");
}

describe("recent posts", () => {
  beforeEach(() => {
    store = new Map();
    vi.stubGlobal("window", {
      sessionStorage: {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, value: string) => store.set(key, value),
      },
    });
    fetchMock = vi.fn(async () => ({
      json: async () => ({ success: true, data: posts }),
    }));
    vi.stubGlobal("fetch", fetchMock);
    vi.useFakeTimers({ toFake: ["Date"], now: 0 });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("asks Instagram once for calls made together, and again after a minute", async () => {
    const { loadRecentPosts } = await load();
    const [first, second] = await Promise.all([
      loadRecentPosts("a"),
      loadRecentPosts("a"),
    ]);
    expect(first).toEqual(posts);
    expect(second).toEqual(posts);
    vi.setSystemTime(59_000);
    await loadRecentPosts("a");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    vi.setSystemTime(61_000);
    await loadRecentPosts("a");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("keeps accounts apart", async () => {
    const { loadRecentPosts } = await load();
    await Promise.all([loadRecentPosts("a"), loadRecentPosts("b")]);
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      "/api/instagram/posts?instagramAccountId=a&limit=50",
      "/api/instagram/posts?instagramAccountId=b&limit=50",
    ]);
  });

  it("gives the picker a first copy but never replaces its own", async () => {
    const { loadRecentPosts, postLibraryKey } = await load();
    store.set(postLibraryKey("b"), JSON.stringify({ data: ["full"], ts: 0 }));
    await Promise.all([loadRecentPosts("a"), loadRecentPosts("b")]);
    expect(JSON.parse(store.get(postLibraryKey("a"))!).data).toEqual(posts);
    expect(JSON.parse(store.get(postLibraryKey("b"))!).data).toEqual(["full"]);
  });

  it("tries again after a failure", async () => {
    const { loadRecentPosts } = await load();
    fetchMock.mockRejectedValueOnce(new Error("offline"));
    expect(await loadRecentPosts("a")).toBeNull();
    expect(await loadRecentPosts("a")).toEqual(posts);
  });
});
