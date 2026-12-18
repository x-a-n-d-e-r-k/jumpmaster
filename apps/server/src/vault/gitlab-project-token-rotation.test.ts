// The GitLab project token rotation sweep (issue #1107), against a real ConfigStore with a vault
// and an injected fetch stub: never gitlab.com.
import { randomBytes } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gitlabBasicAuth } from '@jumpmaster/protocol';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { loadBoot } from '../config/boot.js';
import { ConfigStore } from '../config/store.js';
import { openDb } from '../db/open.js';
import type { GitlabCaAgentOptions } from '../forge/gitlab-ca.js';
import { ScrubSet, serverScrubSet } from '../forge/scrub-set.js';
import { ForgePairs, pairOptionsFor } from '../outbox.js';
import { t0, tmpDbFile } from '../test/helpers.js';
import { gitlabPatEntryName } from './gitlab-pat-entries.js';
import {
  formatGitlabProjectTokenValue,
  type GitlabProjectTokenValue,
  gitlabProjectTokenEntryName,
  parseGitlabProjectTokenValue,
} from './gitlab-project-token-entries.js';
import {
  GITLAB_PROJECT_TOKEN_ROTATION_MS,
  gitlabProjectTokenRotator,
  type RotationStore,
} from './gitlab-project-token-rotation.js';
import { openVault, type Vault } from './vault.js';

const DAY = 86_400_000;
const NOW = Date.parse('2027-01-10T12:00:00Z');
const IN_30_DAYS = '2027-02-09';
const GITLAB = 'https://gitlab.example.com';

// Made-up tokens, built at run time so no token-shaped literal sits in the tracked file.
const glpat = (c: string) => ['glpat', c.repeat(20)].join('-');
const OLD_AUTHOR = glpat('a');
const OLD_REVIEWER = glpat('r');
const NEW_AUTHOR = glpat('A');
const NEW_REVIEWER = glpat('R');
// A second zone's author, for sweeps that need two due entries.
const OLD_API = glpat('b');
const NEW_API = glpat('B');
const PAT = glpat('p');

const env: NodeJS.ProcessEnv = {
  JM_CLAUDE_TOKEN: 'claude-token-value',
  JM_GITHUB_AUTHOR_TOKEN: 'author-token-value',
  JM_GITHUB_REVIEWER_TOKEN: 'reviewer-token-value',
  JM_JOIN_TOKEN: 'join-token-value',
  JM_OPERATOR_TOKEN: 'o'.repeat(32),
};

const zone = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  repo: `group/sub/${id}`,
  gates: [{ name: 'test', run: 'npm test' }],
  image: 'jm-trooper:dev',
  ...extra,
});
const glZone = (id: string, extra: Record<string, unknown> = {}) =>
  zone(id, { forge: 'gitlab', gitlab: { baseUrl: GITLAB }, ...extra });

const tmp = () => mkdtempSync(join(tmpdir(), 'jm-rotate-'));

function withVault(dropZones: unknown[]): { vault: Vault; store: ConfigStore } {
  const d = tmp();
  const file = join(d, 'jumpmaster.config.json');
  writeFileSync(file, JSON.stringify({ dataDir: './data', dropZones }));
  const db = openDb(tmpDbFile());
  const key = join(tmp(), 'vault_key');
  writeFileSync(key, randomBytes(32).toString('base64url'), { mode: 0o600 });
  const e = { ...env, JM_SECRETS_DIR: tmp() };
  const v = openVault(key, db);
  if (v === 'disabled') throw new Error('expected a vault');
  const store = ConfigStore.open({
    db,
    boot: loadBoot(e, file),
    filePath: file,
    env: e,
    now: () => t0,
    imageLockPath: join(tmpdir(), 'jm-no-such-lock.json'),
    log: () => {},
    vault: v,
    scrubSet: new ScrubSet(),
  });
  return { vault: v, store };
}

const entry = (token: string, expiresAt: string, id = 7): GitlabProjectTokenValue => ({
  token,
  id,
  projectId: 42,
  botUserId: 900 + id,
  expiresAt,
});
const put = (
  vault: Vault,
  zoneId: string,
  role: 'author' | 'reviewer',
  v: GitlabProjectTokenValue,
) =>
  vault.put(gitlabProjectTokenEntryName(zoneId, role), formatGitlabProjectTokenValue(v), {
    now: t0,
  });
