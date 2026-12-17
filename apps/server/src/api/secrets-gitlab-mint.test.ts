/**
 * `POST /api/control/secrets/gitlab-project-token/:zone/mint` (issue #1105, spec §9): the
 * operator's bootstrap PAT mints a GitLab zone's project access tokens, which are stored, and the
 * bootstrap token is forgotten. Tested against the fake GitLab only; no answer, audit row or log
 * line carries the bootstrap token or a minted token.
 */

import { randomBytes } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import Fastify, { type FastifyInstance } from 'fastify';
import nock from 'nock';
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'vitest';
import { listAudit } from '../auth/audit.js';
import { registerGuard } from '../auth/guard.js';
import { loadBoot } from '../config/boot.js';
import { ConfigStore, VAULT_DISABLED } from '../config/store.js';
import { openDb } from '../db/open.js';
import { upsertDropZone } from '../db/repo.js';
import type { DoctorCheck } from '../doctor/checks.js';
import { serverScrubSet } from '../forge/scrub-set.js';
import { ACCESS, fakeGitLab } from '../test/fake-gitlab.js';
import { operatorSession, plus, t0, tmpDbFile } from '../test/helpers.js';
import { parseGitlabProjectTokenValue } from '../vault/gitlab-project-token-entries.js';
import { fingerprintOf, openVault, type Vault } from '../vault/vault.js';
import { type ControlDeps, registerControlRoutes } from './control.js';
import {
  MINT_AUTH_WORDS,
  MINT_LOOKUP_NOT_FOUND_WORDS,
  MINT_NOT_AVAILABLE_WORDS,
} from './secrets.js';

const TOKEN = 'o'.repeat(32);
const HOST = '127.0.0.1:7420';
const auth = { authorization: `Bearer ${TOKEN}`, host: HOST };
const BASE = 'https://gitlab.example.test';
const SOLO_BASE = 'https://gitlab-solo.example.test';
// Made-up tokens, built at run time so no token-shaped literal sits in the tracked file.
const glpat = (c: string) => ['glpat', c.repeat(20)].join('-');
const BOOT = glpat('B');
const DEV = glpat('D');
const OUTSIDER = glpat('O');
const WRONG = glpat('W');

beforeAll(() => nock.disableNetConnect());
afterAll(() => nock.enableNetConnect());

let app: FastifyInstance | undefined;
afterEach(async () => {
  nock.cleanAll();
  await app?.close();
  app = undefined;
});

/**
 * Three zones: `gl` (GitLab, two-bot, project 7 on BASE), `solo` (GitLab, starter, project 8 on
 * SOLO_BASE) and `web` (GitHub). On both fakes BOOT is a Maintainer, DEV a Developer and OUTSIDER
 * no member.
 */
