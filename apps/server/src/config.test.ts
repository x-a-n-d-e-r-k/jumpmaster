import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { canonicalJson } from './config/revisions.js';
import {
  ciBacklogSettings,
  DEFAULT_PROTECTED_PATHS,
  DropZoneObject,
  gateSecretsOf,
  loadConfig,
  MCP_DEFAULTS,
  modelFor,
  parseEditable,
  preflightSecrets,
  STARTER_WARNING,
  secretList,
  splitConfigFile,
  startupWarnings,
  zoneSecrets,
} from './config.js';
import { forgeKind } from './forge/kind.js';
import { resolveCredentials } from './vault/credentials.js';
import { credentialProblems } from './vault/problems.js';

/** The credential problems of every zone of a loaded config (what used to refuse it). */
const problemsOf = (file: string, env: Record<string, string | undefined>) => {
  const c = loadConfig(file, env);
  const r = resolveCredentials(env, undefined, 'disabled', {
    gateSecrets: gateSecretsOf(c.dropZones),
  });
  return c.dropZones.flatMap((z) => credentialProblems(z, r)).map((p) => [p.kind, p.credential]);
};

const fullEnv: Record<string, string | undefined> = {
  JM_CLAUDE_TOKEN: 'a',
  JM_GITHUB_AUTHOR_TOKEN: 'b',
  JM_GITHUB_REVIEWER_TOKEN: 'r',
  JM_JOIN_TOKEN: 'c',
  JM_OPERATOR_TOKEN: 'o'.repeat(32),
};

function fixture(json: unknown): string {
  const file = join(mkdtempSync(join(tmpdir(), 'jm-config-')), 'jumpmaster.config.json');
  writeFileSync(file, JSON.stringify(json));
  return file;
}

function secretFile(content: string): string {
  const file = join(mkdtempSync(join(tmpdir(), 'jm-secret-')), 'value');
  writeFileSync(file, content, { mode: 0o600 });
  return file;
}

const baseZone = {
  id: 'main',
  repo: 'octo/demo',
  gates: [{ name: 'test', run: 'npm test' }],
  image: 'jm-trooper:dev',
};
const withZone = (extra: Record<string, unknown>) =>
  fixture({ dataDir: './data', dropZones: [{ ...baseZone, ...extra }] });

const minimal = fixture({
  dataDir: './data',
  dropZones: [
    {
      id: 'main',
      repo: 'octo/demo',
      gates: [{ name: 'test', run: 'npm test' }],
      image: 'jm-trooper:dev',
    },
  ],
});

