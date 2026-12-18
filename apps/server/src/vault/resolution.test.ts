import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gitlabBasicAuth, gitlabBasicAuthAs } from '@jumpmaster/protocol';
import { describe, expect, test, vi } from 'vitest';
import { openDb } from '../db/open.js';
import { ScrubSet } from '../forge/scrub-set.js';
import { scrub } from '../scrub.js';
import { t0, tmpDbFile } from '../test/helpers.js';
import {
  type AppRole,
  appEntryName,
  type GitHubAppEntry,
  readAppEntry,
  serializeAppEntry,
} from './github-app-entries.js';
import { gitlabPatEntryName, gitlabReadEntryName } from './gitlab-pat-entries.js';
import {
  formatGitlabProjectTokenValue,
  gitlabProjectTokenEntryName,
} from './gitlab-project-token-entries.js';
import {
  appInstallationFor,
  credentialFor,
  gitlabPatValueOf,
  isAppAuthorZone,
  isAppReviewerZone,
  type ResolvedApps,
  resolveAppEntries,
  resolveGitlabPatEntries,
  withoutGitlabPat,
  withoutGitlabProjectToken,
} from './resolution.js';
import { openVault, type Vault } from './vault.js';

const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const PEM = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const PEM_LINES = PEM.split('\n').filter((l) => l !== '' && !l.startsWith('-----'));

const entry = (over: Partial<GitHubAppEntry> = {}): GitHubAppEntry => ({
  appId: '123456',
  slug: 'acme-jumpmaster-author',
  clientId: 'Iv23liClientId0001',
  pem: PEM,
  importedAt: '2026-11-15T10:00:00.000Z',
  ...over,
});

const keyFile = (): string => {
  const f = join(mkdtempSync(join(tmpdir(), 'jm-vault-')), 'vault_key');
  writeFileSync(f, `${randomBytes(32).toString('base64url')}\n`, { mode: 0o600 });
  chmodSync(f, 0o600);
  return f;
};

const setup = (): { vault: Vault; secretsDir: string; dbFile: string } => {
  const dbFile = tmpDbFile();
  const v = openVault(keyFile(), openDb(dbFile));
  if (v === 'disabled') throw new Error('expected a vault');
  return { vault: v, secretsDir: mkdtempSync(join(tmpdir(), 'jm-secrets-')), dbFile };
};

const writeEntryFile = (dir: string, owner: string, role: AppRole, text: string): string => {
  mkdirSync(join(dir, 'github-app', owner), { recursive: true });
  const p = join(dir, 'github-app', owner, `${role}.json`);
  writeFileSync(p, text, { mode: 0o600 });
  chmodSync(p, 0o600);
  return p;
};

const twoBot = (repo: string) => ({ repo, identity: 'two-bot' as const });
const starter = (repo: string) => ({ repo, identity: 'starter' as const });
const PAT_AUTHOR = { ref: { kind: 'github-pat', name: 'githubAuthorToken' } };
const PAT_REVIEWER = { ref: { kind: 'github-pat', name: 'githubReviewerToken' } };
const app = (owner: string) => ({ ref: { kind: 'github-app', owner } });

