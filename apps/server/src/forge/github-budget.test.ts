import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { appBudgetIdentity, GitHubForge, staticTokenProvider } from './github.js';
import {
  blockedUntil,
  budgetSnapshot,
  credentialKey,
  noteHeaders,
  noteLimited,
  resetBudgets,
  STALE_BUDGET_MS,
  UNKNOWN_RESET_BLOCK_MS,
} from './github-budget.js';

const TOKEN = 'ghp_' + 'abcdefghijklmnopqrstuvwxyz0123456789';
const NOW = new Date('2026-12-06T22:50:00Z');
const RESET = Date.parse('2026-12-06T23:06:00Z') / 1000;

type Reply = { status: number; headers?: Record<string, string>; body?: unknown };

/** A fake `fetch` answering each request with the next reply (the last one repeats). */
function stubFetch(replies: Reply[]): string[] {
  const seen: string[] = [];
  vi.stubGlobal('fetch', async (input: string | URL | Request) => {
    seen.push(String(input instanceof Request ? input.url : input));
    const r = replies[Math.min(seen.length - 1, replies.length - 1)] as Reply;
    return new Response(JSON.stringify(r.body ?? {}), {
      status: r.status,
      headers: { 'content-type': 'application/json', ...r.headers },
    });
  });
  return seen;
}

