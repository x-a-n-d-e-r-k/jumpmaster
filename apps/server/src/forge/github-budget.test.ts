import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { GitHubForge, staticTokenProvider } from './github.js';
import {
  blockedUntil,
  budgetSnapshot,
  credentialKey,
  noteHeaders,
  noteLimited,
  resetBudgets,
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
