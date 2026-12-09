import { Octokit } from '@octokit/rest';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { GitHubForge, staticTokenProvider } from './github.js';
import { credentialKey } from './github-budget.js';
import {
  type ConditionalCache,
  cacheKeys,
  cacheStats,
  cacheStatsLine,
  conditionalRequestHook,
  createConditionalCache,
} from './github-cache.js';

type Sent = { method: string; url: string; headers: Record<string, string> };
type Reply = { status: number; headers?: Record<string, string>; body?: unknown };

/** A fake `fetch`: records each request and answers from `reply`. */
function fakeFetch(reply: (sent: Sent, n: number) => Reply) {
  const sent: Sent[] = [];
  const fetch = async (input: string | URL | Request, init: RequestInit = {}) => {
    const headers: Record<string, string> = {};
    new Headers(init.headers).forEach((v, k) => {
      headers[k] = v;
    });
    const s = { method: init.method ?? 'GET', url: String(input), headers };
    sent.push(s);
    const r = reply(s, sent.length);
    const body = r.status === 304 || r.body === undefined ? null : JSON.stringify(r.body);
    const res = new Response(body, {
      status: r.status,
      headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...r.headers },
    });
    // A real fetch's response knows its URL; Octokit's paginator reads it for wrapped lists.
    Object.defineProperty(res, 'url', { value: s.url });
    return res;
  };
  return { fetch, sent };
}

/** A real Octokit with the hook installed, keyed by `token`'s hash. */
function client(cache: ConditionalCache, fetch: unknown, token = 'tok-a') {
  const o = new Octokit({ auth: token, request: { fetch } });
  const key = credentialKey(token);
  o.hook.wrap(
    'request',
    conditionalRequestHook(cache, () => key),
  );
  return o;
}

