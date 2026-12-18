/**
 * A GitLab zone's `gitlab-project-token/<zone>/<role>` entries in the credential routes (issue
 * #1109, spec §9): test and remove. Tested against the fake GitLab only; no answer, audit row or
 * log line carries a token, the raw value, the base URL or the project path.
 */

import { randomBytes } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { gitlabBasicAuth } from '@jumpmaster/protocol';
import Fastify, { type FastifyInstance } from 'fastify';
import nock from 'nock';
import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from 'vitest';
import { listAudit } from '../auth/audit.js';
import { registerGuard } from '../auth/guard.js';
import { loadBoot } from '../config/boot.js';
import { ConfigStore, VAULT_DISABLED } from '../config/store.js';
import { openDb } from '../db/open.js';
import { upsertDropZone } from '../db/repo.js';
import type { DoctorCheck } from '../doctor/checks.js';
import { fakeGitLab } from '../test/fake-gitlab.js';
import { operatorSession, plus, t0, tmpDbFile } from '../test/helpers.js';
import { GITLAB_PAT_REJECTED, GITLAB_PAT_UNREACHABLE } from '../vault/gitlab-pat-entries.js';
import {
  formatGitlabProjectTokenValue,
  type GitlabProjectTokenValue,
  gitlabProjectTokenEntryName,
} from '../vault/gitlab-project-token-entries.js';
import { fingerprintOf, openVault, type Vault, VaultKeyError } from '../vault/vault.js';
import { type ControlDeps, registerControlRoutes } from './control.js';
import { gitlabProjectTokenViews, registerSecretRoutes } from './secrets.js';

const TOKEN = 'o'.repeat(32);
const HOST = '127.0.0.1:7420';
const auth = { authorization: `Bearer ${TOKEN}`, host: HOST };
const BASE = 'https://gitlab.example.test';
const REPO = 'acme/widgets';
// Made-up tokens, built at run time so no token-shaped literal sits in the tracked file.
const glpat = (c: string) => ['glpat', c.repeat(20)].join('-');
const PT_AUTHOR = glpat('T');
const PT_REVIEWER = glpat('V');
const PT_WRONG = glpat('W');
const PAT_AUTHOR = glpat('A');
const PAT_REVIEWER = glpat('R');

beforeAll(() => nock.disableNetConnect());
afterAll(() => nock.enableNetConnect());

let app: FastifyInstance | undefined;
afterEach(async () => {
  nock.cleanAll();
  await app?.close();
  app = undefined;
});

/**
 * Four zones: `gl` (GitLab, two-bot), `solo` (GitLab, starter), `far` (GitLab on an instance
 * nothing answers for) and `web` (GitHub). The fake GitLab knows the two project bots.
 */
function world(o: { vaultOff?: boolean; caCert?: string } = {}) {
  const db = openDb(tmpDbFile());
  const dir = mkdtempSync(join(tmpdir(), 'jm-secrets-gitlab-pt-'));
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
  const gitlab = (baseUrl: string, caCert?: string) => ({
    forge: 'gitlab',
    gitlab: { baseUrl, ...(caCert ? { caCert } : {}) },
  });
  const zones = [
    zone('gl', REPO, gitlab(BASE, o.caCert)),
    zone('solo', 'acme/solo', { ...gitlab(BASE), identity: 'starter', ciRequired: true }),
    zone('far', 'acme/far', gitlab('https://gitlab-far.example.test')),
    zone('web', 'octo/web'),
  ];
  const applied = store.apply(
    { dropZones: zones },
    { via: 'ctl', principal: { kind: 'operator', via: 'token', sudo: true } },
  );
  if (!applied.ok) throw new Error(JSON.stringify(applied));
  for (const z of zones)
    upsertDropZone(db, { id: z.id, repo: z.repo, defaultBranch: 'main', configJson: '{}' });
  const fake = fakeGitLab({ baseUrl: BASE, project: { id: 7, path: REPO } });
  const authorBot = fake.addUser({ username: 'project_7_bot_a', token: PT_AUTHOR });
  const reviewerBot = fake.addUser({ username: 'project_7_bot_r', token: PT_REVIEWER });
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
    clock,
    logs,
    fake,
    authorBot,
    reviewerBot,
    asSession: { ...session.headers, host: HOST },
  };
}
type World = ReturnType<typeof world>;

const inject = (method: 'POST' | 'DELETE', url: string, headers: Record<string, string> = auth) =>
  (app as FastifyInstance).inject({
    method,
    url,
    headers,
    ...(method === 'POST' ? { payload: {} } : {}),
  });
const at = (zone: string, role: string) =>
  `/api/control/secrets/gitlab-project-token/${zone}/${role}`;
const testRoute = (zone: string, role: string, headers?: Record<string, string>) =>
  inject('POST', `${at(zone, role)}/test`, headers);
const remove = (zone: string, role: string, headers?: Record<string, string>) =>
  inject('DELETE', at(zone, role), headers);
const retire = (zone: string, role: string, headers?: Record<string, string>) =>
  inject('POST', `${at(zone, role)}/retire`, headers);

const valueOf = (token: string, botUserId: number): GitlabProjectTokenValue => ({
  token,
  id: 11,
  projectId: 7,
  botUserId,
  expiresAt: '2027-01-31',
});
/** A project token entry straight into the vault, as the mint route stores it. */
const putProjectToken = (
  w: World,
  zone: string,
  role: 'author' | 'reviewer',
  v: GitlabProjectTokenValue | string,
) => {
  w.vault.put(
    gitlabProjectTokenEntryName(zone, role),
    typeof v === 'string' ? v : formatGitlabProjectTokenValue(v),
    { now: t0 },
  );
  w.store.refreshSecrets();
};
const putPat = (w: World, zone: string, role: 'author' | 'reviewer', token: string) => {
  w.vault.put(`gitlab-pat/${zone}/${role}`, token, { now: t0 });
  w.store.refreshSecrets();
};