describe('loadConfig', () => {
  test('loadConfig no longer refuses a config for a credential rule: reviewReadToken without a read token is a problem', () => {
    const file = withZone({ reviewReadToken: true });
    expect(problemsOf(file, fullEnv)).toEqual([['missing', 'githubReadToken']]);
    expect(
      loadConfig(file, { ...fullEnv, JM_GITHUB_READ_TOKEN: 'rd' }).secrets.githubReadToken,
    ).toBe('rd');
  });

  test('a missing JM_CLAUDE_TOKEN is a problem, not a refusal; a missing machine secret still stops the start', () => {
    const { JM_CLAUDE_TOKEN: _c, ...noClaude } = fullEnv;
    expect(loadConfig(minimal, noClaude).secrets.claudeToken).toBe('');
    expect(problemsOf(minimal, noClaude)).toEqual([['missing', 'claudeToken']]);
    const { JM_JOIN_TOKEN: _j, ...noJoin } = fullEnv;
    expect(() => loadConfig(minimal, noJoin)).toThrow(/JM_JOIN_TOKEN/);
  });

  test('applies defaults', () => {
    const c = loadConfig(minimal, fullEnv);
    expect(c.listen).toMatchObject({ host: '127.0.0.1', port: 7420 });
    expect(c.pollSeconds).toBe(60);
    expect(c.dropZones[0]).toMatchObject({
      readyLabel: 'drop-ready',
      model: 'claude-opus-5-5',
      maxTurns: 200,
    });
    expect(c.dropZones[0]?.gates[0]?.timeoutMinutes).toBe(20);
    expect(c.secrets).toEqual({
      operatorToken: 'o'.repeat(32),
      claudeToken: 'a',
      githubAuthorToken: 'b',
      githubReviewerToken: 'r',
      joinToken: 'c',
    });
    expect(c.usage).toEqual({
      throttleUtilization: 0.9,
      probeJitterSeconds: [30, 90],
      stopOnOverage: true,
    });
  });

  test('rejects a repo that is not owner/name', () => {
    const bad = fixture({
      dataDir: 'd',
      dropZones: [{ id: 'z', repo: 'nope', gates: [], image: 'i' }],
    });
    expect(() => loadConfig(bad, fullEnv)).toThrow(/repo/);
  });

  test('the operator token is required, long, and unique', () => {
    expect(() => loadConfig(minimal, { ...fullEnv, JM_OPERATOR_TOKEN: undefined })).toThrow(
      /JM_OPERATOR_TOKEN/,
    );
    expect(() => loadConfig(minimal, { ...fullEnv, JM_OPERATOR_TOKEN: 'short' })).toThrow(
      /at least 32/,
    );
    const same = 'x'.repeat(32);
    expect(() =>
      loadConfig(minimal, { ...fullEnv, JM_OPERATOR_TOKEN: same, JM_JOIN_TOKEN: same }),
    ).toThrow(/must differ/);
  });

  test('allowed hosts default to loopback on the listen port', () => {
    expect(loadConfig(minimal, fullEnv).listen.allowedHosts).toEqual([
      '127.0.0.1:7420',
      'localhost:7420',
    ]);
  });

  test('a zone mode defaults to active', () =>
    expect(loadConfig(minimal, fullEnv).dropZones[0]?.mode).toBe('active'));

  test('a two-bot zone without a reviewer token loads, with the problem', () =>
    expect(problemsOf(minimal, { ...fullEnv, JM_GITHUB_REVIEWER_TOKEN: undefined })).toEqual([
      ['missing', 'githubReviewerToken'],
    ]));

  describe('the CI backlog check (#997)', () => {
    const settings = (file: string) => {
      const zone = loadConfig(file, fullEnv).dropZones[0];
      if (!zone) throw new Error('no zone');
      return ciBacklogSettings(zone);
    };

    test('is on by default: 60 minutes and 3 pull requests', () =>
      expect(settings(minimal)).toEqual({ minutes: 60, prs: 3 }));

    test('0 minutes turns it off, and the range ends are accepted', () => {
      expect(settings(withZone({ ciBacklogMinutes: 0, ciBacklogPrs: 2 }))).toEqual({
        minutes: 0,
        prs: 2,
      });
      expect(settings(withZone({ ciBacklogMinutes: 1440, ciBacklogPrs: 50 }))).toEqual({
        minutes: 1440,
        prs: 50,
      });
    });

    test.each([
      { ciBacklogMinutes: -1 },
      { ciBacklogMinutes: 1441 },
      { ciBacklogMinutes: 1.5 },
      { ciBacklogPrs: 1 },
      { ciBacklogPrs: 51 },
      { ciBacklogPrs: 2.5 },
    ])('%o is refused', (extra) =>
      expect(() => loadConfig(withZone(extra), fullEnv)).toThrow(/ciBacklog/),
    );
  });

  describe('services and limits', () => {
    test('default to none and the 512 process limit', () =>
      expect(loadConfig(minimal, fullEnv).dropZones[0]).toMatchObject({
        services: [],
        limits: { pids: 512 },
      }));

    test('a service name that is not a DNS label is refused', () =>
      expect(() =>
        loadConfig(withZone({ services: [{ name: 'Bad_Name', image: 'i', port: 1 }] }), fullEnv),
      ).toThrow(/services/));

    test('duplicate service names are refused', () =>
      expect(() =>
        loadConfig(
          withZone({
            services: [
              { name: 'db', image: 'i', port: 1 },
              { name: 'db', image: 'j', port: 2 },
            ],
          }),
          fullEnv,
        ),
      ).toThrow(/duplicate service/));
  });

  describe('gateSecrets', () => {
    const declared = () => withZone({ gateSecrets: ['TEST_DB_URL'] });
    const value = { JM_ZONE_SECRET_MAIN_TEST_DB_URL: 'postgres://local/test' };

    test('a declared secret with no value is a problem naming its variable, not a refusal', () => {
      expect(problemsOf(declared(), fullEnv)).toEqual([['missing', 'zone:main:TEST_DB_URL']]);
    });

    test('a value under 8 characters is a problem of kind', () =>
      expect(
        problemsOf(declared(), { ...fullEnv, JM_ZONE_SECRET_MAIN_TEST_DB_URL: 'short' }),
      ).toEqual([['kind', 'zone:main:TEST_DB_URL']]));

    test.each([
      'GH_TOKEN',
      'GITHUB_TOKEN',
      'CLAUDE_X',
      'GIT_DIR',
      'JM_X',
      'PATH',
      'HOME',
      'LD_PRELOAD',
      'NODE_OPTIONS',
      'lower',
    ])('the name %s is refused', (name) =>
      expect(() => loadConfig(withZone({ gateSecrets: [name] }), fullEnv)).toThrow(
        /gate secret name/,
      ),
    );

    test('a gate secret named CI is refused, pointing at gateCi', () =>
      expect(() =>
        loadConfig(withZone({ gateSecrets: ['CI'] }), {
          ...fullEnv,
          JM_ZONE_SECRET_MAIN_CI: 'disabled-ci',
        }),
      ).toThrow(/gate secret CI.*gateCi/));

    test('values reach zoneSecrets and the redaction list', () => {
      const c = loadConfig(declared(), { ...fullEnv, ...value });
      expect(zoneSecrets(c, 'main')).toEqual({ TEST_DB_URL: 'postgres://local/test' });
      expect(secretList(c.secrets)).toContain('postgres://local/test');
    });

    test('a zone id with punctuation maps to an underscored variable', () => {
      const file = withZone({ id: 'my-zone', gateSecrets: ['A_B'] });
      expect(
        zoneSecrets(
          loadConfig(file, { ...fullEnv, JM_ZONE_SECRET_MY_ZONE_A_B: 'value-1234' }),
          'my-zone',
        ),
      ).toEqual({ A_B: 'value-1234' });
    });

    test('a zone declaring both X and X_FILE as gate secrets stops startup naming both', () => {
      // JM_ZONE_SECRET_MAIN_DB_FILE would be read as the file for DB, so the pair is ambiguous.
      const file = withZone({ gateSecrets: ['DB', 'DB_FILE'] });
      const env = {
        ...fullEnv,
        JM_ZONE_SECRET_MAIN_DB: 'db-value-123',
        JM_ZONE_SECRET_MAIN_DB_FILE: 'db-file-value-123',
      };
      expect(() => loadConfig(file, env)).toThrow(
        'zone main declares gate secrets DB and DB_FILE; DB_FILE collides with the file variable for DB. Rename one.',
      );
      // DB_FILE alone keeps working as an ordinary name, as on M3.
      expect(
        zoneSecrets(
          loadConfig(withZone({ gateSecrets: ['DB_FILE'] }), {
            ...fullEnv,
            JM_ZONE_SECRET_MAIN_DB_FILE: 'db-file-value-123',
          }),
          'main',
        ),
      ).toEqual({ DB_FILE: 'db-file-value-123' });
    });

    test('zone gate secrets load from JM_ZONE_SECRET_<ZONE>_<NAME>_FILE', () => {
      const env = {
        ...fullEnv,
        JM_ZONE_SECRET_MAIN_TEST_DB_URL_FILE: secretFile('postgres://f/t\n'),
      };
      expect(zoneSecrets(loadConfig(declared(), env), 'main')).toEqual({
        TEST_DB_URL: 'postgres://f/t',
      });
      expect(() =>
        loadConfig(declared(), { ...env, JM_ZONE_SECRET_MAIN_TEST_DB_URL: 'postgres://e/t' }),
      ).toThrow(/JM_ZONE_SECRET_MAIN_TEST_DB_URL and JM_ZONE_SECRET_MAIN_TEST_DB_URL_FILE/);
    });
  });

  describe('secrets from files', () => {
    const fileEnv = (): Record<string, string> => ({
      JM_CLAUDE_TOKEN_FILE: secretFile('a-claude\n'),
      JM_GITHUB_AUTHOR_TOKEN_FILE: secretFile('b-author\n'),
      JM_GITHUB_REVIEWER_TOKEN_FILE: secretFile('r-reviewer\n'),
      JM_JOIN_TOKEN_FILE: secretFile('c-join\n'),
      JM_OPERATOR_TOKEN_FILE: secretFile(`${'o'.repeat(32)}\n`),
      JM_GITHUB_READ_TOKEN_FILE: secretFile('rd-read\n'),
    });

    test('every JM_ secret can come from its _FILE variable', () => {
      expect(loadConfig(minimal, fileEnv()).secrets).toEqual({
        operatorToken: 'o'.repeat(32),
        claudeToken: 'a-claude',
        githubAuthorToken: 'b-author',
        githubReviewerToken: 'r-reviewer',
        joinToken: 'c-join',
        githubReadToken: 'rd-read',
      });
    });

    test('a secret set both ways stops startup naming both variables', () =>
      expect(() => loadConfig(minimal, { ...fileEnv(), JM_CLAUDE_TOKEN: 'a' })).toThrow(
        /JM_CLAUDE_TOKEN and JM_CLAUDE_TOKEN_FILE/,
      ));

    test('the cross-token checks see file values: the same token twice is a problem', () => {
      const env = fileEnv();
      expect(
        problemsOf(minimal, {
          ...env,
          JM_GITHUB_REVIEWER_TOKEN_FILE: env.JM_GITHUB_AUTHOR_TOKEN_FILE,
        }),
      ).toEqual([['same', 'githubReviewerToken']]);
    });

    test.skipIf(process.getuid?.() === 0)(
      'an unreadable secret file stops startup by variable and path, never by value',
      () => {
        const env = fileEnv();
        const path = env.JM_CLAUDE_TOKEN_FILE as string;
        chmodSync(path, 0o000);
        expect(() => loadConfig(minimal, env)).toThrow(
          `JM_CLAUDE_TOKEN_FILE: ${path} is not readable by uid ${process.getuid?.()}`,
        );
      },
    );
  });

  describe('authorMayBeAdmin', () => {
    const optedIn = () => withZone({ authorMayBeAdmin: true });

    test('an author token that is not fine-grained is a problem of kind', () =>
      expect(problemsOf(optedIn(), { ...fullEnv, JM_GITHUB_AUTHOR_TOKEN: 'ghp_classic' })).toEqual([
        ['kind', 'githubAuthorToken'],
      ]));

    test('accepts a fine-grained author token', () =>
      expect(
        loadConfig(optedIn(), { ...fullEnv, JM_GITHUB_AUTHOR_TOKEN: 'github_pat_x' }).dropZones[0]
          ?.authorMayBeAdmin,
      ).toBe(true));
  });

  describe('starter identity', () => {
    const { JM_GITHUB_REVIEWER_TOKEN: _r, ...noReviewer } = fullEnv;
    const starterEnv = { ...noReviewer, JM_GITHUB_AUTHOR_TOKEN: 'github_pat_author' };

    test('identity defaults to two-bot', () =>
      expect(loadConfig(minimal, fullEnv).dropZones[0]?.identity).toBe('two-bot'));

    test('starter without JM_GITHUB_REVIEWER_TOKEN loads; two-bot without it is still an error', () => {
      const c = loadConfig(withZone({ identity: 'starter' }), starterEnv);
      expect(c.dropZones[0]?.identity).toBe('starter');
      expect(c.secrets.githubReviewerToken).toBeUndefined();
      expect(problemsOf(withZone({ identity: 'starter' }), starterEnv)).toEqual([]);
      expect(problemsOf(minimal, starterEnv)).toEqual([['missing', 'githubReviewerToken']]);
      // One two-bot zone among starter zones still needs the reviewer token.
      const mixed = fixture({
        dataDir: './data',
        dropZones: [
          { ...baseZone, identity: 'starter' },
          { ...baseZone, id: 'other' },
        ],
      });
      expect(problemsOf(mixed, starterEnv)).toEqual([['missing', 'githubReviewerToken']]);
    });

    test('starter with ciRequired false is a config error; with a classic author token, a problem', () => {
      expect(() =>
        loadConfig(withZone({ identity: 'starter', ciRequired: false }), starterEnv),
      ).toThrow(/starter.*ciRequired/);
      expect(
        problemsOf(withZone({ identity: 'starter' }), {
          ...starterEnv,
          JM_GITHUB_AUTHOR_TOKEN: 'ghp_classic',
        }),
      ).toEqual([['kind', 'githubAuthorToken']]);
    });

    test('starter with authorMayBeAdmin loads: the personal-repository path', () => {
      const c = loadConfig(withZone({ identity: 'starter', authorMayBeAdmin: true }), starterEnv);
      expect(c.dropZones[0]).toMatchObject({ identity: 'starter', authorMayBeAdmin: true });
    });

    test('a config with no zones loads with no problem, reviewer token or not', () =>
      expect(problemsOf(fixture({ dataDir: './data', dropZones: [] }), starterEnv)).toEqual([]));

    test('startupWarnings names each starter zone with the warning, and nothing for two-bot', () => {
      const c = loadConfig(withZone({ identity: 'starter' }), starterEnv);
      expect(startupWarnings(c)).toEqual([`zone main: ${STARTER_WARNING}`]);
      expect(startupWarnings(loadConfig(minimal, fullEnv))).toEqual([]);
    });
  });

  test('reviewer and author must differ: the same token is a problem', () =>
    expect(
      problemsOf(minimal, { ...fullEnv, JM_GITHUB_REVIEWER_TOKEN: fullEnv.JM_GITHUB_AUTHOR_TOKEN }),
    ).toEqual([['same', 'githubReviewerToken']]));

  test('mergeReservationMinutes: an integer from 0 to 240', () => {
    for (const v of [0, 1, 240])
      expect(
        loadConfig(withZone({ mergeReservationMinutes: v }), fullEnv).dropZones[0],
      ).toMatchObject({ mergeReservationMinutes: v });
    for (const v of [-1, 241, 1.5, '30'])
      expect(() => loadConfig(withZone({ mergeReservationMinutes: v }), fullEnv)).toThrow(
        /mergeReservationMinutes/,
      );
  });

  test('baseSync (#1007): on_turn by default, on_turn or always, nothing else', () => {
    expect(loadConfig(minimal, fullEnv).dropZones[0]?.baseSync).toBe('on_turn');
    for (const v of ['on_turn', 'always'])
      expect(loadConfig(withZone({ baseSync: v }), fullEnv).dropZones[0]?.baseSync).toBe(v);
    for (const v of ['never', 'ON_TURN', '', true, 1])
      expect(() => loadConfig(withZone({ baseSync: v }), fullEnv)).toThrow(/baseSync/);
  });

  test('M1 defaults', () =>
    expect(loadConfig(minimal, fullEnv).dropZones[0]).toMatchObject({
      ciRequired: true,
      ciDeadlineMinutes: 45,
      mergeReservationMinutes: 30,
      retryLabel: 'agent-retry',
      mergeMethod: 'squash',
      requireBranchProtection: true,
      reviewReadToken: false,
      models: {},
      budgets: {
        maxHeal: 3,
        maxResolve: 2,
        maxResolveTotal: 6,
        maxResume: 2,
        maxReviewRepeat: 2,
        maxNoChange: 1,
        maxBaseSync: 12,
      },
    }));

  test('maxBaseSync defaults beside the given budgets and is at least 1', () => {
    expect(
      loadConfig(withZone({ budgets: { maxHeal: 1 } }), fullEnv).dropZones[0]?.budgets.maxBaseSync,
    ).toBe(12);
    expect(() => loadConfig(withZone({ budgets: { maxBaseSync: 0 } }), fullEnv)).toThrow();
  });

  test('mergeMethod other than squash is refused', () =>
    expect(() => loadConfig(withZone({ mergeMethod: 'rebase' }), fullEnv)).toThrow());

  test('protectedPaths default list', () => {
    const paths = loadConfig(minimal, fullEnv).dropZones[0]?.protectedPaths;
    expect(paths).toContain('.github/**');
    expect(paths).toContain('playwright.config.*');
    expect(paths).toEqual(expect.arrayContaining(['pnpm-workspace.yaml', 'patches/**']));
    expect(paths).toHaveLength(29);
  });

  test('privateKeyPaths defaults to none and keeps the globs it is given', () => {
    expect(loadConfig(minimal, fullEnv).dropZones[0]?.privateKeyPaths).toEqual([]);
    const set = loadConfig(withZone({ privateKeyPaths: ['test/fixtures/**'] }), fullEnv);
    expect(set.dropZones[0]?.privateKeyPaths).toEqual(['test/fixtures/**']);
  });

  test('securityPaths defaults to none, keeps its globs and refuses a non-string entry (#836)', () => {
    expect(loadConfig(minimal, fullEnv).dropZones[0]?.securityPaths).toEqual([]);
    const set = loadConfig(withZone({ securityPaths: ['apps/server/src/vault/**'] }), fullEnv);
    expect(set.dropZones[0]?.securityPaths).toEqual(['apps/server/src/vault/**']);
    expect(() => loadConfig(withZone({ securityPaths: ['a/**', 3] }), fullEnv)).toThrow();
    expect(() => loadConfig(withZone({ securityPaths: 'a/**' }), fullEnv)).toThrow();
  });

  test('read token is optional and passed through', () => {
    expect(loadConfig(minimal, fullEnv).secrets.githubReadToken).toBeUndefined();
    expect(
      loadConfig(minimal, { ...fullEnv, JM_GITHUB_READ_TOKEN: 'rd' }).secrets.githubReadToken,
    ).toBe('rd');
  });

  test('the registry read token (issue #140) is optional, passed through and scrubbed', () => {
    expect(loadConfig(minimal, fullEnv).secrets.registryReadToken).toBeUndefined();
    const c = loadConfig(minimal, { ...fullEnv, JM_REGISTRY_READ_TOKEN: 'reg-token-1' });
    expect(c.secrets.registryReadToken).toBe('reg-token-1');
    expect(secretList(c.secrets)).toContain('reg-token-1');
  });

  test('modelFor falls back to zone model', () => {
    const zone = loadConfig(withZone({ models: { review: 'r' } }), fullEnv).dropZones[0];
    if (!zone) throw new Error('no zone');
    expect(modelFor(zone, 'heal')).toBe(zone.model);
    expect(modelFor(zone, 'review')).toBe('r');
  });

  test('secretList omits an absent read token', () => {
    const c = loadConfig(minimal, fullEnv);
    expect(secretList(c.secrets).sort()).toEqual(['a', 'b', 'c', 'o'.repeat(32), 'r'].sort());
    expect(secretList({ ...c.secrets, githubReadToken: 'rd' })).toContain('rd');
  });
});

