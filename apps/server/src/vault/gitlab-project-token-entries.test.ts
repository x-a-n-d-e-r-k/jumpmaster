import { gitlabBasicAuth } from '@jumpmaster/protocol';
import { describe, expect, test } from 'vitest';
import { ScrubSet } from '../forge/scrub-set.js';
import { GITLAB_PAT_REJECTED } from './gitlab-pat-entries.js';
import {
  formatGitlabProjectTokenValue,
  GITLAB_PAT_BAD_ZONE,
  GITLAB_PAT_NOT_GITLAB_ZONE,
  GITLAB_PAT_UNREACHABLE,
  GITLAB_PROJECT_TOKEN_FORBIDDEN,
  GITLAB_TLS_UNTRUSTED,
  type GitlabProjectTokenValue,
  gitlabProjectTokenEntryFingerprint,
  gitlabProjectTokenEntryName,
  gitlabProjectTokenSecretForms,
  parseGitlabProjectTokenEntryName,
  parseGitlabProjectTokenValue,
  testGitlabProjectTokenEntry,
} from './gitlab-project-token-entries.js';
import { fingerprintOf } from './vault.js';

const BASE = 'https://gitlab.example.test';
const PROJECT = 'acme/widgets';
// Made-up tokens, built at run time so no token-shaped literal sits in the tracked file.
const glpat = (c: string) => ['glpat', c.repeat(20)].join('-');
const TOKEN = glpat('P');

const value = (over: Partial<GitlabProjectTokenValue> = {}): GitlabProjectTokenValue => ({
  token: TOKEN,
  id: 41,
  projectId: 7,
  botUserId: 99,
  expiresAt: '2027-01-31',
  ...over,
});

const zone = (over: Record<string, unknown> = {}) => ({
  id: 'gl',
  repo: PROJECT,
  forge: 'gitlab' as const,
  gitlab: { baseUrl: BASE },
  ...over,
});