const stored = (vault: Vault, zoneId: string, role: 'author' | 'reviewer') =>
  parseGitlabProjectTokenValue(vault.get(gitlabProjectTokenEntryName(zoneId, role)) ?? '');

type Call = { url: string; token: string | null; body: unknown };

/** The id a rotation answers by default: GitLab gives the rotated token a new id. */
const ROTATED_ID = 9002;

/** A fetch stub answering each rotation per the old token: a new token (and id), or a status. */
function gitlab(
  answers: Record<string, { token: string; expires: string; id?: number } | number | 'network'>,
) {
  const calls: Call[] = [];
  const fn = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    const token = headers.get('PRIVATE-TOKEN');
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ url: String(input), token, body });
    const a = answers[token ?? ''];
    if (a === undefined) return new Response('{}', { status: 401 });
    if (a === 'network') throw new TypeError('fetch failed');
    if (typeof a === 'number') return new Response('{"message":"no"}', { status: a });
    return new Response(
      JSON.stringify({ token: a.token, expires_at: a.expires, id: a.id ?? ROTATED_ID }),
      {
        status: 200,
      },
    );
  });
  return { fetch: fn as unknown as typeof fetch, calls };
}

const soon = '2027-01-14'; // 3.5 days from NOW: inside the 7-day window
const later = '2027-01-31'; // 20 days out: outside it

function setup(dropZones: unknown[] = [glZone('web')]) {
  const { vault, store } = withVault(dropZones);
  const logs: string[] = [];
  return { vault, store, logs, log: (m: string) => logs.push(m) };
}