const ALL = [PT_AUTHOR, PT_REVIEWER, PT_WRONG, PAT_AUTHOR, PAT_REVIEWER];
/**
 * The reply bodies, the audit rows and the log, with no token, raw value, basic-auth form, base
 * URL or project path in any of them.
 */
function expectNoSecrets(w: World, bodies: string[]) {
  const text = `${bodies.join('\n')}\n${JSON.stringify(listAudit(w.db))}\n${w.logs.join('\n')}`;
  for (const t of ALL) {
    expect(text.includes(t)).toBe(false);
    expect(text.includes(gitlabBasicAuth(t))).toBe(false);
  }
  const answers = bodies.join('\n');
  expect(answers.includes('gitlab.example.test')).toBe(false);
  expect(answers.includes('gitlab-far.example.test')).toBe(false);
  expect(answers.includes(REPO)).toBe(false);
}

describe('POST /api/control/secrets/gitlab-project-token/:zone/:role/test (issue #1109)', () => {
  test('a valid token passes: botUserMatches, the fingerprint and expiry; recorded and audited', async () => {
    const w = world();
    putProjectToken(w, 'gl', 'author', valueOf(PT_AUTHOR, w.authorBot.id));
    putProjectToken(w, 'gl', 'reviewer', valueOf(PT_REVIEWER, w.authorBot.id));
    w.clock.now = plus(t0, 60_000);
    const r = await testRoute('gl', 'author');
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({
      name: 'gitlab-project-token/gl/author',
      tested: true,
      result: 'ok',
      login: 'project_7_bot_a',
      botUserMatches: true,
      fingerprint: fingerprintOf(PT_AUTHOR),
      expiresAt: '2027-01-31',
    });
    expect(w.vault.meta('gitlab-project-token/gl/author')).toMatchObject({
      testedAt: plus(t0, 60_000).toISOString(),
      testResult: 'ok',
    });
    expect(listAudit(w.db).find((a) => a.action === 'secret.test')?.detail).toEqual({
      name: 'gitlab-project-token/gl/author',
      fingerprint: fingerprintOf(PT_AUTHOR),
      result: 'ok',
    });
    // The reviewer's stored bot user is not the token's user.
    const rv = await testRoute('gl', 'reviewer');
    expect(rv.statusCode).toBe(200);
    expect(rv.json()).toMatchObject({ tested: true, botUserMatches: false });
    expect(w.fake.requests.every((q) => q.path.endsWith('/user'))).toBe(true);
    expectNoSecrets(w, [r.body, rv.body]);
  });

  test('rejected on a 401 and unreachable on a network error, recorded', async () => {
    const w = world();
    putProjectToken(w, 'gl', 'author', valueOf(PT_WRONG, 1));
    putProjectToken(w, 'far', 'author', valueOf(PT_AUTHOR, 1));
    const rejected = await testRoute('gl', 'author');
    expect(rejected.statusCode).toBe(200);
    expect(rejected.json()).toEqual({
      tested: false,
      status: 401,
      problem: GITLAB_PAT_REJECTED,
      error: GITLAB_PAT_REJECTED,
    });
    expect(w.vault.meta('gitlab-project-token/gl/author')?.testResult).toBe('failed (401)');
    const down = await testRoute('far', 'author');
    expect(down.json()).toEqual({
      tested: false,
      status: null,
      problem: GITLAB_PAT_UNREACHABLE,
      error: GITLAB_PAT_UNREACHABLE,
    });
    expect(w.vault.meta('gitlab-project-token/far/author')?.testResult).toBe('failed (no answer)');
    expect(
      listAudit(w.db)
        .filter((a) => a.action === 'secret.test')
        .map((a) => a.detail),
    ).toEqual([
      {
        name: 'gitlab-project-token/far/author',
        fingerprint: fingerprintOf(PT_AUTHOR),
        result: 'failed (no answer)',
      },
      {
        name: 'gitlab-project-token/gl/author',
        fingerprint: fingerprintOf(PT_WRONG),
        result: 'failed (401)',
      },
    ]);
    expectNoSecrets(w, [rejected.body, down.body]);
  });

  test('409 when not stored, unparseable, undecryptable, for a starter reviewer and with the vault off', async () => {
    const w = world();
    const none = await testRoute('gl', 'author');
    expect(none.statusCode).toBe(409);
    expect(none.json()).toEqual({ error: 'the token is not set' });
    // A gitlab-pat for the role is not a project token.
    putPat(w, 'gl', 'author', PAT_AUTHOR);
    expect((await testRoute('gl', 'author')).statusCode).toBe(409);
    const RAW = `bare ${PT_WRONG}`;
    putProjectToken(w, 'gl', 'reviewer', RAW);
    const bad = await testRoute('gl', 'reviewer');
    expect(bad.statusCode).toBe(409);
    expect(bad.json()).toEqual({ error: 'the stored value is not a project access token' });
    expect(bad.body).not.toContain(RAW);
    putProjectToken(w, 'solo', 'reviewer', valueOf(PT_REVIEWER, w.reviewerBot.id));
    const starter = await testRoute('solo', 'reviewer');
    expect(starter.statusCode).toBe(409);
    expect(starter.json()).toEqual({ error: 'a starter project has no reviewer token' });
    // An entry another vault key wrote does not decrypt.
    w.db
      .prepare('UPDATE vault SET nonce = ? WHERE name = ?')
      .run(randomBytes(12), 'gitlab-project-token/solo/reviewer');
    putProjectToken(w, 'solo', 'author', valueOf(PT_AUTHOR, w.authorBot.id));
    w.db
      .prepare('UPDATE vault SET nonce = ? WHERE name = ?')
      .run(randomBytes(12), 'gitlab-project-token/solo/author');
    const undecryptable = await testRoute('solo', 'author');
    expect(undecryptable.statusCode).toBe(409);
    expect(undecryptable.json()).toEqual({
      error: 'the token does not decrypt with this vault key',
    });
    expect(w.fake.requests).toHaveLength(0);
    expectNoSecrets(w, [none.body, bad.body, starter.body, undecryptable.body]);
    await app?.close();
    world({ vaultOff: true });
    const off = await testRoute('gl', 'author');
    expect(off.statusCode).toBe(409);
    expect(off.json()).toEqual({ error: VAULT_DISABLED });
  });
});