describe('authorLoginAliases (issue #284)', () => {
  test('defaults to an empty list', () => {
    expect(loadConfig(minimal, fullEnv).dropZones[0]?.authorLoginAliases).toEqual([]);
    const z = loadConfig(withZone({ authorLoginAliases: ['old-bot', 'app-slug[bot]'] }), fullEnv);
    expect(z.dropZones[0]?.authorLoginAliases).toEqual(['old-bot', 'app-slug[bot]']);
  });

  test.each(['a b', `ghp_${'a'.repeat(36)}`])(
    'a bad entry is refused without being echoed',
    (bad) => {
      let message = '';
      try {
        loadConfig(withZone({ authorLoginAliases: [bad] }), fullEnv);
      } catch (e) {
        message = (e as Error).message;
      }
      expect(message).toMatch(/authorLoginAliases/);
      expect(message).not.toContain(bad);
    },
  );
});

describe('mergeStallHours (issue #989)', () => {
  test('defaults to 4', () => {
    expect(loadConfig(minimal, fullEnv).dropZones[0]?.mergeStallHours).toBe(4);
  });

  test.each([0, 72])('accepts %s', (n) => {
    expect(
      loadConfig(withZone({ mergeStallHours: n }), fullEnv).dropZones[0]?.mergeStallHours,
    ).toBe(n);
  });

  test.each([-1, 73, 1.5])('rejects %s', (n) => {
    expect(() => loadConfig(withZone({ mergeStallHours: n }), fullEnv)).toThrow(/mergeStallHours/);
  });
});

describe('crew config', () => {
  test('crew defaults keep a zone off, with botLogins empty', () => {
    const z = loadConfig(minimal, fullEnv).dropZones[0];
    expect(z?.crew).toEqual({
      enabled: false,
      goalPath: 'GOAL.md',
      cycleMinutes: 60,
      maxDropsPerDay: 0,
      stagedLabel: 'agent-staged',
      maxStaged: 3,
      refutePromotes: true,
      maxRefute: 3,
      maxTriage: 2,
      arbiter: true,
      auditPerCycle: 1,
      autoRetry: true,
      closeDone: true,
      triageBacklog: true,
      backlogSkipLabels: ['epic', 'idea', 'needs-design', 'needs-feedback', 'wontfix'],
    });
    expect(z?.botLogins).toEqual([]);
  });

  test('crew.auditPerCycle defaults to 1, takes 0 to turn the audit off, and refuses negatives (#385)', () => {
    const at = (v: unknown) => withZone({ crew: { enabled: true, auditPerCycle: v } });
    expect(loadConfig(at(0), fullEnv).dropZones[0]?.crew.auditPerCycle).toBe(0);
    expect(loadConfig(at(3), fullEnv).dropZones[0]?.crew.auditPerCycle).toBe(3);
    expect(() => loadConfig(at(-1), fullEnv)).toThrow();
    expect(() => loadConfig(at(1.5), fullEnv)).toThrow();
  });

  test('a crew zone with no refutePromotes key parses to true: a passing refute promotes (#318)', () => {
    const z = loadConfig(withZone({ crew: { enabled: true } }), fullEnv).dropZones[0];
    expect(z?.crew.refutePromotes).toBe(true);
  });

  test('an explicit refutePromotes false parses to false', () => {
    const z = loadConfig(withZone({ crew: { enabled: true, refutePromotes: false } }), fullEnv)
      .dropZones[0];
    expect(z?.crew.refutePromotes).toBe(false);
  });

  test('a dotfile goalPath under a protected glob is accepted, as the review check protects it', () => {
    const cfg = loadConfig(
      withZone({
        crew: { enabled: true, goalPath: '.goals/GOAL.md' },
        protectedPaths: ['**/*.md'],
      }),
      fullEnv,
    );
    expect(cfg.dropZones[0]?.crew.goalPath).toBe('.goals/GOAL.md');
  });

  test('crew.enabled with an unprotected goalPath is a config error', () => {
    expect(() =>
      loadConfig(withZone({ crew: { enabled: true, goalPath: 'docs/GOALS.md' } }), fullEnv),
    ).toThrow(/goalPath/);
    expect(() =>
      loadConfig(
        withZone({ crew: { enabled: true, goalPath: 'GOAL.md' }, protectedPaths: ['.github/**'] }),
        fullEnv,
      ),
    ).toThrow(/goalPath/);
    expect(
      loadConfig(withZone({ crew: { enabled: true } }), fullEnv).dropZones[0]?.crew.enabled,
    ).toBe(true);
  });

  test('the goal file must be a protected path with the crew off too: it is read every pass', () => {
    expect(() => loadConfig(withZone({ crew: { goalPath: 'docs/GOALS.md' } }), fullEnv)).toThrow(
      /goalPath/,
    );
    expect(() => loadConfig(withZone({ protectedPaths: ['.github/**'] }), fullEnv)).toThrow(
      /goalPath GOAL\.md must match a protectedPaths glob/,
    );
    expect(() =>
      loadConfig(
        withZone({ crew: { goalPath: 'docs/GOALS.md' }, protectedPaths: ['docs/GOALS.md'] }),
        fullEnv,
      ),
    ).not.toThrow();
  });

  test('crew.enabled with stagedLabel equal to readyLabel is a config error', () => {
    expect(() =>
      loadConfig(withZone({ crew: { enabled: true, stagedLabel: 'drop-ready' } }), fullEnv),
    ).toThrow(/stagedLabel/);
  });

  test('triageLabel defaults to jm-triage and triage.gate to true', () => {
    const z = loadConfig(withZone({}), fullEnv).dropZones[0];
    expect(z?.triageLabel).toBe('jm-triage');
    expect(z?.triage).toEqual({ gate: true });
  });

  test('transcripts default to 90 days retained, archived', () => {
    const z = loadConfig(withZone({}), fullEnv).dropZones[0];
    expect(z?.transcripts).toEqual({ retainDays: 90, archive: true });
  });

  test('transcripts.retainDays is a whole number of days, 0 (keep forever) or more', () => {
    const z = loadConfig(withZone({ transcripts: { retainDays: 0 } }), fullEnv).dropZones[0];
    expect(z?.transcripts).toEqual({ retainDays: 0, archive: true });
    expect(() => loadConfig(withZone({ transcripts: { retainDays: -1 } }), fullEnv)).toThrow(
      /retainDays/,
    );
    expect(() => loadConfig(withZone({ transcripts: { retainDays: 1.5 } }), fullEnv)).toThrow(
      /retainDays/,
    );
  });

  test('triageLabel equal to readyLabel, retryLabel or crew.stagedLabel is a config error', () => {
    expect(() => loadConfig(withZone({ triageLabel: 'drop-ready' }), fullEnv)).toThrow(
      /triageLabel must differ from readyLabel/,
    );
    expect(() => loadConfig(withZone({ triageLabel: 'agent-retry' }), fullEnv)).toThrow(
      /triageLabel must differ from retryLabel/,
    );
    expect(() => loadConfig(withZone({ triageLabel: 'agent-staged' }), fullEnv)).toThrow(
      /triageLabel must differ from crew\.stagedLabel/,
    );
    expect(() => loadConfig(withZone({ triageLabel: 'needs-shape' }), fullEnv)).not.toThrow();
  });

  test('triagedLabel defaults to jm-triaged', () => {
    expect(loadConfig(withZone({}), fullEnv).dropZones[0]?.triagedLabel).toBe('jm-triaged');
  });

  test('triagedLabel equal to readyLabel, retryLabel, triageLabel or crew.stagedLabel is a config error', () => {
    for (const [label, field] of [
      ['drop-ready', 'readyLabel'],
      ['agent-retry', 'retryLabel'],
      ['jm-triage', 'triageLabel'],
      ['agent-staged', 'crew\\.stagedLabel'],
    ]) {
      expect(() => loadConfig(withZone({ triagedLabel: label }), fullEnv)).toThrow(
        new RegExp(`triagedLabel must differ from ${field}`),
      );
    }
    expect(() => loadConfig(withZone({ triagedLabel: 'shaped' }), fullEnv)).not.toThrow();
  });

  test('the ultra plan parses, a bogus plan is refused, and a stored max config loads unchanged (#144)', () => {
    const withPlan = (plan: string) =>
      fixture({ dataDir: './data', dropZones: [baseZone], claude: { plan } });
    expect(loadConfig(withPlan('ultra'), fullEnv).claude).toEqual({
      plan: 'ultra',
      fableWeeklyDropCap: 0,
      fableMaxUtilization: 0.8,
      fableReview: true,
      fableReviewMaxUtilization: 0.5,
    });
    expect(() => loadConfig(withPlan('bogus'), fullEnv)).toThrow(/claude.plan/);
    expect(loadConfig(withPlan('max'), fullEnv).claude).toEqual({
      plan: 'max',
      fableWeeklyDropCap: 0,
      fableMaxUtilization: 0.8,
      fableReview: true,
      fableReviewMaxUtilization: 0.5,
    });
  });

  test('claude defaults to the pro plan with no Fable, no weekly drop cap (0) and a Fable limit of 0.8', () => {
    expect(loadConfig(minimal, fullEnv).claude.fableWeeklyDropCap).toBe(0);
    expect(loadConfig(minimal, fullEnv).claude).toEqual({
      plan: 'pro',
      fableWeeklyDropCap: 0,
      fableMaxUtilization: 0.8,
      fableReview: true,
      fableReviewMaxUtilization: 0.5,
    });
    const c = loadConfig(
      fixture({
        dataDir: './data',
        dropZones: [baseZone],
        claude: { plan: 'max', fableModel: 'claude-fable-1', fableWeeklyDropCap: 3 },
      }),
      fullEnv,
    );
    expect(c.claude).toEqual({
      plan: 'max',
      fableModel: 'claude-fable-1',
      fableWeeklyDropCap: 3,
      fableMaxUtilization: 0.8,
      fableReview: true,
      fableReviewMaxUtilization: 0.5,
    });
    expect(() =>
      loadConfig(
        fixture({ dataDir: './data', dropZones: [baseZone], claude: { plan: 'gold' } }),
        fullEnv,
      ),
    ).toThrow(/claude.plan/);
    // Reviews on Fable (#605): on by default at 0.5; a stored value is kept.
    const review = (claude: Record<string, unknown>) =>
      loadConfig(fixture({ dataDir: './data', dropZones: [baseZone], claude }), fullEnv).claude;
    expect(review({ fableReview: false, fableReviewMaxUtilization: 0.2 })).toMatchObject({
      fableReview: false,
      fableReviewMaxUtilization: 0.2,
    });
    expect(() => review({ fableReviewMaxUtilization: 1.5 })).toThrow(/fableReviewMaxUtilization/);
    expect(() => review({ fableReview: 'yes' })).toThrow(/fableReview/);
    // The token's creation date, for the doctor's age check: a date, never a secret.
    const dated = (tokenCreatedAt: string) =>
      fixture({ dataDir: './data', dropZones: [baseZone], claude: { tokenCreatedAt } });
    expect(loadConfig(dated('2026-01-31'), fullEnv).claude.tokenCreatedAt).toBe('2026-01-31');
    expect(() => loadConfig(dated('last spring'), fullEnv)).toThrow(/claude.tokenCreatedAt/);
  });

  test('mcp defaults to off, with a 256 KiB body limit, 20 writes and 600 calls an hour and 5 open briefings', () => {
    expect(loadConfig(minimal, fullEnv).mcp).toEqual({
      enabled: false,
      maxBodyBytes: 262_144,
      writesPerHour: 20,
      callsPerHour: 600,
      maxOpenBriefings: 5,
    });
    const c = loadConfig(
      fixture({
        dataDir: './data',
        dropZones: [baseZone],
        mcp: { enabled: true, writesPerHour: 3 },
      }),
      fullEnv,
    );
    expect(c.mcp).toMatchObject({ enabled: true, writesPerHour: 3, maxOpenBriefings: 5 });
    expect(() =>
      loadConfig(
        fixture({ dataDir: './data', dropZones: [baseZone], mcp: { enabled: 'yes' } }),
        fullEnv,
      ),
    ).toThrow(/mcp.enabled/);
  });

  test('a zone model naming Fable is a config error', () => {
    expect(() => loadConfig(withZone({ model: 'claude-Fable-1' }), fullEnv)).toThrow(/model/);
  });

  test('crew.maxRefute must be at least 1', () => {
    expect(() => loadConfig(withZone({ crew: { maxRefute: 0 } }), fullEnv)).toThrow(/maxRefute/);
  });
});