const rotatorFor = (
  store: RotationStore,
  log: (m: string) => void,
  f: typeof fetch,
  extra: Partial<Parameters<typeof gitlabProjectTokenRotator>[1]> = {},
) =>
  gitlabProjectTokenRotator(store, {
    log,
    now: () => NOW,
    fetchFor: () => f,
    scrubSet: new ScrubSet(),
    ...extra,
  });

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('the rotation sweep', () => {
  test('rotates an entry inside the window with an expires_at 30 days out, storing the new token id and keeping the project and bot ids; a second sweep makes no request', async () => {
    const { vault, store, logs, log } = setup();
    put(vault, 'web', 'author', entry(OLD_AUTHOR, soon));
    store.refreshSecrets();
    const gl = gitlab({ [OLD_AUTHOR]: { token: NEW_AUTHOR, expires: IN_30_DAYS } });
    const scrubSet = new ScrubSet();
    const sweep = rotatorFor(store, log, gl.fetch, { scrubSet });
    expect(await sweep()).toEqual({ rotated: 1, failed: 0, skipped: false });
    expect(gl.calls).toEqual([
      {
        url: `${GITLAB}/api/v4/projects/42/access_tokens/self/rotate`,
        token: OLD_AUTHOR,
        body: { expires_at: IN_30_DAYS },
      },
    ]);
    expect(stored(vault, 'web', 'author')).toEqual({
      token: NEW_AUTHOR,
      id: ROTATED_ID,
      projectId: 42,
      botUserId: 907,
      expiresAt: IN_30_DAYS,
    });
    expect(store.resolvedGitlabPats().get('web')?.author).toBe(NEW_AUTHOR);
    expect(serverScrubSet.values()).toContain(NEW_AUTHOR);
    expect(scrubSet.values()).toEqual(
      expect.arrayContaining([OLD_AUTHOR, NEW_AUTHOR, gitlabBasicAuth(NEW_AUTHOR)]),
    );
    expect(logs.join('\n')).not.toContain(OLD_AUTHOR);
    expect(logs.join('\n')).not.toContain(NEW_AUTHOR);

    expect(await sweep()).toEqual({ rotated: 0, failed: 0, skipped: false });
    expect(gl.calls).toHaveLength(1);
  });

  test('an entry with 7 or more days left makes no request', async () => {
    const { vault, store, log } = setup([glZone('web'), glZone('api')]);
    put(vault, 'web', 'author', entry(OLD_AUTHOR, later));
    // Exactly 7 days left (GitLab dates are midnight UTC, so the clock is too) is not due either.
    const midnight = Date.parse('2027-01-10T00:00:00Z');
    put(
      vault,
      'api',
      'author',
      entry(OLD_API, new Date(midnight + 7 * DAY).toISOString().slice(0, 10), 8),
    );
    store.refreshSecrets();
    const gl = gitlab({});
    const sweep = rotatorFor(store, log, gl.fetch, { now: () => midnight });
    expect(await sweep()).toEqual({ rotated: 0, failed: 0, skipped: false });
    expect(gl.calls).toEqual([]);
  });

  test('a 401 on one entry leaves it unchanged, logs its status, and still rotates the other', async () => {
    const { vault, store, logs, log } = setup([glZone('web'), glZone('api')]);
    put(vault, 'web', 'author', entry(OLD_AUTHOR, soon));
    put(vault, 'api', 'author', entry(OLD_API, soon, 8));
    store.refreshSecrets();
    const before = vault.get(gitlabProjectTokenEntryName('web', 'author'));
    const gl = gitlab({
      [OLD_AUTHOR]: 401,
      [OLD_API]: { token: NEW_API, expires: IN_30_DAYS },
    });
    const sweep = rotatorFor(store, log, gl.fetch);
    expect(await sweep()).toEqual({ rotated: 1, failed: 1, skipped: false });
    expect(vault.get(gitlabProjectTokenEntryName('web', 'author'))).toBe(before);
    expect(stored(vault, 'api', 'author')?.token).toBe(NEW_API);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain('zone web');
    expect(logs[0]).toContain('author');
    expect(logs[0]).toContain('HTTP 401');
    // The next sweep tries again.
    await sweep();
    expect(gl.calls.filter((c) => c.token === OLD_AUTHOR)).toHaveLength(2);
  });

  test('a leftover reviewer project token near expiry is not rotated; the author still is (issue #1123)', async () => {
    const { vault, store, logs, log } = setup();
    put(vault, 'web', 'author', entry(OLD_AUTHOR, soon, 7));
    // 3 days from expiry: inside the window, but the reviewer never resolves from it.
    put(vault, 'web', 'reviewer', entry(OLD_REVIEWER, '2027-01-13', 8));
    vault.put(gitlabPatEntryName('web', 'reviewer'), PAT, { now: t0 });
    store.refreshSecrets();
    const before = vault.get(gitlabProjectTokenEntryName('web', 'reviewer'));
    const gl = gitlab({
      [OLD_AUTHOR]: { token: NEW_AUTHOR, expires: IN_30_DAYS },
      [OLD_REVIEWER]: { token: NEW_REVIEWER, expires: IN_30_DAYS },
    });
    expect(await rotatorFor(store, log, gl.fetch)()).toEqual({
      rotated: 1,
      failed: 0,
      skipped: false,
    });
    expect(gl.calls.map((c) => c.token)).toEqual([OLD_AUTHOR]);
    expect(stored(vault, 'web', 'author')?.token).toBe(NEW_AUTHOR);
    expect(vault.get(gitlabProjectTokenEntryName('web', 'reviewer'))).toBe(before);
    expect(store.resolvedGitlabPats().get('web')?.credentials?.reviewer).toEqual({
      kind: 'gitlab-pat',
      gitlabPat: PAT,
    });
    expect(logs.join('\n')).not.toContain('reviewer');
    // Without the reviewer's gitlab-pat, still no request for it.
    vault.delete(gitlabPatEntryName('web', 'reviewer'));
    store.refreshSecrets();
    expect(await rotatorFor(store, log, gl.fetch)()).toEqual({
      rotated: 0,
      failed: 0,
      skipped: false,
    });
    expect(gl.calls.map((c) => c.token)).toEqual([OLD_AUTHOR]);
  });

  test('a network error, a 404 and a refusal each log their status (0 without one) and no token', async () => {
    for (const [answer, status] of [
      ['network', 0],
      [404, 404],
      [403, 403],
      [500, 500],
    ] as const) {
      const { vault, store, logs, log } = setup();
      put(vault, 'web', 'author', entry(OLD_AUTHOR, soon));
      store.refreshSecrets();
      const before = vault.get(gitlabProjectTokenEntryName('web', 'author'));
      const gl = gitlab({ [OLD_AUTHOR]: answer });
      expect(await rotatorFor(store, log, gl.fetch)()).toMatchObject({ failed: 1 });
      expect(vault.get(gitlabProjectTokenEntryName('web', 'author'))).toBe(before);
      expect(logs).toHaveLength(1);
      expect(logs[0]).toContain(`HTTP ${status}`);
      expect(logs[0]).toContain('zone web');
      expect(logs[0]).not.toContain(OLD_AUTHOR);
    }
  });

  test('a response without a token keeps the entry, and is logged without token text', async () => {
    const { vault, store, logs, log } = setup();
    put(vault, 'web', 'author', entry(OLD_AUTHOR, soon));
    store.refreshSecrets();
    const f = vi.fn(
      async () => new Response(JSON.stringify({ expires_at: IN_30_DAYS }), { status: 200 }),
    );
    expect(await rotatorFor(store, log, f as unknown as typeof fetch)()).toMatchObject({
      failed: 1,
    });
    expect(stored(vault, 'web', 'author')?.token).toBe(OLD_AUTHOR);
    expect(logs).toHaveLength(1);
    expect(logs[0]).not.toContain(OLD_AUTHOR);
  });

  test('a sweep that starts while one is running is skipped', async () => {
    const { vault, store, log } = setup();
    put(vault, 'web', 'author', entry(OLD_AUTHOR, soon));
    store.refreshSecrets();
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const gl = gitlab({ [OLD_AUTHOR]: { token: NEW_AUTHOR, expires: IN_30_DAYS } });
    const slow = (async (i: string | URL | Request, init?: RequestInit) => {
      await gate;
      return gl.fetch(i, init);
    }) as typeof fetch;
    const sweep = rotatorFor(store, log, slow);
    const first = sweep();
    expect(await sweep()).toEqual({ rotated: 0, failed: 0, skipped: true });
    release();
    expect(await first).toEqual({ rotated: 1, failed: 0, skipped: false });
    expect(gl.calls).toHaveLength(1);
  });

  test('a GitHub zone, a gitlab-pat-only zone and a zone with no entry make no request', async () => {
    const { vault, store, log } = setup([
      zone('hub', { repo: 'acme/hub' }),
      glZone('patonly'),
      glZone('bare'),
    ]);
    vault.put(gitlabPatEntryName('patonly', 'author'), PAT, { now: t0 });
    vault.put(gitlabPatEntryName('patonly', 'reviewer'), glpat('q'), { now: t0 });
    store.refreshSecrets();
    const gl = gitlab({});
    const global = vi.fn(async () => new Response('{}', { status: 500 }));
    vi.stubGlobal('fetch', global);
    expect(await rotatorFor(store, log, gl.fetch)()).toEqual({
      rotated: 0,
      failed: 0,
      skipped: false,
    });
    // With the real per-zone fetch, too.
    expect(await gitlabProjectTokenRotator(store, { log, now: () => NOW })()).toEqual({
      rotated: 0,
      failed: 0,
      skipped: false,
    });
    expect(gl.calls).toEqual([]);
    expect(global).not.toHaveBeenCalled();
    expect(store.resolvedGitlabPats().get('patonly')?.author).toBe(PAT);
  });

  test('a disabled vault makes no request', async () => {
    const gl = gitlab({});
    const store: RotationStore = {
      current: () => ({ dropZones: [glZone('web')] }) as never,
      vault: () => 'disabled',
      resolvedGitlabPats: () => new Map(),
      putGitlabProjectToken: () => {
        throw new Error('no put');
      },
    };
    expect(await rotatorFor(store, () => {}, gl.fetch)()).toEqual({
      rotated: 0,
      failed: 0,
      skipped: false,
    });
    expect(gl.calls).toEqual([]);
  });
});