describe('DELETE /api/control/secrets/gitlab-project-token/:zone/:role (issue #1109)', () => {
  test('removes the entry, audited; the role falls back to its gitlab-pat entry', async () => {
    const w = world();
    putPat(w, 'gl', 'author', PAT_AUTHOR);
    putPat(w, 'gl', 'reviewer', PAT_REVIEWER);
    putProjectToken(w, 'gl', 'author', valueOf(PT_AUTHOR, w.authorBot.id));
    expect(w.store.resolvedGitlabPats().get('gl')?.author).toBe(PT_AUTHOR);
    const r = await remove('gl', 'author');
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({
      removed: true,
      name: 'gitlab-project-token/gl/author',
      revoked: false,
    });
    expect(r.json().note).toMatch(/not revoked on GitLab/);
    expect(w.vault.meta('gitlab-project-token/gl/author')).toBeUndefined();
    expect(w.store.resolvedGitlabPats().get('gl')).toEqual({
      author: PAT_AUTHOR,
      reviewer: PAT_REVIEWER,
    });
    expect(listAudit(w.db).find((a) => a.action === 'secret.remove')?.detail).toEqual({
      name: 'gitlab-project-token/gl/author',
      fingerprint: fingerprintOf(PT_AUTHOR),
      result: 'removed',
    });
    const again = await remove('gl', 'author');
    expect(again.statusCode).toBe(409);
    expect(again.json()).toEqual({ error: 'the vault holds no such token' });
    expect(w.fake.requests).toHaveLength(0);
    expectNoSecrets(w, [r.body, again.body]);
  });

  test('refused with 409 and the problems while the role has no gitlab-pat; the entry stays', async () => {
    const w = world();
    putPat(w, 'gl', 'author', PAT_AUTHOR);
    putProjectToken(w, 'gl', 'reviewer', valueOf(PT_REVIEWER, w.reviewerBot.id));
    const before = w.vault.snapshot('gitlab-project-token/gl/reviewer');
    const r = await remove('gl', 'reviewer');
    expect(r.statusCode).toBe(409);
    expect(r.json().error).toBe(
      'projects need gitlab-pat/gl/reviewer: removing it would park them',
    );
    expect(r.json().problems).toEqual([
      expect.objectContaining({ credential: 'gitlab-pat/gl/reviewer', kind: 'missing' }),
    ]);
    expect(w.vault.snapshot('gitlab-project-token/gl/reviewer')).toEqual(before);
    // A leftover reviewer project token never covers the reviewer (issue #1123).
    expect(w.store.resolvedGitlabPats().get('gl')?.reviewer).toBeUndefined();
    expect(listAudit(w.db).filter((a) => a.action === 'secret.remove')).toEqual([]);
    expectNoSecrets(w, [r.body]);
  });

  test("a leftover two-bot reviewer entry is removed when the reviewer's gitlab-pat is set (issue #1123)", async () => {
    const w = world();
    putPat(w, 'gl', 'author', PAT_AUTHOR);
    putPat(w, 'gl', 'reviewer', PAT_REVIEWER);
    putProjectToken(w, 'gl', 'reviewer', valueOf(PT_REVIEWER, w.reviewerBot.id));
    expect(w.store.resolvedGitlabPats().get('gl')?.reviewer).toBe(PAT_REVIEWER);
    const r = await remove('gl', 'reviewer');
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({
      removed: true,
      name: 'gitlab-project-token/gl/reviewer',
      revoked: false,
    });
    expect(w.vault.meta('gitlab-project-token/gl/reviewer')).toBeUndefined();
    expect(w.store.resolvedGitlabPats().get('gl')).toEqual({
      author: PAT_AUTHOR,
      reviewer: PAT_REVIEWER,
    });
    expect(listAudit(w.db).find((a) => a.action === 'secret.remove')?.detail).toEqual({
      name: 'gitlab-project-token/gl/reviewer',
      fingerprint: fingerprintOf(PT_REVIEWER),
      result: 'removed',
    });
    expect(w.fake.requests).toHaveLength(0);
    expectNoSecrets(w, [r.body]);
  });

  test("a starter zone's reviewer entry is removed, never refused as needed", async () => {
    const w = world();
    putProjectToken(w, 'solo', 'reviewer', valueOf(PT_REVIEWER, w.reviewerBot.id));
    const r = await remove('solo', 'reviewer');
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ removed: true, name: 'gitlab-project-token/solo/reviewer' });
    expect(w.vault.meta('gitlab-project-token/solo/reviewer')).toBeUndefined();
    expectNoSecrets(w, [r.body]);
  });

  test("an unparseable entry that is the role's only credential: 409, the entry stays", async () => {
    const w = world();
    putPat(w, 'gl', 'reviewer', PAT_REVIEWER);
    putProjectToken(w, 'gl', 'author', `bare ${PT_WRONG}`);
    const before = w.vault.snapshot('gitlab-project-token/gl/author');
    const r = await remove('gl', 'author');
    expect(r.statusCode).toBe(409);
    expect(r.json().error).toBe('projects need gitlab-pat/gl/author: removing it would park them');
    expect(r.json().problems).toEqual([
      expect.objectContaining({ credential: 'gitlab-pat/gl/author', kind: 'missing' }),
    ]);
    expect(w.vault.snapshot('gitlab-project-token/gl/author')).toEqual(before);
    expect(listAudit(w.db).filter((a) => a.action === 'secret.remove')).toEqual([]);
    expectNoSecrets(w, [r.body]);
  });

  test('an unparseable entry is removed when the role has its gitlab-pat', async () => {
    const w = world();
    putPat(w, 'gl', 'author', PAT_AUTHOR);
    putPat(w, 'gl', 'reviewer', PAT_REVIEWER);
    putProjectToken(w, 'gl', 'author', `bare ${PT_WRONG}`);
    const r = await remove('gl', 'author');
    expect(r.statusCode).toBe(200);
    expect(w.vault.meta('gitlab-project-token/gl/author')).toBeUndefined();
    expect(w.store.resolvedGitlabPats().get('gl')?.author).toBe(PAT_AUTHOR);
    expectNoSecrets(w, [r.body]);
  });

  test('a store delete that fails: 400 with the issues, audited as refused, the entry stays', async () => {
    const w = world();
    putPat(w, 'gl', 'author', PAT_AUTHOR);
    putPat(w, 'gl', 'reviewer', PAT_REVIEWER);
    putProjectToken(w, 'gl', 'author', valueOf(PT_AUTHOR, w.authorBot.id));
    const issues = [{ path: '', message: 'the new credentials do not load' }];
    const spy = vi
      .spyOn(w.store, 'deleteGitlabProjectToken')
      .mockReturnValue({ ok: false, issues });
    try {
      const r = await remove('gl', 'author');
      expect(r.statusCode).toBe(400);
      expect(r.json()).toEqual({ issues });
      expect(spy).toHaveBeenCalledWith('gl', 'author');
      expect(w.vault.meta('gitlab-project-token/gl/author')).toBeDefined();
      expect(listAudit(w.db).find((a) => a.action === 'secret.remove')?.detail).toEqual({
        name: 'gitlab-project-token/gl/author',
        fingerprint: fingerprintOf(PT_AUTHOR),
        result: 'refused',
      });
      expectNoSecrets(w, [r.body]);
    } finally {
      spy.mockRestore();
    }
  });

  test('409 with the vault off', async () => {
    world({ vaultOff: true });
    const r = await remove('gl', 'author');
    expect(r.statusCode).toBe(409);
    expect(r.json()).toEqual({ error: VAULT_DISABLED });
  });
});