describe('resolveAppEntries', () => {
  test('reads each distinct two-bot owner once, for both roles', () => {
    const { vault, secretsDir } = setup();
    vault.put(appEntryName('acme', 'author'), serializeAppEntry(entry()), { now: t0 });
    const read = vi.fn(readAppEntry);
    const apps = resolveAppEntries([twoBot('acme/a'), { repo: 'Acme/b' }, twoBot('globex/c')], {
      vault,
      secretsDir,
      scrubSet: new ScrubSet(),
      read,
    });
    const calls = read.mock.calls.map(([, owner, role]) => `${owner}/${role}`).sort();
    expect(calls).toEqual(['acme/author', 'acme/reviewer', 'globex/author', 'globex/reviewer']);
    expect([...apps.keys()].sort()).toEqual(['acme', 'globex']);
    expect(apps.get('acme')?.author).toMatchObject({ source: 'vault' });
    expect(apps.get('acme')?.reviewer).toEqual({ source: 'missing' });
    expect(apps.get('globex')?.author).toEqual({ source: 'missing' });
    expect(apps.get('globex')?.reviewer).toEqual({ source: 'missing' });
  });

  test('a resolved PEM is pinned: thousands of later minted values never evict its lines', () => {
    const { vault, secretsDir } = setup();
    vault.put(appEntryName('acme', 'author'), serializeAppEntry(entry()), { now: t0 });
    const set = new ScrubSet(64, () => {});
    resolveAppEntries([twoBot('acme/a')], { vault, secretsDir, scrubSet: set });
    for (let i = 0; i < 5000; i++) set.add(`minted-value-${i}-xx`);
    const lines = entry()
      .pem.split('\n')
      .filter((l) => l.length >= 40 && !l.startsWith('-----'));
    expect(lines.length).toBeGreaterThan(0);
    const values = set.values();
    for (const l of lines) expect(values).toContain(l);
    expect(values).toContain(entry().pem);
  });

  test('a starter-only owner is not read, and its zone gets the PAT', () => {
    const { vault, secretsDir } = setup();
    vault.put(appEntryName('acme', 'author'), serializeAppEntry(entry()), { now: t0 });
    const read = vi.fn(readAppEntry);
    const z = starter('acme/x');
    const apps = resolveAppEntries([z], { vault, secretsDir, scrubSet: new ScrubSet(), read });
    expect(read).not.toHaveBeenCalled();
    expect(apps.size).toBe(0);
    expect(credentialFor(z, 'author', apps)).toEqual(PAT_AUTHOR);
    expect(credentialFor(z, 'reviewer', apps)).toEqual(PAT_REVIEWER);
  });

  test('a starter zone gets the PAT even when its owner is read for a two-bot zone', () => {
    const { vault, secretsDir } = setup();
    vault.put(appEntryName('acme', 'author'), serializeAppEntry(entry()), { now: t0 });
    const apps = resolveAppEntries([twoBot('acme/a'), starter('acme/b')], {
      vault,
      secretsDir,
      scrubSet: new ScrubSet(),
    });
    expect(credentialFor(twoBot('acme/a'), 'author', apps)).toEqual(app('acme'));
    expect(credentialFor(starter('acme/b'), 'author', apps)).toEqual(PAT_AUTHOR);
  });

  test('a malformed entry file under a starter-only owner does not throw', () => {
    const { vault, secretsDir } = setup();
    writeEntryFile(secretsDir, 'acme', 'author', '{not json');
    expect(() =>
      resolveAppEntries([starter('acme/x')], { vault, secretsDir, scrubSet: new ScrubSet() }),
    ).not.toThrow();
  });

  test('a malformed entry file for a two-bot owner throws naming the path, never the PEM', () => {
    const { vault, secretsDir } = setup();
    const path = writeEntryFile(
      secretsDir,
      'acme',
      'author',
      JSON.stringify({ ...entry(), appId: 'abc' }),
    );
    let msg = '';
    try {
      resolveAppEntries([twoBot('acme/x')], { vault, secretsDir, scrubSet: new ScrubSet() });
    } catch (e) {
      msg = (e as Error).message;
    }
    expect(msg).toContain(path);
    expect(msg).not.toContain('PRIVATE KEY');
    for (const l of PEM_LINES) expect(msg).not.toContain(l);
  });

  test('a two-bot zone on an owner that is not a GitHub owner name is skipped, with PAT refs', () => {
    const { vault, secretsDir } = setup();
    const read = vi.fn(readAppEntry);
    const z = twoBot('my_org/x');
    let apps: ResolvedApps = new Map();
    expect(() => {
      apps = resolveAppEntries([z], { vault, secretsDir, scrubSet: new ScrubSet(), read });
    }).not.toThrow();
    expect(read).not.toHaveBeenCalled();
    expect(credentialFor(z, 'author', apps)).toEqual(PAT_AUTHOR);
    expect(credentialFor(z, 'reviewer', apps)).toEqual(PAT_REVIEWER);
  });

  test('both entries: app refs for both roles; only the author: author app, reviewer PAT', () => {
    const { vault, secretsDir } = setup();
    vault.put(appEntryName('acme', 'author'), serializeAppEntry(entry()), { now: t0 });
    vault.put(appEntryName('acme', 'reviewer'), serializeAppEntry(entry({ slug: 'rev' })), {
      now: t0,
    });
    writeEntryFile(secretsDir, 'globex', 'author', serializeAppEntry(entry({ slug: 'g' })));
    const a = twoBot('acme/x');
    const g = twoBot('globex/y');
    const apps = resolveAppEntries([a, g], { vault, secretsDir, scrubSet: new ScrubSet() });
    expect(credentialFor(a, 'author', apps)).toEqual(app('acme'));
    expect(credentialFor(a, 'reviewer', apps)).toEqual(app('acme'));
    expect(credentialFor(g, 'author', apps)).toEqual(app('globex'));
    expect(credentialFor(g, 'reviewer', apps)).toEqual(PAT_REVIEWER);
  });

  test('owners match case-insensitively', () => {
    const { vault, secretsDir } = setup();
    vault.put(appEntryName('acme', 'author'), serializeAppEntry(entry()), { now: t0 });
    const apps = resolveAppEntries([twoBot('Acme/x'), twoBot('acme/y')], {
      vault,
      secretsDir,
      scrubSet: new ScrubSet(),
    });
    expect([...apps.keys()]).toEqual(['acme']);
    expect(credentialFor(twoBot('Acme/x'), 'author', apps)).toEqual(app('acme'));
    expect(credentialFor(twoBot('ACME/z'), 'author', apps)).toEqual(app('acme'));
  });

  test('an undecryptable entry gives the app ref with a problem, never the PAT', () => {
    const { vault, secretsDir, dbFile } = setup();
    vault.put(appEntryName('acme', 'author'), serializeAppEntry(entry()), { now: t0 });
    const other = openVault(keyFile(), openDb(dbFile));
    if (other === 'disabled') throw new Error('expected a vault');
    const z = twoBot('acme/x');
    const apps = resolveAppEntries([z], { vault: other, secretsDir, scrubSet: new ScrubSet() });
    const r = credentialFor(z, 'author', apps);
    expect(r).toEqual({ ref: { kind: 'github-app', owner: 'acme' }, problem: 'undecryptable' });
    expect(r.ref.kind).not.toBe('github-pat');
    expect(credentialFor(z, 'reviewer', apps)).toEqual(PAT_REVIEWER);
  });

  test('every loaded PEM is registered with the scrub set before resolution returns', () => {
    const { vault, secretsDir } = setup();
    vault.put(appEntryName('acme', 'author'), serializeAppEntry(entry()), { now: t0 });
    const set = new ScrubSet();
    resolveAppEntries([twoBot('acme/x')], { vault, secretsDir, scrubSet: set });
    const body = PEM_LINES.join('');
    const line = PEM_LINES[1] as string;
    expect(scrub(`key: ${PEM}`, undefined, [], set)).toBe('key: [redacted]');
    expect(scrub(`body ${body}`, undefined, [], set)).toBe('body [redacted]');
    expect(scrub(`line ${line}`, undefined, [], set)).toBe('line [redacted]');
  });

  test('a PEM replaced by a later resolution stays in the scrub set', () => {
    const { vault, secretsDir } = setup();
    const set = new ScrubSet();
    const next = generateKeyPairSync('rsa', { modulusLength: 2048 })
      .privateKey.export({ type: 'pkcs8', format: 'pem' })
      .toString();
    vault.put(appEntryName('acme', 'author'), serializeAppEntry(entry()), { now: t0 });
    resolveAppEntries([twoBot('acme/x')], { vault, secretsDir, scrubSet: set });
    vault.put(appEntryName('acme', 'author'), serializeAppEntry(entry({ pem: next })), { now: t0 });
    resolveAppEntries([twoBot('acme/x')], { vault, secretsDir, scrubSet: set });
    expect(scrub(`old ${PEM} new ${next}`, undefined, [], set)).toBe(
      'old [redacted] new [redacted]',
    );
  });

  test('no returned value other than entry holds the PEM', () => {
    const { vault, secretsDir } = setup();
    vault.put(appEntryName('acme', 'author'), serializeAppEntry(entry()), { now: t0 });
    const z = twoBot('acme/x');
    const apps = resolveAppEntries([z], { vault, secretsDir, scrubSet: new ScrubSet() });
    const out = JSON.stringify([
      credentialFor(z, 'author', apps),
      credentialFor(z, 'reviewer', apps),
    ]);
    for (const l of PEM_LINES) expect(out).not.toContain(l);
  });
});