describe('shipped example config', () => {
  test('parses, declares the default plan, and ships crew and MCP disabled', () => {
    const example = new URL('../../../examples/jumpmaster.config.json', import.meta.url).pathname;
    const lock = join(mkdtempSync(join(tmpdir(), 'jm-lock-')), 'images.lock.json');
    writeFileSync(
      lock,
      JSON.stringify({
        registry: 'ghcr.io/x-a-n-d-e-r-k',
        images: { 'jumpmaster-trooper': `sha256:${'1'.repeat(64)}` },
      }),
    );
    const config = loadConfig(example, fullEnv, { imageLockPath: lock });
    // Preset-based, never a tag: the release lock gives the image by digest.
    const raw = JSON.parse(readFileSync(example, 'utf8'));
    expect(raw.dropZones[0].image).toBeUndefined();
    expect(config.dropZones[0]?.preset).toBe('node');
    expect(config.dropZones[0]?.image).toBe(
      `ghcr.io/x-a-n-d-e-r-k/jumpmaster-trooper@sha256:${'1'.repeat(64)}`,
    );
    expect(config.dropZones[0]?.egress?.mode).toBe('monitor');
    expect(config.requireSignedImages).toBe(true);
    expect(config.claude.plan).toBe('pro');
    expect(config.claude.fableModel).toBeUndefined();
    expect(config.dropZones[0]?.crew.enabled).toBe(false);
    expect(config.mcp?.enabled).toBe(false);
    expect(JSON.parse(readFileSync(example, 'utf8')).mcp).toEqual({ enabled: false });
    // Every key it ships is one the store knows (adopting it reports no unknown key).
    const { editable } = splitConfigFile(example, readFileSync(example, 'utf8'));
    expect(parseEditable(editable, { imageLockPath: lock, strict: true }).ok).toBe(true);
  });
});

describe('zone images and presets', () => {
  const noLock = { imageLockPath: join(tmpdir(), 'jm-no-such-lock.json') };
  const zone = (extra: Record<string, unknown>) => {
    const { image: _image, ...rest } = baseZone;
    return fixture({ dataDir: './data', dropZones: [{ ...rest, ...extra }] });
  };

  const devEnv = { ...fullEnv, JM_DEV_IMAGES: '1' };

  test('without the image lock, a preset zone stops startup unless local dev images are asked for', () => {
    expect(() => loadConfig(zone({ preset: 'python' }), fullEnv, noLock)).toThrow(
      /zone main: preset python needs the release image lock at .*jm-no-such-lock\.json.*JM_DEV_IMAGES=1/,
    );
    // Only exactly "1" opts in.
    expect(() =>
      loadConfig(zone({ preset: 'python' }), { ...fullEnv, JM_DEV_IMAGES: 'yes' }, noLock),
    ).toThrow(/image lock/);
    // A zone with an explicit image never needs the lock.
    expect(loadConfig(minimal, fullEnv, noLock).dropZones[0]?.image).toBe('jm-trooper:dev');
  });

  test('with JM_DEV_IMAGES=1, a zone with preset and no image resolves to the local preset image; neither is a config error', () => {
    expect(loadConfig(zone({ preset: 'python' }), devEnv, noLock).dropZones[0]?.image).toBe(
      'jumpmaster-trooper-python:dev',
    );
    expect(loadConfig(zone({ preset: 'node' }), devEnv, noLock).dropZones[0]?.image).toBe(
      'jumpmaster-trooper:dev',
    );
    expect(() => loadConfig(zone({}), fullEnv, noLock)).toThrow(/dropZones\.0.*image or preset/);
    expect(() => loadConfig(zone({ preset: 'rust' }), fullEnv, noLock)).toThrow(/preset/);
  });

  test('an explicit image wins over the preset, and an M3 zone is unchanged', () => {
    expect(
      loadConfig(zone({ preset: 'go', image: 'mine:1' }), devEnv, noLock).dropZones[0]?.image,
    ).toBe('mine:1');
    const m3 = loadConfig(minimal, fullEnv, noLock).dropZones[0];
    expect(m3?.image).toBe('jm-trooper:dev');
    expect(m3?.preset).toBeUndefined();
  });

  test('gates stay required with a preset', () => {
    const { gates: _gates, image: _image, ...rest } = baseZone;
    const file = fixture({ dataDir: './data', dropZones: [{ ...rest, preset: 'go' }] });
    expect(() => loadConfig(file, fullEnv, noLock)).toThrow(/gates/);
  });

  test('with an image lock, a preset resolves to its registry digest', () => {
    const dir = mkdtempSync(join(tmpdir(), 'jm-lock-'));
    const digest = `sha256:${'c'.repeat(64)}`;
    const lock = join(dir, 'images.lock.json');
    writeFileSync(
      lock,
      JSON.stringify({ registry: 'ghcr.io/o/r', images: { 'jumpmaster-trooper-go': digest } }),
    );
    expect(
      loadConfig(zone({ preset: 'go' }), fullEnv, { imageLockPath: lock }).dropZones[0]?.image,
    ).toBe(`ghcr.io/o/r/jumpmaster-trooper-go@${digest}`);
    expect(() => loadConfig(zone({ preset: 'jvm' }), fullEnv, { imageLockPath: lock })).toThrow(
      /zone main.*jumpmaster-trooper-jvm/,
    );
  });
});

const PINNED = `ghcr.io/o/jumpmaster-trooper@sha256:${'d'.repeat(64)}`;

