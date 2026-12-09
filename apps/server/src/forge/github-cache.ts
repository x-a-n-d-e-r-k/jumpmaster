/**
 * Conditional GETs for the GitHub forge (issue #994). GitHub doesn't count a request answered
 * `304 Not Modified` against the REST rate limit, so a REST GET carries the validator of its last
 * 200 (`if-none-match`, or `if-modified-since`), and a 304 is answered from the cache as the 200 it
 * stands for. The exception is a list page without `rel="next"` (see `mayEndList`): it is never
 * stored, so it is always requested without a validator. One cache per process, its entries
 * partitioned by credential key: a SHA-256 of the credential, never the credential, so one
 * identity's reads are never served to another.
 */

import { Octokit } from '@octokit/rest';

/**
 * Octokit's own endpoint parser (it expands the URL template and query from merged options). A
 * hook's `request` is only the bare method when no other hook wraps it, so it is not read there.
 */
const parseEndpoint: (options: Options) => Parsed = new Octokit().request.endpoint.parse as never;

type CachedResponse = {
  status: number;
  url: string;
  headers: Record<string, unknown>;
  data: unknown;
};

type Entry = {
  etag: string | null;
  lastModified: string | null;
  response: CachedResponse;
};

export type ConditionalCache = {
  readonly maxEntries: number;
  /** Insertion order is recency: the first key is the least recently used. */
  readonly entries: Map<string, Entry>;
  hits: number;
  misses: number;
};

export const DEFAULT_MAX_ENTRIES = 2000;

export function createConditionalCache(opts: { maxEntries?: number } = {}): ConditionalCache {
  const max = opts.maxEntries ?? DEFAULT_MAX_ENTRIES;
  if (!Number.isInteger(max) || max < 1)
    throw new Error('createConditionalCache: maxEntries must be a positive integer');
  return { maxEntries: max, entries: new Map(), hits: 0, misses: 0 };
}

/** The process's cache, shared by every `GitHubForge`. */
export const sharedConditionalCache: ConditionalCache = createConditionalCache();

export type CacheStats = { hits: number; misses: number; entries: number };

/** Hits are 304s served from the cache; misses are GETs answered with anything else. */
export function cacheStats(cache: ConditionalCache): CacheStats {
  return { hits: cache.hits, misses: cache.misses, entries: cache.entries.size };
}

/** The cache's keys, for tests: each is a credential key, a method, a URL and an accept header. */
export function cacheKeys(cache: ConditionalCache): string[] {
  return [...cache.entries.keys()];
}

/**
 * The per-pass log line: each counter's change since `prev`, and the entry count now. Returns the
 * line and the stats to pass next time.
 */
export function cacheStatsLine(
  cache: ConditionalCache,
  prev: CacheStats,
): { line: string; stats: CacheStats } {
  const stats = cacheStats(cache);
  return {
    line:
      `github conditional cache: ${stats.hits - prev.hits} hits, ` +
      `${stats.misses - prev.misses} misses, ${stats.entries} entries`,
    stats,
  };
}

function touch(cache: ConditionalCache, key: string, entry: Entry): void {
  cache.entries.delete(key);
  cache.entries.set(key, entry);
}

function store(cache: ConditionalCache, key: string, entry: Entry): void {
  touch(cache, key, entry);
  while (cache.entries.size > cache.maxEntries) {
    const oldest = cache.entries.keys().next().value;
    if (oldest === undefined) break;
    cache.entries.delete(oldest);
  }
}

function header(headers: Record<string, unknown> | undefined, name: string): string | null {
  if (!headers) return null;
  for (const [k, v] of Object.entries(headers))
    if (k.toLowerCase() === name && typeof v === 'string' && v !== '') return v;
  return null;
}

/** A copy of `headers` with every conditional header removed, whatever its case. */
function withoutConditionals(headers: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(headers)) {
    const lower = k.toLowerCase();
    if (lower !== 'if-none-match' && lower !== 'if-modified-since') out[k] = v;
  }
  return out;
}

type Options = {
  method?: string;
  url?: string;
  headers?: Record<string, unknown>;
  request?: { parseSuccessResponseBody?: boolean };
  [k: string]: unknown;
};
type Parsed = { method: string; url: string; headers: Record<string, unknown> };
type Response = { status: number; url: string; headers: Record<string, unknown>; data: unknown };
type RequestFn = (options: Options) => Promise<Response>;

const isGraphql = (url: string): boolean => /\/graphql(\?|$)/.test(url);

const statusOf = (err: unknown): number | undefined =>
  (err as { status?: unknown } | null)?.status as number | undefined;

const RATE_LIMIT_HEADER = /^x-ratelimit-/i;

/** Headers a 304 carries that are current, so they replace the stored answer's. */
const FRESH_HEADER = (name: string): boolean =>
  RATE_LIMIT_HEADER.test(name) || name.toLowerCase() === 'link';