describe('gitlab-project-token refusals and sudo (issue #1109)', () => {
  const calls = (zone: string, role: string, headers?: Record<string, string>) => [
    () => testRoute(zone, role, headers),
    () => remove(zone, role, headers),
    () => retire(zone, role, headers),
  ];

  test('an unknown zone or a GitHub zone: 404; a bad zone id or role: 400; never the input', async () => {
    const w = world();
    const bodies: string[] = [];
    for (const [zone, role, code, input] of [
      ['nowhere', 'author', 404, 'nowhere'],
      ['web', 'author', 404, 'web'],
      ['bad_zone', 'author', 400, 'bad_zone'],
      [encodeURIComponent(`x${PT_AUTHOR}`), 'author', 400, PT_AUTHOR],
      ['gl', 'read', 400, 'read'],
      ['gl', 'maintainer', 400, 'maintainer'],
      ['gl', encodeURIComponent(`r${PT_REVIEWER}`), 400, PT_REVIEWER],
    ] as const)
      for (const call of calls(zone, role)) {
        const r = await call();
        bodies.push(r.body);
        expect([zone, role, r.statusCode]).toEqual([zone, role, code]);
        expect([input, r.body.includes(input)]).toEqual([input, false]);
      }
    expect(w.fake.requests).toHaveLength(0);
    expect(w.vault.count()).toBe(0);
    for (const b of bodies) for (const t of ALL) expect(b.includes(t)).toBe(false);
    const audit = JSON.stringify(listAudit(w.db));
    for (const t of ALL) expect(audit.includes(t)).toBe(false);
  });

  test('a session needs sudo for both; with sudo it proceeds', async () => {
    const w = world();
    putProjectToken(w, 'solo', 'author', valueOf(PT_AUTHOR, w.authorBot.id));
    putProjectToken(w, 'solo', 'reviewer', valueOf(PT_REVIEWER, w.reviewerBot.id));
    const t = await testRoute('solo', 'author', w.asSession);
    expect(t.statusCode).toBe(403);
    expect(t.json()).toMatchObject({ sudo: 'required' });
    const del = await remove('solo', 'reviewer', w.asSession);
    expect(del.statusCode).toBe(403);
    expect(del.json()).toMatchObject({ sudo: 'required' });
    expect(w.vault.meta('gitlab-project-token/solo/reviewer')).toBeDefined();
    expect(w.fake.requests).toHaveLength(0);
    // A session without its CSRF header is refused before the route.
    const noCsrf = await testRoute('solo', 'author', {
      cookie: w.asSession.cookie,
      host: HOST,
    });
    expect(noCsrf.statusCode).toBe(403);
    w.db.prepare('UPDATE sessions SET sudo_until = ?').run(plus(t0, 60_000).toISOString());
    expect((await testRoute('solo', 'author', w.asSession)).statusCode).toBe(200);
    expect((await remove('solo', 'reviewer', w.asSession)).statusCode).toBe(200);
  });
});