describe('egress and signed-image settings', () => {
  test('both default off, so an M3 config needs no new capability', () => {
    const c = loadConfig(minimal, fullEnv);
    expect(c.requireSignedImages).toBe(false);
    expect(c.dropZones[0]?.egress).toBeUndefined();
    expect(c.dropZones[0]?.requireSignedImages).toBeUndefined();
  });

  test('egress.mode and requireSignedImages parse, and an unknown mode is refused', () => {
    const file = fixture({
      dataDir: './data',
      requireSignedImages: false,
      dropZones: [
        { ...baseZone, image: PINNED, egress: { mode: 'enforce' }, requireSignedImages: true },
      ],
    });
    const c = loadConfig(file, fullEnv);
    expect(c.requireSignedImages).toBe(false);
    expect(c.dropZones[0]).toMatchObject({
      egress: { mode: 'enforce' },
      requireSignedImages: true,
    });
    expect(loadConfig(withZone({ egress: {} }), fullEnv).dropZones[0]?.egress).toEqual({
      mode: 'off',
      allow: [],
    });
    expect(() => loadConfig(withZone({ egress: { mode: 'open' } }), fullEnv)).toThrow(/egress/);
  });

  test('an egress allow entry that is an IP literal or has a path is a config error', () => {
    const ok = loadConfig(
      withZone({ egress: { mode: 'enforce', allow: ['Example.COM.', '*.example.org'] } }),
      fullEnv,
    );
    expect(ok.dropZones[0]?.egress?.allow).toEqual(['Example.COM.', '*.example.org']);
    for (const bad of [
      '1.2.3.4',
      '169.254.169.254',
      '[::1]',
      '::1',
      'example.com/path',
      'https://example.com',
      'example.com:443',
      '*',
      '*.',
      'a.*.example.com',
      'bücher.example',
    ])
      expect(
        () => loadConfig(withZone({ egress: { mode: 'enforce', allow: [bad] } }), fullEnv),
        bad,
      ).toThrow(/egress\.allow/);
  });

  test('with egress on a zone declares at most 6 services; off keeps the M3 limit', () => {
    const services = (n: number) =>
      Array.from({ length: n }, (_, i) => ({ name: `s${i}`, image: 'img', port: 1000 + i }));
    expect(
      loadConfig(withZone({ egress: { mode: 'monitor' }, services: services(6) }), fullEnv)
        .dropZones[0]?.services,
    ).toHaveLength(6);
    expect(() =>
      loadConfig(withZone({ egress: { mode: 'enforce' }, services: services(7) }), fullEnv),
    ).toThrow(/at most 6 services/);
    expect(
      loadConfig(withZone({ egress: { mode: 'off' }, services: services(7) }), fullEnv).dropZones[0]
        ?.services,
    ).toHaveLength(7);
  });

  test('a zone may not turn off signed images that the install requires', () => {
    const weak = fixture({
      dataDir: './data',
      requireSignedImages: true,
      dropZones: [{ ...baseZone, requireSignedImages: false }],
    });
    expect(() => loadConfig(weak, fullEnv)).toThrow(
      /zone main sets requireSignedImages: false, but the install requires signed images.*remove/,
    );
    // Restating true, or leaving it unset, is fine.
    for (const z of [
      { ...baseZone, image: PINNED, requireSignedImages: true },
      { ...baseZone, image: PINNED },
    ])
      expect(
        loadConfig(
          fixture({ dataDir: './data', requireSignedImages: true, dropZones: [z] }),
          fullEnv,
        ).requireSignedImages,
      ).toBe(true);
  });

  test('a zone that requires signed images refuses a tag image or service image at startup', () => {
    const svc = (image: string) => [{ name: 'db', image, port: 5432 }];
    const cases: [Record<string, unknown>, Record<string, unknown>, RegExp][] = [
      // The zone's own trooper image.
      [
        {},
        { requireSignedImages: true },
        /zone main requires signed images, but its image jm-trooper:dev is a tag/,
      ],
      [
        { requireSignedImages: true },
        {},
        /zone main requires signed images, but its image jm-trooper:dev is a tag/,
      ],
      // A service image.
      [
        {},
        { image: PINNED, requireSignedImages: true, services: svc('postgres:16') },
        /zone main requires signed images, but its service db image postgres:16 is a tag/,
      ],
      // A digest with the wrong shape is a tag too.
      [{}, { image: 'x@sha256:abc', requireSignedImages: true }, /is a tag/],
    ];
    for (const [top, z, err] of cases)
      expect(
        () =>
          loadConfig(
            fixture({ dataDir: './data', ...top, dropZones: [{ ...baseZone, ...z }] }),
            fullEnv,
          ),
        err.source,
      ).toThrow(err);
    // Digest references pass, and a zone without the requirement keeps its tag (M3).
    const pinnedSvc = `ghcr.io/o/postgres@sha256:${'e'.repeat(64)}`;
    expect(
      loadConfig(
        fixture({
          dataDir: './data',
          requireSignedImages: true,
          dropZones: [{ ...baseZone, image: PINNED, services: svc(pinnedSvc) }],
        }),
        fullEnv,
      ).dropZones[0]?.image,
    ).toBe(PINNED);
    expect(loadConfig(minimal, fullEnv).dropZones[0]?.image).toBe('jm-trooper:dev');
  });

  test('a signed zone on a local :dev preset (JM_DEV_IMAGES=1) is refused, naming the lock', () => {
    const { image: _image, ...rest } = baseZone;
    const file = fixture({
      dataDir: './data',
      dropZones: [{ ...rest, preset: 'python', requireSignedImages: true }],
    });
    expect(() =>
      loadConfig(
        file,
        { ...fullEnv, JM_DEV_IMAGES: '1' },
        {
          imageLockPath: join(tmpdir(), 'jm-no-such-lock.json'),
        },
      ),
    ).toThrow(/its image jumpmaster-trooper-python:dev is a tag.*release image lock/);
  });
});

describe('parseEditable', () => {
  const noLock = { imageLockPath: join(tmpdir(), 'jm-no-such-lock.json') };
  const zone = { ...baseZone, protectedPaths: ['GOAL.md'] };

  test('an empty document is the defaults with no zones', () => {
    const r = parseEditable({}, noLock);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.config.dropZones).toEqual([]);
    expect(r.config.pollSeconds).toBe(60);
    expect(r.config.requireSignedImages).toBe(false);
    expect(r.config.mcp).toEqual(MCP_DEFAULTS);
  });

  test('returns issues by path and keeps the rules the config judges alone', () => {
    const bad = parseEditable(
      {
        pollSeconds: -1,
        requireSignedImages: true,
        dropZones: [
          { ...zone, repo: 'nope' },
          { ...zone, id: 'b', requireSignedImages: false },
          { ...zone, id: 'c', egress: { mode: 'enforce', allow: ['10.0.0.1'] } },
        ],
      },
      noLock,
    );
    expect(bad.ok).toBe(false);
    if (bad.ok || !('issues' in bad)) return;
    const paths = bad.issues.map((i) => i.path);
    expect(paths).toContain('pollSeconds');
    expect(paths).toContain('dropZones.0.repo');
    expect(paths).toContain('dropZones.2.egress.allow.0');
    // A schema error stops before the cross-field rules; fix it and the next ones show.
    const signed = parseEditable(
      {
        requireSignedImages: true,
        dropZones: [{ ...zone, id: 'b', requireSignedImages: false }],
      },
      noLock,
    );
    expect(signed.ok).toBe(false);
    if (signed.ok || !('issues' in signed)) return;
    expect(signed.issues).toEqual([
      expect.objectContaining({
        path: 'dropZones.0.requireSignedImages',
        message: expect.stringMatching(/zone b sets requireSignedImages: false/),
      }),
      // A signed zone's tag image is refused too.
      expect.objectContaining({
        path: 'dropZones.0.image',
        message: expect.stringMatching(/is a tag/),
      }),
    ]);
  });

  test('refuses duplicate zone ids', () => {
    const r = parseEditable({ dropZones: [zone, zone] }, noLock);
    expect(r.ok).toBe(false);
    if (r.ok || !('issues' in r)) return;
    expect(r.issues).toEqual([{ path: 'dropZones.1.id', message: 'duplicate zone id: main' }]);
  });

  test('refuses listen and dataDir at their paths: they are boot settings', () => {
    const r = parseEditable({ listen: { port: 1 }, dataDir: '/x', dropZones: [] }, noLock);
    expect(r.ok).toBe(false);
    if (r.ok || !('issues' in r)) return;
    expect(r.issues).toEqual([
      { path: 'listen', message: 'set in the config file or the environment; restart to change' },
      { path: 'dataDir', message: 'set in the config file or the environment; restart to change' },
    ]);
  });

  test('drops the credential rules: a starter zone parses without looking at any token', () => {
    const r = parseEditable(
      { dropZones: [{ ...zone, identity: 'starter', authorMayBeAdmin: true }] },
      noLock,
    );
    expect(r.ok).toBe(true);
  });

  test('a non-object document is one issue at the root', () => {
    for (const doc of [null, [], 'x', 3]) {
      const r = parseEditable(doc, noLock);
      expect(r.ok).toBe(false);
      if (r.ok || !('issues' in r)) continue;
      expect(r.issues).toEqual([{ path: '', message: 'the config must be a JSON object' }]);
    }
  });

  test('a preset zone without the lock is an issue at its preset, not a throw', () => {
    const { image: _i, ...rest } = zone;
    const r = parseEditable({ dropZones: [{ ...rest, preset: 'python' }] }, noLock);
    expect(r.ok).toBe(false);
    if (r.ok || !('issues' in r)) return;
    expect(r.issues[0]?.path).toBe('dropZones.0.preset');
    expect(r.issues[0]?.message).toMatch(/zone main: preset python needs the release image lock/);
    expect(
      parseEditable({ dropZones: [{ ...rest, preset: 'python' }] }, { ...noLock, devImages: true })
        .ok,
    ).toBe(true);
  });
});

describe('pollSeconds bounds', () => {
  const noLock = { imageLockPath: join(tmpdir(), 'jm-no-such-lock.json') };
  test('a write takes a whole number of seconds from 5 to 86400', () => {
    const strict = { ...noLock, strict: true };
    for (const ok of [5, 60, 86400])
      expect(parseEditable({ pollSeconds: ok }, strict).ok).toBe(true);
    for (const bad of [0.001, 4, 2.5, 86401, 3_600_000]) {
      const r = parseEditable({ pollSeconds: bad }, strict);
      expect(r.ok).toBe(false);
      if (r.ok) continue;
      expect(r.issues.map((i) => i.path)).toEqual(['pollSeconds']);
    }
  });

  test('a lenient read (an M4 file) clamps it to the bounds and says so', () => {
    const at = (p: number) => {
      const r = parseEditable({ pollSeconds: p }, noLock);
      return r.ok ? [r.config.pollSeconds, r.warnings ?? []] : ['refused', []];
    };
    expect(at(1)).toEqual([
      5,
      ['pollSeconds 1 is outside 5..86400: running with 5; set it in range'],
    ]);
    expect(at(3_600_000)[0]).toBe(86400);
    expect(at(2.5)[0]).toBe(5);
    expect(at(90.4)[0]).toBe(90);
    expect(at(60)).toEqual([60, []]);
    // Not a positive number: still refused, as M4 refused it.
    expect(at(-1)[0]).toBe('refused');
  });
});

describe('unknown keys', () => {
  const noLock = { imageLockPath: join(tmpdir(), 'jm-no-such-lock.json') };
  const zone = { ...baseZone, protectedPaths: ['GOAL.md'] };

  test('strict validation names every key the schema does not know, at any depth', () => {
    const r = parseEditable(
      {
        pollseconds: 10,
        usage: { throttleUtilisation: 0.5 },
        dropZones: [{ ...zone, readylabel: 'x', crew: { enabled: false, goalpath: 'G' } }],
        mcp: { enabled: false },
        claude: { plan: 'pro' },
      },
      { ...noLock, strict: true },
    );
    expect(r).toEqual({
      ok: false,
      issues: [
        { path: 'pollseconds', message: 'unknown key: it would have no effect' },
        { path: 'usage.throttleUtilisation', message: 'unknown key: it would have no effect' },
        { path: 'dropZones.0.readylabel', message: 'unknown key: it would have no effect' },
        { path: 'dropZones.0.crew.goalpath', message: 'unknown key: it would have no effect' },
      ],
    });
  });

  test('names of Object.prototype members are unknown keys too', () => {
    const r = parseEditable(
      { toString: 1, usage: { hasOwnProperty: true } },
      { ...noLock, strict: true },
    );
    expect(r).toEqual({
      ok: false,
      issues: [
        { path: 'toString', message: 'unknown key: it would have no effect' },
        { path: 'usage.hasOwnProperty', message: 'unknown key: it would have no effect' },
      ],
    });
  });

  test('records of free keys (per-role models) are not unknown keys', () => {
    const r = parseEditable(
      { dropZones: [{ ...zone, models: { review: 'm2' } }] },
      { ...noLock, strict: true },
    );
    expect(r.ok).toBe(true);
  });

  test('a key starting with _ is a comment, at any depth', () => {
    const r = parseEditable(
      { _about: 'my install', dropZones: [{ ...zone, _note: 'the main repo' }] },
      { ...noLock, strict: true },
    );
    expect(r.ok).toBe(true);
  });

  test('without strict, as an M4 file is read, unknown keys are ignored as before', () => {
    expect(parseEditable({ pollseconds: 10 }, noLock).ok).toBe(true);
  });
});

