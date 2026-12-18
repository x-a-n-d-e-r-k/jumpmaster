import nock from 'nock';
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'vitest';
import { scrub } from '../scrub.js';
import { type FakeGitLab, fakeGitLab } from '../test/fake-gitlab.js';
import {
  GitLabAuthError,
  GitLabNotFoundError,
  GitLabTokenError,
  GitLabTokenRefusedError,
  GitLabTokenRequestError,
  mintProjectToken,
  needsRotation,
  resolveProjectId,
  revokeSelf,
  rotateSelf,
} from './gitlab-tokens.js';
import { serverScrubSet } from './scrub-set.js';

const GITLAB = 'https://gitlab.com';
const SELF_MANAGED = 'https://git.example.internal';
// Made-up tokens, built at run time so no token-shaped literal sits in the tracked file.
const glpat = (c: string) => ['glpat', c.repeat(20)].join('-');
const BOOTSTRAP = glpat('B');
const MINTED = glpat('M');
const ROTATED = glpat('R');
const ALL_TOKENS = [BOOTSTRAP, MINTED, ROTATED];

// 2026-11-19T12:00:00Z
const NOW = Date.UTC(2026, 10, 19, 12);
const now = () => NOW;
const DAY = 86_400_000;

beforeAll(() => nock.disableNetConnect());
afterAll(() => nock.enableNetConnect());
afterEach(() => {
  nock.cleanAll();
  serverScrubSet.clear();
});

async function caught(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
  } catch (e) {
    return e;
  }
  throw new Error('expected a rejection');
}

function expectClean(err: unknown) {
  expect(err).toBeInstanceOf(GitLabTokenError);
  const e = err as Error;
  const text = [
    e.message,
    String(e),
    e.stack ?? '',
    JSON.stringify(e),
    JSON.stringify(Object.getOwnPropertyNames(e).map((k) => [k, (e as never)[k]])),
  ].join('\n');
  for (const t of ALL_TOKENS) expect(text.includes(t)).toBe(false);
}

function mintResponse(over: Record<string, unknown> = {}) {
  return {
    id: 9001,
    name: 'jumpmaster-author',
    token: MINTED,
    expires_at: '2026-12-19',
    scopes: ['api', 'self_rotate'],
    access_level: 30,
    user_id: 777,
    ...over,
  };
}

describe('resolveProjectId', () => {
  test('URL-encodes a group/sub/project path and sends PRIVATE-TOKEN', async () => {
    const scope = nock(GITLAB, { reqheaders: { 'private-token': BOOTSTRAP } })
      .get('/api/v4/projects/group%2Fsub%2Fproject')
      .reply(200, { id: 4242, path_with_namespace: 'group/sub/project' });
    expect(await resolveProjectId(GITLAB, BOOTSTRAP, 'group/sub/project')).toBe(4242);
    scope.done();
    expect(serverScrubSet.values()).toContain(BOOTSTRAP);
  });

  test('a numeric id is passed through to the lookup', async () => {
    const scope = nock(GITLAB).get('/api/v4/projects/17').reply(200, { id: 17 });
    expect(await resolveProjectId(GITLAB, BOOTSTRAP, 17)).toBe(17);
    scope.done();
  });

  test('404 → typed not-found error', async () => {
    nock(GITLAB)
      .get('/api/v4/projects/group%2Fmissing')
      .reply(404, { message: '404 Project Not Found' });
    const err = await caught(resolveProjectId(GITLAB, BOOTSTRAP, 'group/missing'));
    expect(err).toBeInstanceOf(GitLabNotFoundError);
    expect((err as GitLabNotFoundError).status).toBe(404);
    expectClean(err);
  });

  test.each([401, 403])('%i → typed auth error', async (status) => {
    nock(GITLAB).get('/api/v4/projects/g%2Fp').reply(status, { message: BOOTSTRAP });
    const err = await caught(resolveProjectId(GITLAB, BOOTSTRAP, 'g/p'));
    expect(err).toBeInstanceOf(GitLabAuthError);
    expectClean(err);
  });
});