describe('a planted project token (issue #1109)', () => {
  test('never appears in an answer, the audit log or the server log', async () => {
    const w = world();
    putPat(w, 'gl', 'author', PAT_AUTHOR);
    putProjectToken(w, 'gl', 'author', valueOf(PT_AUTHOR, w.authorBot.id));
    putProjectToken(w, 'gl', 'reviewer', valueOf(PT_REVIEWER, w.reviewerBot.id));
    putProjectToken(w, 'far', 'author', valueOf(PT_WRONG, 1));
    const bodies: string[] = [];
    for (const [zone, role] of [
      ['gl', 'author'],
      ['gl', 'reviewer'],
      ['far', 'author'],
      ['solo', 'reviewer'],
    ] as const) {
      bodies.push((await testRoute(zone, role)).body);
      bodies.push((await remove(zone, role)).body);
    }
    bodies.push((await inject('POST', '/api/control/secrets/reload')).body);
    expectNoSecrets(w, bodies);
  });
});

describe('the project token test is a replaceable route dependency (issue #1109)', () => {
  test('testGitlabProjectToken receives the parsed value and the zone; its result is answered', async () => {
    const w = world();
    putProjectToken(w, 'gl', 'author', valueOf(PT_AUTHOR, 5));
    const seen: { token: string; zone: string }[] = [];
    const a = Fastify();
    registerSecretRoutes(a, {
      db: w.db,
      store: w.store,
      now: () => w.clock.now,
      audit: () => {},
      testGitlabProjectToken: async (value, zone) => {
        seen.push({ token: value.token, zone: String((zone as { id?: string }).id) });
        return { ok: true, result: 'ok', live: true, botUserMatches: false };
      },
    });
    try {
      const r = await a.inject({ method: 'POST', url: `${at('gl', 'author')}/test`, payload: {} });
      expect(r.statusCode).toBe(200);
      expect(r.json()).toMatchObject({ tested: true, botUserMatches: false });
      expect(seen).toEqual([{ token: PT_AUTHOR, zone: 'gl' }]);
      expect(w.fake.requests).toHaveLength(0);
    } finally {
      await a.close();
    }
  });

  const withDep = async (
    w: World,
    dep: (value: GitlabProjectTokenValue) => Promise<{
      ok: true;
      result: string;
      live: boolean;
      login?: string;
      botUserMatches?: boolean;
    }>,
    run: (a: FastifyInstance) => Promise<void>,
  ) => {
    const audits: unknown[] = [];
    const a = Fastify();
    registerSecretRoutes(a, {
      db: w.db,
      store: w.store,
      now: () => w.clock.now,
      audit: (_req, action, detail) => audits.push({ action, detail }),
      testGitlabProjectToken: dep,
    });
    try {
      await run(a);
    } finally {
      await a.close();
    }
    return audits;
  };

  test('no botUserMatches in the answer when the test gives none', async () => {
    const w = world();
    putProjectToken(w, 'gl', 'author', valueOf(PT_AUTHOR, 5));
    await withDep(
      w,
      async () => ({ ok: true, result: 'ok', live: true }),
      async (a) => {
        const r = await a.inject({
          method: 'POST',
          url: `${at('gl', 'author')}/test`,
          payload: {},
        });
        expect(r.statusCode).toBe(200);
        expect(r.json()).toMatchObject({ tested: true, result: 'ok' });
        expect('botUserMatches' in r.json()).toBe(false);
        expect('login' in r.json()).toBe(false);
      },
    );
  });

  test('an entry replaced while GitLab answers: 409, the old result is not recorded', async () => {
    const w = world();
    putProjectToken(w, 'gl', 'author', valueOf(PT_AUTHOR, 5));
    const audits = await withDep(
      w,
      async () => {
        // A rotation lands mid-test, outside the route's queues.
        const put = w.store.putGitlabProjectToken('gl', 'author', PT_WRONG, {
          id: 12,
          projectId: 7,
          botUserId: 5,
          expiresAt: '2027-02-28',
        });
        expect(put.ok).toBe(true);
        return { ok: true, result: 'ok', live: true, botUserMatches: true };
      },
      async (a) => {
        const r = await a.inject({
          method: 'POST',
          url: `${at('gl', 'author')}/test`,
          payload: {},
        });
        expect(r.statusCode).toBe(409);
        expect(r.json()).toEqual({
          error: 'the token was replaced during the test: test it again',
        });
        expectNoSecrets(w, [r.body]);
      },
    );
    expect(w.vault.meta('gitlab-project-token/gl/author')?.testResult).toBe('minted');
    expect(audits).toEqual([]);
  });
});

