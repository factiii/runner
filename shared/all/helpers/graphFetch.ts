// One Microsoft Graph request that waits out throttling.
//
// Graph answers 429 (and 503 under load) with a `Retry-After` header that says
// how long to stay away. Retrying before that is the one thing that makes
// throttling worse: the retry is throttled too and extends the penalty. Every
// Graph caller goes through here (the server vault, the index service, the
// runner's device-code flow) so none of them can forget the header.

// Retries after the first attempt. A caller that is still throttled after this
// many waits gets the last response back and reports it like any other failure.
export const GRAPH_MAX_RETRIES = 3;
// The longest single wait. Graph can ask for minutes; a request a person is
// waiting on must give up and say so before that.
export const GRAPH_MAX_WAIT_MS = 30_000;
// Used when a throttled response carries no usable Retry-After: doubled per
// attempt, still under the cap above.
const GRAPH_BACKOFF_BASE_MS = 1_000;

const MS_PER_SECOND = 1000;
const THROTTLED_STATUSES: ReadonlySet<number> = new Set([429, 503]);

const isGraphThrottled = (status: number): boolean =>
  THROTTLED_STATUSES.has(status);

/**
 * How long a throttled response asks us to wait, capped. `Retry-After` is
 * either a number of seconds or an HTTP date; with neither, back off
 * exponentially from the attempt number (0 for the first retry).
 */
export const graphRetryDelayMs = (
  retryAfter: string | null,
  attempt: number,
  maxWaitMs: number = GRAPH_MAX_WAIT_MS,
  now: number = Date.now()
): number => {
  const header = retryAfter?.trim();
  if (header) {
    const seconds = Number(header);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.min(seconds * MS_PER_SECOND, maxWaitMs);
    }
    const at = Date.parse(header);
    if (Number.isFinite(at)) {
      return Math.min(Math.max(at - now, 0), maxWaitMs);
    }
  }
  return Math.min(GRAPH_BACKOFF_BASE_MS * 2 ** attempt, maxWaitMs);
};

type GraphFetchOptions = {
  // Per attempt, not for the whole call: an `AbortSignal.timeout` passed in
  // `init` would be spent by the first attempt and abort every retry.
  timeoutMs?: number;
  maxRetries?: number;
  maxWaitMs?: number;
  // Test seams.
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
};

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/**
 * `fetch`, except that a 429 or 503 waits for `Retry-After` and tries again.
 * Returns whatever response the last attempt got, so the caller's own `res.ok`
 * handling stays as it was. The body must be replayable (a string or a typed
 * array, never a stream).
 */
export async function graphFetch(
  url: string,
  init: RequestInit = {},
  {
    timeoutMs,
    maxRetries = GRAPH_MAX_RETRIES,
    maxWaitMs = GRAPH_MAX_WAIT_MS,
    fetchImpl = fetch,
    sleep = defaultSleep
  }: GraphFetchOptions = {}
): Promise<Response> {
  for (let attempt = 0; ; attempt++) {
    const res = await fetchImpl(url, {
      ...init,
      ...(timeoutMs ? { signal: AbortSignal.timeout(timeoutMs) } : {})
    });
    if (!isGraphThrottled(res.status) || attempt >= maxRetries) return res;
    const wait = graphRetryDelayMs(
      res.headers.get('retry-after'),
      attempt,
      maxWaitMs
    );
    // Release the connection; the throttled body is never read.
    await res.body?.cancel().catch(() => undefined);
    await sleep(wait);
  }
}