// A self-signed EC CA certificate (issue #918's fixture; valid to 2126).
const PEM = `-----BEGIN CERTIFICATE-----
MIIBwzCCAWmgAwIBAgIUILMx4bVcG+WvdctPjeXv0Eu/YNowCgYIKoZIzj0EAwIw
NjEdMBsGA1UEAwwURXhhbXBsZSBDb3JwIFJvb3QgQ0ExFTATBgNVBAoMDEV4YW1w
bGUgQ29ycDAgFw0yNjExMjYwMjU4NDFaGA8yMTI2MTEwMjAyNTg0MVowNjEdMBsG
A1UEAwwURXhhbXBsZSBDb3JwIFJvb3QgQ0ExFTATBgNVBAoMDEV4YW1wbGUgQ29y
cDBZMBMGByqGSM49AgEGCCqGSM49AwEHA0IABMD6pEjaSigANOJXH2RyquEdbgMv
peHIVW4M9Zv7iJZlZ/iYPDt19M4jh35B98KBtjlIwvS4nvte3YlPNvn60H+jUzBR
MB0GA1UdDgQWBBQbCzyPB/LpJ5XDnLfHkQ2OMHkHujAfBgNVHSMEGDAWgBQbCzyP
B/LpJ5XDnLfHkQ2OMHkHujAPBgNVHRMBAf8EBTADAQH/MAoGCCqGSM49BAMCA0gA
MEUCID860/NNCLvX0Z9lTyo95NzC1PxzWtxQrHpGa+0uaKQHAiEA1Se40cae7n4e
xiaS8DF4pg0jHIDpfqMNJ1+nX9Qrk7s=
-----END CERTIFICATE-----
`;