describe('appInstallationFor (spec §4.2)', () => {
  const githubApp = { repositoryId: 123, installations: { author: 11, reviewer: 22 } };
  const zone = (extra: Record<string, unknown> = {}) => ({ repo: 'octo/web', ...extra });

  test('a two-bot zone with both roles recorded gives each role its installation and the shared repository', () => {
    const z = zone({ identity: 'two-bot', githubApp });
    expect(appInstallationFor(z, 'author')).toEqual({ installationId: 11, repositoryId: 123 });
    expect(appInstallationFor(z, 'reviewer')).toEqual({ installationId: 22, repositoryId: 123 });
  });

  test('identity absent is two-bot', () => {
    expect(appInstallationFor(zone({ githubApp }), 'reviewer')).toEqual({
      installationId: 22,
      repositoryId: 123,
    });
  });

  test('only the author recorded: the reviewer gives undefined', () => {
    const z = zone({ githubApp: { repositoryId: 123, installations: { author: 11 } } });
    expect(appInstallationFor(z, 'author')).toEqual({ installationId: 11, repositoryId: 123 });
    expect(appInstallationFor(z, 'reviewer')).toBeUndefined();
  });

  test('no githubApp gives undefined', () => {
    expect(appInstallationFor(zone(), 'author')).toBeUndefined();
    expect(appInstallationFor(zone({ identity: 'two-bot' }), 'reviewer')).toBeUndefined();
  });

  test('a starter zone gives undefined even with ids recorded', () => {
    const z = zone({ identity: 'starter', githubApp });
    expect(appInstallationFor(z, 'author')).toBeUndefined();
    expect(appInstallationFor(z, 'reviewer')).toBeUndefined();
  });
});

describe('isAppReviewerZone (issue #237)', () => {
  const githubApp = { repositoryId: 123, installations: { author: 11, reviewer: 22 } };
  const entry: GitHubAppEntry = {
    appId: '9',
    slug: 'rev',
    clientId: 'c',
    pem: 'unused',
    importedAt: '2026-11-01',
  };
  const present = { source: 'vault', fingerprint: 'fp', entry } as const;
  const missing = { source: 'missing' } as const;
  const apps = (reviewer: unknown): ResolvedApps =>
    new Map([['octo', { author: present, reviewer }]]) as unknown as ResolvedApps;

  test('a two-bot zone with a reviewer app and a recorded reviewer installation is one', () => {
    expect(isAppReviewerZone({ repo: 'octo/web', githubApp }, apps(present))).toBe(true);
  });

  test('no reviewer entry, an undecryptable one, no recorded installation or a starter zone is not', () => {
    expect(isAppReviewerZone({ repo: 'octo/web', githubApp }, apps(missing))).toBe(false);
    expect(
      isAppReviewerZone(
        { repo: 'octo/web', githubApp },
        apps({ source: 'missing', undecryptable: true }),
      ),
    ).toBe(false);
    expect(
      isAppReviewerZone(
        { repo: 'octo/web', githubApp: { repositoryId: 123, installations: { author: 11 } } },
        apps(present),
      ),
    ).toBe(false);
    expect(
      isAppReviewerZone({ repo: 'octo/web', identity: 'starter', githubApp }, apps(present)),
    ).toBe(false);
  });
});