beforeEach(() => {
  resetBudgets();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const limitedBody = { message: 'API rate limit exceeded for user ID 1.' };

describe('noteLimited through a real GitHubForge', () => {
  test('403 with remaining 0 blocks until x-ratelimit-reset', async () => {
    stubFetch([
      {
        status: 403,
        headers: {
          'x-ratelimit-limit': '5000',
          'x-ratelimit-remaining': '0',
          'x-ratelimit-reset': String(RESET),
        },
        body: { message: 'Forbidden' },
      },
    ]);
    const f = new GitHubForge('o', 'r', TOKEN);
    await expect(f.getDefaultBranch()).rejects.toThrow();
    expect(blockedUntil(f.budgetKey, NOW)?.toISOString()).toBe('2026-12-06T23:06:00.000Z');
    const [row] = budgetSnapshot();
    expect(row).toMatchObject({ limit: 5000, remaining: 0, lastLimitedAt: NOW.toISOString() });
  });

  test('429 with retry-after: 30 blocks for 30 seconds', async () => {
    stubFetch([{ status: 429, headers: { 'retry-after': '30' }, body: { message: 'slow down' } }]);
    const f = new GitHubForge('o', 'r', TOKEN);
    await expect(f.getDefaultBranch()).rejects.toThrow();
    expect(blockedUntil(f.budgetKey, NOW)?.getTime()).toBe(NOW.getTime() + 30_000);
  });

  test('403 with only a "rate limit" message blocks for the short fallback, never unbounded', async () => {
    stubFetch([{ status: 403, body: { message: 'You have exceeded a secondary rate limit.' } }]);
    const f = new GitHubForge('o', 'r', TOKEN);
    await expect(f.getDefaultBranch()).rejects.toThrow();
    expect(blockedUntil(f.budgetKey, NOW)?.getTime()).toBe(NOW.getTime() + UNKNOWN_RESET_BLOCK_MS);
  });

  test('a 403 that is no rate limit (a permission error) does not block', async () => {
    stubFetch([
      {
        status: 403,
        headers: { 'x-ratelimit-limit': '5000', 'x-ratelimit-remaining': '4990' },
        body: { message: 'Resource not accessible by personal access token' },
      },
    ]);
    const f = new GitHubForge('o', 'r', TOKEN);
    await expect(f.getDefaultBranch()).rejects.toThrow('Resource not accessible');
    expect(blockedUntil(f.budgetKey, NOW)).toBeNull();
    // Its headers are still recorded: the budget is known, and was never limited.
    expect(budgetSnapshot()).toEqual([
      expect.objectContaining({ remaining: 4990, blockedUntil: null, lastLimitedAt: null }),
    ]);
  });

  test('GraphQL responses are recorded too', async () => {
    stubFetch([
      {
        status: 200,
        headers: { 'x-ratelimit-limit': '5000', 'x-ratelimit-remaining': '4321' },
        body: { data: { repository: {} } },
      },
    ]);
    const f = new GitHubForge('o', 'r', TOKEN);
    await f.addBlockedBy(1, 2).catch(() => undefined);
    expect(budgetSnapshot()[0]).toMatchObject({ remaining: 4321 });
  });
});

describe('blockedUntil', () => {
  test('is null at exactly the reset time, and the time one second before', () => {
    const key = credentialKey(TOKEN);
    const reset = new Date(RESET * 1000);
    noteLimited(
      key,
      Object.assign(new Error('x'), {
        status: 403,
        response: { headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(RESET) } },
      }),
      NOW,
    );
    expect(blockedUntil(key, new Date(reset.getTime() - 1000))).toEqual(reset);
    expect(blockedUntil(key, reset)).toBeNull();
  });
});

describe('D5 sibling parity', () => {
  test('a token forge and an app installation forge record the same fake response', async () => {
    const headers = {
      'x-ratelimit-limit': '5000',
      'x-ratelimit-remaining': '4500',
      'x-ratelimit-reset': String(RESET),
    };
    stubFetch([{ status: 200, headers, body: { default_branch: 'main' } }]);
    const pat = new GitHubForge('o', 'r', TOKEN);
    const app = new GitHubForge(
      'o',
      'r',
      staticTokenProvider('ghs_' + 'installationtoken0123456789'),
      {
        identity: { kind: 'app', slug: 'jm-author', appId: '42' },
      },
    );
    expect(app.budgetKey).not.toBe(pat.budgetKey);
    await pat.getDefaultBranch();
    await app.getDefaultBranch();
    const rows = budgetSnapshot();
    expect(rows).toHaveLength(2);
    const strip = ({ key: _k, ...rest }: (typeof rows)[number]) => rest;
    expect(strip(rows[0] as (typeof rows)[number])).toEqual(
      strip(rows[1] as (typeof rows)[number]),
    );
    expect(rows[0]).toMatchObject({
      limit: 5000,
      remaining: 4500,
      resetAt: '2026-12-06T23:06:00.000Z',
    });
  });
});

describe('keys', () => {
  test('a key is a SHA-256 of the credential, shortened in the snapshot; no raw token anywhere', () => {
    const key = credentialKey(TOKEN);
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    expect(new GitHubForge('o', 'r', TOKEN).budgetKey).toBe(key);
    noteHeaders(key, { 'x-ratelimit-limit': '5000', 'x-ratelimit-remaining': '1' });
    const text = JSON.stringify(budgetSnapshot());
    expect(budgetSnapshot()[0]?.key).toBe(key.slice(0, 8));
    expect(text).not.toContain(TOKEN);
    expect(key).not.toContain(TOKEN);
  });
});

describe('stable keys for short-lived forges', () => {
  const headers = { 'x-ratelimit-limit': '5000', 'x-ratelimit-remaining': '4000' };
  const identity = { kind: 'app' as const, slug: 'jm-author', appId: '42' };

  test('an app forge keys by its identity, not by each minted token: one row for every push', async () => {
    stubFetch([{ status: 200, headers, body: { default_branch: 'main' } }]);
    const server = new GitHubForge('o', 'r', staticTokenProvider('ghs_' + 'server0123456789'), {
      identity,
    });
    const keys = new Set<string>([server.budgetKey]);
    for (let i = 0; i < 5; i += 1) {
      const minted = 'ghs_' + `pushtoken${i}`.padEnd(36, 'x');
      const push = new GitHubForge('o', 'r', minted, { identity });
      await push.getDefaultBranch();
      keys.add(push.budgetKey);
      expect(push.budgetKey).not.toBe(credentialKey(minted));
    }
    expect(keys.size).toBe(1);
    expect(budgetSnapshot()).toHaveLength(1);
    expect(server.budgetKey).toBe(credentialKey(appBudgetIdentity('o', '42', 'jm-author')));
  });

  test('a provider forge without an identity keeps one key per repository across rebuilds', async () => {
    stubFetch([{ status: 200, headers, body: { default_branch: 'main' } }]);
    const build = () =>
      new GitHubForge('o', 'r', staticTokenProvider('ghs_' + 'readtoken0123456789'));
    const a = build();
    const b = build();
    expect(a.budgetKey).toBe(b.budgetKey);
    await a.getDefaultBranch();
    await b.getDefaultBranch();
    expect(budgetSnapshot()).toHaveLength(1);
  });

  test('a budget identity names the key of a provider forge', () => {
    const f = new GitHubForge('o', 'r', staticTokenProvider('ghs_' + 'readtoken0123456789'), {
      budgetIdentity: appBudgetIdentity('o', '42', 'jm-author'),
    });
    expect(f.budgetKey).toBe(credentialKey(appBudgetIdentity('o', '42', 'jm-author')));
  });
});

describe('stale rows', () => {
  test('a stale row is not in the snapshot even when no new key is recorded', () => {
    noteHeaders('a'.repeat(64), { 'x-ratelimit-limit': '5000', 'x-ratelimit-remaining': '1' });
    noteHeaders('b'.repeat(64), { 'x-ratelimit-limit': '5000', 'x-ratelimit-remaining': '4000' });
    vi.setSystemTime(NOW.getTime() + STALE_BUDGET_MS + 1000);
    // Only the live credential is used again; no new key appears.
    noteHeaders('b'.repeat(64), { 'x-ratelimit-limit': '5000', 'x-ratelimit-remaining': '3990' });
    expect(budgetSnapshot().map((r) => r.key)).toEqual(['bbbbbbbb']);
  });

  test('the snapshot judges staleness at the time it is given', () => {
    noteHeaders('a'.repeat(64), { 'x-ratelimit-remaining': '1' });
    expect(budgetSnapshot(new Date(NOW.getTime() + STALE_BUDGET_MS)).map((r) => r.key)).toEqual([
      'aaaaaaaa',
    ]);
    expect(budgetSnapshot(new Date(NOW.getTime() + STALE_BUDGET_MS + 1))).toEqual([]);
  });

  test('with no new key recorded, a still-blocked old row and a row seen within the window are kept', () => {
    noteLimited(
      'c'.repeat(64),
      Object.assign(new Error('x'), {
        status: 429,
        response: { headers: { 'retry-after': String((STALE_BUDGET_MS * 2) / 1000) } },
      }),
      NOW,
    );
    noteHeaders('a'.repeat(64), { 'x-ratelimit-remaining': '1' });
    vi.setSystemTime(NOW.getTime() + STALE_BUDGET_MS - 1000);
    noteHeaders('b'.repeat(64), { 'x-ratelimit-remaining': '2' });
    vi.setSystemTime(NOW.getTime() + STALE_BUDGET_MS + 1000);
    // a is stale; c is old but still blocked; b was seen within the window.
    expect(budgetSnapshot().map((r) => r.key)).toEqual(['cccccccc', 'bbbbbbbb']);
    expect(blockedUntil('c'.repeat(64), new Date())).not.toBeNull();
    // Once c's block ends it is stale too.
    vi.setSystemTime(NOW.getTime() + STALE_BUDGET_MS * 2 + 1000);
    expect(budgetSnapshot().map((r) => r.key)).toEqual([]);
  });

  test('a row unseen for longer than STALE_BUDGET_MS is dropped when another is recorded', () => {
    noteHeaders('a'.repeat(64), { 'x-ratelimit-remaining': '1' });
    vi.setSystemTime(NOW.getTime() + STALE_BUDGET_MS + 1000);
    noteHeaders('b'.repeat(64), { 'x-ratelimit-remaining': '2' });
    expect(budgetSnapshot().map((r) => r.key)).toEqual(['bbbbbbbb']);
  });

  test('a row seen recently, or still blocked, is kept', () => {
    noteHeaders('a'.repeat(64), { 'x-ratelimit-remaining': '1' });
    noteLimited(
      'c'.repeat(64),
      Object.assign(new Error('x'), {
        status: 429,
        response: { headers: { 'retry-after': String((STALE_BUDGET_MS * 2) / 1000) } },
      }),
      NOW,
    );
    vi.setSystemTime(NOW.getTime() + STALE_BUDGET_MS - 1000);
    noteHeaders('b'.repeat(64), { 'x-ratelimit-remaining': '2' });
    expect(budgetSnapshot().map((r) => r.key)).toEqual(['aaaaaaaa', 'cccccccc', 'bbbbbbbb']);
    vi.setSystemTime(NOW.getTime() + STALE_BUDGET_MS + 1000);
    noteHeaders('d'.repeat(64), { 'x-ratelimit-remaining': '3' });
    // a is stale now; c is still blocked; b was seen recently.
    expect(budgetSnapshot().map((r) => r.key)).toEqual(['cccccccc', 'bbbbbbbb', 'dddddddd']);
  });
});