describe('the zone fetch', () => {
  test("a zone with a CA sends its rotation through that zone's CA fetch, a zone without one through the global fetch", async () => {
    const { vault, store, log } = setup([
      glZone('ca', { gitlab: { baseUrl: GITLAB, caCert: PEM } }),
      glZone('plain'),
    ]);
    put(vault, 'ca', 'author', entry(OLD_AUTHOR, soon));
    put(vault, 'plain', 'author', entry(OLD_REVIEWER, soon, 8));
    store.refreshSecrets();
    const ca = gitlab({ [OLD_AUTHOR]: { token: NEW_AUTHOR, expires: IN_30_DAYS } });
    const global = gitlab({ [OLD_REVIEWER]: { token: NEW_REVIEWER, expires: IN_30_DAYS } });
    vi.stubGlobal('fetch', global.fetch);
    const agents: GitlabCaAgentOptions[] = [];
    const caDeps = {
      agentFactory: (o: GitlabCaAgentOptions) => {
        agents.push(o);
        return {} as never;
      },
      fetch: ca.fetch as never,
    };
    const sweep = gitlabProjectTokenRotator(store, {
      log,
      now: () => NOW,
      caDeps,
      scrubSet: new ScrubSet(),
    });
    expect(await sweep()).toEqual({ rotated: 2, failed: 0, skipped: false });
    expect(ca.calls.map((c) => c.token)).toEqual([OLD_AUTHOR]);
    expect(global.calls.map((c) => c.token)).toEqual([OLD_REVIEWER]);
    expect(agents).toHaveLength(1);
    expect(agents[0]?.connect.ca).toContain(PEM.trim());
  });
});

describe('the forge pair after a rotation', () => {
  test('the next forge pair for the zone sends the new token, never the revoked one', async () => {
    const { vault, store, log } = setup();
    put(vault, 'web', 'author', entry(OLD_AUTHOR, soon));
    vault.put(gitlabPatEntryName('web', 'reviewer'), PAT, { now: t0 });
    store.refreshSecrets();
    const pairs = new ForgePairs();
    const src = { fresh: vi.fn(), provider: vi.fn(), grant: vi.fn() } as never;
    const pairOf = () => {
      const z = store.current().dropZones[0];
      if (!z) throw new Error('no zone');
      return pairs.for(
        z,
        store.current().secrets,
        pairOptionsFor(
          z,
          { resolved: store.resolved(), apps: store.resolvedApps() },
          src,
          store.resolvedGitlabPats(),
        ),
      );
    };
    const sent: (string | null)[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_i: string | URL | Request, init?: RequestInit) => {
        sent.push(new Headers(init?.headers).get('PRIVATE-TOKEN'));
        return new Response(JSON.stringify({ username: 'bot' }), { status: 200 });
      }),
    );
    const before = pairOf();
    const gl = gitlab({ [OLD_AUTHOR]: { token: NEW_AUTHOR, expires: IN_30_DAYS } });
    await rotatorFor(store, log, gl.fetch)();
    const after = pairOf();
    expect(after).not.toBe(before);
    await after.author.viewerLogin();
    expect(sent).toEqual([NEW_AUTHOR]);
  });
});