describe('names that reach Object.prototype', () => {
  const noLock = { imageLockPath: join(tmpdir(), 'jm-no-such-lock.json') };
  const zone = { ...baseZone, protectedPaths: ['GOAL.md'] };

  test('a zone id may not be __proto__, constructor or prototype', () => {
    for (const id of ['__proto__', 'constructor', 'prototype']) {
      const r = parseEditable({ dropZones: [{ ...zone, id }] }, noLock);
      expect(r).toEqual({
        ok: false,
        issues: [{ path: 'dropZones.0.id', message: `a zone id may not be ${id}` }],
      });
    }
  });

  test('a zone named like an Object.prototype member has no gate secrets but its own', () => {
    const secrets = { zoneSecrets: { main: { TOKEN_A: 'value-aaaa' } } } as unknown as Parameters<
      typeof zoneSecrets
    >[0]['secrets'];
    expect(zoneSecrets({ secrets }, 'toString')).toEqual({});
    expect(zoneSecrets({ secrets }, 'hasOwnProperty')).toEqual({});
    expect(zoneSecrets({ secrets }, 'main')).toEqual({ TOKEN_A: 'value-aaaa' });
  });
});

describe('gate secret values and names (Task 4 review)', () => {
  test('a gate secret under 8 characters never reaches the scrub lists, and the zone stays parked on it', () => {
    const file = withZone({ gateSecrets: ['FLAG'] });
    const env = { ...fullEnv, JM_ZONE_SECRET_MAIN_FLAG: 'e' };
    const c = loadConfig(file, env);
    expect(secretList(c.secrets)).not.toContain('e');
    expect(zoneSecrets(c, 'main')).toEqual({});
    expect(problemsOf(file, env)).toEqual([['kind', 'zone:main:FLAG']]);
  });

  test('zone ids that fold to the same JM_ZONE_SECRET_ prefix are refused', () => {
    const r = parseEditable({
      dropZones: [
        { ...baseZone, id: 'web' },
        { ...baseZone, id: 'WEB' },
        { ...baseZone, id: 'a-b' },
        { ...baseZone, id: 'a_b' },
      ],
    });
    expect(r.ok ? [] : r.issues).toEqual([
      {
        path: 'dropZones.1.id',
        message:
          'zone ids web and WEB share the gate secret variables JM_ZONE_SECRET_WEB_<NAME>: rename one',
      },
      {
        path: 'dropZones.3.id',
        message:
          'zone ids a-b and a_b share the gate secret variables JM_ZONE_SECRET_A_B_<NAME>: rename one',
      },
    ]);
  });
});