describe('mintProjectToken', () => {
  test('author defaults: name, scopes, access level 30, expiry 30 days out; maps every field', async () => {
    let body: Record<string, unknown> | undefined;
    const scope = nock(GITLAB, { reqheaders: { 'private-token': BOOTSTRAP } })
      .post('/api/v4/projects/4242/access_tokens', (b) => {
        body = b;
        return true;
      })
      .reply(201, mintResponse());
    const r = await mintProjectToken(GITLAB, BOOTSTRAP, 4242, 'author', { now });
    scope.done();
    expect(body).toEqual({
      name: 'jumpmaster-author',
      scopes: ['api', 'self_rotate'],
      access_level: 30,
      expires_at: '2026-12-19',
    });
    expect(r).toEqual({
      id: 9001,
      token: MINTED,
      expiresAt: '2026-12-19',
      scopes: ['api', 'self_rotate'],
      accessLevel: 30,
      botUserId: 777,
    });
    expect(serverScrubSet.values()).toEqual(expect.arrayContaining([BOOTSTRAP, MINTED]));
  });

  test('reviewer defaults', async () => {
    let body: Record<string, unknown> | undefined;
    nock(GITLAB)
      .post('/api/v4/projects/4242/access_tokens', (b) => {
        body = b;
        return true;
      })
      .reply(201, mintResponse({ name: 'jumpmaster-reviewer' }));
    await mintProjectToken(GITLAB, BOOTSTRAP, 4242, 'reviewer', { now });
    expect(body).toEqual({
      name: 'jumpmaster-reviewer',
      scopes: ['api', 'self_rotate'],
      access_level: 30,
      expires_at: '2026-12-19',
    });
  });

  test('overrides replace the role defaults', async () => {
    let body: Record<string, unknown> | undefined;
    nock(GITLAB)
      .post('/api/v4/projects/4242/access_tokens', (b) => {
        body = b;
        return true;
      })
      .reply(201, mintResponse({ scopes: ['read_api', 'self_rotate'], access_level: 40 }));
    await mintProjectToken(GITLAB, BOOTSTRAP, 4242, 'reviewer', {
      now,
      accessLevel: 40,
      scopes: ['read_api', 'self_rotate'],
      expiresAt: '2027-01-10',
    });
    expect(body).toEqual({
      name: 'jumpmaster-reviewer',
      scopes: ['read_api', 'self_rotate'],
      access_level: 40,
      expires_at: '2027-01-10',
    });
  });

  test('an expiresAt 400 days out is capped at 365 days', async () => {
    let body: Record<string, unknown> | undefined;
    nock(GITLAB)
      .post('/api/v4/projects/4242/access_tokens', (b) => {
        body = b;
        return true;
      })
      .reply(201, mintResponse());
    await mintProjectToken(GITLAB, BOOTSTRAP, 4242, 'author', {
      now,
      expiresAt: new Date(NOW + 400 * DAY),
    });
    expect(body?.expires_at).toBe('2027-11-19');
  });

  test('a self-managed base URL is the host the request goes to', async () => {
    const scope = nock(SELF_MANAGED)
      .post('/api/v4/projects/5/access_tokens')
      .reply(201, mintResponse());
    const r = await mintProjectToken(`${SELF_MANAGED}/`, BOOTSTRAP, 5, 'author', { now });
    scope.done();
    expect(r.token).toBe(MINTED);
  });

  test.each([
    ['access level 50', { accessLevel: 50 }],
    ['scopes without self_rotate', { scopes: ['api'] }],
    ['scopes with sudo', { scopes: ['api', 'self_rotate', 'sudo'] }],
    ['scopes with admin_mode', { scopes: ['api', 'self_rotate', 'admin_mode'] }],
  ])('refuses %s before any request', async (_label, over) => {
    const scope = nock(GITLAB).post(/.*/).reply(201, mintResponse());
    const err = await caught(mintProjectToken(GITLAB, BOOTSTRAP, 4242, 'author', { now, ...over }));
    expect(err).toBeInstanceOf(GitLabTokenRequestError);
    expectClean(err);
    expect(scope.isDone()).toBe(false);
    expect(serverScrubSet.values()).toContain(BOOTSTRAP);
  });

  test.each([
    ['scopes missing self_rotate', { scopes: ['api'] }],
    ['a different access_level', { access_level: 40 }],
  ])('a response with %s is refused, naming only the token id', async (_label, over) => {
    nock(GITLAB).post('/api/v4/projects/4242/access_tokens').reply(201, mintResponse(over));
    const err = await caught(mintProjectToken(GITLAB, BOOTSTRAP, 4242, 'author', { now }));
    expect(err).toBeInstanceOf(GitLabTokenRefusedError);
    expect((err as GitLabTokenRefusedError).tokenId).toBe(9001);
    expect((err as Error).message).toContain('9001');
    expectClean(err);
    expect(serverScrubSet.values()).toContain(MINTED);
  });

  test.each([
    [401, GitLabAuthError],
    [403, GitLabAuthError],
    [404, GitLabNotFoundError],
  ])('%i → typed error with no token text', async (status, type) => {
    nock(GITLAB)
      .post('/api/v4/projects/4242/access_tokens')
      .reply(status, { message: `bad ${BOOTSTRAP}` });
    const err = await caught(mintProjectToken(GITLAB, BOOTSTRAP, 4242, 'author', { now }));
    expect(err).toBeInstanceOf(type);
    expect((err as GitLabTokenError).status).toBe(status);
    expectClean(err);
  });

  test('an injected fetch is used', async () => {
    const calls: string[] = [];
    const fakeFetch: typeof fetch = async (input) => {
      calls.push(String(input));
      return new Response(JSON.stringify(mintResponse()), { status: 201 });
    };
    const r = await mintProjectToken(GITLAB, BOOTSTRAP, 1, 'author', { now, fetch: fakeFetch });
    expect(calls).toEqual(['https://gitlab.com/api/v4/projects/1/access_tokens']);
    expect(r.id).toBe(9001);
  });

  test('the log scrub redacts the bootstrap and minted tokens after a mint', async () => {
    nock(GITLAB).post('/api/v4/projects/4242/access_tokens').reply(201, mintResponse());
    await mintProjectToken(GITLAB, BOOTSTRAP, 4242, 'author', { now });
    expect(serverScrubSet.values()).toEqual(expect.arrayContaining([BOOTSTRAP, MINTED]));
    const line = scrub(`bootstrap=${BOOTSTRAP} minted=${MINTED}`, undefined);
    expect(line).toBe('bootstrap=[redacted] minted=[redacted]');
  });
});