describe('a store put that fails after a rotation', () => {
  test('logs one line naming the zone and role, that it must be minted again, with neither token anywhere', async () => {
    const { vault, store, logs, log } = setup();
    put(vault, 'web', 'author', entry(OLD_AUTHOR, soon));
    store.refreshSecrets();
    const before = vault.get(gitlabProjectTokenEntryName('web', 'author'));
    const scrubSet = new ScrubSet();
    const gl = gitlab({ [OLD_AUTHOR]: { token: NEW_AUTHOR, expires: IN_30_DAYS } });
    for (const failing of [
      () => ({ ok: false as const, issues: [{ path: '', message: 'nope' }] }),
      () => {
        throw new Error(`boom ${NEW_AUTHOR}`);
      },
    ]) {
      logs.length = 0;
      const wrapped: RotationStore = {
        current: () => store.current(),
        vault: () => store.vault(),
        resolvedGitlabPats: () => store.resolvedGitlabPats(),
        putGitlabProjectToken: failing,
      };
      const r = await rotatorFor(wrapped, log, gl.fetch, { scrubSet })();
      expect(r).toEqual({ rotated: 0, failed: 1, skipped: false });
      expect(logs).toHaveLength(1);
      expect(logs[0]).toContain('zone web');
      expect(logs[0]).toContain('author');
      expect(logs[0]).toContain('minted again');
      expect(JSON.stringify([logs, r])).not.toContain(OLD_AUTHOR);
      expect(JSON.stringify([logs, r])).not.toContain(NEW_AUTHOR);
      expect(scrubSet.values()).toEqual(expect.arrayContaining([OLD_AUTHOR, NEW_AUTHOR]));
      expect(serverScrubSet.values()).toEqual(expect.arrayContaining([OLD_AUTHOR, NEW_AUTHOR]));
      expect(vault.get(gitlabProjectTokenEntryName('web', 'author'))).toBe(before);
    }
  });
});

describe('redaction', () => {
  test('no failure path puts the old or new token in a log line or a thrown error', async () => {
    const answers = ['network', 401, 403, 404, 500] as const;
    for (const a of answers) {
      const { vault, store, logs, log } = setup();
      put(vault, 'web', 'author', entry(OLD_AUTHOR, soon));
      store.refreshSecrets();
      const gl = gitlab({ [OLD_AUTHOR]: a });
      let thrown: unknown;
      try {
        await rotatorFor(store, log, gl.fetch)();
      } catch (e) {
        thrown = e;
      }
      const text = JSON.stringify([logs, String(thrown ?? '')]);
      expect(text).not.toContain(OLD_AUTHOR);
      expect(text).not.toContain(NEW_AUTHOR);
    }
    // A fetch whose own error quotes the token: still not in the log.
    const { vault, store, logs, log } = setup();
    put(vault, 'web', 'author', entry(OLD_AUTHOR, soon));
    store.refreshSecrets();
    const leaky = vi.fn(async () => {
      throw new Error(`refused ${OLD_AUTHOR}`);
    }) as unknown as typeof fetch;
    await rotatorFor(store, log, leaky)();
    expect(logs.join('\n')).not.toContain(OLD_AUTHOR);
    // A fetchFor that throws is a failure too, logged without its message.
    const { vault: v2, store: s2, logs: l2, log: lg2 } = setup();
    put(v2, 'web', 'author', entry(OLD_AUTHOR, soon));
    s2.refreshSecrets();
    const r = await gitlabProjectTokenRotator(s2, {
      log: lg2,
      now: () => NOW,
      fetchFor: () => {
        throw new Error(`bad ${OLD_AUTHOR}`);
      },
    })();
    expect(r.failed).toBe(1);
    expect(l2.join('\n')).not.toContain(OLD_AUTHOR);
  });
});

describe('the stored token id', () => {
  test('a rotation stores the id GitLab answers, not the old one', async () => {
    const { vault, store, log } = setup();
    put(vault, 'web', 'author', entry(OLD_AUTHOR, soon, 7));
    store.refreshSecrets();
    const f = (async () =>
      new Response(JSON.stringify({ id: 8, token: NEW_AUTHOR, expires_at: IN_30_DAYS }), {
        status: 200,
      })) as unknown as typeof fetch;
    const sweep = rotatorFor(store, log, f);
    expect(await sweep()).toEqual({ rotated: 1, failed: 0, skipped: false });
    expect(stored(vault, 'web', 'author')).toEqual({
      token: NEW_AUTHOR,
      id: 8,
      projectId: 42,
      botUserId: 907,
      expiresAt: IN_30_DAYS,
    });
    expect(store.resolvedGitlabPats().get('web')?.credentials?.author).toMatchObject({
      kind: 'gitlab-project-token',
      tokenId: 8,
    });
  });
});