describe('preflightSecrets', () => {
  const dirWith = (files: string[]) => {
    const dir = join(mkdtempSync(join(tmpdir(), 'jm-preflight-')), 'secrets');
    mkdirSync(dir);
    for (const f of files) writeFileSync(join(dir, f), 'x'.repeat(40), { mode: 0o600 });
    return dir;
  };
  const env = (dir: string) => ({
    JM_SECRETS_DIR: dir,
    JM_JOIN_TOKEN_FILE: join(dir, 'join_token'),
    JM_OPERATOR_TOKEN_FILE: join(dir, 'operator_token'),
  });

  test('a missing machine secret in an empty secrets directory names the empty bind and the down-then-up fix', () => {
    const dir = dirWith([]);
    let message = '';
    try {
      preflightSecrets(env(dir), dir);
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toContain('JM_JOIN_TOKEN_FILE');
    expect(message).toContain(`${dir} is empty`);
    expect(message).toMatch(/Docker Desktop/);
    expect(message).toMatch(/\/var\/folders/);
    expect(message).toContain('docker compose down');
    expect(message).toMatch(/home directory/);
  });

  test('the hint is only for an empty directory: one holding files, or no secrets directory, gets the plain error', () => {
    const some = dirWith(['claude_token']);
    expect(() => preflightSecrets(env(some), some)).toThrow(/join_token does not exist/);
    let message = '';
    try {
      preflightSecrets(env(some), some);
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).not.toContain('docker compose down');
    const none = dirWith([]);
    try {
      preflightSecrets({ JM_JOIN_TOKEN_FILE: join(none, 'join_token') }, undefined);
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).not.toContain('docker compose down');
    // A full directory passes.
    const full = dirWith(['join_token', 'operator_token']);
    expect(() => preflightSecrets(env(full), full)).not.toThrow();
  });
});

describe('zone id charset', () => {
  const noLock = { imageLockPath: join(tmpdir(), 'jm-no-such-lock.json') };
  const zone = { ...baseZone, protectedPaths: ['GOAL.md'] };
  test('a write takes ids as zoneIdOf makes them: lower case letters, digits and inner dashes', () => {
    const strict = { ...noLock, strict: true };
    for (const id of ['main', 'ref', 'shadow', 'web-2', 'a'])
      expect(parseEditable({ dropZones: [{ ...zone, id }] }, strict).ok, id).toBe(true);
    for (const id of ['WEB', 'a_b', '-a', 'a-', 'a.b', 'x'.repeat(64), 'main"><script>']) {
      const r = parseEditable({ dropZones: [{ ...zone, id }] }, strict);
      expect(r.ok, id).toBe(false);
      if (!r.ok) expect(r.issues[0]?.path).toBe('dropZones.0.id');
    }
  });

  test('an M4 file with another id still loads, with a warning to rename it', () => {
    const r = parseEditable({ dropZones: [{ ...zone, id: 'My_Zone' }] }, noLock);
    expect(r.ok).toBe(true);
    if (r.ok)
      expect(r.warnings).toEqual([
        'zone id My_Zone is not lower case letters, digits and inner dashes: a write from the UI or ctl would refuse it; rename it in the file',
      ]);
  });
});

describe('server.publicUrl (issue #139)', () => {
  const noLock = { imageLockPath: join(tmpdir(), 'jm-no-such-lock.json'), strict: true };

  test('unset by default', () => {
    const r = parseEditable({}, noLock);
    expect(r.ok && r.config.server).toBeUndefined();
  });

  test('accepts an https origin', () => {
    const r = parseEditable({ server: { publicUrl: 'https://a.b.ts.net' } }, noLock);
    expect(r.ok && r.config.server).toEqual({ publicUrl: 'https://a.b.ts.net' });
  });

  test.each([
    ['http://a.b', /https:\/\//],
    ['https://a.b/x', /no path/],
    ['https://a.b?q=1', /no query/],
    ['ftp://a', /https:\/\//],
  ])('refuses %s with the rule it breaks', (url, rule) => {
    const r = parseEditable({ server: { publicUrl: url } }, noLock);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.issues).toHaveLength(1);
    expect(r.issues[0]?.path).toBe('server.publicUrl');
    expect(r.issues[0]?.message).toMatch(rule);
  });

  test('file mode reads JM_PUBLIC_URL; an invalid one stops the load with its rule', () => {
    expect(loadConfig(minimal, fullEnv).server).toBeUndefined();
    expect(loadConfig(minimal, { ...fullEnv, JM_PUBLIC_URL: 'https://k.ts.net' }).server).toEqual({
      publicUrl: 'https://k.ts.net',
    });
    expect(() => loadConfig(minimal, { ...fullEnv, JM_PUBLIC_URL: 'http://k' })).toThrow(
      /JM_PUBLIC_URL: server.publicUrl must use https:\/\//,
    );
  });
});

describe('githubApp (spec §4.2: installation and repository ids, not secret)', () => {
  const noLock = { imageLockPath: join(tmpdir(), 'jm-no-such-lock.json'), strict: true };
  const app = { repositoryId: 123, installations: { author: 11, reviewer: 22 } };
  const parseZone = (extra: Record<string, unknown>) =>
    parseEditable({ dropZones: [{ ...baseZone, ...extra }] }, noLock);
  const issuesOf = (r: ReturnType<typeof parseEditable>) => (r.ok ? [] : r.issues);

  test('a two-bot zone carries a repository id and per-role installation ids', () => {
    for (const githubApp of [
      app,
      { repositoryId: 5, installations: {} },
      { repositoryId: Number.MAX_SAFE_INTEGER, installations: { author: 1 } },
    ]) {
      const r = parseZone({ githubApp });
      expect(issuesOf(r)).toEqual([]);
      if (r.ok) expect(r.config.dropZones[0]?.githubApp).toEqual(githubApp);
    }
    const explicit = parseZone({ identity: 'two-bot', githubApp: app });
    expect(explicit.ok).toBe(true);
  });

  test('each invalid value is refused with an issue on its path', () => {
    const bad = [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1];
    for (const v of bad) {
      for (const [githubApp, path] of [
        [{ ...app, repositoryId: v }, 'dropZones.0.githubApp.repositoryId'],
        [{ ...app, installations: { author: v } }, 'dropZones.0.githubApp.installations.author'],
        [
          { ...app, installations: { reviewer: v } },
          'dropZones.0.githubApp.installations.reviewer',
        ],
      ] as const) {
        const issues = issuesOf(parseZone({ githubApp }));
        expect(
          issues.map((i) => i.path),
          `${path}=${v}`,
        ).toContain(path);
      }
    }
    const paths = (githubApp: unknown) => issuesOf(parseZone({ githubApp })).map((i) => i.path);
    expect(paths({ ...app, installationId: 9 })).toEqual(['dropZones.0.githubApp.installationId']);
    expect(paths({ ...app, installations: { author: 1, merger: 2 } })).toEqual([
      'dropZones.0.githubApp.installations.merger',
    ]);
    expect(paths({ repositoryId: 1 })).toEqual(['dropZones.0.githubApp.installations']);
    expect(paths({ repositoryId: '1', installations: {} })).toEqual([
      'dropZones.0.githubApp.repositoryId',
    ]);
  });

  test('a starter zone with githubApp is refused on path githubApp', () => {
    const r = parseZone({ identity: 'starter', githubApp: app });
    expect(issuesOf(r)).toEqual([
      {
        path: 'dropZones.0.githubApp',
        message:
          'a starter zone uses personal access tokens; githubApp applies to two-bot zones only',
      },
    ]);
  });

  test('a config without the field parses exactly as before, defaults included', () => {
    const r = parseEditable(
      {
        dropZones: [
          {
            id: 'main',
            repo: 'octo/demo',
            gates: [{ name: 'test', run: 'npm test' }],
            image: 'jm-trooper:dev',
          },
        ],
      },
      noLock,
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const zone = r.config.dropZones[0];
    expect(zone).not.toHaveProperty('githubApp');
    expect(zone).toEqual({
      id: 'main',
      repo: 'octo/demo',
      readyLabel: 'drop-ready',
      gates: [{ name: 'test', run: 'npm test', timeoutMinutes: 20 }],
      services: [],
      verification: [],
      limits: { pids: 512 },
      adoptPulls: [],
      maxConcurrentImplement: 1,
      gateSecrets: [],
      mode: 'active',
      image: 'jm-trooper:dev',
      model: 'claude-opus-5-5',
      maxTurns: 200,
      models: {},
      budgets: {
        maxHeal: 3,
        maxResolve: 2,
        maxResolveTotal: 6,
        maxResume: 2,
        maxReviewRepeat: 2,
        maxNoChange: 1,
        maxBaseSync: 12,
      },
      ciRequired: true,
      ciDeadlineMinutes: 45,
      mergeReservationMinutes: 30,
      baseSync: 'on_turn',
      mergeStallHours: 4,
      retryLabel: 'agent-retry',
      triageLabel: 'jm-triage',
      triagedLabel: 'jm-triaged',
      triage: { gate: true },
      transcripts: { retainDays: 90, archive: true },
      mergeMethod: 'squash',
      requireBranchProtection: true,
      authorMayBeAdmin: false,
      identity: 'two-bot',
      protectedPaths: DEFAULT_PROTECTED_PATHS,
      privateKeyPaths: [],
      securityPaths: [],
      overrideApprovers: [],
      trustPnpmBuildBlocking: false,
      gateCi: true,
      reviewReadToken: false,
      attribution: true,
      crew: {
        enabled: false,
        goalPath: 'GOAL.md',
        cycleMinutes: 60,
        maxDropsPerDay: 0,
        stagedLabel: 'agent-staged',
        maxStaged: 3,
        refutePromotes: true,
        maxRefute: 3,
        maxTriage: 2,
        arbiter: true,
        auditPerCycle: 1,
        autoRetry: true,
        closeDone: true,
        triageBacklog: true,
        backlogSkipLabels: ['epic', 'idea', 'needs-design', 'needs-feedback', 'wontfix'],
      },
      botLogins: [],
      authorLoginAliases: [],
    });
    // The loaded file of an existing install, too.
    expect(loadConfig(minimal, fullEnv).dropZones[0]).not.toHaveProperty('githubApp');
  });
});

describe('zone forge kind (issue #667)', () => {
  const noLock = { imageLockPath: join(tmpdir(), 'jm-no-such-lock.json'), strict: true };
  const gitlabZone = {
    ...baseZone,
    repo: 'group/sub/project',
    forge: 'gitlab',
    gitlab: { baseUrl: 'https://gitlab.example.com' },
  };
  /** Both schemas: the full document's and the zone object's own (the forge-free parses). */
  const both = (zone: Record<string, unknown>) => {
    const full = parseEditable({ dropZones: [zone] }, noLock);
    const object = DropZoneObject.safeParse(zone);
    return {
      full,
      object,
      fullIssues: full.ok ? [] : full.issues,
      objectIssues: object.success
        ? []
        : object.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
    };
  };
  // Built at runtime so no token-shaped literal sits in the tracked file.
  const TOKEN = ['ghp', 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghij'].join('_');

  test('a zone without forge parses and stores byte-identically to before, with no forge key', () => {
    const r = parseEditable({ dropZones: [baseZone] }, noLock);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const zone = r.config.dropZones[0] as Record<string, unknown>;
    expect(Object.hasOwn(zone, 'forge')).toBe(false);
    expect(Object.hasOwn(zone, 'gitlab')).toBe(false);
    expect(forgeKind(r.config.dropZones[0] ?? {})).toBe('github');
    // The parsed zone, as stored canonically, is the bytes it was before #667 (sha256 and length
    // pinned then). A new zone default changes it: re-pin, after checking forge is still absent.
    const stored = canonicalJson(zone);
    expect(stored).not.toMatch(/"forge"|"gitlab"/);
    expect(`${createHash('sha256').update(stored).digest('hex')} ${stored.length}`).toBe(
      '1184f840d8063256c9e3807ae422af3752d71341ca31c8c7a4bd33a5a26afa67 2359',
    );
    // And it round-trips: parsing the stored document again gives the same bytes.
    const again = parseEditable({ dropZones: [JSON.parse(stored)] }, noLock);
    expect(again.ok && canonicalJson(again.config.dropZones[0])).toBe(stored);
  });

  test('forge: gitlab with a base URL and a nested project path parses through both schemas', () => {
    for (const baseUrl of [
      'https://gitlab.example.com',
      'https://gitlab.com/',
      'https://g.x:8443',
    ]) {
      const r = both({ ...gitlabZone, gitlab: { baseUrl } });
      expect(r.fullIssues, baseUrl).toEqual([]);
      expect(r.objectIssues, baseUrl).toEqual([]);
      if (r.full.ok) {
        const zone = r.full.config.dropZones[0];
        expect(zone?.forge).toBe('gitlab');
        expect(zone?.gitlab).toEqual({ baseUrl });
        expect(zone?.repo).toBe('group/sub/project');
        expect(forgeKind(zone ?? {})).toBe('gitlab');
      }
    }
    // An explicit github is a GitHub zone.
    const gh = both({ ...baseZone, forge: 'github' });
    expect(gh.fullIssues).toEqual([]);
    expect(gh.objectIssues).toEqual([]);
  });

  const refused: [string, Record<string, unknown>, string, string[]][] = [
    ['gitlab without gitlab', { ...gitlabZone, gitlab: undefined }, 'gitlab', []],
    [
      'gitlab on a GitHub zone',
      { ...baseZone, gitlab: { baseUrl: 'https://gitlab.example.com' } },
      'gitlab',
      [],
    ],
    [
      'gitlab on an explicit GitHub zone',
      { ...baseZone, forge: 'github', gitlab: { baseUrl: 'https://gitlab.example.com' } },
      'gitlab',
      [],
    ],
    [
      'an http:// base URL',
      { ...gitlabZone, gitlab: { baseUrl: 'http://gitlab.example.com' } },
      'gitlab.baseUrl',
      ['http://gitlab.example.com'],
    ],
    [
      'a base URL with credentials',
      { ...gitlabZone, gitlab: { baseUrl: 'https://user:s3cretpass@gitlab.example.com' } },
      'gitlab.baseUrl',
      ['s3cretpass', 'gitlab.example.com'],
    ],
    [
      'a base URL with a path',
      { ...gitlabZone, gitlab: { baseUrl: 'https://gitlab.example.com/gitlab' } },
      'gitlab.baseUrl',
      ['gitlab.example.com'],
    ],
    [
      'a base URL with a query',
      { ...gitlabZone, gitlab: { baseUrl: 'https://gitlab.example.com/?x=1' } },
      'gitlab.baseUrl',
      ['gitlab.example.com'],
    ],
    [
      'a base URL with a fragment',
      { ...gitlabZone, gitlab: { baseUrl: 'https://gitlab.example.com#x' } },
      'gitlab.baseUrl',
      ['gitlab.example.com'],
    ],
    ['a one-segment project path', { ...gitlabZone, repo: 'lonelyproject' }, 'repo', ['lonely']],
    ['a .. segment', { ...gitlabZone, repo: 'group/../project' }, 'repo', ['group/..']],
    ['a path ending in .git', { ...gitlabZone, repo: 'group/project.git' }, 'repo', ['.git']],
    [
      'a token-shaped segment',
      { ...gitlabZone, repo: `group/${TOKEN}` },
      'repo',
      [TOKEN, TOKEN.slice(4, 20)],
    ],
    [
      'githubApp on a GitLab zone',
      { ...gitlabZone, githubApp: { repositoryId: 1, installations: {} } },
      'githubApp',
      [],
    ],
    ['a nested path on a GitHub zone', { ...baseZone, repo: 'group/sub/project' }, 'repo', ['sub']],
    [
      'a nested path on an explicit GitHub zone',
      { ...baseZone, forge: 'github', repo: 'group/sub/project' },
      'repo',
      ['sub'],
    ],
  ];

  test.each(refused)(
    '%s is refused through both schemas, without echoing the value',
    (_n, zone, path, values) => {
      const r = both(zone);
      expect(r.full.ok).toBe(false);
      expect(r.object.success).toBe(false);
      expect(r.fullIssues.map((i) => i.path)).toContain(`dropZones.0.${path}`);
      expect(r.objectIssues.map((i) => i.path)).toContain(path);
      const text = JSON.stringify([r.fullIssues, r.objectIssues]);
      for (const v of values) expect(text).not.toContain(v);
    },
  );

  test('a GitHub zone keeps the repo message it had', () => {
    const r = both({ ...baseZone, repo: 'group/sub/project' });
    expect(r.objectIssues).toEqual([
      {
        path: 'repo',
        message: 'repo must be "owner/name" with a valid GitHub owner and repository name',
      },
    ]);
  });

  test('an unknown forge is refused on its path', () => {
    const r = both({ ...baseZone, forge: 'bitbucket' });
    expect(r.objectIssues.map((i) => i.path)).toEqual(['forge']);
    expect(r.fullIssues.map((i) => i.path)).toEqual(['dropZones.0.forge']);
  });

  test('starter mode keeps its rules on a GitLab zone', () => {
    const r = both({ ...gitlabZone, identity: 'starter', ciRequired: false });
    expect(r.fullIssues.map((i) => i.path)).toEqual(['dropZones.0.ciRequired']);
  });
});

// Two self-signed EC CA certificates (issue #918's fixtures; valid to 2126).
const ROOT_CA = `-----BEGIN CERTIFICATE-----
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
const ISSUING_CA = `-----BEGIN CERTIFICATE-----
MIIByTCCAW+gAwIBAgIUV0hkn9d2AFVF+vKWxqtkv8dJq4EwCgYIKoZIzj0EAwIw
OTEgMB4GA1UEAwwXRXhhbXBsZSBDb3JwIElzc3VpbmcgQ0ExFTATBgNVBAoMDEV4
YW1wbGUgQ29ycDAgFw0yNjExMjYwMjU4NDFaGA8yMTI2MTEwMjAyNTg0MVowOTEg
MB4GA1UEAwwXRXhhbXBsZSBDb3JwIElzc3VpbmcgQ0ExFTATBgNVBAoMDEV4YW1w
bGUgQ29ycDBZMBMGByqGSM49AgEGCCqGSM49AwEHA0IABDQO/FDjSvPQopqSCBEV
UBYYJ70At8T5FnQRWDo8BLp5rHnEB9fu8EXZwm3fvKAtJlIPcJbtT2AX8wT//EdR
pzKjUzBRMB0GA1UdDgQWBBQTzvggIrxJS0RFdEd4T+WyS7aIqzAfBgNVHSMEGDAW
gBQTzvggIrxJS0RFdEd4T+WyS7aIqzAPBgNVHRMBAf8EBTADAQH/MAoGCCqGSM49
BAMCA0gAMEUCIQCnb6fEh/Shu7GUf+IrUztrfQVh41hgXEKN7ZIOaHSmcAIgGKja
h3hpG0eKKHYPr8jCPm51VKtVgFNDsRZvBe3SBBY=
-----END CERTIFICATE-----
`;

describe('zone gitlab.caCert (issue #918)', () => {
  const noLock = { imageLockPath: join(tmpdir(), 'jm-no-such-lock.json'), strict: true };
  const gitlabZone = {
    ...baseZone,
    repo: 'group/project',
    forge: 'gitlab',
    gitlab: { baseUrl: 'https://gitlab.example.com' },
  };
  const withCa = (caCert: unknown) => ({
    ...gitlabZone,
    gitlab: { baseUrl: 'https://gitlab.example.com', caCert },
  });
  const both = (zone: Record<string, unknown>) => {
    const full = parseEditable({ dropZones: [zone] }, noLock);
    const object = DropZoneObject.safeParse(zone);
    return {
      full,
      fullIssues: full.ok ? [] : full.issues,
      objectIssues: object.success
        ? []
        : object.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
    };
  };
  /** Every 12-character piece of a PEM's text, so no fragment of it may reach a message. */
  const pieces = (pem: string): string[] => {
    const text = pem.replace(/\s+/g, '');
    const out = ['BEGIN', 'END', 'CERTIFICATE', 'PRIVATE'];
    for (let i = 0; i + 12 <= text.length; i += 6) out.push(text.slice(i, i + 12));
    return out;
  };
  // Built at runtime so no key-shaped literal sits in the tracked file.
  const KEY_BLOCK = [
    ['-----BEGIN', 'PRIVATE KEY-----'].join(' '),
    Buffer.from('not a real key, only its shape').toString('base64'),
    ['-----END', 'PRIVATE KEY-----'].join(' '),
    '',
  ].join('\n');
  const CORRUPT = ROOT_CA.replace('MB0GA1UdDgQWBBQbCzyP', 'A'.repeat(20));

  test('one and two certificates parse through both schemas and keep the text', () => {
    for (const caCert of [ROOT_CA, `${ROOT_CA}\n${ISSUING_CA}`, `\n  ${ROOT_CA.trim()}\r\n`]) {
      const r = both(withCa(caCert));
      expect(r.fullIssues).toEqual([]);
      expect(r.objectIssues).toEqual([]);
      if (r.full.ok) expect(r.full.config.dropZones[0]?.gitlab?.caCert).toBe(caCert);
    }
  });

  test('a GitLab zone without caCert parses exactly as before, with no caCert key', () => {
    const r = both(gitlabZone);
    expect(r.fullIssues).toEqual([]);
    if (r.full.ok)
      expect(r.full.config.dropZones[0]?.gitlab).toEqual({ baseUrl: gitlabZone.gitlab.baseUrl });
  });

  const refused: [string, unknown, RegExp][] = [
    ['17 blocks', ROOT_CA.repeat(17), /1 to 16 certificates/],
    ['no block', '   \n', /1 to 16 certificates/],
    ['over 64 KiB', `${ROOT_CA}${' '.repeat(64 * 1024)}`, /64 KiB/],
    ['a private key block', `${ROOT_CA}${KEY_BLOCK}`, /only certificate blocks/],
    ['a corrupt block', CORRUPT, /does not parse/],
    ['text outside the blocks', `${ROOT_CA}trailing words\n`, /only whitespace outside/],
    [
      'an unterminated block',
      `${ROOT_CA}-----BEGIN CERTIFICATE-----\nMIIB\n`,
      /only whitespace outside/,
    ],
    ['a number', 7, /gitlab\.caCert|string/],
  ];

  test.each(refused)(
    '%s is refused on gitlab.caCert through both schemas, naming the field and never the PEM',
    (_n, caCert, reason) => {
      const r = both(withCa(caCert));
      expect(r.full.ok).toBe(false);
      expect(r.objectIssues.map((i) => i.path)).toEqual(['gitlab.caCert']);
      expect(r.fullIssues.map((i) => i.path)).toEqual(['dropZones.0.gitlab.caCert']);
      const [issue] = r.objectIssues;
      if (typeof caCert === 'string') expect(issue?.message).toMatch(/^gitlab\.caCert /);
      expect(issue?.message).toMatch(reason);
      const text = JSON.stringify([r.fullIssues, r.objectIssues]);
      if (typeof caCert === 'string') for (const p of pieces(caCert)) expect(text).not.toContain(p);
    },
  );

  test('a GitHub zone refuses gitlab as a whole, caCert included', () => {
    for (const zone of [
      { ...baseZone, gitlab: { baseUrl: 'https://gitlab.example.com', caCert: ROOT_CA } },
      {
        ...baseZone,
        forge: 'github',
        gitlab: { baseUrl: 'https://gitlab.example.com', caCert: ROOT_CA },
      },
    ]) {
      const r = both(zone);
      expect(r.full.ok).toBe(false);
      expect(r.objectIssues).toContainEqual({
        path: 'gitlab',
        message: 'gitlab applies only to a zone with forge: gitlab',
      });
      const text = JSON.stringify([r.fullIssues, r.objectIssues]);
      for (const p of pieces(ROOT_CA)) expect(text).not.toContain(p);
    }
  });
});

describe('zone egress.private (issue #890)', () => {
  const noLock = { imageLockPath: join(tmpdir(), 'jm-no-such-lock.json'), strict: true };
  const gitlabZone = {
    ...baseZone,
    repo: 'group/project',
    forge: 'gitlab',
    gitlab: { baseUrl: 'https://GitLab.Internal.example' },
  };
  const withPrivate = (priv: unknown[], allow: string[] = ['gitlab.internal.example']) => ({
    ...gitlabZone,
    egress: { mode: 'enforce', allow, private: priv },
  });
  const issues = (zone: Record<string, unknown>) => {
    const full = parseEditable({ dropZones: [zone] }, noLock);
    const object = DropZoneObject.safeParse(zone);
    return {
      full,
      object,
      fullIssues: full.ok ? [] : full.issues,
      objectIssues: object.success
        ? []
        : object.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
    };
  };

  test('a config without it parses deep-equal to before, with no private key', () => {
    for (const zone of [baseZone, { ...baseZone, egress: { mode: 'enforce', allow: ['a.io'] } }]) {
      const r = parseEditable({ dropZones: [zone] }, noLock);
      expect(r.ok).toBe(true);
      if (!r.ok) continue;
      const egress = r.config.dropZones[0]?.egress;
      if (egress) {
        expect(Object.hasOwn(egress, 'private')).toBe(false);
        expect(egress).toEqual({ mode: 'enforce', allow: ['a.io'] });
      } else expect(r.config.dropZones[0]).not.toHaveProperty('egress');
    }
  });

  test.each(['gitlab.internal.example', 'GitLab.INTERNAL.example', 'gitlab.internal.example.'])(
    'a GitLab zone accepts its own host %s, canonical when parsed',
    (entry) => {
      const r = issues(withPrivate([entry]));
      expect(r.fullIssues).toEqual([]);
      expect(r.objectIssues).toEqual([]);
      if (r.full.ok)
        expect(r.full.config.dropZones[0]?.egress?.private).toEqual(['gitlab.internal.example']);
      if (r.object.success)
        expect(r.object.data.egress?.private).toEqual(['gitlab.internal.example']);
    },
  );

  test('a wildcard allow entry allows it', () => {
    const r = issues(withPrivate(['gitlab.internal.example'], ['*.internal.example']));
    expect(r.objectIssues).toEqual([]);
  });

  const refused: [string, string, string[], RegExp][] = [
    ['a *. entry', '*.internal.example', ['*.internal.example'], /not a plain host name/],
    ['an IPv4 literal', '10.0.0.5', ['gitlab.internal.example'], /not a plain host name/],
    ['an IPv6 literal', '[fd00::1]', ['gitlab.internal.example'], /not a plain host name/],
    ['a port', 'gitlab.internal.example:443', ['gitlab.internal.example'], /not a plain host name/],
    ['a path', 'gitlab.internal.example/x', ['gitlab.internal.example'], /not a plain host name/],
    [
      'a URL',
      'https://gitlab.internal.example',
      ['gitlab.internal.example'],
      /not a plain host name/,
    ],
    [
      'a host egress.allow does not allow',
      'gitlab.internal.example',
      ['other.example'],
      /add it to egress\.allow or remove it from egress\.private/,
    ],
    [
      'a host other than the GitLab host',
      'other.example',
      ['gitlab.internal.example', 'other.example'],
      /not this zone's GitLab host/,
    ],
  ];

  test.each(refused)('%s is refused, naming the entry, on its index', (_n, entry, allow, why) => {
    const r = issues(withPrivate(['gitlab.internal.example', entry], allow));
    expect(r.full.ok).toBe(false);
    const mine = r.objectIssues.filter((i) => i.path === 'egress.private.1');
    expect(mine).toHaveLength(1);
    expect(mine[0]?.message).toMatch(why);
    expect(mine[0]?.message).toContain(`"${entry}"`);
    expect(r.fullIssues.map((i) => i.path)).toContain('dropZones.0.egress.private.1');
  });

  test('removing the host from egress.allow while egress.private lists it is refused', () => {
    const r = issues(withPrivate(['gitlab.internal.example'], []));
    expect(r.objectIssues).toEqual([
      {
        path: 'egress.private.0',
        message:
          'egress.private entry "gitlab.internal.example" is not allowed by the zone\'s egress.allow: add it to egress.allow or remove it from egress.private',
      },
    ]);
  });

  test('a message shows printable text only, cut short', () => {
    const r = issues(withPrivate([`bad\u0000${'x'.repeat(300)}`]));
    const msg = r.objectIssues.find((i) => i.path === 'egress.private.0')?.message ?? '';
    expect(msg).not.toContain('\u0000');
    expect(msg).toContain('bad?');
    expect(msg.length).toBeLessThan(250);
  });

  test.each([
    ['explicit forge: github', { ...baseZone, forge: 'github' }],
    ['the default forge', baseZone],
  ])('a GitHub zone (%s) with a non-empty egress.private is refused', (_n, zone) => {
    const r = issues({
      ...zone,
      egress: { mode: 'enforce', allow: ['h.example'], private: ['h.example'] },
    });
    expect(r.full.ok).toBe(false);
    expect(r.objectIssues).toEqual([
      {
        path: 'egress.private',
        message: 'egress.private applies only to a zone with forge: gitlab, for its GitLab host',
      },
    ]);
    // Empty or absent: nothing changes.
    expect(issues({ ...zone, egress: { mode: 'enforce', private: [] } }).objectIssues).toEqual([]);
    expect(issues({ ...zone, egress: { mode: 'enforce' } }).objectIssues).toEqual([]);
  });
});