describe('rotateSelf', () => {
  test('sends the old project token, returns the new one; both are in the scrub set', async () => {
    let body: Record<string, unknown> | undefined;
    const scope = nock(GITLAB, { reqheaders: { 'private-token': MINTED } })
      .post('/api/v4/projects/4242/access_tokens/self/rotate', (b) => {
        body = b;
        return true;
      })
      .reply(200, { id: 9002, token: ROTATED, expires_at: '2027-01-18' });
    const r = await rotateSelf(GITLAB, MINTED, 4242, '2027-01-18', { now });
    scope.done();
    expect(body).toEqual({ expires_at: '2027-01-18' });
    expect(r).toEqual({ token: ROTATED, expiresAt: '2027-01-18', id: 9002 });
    expect(serverScrubSet.values()).toEqual(expect.arrayContaining([MINTED, ROTATED]));
  });

  test('without expiresAt, no expiry is sent', async () => {
    let raw: unknown;
    nock(GITLAB)
      .post('/api/v4/projects/4242/access_tokens/self/rotate', (b) => {
        raw = b;
        return true;
      })
      .reply(200, { id: 9002, token: ROTATED, expires_at: '2026-11-26' });
    const r = await rotateSelf(GITLAB, MINTED, 4242);
    expect(raw === '' || (typeof raw === 'object' && raw !== null && !('expires_at' in raw))).toBe(
      true,
    );
    expect(r.token).toBe(ROTATED);
  });

  test.each([
    ['no id', { token: ROTATED, expires_at: '2027-01-18' }],
    ['a string id', { id: '9002', token: ROTATED, expires_at: '2027-01-18' }],
    ['a fractional id', { id: 9002.5, token: ROTATED, expires_at: '2027-01-18' }],
  ])('a response with %s is a GitLabTokenError with no token text', async (_what, answer) => {
    nock(GITLAB).post('/api/v4/projects/4242/access_tokens/self/rotate').reply(200, answer);
    const err = await caught(rotateSelf(GITLAB, MINTED, 4242, undefined, { now }));
    expect(err).toBeInstanceOf(GitLabTokenError);
    expectClean(err);
    expect(String(err)).not.toContain(ROTATED);
    expect(serverScrubSet.values()).toContain(ROTATED);
  });

  test.each([
    [401, GitLabAuthError],
    [403, GitLabAuthError],
    [404, GitLabNotFoundError],
  ])('%i → typed error with no token text', async (status, type) => {
    nock(GITLAB)
      .post('/api/v4/projects/4242/access_tokens/self/rotate')
      .reply(status, { message: MINTED });
    const err = await caught(rotateSelf(GITLAB, MINTED, 4242, undefined, { now }));
    expect(err).toBeInstanceOf(type);
    expectClean(err);
    expect(serverScrubSet.values()).toContain(MINTED);
  });
});

