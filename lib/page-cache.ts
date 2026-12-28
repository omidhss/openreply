/**
 * What each dashboard page last loaded, so going back to a page can show it at
 * once while a fresh copy loads.
 *
 * Kept in this tab's memory, not in storage: a reload, sign-in or closed tab
 * clears it, so one person's data can't be shown to the next. The server never
 * writes to it, because it is only filled from effects in the browser.
 *
 * Call forgetPages() after every successful change. Otherwise a page could
 * briefly show the state from before the change.
 */

export interface Payload<T> {
  success: boolean;
  data: T;
  error?: string;
}

const pages = new Map<string, unknown>();
let generation = 0;

/** The last data loaded from this URL, or null. */
export function recall<T>(url: string): T | null {
  return (pages.get(url) as T | undefined) ?? null;
}

/** Loads fresh data and remembers it, unless something changed meanwhile. */
export async function fetchPage<T>(
  url: string,
  signal?: AbortSignal
): Promise<Payload<T>> {
  const startedIn = generation;
  const res = await fetch(url, { cache: "no-store", signal });
  const payload = (await res.json()) as Payload<T>;
  if (payload.success && startedIn === generation) pages.set(url, payload.data);
  return payload;
}

export function forgetPages(): void {
  generation += 1;
  pages.clear();
}