describe('an entry that changes mid-sweep', () => {
  const MINTED = glpat('m');
  const minted = { id: 50, projectId: 42, botUserId: 950, expiresAt: IN_30_DAYS };

  test('an entry replaced while its rotation is in flight is not overwritten', async () => {
    const { vault, store, logs, log } = setup();
    put(vault, 'web', 'author', entry(OLD_AUTHOR, soon, 7));
    store.refreshSecrets();
    const f = (async () => {
      // A mint lands while the rotation request is in flight.
      store.putGitlabProjectToken('web', 'author', MINTED, minted);
      return new Response(JSON.stringify({ id: 8, token: NEW_AUTHOR, expires_at: IN_30_DAYS }), {
        status: 200,
      });
    }) as unknown as typeof fetch;
    const r = await rotatorFor(store, log, f)();
    expect(r).toEqual({ rotated: 0, failed: 0, skipped: false });
    expect(stored(vault, 'web', 'author')).toEqual({ token: MINTED, ...minted });
    expect(store.resolvedGitlabPats().get('web')?.author).toBe(MINTED);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain('zone web');
    expect(logs[0]).toContain('author');
    const text = JSON.stringify([logs, r]);
    for (const t of [OLD_AUTHOR, NEW_AUTHOR, MINTED]) expect(text).not.toContain(t);
  });

  test('an entry replaced after it was listed as due, before its request, makes no request with the old token', async () => {
    const { vault, store, logs, log } = setup([glZone('web'), glZone('api')]);
    put(vault, 'web', 'author', entry(OLD_AUTHOR, soon, 7));
    put(vault, 'api', 'author', entry(OLD_API, soon, 8));
    store.refreshSecrets();
    const gl = gitlab({
      [OLD_AUTHOR]: { token: NEW_AUTHOR, expires: IN_30_DAYS },
      [OLD_API]: { token: NEW_API, expires: IN_30_DAYS },
    });
    // Both entries are listed as due; while web's rotates, a mint replaces api's.
    const f = (async (i: string | URL | Request, init?: RequestInit) => {
      const res = await gl.fetch(i, init);
      if (new Headers(init?.headers).get('PRIVATE-TOKEN') === OLD_AUTHOR)
        store.putGitlabProjectToken('api', 'author', MINTED, minted);
      return res;
    }) as unknown as typeof fetch;
    const r = await rotatorFor(store, log, f)();
    expect(r).toEqual({ rotated: 1, failed: 0, skipped: false });
    expect(gl.calls.map((c) => c.token)).toEqual([OLD_AUTHOR]);
    expect(stored(vault, 'web', 'author')?.token).toBe(NEW_AUTHOR);
    expect(stored(vault, 'api', 'author')).toEqual({ token: MINTED, ...minted });
    const text = JSON.stringify([logs, r]);
    for (const t of [OLD_AUTHOR, NEW_AUTHOR, OLD_API, NEW_API, MINTED])
      expect(text).not.toContain(t);
  });

  test('an entry removed before its request makes no request', async () => {
    const { vault, store, log } = setup([glZone('web'), glZone('api')]);
    put(vault, 'web', 'author', entry(OLD_AUTHOR, soon, 7));
    put(vault, 'api', 'author', entry(OLD_API, soon, 8));
    store.refreshSecrets();
    const gl = gitlab({ [OLD_AUTHOR]: { token: NEW_AUTHOR, expires: IN_30_DAYS } });
    const f = (async (i: string | URL | Request, init?: RequestInit) => {
      vault.delete(gitlabProjectTokenEntryName('api', 'author'));
      return gl.fetch(i, init);
    }) as unknown as typeof fetch;
    expect(await rotatorFor(store, log, f)()).toEqual({ rotated: 1, failed: 0, skipped: false });
    expect(gl.calls.map((c) => c.token)).toEqual([OLD_AUTHOR]);
  });
});

test('the sweep timer is at most hourly', () => {
  expect(GITLAB_PROJECT_TOKEN_ROTATION_MS).toBeLessThanOrEqual(3_600_000);
  expect(GITLAB_PROJECT_TOKEN_ROTATION_MS).toBeGreaterThan(0);
});