describe('needsRotation', () => {
  const at = (days: number) => new Date(NOW + days * DAY).toISOString();
  test('8 days left → false', () => expect(needsRotation(at(8), NOW)).toBe(false));
  test('exactly 7 days left → false', () => expect(needsRotation(at(7), NOW)).toBe(false));
  test('6 days left → true', () => expect(needsRotation(at(6), NOW)).toBe(true));
  test('already expired → true', () => expect(needsRotation(at(-1), NOW)).toBe(true));
  test('a GitLab date (YYYY-MM-DD) is read as midnight UTC', () => {
    const midnight = Date.UTC(2026, 10, 26);
    expect(needsRotation('2026-11-26', midnight - 7 * DAY)).toBe(false);
    expect(needsRotation('2026-11-26', midnight - 7 * DAY + 1)).toBe(true);
    expect(needsRotation('2026-11-26', new Date(midnight - 8 * DAY))).toBe(false);
  });
});

describe('redirects', () => {
  const ELSEWHERE = 'https://elsewhere.example';
  type Case = {
    name: string;
    token: string;
    method: 'get' | 'post';
    path: string;
    run: (f?: typeof fetch) => Promise<unknown>;
    ok: unknown;
  };
  const cases: Case[] = [
    {
      name: 'resolveProjectId',
      token: BOOTSTRAP,
      method: 'get',
      path: '/api/v4/projects/group%2Fproject',
      run: (f) => resolveProjectId(GITLAB, BOOTSTRAP, 'group/project', { fetch: f }),
      ok: { id: 4242 },
    },
    {
      name: 'mintProjectToken',
      token: BOOTSTRAP,
      method: 'post',
      path: '/api/v4/projects/4242/access_tokens',
      run: (f) => mintProjectToken(GITLAB, BOOTSTRAP, 4242, 'author', { now, fetch: f }),
      ok: mintResponse(),
    },
    {
      name: 'rotateSelf',
      token: MINTED,
      method: 'post',
      path: '/api/v4/projects/4242/access_tokens/self/rotate',
      run: (f) => rotateSelf(GITLAB, MINTED, 4242, undefined, { now, fetch: f }),
      ok: { id: 9002, token: ROTATED, expires_at: '2026-12-19' },
    },
  ];

  describe.each(cases)('$name', (c) => {
    test.each([302, 307])(
      'a %i is not followed: the token never reaches the redirect target',
      async (status) => {
        const location = `${ELSEWHERE}${c.path}?leak=1`;
        const elsewhere = nock(ELSEWHERE)
          .intercept(/.*/, c.method === 'get' ? 'GET' : 'POST')
          .reply(200, c.ok as nock.Body);
        nock(GITLAB)
          .intercept(c.path, c.method === 'get' ? 'GET' : 'POST')
          .reply(status, '', { location });
        const err = await caught(c.run());
        expect(err).toBeInstanceOf(GitLabTokenError);
        expectClean(err);
        expect(elsewhere.isDone()).toBe(false);
        expect((err as GitLabTokenError).status).toBe(status);
        const e = err as Error;
        const text = [e.message, String(e), e.stack ?? '', JSON.stringify(e)].join('\n');
        expect(text).not.toContain(location);
        expect(text).not.toContain('elsewhere.example');
        expect(e.message).toMatch(new RegExp(`HTTP ${status}.*redirect`));
        expect(serverScrubSet.values()).toContain(c.token);
      },
    );

    test('an injected fetch is asked not to follow redirects', async () => {
      const inits: RequestInit[] = [];
      const fakeFetch: typeof fetch = async (_input, init) => {
        inits.push(init ?? {});
        return new Response(JSON.stringify(c.ok), { status: 200 });
      };
      await c.run(fakeFetch);
      expect(inits).toHaveLength(1);
      expect(inits[0]?.redirect === 'manual' || inits[0]?.redirect === 'error').toBe(true);
    });

    test('an injected fetch that answers 3xx is a GitLabTokenError without the Location', async () => {
      const location = `${ELSEWHERE}/somewhere`;
      const fakeFetch: typeof fetch = async () =>
        new Response(null, { status: 301, headers: { location } });
      const err = await caught(c.run(fakeFetch));
      expect(err).toBeInstanceOf(GitLabTokenError);
      expectClean(err);
      expect((err as Error).message).not.toContain(location);
    });
  });
});