function world(o: { vaultOff?: boolean } = {}) {
  const db = openDb(tmpDbFile());
  const dir = mkdtempSync(join(tmpdir(), 'jm-secrets-gitlab-mint-'));
  const keyFile = join(dir, 'vault_key');
  writeFileSync(keyFile, randomBytes(32).toString('base64url'), { mode: 0o600 });
  const vault = openVault(keyFile, db) as Vault;
  const clock = { now: t0 };
  const store = ConfigStore.open({
    db,
    boot: loadBoot({}, undefined),
    env: { JM_JOIN_TOKEN: 'join-secret-value-4', JM_OPERATOR_TOKEN: TOKEN },
    vault: o.vaultOff ? 'disabled' : vault,
    now: () => clock.now,
    imageLockPath: join(dir, 'no-lock.json'),
  });
  const zone = (id: string, repo: string, extra: object = {}) => ({
    id,
    repo,
    gates: [{ name: 'test', run: 'npm test' }],
    image: 'jm-trooper:dev',
    ...extra,
  });
  const gitlab = (baseUrl: string) => ({ forge: 'gitlab', gitlab: { baseUrl } });
  const zones = [
    zone('gl', 'acme/widgets', gitlab(BASE)),
    zone('solo', 'acme/solo', { ...gitlab(SOLO_BASE), identity: 'starter', ciRequired: true }),
    zone('web', 'octo/web'),
  ];
  const applied = store.apply(
    { dropZones: zones },
    { via: 'ctl', principal: { kind: 'operator', via: 'token', sudo: true } },
  );
  if (!applied.ok) throw new Error(JSON.stringify(applied));
  for (const z of zones)
    upsertDropZone(db, { id: z.id, repo: z.repo, defaultBranch: 'main', configJson: '{}' });
  const fakes = [
    fakeGitLab({ baseUrl: BASE, project: { id: 7, path: 'acme/widgets' } }),
    fakeGitLab({ baseUrl: SOLO_BASE, project: { id: 8, path: 'acme/solo' } }),
  ];
  for (const f of fakes) {
    f.addUser({ username: 'maint', token: BOOT, accessLevel: ACCESS.maintainer });
    f.addUser({ username: 'dev', token: DEV, accessLevel: ACCESS.developer });
    f.addUser({ username: 'outsider', token: OUTSIDER });
  }
  const [fake, soloFake] = fakes as [ReturnType<typeof fakeGitLab>, ReturnType<typeof fakeGitLab>];
  const logs: string[] = [];
  const deps: ControlDeps = {
    db,
    config: store,
    now: () => clock.now,
    log: (l) => logs.push(l),
    forgesFor: () => {
      throw new Error('no forge in this test');
    },
    doctor: async (): Promise<DoctorCheck[]> => [],
    doctorEnv: { uid: 1000, inContainer: true, uidMap: null },
  };
  const a = Fastify({
    logger: {
      level: 'trace',
      stream: new Writable({
        write(chunk, _enc, cb) {
          logs.push(String(chunk));
          cb();
        },
      }),
    },
  });
  registerGuard(a, deps);
  registerControlRoutes(a, deps);
  app = a;
  const session = operatorSession(db);
  return {
    db,
    store,
    vault,
    logs,
    fake,
    soloFake,
    asSession: { ...session.headers, host: HOST },
    noCsrf: { cookie: session.cookie, host: HOST },
  };
}
type World = ReturnType<typeof world>;

const mintUrl = (zone: string) => `/api/control/secrets/gitlab-project-token/${zone}/mint`;
const mint = (zone: string, payload: unknown, headers: Record<string, string> = auth) =>
  (app as FastifyInstance).inject({
    method: 'POST',
    url: mintUrl(zone),
    headers,
    ...(payload === undefined ? {} : { payload: payload as object }),
  });

const stored = (w: World, zone: string, role: 'author' | 'reviewer') => {
  const raw = w.vault.get(`gitlab-project-token/${zone}/${role}`);
  return raw === undefined ? undefined : parseGitlabProjectTokenValue(raw);
};
/** The `secret.mint` rows, oldest first. */
const mints = (w: World) =>
  listAudit(w.db)
    .filter((a) => a.action === 'secret.mint')
    .reverse();
const mintedTokens = (w: World) =>
  [...w.fake.accessTokens, ...w.soloFake.accessTokens].map((t) => t.token);

/** No bootstrap or minted token in the bodies, the audit rows, the log or any vault entry's plain text but its own. */
function expectNoTokens(w: World, bodies: string[]) {
  const text = `${bodies.join('\n')}\n${JSON.stringify(listAudit(w.db))}\n${w.logs.join('\n')}`;
  for (const t of [BOOT, DEV, OUTSIDER, WRONG, ...mintedTokens(w)])
    expect([t.slice(0, 8), text.includes(t)]).toEqual([t.slice(0, 8), false]);
  for (const m of w.vault.list()) expect(w.vault.get(m.name)?.includes(BOOT)).toBe(false);
}