describe('isAppAuthorZone (issue #249)', () => {
  const githubApp = { repositoryId: 123, installations: { author: 11, reviewer: 22 } };
  const entry: GitHubAppEntry = {
    appId: '8',
    slug: 'auth',
    clientId: 'c',
    pem: 'unused',
    importedAt: '2026-11-01',
  };
  const present = { source: 'vault', fingerprint: 'fp', entry } as const;
  const missing = { source: 'missing' } as const;
  const apps = (author: unknown): ResolvedApps =>
    new Map([['octo', { author, reviewer: present }]]) as unknown as ResolvedApps;

  test('a two-bot zone with a decryptable author app and a recorded author installation is one', () => {
    expect(isAppAuthorZone({ repo: 'octo/web', githubApp }, apps(present))).toBe(true);
  });

  test('a starter zone is not', () => {
    expect(
      isAppAuthorZone({ repo: 'octo/web', identity: 'starter', githubApp }, apps(present)),
    ).toBe(false);
  });

  test('an author PAT (no author entry) is not', () => {
    expect(isAppAuthorZone({ repo: 'octo/web', githubApp }, apps(missing))).toBe(false);
    expect(isAppAuthorZone({ repo: 'octo/web', githubApp }, new Map())).toBe(false);
  });

  test('an undecryptable author entry is not', () => {
    expect(
      isAppAuthorZone(
        { repo: 'octo/web', githubApp },
        apps({ source: 'missing', undecryptable: true }),
      ),
    ).toBe(false);
  });

  test('a missing author installation is not', () => {
    expect(
      isAppAuthorZone(
        { repo: 'octo/web', githubApp: { repositoryId: 123, installations: { reviewer: 22 } } },
        apps(present),
      ),
    ).toBe(false);
    expect(isAppAuthorZone({ repo: 'octo/web' }, apps(present))).toBe(false);
  });
});