describe('gitlabProjectTokenEntryName and parseGitlabProjectTokenEntryName', () => {
  test('round-trip for both roles', () => {
    for (const role of ['author', 'reviewer'] as const) {
      const name = gitlabProjectTokenEntryName('my-zone', role);
      expect(name).toBe(`gitlab-project-token/my-zone/${role}`);
      expect(parseGitlabProjectTokenEntryName(name)).toEqual({ zoneId: 'my-zone', role });
    }
  });

  test('throws without echoing a bad zone id or role', () => {
    // [zone id, role, the bad part that must not be echoed]
    for (const [id, role, bad] of [
      [`Bad_${TOKEN}`, 'author', `Bad_${TOKEN}`],
      ['', 'author', undefined],
      ['-xq', 'reviewer', '-xq'],
      ['ok', `maintainer${TOKEN}`, `maintainer${TOKEN}`],
      ['ok', 'read', undefined],
    ] as const) {
      let err: unknown;
      try {
        gitlabProjectTokenEntryName(id, role as 'author');
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(Error);
      const msg = (err as Error).message;
      expect(msg.includes(TOKEN)).toBe(false);
      if (bad) expect(msg.includes(bad)).toBe(false);
    }
  });

  test('refuses other names, read, gitlab-pat names and non-strings', () => {
    for (const name of [
      'gitlab-pat/gl/author',
      'gitlab-project-token/gl/read',
      'gitlab-project-token/gl/maintainer',
      'gitlab-project-token/Bad_Zone/author',
      'gitlab-project-token/gl/author/x',
      'gitlab-project-token//author',
      'x/gitlab-project-token/gl/author',
      '',
    ])
      expect(parseGitlabProjectTokenEntryName(name)).toBeUndefined();
    for (const name of [undefined, null, 1, {}, ['gitlab-project-token/gl/author']])
      expect(parseGitlabProjectTokenEntryName(name as unknown as string)).toBeUndefined();
  });
});

describe('formatGitlabProjectTokenValue and parseGitlabProjectTokenValue', () => {
  test('format is one line of versioned JSON and parse round-trips it', () => {
    const raw = formatGitlabProjectTokenValue(value());
    expect(raw).not.toMatch(/[\r\n]/);
    expect(JSON.parse(raw)).toEqual({ v: 1, ...value() });
    expect(parseGitlabProjectTokenValue(raw)).toEqual(value());
  });

  test('parse keeps only the known fields', () => {
    const raw = JSON.stringify({ v: 1, ...value(), extra: 'x' });
    expect(parseGitlabProjectTokenValue(raw)).toEqual(value());
  });

  const good = { v: 1, ...value() };
  const bad: [string, unknown][] = [
    ['non-string', 42],
    ['undefined', undefined],
    ['null', null],
    ['an object', good],
    ['malformed JSON', `{"v":1,"token":"${TOKEN}"`],
    ['a bare token', TOKEN],
    ['JSON null', 'null'],
    ['a JSON array', JSON.stringify([good])],
    ['missing v', JSON.stringify({ ...good, v: undefined })],
    ['wrong v', JSON.stringify({ ...good, v: 2 })],
    ['string v', JSON.stringify({ ...good, v: '1' })],
    ...(['id', 'projectId', 'botUserId'] as const).flatMap((k): [string, unknown][] => [
      [`missing ${k}`, JSON.stringify({ ...good, [k]: undefined })],
      [`zero ${k}`, JSON.stringify({ ...good, [k]: 0 })],
      [`negative ${k}`, JSON.stringify({ ...good, [k]: -3 })],
      [`fractional ${k}`, JSON.stringify({ ...good, [k]: 1.5 })],
      [`string ${k}`, JSON.stringify({ ...good, [k]: '7' })],
    ]),
    ['empty token', JSON.stringify({ ...good, token: '' })],
    ['missing token', JSON.stringify({ ...good, token: undefined })],
    ['numeric token', JSON.stringify({ ...good, token: 12345 })],
    ['token with a space', JSON.stringify({ ...good, token: `${TOKEN} x` })],
    ['token with a newline', JSON.stringify({ ...good, token: `${TOKEN}\n` })],
    ['token with a tab', JSON.stringify({ ...good, token: `\t${TOKEN}` })],
    ['missing expiresAt', JSON.stringify({ ...good, expiresAt: undefined })],
    ['expiresAt with a time', JSON.stringify({ ...good, expiresAt: '2027-01-31T00:00:00Z' })],
    ['expiresAt short', JSON.stringify({ ...good, expiresAt: '2027-1-31' })],
    ['expiresAt numeric', JSON.stringify({ ...good, expiresAt: 20270131 })],
    ['expiresAt not a date', JSON.stringify({ ...good, expiresAt: 'tomorrow' })],
  ];
  for (const [label, raw] of bad)
    test(`parse refuses ${label} without throwing`, () => {
      expect(() => parseGitlabProjectTokenValue(raw as string)).not.toThrow();
      expect(parseGitlabProjectTokenValue(raw as string)).toBeUndefined();
    });
});

describe('gitlabProjectTokenSecretForms', () => {
  test('holds the token and its git basic-auth form', () => {
    const forms = gitlabProjectTokenSecretForms(value());
    expect(forms).toContain(TOKEN);
    expect(forms).toContain(gitlabBasicAuth(TOKEN));
  });
});

describe('gitlabProjectTokenEntryFingerprint', () => {
  test('is the name and the fingerprint of the token alone', () => {
    const fp = gitlabProjectTokenEntryFingerprint('gl', 'author', value());
    expect(fp).toBe(`gitlab-project-token/gl/author=${fingerprintOf(TOKEN)}`);
    expect(fp.includes(TOKEN)).toBe(false);
  });

  test('changes with the token, not with the other fields', () => {
    const fp = gitlabProjectTokenEntryFingerprint('gl', 'reviewer', value());
    expect(
      gitlabProjectTokenEntryFingerprint('gl', 'reviewer', value({ token: glpat('Q') })),
    ).not.toBe(fp);
    expect(
      gitlabProjectTokenEntryFingerprint('gl', 'reviewer', value({ expiresAt: '2028-05-01' })),
    ).toBe(fp);
    expect(gitlabProjectTokenEntryFingerprint('gl', 'reviewer', value({ id: 500 }))).toBe(fp);
    expect(gitlabProjectTokenEntryFingerprint('gl', 'reviewer', value({ projectId: 8 }))).toBe(fp);
    expect(gitlabProjectTokenEntryFingerprint('gl', 'reviewer', value({ botUserId: 1 }))).toBe(fp);
  });

  test('throws on a bad zone id or role', () => {
    expect(() => gitlabProjectTokenEntryFingerprint('Bad_Zone', 'author', value())).toThrow();
    expect(() => gitlabProjectTokenEntryFingerprint('gl', 'read' as 'author', value())).toThrow();
  });
});

describe('testGitlabProjectTokenEntry', () => {
  type Call = { url: string; init: RequestInit | undefined; scrubbedBefore: boolean };

  /** A fake fetch that records whether the token was in `scrub` when it was called. */
  function harness(respond: () => Response | Promise<Response>) {
    const scrub = new ScrubSet();
    const calls: Call[] = [];
    const fetchFn = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({
        url: String(url),
        init,
        scrubbedBefore: scrub.values().includes(TOKEN),
      });
      return respond();
    }) as typeof fetch;
    return { scrub, calls, fetch: fetchFn };
  }

  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    });

  function expectClean(result: unknown) {
    const text = JSON.stringify(result);
    for (const s of [
      TOKEN,
      formatGitlabProjectTokenValue(value()),
      BASE,
      'gitlab.example.test',
      PROJECT,
      'gitlab-secret-body',
    ])
      expect(text.includes(s)).toBe(false);
  }

  function expectScrubbed(scrub: ScrubSet) {
    for (const form of gitlabProjectTokenSecretForms(value()))
      expect(scrub.values()).toContain(form);
  }

  test('200 for the bot user: ok, live, the login and botUserMatches true', async () => {
    const h = harness(() => json(200, { id: 99, username: 'project_7_bot_abc' }));
    const r = await testGitlabProjectTokenEntry(value(), zone(), h);
    expect(r).toEqual({
      ok: true,
      result: 'ok',
      live: true,
      login: 'project_7_bot_abc',
      botUserMatches: true,
    });
    expect(h.calls).toHaveLength(1);
    const call = h.calls[0] as Call;
    expect(call.url).toBe(`${BASE}/api/v4/user`);
    expect(new Headers(call.init?.headers).get('private-token')).toBe(TOKEN);
    expect(call.init?.redirect).toBe('manual');
    expect(call.scrubbedBefore).toBe(true);
    expectClean(r);
    expectScrubbed(h.scrub);
  });

  test('a trailing slash on the base URL is not doubled', async () => {
    const h = harness(() => json(200, { id: 99, username: 'bot' }));
    await testGitlabProjectTokenEntry(value(), zone({ gitlab: { baseUrl: `${BASE}/` } }), h);
    expect(h.calls[0]?.url).toBe(`${BASE}/api/v4/user`);
  });

  test('200 for another user: ok with botUserMatches false', async () => {
    const h = harness(() => json(200, { id: 12, username: 'someone-else' }));
    const r = await testGitlabProjectTokenEntry(value(), zone(), h);
    expect(r).toEqual({
      ok: true,
      result: 'ok',
      live: true,
      login: 'someone-else',
      botUserMatches: false,
    });
    expect(h.calls[0]?.scrubbedBefore).toBe(true);
    expectClean(r);
  });

  test('401 is the fixed rejected text', async () => {
    const h = harness(() => json(401, { message: 'gitlab-secret-body' }));
    const r = await testGitlabProjectTokenEntry(value(), zone(), h);
    expect(r).toEqual({ ok: false, status: 401, problem: GITLAB_PAT_REJECTED });
    expect(h.calls[0]?.scrubbedBefore).toBe(true);
    expectClean(r);
  });

  test('403 is a fixed text of its own that does not mention PAT scopes', async () => {
    const h = harness(() => json(403, { message: 'gitlab-secret-body' }));
    const r = await testGitlabProjectTokenEntry(value(), zone(), h);
    expect(r).toEqual({ ok: false, status: 403, problem: GITLAB_PROJECT_TOKEN_FORBIDDEN });
    expect(GITLAB_PROJECT_TOKEN_FORBIDDEN).not.toMatch(/scope|read_user|read_api|PAT|personal/i);
    expect(h.calls[0]?.scrubbedBefore).toBe(true);
    expectClean(r);
  });

  test('a plain network error is unreachable', async () => {
    const h = harness(() => {
      throw new TypeError(`fetch failed ${TOKEN} ${BASE}`, {
        cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }),
      });
    });
    const r = await testGitlabProjectTokenEntry(value(), zone(), h);
    expect(r).toEqual({ ok: false, status: null, problem: GITLAB_PAT_UNREACHABLE });
    expect(h.calls[0]?.scrubbedBefore).toBe(true);
    expectClean(r);
  });

  test('a TLS error is the untrusted-certificate problem', async () => {
    const h = harness(() => {
      throw new TypeError(`fetch failed ${TOKEN}`, {
        cause: Object.assign(new Error('self-signed certificate in certificate chain'), {
          code: 'SELF_SIGNED_CERT_IN_CHAIN',
        }),
      });
    });
    const r = await testGitlabProjectTokenEntry(value(), zone(), h);
    expect(r).toEqual({ ok: false, status: null, problem: GITLAB_TLS_UNTRUSTED });
    expect(JSON.stringify(r)).not.toMatch(/self-signed|SELF_SIGNED|fetch failed/);
    expect(h.calls[0]?.scrubbedBefore).toBe(true);
    expectClean(r);
  });

  test('a 200 that is not JSON or has no numeric id is unreachable', async () => {
    for (const make of [
      () => new Response('gitlab-secret-body', { status: 200 }),
      () => json(200, { username: 'bot' }),
      () => json(200, { id: '99', username: 'bot' }),
      () => json(200, null),
    ]) {
      const h = harness(make);
      const r = await testGitlabProjectTokenEntry(value(), zone(), h);
      expect(r).toEqual({ ok: false, status: null, problem: GITLAB_PAT_UNREACHABLE });
      expect(h.calls[0]?.scrubbedBefore).toBe(true);
      expectClean(r);
    }
  });

  test('another status is a bare failure with that status', async () => {
    const h = harness(() => json(500, { message: 'gitlab-secret-body' }));
    const r = await testGitlabProjectTokenEntry(value(), zone(), h);
    expect(r).toEqual({ ok: false, status: 500 });
    expectClean(r);
  });

  test('a non-GitLab zone makes no request', async () => {
    for (const z of [zone({ forge: 'github', gitlab: undefined }), zone({ forge: undefined })]) {
      const h = harness(() => json(200, { id: 99, username: 'bot' }));
      const r = await testGitlabProjectTokenEntry(value(), z, h);
      expect(r).toEqual({ ok: false, status: null, problem: GITLAB_PAT_NOT_GITLAB_ZONE });
      expect(h.calls).toHaveLength(0);
      expectScrubbed(h.scrub);
      expectClean(r);
    }
  });

  test('a bad base URL or project path makes no request', async () => {
    for (const z of [
      zone({ gitlab: { baseUrl: 'http://gitlab.example.test' } }),
      zone({ gitlab: { baseUrl: `${BASE}/path` } }),
      zone({ gitlab: { baseUrl: 'not a url' } }),
      zone({ gitlab: undefined }),
      zone({ repo: 'just-one-segment' }),
      zone({ repo: '../acme/widgets' }),
    ]) {
      const h = harness(() => json(200, { id: 99, username: 'bot' }));
      const r = await testGitlabProjectTokenEntry(value(), z, h);
      expect(r).toEqual({ ok: false, status: null, problem: GITLAB_PAT_BAD_ZONE });
      expect(h.calls).toHaveLength(0);
      expectScrubbed(h.scrub);
      expectClean(r);
    }
  });

  test('never throws, even on a malformed value', async () => {
    const h = harness(() => json(200, { id: 99, username: 'bot' }));
    await expect(
      testGitlabProjectTokenEntry(undefined as unknown as GitlabProjectTokenValue, zone(), h),
    ).resolves.toMatchObject({ ok: false });
    expect(h.calls).toHaveLength(0);
  });
});