describe('POST /api/control/secrets/gitlab-project-token/:zone/mint (issue #1105)', () => {
  test('a two-bot zone mints and stores the author and the reviewer, and forgets the bootstrap token', async () => {
    const w = world();
    const r = await mint('gl', { bootstrap: BOOT });
    expect(r.statusCode).toBe(200);
    const [authorToken, reviewerToken] = w.fake.accessTokens;
    expect(w.fake.accessTokens.map((t) => t.name)).toEqual([
      'jumpmaster-author',
      'jumpmaster-reviewer',
    ]);
    expect(stored(w, 'gl', 'author')).toEqual({
      token: authorToken?.token,
      id: authorToken?.id,
      projectId: 7,
      botUserId: authorToken?.user_id,
      expiresAt: authorToken?.expires_at,
    });
    expect(stored(w, 'gl', 'reviewer')?.token).toBe(reviewerToken?.token);
    expect(r.json()).toEqual({
      minted: true,
      stored: [
        {
          role: 'author',
          name: 'gitlab-project-token/gl/author',
          fingerprint: fingerprintOf(authorToken?.token as string),
          tokenId: authorToken?.id,
          expiresAt: authorToken?.expires_at,
        },
        {
          role: 'reviewer',
          name: 'gitlab-project-token/gl/reviewer',
          fingerprint: fingerprintOf(reviewerToken?.token as string),
          tokenId: reviewerToken?.id,
          expiresAt: reviewerToken?.expires_at,
        },
      ],
      problems: expect.any(Array),
    });
    // The project is looked up by its path, then each role minted, all with the bootstrap token.
    expect(w.fake.requests.map((q) => [q.method, q.path, q.user])).toEqual([
      ['GET', `/api/v4/projects/${encodeURIComponent('acme/widgets')}`, 'maint'],
      ['POST', '/api/v4/projects/7/access_tokens', 'maint'],
      ['POST', '/api/v4/projects/7/access_tokens', 'maint'],
    ]);
    expect(mints(w).map((a) => a.detail)).toEqual([
      {
        name: 'gitlab-project-token/gl/author',
        result: 'stored',
        fingerprint: fingerprintOf(authorToken?.token as string),
        tokenId: authorToken?.id,
      },
      {
        name: 'gitlab-project-token/gl/reviewer',
        result: 'stored',
        fingerprint: fingerprintOf(reviewerToken?.token as string),
        tokenId: reviewerToken?.id,
      },
    ]);
    // The stored tokens now win the zone's roles.
    expect(w.store.resolvedGitlabPats().get('gl')).toMatchObject({
      author: authorToken?.token,
      reviewer: reviewerToken?.token,
    });
    expect(serverScrubSet.values()).toContain(BOOT);
    expectNoTokens(w, [r.body]);
  });

  test('a starter zone mints the author only', async () => {
    const w = world();
    const r = await mint('solo', { bootstrap: BOOT });
    expect(r.statusCode).toBe(200);
    expect(r.json().stored.map((s: { role: string }) => s.role)).toEqual(['author']);
    expect(w.soloFake.accessTokens.map((t) => t.name)).toEqual(['jumpmaster-author']);
    expect(stored(w, 'solo', 'author')?.projectId).toBe(8);
    expect(stored(w, 'solo', 'reviewer')).toBeUndefined();
    expect(mints(w)).toHaveLength(1);
    expect(w.fake.requests).toHaveLength(0);
    expectNoTokens(w, [r.body]);
  });

  test('minting again replaces each stored entry', async () => {
    const w = world();
    await mint('gl', { bootstrap: BOOT });
    const first = stored(w, 'gl', 'author');
    const r = await mint('gl', { bootstrap: BOOT });
    expect(r.statusCode).toBe(200);
    const second = stored(w, 'gl', 'author');
    expect(second?.token).toBe(w.fake.accessTokens[2]?.token);
    expect(second?.id).not.toBe(first?.id);
    expectNoTokens(w, [r.body]);
  });

  test('the body sent to GitLab asks Developer, api and self_rotate: never sudo, admin_mode or above Maintainer', async () => {
    const w = world();
    await mint('gl', { bootstrap: BOOT });
    const bodies = w.fake.requests.filter((q) => q.method === 'POST').map((q) => q.body);
    expect(bodies).toHaveLength(2);
    for (const b of bodies) {
      expect(b).toMatchObject({ access_level: 30, scopes: ['api', 'self_rotate'] });
      const text = JSON.stringify(b);
      expect(text).not.toContain('sudo');
      expect(text).not.toContain('admin_mode');
      expect((b as { access_level: number }).access_level).toBeLessThanOrEqual(40);
    }
  });

  test('a reviewer failure after the author was stored keeps the author and reports both', async () => {
    const w = world();
    w.fake.setAccessTokenMint({ status: 500, name: 'jumpmaster-reviewer' });
    const r = await mint('gl', { bootstrap: BOOT });
    expect(r.statusCode).toBe(502);
    const authorToken = w.fake.accessTokens[0];
    expect(r.json()).toEqual({
      minted: false,
      stored: [
        {
          role: 'author',
          name: 'gitlab-project-token/gl/author',
          fingerprint: fingerprintOf(authorToken?.token as string),
          tokenId: authorToken?.id,
          expiresAt: authorToken?.expires_at,
        },
      ],
      failed: {
        role: 'reviewer',
        status: 500,
        reason: 'minting the reviewer token on project 7 failed: HTTP 500',
      },
      error: 'minting the reviewer token on project 7 failed: HTTP 500',
    });
    expect(stored(w, 'gl', 'author')?.token).toBe(authorToken?.token);
    expect(stored(w, 'gl', 'reviewer')).toBeUndefined();
    expect(mints(w).map((a) => a.detail)).toEqual([
      expect.objectContaining({ name: 'gitlab-project-token/gl/author', result: 'stored' }),
      { name: 'gitlab-project-token/gl/reviewer', result: 'failed (HTTP 500)' },
    ]);
    expectNoTokens(w, [r.body]);
  });

  test('an author failure stops before the reviewer', async () => {
    const w = world();
    w.fake.setAccessTokenMint({ status: 500, name: 'jumpmaster-author' });
    const r = await mint('gl', { bootstrap: BOOT });
    expect(r.statusCode).toBe(502);
    expect(r.json()).toMatchObject({ stored: [], failed: { role: 'author', status: 500 } });
    expect(w.fake.requests.filter((q) => q.method === 'POST')).toHaveLength(1);
    expect(mints(w)).toHaveLength(1);
  });

  test('a token GitLab grants without self_rotate is refused, named by its id, and not stored', async () => {
    const w = world();
    w.fake.setAccessTokenMint({ withoutSelfRotate: true, name: 'jumpmaster-reviewer' });
    const r = await mint('gl', { bootstrap: BOOT });
    expect(r.statusCode).toBe(502);
    const refused = w.fake.accessTokens[1];
    expect(r.json()).toMatchObject({
      minted: false,
      stored: [{ role: 'author' }],
      failed: { role: 'reviewer', status: 0, tokenId: refused?.id },
    });
    expect(r.json().error).toContain(`${refused?.id}`);
    expect(r.json().error).toContain('revoke');
    expect(stored(w, 'gl', 'reviewer')).toBeUndefined();
    expect(mints(w).at(-1)?.detail).toEqual({
      name: 'gitlab-project-token/gl/reviewer',
      result: 'refused',
      tokenId: refused?.id,
    });
    expect(serverScrubSet.values()).toContain(refused?.token);
    expectNoTokens(w, [r.body]);
  });

  test('401 and 403 on the lookup or the mint: the bootstrap token needs api and Maintainer or Owner', async () => {
    const cases: [string, (w: World) => string][] = [
      ['lookup 401', () => WRONG],
      [
        'lookup 403',
        (w) => {
          w.fake.setProjectReadStatus(403);
          return BOOT;
        },
      ],
      ['mint 403 (a Developer)', () => DEV],
      [
        'mint 401',
        (w) => {
          w.fake.setAccessTokenMint({ status: 401 });
          return BOOT;
        },
      ],
    ];
    for (const [label, arrange] of cases) {
      const w = world();
      const r = await mint('gl', { bootstrap: arrange(w) });
      expect([label, r.statusCode]).toEqual([label, 502]);
      expect([label, r.json().error]).toEqual([label, MINT_AUTH_WORDS]);
      expect([label, r.json().failed.role]).toEqual([label, 'author']);
      expect(w.vault.count()).toBe(0);
      expectNoTokens(w, [r.body]);
      nock.cleanAll();
      await app?.close();
    }
    expect(MINT_AUTH_WORDS).toMatch(/api/);
    expect(MINT_AUTH_WORDS).toMatch(/Maintainer or Owner/);
  });

  test('404 on the lookup: not found or not visible; 404 on the mint: not available, gitlab-pat instead', async () => {
    const w = world();
    const lookup = await mint('gl', { bootstrap: OUTSIDER });
    expect(lookup.statusCode).toBe(502);
    expect(lookup.json()).toMatchObject({
      error: MINT_LOOKUP_NOT_FOUND_WORDS,
      failed: { role: 'author', status: 404 },
    });
    w.fake.setAccessTokenMint({ status: 404 });
    const tier = await mint('gl', { bootstrap: BOOT });
    expect(tier.statusCode).toBe(502);
    expect(tier.json()).toMatchObject({
      error: MINT_NOT_AVAILABLE_WORDS,
      failed: { role: 'author', status: 404 },
    });
    expect(MINT_LOOKUP_NOT_FOUND_WORDS).toMatch(/not found/);
    expect(MINT_NOT_AVAILABLE_WORDS).toMatch(/GitLab\.com Free/);
    expect(MINT_NOT_AVAILABLE_WORDS).toMatch(/gitlab-pat/);
    expect(mints(w).map((a) => a.detail)).toEqual([
      { name: 'gitlab-project-token/gl/author', result: 'failed (HTTP 404)' },
      { name: 'gitlab-project-token/gl/author', result: 'failed (HTTP 404)' },
    ]);
    expect(w.vault.count()).toBe(0);
    expectNoTokens(w, [lookup.body, tier.body]);
  });

  test('refusals before any request: unknown zone, GitHub zone, vault off, bad body; never the input', async () => {
    const w = world();
    const bodies: string[] = [];
    for (const [zone, payload, code, input] of [
      ['nowhere', { bootstrap: BOOT }, 404, 'nowhere'],
      ['web', { bootstrap: BOOT }, 404, 'web'],
      ['bad_zone', { bootstrap: BOOT }, 404, 'bad_zone'],
      [encodeURIComponent(`x${BOOT}`), { bootstrap: BOOT }, 404, BOOT],
      ['gl', { bootstrap: '' }, 400, '""'],
      ['gl', { bootstrap: `${BOOT} extra` }, 400, BOOT],
      ['gl', { bootstrap: `${BOOT}\n` }, 400, BOOT],
      ['gl', { value: BOOT }, 400, BOOT],
      ['gl', { bootstrap: BOOT, more: BOOT }, 400, BOOT],
      ['gl', { bootstrap: 42 }, 400, '42'],
      ['gl', undefined, 400, 'undefined'],
    ] as const) {
      const r = await mint(zone, payload);
      bodies.push(r.body);
      expect([zone, r.statusCode]).toEqual([zone, code]);
      expect([input, r.body.includes(input)]).toEqual([input, false]);
    }
    expect(w.fake.requests).toHaveLength(0);
    expect(w.soloFake.requests).toHaveLength(0);
    expect(w.vault.count()).toBe(0);
    expect(mints(w)).toHaveLength(0);
    const text = `${bodies.join('\n')}\n${JSON.stringify(listAudit(w.db))}`;
    expect(text.includes(BOOT)).toBe(false);
  });

  test('a vault that is off: 409 before any request', async () => {
    const w = world({ vaultOff: true });
    const r = await mint('gl', { bootstrap: BOOT });
    expect(r.statusCode).toBe(409);
    expect(r.json()).toEqual({ error: VAULT_DISABLED });
    expect(w.fake.requests).toHaveLength(0);
    expect(mints(w)).toHaveLength(0);
    expectNoTokens(w, [r.body]);
  });

  test('a session needs sudo and its CSRF header; the bearer token proceeds', async () => {
    const w = world();
    const noSudo = await mint('gl', { bootstrap: BOOT }, w.asSession);
    expect(noSudo.statusCode).toBe(403);
    expect(noSudo.json()).toMatchObject({ sudo: 'required' });
    w.db.prepare('UPDATE sessions SET sudo_until = ?').run(plus(t0, 60_000).toISOString());
    const noCsrf = await mint('gl', { bootstrap: BOOT }, w.noCsrf);
    expect(noCsrf.statusCode).toBe(403);
    const noAuth = await mint('gl', { bootstrap: BOOT }, { host: HOST });
    expect(noAuth.statusCode).toBe(401);
    expect(w.fake.requests).toHaveLength(0);
    const ok = await mint('gl', { bootstrap: BOOT }, w.asSession);
    expect(ok.statusCode).toBe(200);
    expectNoTokens(w, [noSudo.body, noCsrf.body, noAuth.body, ok.body]);
  });

  test('two mints on one zone run one after the other', async () => {
    const w = world();
    const [a, b] = await Promise.all([
      mint('gl', { bootstrap: BOOT }),
      mint('gl', { bootstrap: BOOT }),
    ]);
    expect([a.statusCode, b.statusCode]).toEqual([200, 200]);
    // Serialized: lookup, author, reviewer, then the same again, never interleaved.
    expect(w.fake.requests.map((q) => q.method)).toEqual([
      'GET',
      'POST',
      'POST',
      'GET',
      'POST',
      'POST',
    ]);
    expect(stored(w, 'gl', 'reviewer')?.token).toBe(w.fake.accessTokens[3]?.token);
  });
});
