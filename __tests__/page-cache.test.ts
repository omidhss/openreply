import { beforeEach, describe, expect, it, vi } from "vitest";
import { fetchPage, forgetPages, recall } from "../lib/page-cache";

function reply(body: unknown) {
  return { json: async () => body } as Response;
}

describe("page cache", () => {
  beforeEach(() => {
    forgetPages();
    vi.unstubAllGlobals();
  });

  it("remembers what a page last loaded, per URL", async () => {
    vi.stubGlobal("fetch", async (url: string) =>
      reply({ success: true, data: url })
    );
    await fetchPage("/a");
    expect(recall("/a")).toBe("/a");
    expect(recall("/a?account=1")).toBeNull();
  });

  it("always asks for fresh data", async () => {
    const fetchMock = vi.fn(async () => reply({ success: true, data: 1 }));
    vi.stubGlobal("fetch", fetchMock);
    await fetchPage("/a");
    await fetchPage("/a");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock).toHaveBeenLastCalledWith(
      "/a",
      expect.objectContaining({ cache: "no-store" })
    );
  });

  it("keeps the last good data when a refresh fails", async () => {
    vi.stubGlobal("fetch", async () => reply({ success: true, data: "good" }));
    await fetchPage("/a");
    vi.stubGlobal("fetch", async () => reply({ success: false, error: "no" }));
    await fetchPage("/a");
    expect(recall("/a")).toBe("good");
  });

  it("forgets everything after a change", async () => {
    vi.stubGlobal("fetch", async () => reply({ success: true, data: 1 }));
    await fetchPage("/a");
    forgetPages();
    expect(recall("/a")).toBeNull();
  });

  it("does not remember an answer that started before a change", async () => {
    let answer!: (response: Response) => void;
    vi.stubGlobal(
      "fetch",
      () => new Promise<Response>((resolve) => (answer = resolve))
    );
    const loading = fetchPage("/a");
    forgetPages();
    answer(reply({ success: true, data: "before the change" }));
    expect((await loading).data).toBe("before the change");
    expect(recall("/a")).toBeNull();
  });
});