describe('revokeSelf (issue #1132)', () => {
  const SELF = '/api/v4/personal_access_tokens/self';
  let fakes: FakeGitLab[] = [];
  afterEach(() => {
    for (const f of fakes) f.stop();
    fakes = [];
  });
  /** The fake GitLab, which knows MINTED as a reviewer project bot's token with `api`. */
  const fake = (baseUrl = GITLAB) => {
    const gl = fakeGitLab({ baseUrl, project: { id: 4242, path: 'group/project' } });
    fakes.push(gl);
    gl.addUser({ username: 'project_4242_bot_r', token: MINTED, scopes: ['api', 'self_rotate'] });
    return gl;
  };

  test('a 204 revokes; a later call with the same token reads as already dead', async () => {
    const gl = fake(`${SELF_MANAGED}/`);
    expect(await revokeSelf(`${SELF_MANAGED}/`, MINTED)).toBe('revoked');
    expect(serverScrubSet.values()).toContain(MINTED);
    expect(gl.requests.map((r) => `${r.method} ${r.path} ${r.user}`)).toEqual([
      `DELETE ${SELF} project_4242_bot_r`,
    ]);
    expect(gl.revokedTokens()).toBe(1);
    expect(await revokeSelf(SELF_MANAGED, MINTED)).toBe('already dead');
  });

  test('a 401 reads as already dead', async () => {
    fake();
    expect(await revokeSelf(GITLAB, ROTATED)).toBe('already dead');
  });

  test('a 2xx with a non-JSON body counts as revoked; PRIVATE-TOKEN is sent, no redirect followed', async () => {
    const inits: RequestInit[] = [];
    const urls: string[] = [];
    const f: typeof fetch = async (input, init) => {
      urls.push(String(input));
      inits.push(init ?? {});
      return new Response('gone, not json', { status: 200 });
    };
    expect(await revokeSelf(GITLAB, MINTED, { fetch: f })).toBe('revoked');
    expect(urls).toEqual([`${GITLAB}${SELF}`]);
    expect(inits[0]?.method).toBe('DELETE');
    expect((inits[0]?.headers as Record<string, string>)['PRIVATE-TOKEN']).toBe(MINTED);
    expect(inits[0]?.redirect).toBe('manual');
  });

  test.each([403, 404, 500, 503])('a %i throws with its status, never the body', async (status) => {
    const gl = fake();
    gl.setSelfRevokeStatus(status);
    const err = await caught(revokeSelf(GITLAB, MINTED));
    expect(err).toBeInstanceOf(GitLabTokenError);
    expect((err as GitLabTokenError).status).toBe(status);
    expect((err as Error).message).toContain(`HTTP ${status}`);
    expect((err as Error).message).not.toContain('Refused by the test');
    expectClean(err);
    expect(gl.revokedTokens()).toBe(0);
  });

  test('a redirect is not followed and throws with its status', async () => {
    const gl = fake();
    gl.setSelfRevokeStatus(302);
    const elsewhere = nock(GITLAB).intercept('/elsewhere', 'DELETE').reply(204);
    const err = await caught(revokeSelf(GITLAB, MINTED));
    expect(err).toBeInstanceOf(GitLabTokenError);
    expect((err as GitLabTokenError).status).toBe(302);
    expect((err as Error).message).toMatch(/HTTP 302.*redirect/);
    expect((err as Error).message).not.toContain('elsewhere');
    expect(elsewhere.isDone()).toBe(false);
    expectClean(err);
  });

  test('a network error from an injected fetch throws with no status and no token', async () => {
    const f: typeof fetch = async () => {
      throw new TypeError(`fetch failed for ${MINTED}`);
    };
    const err = await caught(revokeSelf(GITLAB, MINTED, { fetch: f }));
    expect(err).toBeInstanceOf(GitLabTokenError);
    expect((err as GitLabTokenError).status).toBe(0);
    expect((err as Error).message).toMatch(/network error/);
    expectClean(err);
    expect(serverScrubSet.values()).toContain(MINTED);
  });

  test('the token is in the scrub set before the request is sent', async () => {
    let seen = false;
    const f: typeof fetch = async () => {
      seen = serverScrubSet.values().includes(MINTED);
      return new Response(null, { status: 204 });
    };
    expect(await revokeSelf(GITLAB, MINTED, { fetch: f })).toBe('revoked');
    expect(seen).toBe(true);
  });
});