describe('gitlabProjectTokenViews: a two-bot reviewer entry is a leftover (issue #1127)', () => {
  test('a parseable leftover reviewer entry, with the reviewer gitlab-pat set: neither undecryptable nor in use, but leftover; never its token', () => {
    const w = world();
    putPat(w, 'gl', 'reviewer', PAT_REVIEWER);
    putProjectToken(w, 'gl', 'author', valueOf(PT_AUTHOR, w.authorBot.id));
    putProjectToken(w, 'gl', 'reviewer', valueOf(PT_REVIEWER, w.reviewerBot.id));
    const views = gitlabProjectTokenViews(w.store).filter((v) => v.zone === 'gl');
    const meta = w.vault.meta(gitlabProjectTokenEntryName('gl', 'reviewer'));
    expect(meta).toBeDefined();
    const reviewer = views.find((v) => v.role === 'reviewer');
    expect(reviewer).toEqual({
      zone: 'gl',
      role: 'reviewer',
      name: 'gitlab-project-token/gl/reviewer',
      set: false,
      unused: true,
      fingerprint: meta?.fingerprint,
      setAt: t0.toISOString(),
    });
    expect(reviewer?.undecryptable).toBeUndefined();
    expect(reviewer?.inUse).toBeUndefined();
    expect(views.find((v) => v.role === 'author')?.inUse).toBe(true);
    expectNoSecrets(w, [JSON.stringify(views)]);
  });

  test('an unparseable or undecryptable reviewer entry still reads as undecryptable', () => {
    const w = world();
    putPat(w, 'gl', 'reviewer', PAT_REVIEWER);
    putProjectToken(w, 'gl', 'reviewer', 'not-a-project-token');
    const unparseable = gitlabProjectTokenViews(w.store).find(
      (v) => v.zone === 'gl' && v.role === 'reviewer',
    );
    expect(unparseable).toEqual({
      zone: 'gl',
      role: 'reviewer',
      name: 'gitlab-project-token/gl/reviewer',
      set: false,
      undecryptable: true,
      fingerprint: fingerprintOf('not-a-project-token'),
      setAt: t0.toISOString(),
    });
    expect(unparseable?.unused).toBeUndefined();

    putProjectToken(w, 'gl', 'reviewer', valueOf(PT_REVIEWER, w.reviewerBot.id));
    const get = w.vault.get.bind(w.vault);
    const spy = vi.spyOn(w.vault, 'get').mockImplementation((name: string) => {
      if (name === gitlabProjectTokenEntryName('gl', 'reviewer'))
        throw new VaultKeyError('the vault key does not open this entry');
      return get(name);
    });
    try {
      const undecryptable = gitlabProjectTokenViews(w.store).find(
        (v) => v.zone === 'gl' && v.role === 'reviewer',
      );
      expect(undecryptable?.undecryptable).toBe(true);
      expect(undecryptable?.unused).toBeUndefined();
      expect(undecryptable?.inUse).toBeUndefined();
      expectNoSecrets(w, [JSON.stringify(undecryptable)]);
    } finally {
      spy.mockRestore();
    }
  });

  test('a two-bot zone with no reviewer entry has no reviewer view; the author view is unchanged', () => {
    const w = world();
    putPat(w, 'gl', 'reviewer', PAT_REVIEWER);
    putProjectToken(w, 'gl', 'author', valueOf(PT_AUTHOR, w.authorBot.id));
    const views = gitlabProjectTokenViews(w.store).filter((v) => v.zone === 'gl');
    const meta = w.vault.meta(gitlabProjectTokenEntryName('gl', 'author'));
    expect(views).toEqual([
      {
        zone: 'gl',
        role: 'author',
        name: 'gitlab-project-token/gl/author',
        set: true,
        fingerprint: meta?.fingerprint,
        setAt: t0.toISOString(),
        expiresAt: '2027-01-31',
        inUse: true,
      },
    ]);
    expectNoSecrets(w, [JSON.stringify(views)]);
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

describe('POST /api/control/secrets/gitlab-project-token/:zone/:role/retire (issue #1132)', () => {
  const REVIEWER = 'gitlab-project-token/gl/reviewer';
  const SELF = '/api/v4/personal_access_tokens/self';
  const retireAudits = (w: World) =>
    listAudit(w.db)
      .filter((a) => a.action === 'secret.revoke' || a.action === 'secret.remove')
      .map((a) => ({ action: a.action, detail: a.detail }))
      .reverse();
  /** A leftover reviewer entry on the two-bot zone, its gitlab-pat set. */
  const leftover = () => {
    const w = world();
    putPat(w, 'gl', 'author', PAT_AUTHOR);
    putPat(w, 'gl', 'reviewer', PAT_REVIEWER);
    putProjectToken(w, 'gl', 'reviewer', valueOf(PT_REVIEWER, w.reviewerBot.id));
    return w;
  };

  test('a two-bot leftover reviewer entry is revoked on GitLab with itself, then removed from the vault', async () => {
    const w = leftover();
    const r = await retire('gl', 'reviewer');
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({
      retired: true,
      name: REVIEWER,
      gitlab: 'revoked',
      removed: true,
    });
    expect(r.json().note).toMatch(/GitLab revoked the token/);
    expect(w.fake.requests.map((q) => `${q.method} ${q.path} ${q.user}`)).toEqual([
      `DELETE ${SELF} project_7_bot_r`,
    ]);
    expect(w.fake.revokedTokens()).toBe(1);
    expect(w.vault.meta(REVIEWER)).toBeUndefined();
    expect(w.store.resolvedGitlabPats().get('gl')?.reviewer).toBe(PAT_REVIEWER);
    expect(retireAudits(w)).toEqual([
      {
        action: 'secret.revoke',
        detail: { name: REVIEWER, fingerprint: fingerprintOf(PT_REVIEWER), result: 'revoked' },
      },
      {
        action: 'secret.remove',
        detail: { name: REVIEWER, fingerprint: fingerprintOf(PT_REVIEWER), result: 'removed' },
      },
    ]);
    // Retired once: nothing is left to retire.
    const again = await retire('gl', 'reviewer');
    expect(again.statusCode).toBe(409);
    expect(again.json()).toEqual({ error: 'the vault holds no such token' });
    expect(w.fake.requests).toHaveLength(1);
    expectNoSecrets(w, [r.body, again.body]);
  });

  test("a starter zone's leftover reviewer entry is retired the same way", async () => {
    const w = world();
    putProjectToken(w, 'solo', 'reviewer', valueOf(PT_REVIEWER, w.reviewerBot.id));
    const r = await retire('solo', 'reviewer');
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({
      retired: true,
      name: 'gitlab-project-token/solo/reviewer',
      gitlab: 'revoked',
      removed: true,
    });
    expect(w.fake.revokedTokens()).toBe(1);
    expect(w.vault.meta('gitlab-project-token/solo/reviewer')).toBeUndefined();
    expectNoSecrets(w, [r.body]);
  });

  test('a token GitLab reports dead (401) is still removed, and the answer says so', async () => {
    const w = world();
    putProjectToken(w, 'gl', 'reviewer', valueOf(PT_WRONG, 1));
    const r = await retire('gl', 'reviewer');
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ retired: true, gitlab: 'already dead', removed: true });
    expect(r.json().note).toMatch(/already dead/);
    expect(w.vault.meta(REVIEWER)).toBeUndefined();
    expect(retireAudits(w).map((a) => [a.action, a.detail.result])).toEqual([
      ['secret.revoke', 'already dead'],
      ['secret.remove', 'removed'],
    ]);
    expectNoSecrets(w, [r.body]);
  });

  test.each([403, 404, 500, 302])(
    'GitLab answers %i: the entry stays with no vault write; the answer gives the status and the by-hand advice',
    async (status) => {
      const w = leftover();
      w.fake.setSelfRevokeStatus(status);
      const before = w.vault.snapshot(REVIEWER);
      const del = vi.spyOn(w.store, 'deleteGitlabProjectToken');
      try {
        const r = await retire('gl', 'reviewer');
        expect(r.statusCode).toBe(502);
        expect(r.json()).toMatchObject({ retired: false, name: REVIEWER, status });
        const error = r.json().error as string;
        expect(error).toContain(`HTTP ${status}`);
        expect(error).toContain('revoke the token on GitLab by hand');
        expect(error).toContain(`jumpmaster ctl secrets remove ${REVIEWER}`);
        expect(error).not.toContain('Refused by the test');
        expect(del).not.toHaveBeenCalled();
        expect(w.vault.snapshot(REVIEWER)).toEqual(before);
        expect(retireAudits(w)).toEqual([
          {
            action: 'secret.revoke',
            detail: {
              name: REVIEWER,
              fingerprint: fingerprintOf(PT_REVIEWER),
              result: `failed (HTTP ${status})`,
            },
          },
        ]);
        expectNoSecrets(w, [r.body]);
      } finally {
        del.mockRestore();
      }
    },
  );

  test('no answer from GitLab: the entry stays; the answer says no answer', async () => {
    const w = world();
    putProjectToken(w, 'far', 'reviewer', valueOf(PT_REVIEWER, 1));
    const before = w.vault.snapshot('gitlab-project-token/far/reviewer');
    const r = await retire('far', 'reviewer');
    expect(r.statusCode).toBe(502);
    expect(r.json()).toMatchObject({ retired: false, status: null });
    expect(r.json().error).toContain('no answer');
    expect(r.json().error).toContain('revoke the token on GitLab by hand');
    expect(w.vault.snapshot('gitlab-project-token/far/reviewer')).toEqual(before);
    expect(retireAudits(w).map((a) => a.detail.result)).toEqual(['failed (no answer)']);
    expectNoSecrets(w, [r.body]);
  });

  test('revoked, but the vault delete fails: the token is dead, the entry remains, audited as refused', async () => {
    const w = leftover();
    const issues = [{ path: '', message: 'the new credentials do not load' }];
    const spy = vi
      .spyOn(w.store, 'deleteGitlabProjectToken')
      .mockReturnValue({ ok: false, issues });
    try {
      const r = await retire('gl', 'reviewer');
      expect(r.statusCode).toBe(409);
      expect(r.json()).toMatchObject({
        retired: false,
        name: REVIEWER,
        gitlab: 'revoked',
        removed: false,
        issues,
      });
      expect(r.json().error).toMatch(/dead on GitLab/);
      expect(r.json().error).toMatch(/still in the vault/);
      expect(r.json().error).toContain(`jumpmaster ctl secrets remove ${REVIEWER}`);
      expect(spy).toHaveBeenCalledWith('gl', 'reviewer');
      expect(w.vault.meta(REVIEWER)).toBeDefined();
      expect(w.fake.revokedTokens()).toBe(1);
      expect(retireAudits(w)).toEqual([
        {
          action: 'secret.revoke',
          detail: { name: REVIEWER, fingerprint: fingerprintOf(PT_REVIEWER), result: 'revoked' },
        },
        {
          action: 'secret.remove',
          detail: { name: REVIEWER, fingerprint: fingerprintOf(PT_REVIEWER), result: 'refused' },
        },
      ]);
      expectNoSecrets(w, [r.body]);
    } finally {
      spy.mockRestore();
    }
  });

  test('an undecryptable or unparseable entry: refused, no GitLab call, no vault write, the by-hand advice', async () => {
    const w = world();
    putPat(w, 'gl', 'reviewer', PAT_REVIEWER);
    putProjectToken(w, 'gl', 'reviewer', `bare ${PT_WRONG}`);
    putProjectToken(w, 'solo', 'reviewer', valueOf(PT_REVIEWER, w.reviewerBot.id));
    w.db
      .prepare('UPDATE vault SET nonce = ? WHERE name = ?')
      .run(randomBytes(12), 'gitlab-project-token/solo/reviewer');
    const before = [
      w.vault.snapshot(REVIEWER),
      w.vault.snapshot('gitlab-project-token/solo/reviewer'),
    ];
    const bodies: string[] = [];
    for (const zone of ['gl', 'solo']) {
      const r = await retire(zone, 'reviewer');
      bodies.push(r.body);
      expect(r.statusCode).toBe(409);
      const error = r.json().error as string;
      expect(error).toMatch(/can't be read to revoke it/);
      expect(error).toContain('revoke the token on GitLab by hand');
      expect(error).toContain(
        `jumpmaster ctl secrets remove gitlab-project-token/${zone}/reviewer`,
      );
    }
    expect(JSON.parse(bodies[0] ?? '{}').error).toMatch(/not a project access token/);
    expect(JSON.parse(bodies[1] ?? '{}').error).toMatch(/does not decrypt/);
    expect(w.fake.requests).toHaveLength(0);
    expect([
      w.vault.snapshot(REVIEWER),
      w.vault.snapshot('gitlab-project-token/solo/reviewer'),
    ]).toEqual(before);
    expect(retireAudits(w)).toEqual([]);
    expectNoSecrets(w, bodies);
    expect(bodies.join('\n')).not.toContain('bare');
  });

  test('refused with fixed text, no GitLab call, no vault write: author, missing, malformed, unknown zone, GitHub zone', async () => {
    const w = world();
    putPat(w, 'gl', 'author', PAT_AUTHOR);
    putProjectToken(w, 'gl', 'author', valueOf(PT_AUTHOR, w.authorBot.id));
    const before = w.vault.snapshot('gitlab-project-token/gl/author');
    const count = w.vault.count();
    const cases = [
      [
        'gl',
        'author',
        400,
        'only a leftover gitlab-project-token/<zone>/reviewer entry is retired',
      ],
      ['solo', 'reviewer', 409, 'the vault holds no such token'],
      ['bad_zone', 'reviewer', 400, null],
      ['gl', 'maintainer', 400, null],
      [encodeURIComponent(`x${PT_REVIEWER}`), 'reviewer', 400, null],
      ['nowhere', 'reviewer', 404, 'unknown GitLab project'],
      ['web', 'reviewer', 404, 'unknown GitLab project'],
    ] as const;
    const bodies: string[] = [];
    for (const [zone, role, code, error] of cases) {
      const r = await retire(zone, role);
      bodies.push(r.body);
      expect([zone, role, r.statusCode]).toEqual([zone, role, code]);
      if (error) expect(r.json()).toEqual({ error });
      else expect(r.json().error).toMatch(/^a GitLab project access token is/);
    }
    expect(w.fake.requests).toHaveLength(0);
    expect(w.vault.snapshot('gitlab-project-token/gl/author')).toEqual(before);
    expect(w.vault.count()).toBe(count);
    expect(retireAudits(w)).toEqual([]);
    // The bodies and the audit only: the request log holds the malformed URL as sent.
    for (const b of bodies) for (const t of ALL) expect(b.includes(t)).toBe(false);
    const audit = JSON.stringify(listAudit(w.db));
    for (const t of ALL) expect(audit.includes(t)).toBe(false);
    await app?.close();
    w.fake.stop();
    const off = world({ vaultOff: true });
    const r = await retire('gl', 'reviewer');
    expect(r.statusCode).toBe(409);
    expect(r.json()).toEqual({ error: VAULT_DISABLED });
    expect(off.fake.requests).toHaveLength(0);
  });

  test("auth, CSRF and sudo match the remove route's; with sudo it proceeds", async () => {
    const w = world();
    putProjectToken(w, 'solo', 'reviewer', valueOf(PT_REVIEWER, w.reviewerBot.id));
    const none = await retire('solo', 'reviewer', { host: HOST });
    expect(none.statusCode).toBe(401);
    const del = await remove('solo', 'reviewer', { host: HOST });
    expect(del.statusCode).toBe(401);
    const noSudo = await retire('solo', 'reviewer', w.asSession);
    expect(noSudo.statusCode).toBe(403);
    expect(noSudo.json()).toEqual({
      error: 'removing a credential asks for your passphrase again',
      sudo: 'required',
    });
    const noCsrf = await retire('solo', 'reviewer', { cookie: w.asSession.cookie, host: HOST });
    expect(noCsrf.statusCode).toBe(403);
    expect(
      (await remove('solo', 'reviewer', { cookie: w.asSession.cookie, host: HOST })).statusCode,
    ).toBe(403);
    expect(w.vault.meta('gitlab-project-token/solo/reviewer')).toBeDefined();
    expect(w.fake.requests).toHaveLength(0);
    w.db.prepare('UPDATE sessions SET sudo_until = ?').run(plus(t0, 60_000).toISOString());
    const ok = await retire('solo', 'reviewer', w.asSession);
    expect(ok.statusCode).toBe(200);
    expect(w.vault.meta('gitlab-project-token/solo/reviewer')).toBeUndefined();
    expectNoSecrets(w, [none.body, noSudo.body, noCsrf.body, ok.body]);
  });

  test("the revoke is a route dependency: it gets the stored token and the zone; the default sends through the zone's CA fetch", async () => {
    const w = leftover();
    const seen: { token: string; zone: string }[] = [];
    const a = Fastify();
    registerSecretRoutes(a, {
      db: w.db,
      store: w.store,
      now: () => w.clock.now,
      audit: () => {},
      revokeGitlabProjectToken: async (token, zone) => {
        seen.push({ token, zone: zone.id });
        return 'already dead';
      },
    });
    try {
      const r = await a.inject({ method: 'POST', url: `${at('gl', 'reviewer')}/retire` });
      expect(r.statusCode).toBe(200);
      expect(r.json()).toMatchObject({ retired: true, gitlab: 'already dead' });
      expect(seen).toEqual([{ token: PT_REVIEWER, zone: 'gl' }]);
      expect(w.fake.requests).toHaveLength(0);
    } finally {
      await a.close();
    }

    await app?.close();
    w.fake.stop();
    const c = world({ caCert: PEM });
    putPat(c, 'gl', 'reviewer', PAT_REVIEWER);
    putProjectToken(c, 'gl', 'reviewer', valueOf(PT_REVIEWER, c.reviewerBot.id));
    const cas: (string | undefined)[] = [];
    const b = Fastify();
    registerSecretRoutes(b, {
      db: c.db,
      store: c.store,
      now: () => c.clock.now,
      audit: () => {},
      gitlabFetchFor: (caCert) => {
        cas.push(caCert);
        return globalThis.fetch;
      },
    });
    try {
      const r = await b.inject({ method: 'POST', url: `${at('gl', 'reviewer')}/retire` });
      expect(r.statusCode).toBe(200);
      expect(r.json()).toMatchObject({ retired: true, gitlab: 'revoked' });
      expect(cas).toEqual([PEM]);
      expect(c.fake.revokedTokens()).toBe(1);
      expectNoSecrets(c, [r.body]);
    } finally {
      await b.close();
    }
  });
});