/**
 * Whether `data` is a page of a list, judged the way Octokit's paginator judges it: a bare array,
 * or an object that wraps one (`{ total_count, check_runs }`, `{ total_count, jobs }`) and is not
 * a resource of its own (no `url`). A single resource (a pull, a repository) is neither.
 */
function isListPage(data: unknown): boolean {
  if (Array.isArray(data)) return true;
  if (data === null || typeof data !== 'object') return false;
  return ('total_count' in data || 'total_commits' in data) && !('url' in data);
}

const hasNextPage = (headers: Record<string, unknown>): boolean =>
  /rel="next"/.test(header(headers, 'link') ?? '');

/**
 * A list page with no `rel="next"` may be the end of a list, and GitHub's validator follows the
 * page's body, not its `Link` header: once a full last page gains a successor, a 304 for it would
 * replay the stored "no next page" and end pagination early. Such a page is never stored, so it is
 * always asked for without a validator.
 *
 * This excludes every list page without `rel="next"`, short last pages included, so every
 * single-page list read is unconditional. Only a full last page is at risk, but the cache cannot
 * tell a full one from a short one reliably across endpoints: some cap or ignore `per_page`, and
 * their default page sizes differ, so a page shorter than the requested `per_page` may be full.
 */
const mayEndList = (res: Response): boolean => isListPage(res.data) && !hasNextPage(res.headers);

/**
 * The wrapper for Octokit's `hook.wrap('request', …)`. `credentialKey` names the request's
 * credential as a SHA-256 (never the credential); it is handed the request's headers, so a
 * per-request token set by an outer hook can be keyed too.
 */
export function conditionalRequestHook(
  cache: ConditionalCache,
  credentialKey: (headers: Record<string, unknown>) => string | Promise<string>,
) {
  return async <O, R>(request: (options: O) => R | Promise<R>, options: O): Promise<R> => {
    const send = request as unknown as RequestFn;
    const opts = options as Options;
    const parsed = parseEndpoint(opts);
    // Only a REST GET whose body Octokit parses is cached; everything else passes untouched.
    if (
      parsed.method.toUpperCase() !== 'GET' ||
      isGraphql(parsed.url) ||
      opts.request?.parseSuccessResponseBody === false
    )
      return await request(options);

    const accept = header(parsed.headers, 'accept') ?? '';
    const key = [await credentialKey(parsed.headers), 'GET', parsed.url, accept].join('\n');
    const base = withoutConditionals(opts.headers ?? {});
    const entry = cache.entries.get(key);
    const conditional: Record<string, unknown> = {};
    if (entry?.etag) conditional['if-none-match'] = entry.etag;
    else if (entry?.lastModified) conditional['if-modified-since'] = entry.lastModified;

    const remember = (res: Response): Response => {
      cache.misses += 1;
      const etag = header(res.headers, 'etag');
      const lastModified = header(res.headers, 'last-modified');
      if (res.status === 200 && (etag || lastModified) && !mayEndList(res))
        store(cache, key, {
          etag,
          lastModified,
          response: {
            status: res.status,
            url: res.url,
            headers: { ...res.headers },
            data: structuredClone(res.data),
          },
        });
      else cache.entries.delete(key);
      return res;
    };

    let res: Response;
    try {
      // Every hook shares one options object (before-after-hook binds it to the inner method), so
      // headers are set on it, never passed as a new argument.
      opts.headers = { ...base, ...conditional };
      res = await send(opts);
    } catch (err) {
      if (statusOf(err) !== 304) {
        cache.misses += 1;
        cache.entries.delete(key);
        throw err;
      }
      const held = cache.entries.get(key);
      if (!held) {
        // Nothing to answer from (evicted, or never stored): ask once more, unconditionally.
        try {
          opts.headers = base;
          return remember(await send(opts)) as R;
        } catch (retryErr) {
          cache.misses += 1;
          cache.entries.delete(key);
          throw retryErr;
        }
      }
      cache.hits += 1;
      touch(cache, key, held);
      // The 304's own rate-limit and pagination headers are current; the rest are the cached
      // answer's. A stored header is dropped in favour of the 304's whatever their case.
      const fresh = (err as { response?: { headers?: Record<string, unknown> } }).response?.headers;
      const headers = { ...held.response.headers };
      for (const [k, v] of Object.entries(fresh ?? {}))
        if (FRESH_HEADER(k)) {
          for (const old of Object.keys(headers))
            if (old.toLowerCase() === k.toLowerCase()) delete headers[old];
          headers[k] = v;
        }
      return {
        status: 200,
        url: held.response.url,
        headers,
        data: structuredClone(held.response.data),
      } as R;
    }
    return remember(res) as R;
  };
}