/** Answers 304 when the request carries the matching validator, else 200 with it. */
function etagServer(etag: string, body: unknown) {
  return (s: Sent): Reply =>
    s.headers['if-none-match'] === etag
      ? { status: 304 }
      : { status: 200, headers: { etag }, body };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

const pull = { owner: 'o', repo: 'r', pull_number: 5 };

describe('conditional GETs through a real Octokit', () => {
  test('a repeat GET sends the stored etag and a 304 returns the first data as a 200', async () => {
    const cache = createConditionalCache();
    const { fetch, sent } = fakeFetch(etagServer('"abc"', { number: 5, title: 'first' }));
    const o = client(cache, fetch);
    const first = await o.rest.pulls.get(pull);
    const second = await o.rest.pulls.get(pull);
    expect(sent[0]?.headers['if-none-match']).toBeUndefined();
    expect(sent[1]?.headers['if-none-match']).toBe('"abc"');
    expect(second.status).toBe(200);
    expect(second.data).toEqual({ number: 5, title: 'first' });
    expect(first.data).toEqual(second.data);
    expect(cacheStats(cache)).toEqual({ hits: 1, misses: 1, entries: 1 });
  });

  test('a caller mutating its data does not change what the cache serves', async () => {
    const cache = createConditionalCache();
    const { fetch } = fakeFetch(etagServer('"abc"', { number: 5 }));
    const o = client(cache, fetch);
    const first = await o.rest.pulls.get(pull);
    (first.data as { number: number }).number = 99;
    expect((await o.rest.pulls.get(pull)).data).toEqual({ number: 5 });
  });

  test('with only last-modified stored, if-modified-since is sent', async () => {
    const cache = createConditionalCache();
    const when = 'Wed, 09 Dec 2026 10:00:00 GMT';
    const { fetch, sent } = fakeFetch((s) =>
      s.headers['if-modified-since'] === when
        ? { status: 304 }
        : { status: 200, headers: { 'last-modified': when }, body: { n: 1 } },
    );
    const o = client(cache, fetch);
    await o.rest.pulls.get(pull);
    const again = await o.rest.pulls.get(pull);
    expect(sent[1]?.headers['if-modified-since']).toBe(when);
    expect(sent[1]?.headers['if-none-match']).toBeUndefined();
    expect(again).toMatchObject({ status: 200, data: { n: 1 } });
    expect(cacheStats(cache)).toEqual({ hits: 1, misses: 1, entries: 1 });
  });

  test('a different accept header is a separate key', async () => {
    const cache = createConditionalCache();
    const { fetch, sent } = fakeFetch(etagServer('"abc"', { n: 1 }));
    const o = client(cache, fetch);
    await o.rest.pulls.get(pull);
    await o.rest.pulls.get({ ...pull, headers: { accept: 'application/vnd.github.raw+json' } });
    expect(sent[1]?.headers.accept).toBe('application/vnd.github.raw+json');
    expect(sent[1]?.headers['if-none-match']).toBeUndefined();
    expect(cacheStats(cache)).toEqual({ hits: 0, misses: 2, entries: 2 });
  });

  test('the query string is part of the key', async () => {
    const cache = createConditionalCache();
    // A page with `rel="next"` is stored (a page without one never is), so keying is observable.
    const next = '<https://api.github.com/repos/o/r/issues?page=2>; rel="next"';
    const { fetch, sent } = fakeFetch((s) =>
      s.headers['if-none-match'] === '"abc"'
        ? { status: 304, headers: { link: next } }
        : { status: 200, headers: { etag: '"abc"', link: next }, body: [{ number: 1 }] },
    );
    const o = client(cache, fetch);
    await o.rest.issues.listForRepo({ owner: 'o', repo: 'r', labels: 'a' });
    expect(cacheStats(cache).entries).toBe(1);
    await o.rest.issues.listForRepo({ owner: 'o', repo: 'r', labels: 'b' });
    expect(sent[1]?.url).toContain('labels=b');
    expect(sent[1]?.headers['if-none-match']).toBeUndefined();
    await o.rest.issues.listForRepo({ owner: 'o', repo: 'r', labels: 'a' });
    expect(sent[2]?.url).toContain('labels=a');
    expect(sent[2]?.headers['if-none-match']).toBe('"abc"');
  });
});

describe('credential partition (D1)', () => {
  test("credential B's identical request carries no validator and gets B's own answer", async () => {
    const cache = createConditionalCache();
    const { fetch, sent } = fakeFetch((s) => {
      const who = s.headers.authorization === 'token tok-a' ? 'A' : 'B';
      if (s.headers['if-none-match'] === `"${who}"`) return { status: 304 };
      return { status: 200, headers: { etag: `"${who}"` }, body: { who } };
    });
    await client(cache, fetch, 'tok-a').rest.pulls.get(pull);
    const b = await client(cache, fetch, 'tok-b').rest.pulls.get(pull);
    expect(sent[1]?.headers.authorization).toBe('token tok-b');
    expect(sent[1]?.headers['if-none-match']).toBeUndefined();
    expect(b.data).toEqual({ who: 'B' });
    expect(cacheStats(cache)).toEqual({ hits: 0, misses: 2, entries: 2 });
  });

  test('the raw token never appears in a cache key, through either forge mode', async () => {
    const token = 'ghp_' + 'Q'.repeat(36);
    const cache = createConditionalCache();
    const { fetch } = fakeFetch(etagServer('"abc"', { default_branch: 'main' }));
    vi.stubGlobal('fetch', fetch);
    await new GitHubForge('o', 'r', token, { conditionalCache: cache }).getDefaultBranch();
    await new GitHubForge('o', 'r2', staticTokenProvider(token), {
      conditionalCache: cache,
    }).getDefaultBranch();
    const keys = cacheKeys(cache);
    expect(keys).toHaveLength(2);
    for (const k of keys) expect(k).not.toContain(token);
  });
});

describe('fail closed (D2)', () => {
  test('a 304 with no stored entry retries once unconditionally and returns that answer', async () => {
    const cache = createConditionalCache();
    let calls = 0;
    const { fetch, sent } = fakeFetch((s) => {
      calls += 1;
      if (calls === 2) {
        // Evicted between send and answer.
        cache.entries.clear();
        return { status: 304 };
      }
      return s.headers['if-none-match']
        ? { status: 304 }
        : { status: 200, headers: { etag: '"abc"' }, body: { n: calls } };
    });
    const o = client(cache, fetch);
    await o.rest.pulls.get(pull);
    const res = await o.rest.pulls.get(pull);
    expect(sent).toHaveLength(3);
    expect(sent[1]?.headers['if-none-match']).toBe('"abc"');
    expect(sent[2]?.headers['if-none-match']).toBeUndefined();
    expect(res).toMatchObject({ status: 200, data: { n: 3 } });
  });

  test('a 304 to an unconditional retry reaches the caller as an error, never empty data', async () => {
    const cache = createConditionalCache();
    const { fetch, sent } = fakeFetch(() => ({ status: 304 }));
    const o = client(cache, fetch);
    await expect(o.rest.pulls.get(pull)).rejects.toMatchObject({ status: 304 });
    expect(sent).toHaveLength(2);
    expect(sent.every((s) => s.headers['if-none-match'] === undefined)).toBe(true);
  });

  test('a 500 after a cached 200 reaches the caller and removes the entry', async () => {
    const cache = createConditionalCache();
    const { fetch, sent } = fakeFetch((_s, n) =>
      n === 2
        ? { status: 500, body: { message: 'boom' } }
        : { status: 200, headers: { etag: '"abc"' }, body: { n } },
    );
    const o = client(cache, fetch);
    await o.rest.pulls.get(pull);
    expect(cacheStats(cache).entries).toBe(1);
    await expect(o.rest.pulls.get(pull)).rejects.toMatchObject({ status: 500 });
    expect(cacheStats(cache).entries).toBe(0);
    await o.rest.pulls.get(pull);
    expect(sent[2]?.headers['if-none-match']).toBeUndefined();
    expect(cacheStats(cache)).toEqual({ hits: 0, misses: 3, entries: 1 });
  });

  test('a 200 without a validator removes the earlier entry', async () => {
    const cache = createConditionalCache();
    const { fetch } = fakeFetch((_s, n) =>
      n === 1 ? { status: 200, headers: { etag: '"abc"' }, body: {} } : { status: 200, body: {} },
    );
    const o = client(cache, fetch);
    await o.rest.pulls.get(pull);
    await o.rest.pulls.get(pull);
    expect(cacheStats(cache).entries).toBe(0);
  });
});

describe('what is never cached', () => {
  test('POST passes through with no validator and no stored entry', async () => {
    const cache = createConditionalCache();
    const { fetch, sent } = fakeFetch(() => ({
      status: 201,
      headers: { etag: '"p"' },
      body: { number: 1 },
    }));
    const o = client(cache, fetch);
    await o.rest.issues.create({ owner: 'o', repo: 'r', title: 't' });
    await o.rest.issues.create({ owner: 'o', repo: 'r', title: 't' });
    expect(sent.map((s) => s.method)).toEqual(['POST', 'POST']);
    expect(sent.every((s) => s.headers['if-none-match'] === undefined)).toBe(true);
    expect(cacheStats(cache)).toEqual({ hits: 0, misses: 0, entries: 0 });
  });

  test('GraphQL passes through with no validator and no stored entry', async () => {
    const cache = createConditionalCache();
    const { fetch, sent } = fakeFetch(() => ({
      status: 200,
      headers: { etag: '"g"' },
      body: { data: { viewer: { login: 'me' } } },
    }));
    const o = client(cache, fetch);
    await o.graphql('{ viewer { login } }');
    await o.graphql('{ viewer { login } }');
    expect(sent).toHaveLength(2);
    expect(sent.every((s) => s.headers['if-none-match'] === undefined)).toBe(true);
    expect(cacheStats(cache)).toEqual({ hits: 0, misses: 0, entries: 0 });
  });
});

describe('least-recently-used eviction', () => {
  const get = (o: Octokit, n: number) => o.rest.pulls.get({ ...pull, pull_number: n });
  const server = (s: Sent): Reply => {
    const etag = `"${s.url.split('/').pop()}"`;
    return s.headers['if-none-match'] === etag
      ? { status: 304 }
      : { status: 200, headers: { etag }, body: { url: s.url } };
  };

  test('three distinct GETs with maxEntries 2 evict the least recently used', async () => {
    const cache = createConditionalCache({ maxEntries: 2 });
    const { fetch, sent } = fakeFetch(server);
    const o = client(cache, fetch);
    await get(o, 1);
    await get(o, 2);
    await get(o, 3);
    expect(cacheStats(cache).entries).toBe(2);
    await get(o, 1);
    expect(sent[3]?.headers['if-none-match']).toBeUndefined();
  });

  test('a 304 hit keeps its entry', async () => {
    const cache = createConditionalCache({ maxEntries: 2 });
    const { fetch, sent } = fakeFetch(server);
    const o = client(cache, fetch);
    await get(o, 1);
    await get(o, 2);
    await get(o, 1); // 304: 1 is now the most recent, 2 the least.
    await get(o, 3); // evicts 2
    await get(o, 1);
    expect(sent[4]?.headers['if-none-match']).toBe('"1"');
    await get(o, 2);
    expect(sent[5]?.headers['if-none-match']).toBeUndefined();
    expect(cacheStats(cache)).toEqual({ hits: 2, misses: 4, entries: 2 });
  });

  test('maxEntries must be a positive integer', () => {
    expect(() => createConditionalCache({ maxEntries: 0 })).toThrow();
  });
});

describe('pagination', () => {
  test('a non-final page is cached under its own URL and comes back from a 304', async () => {
    const cache = createConditionalCache();
    const { fetch, sent } = fakeFetch((s) => {
      const page2 = s.url.includes('page=2');
      const etag = page2 ? '"p2"' : '"p1"';
      if (s.headers['if-none-match'] === etag) return { status: 304 };
      return {
        status: 200,
        headers: {
          etag,
          ...(page2
            ? {}
            : { link: '<https://api.github.com/repos/o/r/pulls?per_page=1&page=2>; rel="next"' }),
        },
        body: [{ number: page2 ? 2 : 1 }],
      };
    });
    const o = client(cache, fetch);
    const read = () => o.paginate(o.rest.pulls.list, { owner: 'o', repo: 'r', per_page: 1 });
    expect((await read()).map((p) => p.number)).toEqual([1, 2]);
    expect(cacheStats(cache)).toEqual({ hits: 0, misses: 2, entries: 1 });
    expect((await read()).map((p) => p.number)).toEqual([1, 2]);
    // The final page (no rel="next") is never stored, so it is asked for unconditionally.
    expect(sent.slice(2).map((s) => s.headers['if-none-match'])).toEqual(['"p1"', undefined]);
    expect(cacheStats(cache)).toEqual({ hits: 1, misses: 3, entries: 1 });
  });

  /** Page 1 holds one item and never changes; once `grown`, it links to page 2. */
  function growingServer(
    page1Body: unknown,
    page2Body: unknown,
    state: { grown: boolean; linkOn304?: boolean },
    path: string,
  ) {
    const next = `<https://api.github.com${path}?per_page=1&page=2>; rel="next"`;
    return fakeFetch((s) => {
      if (s.url.includes('page=2'))
        return { status: 200, headers: { etag: '"p2"' }, body: page2Body };
      if (s.headers['if-none-match'] === '"p1"')
        return { status: 304, headers: state.linkOn304 && state.grown ? { link: next } : {} };
      return {
        status: 200,
        headers: { etag: '"p1"', ...(state.grown ? { link: next } : {}) },
        body: page1Body,
      };
    });
  }

  test('a list that grows past a full last page is read to its new end', async () => {
    const cache = createConditionalCache();
    const state = { grown: false };
    const { fetch } = growingServer(
      [{ number: 1 }],
      [{ number: 2 }],
      state,
      '/repos/o/r/issues/1/comments',
    );
    const o = client(cache, fetch);
    const read = () =>
      o.paginate(o.rest.issues.listComments, {
        owner: 'o',
        repo: 'r',
        issue_number: 1,
        per_page: 1,
      });
    expect((await read()).length).toBe(1);
    state.grown = true;
    expect((await read()).length).toBe(2);
  });

  test('a link header on a 304 is used over the stored one', async () => {
    const cache = createConditionalCache();
    // Page 1 is stored with rel="next" to a page 2 that is the end; the 304's link wins.
    const { fetch, sent } = fakeFetch((s) => {
      if (s.url.includes('page=3'))
        return { status: 200, headers: { etag: '"p3"' }, body: [{ number: 3 }] };
      if (s.url.includes('page=2'))
        return { status: 200, headers: { etag: '"p2"' }, body: [{ number: 2 }] };
      if (s.headers['if-none-match'] === '"p1"')
        return {
          status: 304,
          headers: {
            link: '<https://api.github.com/repos/o/r/pulls?per_page=1&page=3>; rel="next"',
          },
        };
      return {
        status: 200,
        headers: {
          etag: '"p1"',
          link: '<https://api.github.com/repos/o/r/pulls?per_page=1&page=2>; rel="next"',
        },
        body: [{ number: 1 }],
      };
    });
    const o = client(cache, fetch);
    const read = () => o.paginate(o.rest.pulls.list, { owner: 'o', repo: 'r', per_page: 1 });
    expect((await read()).map((p) => p.number)).toEqual([1, 2]);
    expect((await read()).map((p) => p.number)).toEqual([1, 3]);
    expect(sent[2]?.headers['if-none-match']).toBe('"p1"');
  });

  test('a grown list is read to its end when the 304 carries rel="next"', async () => {
    const cache = createConditionalCache();
    const state = { grown: false, linkOn304: true };
    const { fetch } = growingServer([{ number: 1 }], [{ number: 2 }], state, '/repos/o/r/pulls');
    const o = client(cache, fetch);
    const read = () => o.paginate(o.rest.pulls.list, { owner: 'o', repo: 'r', per_page: 1 });
    expect((await read()).map((p) => p.number)).toEqual([1]);
    state.grown = true;
    expect((await read()).map((p) => p.number)).toEqual([1, 2]);
    // And once page 1 carries rel="next", a 304 for it (with its link) still reaches page 2.
    expect((await read()).map((p) => p.number)).toEqual([1, 2]);
    expect(cacheStats(cache).hits).toBe(1);
  });

  test('a wrapped list (check runs) that grows past a full last page comes back complete', async () => {
    const cache = createConditionalCache();
    const state = { grown: false };
    const { fetch, sent } = growingServer(
      { total_count: 1, check_runs: [{ id: 1 }] },
      { total_count: 2, check_runs: [{ id: 2 }] },
      state,
      '/repos/o/r/commits/abc/check-runs',
    );
    const o = client(cache, fetch);
    const read = () =>
      o.paginate(o.rest.checks.listForRef, { owner: 'o', repo: 'r', ref: 'abc', per_page: 1 });
    expect((await read()).map((c) => c.id)).toEqual([1]);
    state.grown = true;
    expect((await read()).map((c) => c.id)).toEqual([1, 2]);
    expect(sent[1]?.headers['if-none-match']).toBeUndefined();
  });

  test('a single-resource GET with no link header is still answered from a 304', async () => {
    const cache = createConditionalCache();
    const { fetch, sent } = fakeFetch(etagServer('"pr"', { number: 5 }));
    const o = client(cache, fetch);
    await o.rest.pulls.get(pull);
    await o.rest.pulls.get(pull);
    expect(sent[1]?.headers['if-none-match']).toBe('"pr"');
    expect(cacheStats(cache)).toEqual({ hits: 1, misses: 1, entries: 1 });
  });

  test.each([
    ['a string token', () => 'tok-s'],
    ['a TokenProvider', () => staticTokenProvider('tok-p')],
  ])(
    'through a forge built with %s, a grown comment and review list comes back complete',
    async (_n, token) => {
      const cache = createConditionalCache();
      const full = Array.from({ length: 100 }, (_, i) => ({
        id: i + 1,
        user: { login: 'u', type: 'User' },
        body: `c${i + 1}`,
        state: 'COMMENTED',
        created_at: '',
        updated_at: '',
      }));
      let grown = false;
      const { fetch } = fakeFetch((s) => {
        if (s.url.includes('page=2'))
          return { status: 200, headers: { etag: '"p2"' }, body: [{ ...full[0], id: 101 }] };
        if (s.headers['if-none-match'] === '"p1"') return { status: 304 };
        const path = new URL(s.url).pathname;
        return {
          status: 200,
          headers: {
            etag: '"p1"',
            ...(grown
              ? { link: `<https://api.github.com${path}?per_page=100&page=2>; rel="next"` }
              : {}),
          },
          body: full,
        };
      });
      vi.stubGlobal('fetch', fetch);
      const forge = new GitHubForge('o', 'r', token(), { conditionalCache: cache });
      expect(await forge.listIssueComments(1)).toHaveLength(100);
      expect(await forge.listReviews(1)).toHaveLength(100);
      grown = true;
      expect(await forge.listIssueComments(1)).toHaveLength(101);
      expect(await forge.listReviews(1)).toHaveLength(101);
    },
  );
});

describe('GitHubForge installs the hook in both auth modes (D5)', () => {
  test.each([
    ['a string token', () => 'tok-s'],
    ['a TokenProvider', () => staticTokenProvider('tok-p')],
  ])('two reads through a forge built with %s yield one cache hit', async (_name, token) => {
    const cache = createConditionalCache();
    const { fetch, sent } = fakeFetch(etagServer('"r"', { default_branch: 'main' }));
    vi.stubGlobal('fetch', fetch);
    const forge = new GitHubForge('o', 'r', token(), { conditionalCache: cache });
    expect(await forge.getDefaultBranch()).toBe('main');
    expect(await forge.getDefaultBranch()).toBe('main');
    expect(sent[1]?.headers['if-none-match']).toBe('"r"');
    expect(cacheStats(cache)).toEqual({ hits: 1, misses: 1, entries: 1 });
  });

  test("a provider's rotated token never reads the old token's entry", async () => {
    const cache = createConditionalCache();
    const { fetch, sent } = fakeFetch(etagServer('"r"', { default_branch: 'main' }));
    vi.stubGlobal('fetch', fetch);
    let value = 'tok-1';
    const forge = new GitHubForge(
      'o',
      'r',
      { token: () => Promise.resolve(value) },
      {
        conditionalCache: cache,
      },
    );
    await forge.getDefaultBranch();
    value = 'tok-2';
    await forge.getDefaultBranch();
    expect(sent[1]?.headers.authorization).toBe('token tok-2');
    expect(sent[1]?.headers['if-none-match']).toBeUndefined();
  });
});

test('cacheStatsLine reports each counter’s change since the previous pass', async () => {
  const cache = createConditionalCache();
  const { fetch } = fakeFetch(etagServer('"abc"', {}));
  const o = client(cache, fetch);
  let prev = cacheStats(cache);
  await o.rest.pulls.get(pull);
  const one = cacheStatsLine(cache, prev);
  expect(one.line).toBe('github conditional cache: 0 hits, 1 misses, 1 entries');
  prev = one.stats;
  await o.rest.pulls.get(pull);
  await o.rest.pulls.get(pull);
  expect(cacheStatsLine(cache, prev).line).toBe(
    'github conditional cache: 2 hits, 0 misses, 1 entries',
  );
});