describe('resolveGitlabPatEntries (§9, issue #719)', () => {
  const AUTHOR = 'plain-author-value-0000000001';
  const REVIEWER = 'plain-reviewer-value-000000002';
  const gitlab = (id: string, identity?: 'starter' | 'two-bot') => ({
    id,
    forge: 'gitlab' as const,
    ...(identity ? { identity } : {}),
  });
  const putBoth = (vault: Vault, id: string) => {
    vault.put(gitlabPatEntryName(id, 'author'), AUTHOR, { now: t0 });
    vault.put(gitlabPatEntryName(id, 'reviewer'), REVIEWER, { now: t0 });
  };

  test('a two-bot GitLab zone gives both present values', () => {
    const { vault } = setup();
    putBoth(vault, 'web');
    const r = resolveGitlabPatEntries([gitlab('web')], { vault, scrubSet: new ScrubSet() });
    expect([...r]).toEqual([['web', { author: AUTHOR, reviewer: REVIEWER }]]);
    expect(
      resolveGitlabPatEntries([gitlab('web', 'two-bot')], { vault, scrubSet: new ScrubSet() }),
    ).toEqual(r);
  });

  test('a starter GitLab zone reads the author only', () => {
    const { vault } = setup();
    putBoth(vault, 'web');
    const get = vi.spyOn(vault, 'get');
    const r = resolveGitlabPatEntries([gitlab('web', 'starter')], {
      vault,
      scrubSet: new ScrubSet(),
    });
    expect([...r]).toEqual([['web', { author: AUTHOR }]]);
    // The reviewer is never read, of either kind; the read deploy token is, in either mode
    // (issue #831).
    expect(get.mock.calls).toEqual([
      [gitlabProjectTokenEntryName('web', 'author')],
      [gitlabPatEntryName('web', 'author')],
      [gitlabReadEntryName('web')],
    ]);
  });

  test('a GitHub zone is not read for', () => {
    const { vault } = setup();
    putBoth(vault, 'web');
    const get = vi.spyOn(vault, 'get');
    const zones = [{ id: 'web' }, { id: 'web', forge: 'github' as const }];
    expect(resolveGitlabPatEntries(zones, { vault, scrubSet: new ScrubSet() }).size).toBe(0);
    expect(get).not.toHaveBeenCalled();
  });

  test('a disabled vault gives missing roles', () => {
    const r = resolveGitlabPatEntries([gitlab('web')], {
      vault: 'disabled',
      scrubSet: new ScrubSet(),
    });
    expect([...r]).toEqual([['web', {}]]);
  });

  test('a missing entry gives a missing role', () => {
    const { vault } = setup();
    vault.put(gitlabPatEntryName('web', 'reviewer'), REVIEWER, { now: t0 });
    const r = resolveGitlabPatEntries([gitlab('web')], { vault, scrubSet: new ScrubSet() });
    expect([...r]).toEqual([['web', { reviewer: REVIEWER }]]);
  });

  test('an undecryptable entry gives a missing role, with no throw and no log line', () => {
    const { vault, dbFile } = setup();
    putBoth(vault, 'web');
    const other = openVault(keyFile(), openDb(dbFile));
    if (other === 'disabled') throw new Error('expected a vault');
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const warn = vi.fn();
    try {
      const r = resolveGitlabPatEntries([gitlab('web')], {
        vault: other,
        scrubSet: new ScrubSet(64, warn),
      });
      expect([...r]).toEqual([['web', {}]]);
      expect(err).not.toHaveBeenCalled();
      expect(warn).not.toHaveBeenCalled();
    } finally {
      err.mockRestore();
    }
  });

  test('each present value is pinned: it outlives eviction and a log line is scrubbed', () => {
    const { vault } = setup();
    putBoth(vault, 'web');
    const set = new ScrubSet(2, () => {});
    resolveGitlabPatEntries([gitlab('web')], { vault, scrubSet: set });
    for (let i = 0; i < 5; i += 1) set.add(`minted-token-value-${i}-0000000000`);
    expect(set.values()).toEqual(expect.arrayContaining([AUTHOR, REVIEWER]));
    expect(scrub(`a ${AUTHOR} r ${REVIEWER}`, undefined, [], set)).toBe(
      'a [redacted] r [redacted]',
    );
  });

  test('the git basic-auth form of each present value is pinned and scrubbed', () => {
    const { vault } = setup();
    putBoth(vault, 'web');
    const set = new ScrubSet(2, () => {});
    resolveGitlabPatEntries([gitlab('web')], { vault, scrubSet: set });
    for (let i = 0; i < 5; i += 1) set.add(`minted-token-value-${i}-0000000000`);
    const forms = [gitlabBasicAuth(AUTHOR), gitlabBasicAuth(REVIEWER)];
    expect(set.values()).toEqual(expect.arrayContaining(forms));
    expect(scrub(`AUTHORIZATION: basic ${forms[0]} / ${forms[1]}`, undefined, [], set)).toBe(
      'AUTHORIZATION: basic [redacted] / [redacted]',
    );
  });

  test("a starter GitLab zone pins the author's two forms only, nothing for the reviewer", () => {
    const { vault } = setup();
    putBoth(vault, 'web');
    const set = new ScrubSet(0, () => {});
    resolveGitlabPatEntries([gitlab('web', 'starter')], { vault, scrubSet: set });
    expect(set.values()).toEqual([AUTHOR, gitlabBasicAuth(AUTHOR)]);
  });

  describe('gitlab-project-token entries (issue #1104)', () => {
    const PT_AUTHOR = 'plain-project-author-0000000001';
    const PT_REVIEWER = 'plain-project-reviewer-000000002';
    const info = (token: string, id: number) => ({
      token,
      id,
      projectId: 42,
      botUserId: 900 + id,
      expiresAt: '2027-01-31',
    });
    const putToken = (vault: Vault, id: string, role: AppRole, raw: string) =>
      vault.put(gitlabProjectTokenEntryName(id, role), raw, { now: t0 });
    const putParsed = (vault: Vault, id: string, role: AppRole, token: string, tokenId: number) =>
      putToken(vault, id, role, formatGitlabProjectTokenValue(info(token, tokenId)));

    test('a project token wins over a gitlab-pat for the same role, its kind and metadata recorded', () => {
      const { vault } = setup();
      putBoth(vault, 'web');
      putParsed(vault, 'web', 'author', PT_AUTHOR, 7);
      const r = resolveGitlabPatEntries([gitlab('web')], { vault, scrubSet: new ScrubSet() });
      expect([...r]).toEqual([
        [
          'web',
          {
            author: PT_AUTHOR,
            reviewer: REVIEWER,
            credentials: {
              author: {
                kind: 'gitlab-project-token',
                tokenId: 7,
                projectId: 42,
                expiresAt: '2027-01-31',
                gitlabPat: AUTHOR,
              },
              reviewer: { kind: 'gitlab-pat', gitlabPat: REVIEWER },
            },
          },
        ],
      ]);
      const pats = r.get('web') ?? {};
      expect(gitlabPatValueOf(pats, 'author')).toBe(AUTHOR);
      expect(gitlabPatValueOf(pats, 'reviewer')).toBe(REVIEWER);
    });

    test('an author project token resolves with no gitlab-pat; an expired one still resolves', () => {
      const { vault } = setup();
      putToken(
        vault,
        'web',
        'author',
        formatGitlabProjectTokenValue({ ...info(PT_AUTHOR, 7), expiresAt: '2001-01-01' }),
      );
      putParsed(vault, 'web', 'reviewer', PT_REVIEWER, 8);
      const r = resolveGitlabPatEntries([gitlab('web')], { vault, scrubSet: new ScrubSet() });
      const pats = r.get('web') ?? {};
      expect(pats.author).toBe(PT_AUTHOR);
      // The reviewer never resolves from a project token (issue #1123).
      expect(pats.reviewer).toBeUndefined();
      expect(pats.credentials?.reviewer).toBeUndefined();
      expect(pats.credentials?.author).toEqual({
        kind: 'gitlab-project-token',
        tokenId: 7,
        projectId: 42,
        expiresAt: '2001-01-01',
      });
      expect(gitlabPatValueOf(pats, 'author')).toBeUndefined();
    });

    test('an absent project token falls back to the gitlab-pat, as before', () => {
      const { vault } = setup();
      putBoth(vault, 'web');
      putParsed(vault, 'web', 'reviewer', PT_REVIEWER, 8);
      const r = resolveGitlabPatEntries([gitlab('web')], { vault, scrubSet: new ScrubSet() });
      expect(r.get('web')?.author).toBe(AUTHOR);
      // No project token won a role (a reviewer one never does), so no credentials field.
      expect([...r]).toEqual([['web', { author: AUTHOR, reviewer: REVIEWER }]]);
    });

    test('an unparseable project token falls back to the gitlab-pat, and its raw value is pinned', () => {
      const { vault } = setup();
      putBoth(vault, 'web');
      const RAW = 'plain-bare-project-token-00000003';
      putToken(vault, 'web', 'author', RAW);
      const set = new ScrubSet(0, () => {});
      const r = resolveGitlabPatEntries([gitlab('web')], { vault, scrubSet: set });
      expect([...r]).toEqual([['web', { author: AUTHOR, reviewer: REVIEWER }]]);
      expect(set.values()).toContain(RAW);
    });

    test('an undecryptable project token falls back to the gitlab-pat, with no throw and no log line', () => {
      const { vault, dbFile } = setup();
      putParsed(vault, 'web', 'author', PT_AUTHOR, 7);
      const other = openVault(keyFile(), openDb(dbFile));
      if (other === 'disabled') throw new Error('expected a vault');
      other.put(gitlabPatEntryName('web', 'author'), AUTHOR, { now: t0 });
      const err = vi.spyOn(console, 'error').mockImplementation(() => {});
      const warn = vi.fn();
      try {
        const r = resolveGitlabPatEntries([gitlab('web')], {
          vault: other,
          scrubSet: new ScrubSet(64, warn),
        });
        expect([...r]).toEqual([['web', { author: AUTHOR }]]);
        expect(err).not.toHaveBeenCalled();
        expect(warn).not.toHaveBeenCalled();
      } finally {
        err.mockRestore();
      }
    });

    test('a disabled vault resolves no project token', () => {
      const r = resolveGitlabPatEntries([gitlab('web')], {
        vault: 'disabled',
        scrubSet: new ScrubSet(),
      });
      expect([...r]).toEqual([['web', {}]]);
    });

    test("a starter zone's reviewer project token is ignored", () => {
      const { vault } = setup();
      putParsed(vault, 'web', 'author', PT_AUTHOR, 7);
      putParsed(vault, 'web', 'reviewer', PT_REVIEWER, 8);
      const set = new ScrubSet(0, () => {});
      const r = resolveGitlabPatEntries([gitlab('web', 'starter')], { vault, scrubSet: set });
      expect(r.get('web')?.reviewer).toBeUndefined();
      expect(r.get('web')?.credentials?.reviewer).toBeUndefined();
      expect(r.get('web')?.author).toBe(PT_AUTHOR);
      expect(set.values()).not.toContain(PT_REVIEWER);
    });

    test('the raw value, the token and its basic-auth form are pinned and scrubbed', () => {
      const { vault } = setup();
      putParsed(vault, 'web', 'author', PT_AUTHOR, 7);
      const raw = formatGitlabProjectTokenValue(info(PT_AUTHOR, 7));
      const set = new ScrubSet(2, () => {});
      resolveGitlabPatEntries([gitlab('web')], { vault, scrubSet: set });
      for (let i = 0; i < 5; i += 1) set.add(`minted-token-value-${i}-0000000000`);
      const basic = gitlabBasicAuth(PT_AUTHOR);
      expect(set.values()).toEqual(expect.arrayContaining([raw, PT_AUTHOR, basic]));
      expect(scrub(`t ${PT_AUTHOR} b ${basic}`, undefined, [], set)).toBe(
        't [redacted] b [redacted]',
      );
    });

    test('a zone with only gitlab-pat entries resolves exactly as before, with no new field', () => {
      const { vault } = setup();
      putBoth(vault, 'web');
      const r = resolveGitlabPatEntries([gitlab('web')], { vault, scrubSet: new ScrubSet() });
      expect([...r]).toEqual([['web', { author: AUTHOR, reviewer: REVIEWER }]]);
      expect(Object.keys(r.get('web') ?? {})).toEqual(['author', 'reviewer']);
      expect(gitlabPatValueOf(r.get('web') ?? {}, 'author')).toBe(AUTHOR);
    });

    test('withoutGitlabPat keeps a role a project token covers and drops one only its PAT does', () => {
      const { vault } = setup();
      putBoth(vault, 'web');
      putParsed(vault, 'web', 'author', PT_AUTHOR, 7);
      const pats =
        resolveGitlabPatEntries([gitlab('web')], {
          vault,
          scrubSet: new ScrubSet(),
        }).get('web') ?? {};
      const noAuthorPat = withoutGitlabPat(pats, 'author');
      expect(noAuthorPat.author).toBe(PT_AUTHOR);
      expect(gitlabPatValueOf(noAuthorPat, 'author')).toBeUndefined();
      const noReviewerPat = withoutGitlabPat(pats, 'reviewer');
      expect(noReviewerPat.reviewer).toBeUndefined();
      expect(noReviewerPat.author).toBe(PT_AUTHOR);
      expect(withoutGitlabPat({ author: AUTHOR, reviewer: REVIEWER }, 'author')).toEqual({
        reviewer: REVIEWER,
      });
    });

    describe('a leftover reviewer project token (issue #1123)', () => {
      test('a two-bot zone with both reviewer entries resolves the reviewer to its gitlab-pat', () => {
        const { vault } = setup();
        putBoth(vault, 'web');
        putParsed(vault, 'web', 'reviewer', PT_REVIEWER, 8);
        const r = resolveGitlabPatEntries([gitlab('web', 'two-bot')], {
          vault,
          scrubSet: new ScrubSet(),
        });
        const pats = r.get('web') ?? {};
        expect(pats.reviewer).toBe(REVIEWER);
        expect(pats.credentials?.reviewer?.kind ?? 'gitlab-pat').toBe('gitlab-pat');
        expect(gitlabPatValueOf(pats, 'reviewer')).toBe(REVIEWER);
      });

      test('with an author project token too, the reviewer credential is a gitlab-pat', () => {
        const { vault } = setup();
        putBoth(vault, 'web');
        putParsed(vault, 'web', 'author', PT_AUTHOR, 7);
        putParsed(vault, 'web', 'reviewer', PT_REVIEWER, 8);
        const pats =
          resolveGitlabPatEntries([gitlab('web')], { vault, scrubSet: new ScrubSet() }).get(
            'web',
          ) ?? {};
        expect(pats.author).toBe(PT_AUTHOR);
        expect(pats.credentials?.author?.kind).toBe('gitlab-project-token');
        expect(pats.reviewer).toBe(REVIEWER);
        expect(pats.credentials?.reviewer).toEqual({ kind: 'gitlab-pat', gitlabPat: REVIEWER });
      });

      test('with only the reviewer project token, the reviewer and credentials are absent', () => {
        const { vault } = setup();
        vault.put(gitlabPatEntryName('web', 'author'), AUTHOR, { now: t0 });
        putParsed(vault, 'web', 'reviewer', PT_REVIEWER, 8);
        const r = resolveGitlabPatEntries([gitlab('web')], { vault, scrubSet: new ScrubSet() });
        expect([...r]).toEqual([['web', { author: AUTHOR }]]);
        // Exactly as a zone with no project tokens.
        const { vault: plain } = setup();
        plain.put(gitlabPatEntryName('web', 'author'), AUTHOR, { now: t0 });
        expect(
          resolveGitlabPatEntries([gitlab('web')], { vault: plain, scrubSet: new ScrubSet() }),
        ).toEqual(r);
      });

      test("the leftover entry's raw value and its secret forms stay pinned", () => {
        const { vault } = setup();
        putParsed(vault, 'web', 'reviewer', PT_REVIEWER, 8);
        const raw = formatGitlabProjectTokenValue(info(PT_REVIEWER, 8));
        const set = new ScrubSet(2, () => {});
        resolveGitlabPatEntries([gitlab('web')], { vault, scrubSet: set });
        for (let i = 0; i < 5; i += 1) set.add(`minted-token-value-${i}-0000000000`);
        const basic = gitlabBasicAuth(PT_REVIEWER);
        expect(set.values()).toEqual(expect.arrayContaining([raw, PT_REVIEWER, basic]));
        expect(scrub(`r ${raw} t ${PT_REVIEWER} b ${basic}`, undefined, [], set)).toBe(
          'r [redacted] t [redacted] b [redacted]',
        );
      });

      test('the author project token still wins over its gitlab-pat', () => {
        const { vault } = setup();
        putBoth(vault, 'web');
        putParsed(vault, 'web', 'author', PT_AUTHOR, 7);
        putParsed(vault, 'web', 'reviewer', PT_REVIEWER, 8);
        const pats =
          resolveGitlabPatEntries([gitlab('web')], { vault, scrubSet: new ScrubSet() }).get(
            'web',
          ) ?? {};
        expect(pats.author).toBe(PT_AUTHOR);
        expect(gitlabPatValueOf(pats, 'author')).toBe(AUTHOR);
      });
    });

    describe('withoutGitlabProjectToken (issue #1109)', () => {
      const resolve = (vault: Vault, identity?: 'starter') =>
        resolveGitlabPatEntries([gitlab('web', identity)], {
          vault,
          scrubSet: new ScrubSet(),
        }).get('web') ?? {};

      test('a role with its own gitlab-pat value falls back to it', () => {
        const { vault } = setup();
        putBoth(vault, 'web');
        putParsed(vault, 'web', 'author', PT_AUTHOR, 7);
        putParsed(vault, 'web', 'reviewer', PT_REVIEWER, 8);
        const pats = resolve(vault);
        const without = withoutGitlabProjectToken(pats, 'author');
        expect(without.author).toBe(AUTHOR);
        expect(without.reviewer).toBe(REVIEWER);
        // A leftover reviewer project token was never in use; with the author's gone, no project
        // token is, so the credentials field is dropped.
        expect(without.credentials).toBeUndefined();
        expect(gitlabPatValueOf(without, 'author')).toBe(AUTHOR);
        // The input is left as it was.
        expect(pats.author).toBe(PT_AUTHOR);
      });

      test('a role without a gitlab-pat value is absent', () => {
        const { vault } = setup();
        putParsed(vault, 'web', 'author', PT_AUTHOR, 7);
        putParsed(vault, 'web', 'reviewer', PT_REVIEWER, 8);
        const without = withoutGitlabProjectToken(resolve(vault), 'author');
        expect(without.author).toBeUndefined();
        expect(without.credentials?.author).toBeUndefined();
        expect(without.reviewer).toBeUndefined();
      });

      test('a zone left with no project token reads as it did before them, with no credentials field', () => {
        const { vault } = setup();
        putBoth(vault, 'web');
        const before = resolve(vault);
        putParsed(vault, 'web', 'author', PT_AUTHOR, 7);
        const without = withoutGitlabProjectToken(resolve(vault), 'author');
        expect(without).toEqual(before);
        expect(Object.keys(without)).toEqual(['author', 'reviewer']);
        // A lone project token with no gitlab-pat leaves an empty resolution.
        const { vault: v2 } = setup();
        putParsed(v2, 'web', 'author', PT_AUTHOR, 7);
        expect(withoutGitlabProjectToken(resolve(v2, 'starter'), 'author')).toEqual({});
      });

      test('a role its gitlab-pat already covers is unchanged', () => {
        const { vault } = setup();
        putBoth(vault, 'web');
        putParsed(vault, 'web', 'reviewer', PT_REVIEWER, 8);
        const pats = resolve(vault);
        expect(withoutGitlabProjectToken(pats, 'author')).toEqual(pats);
        expect(withoutGitlabProjectToken({ author: AUTHOR }, 'author')).toEqual({
          author: AUTHOR,
        });
      });
    });
  });

  describe('the read deploy token (issue #831)', () => {
    const USER = 'gitlab+deploy-token-9';
    const TOKEN = 'deploy-token-value-00000000003';
    const VALUE = `${USER}:${TOKEN}`;
    const READ = { username: USER, token: TOKEN };

    test('a GitLab zone resolves read in two-bot and starter modes; author and reviewer as before', () => {
      const { vault } = setup();
      putBoth(vault, 'web');
      vault.put(gitlabReadEntryName('web'), VALUE, { now: t0 });
      const two = resolveGitlabPatEntries([gitlab('web')], { vault, scrubSet: new ScrubSet() });
      expect([...two]).toEqual([['web', { author: AUTHOR, reviewer: REVIEWER, read: READ }]]);
      const st = resolveGitlabPatEntries([gitlab('web', 'starter')], {
        vault,
        scrubSet: new ScrubSet(),
      });
      expect([...st]).toEqual([['web', { author: AUTHOR, read: READ }]]);
    });

    test('a malformed value resolves none', () => {
      const { vault } = setup();
      putBoth(vault, 'web');
      for (const bad of [TOKEN, `:${TOKEN}`, `${USER}:`]) {
        vault.put(gitlabReadEntryName('web'), bad, { now: t0 });
        const r = resolveGitlabPatEntries([gitlab('web')], { vault, scrubSet: new ScrubSet() });
        expect([...r]).toEqual([['web', { author: AUTHOR, reviewer: REVIEWER }]]);
      }
    });

    test('a GitHub zone never gets read', () => {
      const { vault } = setup();
      vault.put(gitlabReadEntryName('web'), VALUE, { now: t0 });
      const zones = [{ id: 'web' }, { id: 'web', forge: 'github' as const }];
      expect(resolveGitlabPatEntries(zones, { vault, scrubSet: new ScrubSet() }).size).toBe(0);
    });

    test('the token, the whole value and its basic-auth form are pinned', () => {
      const { vault } = setup();
      vault.put(gitlabReadEntryName('web'), VALUE, { now: t0 });
      const set = new ScrubSet(2, () => {});
      resolveGitlabPatEntries([gitlab('web')], { vault, scrubSet: set });
      for (let i = 0; i < 5; i += 1) set.add(`minted-token-value-${i}-0000000000`);
      const basic = gitlabBasicAuthAs(USER, TOKEN);
      expect(set.values()).toEqual(expect.arrayContaining([TOKEN, VALUE, basic]));
      expect(scrub(`t ${TOKEN} b ${basic}`, undefined, [], set)).toBe('t [redacted] b [redacted]');
    });
  });
});
