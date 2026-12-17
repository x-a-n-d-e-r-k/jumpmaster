import { generateKeyPairSync, randomBytes } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { payloadSecrets } from '@jumpmaster/protocol';
import { describe, expect, test } from 'vitest';
import type { Principal } from '../auth/guard.js';
import { loadConfig, parseEditable, secretList } from '../config.js';
import { type Db, openDb } from '../db/open.js';
import {
  getZoneMode,
  insertDrop,
  setZoneMode,
  upsertDropZone,
  upsertWorkItem,
} from '../db/repo.js';
import { ScrubSet } from '../forge/scrub-set.js';
import { scrub } from '../scrub.js';
import { statusInputOf, statusOf } from '../status.js';
import { plus, t0, tmpDbFile } from '../test/helpers.js';
import { appEntryName, serializeAppEntry } from '../vault/github-app-entries.js';
import { gitlabPatEntryName, gitlabReadEntryName } from '../vault/gitlab-pat-entries.js';
import {
  formatGitlabProjectTokenValue,
  gitlabProjectTokenEntryName,
} from '../vault/gitlab-project-token-entries.js';
import { fingerprintOf, openVault } from '../vault/vault.js';
import { type BootConfig, loadBoot, RESTART_PATHS } from './boot.js';
import { mergeConfigPatch, mergePatch } from './diff.js';
import { canonicalJson, getSetting, hashOf } from './revisions.js';
import {
  ConfigStore,
  GITLAB_PROJECT_TOKEN_NO_ZONE,
  GITLAB_PROJECT_TOKEN_STARTER_REVIEWER,
  type StoreOptions,
  startVault,
  VAULT_DISABLED,
} from './store.js';

const env: NodeJS.ProcessEnv = {
  JM_CLAUDE_TOKEN: 'claude-secret-value-1',
  JM_GITHUB_AUTHOR_TOKEN: 'author-secret-value-2',
  JM_GITHUB_REVIEWER_TOKEN: 'reviewer-secret-value-3',
  JM_JOIN_TOKEN: 'join-secret-value-4',
  JM_OPERATOR_TOKEN: 'o'.repeat(32),
};
const token: Principal = { kind: 'operator', via: 'token', sudo: true };
const session: Principal = { kind: 'operator', via: 'session', sessionId: 'h', sudo: false };
const noLock = join(tmpdir(), 'jm-no-such-lock.json');

const zone = (id = 'main', extra: Record<string, unknown> = {}) => ({
  id,
  repo: `octo/${id}`,
  gates: [{ name: 'test', run: 'npm test' }],
  image: 'jm-trooper:dev',
  ...extra,
});

function dir(): string {
  return mkdtempSync(join(tmpdir(), 'jm-store-'));
}

function writeConfig(path: string, doc: Record<string, unknown>): void {
  writeFileSync(path, JSON.stringify({ dataDir: './data', ...doc }));
}

type World = {
  db: Db;
  file: string;
  logs: string[];
  clock: { now: Date };
  open(extra?: Partial<StoreOptions>): ConfigStore;
};

/** A database and a config path (the file is written only when `doc` is given). */
function world(doc?: Record<string, unknown>): World {
  const d = dir();
  const file = join(d, 'jumpmaster.config.json');
  if (doc) writeConfig(file, doc);
  const dbFile = tmpDbFile();
  const w: World = {
    db: openDb(dbFile),
    file,
    logs: [],
    clock: { now: t0 },
    open(extra = {}) {
      const boot = loadBoot(env, file);
      return ConfigStore.open({
        db: w.db,
        boot,
        filePath: file,
        env,
        now: () => w.clock.now,
        imageLockPath: noLock,
        log: (m) => w.logs.push(m),
        ...extra,
      });
    },
  };
  return w;
}

const revCount = (db: Db) =>
  (db.prepare('SELECT COUNT(*) AS c FROM config_revisions').get() as { c: number }).c;
const revVia = (db: Db) =>
  (db.prepare('SELECT via FROM config_revisions ORDER BY id').all() as { via: string }[]).map(
    (r) => r.via,
  );

describe('modes at start', () => {
  test('a server started with a file is in file mode and records revision 1 via file', () => {
    const w = world({ pollSeconds: 30, dropZones: [zone()] });
    const store = w.open();
    expect(store.mode()).toBe('file');
    expect(store.revision()).toBe(1);
    expect(revVia(w.db)).toEqual(['file']);
    expect(store.current().pollSeconds).toBe(30);
    expect(store.current().dropZones.map((z) => z.id)).toEqual(['main']);
    expect(store.current().secrets.claudeToken).toBe(env.JM_CLAUDE_TOKEN);
    // The same file at the next start records nothing; a changed one records revision 2.
    w.open();
    expect(revCount(w.db)).toBe(1);
    writeConfig(w.file, { pollSeconds: 20, dropZones: [zone()] });
    const again = w.open();
    expect(again.revision()).toBe(2);
    expect(revVia(w.db)).toEqual(['file', 'file']);
  });

  test('a server started without a file is in db mode with defaults, no zones and revision 1 via setup', () => {
    const w = world();
    const store = w.open();
    expect(store.mode()).toBe('db');
    expect(store.revision()).toBe(1);
    expect(revVia(w.db)).toEqual(['setup']);
    expect(store.current().dropZones).toEqual([]);
    expect(store.current().pollSeconds).toBe(60);
    expect(store.current().dataDir).toBe('./data');
    expect(getSetting(w.db, 'config.mode')).toBe('db');
    // A restart keeps the revision.
    expect(w.open().revision()).toBe(1);
    expect(revCount(w.db)).toBe(1);
  });

  test('an invalid file at start stops the server, as it always has', () => {
    const w = world({ dropZones: [zone('main', { repo: 'nope' })] });
    expect(() => w.open()).toThrow(/Invalid config .*dropZones\.0\.repo/);
  });

  test('the file, an import and a PATCH refuse a repo that is not a GitHub owner/name, without echoing it (issue #265)', () => {
    const tokenOwner = ['ghp', 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJ'].join('_');
    const bad = [
      'acme/widgets?x',
      'acme/wid%2Fgets',
      'acme/"x"',
      '-acme/widgets',
      'acme/..',
      'o/n#',
      `${tokenOwner}/widgets`,
    ];
    const refusedAtRepo = (issues: { path: string; message: string }[]) => {
      expect(issues.map((i) => i.path)).toContain('dropZones.0.repo');
    };
    for (const repo of bad) {
      // File mode: refused at start.
      const f = world({ dropZones: [zone('main', { repo })] });
      let thrown = '';
      try {
        f.open();
      } catch (e) {
        thrown = (e as Error).message;
      }
      expect(thrown, repo).toMatch(/Invalid config .*dropZones\.0\.repo/);
      expect(thrown).not.toContain(repo);
      // Import and PATCH, on a db-mode store.
      const w = world();
      const store = w.open();
      const imported = store.importDoc(
        { dropZones: [zone('main', { repo })] },
        {
          via: 'import',
          principal: token,
        },
      );
      if (imported.ok) throw new Error(`import accepted ${repo}`);
      refusedAtRepo(imported.issues);
      expect(JSON.stringify(imported.issues)).not.toContain(repo);
      expect(store.apply({ dropZones: [zone()] }, { via: 'ctl', principal: token }).ok).toBe(true);
      const patched = store.apply(
        mergeConfigPatch(store.document(), { dropZones: [{ id: 'main', repo }] }),
        { via: 'ctl', principal: token },
      );
      if (patched.ok) throw new Error(`PATCH accepted ${repo}`);
      refusedAtRepo(patched.issues);
      expect(JSON.stringify(patched.issues)).not.toContain(repo);
    }
    for (const repo of ['acme/widgets', 'acme/wid.gets-2']) {
      const w = world({ dropZones: [zone('main', { repo })] });
      expect(w.open().current().dropZones[0]?.repo).toBe(repo);
    }
  });

  test('db mode whose current revision is missing or dangling stops the server rather than starting empty', () => {
    for (const damage of [
      "DELETE FROM settings WHERE key = 'config.current'",
      "UPDATE settings SET value_json = '99' WHERE key = 'config.current'",
    ]) {
      const w = world();
      const store = w.open();
      store.apply({ dropZones: [zone()] }, { via: 'ctl', principal: token });
      w.db.exec(damage);
      expect(() => w.open()).toThrow(
        /config mode is db, but the current revision is missing: restore the data directory/,
      );
      expect(revCount(w.db)).toBe(2);
    }
  });

  test('file mode with its file gone stops the server rather than starting empty', () => {
    const w = world({ dropZones: [zone()] });
    w.open();
    rmSync(w.file);
    expect(() => w.open({ boot: loadBoot(env, undefined) })).toThrow(
      /config mode is file, but .*jumpmaster\.config\.json does not exist/,
    );
  });
});

describe('file mode', () => {
  test('in file mode a UI or ctl apply is refused with the reload-or-adopt message and nothing changes', () => {
    const w = world({ dropZones: [zone()] });
    const store = w.open();
    for (const [via, principal] of [
      ['ui', session],
      ['ctl', token],
    ] as const) {
      const r = store.apply({ pollSeconds: 5 }, { via, principal, expectRevision: 1 });
      expect(r).toEqual({
        ok: false,
        issues: [
          {
            path: '',
            message: `config is managed by the file at ${w.file}: edit it and run \`jumpmaster ctl config reload\`, or adopt it into the UI`,
          },
        ],
      });
    }
    expect(store.revision()).toBe(1);
    expect(store.current().pollSeconds).toBe(60);
  });

  test('reload records a revision only when the file hash changed and keeps the old config when the new file is invalid', () => {
    const w = world({ dropZones: [zone()] });
    const store = w.open();
    // Same content, different bytes: no revision.
    writeFileSync(w.file, JSON.stringify({ dropZones: [zone()], dataDir: './data' }, null, 4));
    expect(store.reload()).toEqual({ ok: true, revision: 1, changed: [], restartNeeded: [] });
    writeConfig(w.file, { pollSeconds: 15, dropZones: [zone()] });
    expect(store.reload()).toEqual({
      ok: true,
      revision: 2,
      changed: ['pollSeconds'],
      restartNeeded: [],
    });
    expect(store.current().pollSeconds).toBe(15);
    // An invalid file: the old config stays, and the status says why.
    writeConfig(w.file, { pollSeconds: -1, dropZones: [zone()] });
    const bad = store.reload();
    expect(bad.ok).toBe(false);
    expect(store.revision()).toBe(2);
    expect(store.current().pollSeconds).toBe(15);
    expect(store.status().fileProblem).toEqual([expect.objectContaining({ path: 'pollSeconds' })]);
    writeFileSync(w.file, '{ not json');
    expect(store.reload().ok).toBe(false);
    expect(store.status().fileProblem?.[0]?.message).toMatch(/not JSON/);
    writeConfig(w.file, { pollSeconds: 15, dropZones: [zone()] });
    expect(store.reload().ok).toBe(true);
    expect(store.status().fileProblem).toBeUndefined();
  });

  test('a reload that changes a boot setting lists it as needing a restart', () => {
    const w = world({ dropZones: [zone()] });
    const store = w.open();
    writeFileSync(
      w.file,
      JSON.stringify({ dataDir: './data', listen: { port: 9000 }, dropZones: [zone()] }),
    );
    const r = store.reload();
    expect(r).toEqual({ ok: true, revision: 1, changed: [], restartNeeded: ['listen'] });
    expect(store.status().restartPending).toEqual(['listen']);
    // The running listen setting is unchanged until the restart.
    expect(store.current().listen.port).toBe(7420);
  });

  test('adopt switches to db mode and records via adopt, and a later reload is a no-op the doctor reports', () => {
    const w = world({ dropZones: [zone()] });
    const store = w.open();
    expect(store.adopt({ principal: session })).toEqual({
      ok: true,
      revision: 2,
      changed: [],
      restartNeeded: [],
    });
    expect(store.mode()).toBe('db');
    expect(revVia(w.db)).toEqual(['file', 'adopt']);
    expect(store.adopt({ principal: session }).ok).toBe(false);
    writeConfig(w.file, { pollSeconds: 9, dropZones: [zone()] });
    expect(store.reload()).toEqual({ ok: true, revision: 2, changed: [], restartNeeded: [] });
    expect(store.current().pollSeconds).toBe(60);
    expect(store.status().fileIgnored).toBe(`config file ignored: adopted on ${t0.toISOString()}`);
    // At the next start the file is still ignored, loudly.
    const next = w.open();
    expect(next.mode()).toBe('db');
    expect(next.current().pollSeconds).toBe(60);
    expect(w.logs).toContain(`config file ignored: adopted on ${t0.toISOString()}`);
    // A UI apply now works.
    expect(
      next.apply({ pollSeconds: 5, dropZones: [zone()] }, { via: 'ui', principal: session }).ok,
    ).toBe(true);
  });

  test('adopt takes the file as it is now, and refuses an invalid one', () => {
    const w = world({ dropZones: [zone()] });
    const store = w.open();
    writeConfig(w.file, { pollSeconds: 12, dropZones: [zone()] });
    expect(store.adopt({ principal: token }).ok).toBe(true);
    expect(revVia(w.db)).toEqual(['file', 'file', 'adopt']);
    expect(store.current().pollSeconds).toBe(12);

    const v = world({ dropZones: [zone()] });
    const s2 = v.open();
    writeConfig(v.file, { pollSeconds: -1, dropZones: [zone()] });
    expect(s2.adopt({ principal: token }).ok).toBe(false);
    expect(s2.mode()).toBe('file');
  });
});

describe('back to file mode and export', () => {
  test('mode file needs the Bearer token, refuses when the file differs from the export, and switches back when it matches', () => {
    const w = world({ dropZones: [zone()] });
    const store = w.open();
    store.adopt({ principal: token });
    store.apply({ pollSeconds: 7, dropZones: [zone()] }, { via: 'ctl', principal: token });
    expect(store.toFileMode({ principal: session })).toEqual({
      ok: false,
      issues: [{ path: '', message: 'this needs the operator token: run it with jumpmaster ctl' }],
    });
    expect(store.toFileMode({ principal: token })).toEqual({
      ok: false,
      issues: [
        {
          path: '',
          message:
            'the file differs from the current config: write `ctl config export` to it first',
        },
      ],
    });
    expect(store.mode()).toBe('db');
    writeFileSync(w.file, store.exportJson());
    const r = store.toFileMode({ principal: token });
    expect(r).toEqual({ ok: true, revision: 4, changed: [], restartNeeded: [] });
    expect(store.mode()).toBe('file');
    expect(revVia(w.db)).toEqual(['file', 'adopt', 'ctl', 'ctl']);
    const last = w.db
      .prepare('SELECT note FROM config_revisions ORDER BY id DESC LIMIT 1')
      .get() as { note: string };
    expect(last.note).toBe('to file mode');
    // The file is the truth again, and the next start agrees without a new revision.
    expect(store.apply({ pollSeconds: 1 }, { via: 'ctl', principal: token }).ok).toBe(false);
    const next = w.open();
    expect(next.mode()).toBe('file');
    expect(next.current().pollSeconds).toBe(7);
    expect(revCount(w.db)).toBe(4);
  });

  test('mode file without a file says so', () => {
    const w = world();
    const store = w.open();
    expect(store.toFileMode({ principal: token })).toEqual({
      ok: false,
      issues: [
        {
          path: '',
          message: `there is no config file at ${w.file}: write \`ctl config export\` to it first`,
        },
      ],
    });
  });

  test('exportJson is byte-stable and equals the current config with boot settings and without secrets, and re-imports unchanged', () => {
    const w = world();
    const store = w.open();
    store.apply(
      { dropZones: [zone('b'), zone('a')], pollSeconds: 30, mcp: { enabled: false } },
      { via: 'ctl', principal: token },
    );
    const out = store.exportJson();
    expect(out).toBe(store.exportJson());
    expect(out.endsWith('}\n')).toBe(true);
    expect(out).not.toContain('\r');
    const parsed = JSON.parse(out) as Record<string, unknown>;
    expect(out).toBe(canonicalJson(parsed));
    expect(parsed.listen).toEqual({
      host: '127.0.0.1',
      port: 7420,
      allowedHosts: ['127.0.0.1:7420', 'localhost:7420'],
    });
    expect(parsed.dataDir).toBe('./data');
    expect(parsed.pollSeconds).toBe(30);
    for (const s of secretList(store.current().secrets)) expect(out).not.toContain(s);
    // Re-importing the export (boot settings included, unchanged) is no change at all.
    const r = store.importDoc(parsed, { via: 'import', principal: token });
    expect(r).toEqual({ ok: true, revision: 2, changed: [], restartNeeded: [] });
    // A changed boot setting in an import is refused at its path.
    const moved = store.importDoc(
      { ...parsed, listen: { host: '0.0.0.0', port: 7420 } },
      { via: 'import', principal: token },
    );
    expect(moved).toEqual({
      ok: false,
      issues: [
        { path: 'listen', message: 'set in the config file or the environment; restart to change' },
      ],
    });
  });
});

describe('apply', () => {
  test('apply validates with the editable schema and returns issues by path, applying nothing on failure', () => {
    const w = world();
    const store = w.open();
    const seen: number[] = [];
    store.subscribe((_c, rev) => seen.push(rev));
    const r = store.apply(
      { dropZones: [zone('a'), zone('b', { repo: 'bad' })] },
      { via: 'ui', principal: session },
    );
    expect(r).toEqual({
      ok: false,
      issues: [expect.objectContaining({ path: 'dropZones.1.repo' })],
    });
    expect(store.revision()).toBe(1);
    expect(store.current().dropZones).toEqual([]);
    expect(revCount(w.db)).toBe(1);
    expect(seen).toEqual([]);
    // A rule that needs a credential is no apply-time issue (Task 4): the zone is stored, and its
    // problem is a dispatch refusal.
    const starter = store.apply(
      { dropZones: [zone('a', { identity: 'starter' })] },
      { via: 'ctl', principal: token },
    );
    expect(starter).toMatchObject({ ok: true, revision: 2 });
    expect(store.problems().map((p) => [p.zoneId, p.kind, p.credential])).toEqual([
      ['a', 'kind', 'githubAuthorToken'],
    ]);
  });

  test('a two-bot zone can be added before its reviewer token exists: the problem waits, the apply does not', () => {
    const { JM_GITHUB_REVIEWER_TOKEN: _r, ...noReviewer } = env;
    const w = world();
    const store = w.open({ env: noReviewer });
    expect(store.apply({ dropZones: [zone('a')] }, { via: 'ctl', principal: token }).ok).toBe(true);
    expect(store.problems()).toEqual([
      expect.objectContaining({ zoneId: 'a', kind: 'missing', credential: 'githubReviewerToken' }),
    ]);
    expect(store.current().secrets.githubReviewerToken).toBeUndefined();
  });

  test('apply with a stale expectRevision returns a conflict and changes nothing', () => {
    const w = world();
    const store = w.open();
    expect(
      store.apply({ pollSeconds: 10 }, { via: 'ui', principal: session, expectRevision: 1 }),
    ).toMatchObject({ ok: true, revision: 2 });
    expect(
      store.apply({ pollSeconds: 20 }, { via: 'ui', principal: session, expectRevision: 1 }),
    ).toEqual({ ok: false, conflict: { expected: 1, actual: 2 } });
    expect(store.current().pollSeconds).toBe(10);
    expect(revCount(w.db)).toBe(2);
  });

  test('apply is atomic: the revision row and config.current change together or not at all', () => {
    const w = world();
    const store = w.open();
    // The pointer write fails after the revision row is in: both roll back.
    w.db.exec(`CREATE TRIGGER fail_pointer BEFORE UPDATE ON settings
      WHEN NEW.key = 'config.current' BEGIN SELECT RAISE(ABORT, 'disk full'); END;`);
    expect(() => store.apply({ pollSeconds: 10 }, { via: 'ctl', principal: token })).toThrow(
      /disk full/,
    );
    expect(revCount(w.db)).toBe(1);
    expect(getSetting(w.db, 'config.current')).toBe(1);
    expect(store.revision()).toBe(1);
    expect(store.current().pollSeconds).toBe(60);
    w.db.exec('DROP TRIGGER fail_pointer');
    expect(store.apply({ pollSeconds: 10 }, { via: 'ctl', principal: token })).toMatchObject({
      ok: true,
      revision: 2,
    });
  });

  test('a document identical to the current one records nothing', () => {
    const w = world();
    const store = w.open();
    store.apply({ pollSeconds: 10 }, { via: 'ctl', principal: token });
    expect(store.apply({ pollSeconds: 10 }, { via: 'ctl', principal: token })).toEqual({
      ok: true,
      revision: 2,
      changed: [],
      restartNeeded: [],
    });
    expect(revCount(w.db)).toBe(2);
  });

  test('subscribers see the whole new config after it is stored, with its changes', () => {
    const w = world();
    const store = w.open();
    const seen: { rev: number; poll: number; stored: unknown; paths: string[] }[] = [];
    const off = store.subscribe((c, rev, changes) =>
      seen.push({
        rev,
        poll: c.pollSeconds,
        stored: getSetting(w.db, 'config.current'),
        paths: changes.map((x) => x.path),
      }),
    );
    store.subscribe(() => {
      throw new Error('a broken subscriber');
    });
    store.apply({ pollSeconds: 10 }, { via: 'ctl', principal: token });
    off();
    store.apply({ pollSeconds: 11 }, { via: 'ctl', principal: token });
    expect(seen).toEqual([{ rev: 2, poll: 10, stored: 2, paths: ['pollSeconds'] }]);
    expect(w.logs.some((l) => /subscriber failed: a broken subscriber/.test(l))).toBe(true);
  });

  test('a new zone gets its mode row on apply', () => {
    const w = world();
    const store = w.open();
    store.apply(
      { dropZones: [zone('a'), zone('b', { mode: 'observe' })] },
      { via: 'ctl', principal: token },
    );
    expect(getZoneMode(w.db, 'a', 'paused')).toBe('active');
    expect(getZoneMode(w.db, 'b', 'paused')).toBe('observe');
    // A config edit never flips a zone's stored mode.
    store.apply(
      { dropZones: [zone('a', { mode: 'paused' }), zone('b')] },
      { via: 'ctl', principal: token },
    );
    expect(getZoneMode(w.db, 'a', 'observe')).toBe('active');
  });

  test('a change to mcp.enabled is accepted, listed in restartNeeded and sets restart_pending', () => {
    const w = world();
    const store = w.open();
    const r = store.apply({ mcp: { enabled: true } }, { via: 'ctl', principal: token });
    expect(r).toEqual({
      ok: true,
      revision: 2,
      changed: ['mcp'],
      restartNeeded: ['mcp.enabled'],
      guarded: ['mcp.enabled'],
    });
    expect(getSetting(w.db, 'config.restart_pending')).toEqual(['mcp.enabled']);
    expect(store.status().restartPending).toEqual(['mcp.enabled']);
    // Another change leaves it pending; turning it back clears it.
    store.apply({ mcp: { enabled: true }, pollSeconds: 5 }, { via: 'ctl', principal: token });
    expect(store.status().restartPending).toEqual(['mcp.enabled']);
    store.apply({ mcp: { enabled: false } }, { via: 'ctl', principal: token });
    expect(store.status().restartPending).toEqual([]);
    expect(getSetting(w.db, 'config.restart_pending')).toBeUndefined();
    // Set again, then the next start runs with it: nothing pending.
    store.apply({ mcp: { enabled: true } }, { via: 'ctl', principal: token });
    expect(w.open().status().restartPending).toEqual([]);
    expect(getSetting(w.db, 'config.restart_pending')).toBeUndefined();
  });

  test('RESTART_PATHS names exactly the MCP route settings, and nothing else waits for a restart', () => {
    expect([...RESTART_PATHS]).toEqual(['mcp.enabled', 'mcp.maxBodyBytes']);
    const w = world();
    const store = w.open();
    const r = store.apply(
      {
        pollSeconds: 5,
        usage: { throttleUtilization: 0.5 },
        claude: { plan: 'max' },
        requireSignedImages: false,
        mcp: { writesPerHour: 1, maxBodyBytes: 1024 },
        dropZones: [zone()],
      },
      { via: 'ctl', principal: token },
    );
    expect(r).toMatchObject({ ok: true, restartNeeded: ['mcp.maxBodyBytes'] });
  });

  test('an apply that carries listen or dataDir is refused at that path', () => {
    const w = world();
    const store = w.open();
    expect(
      store.apply({ listen: { port: 1 }, dataDir: '/x' }, { via: 'ctl', principal: token }),
    ).toEqual({
      ok: false,
      issues: [
        { path: 'listen', message: 'set in the config file or the environment; restart to change' },
        {
          path: 'dataDir',
          message: 'set in the config file or the environment; restart to change',
        },
      ],
    });
  });

  test('a revision note over 500 characters is refused and a stored note is kept as data', () => {
    const w = world();
    const store = w.open();
    expect(
      store.apply({ pollSeconds: 5 }, { via: 'ctl', principal: token, note: 'x'.repeat(501) }),
    ).toEqual({
      ok: false,
      issues: [{ path: 'note', message: 'a note is at most 500 characters' }],
    });
    store.apply({ pollSeconds: 5 }, { via: 'ctl', principal: token, note: '<script>x</script>' });
    expect(store.revisions(10)[0]?.note).toBe('<script>x</script>');
  });
});

describe('unknown keys', () => {
  test('an apply carrying an unknown key is refused at its path: nothing is stored without effect', () => {
    const w = world();
    const store = w.open();
    expect(store.apply({ pollseconds: 10 }, { via: 'ctl', principal: token })).toEqual({
      ok: false,
      issues: [{ path: 'pollseconds', message: 'unknown key: it would have no effect' }],
    });
    expect(revCount(w.db)).toBe(1);
  });

  test('a file with an unknown key still runs in file mode, as in M4, but adopting it names the key', () => {
    const w = world({ dropZones: [zone('main', { readylabel: 'x' })] });
    const store = w.open();
    expect(store.mode()).toBe('file');
    const r = store.adopt({ principal: token });
    expect(r).toEqual({
      ok: false,
      issues: [{ path: 'dropZones.0.readylabel', message: 'unknown key: it would have no effect' }],
    });
    expect(store.mode()).toBe('file');
    expect(revVia(w.db)).toEqual(['file']);
  });
});

describe('seams for Tasks 3 and 4', () => {
  test('validateOnly judges a document as apply would and changes nothing', () => {
    const w = world();
    const store = w.open();
    const ok = store.validateOnly({ dropZones: [zone('a')] });
    expect(ok.ok).toBe(true);
    if (ok.ok) expect(ok.config.dropZones.map((z) => z.id)).toEqual(['a']);
    expect(store.validateOnly({ pollseconds: 9 })).toEqual({
      ok: false,
      issues: [{ path: 'pollseconds', message: 'unknown key: it would have no effect' }],
    });
    expect(store.revision()).toBe(1);
    expect(store.current().dropZones).toEqual([]);
  });

  test('refreshSecrets swaps in re-read secrets with no new revision, tells subscribers, and keeps the old ones on failure', () => {
    const w = world();
    let author = 'author-before-0001';
    let fail = false;
    const secrets = () => {
      if (fail) throw new Error('JM_GITHUB_AUTHOR_TOKEN_FILE is unreadable');
      return {
        claudeToken: 'claude-x-0001',
        githubAuthorToken: author,
        githubReviewerToken: 'reviewer-x-0001',
        joinToken: 'join-x-0001',
        operatorToken: 'o'.repeat(32),
      };
    };
    const store = w.open({ secretsFor: secrets });
    const seen: { rev: number; author: string; changes: number }[] = [];
    store.subscribe((c, rev, changes) =>
      seen.push({ rev, author: c.secrets.githubAuthorToken, changes: changes.length }),
    );
    author = 'author-after-0002';
    expect(store.refreshSecrets()).toEqual({
      ok: true,
      revision: 1,
      changed: [],
      restartNeeded: [],
    });
    expect(store.current().secrets.githubAuthorToken).toBe('author-after-0002');
    expect(seen).toEqual([{ rev: 1, author: 'author-after-0002', changes: 0 }]);
    expect(revCount(w.db)).toBe(1);
    fail = true;
    expect(store.refreshSecrets()).toEqual({
      ok: false,
      issues: [{ path: '', message: 'JM_GITHUB_AUTHOR_TOKEN_FILE is unreadable' }],
    });
    expect(store.current().secrets.githubAuthorToken).toBe('author-after-0002');
    expect(seen).toHaveLength(1);
  });
});

describe('history', () => {
  test('rollback creates a new revision with the old content and never deletes history', () => {
    const w = world();
    const store = w.open();
    store.apply({ pollSeconds: 10 }, { via: 'ctl', principal: token });
    store.apply({ pollSeconds: 20, dropZones: [zone()] }, { via: 'ui', principal: token });
    w.clock.now = plus(t0, 60_000);
    // Removing the zone needs it drained in observe (Task 3).
    setZoneMode(w.db, 'main', 'observe', t0);
    const r = store.rollback(2, { principal: token });
    expect(r).toEqual({
      ok: true,
      revision: 4,
      changed: ['dropZones[main]', 'pollSeconds'],
      restartNeeded: [],
    });
    expect(store.current().pollSeconds).toBe(10);
    expect(store.current().dropZones).toEqual([]);
    expect(revVia(w.db)).toEqual(['setup', 'ctl', 'ui', 'rollback']);
    const list = store.revisions(10);
    expect(list.map((x) => x.id)).toEqual([4, 3, 2, 1]);
    expect(list[0]).toMatchObject({ parentId: 3, via: 'rollback', note: 'rollback to 2' });
    expect(list[0]?.changes.map((c) => c.path)).toEqual(['dropZones[main]', 'pollSeconds']);
    expect(store.rollback(99, { principal: token })).toEqual({
      ok: false,
      issues: [{ path: 'id', message: 'no revision 99' }],
    });
  });

  test('diff matches zones by id and contains no secret value', () => {
    const w = world();
    const store = w.open();
    store.apply({ dropZones: [zone('a'), zone('b')] }, { via: 'ctl', principal: token });
    store.apply(
      { dropZones: [zone('b', { readyLabel: 'go' }), zone('a')] },
      { via: 'ctl', principal: token },
    );
    const [latest] = store.revisions(1);
    expect(latest?.changes).toEqual([
      { path: 'dropZones[b].readyLabel', from: undefined, to: 'go' },
    ]);
    const everything = JSON.stringify([
      store.revisions(10),
      store.exportJson(),
      w.db.prepare('SELECT * FROM config_revisions').all(),
      w.db.prepare('SELECT * FROM settings').all(),
    ]);
    for (const s of secretList(store.current().secrets)) expect(everything).not.toContain(s);
  });
});

describe('boot settings', () => {
  test('the boot values come from the file when it exists, else from the environment', () => {
    const d = dir();
    const file = join(d, 'jumpmaster.config.json');
    writeFileSync(
      file,
      JSON.stringify({ dataDir: '/srv/jm', listen: { host: '0.0.0.0', port: 7500 } }),
    );
    const fromFile: BootConfig = loadBoot({ JM_LISTEN_PORT: '9999', JM_DATA_DIR: '/x' }, file);
    expect(fromFile.listen).toEqual({
      host: '0.0.0.0',
      port: 7500,
      allowedHosts: ['127.0.0.1:7500', 'localhost:7500'],
      tlsTerminated: false,
    });
    expect(fromFile.dataDir).toBe('/srv/jm');
    expect(fromFile.source).toEqual({ listen: 'file', dataDir: 'file' });

    const fromEnv = loadBoot(
      {
        JM_LISTEN_HOST: '0.0.0.0',
        JM_LISTEN_PORT: '8000',
        JM_ALLOWED_HOSTS: 'jm.example:8000, localhost:8000',
        JM_DATA_DIR: '/data',
        JM_TLS_TERMINATED: '1',
        JM_SECRETS_DIR: '/secrets',
      },
      join(d, 'missing.json'),
    );
    expect(fromEnv.listen).toEqual({
      host: '0.0.0.0',
      port: 8000,
      allowedHosts: ['jm.example:8000', 'localhost:8000'],
      tlsTerminated: true,
    });
    expect(fromEnv.dataDir).toBe('/data');
    expect(fromEnv.secretsDir).toBe('/secrets');
    expect(fromEnv.source).toEqual({ listen: 'env', dataDir: 'env' });

    const defaults = loadBoot({}, undefined);
    expect(defaults.listen).toEqual({
      host: '127.0.0.1',
      port: 7420,
      allowedHosts: ['127.0.0.1:7420', 'localhost:7420'],
      tlsTerminated: false,
    });
    expect(defaults.dataDir).toBe('./data');
    // The environment's TLS and secrets settings apply in file mode too.
    expect(loadBoot({ JM_TLS_TERMINATED: '1', JM_SECRETS_DIR: '/s' }, file)).toMatchObject({
      listen: { tlsTerminated: true },
      secretsDir: '/s',
    });
    expect(() => loadBoot({ JM_LISTEN_PORT: 'eighty' }, undefined)).toThrow(/JM_LISTEN_PORT/);
  });

  test('an M4 install upgrades with zero steps: its file means file mode and the same config', () => {
    const w = world({
      listen: { host: '0.0.0.0', port: 7420 },
      pollSeconds: 45,
      requireSignedImages: false,
      dropZones: [zone('main', { identity: 'two-bot', readyLabel: 'go' })],
    });
    const store = w.open();
    expect(store.status()).toMatchObject({ mode: 'file', filePath: w.file, revision: 1 });
    // What the M4 loader made of the same file and environment, plus the one new boot field.
    const m4 = loadConfig(w.file, env, { imageLockPath: noLock });
    expect(store.current()).toEqual({ ...m4, listen: { ...m4.listen, tlsTerminated: false } });
    expect(readFileSync(w.file, 'utf8')).toContain('"pollSeconds":45');
  });
});

describe('prototype keys', () => {
  const probes = [
    '{"__proto__":{"pollSeconds":86400}}',
    `{"__proto__":{"dropZones":[${JSON.stringify(zone('phantom'))}]}}`,
  ];

  test("the review's probes are refused, directly and through a merge patch, and leave nothing behind", () => {
    const w = world();
    const store = w.open();
    for (const probe of probes) {
      for (const doc of [JSON.parse(probe), mergePatch(store.document(), JSON.parse(probe))]) {
        const r = store.apply(doc, { via: 'ctl', principal: token });
        expect(r).toEqual({
          ok: false,
          issues: [
            { path: '__proto__', message: 'a key named __proto__ is not allowed in the config' },
          ],
        });
      }
    }
    expect(store.revision()).toBe(1);
    expect(store.current().pollSeconds).toBe(60);
    expect(store.current().dropZones).toEqual([]);
    // Nested, and the other two names.
    for (const [doc, path] of [
      [JSON.parse('{"usage":{"__proto__":{"stopOnOverage":false}}}'), 'usage.__proto__'],
      [{ dropZones: [{ ...zone(), constructor: { x: 1 } }] }, 'dropZones.0.constructor'],
      [{ claude: { prototype: 1 } }, 'claude.prototype'],
    ] as const) {
      const r = store.apply(doc, { via: 'ctl', principal: token });
      expect(r.ok).toBe(false);
      if (!r.ok && 'issues' in r) expect(r.issues[0]?.path).toBe(path);
    }
    // The prototype of plain objects is untouched.
    expect(({} as Record<string, unknown>).pollSeconds).toBeUndefined();
  });

  test('a merge patch never sets a prototype: the key stays an own property for validation to refuse', () => {
    const merged = mergePatch(
      { a: 1 },
      JSON.parse('{"__proto__":{"pollSeconds":86400}}'),
    ) as Record<string, unknown>;
    expect(Object.getPrototypeOf(merged)).toBe(Object.prototype);
    expect(merged.pollSeconds).toBeUndefined();
    expect(Object.hasOwn(merged, '__proto__')).toBe(true);
  });

  test('invariant: after any apply, current() is a fresh parse of the stored canonical document', () => {
    const w = world();
    const store = w.open();
    const docs: unknown[] = [
      { pollSeconds: 30, dropZones: [zone('a'), zone('b', { readyLabel: 'go' })] },
      { usage: { throttleUtilization: 0.5 }, mcp: { enabled: true } },
      ...probes.map((p) => JSON.parse(p)),
      // As PATCH builds it: the probe merged into the current document, beside a real change (an
      // unchanged document is a no-op before validation).
      ...probes.map(
        (p, i) => () =>
          mergePatch(
            store.document(),
            JSON.parse(`${p.slice(0, -1)},"usage":{"throttleUtilization":0.${6 + i}}}`),
          ),
      ),
      { dropZones: [zone('c', { egress: { mode: 'monitor', allow: ['x.example.com'] } })] },
    ];
    for (const d of docs) {
      store.apply(typeof d === 'function' ? d() : d, { via: 'ctl', principal: token });
      const row = w.db
        .prepare('SELECT config_json AS j FROM config_revisions WHERE id = ?')
        .get(store.revision()) as { j: string };
      const fresh = parseEditable(JSON.parse(row.j), { imageLockPath: noLock });
      expect(fresh.ok).toBe(true);
      if (!fresh.ok) continue;
      const { listen, dataDir, secrets, ...editable } = store.current();
      expect(editable).toEqual(fresh.config);
      expect(row.j).toBe(canonicalJson(store.document()));
    }
  });
});

describe('pollSeconds out of range in an M4 file', () => {
  test('the file still starts, clamped and warned; a write with the same value is refused', () => {
    const w = world({ pollSeconds: 1, dropZones: [zone()] });
    const store = w.open();
    expect(store.current().pollSeconds).toBe(5);
    const warning = 'pollSeconds 1 is outside 5..86400: running with 5; set it in range';
    expect(w.logs).toContain(`config: ${warning}`);
    expect(store.status().warnings).toEqual([warning]);
    // A reload of a file with the value in range clears it.
    writeConfig(w.file, { pollSeconds: 100000, dropZones: [zone()] });
    expect(store.reload().ok).toBe(true);
    expect(store.current().pollSeconds).toBe(86400);
    writeConfig(w.file, { pollSeconds: 30, dropZones: [zone()] });
    store.reload();
    expect(store.status().warnings).toBeUndefined();
    // Writes stay strict: adopting the out-of-range file names the value.
    writeConfig(w.file, { pollSeconds: 2.5, dropZones: [zone()] });
    expect(store.adopt({ principal: token }).ok).toBe(false);
    expect(store.mode()).toBe('file');
  });
});

describe('guarded paths and confirmation (Task 3)', () => {
  const sessionB: Principal = { kind: 'operator', via: 'session', sessionId: 'other', sudo: true };
  const enforced = (extra: Record<string, unknown> = {}) =>
    zone('main', { egress: { mode: 'enforce', allow: [] }, ...extra });
  /** A db-mode store with zone main, put there by the token. */
  function seeded() {
    const w = world();
    const store = w.open();
    expect(store.apply({ dropZones: [enforced()] }, { via: 'ctl', principal: token }).ok).toBe(
      true,
    );
    return { w, store };
  }
  const weakened = () => ({ dropZones: [enforced({ ciRequired: false })] });
  const needs = (r: ReturnType<ConfigStore['apply']>) => {
    if (r.ok || !('needsConfirmation' in r))
      throw new Error(`expected needsConfirmation: ${JSON.stringify(r)}`);
    return r.needsConfirmation;
  };
  const confirmFor = (store: ConfigStore, pendingId: string, sessionId = 'h') => {
    const p = store.confirmations.pending(pendingId, sessionId);
    if (!p) throw new Error('no pending');
    return { pending: p, token: store.confirmations.mintConfirmation(p, sessionId) };
  };

  test('a session cannot change a guarded path without the confirmation page, and the token can', () => {
    const { store } = seeded();
    const r = store.apply(weakened(), { via: 'ui', principal: session, expectRevision: 2 });
    expect(needs(r).guarded).toEqual([
      {
        path: 'dropZones[main].ciRequired',
        consequence: 'Agent PRs in main will merge without CI',
      },
    ]);
    expect(store.revision()).toBe(2);
    expect(store.current().dropZones[0]?.ciRequired).toBe(true);
    const t = store.apply(weakened(), { via: 'ctl', principal: token, expectRevision: 2 });
    expect(t).toMatchObject({ ok: true, revision: 3, guarded: ['dropZones[main].ciRequired'] });
    // A change that weakens nothing goes straight through from a session.
    const plain = store.apply(
      { dropZones: [enforced({ ciRequired: false, maxTurns: 9 })] },
      { via: 'ui', principal: session },
    );
    expect(plain).toEqual({
      ok: true,
      revision: 4,
      changed: ['dropZones[main].maxTurns'],
      restartNeeded: [],
    });
  });

  test('a minted confirmation applies the pending change once; a replay is refused as used', () => {
    const { store } = seeded();
    const { pendingId } = needs(store.apply(weakened(), { via: 'ui', principal: session }));
    const { pending, token: t } = confirmFor(store, pendingId);
    const meta = {
      ...pending.meta,
      expectRevision: pending.expectRevision,
      confirmation: { pendingId, token: t },
    };
    const ok = store.apply(pending.patch, meta);
    expect(ok).toMatchObject({ ok: true, revision: 3, guarded: ['dropZones[main].ciRequired'] });
    expect(store.current().dropZones[0]?.ciRequired).toBe(false);
    expect(store.apply(pending.patch, meta)).toEqual({ ok: false, confirmation: 'used' });
  });

  test('a made-up token, another session, a changed set and a stale revision are each refused', () => {
    const { store } = seeded();
    const { pendingId } = needs(store.apply(weakened(), { via: 'ui', principal: session }));
    const { pending, token: t } = confirmFor(store, pendingId);
    const meta = (over: Record<string, unknown> = {}) => ({
      ...pending.meta,
      expectRevision: pending.expectRevision,
      confirmation: { pendingId, token: t },
      ...over,
    });
    expect(
      store.apply(pending.patch, meta({ confirmation: { pendingId, token: 'x'.repeat(43) } })),
    ).toEqual({
      ok: false,
      confirmation: 'unknown',
    });
    expect(store.apply(pending.patch, meta({ principal: sessionB }))).toEqual({
      ok: false,
      confirmation: 'session',
    });
    // The same confirmation offered for a different change set.
    const swapped = { dropZones: [enforced({ ciRequired: false, gateCi: false })] };
    expect(store.apply(swapped, meta())).toEqual({ ok: false, confirmation: 'changed' });
    expect(store.revision()).toBe(2);
    // Another apply moves the revision: the confirmation was for revision 2.
    store.apply({ dropZones: [enforced()], pollSeconds: 30 }, { via: 'ctl', principal: token });
    expect(store.apply(pending.patch, meta())).toEqual({ ok: false, confirmation: 'stale' });
    expect(store.current().dropZones[0]?.ciRequired).toBe(true);
  });

  test('an expired confirmation and an expired pending change are refused', () => {
    const { w, store } = seeded();
    const { pendingId } = needs(store.apply(weakened(), { via: 'ui', principal: session }));
    const { pending, token: t } = confirmFor(store, pendingId);
    w.clock.now = plus(t0, 5 * 60_000);
    const meta = { ...pending.meta, expectRevision: 2, confirmation: { pendingId, token: t } };
    expect(store.apply(pending.patch, meta)).toEqual({ ok: false, confirmation: 'expired' });
    w.clock.now = plus(t0, 10 * 60_000);
    expect(store.confirmations.pending(pendingId, 'h')).toBeUndefined();
  });

  test('requireSignedImages weakening and a zone image, on an existing or an added zone, are refused from a session with or without a confirmation', () => {
    const w = world();
    const store = w.open();
    store.apply(
      {
        requireSignedImages: true,
        dropZones: [enforced({ image: `jm-trooper@sha256:${'a'.repeat(64)}` })],
      },
      { via: 'ctl', principal: token },
    );
    const forbidden = [
      [
        { dropZones: [enforced({ image: `jm-trooper@sha256:${'a'.repeat(64)}` })] },
        ['requireSignedImages', 'dropZones[main].requireSignedImages'],
      ],
      [
        {
          requireSignedImages: true,
          dropZones: [enforced({ image: `other@sha256:${'b'.repeat(64)}` })],
        },
        ['dropZones[main].image'],
      ],
      [
        {
          requireSignedImages: true,
          dropZones: [
            enforced({ image: `jm-trooper@sha256:${'a'.repeat(64)}` }),
            zone('new', {
              image: `x@sha256:${'c'.repeat(64)}`,
              egress: { mode: 'monitor', allow: [] },
            }),
          ],
        },
        ['dropZones[new].image'],
      ],
    ] as const;
    for (const [next, paths] of forbidden) {
      expect(store.apply(next, { via: 'ui', principal: session })).toEqual({
        ok: false,
        sessionForbidden: paths,
      });
      // A confirmation from another pending change does not open it.
      const { pendingId } = needs(
        store.apply(
          {
            requireSignedImages: true,
            dropZones: [
              enforced({ image: `jm-trooper@sha256:${'a'.repeat(64)}`, ciRequired: false }),
            ],
          },
          { via: 'ui', principal: session },
        ),
      );
      const { token: t } = confirmFor(store, pendingId);
      expect(
        store.apply(next, { via: 'ui', principal: session, confirmation: { pendingId, token: t } }),
      ).toEqual({ ok: false, sessionForbidden: paths });
    }
    expect(store.revision()).toBe(2);
    // The token may.
    expect(store.apply(forbidden[1][0], { via: 'ctl', principal: token }).ok).toBe(true);
  });

  test('repo on an existing zone is refused for every principal with the remove-and-re-add message', () => {
    const { store } = seeded();
    for (const principal of [token, session]) {
      expect(
        store.apply(
          { dropZones: [enforced({ repo: 'octo/elsewhere' })] },
          { via: 'ctl', principal },
        ),
      ).toEqual({
        ok: false,
        issues: [
          {
            path: 'dropZones[main].repo',
            message: "the repository of a zone can't change: remove the zone and add a new one",
          },
        ],
      });
    }
  });

  test('a rollback that weakens a guarded path needs the confirmation page, and one that sets an image is refused from a session', () => {
    const { store } = seeded();
    store.apply(weakened(), { via: 'ctl', principal: token }); // 3: ciRequired false
    store.apply({ dropZones: [enforced()] }, { via: 'ctl', principal: token }); // 4
    const r = store.rollback(3, { principal: session });
    expect(needs(r).guarded.map((g) => g.path)).toEqual(['dropZones[main].ciRequired']);
    const p = store.confirmations.pending(needs(r).pendingId, 'h');
    expect(p?.meta).toMatchObject({ via: 'rollback', note: 'rollback to 3' });
    store.apply(
      { dropZones: [enforced({ image: 'jm-trooper:other' })] },
      { via: 'ctl', principal: token },
    ); // 5
    expect(store.rollback(4, { principal: session })).toEqual({
      ok: false,
      sessionForbidden: ['dropZones[main].image'],
    });
  });
});

describe('the chat principal (crew chat)', () => {
  const chat = (sessionId?: string): Principal => ({
    kind: 'operator',
    via: 'chat',
    ...(sessionId === undefined ? {} : { sessionId }),
    sudo: false,
    chat: { threadId: 1, messageId: 2 },
  });
  function seeded() {
    const w = world();
    const store = w.open();
    expect(store.apply({ dropZones: [zone()] }, { via: 'ctl', principal: token }).ok).toBe(true);
    return { w, store };
  }
  const unprotect = { dropZones: [zone('main', { protectedPaths: ['GOAL.md'] })] };

  test('a guarded change from chat is held for the browser session it carries, as from a session', () => {
    const { store } = seeded();
    const r = store.apply(unprotect, { via: 'ui', principal: chat('h') });
    if (r.ok || !('needsConfirmation' in r)) throw new Error(JSON.stringify(r));
    expect([...new Set(r.needsConfirmation.guarded.map((g) => g.path))]).toEqual([
      'dropZones[main].protectedPaths',
    ]);
    expect(store.confirmations.pending(r.needsConfirmation.pendingId, 'h')).toBeDefined();
    expect(store.revision()).toBe(2);
  });

  test('a browser-forbidden change from chat is refused, as from a session', () => {
    const { store } = seeded();
    expect(
      store.apply(
        { dropZones: [zone('main', { image: 'jm-trooper:other' })] },
        { via: 'ui', principal: chat('h') },
      ),
    ).toEqual({ ok: false, sessionForbidden: ['dropZones[main].image'] });
  });

  test('a chat principal without a session hash cannot propose a guarded change', () => {
    const { store } = seeded();
    const r = store.apply(unprotect, { via: 'ui', principal: chat() });
    expect(r.ok).toBe(false);
    expect(r).not.toHaveProperty('needsConfirmation');
    expect(store.revision()).toBe(2);
  });
});

describe('zone removal, history and Resume (Task 3)', () => {
  const needsOf = (r: ReturnType<ConfigStore['apply']>) =>
    !r.ok && 'needsConfirmation' in r ? r.needsConfirmation.guarded : r;
  function seeded(zones = [zone('main')]) {
    const w = world();
    const store = w.open();
    expect(store.apply({ dropZones: zones }, { via: 'ctl', principal: token }).ok).toBe(true);
    upsertDropZone(w.db, {
      id: 'main',
      repo: 'octo/main',
      defaultBranch: 'main',
      configJson: '{}',
    });
    return { w, store };
  }
  const work = (db: Db, state: 'running' | 'succeeded') => {
    const wi = upsertWorkItem(db, {
      dropZoneId: 'main',
      issueNumber: 1,
      title: 't',
      body: 'b',
      author: 'a',
      priority: 0,
      isFix: false,
      issueCreatedAt: t0.toISOString(),
    });
    insertDrop(db, {
      id: `d-${state}`,
      dropZoneId: 'main',
      workItemId: wi.id,
      role: 'implement',
      state,
      createdAt: t0.toISOString(),
    });
  };
  const modeRow = (db: Db) =>
    db.prepare("SELECT mode FROM zone_controls WHERE zone_id = 'main'").get();
  const count = (db: Db, table: string) =>
    (
      db.prepare(`SELECT COUNT(*) AS c FROM ${table} WHERE drop_zone_id = 'main'`).get() as {
        c: number;
      }
    ).c;

  test('removing a zone with active work, or not in observe, is refused; a drained observe zone is removed with its mode row only', () => {
    const { w, store } = seeded();
    work(w.db, 'running');
    const refusal = {
      ok: false,
      issues: [
        {
          path: 'dropZones',
          message:
            "zone main can't be removed until it is drained: set it to observe and let its drops and forge writes finish",
        },
      ],
    };
    // Active, with a running drop.
    expect(store.apply({ dropZones: [] }, { via: 'ctl', principal: token })).toEqual(refusal);
    setZoneMode(w.db, 'main', 'observe', t0);
    expect(store.apply({ dropZones: [] }, { via: 'ctl', principal: token })).toEqual(refusal);
    w.db.prepare("UPDATE drops SET state = 'succeeded'").run();
    const r = store.apply({ dropZones: [] }, { via: 'ui', principal: session });
    expect(r).toMatchObject({ ok: true, changed: ['dropZones[main]'] });
    expect(modeRow(w.db)).toBeUndefined();
    // Its history stays.
    expect(count(w.db, 'work_items')).toBe(1);
    expect(count(w.db, 'drops')).toBe(1);
  });

  test('re-adding an id with history is refused without resume, and resumed with it', () => {
    const { w, store } = seeded();
    work(w.db, 'succeeded');
    setZoneMode(w.db, 'main', 'observe', t0);
    expect(store.apply({ dropZones: [] }, { via: 'ctl', principal: token }).ok).toBe(true);
    const back = { dropZones: [zone('main')] };
    expect(store.apply(back, { via: 'ctl', principal: token })).toEqual({
      ok: false,
      issues: [
        { path: 'dropZones.0.id', message: 'this zone has history: pick another id, or resume it' },
      ],
    });
    const r = store.apply(back, { via: 'ctl', principal: token, resume: ['main'] });
    expect(r).toMatchObject({ ok: true, readds: ['main'] });
    // A resumed zone comes back paused, whatever its config mode: the operator resumes it.
    expect(modeRow(w.db)).toEqual({ mode: 'paused' });
    expect(count(w.db, 'work_items')).toBe(1);
  });

  test('resume is refused when the history belongs to another repository', () => {
    const { w, store } = seeded();
    work(w.db, 'succeeded');
    setZoneMode(w.db, 'main', 'observe', t0);
    store.apply({ dropZones: [] }, { via: 'ctl', principal: token });
    expect(
      store.apply(
        { dropZones: [zone('main', { repo: 'octo/other' })] },
        { via: 'ctl', principal: token, resume: ['main'] },
      ),
    ).toEqual({
      ok: false,
      issues: [
        {
          path: 'dropZones.0.id',
          message:
            "zone main's history is for octo/main: resume it with that repository, or pick another id",
        },
      ],
    });
  });

  test('a zone re-added over a stale active mode row (removed in the file, then adopted) still comes back paused', () => {
    const w = world({ dropZones: [zone('main')] });
    const store = w.open();
    upsertDropZone(w.db, {
      id: 'main',
      repo: 'octo/main',
      defaultBranch: 'main',
      configJson: '{}',
    });
    work(w.db, 'succeeded');
    // The file removes the zone: file mode keeps its mode row, as M4 did.
    writeConfig(w.file, { dropZones: [] });
    expect(store.reload().ok).toBe(true);
    expect(modeRow(w.db)).toEqual({ mode: 'active' });
    expect(store.adopt({ principal: token }).ok).toBe(true);
    // Resume over that row: the upsert sets it paused.
    const r = store.apply(
      { dropZones: [zone('main')] },
      { via: 'ctl', principal: token, resume: ['main'] },
    );
    expect(r).toMatchObject({ ok: true, readds: ['main'] });
    expect(modeRow(w.db)).toEqual({ mode: 'paused' });
    // A rollback re-adding it over a stale row does the same.
    setZoneMode(w.db, 'main', 'observe', t0);
    store.apply({ dropZones: [] }, { via: 'ctl', principal: token });
    setZoneMode(w.db, 'main', 'active', t0); // a stale row, as an M4 hand edit leaves one
    const back = store.rollback(store.revision() - 1, { principal: token });
    expect(back).toMatchObject({ ok: true, readds: ['main'] });
    expect(modeRow(w.db)).toEqual({ mode: 'paused' });
  });

  test('a rollback that re-adds a zone runs the add path and lists it in readds', () => {
    const { w, store } = seeded();
    work(w.db, 'succeeded');
    setZoneMode(w.db, 'main', 'observe', t0);
    expect(store.apply({ dropZones: [] }, { via: 'ctl', principal: token }).ok).toBe(true);
    const r = store.rollback(2, { principal: token });
    expect(r).toMatchObject({ ok: true, revision: 4, readds: ['main'] });
    // A rollback never restarts work as a side effect: the re-added zone is paused.
    expect(modeRow(w.db)).toEqual({ mode: 'paused' });
    // From a session the re-added zone is judged against the add baseline: its image is refused.
    setZoneMode(w.db, 'main', 'observe', t0);
    store.apply({ dropZones: [] }, { via: 'ctl', principal: token });
    expect(store.rollback(2, { principal: session })).toEqual({
      ok: false,
      sessionForbidden: ['dropZones[main].image'],
    });
  });

  test('an added zone is judged against the add baseline through the PATCH route, Resume, rollback and an import alike', () => {
    // A zone added with egress off (the baseline is monitor) and no image (a preset): guarded.
    const added = zone('main', {
      image: undefined,
      preset: 'node',
      egress: { mode: 'off', allow: [] },
    });
    const expected = [
      {
        path: 'dropZones[main].repo',
        consequence:
          'A new project, octo/main: its code will run in drops with your Claude credentials, and Jumpmaster will act on its issues and PRs with the forge tokens',
      },
      {
        path: 'dropZones[main].egress.mode',
        consequence: 'Drops in main will be able to reach any host on the internet',
      },
    ];
    const fresh = () => {
      const w = world();
      return { w, store: w.open({ env: { ...env, JM_DEV_IMAGES: '1' } }) };
    };
    // The wizard's PATCH.
    const a = fresh();
    expect(
      needsOf(a.store.apply({ dropZones: [added] }, { via: 'ui', principal: session })),
    ).toEqual(expected);
    // An import of the advanced JSON.
    const b = fresh();
    expect(
      needsOf(b.store.importDoc({ dropZones: [added] }, { via: 'import', principal: session })),
    ).toEqual(expected);
    // Resume and rollback, after the zone ran and was removed.
    const c = fresh();
    c.store.apply({ dropZones: [added] }, { via: 'ctl', principal: token }); // 2
    upsertDropZone(c.w.db, {
      id: 'main',
      repo: 'octo/main',
      defaultBranch: 'main',
      configJson: '{}',
    });
    work(c.w.db, 'succeeded');
    setZoneMode(c.w.db, 'main', 'observe', t0);
    c.store.apply({ dropZones: [] }, { via: 'ctl', principal: token }); // 3
    expect(
      needsOf(
        c.store.apply({ dropZones: [added] }, { via: 'ui', principal: session, resume: ['main'] }),
      ),
    ).toEqual(expected);
    expect(needsOf(c.store.rollback(2, { principal: session }))).toEqual(expected);
  });

  test('a file reload is the file: it removes and re-adds zones without the drained or history rules', () => {
    const w = world({ dropZones: [zone('main')] });
    const store = w.open();
    upsertDropZone(w.db, {
      id: 'main',
      repo: 'octo/main',
      defaultBranch: 'main',
      configJson: '{}',
    });
    work(w.db, 'running');
    writeConfig(w.file, { dropZones: [] });
    expect(store.reload().ok).toBe(true);
    writeConfig(w.file, { dropZones: [zone('main', { ciRequired: false })] });
    expect(store.reload().ok).toBe(true);
    expect(store.current().dropZones[0]?.ciRequired).toBe(false);
  });
});

describe('credentials in the store (Task 4)', () => {
  const VAULT_CLAUDE = 'sk-ant-' + 'oat01-VAULTCLAUDE-store-0001';
  function withVault() {
    const w = world();
    const key = join(dir(), 'vault_key');
    writeFileSync(key, randomBytes(32).toString('base64url'), { mode: 0o600 });
    const vault = openVault(key, w.db);
    const { JM_CLAUDE_TOKEN: _c, ...noClaude } = env;
    const store = w.open({ env: noClaude, vault });
    return { w, store, vault };
  }

  test('vault values reach config.secrets, so the log scrub and payload redaction see them', () => {
    const { store } = withVault();
    expect(store.current().secrets.claudeToken).toBe('');
    expect(store.putCredential('claudeToken', VAULT_CLAUDE, {}).ok).toBe(true);
    expect(store.current().secrets.claudeToken).toBe(VAULT_CLAUDE);
    expect(secretList(store.current().secrets)).toContain(VAULT_CLAUDE);
    expect(
      payloadSecrets({ credentials: { claudeToken: store.current().secrets.claudeToken } }),
    ).toContain(VAULT_CLAUDE);
    // Replaced, it stays on the scrub list for the life of the process.
    expect(store.putCredential('claudeToken', `${VAULT_CLAUDE}-2`, {}).ok).toBe(true);
    expect(store.retired()).toContain(VAULT_CLAUDE);
  });

  test('a rotation that does not load leaves the old credential in effect and the old vault row in place', () => {
    const { store, vault } = withVault();
    store.putCredential('claudeToken', VAULT_CLAUDE, {});
    const before = vault !== 'disabled' ? vault.snapshot('claudeToken') : undefined;
    // The operator token may not be reused as a credential.
    const r = store.putCredential('claudeToken', 'o'.repeat(32), {});
    expect(r).toEqual({
      ok: false,
      issues: [{ path: '', message: 'JM_OPERATOR_TOKEN must differ from every other token' }],
    });
    expect(store.current().secrets.claudeToken).toBe(VAULT_CLAUDE);
    expect(vault !== 'disabled' ? vault.snapshot('claudeToken') : undefined).toEqual(before);
  });
});

describe('GitHub App entries in the store (§4.4)', () => {
  const PEM = generateKeyPairSync('rsa', { modulusLength: 2048 })
    .privateKey.export({ type: 'pkcs8', format: 'pem' })
    .toString();
  const PEM_LINES = PEM.split('\n').filter((l) => l !== '' && !l.startsWith('-----'));
  const appEntry = serializeAppEntry({
    appId: '42',
    slug: 'acme-author',
    clientId: 'Iv23liStore0001',
    pem: PEM,
    importedAt: '2026-11-15T10:00:00.000Z',
  });
  function withVault(doc?: Record<string, unknown>) {
    const w = world(doc);
    const secrets = dir();
    const key = join(dir(), 'vault_key');
    writeFileSync(key, randomBytes(32).toString('base64url'), { mode: 0o600 });
    const vault = openVault(key, w.db);
    if (vault === 'disabled') throw new Error('expected a vault');
    const e = { ...env, JM_SECRETS_DIR: secrets };
    const open = () =>
      w.open({ env: e, boot: loadBoot(e, w.file), vault, scrubSet: new ScrubSet() });
    return { w, vault, secrets, open };
  }

  test("resolvedGitlabPats() reflects a GitLab zone's gitlab-pat vault entries after refreshSecrets() (issue #719)", () => {
    const glZone = zone('web', {
      repo: 'group/sub/web',
      forge: 'gitlab',
      gitlab: { baseUrl: 'https://gitlab.example.com' },
    });
    const { vault, open } = withVault({ dropZones: [glZone, zone('main')] });
    const store = open();
    expect([...store.resolvedGitlabPats()]).toEqual([['web', {}]]);
    const GL = 'plain-gitlab-author-value-000001';
    vault.put(gitlabPatEntryName('web', 'author'), GL, { now: t0 });
    expect(store.resolvedGitlabPats().get('web')).toEqual({});
    expect(store.refreshSecrets().ok).toBe(true);
    expect([...store.resolvedGitlabPats()]).toEqual([['web', { author: GL }]]);
    expect(JSON.stringify(store.current())).not.toContain(GL);
    vault.delete(gitlabPatEntryName('web', 'author'));
    expect(store.refreshSecrets().ok).toBe(true);
    expect(store.resolvedGitlabPats().get('web')).toEqual({});
  });

  test("a GitLab zone is judged by its gitlab-pat vault entries in problems() and Home's status (issue #764)", () => {
    const glZone = zone('web', {
      repo: 'group/sub/web',
      forge: 'gitlab',
      gitlab: { baseUrl: 'https://gitlab.example.com' },
    });
    const { w, vault, open } = withVault({ dropZones: [glZone] });
    // A Claude token, and no GitHub token at all: a GitLab zone needs none.
    vault.put('claudeToken', ['sk-ant-oat01', 'store-claude-value'].join('-'), { now: t0 });
    const store = open();
    const inputOf = () =>
      statusInputOf({
        db: w.db,
        config: store.current(),
        store,
        now: t0,
        pages: { zones: true, settings: true, credentials: true },
      });
    const AUTHOR = 'plain-gitlab-author-value-000001';
    const REVIEWER = 'plain-gitlab-reviewer-value-0001';
    expect(store.problems().map((p) => [p.kind, p.credential])).toEqual([
      ['missing', 'gitlab-pat/web/author'],
      ['missing', 'gitlab-pat/web/reviewer'],
    ]);
    expect(inputOf().zones[0]?.credentialProblems.map((p) => p.credential)).toEqual([
      'gitlab-pat/web/author',
      'gitlab-pat/web/reviewer',
    ]);
    const blocked = JSON.stringify(statusOf(inputOf(), t0));
    expect(blocked).toContain('GitLab author token');
    expect(blocked).not.toContain('gate secret');

    vault.put(gitlabPatEntryName('web', 'author'), AUTHOR, { now: t0 });
    vault.put(gitlabPatEntryName('web', 'reviewer'), REVIEWER, { now: t0 });
    expect(store.refreshSecrets().ok).toBe(true);
    expect(store.problems()).toEqual([]);
    expect(inputOf().zones[0]?.credentialProblems).toEqual([]);
    const text = JSON.stringify(statusOf(inputOf(), t0));
    expect(text).not.toContain(AUTHOR);
    expect(text).not.toContain(REVIEWER);
  });

  describe('putGitlabPat and deleteGitlabPat (issue #776)', () => {
    const glZone = zone('web', {
      repo: 'group/sub/web',
      forge: 'gitlab',
      gitlab: { baseUrl: 'https://gitlab.example.com' },
    });
    const AUTHOR = 'plain-gitlab-author-value-000001';
    const AUTHOR_2 = 'plain-gitlab-author-value-000002';
    const name = gitlabPatEntryName('web', 'author');

    test('store, record the test, swap in a replacement and remove', () => {
      const { vault, open } = withVault({ dropZones: [glZone] });
      const store = open();
      expect(store.problems().map((p) => p.credential)).toContain(name);
      const r = store.putGitlabPat('web', 'author', AUTHOR, { result: 'ok', login: 'gl-bot' });
      expect(r.ok).toBe(true);
      expect(store.resolvedGitlabPats().get('web')).toEqual({ author: AUTHOR });
      expect(store.problems().map((p) => p.credential)).not.toContain(name);
      expect(vault.meta(name)).toMatchObject({
        testResult: 'ok',
        login: 'gl-bot',
        testedAt: t0.toISOString(),
      });
      expect(store.putGitlabPat('web', 'author', AUTHOR_2, { result: 'ok' }).ok).toBe(true);
      expect(store.resolvedGitlabPats().get('web')).toEqual({ author: AUTHOR_2 });
      expect(store.deleteGitlabPat('web', 'author')).toEqual({ ok: true, deleted: true });
      expect(vault.meta(name)).toBeUndefined();
      expect(store.resolvedGitlabPats().get('web')).toEqual({});
      expect(store.deleteGitlabPat('web', 'author')).toEqual({ ok: true, deleted: false });
    });

    test('a refresh that fails puts the previous row back, for a put and for a delete', () => {
      const { vault, open, secrets } = withVault({
        dropZones: [glZone, zone('main', { repo: 'acme/main' })],
      });
      vault.put(name, AUTHOR, { now: t0 });
      vault.recordTest(name, { at: t0, result: 'ok', login: 'gl-bot' });
      const store = open();
      const before = vault.snapshot(name);
      // A malformed app entry file for the two-bot zone's owner: no refresh loads any more.
      mkdirSync(join(secrets, 'github-app', 'acme'), { recursive: true });
      writeFileSync(
        join(secrets, 'github-app', 'acme', 'author.json'),
        appEntry.replace('"42"', '"forty-two"'),
        { mode: 0o600 },
      );
      const put = store.putGitlabPat('web', 'author', AUTHOR_2, { result: 'ok' });
      expect(put.ok).toBe(false);
      expect(vault.snapshot(name)).toEqual(before);
      expect(JSON.stringify(put)).not.toContain(AUTHOR_2);
      const del = store.deleteGitlabPat('web', 'author');
      expect(del.ok).toBe(false);
      expect(vault.snapshot(name)).toEqual(before);
      expect(store.resolvedGitlabPats().get('web')).toEqual({ author: AUTHOR });
      // With no row before, a failed put leaves none.
      const reviewer = gitlabPatEntryName('web', 'reviewer');
      expect(store.putGitlabPat('web', 'reviewer', AUTHOR_2, { result: 'ok' }).ok).toBe(false);
      expect(vault.snapshot(reviewer)).toBeUndefined();
    });
  });

  describe('putGitlabProjectToken (issue #1104)', () => {
    const glZone = zone('web', {
      repo: 'group/sub/web',
      forge: 'gitlab',
      gitlab: { baseUrl: 'https://gitlab.example.com' },
    });
    const starter = zone('lite', {
      repo: 'group/sub/lite',
      forge: 'gitlab',
      identity: 'starter',
      gitlab: { baseUrl: 'https://gitlab.example.com' },
    });
    const PAT = 'plain-gitlab-author-value-000001';
    const TOKEN = 'plain-project-token-value-00001';
    const TOKEN_2 = 'plain-project-token-value-00002';
    const info = { id: 7, projectId: 42, botUserId: 907, expiresAt: '2027-01-31' };
    const name = gitlabProjectTokenEntryName('web', 'author');

    test('stores the formatted value with a minted test result and re-resolves at once', () => {
      const { vault, open } = withVault({ dropZones: [glZone] });
      vault.put(gitlabPatEntryName('web', 'author'), PAT, { now: t0 });
      const store = open();
      expect(store.resolvedGitlabPats().get('web')?.author).toBe(PAT);
      const r = store.putGitlabProjectToken('web', 'author', TOKEN, info);
      expect(r.ok).toBe(true);
      expect(JSON.stringify(r)).not.toContain(TOKEN);
      expect(vault.get(name)).toBe(formatGitlabProjectTokenValue({ token: TOKEN, ...info }));
      expect(vault.meta(name)).toMatchObject({ testResult: 'minted', testedAt: t0.toISOString() });
      expect(store.resolvedGitlabPats().get('web')).toEqual({
        author: TOKEN,
        credentials: {
          author: {
            kind: 'gitlab-project-token',
            tokenId: 7,
            projectId: 42,
            expiresAt: '2027-01-31',
            gitlabPat: PAT,
          },
        },
      });
      expect(store.putGitlabProjectToken('web', 'author', TOKEN_2, { ...info, id: 8 }).ok).toBe(
        true,
      );
      expect(store.resolvedGitlabPats().get('web')?.author).toBe(TOKEN_2);
      expect(store.problems().map((p) => p.credential)).not.toContain(
        gitlabPatEntryName('web', 'author'),
      );
    });

    test('refuses a disabled vault, a GitHub zone, an unknown zone and a starter reviewer, writing nothing', () => {
      const off = world({ dropZones: [glZone] }).open({ vault: 'disabled' });
      expect(off.putGitlabProjectToken('web', 'author', TOKEN, info)).toEqual({
        ok: false,
        issues: [{ path: '', message: VAULT_DISABLED }],
      });
      const { vault, open } = withVault({
        dropZones: [glZone, starter, zone('main', { repo: 'acme/main' })],
      });
      const store = open();
      const refusals: [string, 'author' | 'reviewer', string][] = [
        ['main', 'author', GITLAB_PROJECT_TOKEN_NO_ZONE],
        ['nowhere', 'author', GITLAB_PROJECT_TOKEN_NO_ZONE],
        ['lite', 'reviewer', GITLAB_PROJECT_TOKEN_STARTER_REVIEWER],
      ];
      for (const [zoneId, role, message] of refusals) {
        const r = store.putGitlabProjectToken(zoneId, role, TOKEN, info);
        expect(r).toEqual({ ok: false, issues: [{ path: '', message }] });
        expect(JSON.stringify(r)).not.toContain(TOKEN);
        expect(vault.meta(gitlabProjectTokenEntryName(zoneId, role))).toBeUndefined();
      }
      expect(store.resolvedGitlabPats().get('lite')).toEqual({});
    });

    test('a refresh that fails puts the previous entry back', () => {
      const { vault, open, secrets } = withVault({
        dropZones: [glZone, zone('main', { repo: 'acme/main' })],
      });
      const raw = formatGitlabProjectTokenValue({ token: TOKEN, ...info });
      vault.put(name, raw, { now: t0 });
      const store = open();
      const before = vault.snapshot(name);
      mkdirSync(join(secrets, 'github-app', 'acme'), { recursive: true });
      writeFileSync(
        join(secrets, 'github-app', 'acme', 'author.json'),
        appEntry.replace('"42"', '"forty-two"'),
        { mode: 0o600 },
      );
      const put = store.putGitlabProjectToken('web', 'author', TOKEN_2, info);
      expect(put.ok).toBe(false);
      expect(JSON.stringify(put)).not.toContain(TOKEN_2);
      expect(vault.snapshot(name)).toEqual(before);
      expect(store.resolvedGitlabPats().get('web')?.author).toBe(TOKEN);
    });
  });

  describe('deleteGitlabProjectToken (issue #1109)', () => {
    const glZone = zone('web', {
      repo: 'group/sub/web',
      forge: 'gitlab',
      gitlab: { baseUrl: 'https://gitlab.example.com' },
    });
    const PAT = 'plain-gitlab-author-value-000001';
    const TOKEN = 'plain-project-token-value-00001';
    const info = { id: 7, projectId: 42, botUserId: 907, expiresAt: '2027-01-31' };
    const name = gitlabProjectTokenEntryName('web', 'author');

    test('removes the entry; the role falls back to its gitlab-pat value', () => {
      const { vault, open } = withVault({ dropZones: [glZone] });
      vault.put(gitlabPatEntryName('web', 'author'), PAT, { now: t0 });
      const store = open();
      expect(store.putGitlabProjectToken('web', 'author', TOKEN, info).ok).toBe(true);
      expect(store.resolvedGitlabPats().get('web')?.author).toBe(TOKEN);
      expect(store.deleteGitlabProjectToken('web', 'author')).toEqual({ ok: true, deleted: true });
      expect(vault.meta(name)).toBeUndefined();
      expect(store.resolvedGitlabPats().get('web')).toEqual({ author: PAT });
      expect(store.deleteGitlabProjectToken('web', 'author')).toEqual({ ok: true, deleted: false });
    });

    test('removes the entry; with no gitlab-pat the role is absent', () => {
      const { vault, open } = withVault({ dropZones: [glZone] });
      const store = open();
      expect(store.putGitlabProjectToken('web', 'author', TOKEN, info).ok).toBe(true);
      const r = store.deleteGitlabProjectToken('web', 'author');
      expect(r).toEqual({ ok: true, deleted: true });
      expect(vault.meta(name)).toBeUndefined();
      expect(store.resolvedGitlabPats().get('web')).toEqual({});
      expect(store.problems().map((p) => p.credential)).toContain(
        gitlabPatEntryName('web', 'author'),
      );
    });

    test('refuses a disabled vault', () => {
      const off = world({ dropZones: [glZone] }).open({ vault: 'disabled' });
      expect(off.deleteGitlabProjectToken('web', 'author')).toEqual({
        ok: false,
        issues: [{ path: '', message: VAULT_DISABLED }],
      });
    });

    test('a refresh that fails puts the entry back', () => {
      const { vault, open, secrets } = withVault({
        dropZones: [glZone, zone('main', { repo: 'acme/main' })],
      });
      vault.put(name, formatGitlabProjectTokenValue({ token: TOKEN, ...info }), { now: t0 });
      const store = open();
      const before = vault.snapshot(name);
      mkdirSync(join(secrets, 'github-app', 'acme'), { recursive: true });
      writeFileSync(
        join(secrets, 'github-app', 'acme', 'author.json'),
        appEntry.replace('"42"', '"forty-two"'),
        { mode: 0o600 },
      );
      const del = store.deleteGitlabProjectToken('web', 'author');
      expect(del.ok).toBe(false);
      expect(JSON.stringify(del)).not.toContain(TOKEN);
      expect(vault.snapshot(name)).toEqual(before);
      expect(store.resolvedGitlabPats().get('web')?.author).toBe(TOKEN);
    });
  });

  describe('putGitlabRead and deleteGitlabRead (issue #866)', () => {
    const glZone = zone('web', {
      repo: 'group/sub/web',
      forge: 'gitlab',
      gitlab: { baseUrl: 'https://gitlab.example.com' },
    });
    const USER = 'gitlab+deploy-token-42';
    const TOKEN = 'plain-gitlab-deploy-value-000001';
    const TOKEN_2 = 'plain-gitlab-deploy-value-000002';
    const name = gitlabReadEntryName('web');

    test('store, record the test, swap in a replacement and remove; read reflects each change', () => {
      const { vault, open } = withVault({ dropZones: [glZone] });
      const store = open();
      expect(store.resolvedGitlabPats().get('web')?.read).toBeUndefined();
      const r = store.putGitlabRead('web', `${USER}:${TOKEN}`, { result: 'ok' });
      expect(r.ok).toBe(true);
      if (r.ok) expect(r.meta.fingerprint).toBe(fingerprintOf(`${USER}:${TOKEN}`));
      expect(store.resolvedGitlabPats().get('web')?.read).toEqual({ username: USER, token: TOKEN });
      expect(vault.meta(name)).toMatchObject({ testResult: 'ok', testedAt: t0.toISOString() });
      expect(store.putGitlabRead('web', `${USER}:${TOKEN_2}`, { result: 'ok' }).ok).toBe(true);
      expect(store.resolvedGitlabPats().get('web')?.read).toEqual({
        username: USER,
        token: TOKEN_2,
      });
      expect(store.deleteGitlabRead('web')).toEqual({ ok: true, deleted: true });
      expect(vault.meta(name)).toBeUndefined();
      expect(store.resolvedGitlabPats().get('web')?.read).toBeUndefined();
      expect(store.deleteGitlabRead('web')).toEqual({ ok: true, deleted: false });
    });

    test('a refresh that fails puts the previous row back, for a put and for a delete', () => {
      const { vault, open, secrets } = withVault({
        dropZones: [glZone, zone('main', { repo: 'acme/main' })],
      });
      vault.put(name, `${USER}:${TOKEN}`, { now: t0 });
      vault.recordTest(name, { at: t0, result: 'ok' });
      const store = open();
      const before = vault.snapshot(name);
      mkdirSync(join(secrets, 'github-app', 'acme'), { recursive: true });
      writeFileSync(
        join(secrets, 'github-app', 'acme', 'author.json'),
        appEntry.replace('"42"', '"forty-two"'),
        { mode: 0o600 },
      );
      const put = store.putGitlabRead('web', `${USER}:${TOKEN_2}`, { result: 'ok' });
      expect(put.ok).toBe(false);
      expect(vault.snapshot(name)).toEqual(before);
      expect(JSON.stringify(put)).not.toContain(TOKEN_2);
      const del = store.deleteGitlabRead('web');
      expect(del.ok).toBe(false);
      expect(vault.snapshot(name)).toEqual(before);
      expect(store.resolvedGitlabPats().get('web')?.read).toEqual({ username: USER, token: TOKEN });
    });

    test('refused with VAULT_DISABLED on a disabled vault', () => {
      const w = world({ dropZones: [glZone] });
      const store = w.open({ vault: 'disabled' });
      const issues = [{ path: '', message: VAULT_DISABLED }];
      expect(store.putGitlabRead('web', `${USER}:${TOKEN}`, { result: 'ok' })).toEqual({
        ok: false,
        issues,
      });
      expect(store.deleteGitlabRead('web')).toEqual({ ok: false, issues });
    });
  });

  test("a vault app entry for a two-bot zone's owner is in resolvedApps(), on load and on each revision", () => {
    const { vault, open } = withVault({ dropZones: [zone('main', { repo: 'Acme/main' })] });
    vault.put(appEntryName('acme', 'author'), appEntry, { now: t0 });
    const store = open();
    expect(store.resolvedApps().get('acme')?.author).toMatchObject({ source: 'vault' });
    expect(store.resolvedApps().get('acme')?.reviewer).toEqual({ source: 'missing' });
    for (const l of PEM_LINES) expect(JSON.stringify(store.current())).not.toContain(l);
  });

  test('resolvedApps() follows each revision', () => {
    const { vault, open } = withVault();
    vault.put(appEntryName('globex', 'reviewer'), appEntry, { now: t0 });
    const store = open();
    expect(store.resolvedApps().size).toBe(0);
    expect(
      store.apply(
        { dropZones: [zone('g', { repo: 'globex/g' })] },
        { via: 'ctl', principal: token },
      ).ok,
    ).toBe(true);
    expect(store.resolvedApps().get('globex')?.reviewer).toMatchObject({ source: 'vault' });
  });

  test('onAppsChanged fires when a load changes the app entry fingerprints, and only then (issue #266)', () => {
    const { w, vault, open } = withVault({ dropZones: [zone('main', { repo: 'Acme/main' })] });
    vault.put(appEntryName('acme', 'author'), appEntry, { now: t0 });
    const store = open();
    const revise = (doc: Record<string, unknown>) => {
      writeConfig(w.file, doc);
      expect(store.reload()).toMatchObject({ ok: true });
    };
    let fired = 0;
    const off = store.onAppsChanged(() => {
      fired += 1;
    });
    // A revision that leaves the app entries alone does not fire.
    revise({ dropZones: [zone('main', { repo: 'Acme/main', maxConcurrentImplement: 2 })] });
    expect(store.refreshSecrets().ok).toBe(true);
    expect(fired).toBe(0);
    // The entry replaced (a new key): the next load fires.
    const otherPem = generateKeyPairSync('rsa', { modulusLength: 2048 })
      .privateKey.export({ type: 'pkcs8', format: 'pem' })
      .toString();
    const before = store.resolvedApps().get('acme')?.author;
    vault.put(
      appEntryName('acme', 'author'),
      serializeAppEntry({
        appId: '42',
        slug: 'acme-author',
        clientId: 'Iv23liStore0001',
        pem: otherPem,
        importedAt: '2026-11-16T10:00:00.000Z',
      }),
      { now: t0 },
    );
    expect(store.refreshSecrets().ok).toBe(true);
    expect(store.resolvedApps().get('acme')?.author).not.toEqual(before);
    expect(fired).toBe(1);
    // A revision whose zones bring in another owner's entry fires too.
    vault.put(appEntryName('globex', 'reviewer'), appEntry, { now: t0 });
    revise({ dropZones: [zone('main', { repo: 'Acme/main' }), zone('g', { repo: 'globex/g' })] });
    expect(fired).toBe(2);
    off();
    vault.put(appEntryName('acme', 'author'), appEntry, { now: t0 });
    expect(store.refreshSecrets().ok).toBe(true);
    expect(fired).toBe(2);
  });

  test('a zone on an owner GitHub would refuse no longer loads: it is refused at its repo (issue #265)', () => {
    const { open } = withVault({ dropZones: [zone('main', { repo: 'my_org/x' })] });
    expect(() => open()).toThrow(/Invalid config .*dropZones\.0\.repo/);
  });

  test('the secretsFor seam has no app entries', () => {
    const w = world({ dropZones: [zone()] });
    const store = w.open({
      secretsFor: () => ({
        claudeToken: 'claude-x-0001',
        githubAuthorToken: 'author-x-0001',
        githubReviewerToken: 'reviewer-x-0001',
        joinToken: 'join-x-0001',
        operatorToken: 'o'.repeat(32),
      }),
    });
    expect(store.resolvedApps().size).toBe(0);
  });

  test("a malformed entry file for a two-bot zone's owner is an issue naming the path, with no PEM line", () => {
    const { open, secrets } = withVault();
    const store = open();
    mkdirSync(join(secrets, 'github-app', 'acme'), { recursive: true });
    const path = join(secrets, 'github-app', 'acme', 'author.json');
    writeFileSync(path, appEntry.replace('"42"', '"forty-two"'), { mode: 0o600 });
    const r = store.apply(
      { dropZones: [zone('main', { repo: 'acme/main' })] },
      { via: 'ctl', principal: token },
    );
    expect(r.ok).toBe(false);
    const msg = JSON.stringify(r);
    expect(msg).toContain(path);
    expect(msg).not.toContain('PRIVATE KEY');
    for (const l of PEM_LINES) expect(msg).not.toContain(l);
    // A starter zone on the same owner does not read it.
    expect(
      store.apply(
        { dropZones: [zone('main', { repo: 'acme/main', identity: 'starter', ciRequired: true })] },
        { via: 'ctl', principal: token },
      ).ok,
    ).toBe(true);
  });

  test('a malformed entry file at start refuses the stored config, as an unreadable secret does', () => {
    const { open, secrets } = withVault();
    const store = open();
    expect(
      store.apply(
        { dropZones: [zone('main', { repo: 'acme/main' })] },
        { via: 'ctl', principal: token },
      ).ok,
    ).toBe(true);
    mkdirSync(join(secrets, 'github-app', 'acme'), { recursive: true });
    const path = join(secrets, 'github-app', 'acme', 'author.json');
    writeFileSync(path, appEntry.replace('"42"', '"forty-two"'), { mode: 0o600 });
    let msg = '';
    try {
      open();
    } catch (e) {
      msg = (e as Error).message;
    }
    expect(msg).toContain('the stored config');
    expect(msg).toContain(path);
    for (const l of PEM_LINES) expect(msg).not.toContain(l);
  });

  test('deleteAppEntry puts the vault entry back and is not ok when the role would resolve missing (issue #611)', () => {
    const { vault, open } = withVault({ dropZones: [zone('main', { repo: 'Acme/main' })] });
    const name = appEntryName('acme', 'author');
    vault.put(name, appEntry, { now: t0 });
    const store = open();
    const before = vault.snapshot(name);
    const r = store.deleteAppEntry('acme', 'author');
    expect(r.ok).toBe(false);
    expect(vault.snapshot(name)).toEqual(before);
    expect(store.resolvedApps().get('acme')?.author).toMatchObject({ source: 'vault' });
    const msg = JSON.stringify(r);
    expect(msg).toContain(name);
    for (const l of PEM_LINES) expect(msg).not.toContain(l);
  });

  test('deleteAppEntry with the file present removes the vault copy and the file is in use', () => {
    const { vault, open, secrets } = withVault({
      dropZones: [zone('main', { repo: 'Acme/main' })],
    });
    const name = appEntryName('acme', 'author');
    vault.put(name, appEntry, { now: t0 });
    mkdirSync(join(secrets, 'github-app', 'acme'), { recursive: true });
    writeFileSync(join(secrets, 'github-app', 'acme', 'author.json'), appEntry, { mode: 0o600 });
    const store = open();
    expect(store.deleteAppEntry('acme', 'author')).toEqual({ ok: true, deleted: true });
    expect(vault.meta(name)).toBeUndefined();
    expect(store.resolvedApps().get('acme')?.author).toMatchObject({ source: 'file' });
  });

  describe('appSlugs (#374): only the slug of each role, for the UI', () => {
    test('a vault entry gives { slug } only: no PEM, no client id', () => {
      const { vault, open } = withVault();
      vault.put(appEntryName('acme', 'author'), appEntry, { now: t0 });
      const store = open();
      const slugs = store.appSlugs('Acme');
      expect(slugs).toEqual({ author: { slug: 'acme-author' } });
      const json = JSON.stringify(slugs);
      expect(json).not.toContain('PRIVATE KEY');
      for (const l of PEM_LINES) expect(json).not.toContain(l);
      expect(json).not.toContain('Iv23liStore0001');
      expect(json).not.toContain('"42"');
    });

    test('a secrets-directory file counts too', () => {
      const { open, secrets } = withVault();
      mkdirSync(join(secrets, 'github-app', 'acme'), { recursive: true });
      writeFileSync(join(secrets, 'github-app', 'acme', 'reviewer.json'), appEntry, {
        mode: 0o600,
      });
      expect(open().appSlugs('acme')).toEqual({ reviewer: { slug: 'acme-author' } });
    });

    test('a missing entry gives nothing for that role', () => {
      const { open } = withVault();
      expect(open().appSlugs('acme')).toEqual({});
    });

    test('a file with mode 0644, or with invalid JSON, gives nothing for that role and does not throw', () => {
      const { w, open, secrets } = withVault();
      const store = open();
      mkdirSync(join(secrets, 'github-app', 'acme'), { recursive: true });
      const author = join(secrets, 'github-app', 'acme', 'author.json');
      writeFileSync(author, appEntry, { mode: 0o600 });
      chmodSync(author, 0o644);
      const reviewer = join(secrets, 'github-app', 'acme', 'reviewer.json');
      writeFileSync(reviewer, '{ not json', { mode: 0o600 });
      const before = w.logs.length;
      expect(store.appSlugs('acme')).toEqual({});
      for (const l of w.logs.slice(before)) {
        expect(l).not.toContain('PRIVATE KEY');
        expect(l).not.toContain('not json');
      }
    });

    test('an undecryptable vault entry, or an owner GitHub would refuse, gives nothing', () => {
      const { w, vault, open } = withVault();
      vault.put(appEntryName('acme', 'author'), appEntry, { now: t0 });
      const otherKey = join(dir(), 'vault_key');
      writeFileSync(otherKey, randomBytes(32).toString('base64url'), { mode: 0o600 });
      const other = openVault(otherKey, w.db);
      if (other === 'disabled') throw new Error('expected a vault');
      const store = w.open({ env: { ...env }, vault: other, scrubSet: new ScrubSet() });
      expect(store.appSlugs('acme')).toEqual({});
      expect(open().appSlugs('not an owner!')).toEqual({});
    });
  });

  test('the loaded PEM is registered with the scrub set', () => {
    const { w, vault } = withVault({ dropZones: [zone('main', { repo: 'acme/main' })] });
    vault.put(appEntryName('acme', 'author'), appEntry, { now: t0 });
    const set = new ScrubSet();
    const e = { ...env };
    w.open({ env: e, vault, scrubSet: set });
    expect(scrub(`k ${PEM}`, undefined, [], set)).toBe('k [redacted]');
  });
});

test('a retired value that leaves the redaction list is logged, never with its value', () => {
  const w = world();
  const key = join(dir(), 'vault_key');
  writeFileSync(key, randomBytes(32).toString('base64url'), { mode: 0o600 });
  const { JM_CLAUDE_TOKEN: _c, ...noClaude } = env;
  const store = w.open({ env: noClaude, vault: openVault(key, w.db) });
  const value = (i: number) => `sk-ant-oat01-ROTATION-${String(i).padStart(4, '0')}`;
  for (let i = 0; i <= 33; i++) store.putCredential('claudeToken', value(i), {});
  expect(store.retired()).toHaveLength(32);
  expect(store.retired()).not.toContain(value(0));
  expect(w.logs).toEqual([
    'warning: a replaced secret left the redaction list (it keeps the latest 32); restart the server once the drops that carried it are done',
  ]);
  for (const l of w.logs) expect(l).not.toContain('ROTATION');
});

describe('turning the vault on and preferring it from Settings (#101)', () => {
  const READ_ENV = 'github_pat_READFROMENV_101';
  const READ_VAULT = 'github_pat_READFROMVAULT_101';
  function noVault(extraEnv: NodeJS.ProcessEnv = {}) {
    const w = world();
    const secrets = dir();
    const e = { ...env, JM_SECRETS_DIR: secrets, ...extraEnv };
    const store = w.open({ env: e, boot: loadBoot(e, w.file), vault: startVault(e, w.db, 'data') });
    return { w, store, secrets, e };
  }

  test('turn on writes a 0600 key of 32 random bytes, opens the vault at once and survives a restart', () => {
    const { w, store, secrets, e } = noVault();
    expect(store.vault()).toBe('disabled');
    const r = store.turnOnVault();
    expect(r).toMatchObject({ ok: true });
    const keyPath = join(secrets, 'vault_key');
    expect(statSync(keyPath).mode & 0o777).toBe(0o600);
    const text = readFileSync(keyPath, 'utf8').trim();
    expect(Buffer.from(text, 'base64url')).toHaveLength(32);
    expect(JSON.stringify(r)).not.toContain(text);
    expect(store.vault()).not.toBe('disabled');
    expect(store.vaultKeyFrom()).toBe('settings');
    expect(store.vaultKeyFile()).toBe(keyPath);
    expect(store.vaultKeyGoesToDataDir()).toBe(false);
    // No restart: the vault takes an entry now.
    expect(store.putCredential('githubReadToken', READ_VAULT, {}).ok).toBe(true);
    expect(store.resolved().githubReadToken).toMatchObject({ source: 'vault' });
    // A restart without JM_VAULT_KEY_FILE keeps it on, with its entries.
    const again = w.open({ env: e, boot: loadBoot(e, w.file), vault: startVault(e, w.db, 'data') });
    expect(again.vault()).not.toBe('disabled');
    expect(again.resolved().githubReadToken).toMatchObject({ value: READ_VAULT, source: 'vault' });
    for (const l of w.logs) expect(l).not.toContain(text);
  });

  test('turn on refuses to overwrite an existing key file, and refuses while the vault is on', () => {
    const { store, secrets } = noVault();
    writeFileSync(join(secrets, 'vault_key'), 'kept\n', { mode: 0o600 });
    const r = store.turnOnVault();
    expect(r).toMatchObject({ ok: false });
    expect(JSON.stringify(r)).toContain('already exists');
    expect(readFileSync(join(secrets, 'vault_key'), 'utf8')).toBe('kept\n');
    expect(store.vault()).toBe('disabled');
    rmSync(join(secrets, 'vault_key'));
    expect(store.turnOnVault().ok).toBe(true);
    expect(store.turnOnVault()).toMatchObject({ ok: false, message: 'the vault is already on' });
  });

  test('turn on without a secrets directory writes the key under <dataDir>/vault (0700) and survives a restart', () => {
    const w = world();
    const e = { ...env, JM_DATA_DIR: dir() };
    const store = w.open({ env: e, boot: loadBoot(e, w.file), vault: startVault(e, w.db, 'data') });
    expect(store.vaultKeyFile()).toBeUndefined();
    expect(store.vaultKeyGoesToDataDir()).toBe(true);
    const r = store.turnOnVault();
    expect(r).toMatchObject({ ok: true });
    if (!r.ok) return;
    // The effective key path the doctor judges (#258): the one Settings recorded.
    expect(store.vaultKeyFile()).toBe(r.keyFile);
    expect(basename(dirname(r.keyFile))).toBe('vault');
    expect(statSync(dirname(r.keyFile)).mode & 0o777).toBe(0o700);
    expect(statSync(r.keyFile).mode & 0o777).toBe(0o600);
    expect(store.putCredential('githubReadToken', READ_VAULT, {}).ok).toBe(true);
    const again = w.open({ env: e, boot: loadBoot(e, w.file), vault: startVault(e, w.db, 'data') });
    expect(again.vault()).not.toBe('disabled');
    expect(again.resolved().githubReadToken).toMatchObject({ value: READ_VAULT, source: 'vault' });
  });

  test('turn on without a secrets directory never overwrites an existing key under <dataDir>/vault', () => {
    const w = world();
    const e = { ...env, JM_DATA_DIR: dir() };
    const store = w.open({ env: e, boot: loadBoot(e, w.file), vault: startVault(e, w.db, 'data') });
    const first = store.turnOnVault();
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    const kept = readFileSync(first.keyFile, 'utf8');
    const fresh = w.open({ env: e, boot: loadBoot(e, w.file), vault: 'disabled' });
    expect(fresh.turnOnVault()).toMatchObject({ ok: false });
    expect(readFileSync(first.keyFile, 'utf8')).toBe(kept);
  });

  test('JM_VAULT_KEY_FILE still takes precedence over the key turned on in Settings', () => {
    const { w, store, e } = noVault();
    store.turnOnVault();
    const other = join(dir(), 'vault_key');
    writeFileSync(other, randomBytes(32).toString('base64url'), { mode: 0o600 });
    const withEnv = { ...e, JM_VAULT_KEY_FILE: other };
    const v = startVault(withEnv, w.db, 'data');
    const s = w.open({ env: withEnv, boot: loadBoot(withEnv, w.file), vault: v });
    expect(s.vaultKeyFrom()).toBe('env');
    expect(s.vaultKeyFile()).toBe(other);
    expect(v !== 'disabled' && openVault(other, w.db) !== 'disabled').toBe(true);
    expect((v as Exclude<typeof v, 'disabled'>).keyId).toBe(
      (openVault(other, w.db) as Exclude<typeof v, 'disabled'>).keyId,
    );
  });

  test('prefer the vault flips the source in use live, and is kept across a restart', () => {
    const { w, store, e } = noVault({ JM_GITHUB_READ_TOKEN: READ_ENV });
    store.turnOnVault();
    // With the variable set, a vault entry is stored only once the vault is preferred.
    expect(store.preferVault()).toBe(false);
    expect(store.setPreferVault(true).ok).toBe(true);
    expect(store.putCredential('githubReadToken', READ_VAULT, {}).ok).toBe(true);
    expect(store.resolved().githubReadToken).toMatchObject({
      value: READ_VAULT,
      source: 'vault',
      overriding: [{ source: 'env', path: 'JM_GITHUB_READ_TOKEN' }],
    });
    expect(store.current().secrets.githubReadToken).toBe(READ_VAULT);
    expect(store.setPreferVault(false).ok).toBe(true);
    expect(store.resolved().githubReadToken).toMatchObject({
      value: READ_ENV,
      source: 'env',
      overriding: [{ source: 'vault' }],
    });
    expect(store.current().secrets.githubReadToken).toBe(READ_ENV);
    store.setPreferVault(true);
    const again = w.open({ env: e, boot: loadBoot(e, w.file), vault: startVault(e, w.db, 'data') });
    expect(again.preferVault()).toBe(true);
    expect(again.resolved().githubReadToken?.source).toBe('vault');
  });

  test('copy into the vault stores the variable value server-side', () => {
    const { store } = noVault({ JM_GITHUB_READ_TOKEN: READ_ENV });
    expect(store.copyToVault('githubReadToken')).toMatchObject({ ok: false });
    store.turnOnVault();
    const r = store.copyToVault('githubReadToken');
    expect(r).toMatchObject({ ok: true, from: 'JM_GITHUB_READ_TOKEN' });
    expect(JSON.stringify(r)).not.toContain(READ_ENV);
    const v = store.vault();
    expect(v !== 'disabled' && v.get('githubReadToken')).toBe(READ_ENV);
    // The variable still wins until the vault is preferred.
    expect(store.resolved().githubReadToken?.source).toBe('env');
    // Once the vault entry is in use, there is nothing to copy.
    store.setPreferVault(true);
    expect(store.copyToVault('githubReadToken')).toMatchObject({ ok: false });
  });

  test('turn off is refused while the vault holds entries, then removes the key it wrote', () => {
    const { w, store, secrets, e } = noVault();
    store.turnOnVault();
    store.putCredential('githubReadToken', READ_VAULT, {});
    const r = store.turnOffVault();
    expect(r).toMatchObject({ ok: false });
    expect(JSON.stringify(r)).toContain('remove them first');
    expect(store.vault()).not.toBe('disabled');
    store.deleteCredential('githubReadToken');
    expect(store.turnOffVault().ok).toBe(true);
    expect(store.vault()).toBe('disabled');
    expect(existsSync(join(secrets, 'vault_key'))).toBe(false);
    const again = w.open({ env: e, boot: loadBoot(e, w.file), vault: startVault(e, w.db, 'data') });
    expect(again.vault()).toBe('disabled');
  });

  test('turn off is refused while JM_VAULT_KEY_FILE sets the key', () => {
    const w = world();
    const key = join(dir(), 'vault_key');
    writeFileSync(key, randomBytes(32).toString('base64url'), { mode: 0o600 });
    const e = { ...env, JM_VAULT_KEY_FILE: key };
    const store = w.open({ env: e, vault: startVault(e, w.db, 'data') });
    expect(store.vaultKeyFrom()).toBe('env');
    expect(JSON.stringify(store.turnOffVault())).toContain('JM_VAULT_KEY_FILE');
  });
});

describe('server.publicUrl in the store (issue #139)', () => {
  test('file mode reads JM_PUBLIC_URL; db mode ignores it; an invalid one is a warning, not set', () => {
    const file = world({ dropZones: [zone()] });
    const fs = file.open({ env: { ...env, JM_PUBLIC_URL: 'https://k.example.ts.net' } });
    expect(fs.mode()).toBe('file');
    expect(fs.current().server).toEqual({ publicUrl: 'https://k.example.ts.net' });

    const bad = world({ dropZones: [zone()] });
    const bs = bad.open({ env: { ...env, JM_PUBLIC_URL: 'http://k' } });
    expect(bs.current().server).toBeUndefined();
    expect(bad.logs.join('\n')).toMatch(/JM_PUBLIC_URL: server.publicUrl must use https:\/\//);

    const db = world();
    const ds = db.open({ env: { ...env, JM_PUBLIC_URL: 'https://k.example.ts.net' } });
    expect(ds.mode()).toBe('db');
    expect(ds.current().server).toBeUndefined();
  });

  test('db mode: an apply sets it live, with no restart needed', () => {
    const w = world();
    const store = w.open();
    const r = store.apply(
      { server: { publicUrl: 'https://a.b.ts.net' } },
      { via: 'ctl', principal: token, expectRevision: store.revision() },
    );
    expect(r).toMatchObject({ ok: true, changed: ['server'], restartNeeded: [] });
    expect(store.current().server?.publicUrl).toBe('https://a.b.ts.net');
  });
});

describe('githubApp ids (spec §4.2): config, not secret, and guarded', () => {
  const ids = { repositoryId: 123, installations: { author: 11, reviewer: 22 } };
  const needs = (r: ReturnType<ConfigStore['apply']>) => {
    if (r.ok || !('needsConfirmation' in r))
      throw new Error(`expected needsConfirmation: ${JSON.stringify(r)}`);
    return r.needsConfirmation.guarded.map((g) => g.consequence);
  };
  /** The current document with `patch` merged in, as the PATCH route builds it. */
  const patched = (store: ConfigStore, patch: unknown) =>
    mergeConfigPatch(store.document(), patch) as Record<string, unknown>;

  test('adding, changing and removing githubApp each need confirmation from a session and apply from the token', () => {
    const w = world();
    const store = w.open();
    expect(store.apply({ dropZones: [zone()] }, { via: 'ctl', principal: token }).ok).toBe(true);

    const steps: [unknown, string[], unknown][] = [
      [
        { dropZones: [{ id: 'main', githubApp: ids }] },
        [
          'Author tokens for project main will be minted from installation id 11',
          'Reviewer tokens for project main will be minted from installation id 22',
          'Tokens for project main will be minted for repository id 123',
        ],
        ids,
      ],
      [
        { dropZones: [{ id: 'main', githubApp: { repositoryId: 456 } }] },
        ['Tokens for project main will be minted for repository id 456'],
        { ...ids, repositoryId: 456 },
      ],
      [
        { dropZones: [{ id: 'main', githubApp: { installations: { author: 12 } } }] },
        ['Author tokens for project main will be minted from installation id 12'],
        { repositoryId: 456, installations: { author: 12, reviewer: 22 } },
      ],
      [
        { dropZones: [{ id: 'main', githubApp: null }] },
        [
          'Author tokens for project main will no longer be minted from installation id 12: it is removed',
          'Reviewer tokens for project main will no longer be minted from installation id 22: it is removed',
          'Tokens for project main will no longer be minted for repository id 456: it is removed',
        ],
        undefined,
      ],
    ];
    for (const [patch, consequences, after] of steps) {
      const before = store.revision();
      const doc = patched(store, patch);
      expect(needs(store.apply(doc, { via: 'ui', principal: session }))).toEqual(consequences);
      expect(store.revision()).toBe(before);
      const t = store.apply(doc, { via: 'ctl', principal: token, expectRevision: before });
      expect(t).toMatchObject({ ok: true, revision: before + 1 });
      expect(store.current().dropZones[0]?.githubApp).toEqual(after);
    }
    expect(store.document().dropZones).toEqual([zone()]);
  });

  test('the field survives a revision round-trip and an export-then-import', () => {
    const w = world();
    const store = w.open();
    store.apply({ dropZones: [zone()] }, { via: 'ctl', principal: token });
    store.apply(
      { dropZones: [zone('main', { githubApp: ids })] },
      { via: 'ctl', principal: token },
    );
    expect(store.revisions(1)[0]?.changes.map((c) => [c.path, c.to])).toEqual([
      ['dropZones[main].githubApp', ids],
    ]);
    // Not a secret: the export carries it as written.
    const exported = JSON.parse(store.exportJson()) as { dropZones: Record<string, unknown>[] };
    expect(exported.dropZones[0]?.githubApp).toEqual(ids);

    // Removed, then a rollback brings the revision's ids back.
    store.apply({ dropZones: [zone()] }, { via: 'ctl', principal: token });
    expect(store.current().dropZones[0]?.githubApp).toBeUndefined();
    expect(store.rollback(3, { principal: token })).toMatchObject({ ok: true, revision: 5 });
    expect(store.current().dropZones[0]?.githubApp).toEqual(ids);

    // A fresh install imports the export to the same ids; importing it again changes nothing.
    const other = world().open();
    expect(other.importDoc(exported, { via: 'import', principal: token })).toMatchObject({
      ok: true,
    });
    expect(other.current().dropZones[0]?.githubApp).toEqual(ids);
    expect(other.exportJson()).toBe(store.exportJson());
    expect(other.importDoc(exported, { via: 'import', principal: token })).toMatchObject({
      ok: true,
      changed: [],
    });
  });
});

describe('the readyLabel pin at upgrade (#198)', () => {
  const NOTE = 'readyLabel pinned to agent-ready (the default became drop-ready)';
  const notes = (db: Db) =>
    (
      db.prepare('SELECT note FROM config_revisions ORDER BY id').all() as { note: string | null }[]
    ).map((r) => r.note);
  /** A database as an install before #198 left it: a current revision and no pin marker. */
  function upgraded(w: World): void {
    w.db.prepare("DELETE FROM settings WHERE key = 'config.ready_label_pins'").run();
  }

  test('db mode: an existing zone with no readyLabel is pinned with a revision; an explicit one is untouched', () => {
    const w = world();
    const store = w.open();
    const added = store.apply(
      { dropZones: [zone('main'), zone('web', { readyLabel: 'go' })] },
      { via: 'ctl', principal: token },
    );
    expect(added.ok).toBe(true);
    // Before the upgrade the zone ran on the old default and its document named no label.
    upgraded(w);
    const before = revCount(w.db);
    const after = w.open();
    expect(revCount(w.db)).toBe(before + 1);
    expect(notes(w.db).at(-1)).toBe(NOTE);
    const labels = after.current().dropZones.map((z) => [z.id, z.readyLabel]);
    expect(labels).toEqual([
      ['main', 'agent-ready'],
      ['web', 'go'],
    ]);
    expect((after.document().dropZones as Record<string, unknown>[])[0]?.readyLabel).toBe(
      'agent-ready',
    );
    // Twice changes nothing.
    const again = w.open();
    expect(revCount(w.db)).toBe(before + 1);
    expect(again.current().dropZones[0]?.readyLabel).toBe('agent-ready');
  });

  test('db mode: the pin runs once, so a zone added after the upgrade gets drop-ready', () => {
    const w = world();
    const store = w.open();
    expect(store.apply({ dropZones: [zone('main')] }, { via: 'ctl', principal: token }).ok).toBe(
      true,
    );
    expect(store.current().dropZones[0]?.readyLabel).toBe('drop-ready');
    const n = revCount(w.db);
    expect(w.open().current().dropZones[0]?.readyLabel).toBe('drop-ready');
    expect(revCount(w.db)).toBe(n);
  });

  test('db mode: a rollback to a revision from before the pin keeps the zone on the old label', () => {
    const w = world();
    const store = w.open();
    const first = store.apply({ dropZones: [zone('main')] }, { via: 'ctl', principal: token });
    if (!first.ok) throw new Error('apply');
    upgraded(w);
    const after = w.open();
    const r = after.rollback(first.revision, { principal: token });
    expect(r.ok).toBe(true);
    expect(after.current().dropZones[0]?.readyLabel).toBe('agent-ready');
  });

  test('file mode: an existing zone with no readyLabel is pinned with a revision; a new zone is not', () => {
    const w = world({ dropZones: [zone('main'), zone('web', { readyLabel: 'go' })] });
    w.open();
    upgraded(w);
    const before = revCount(w.db);
    const after = w.open();
    expect(after.mode()).toBe('file');
    expect(revCount(w.db)).toBe(before + 1);
    expect(notes(w.db).at(-1)).toBe(NOTE);
    expect(after.current().dropZones.map((z) => [z.id, z.readyLabel])).toEqual([
      ['main', 'agent-ready'],
      ['web', 'go'],
    ]);
    // Twice changes nothing.
    w.open();
    expect(revCount(w.db)).toBe(before + 1);
    // The file still names no label for main: each read pins it again. A zone added later does not.
    writeConfig(w.file, {
      dropZones: [zone('main'), zone('web', { readyLabel: 'go' }), zone('new')],
    });
    const r = after.reload();
    expect(r.ok).toBe(true);
    expect(after.current().dropZones.map((z) => [z.id, z.readyLabel])).toEqual([
      ['main', 'agent-ready'],
      ['web', 'go'],
      ['new', 'drop-ready'],
    ]);
  });

  test('file mode: a fresh install pins nothing', () => {
    const w = world({ dropZones: [zone('main')] });
    const store = w.open();
    expect(store.current().dropZones[0]?.readyLabel).toBe('drop-ready');
    expect(notes(w.db)).toEqual([null]);
    expect(w.open().current().dropZones[0]?.readyLabel).toBe('drop-ready');
  });

  test('file mode: a zone with history from before the config store is pinned', () => {
    const w = world({ dropZones: [zone('main')] });
    upsertDropZone(w.db, {
      id: 'main',
      repo: 'octo/main',
      defaultBranch: 'main',
      configJson: '{}',
    });
    upsertWorkItem(w.db, {
      dropZoneId: 'main',
      issueNumber: 1,
      title: 't',
      body: 'b',
      author: 'a',
      priority: 0,
      isFix: false,
      issueCreatedAt: t0.toISOString(),
    });
    const store = w.open();
    expect(store.current().dropZones[0]?.readyLabel).toBe('agent-ready');
    expect(notes(w.db)).toEqual([NOTE]);
  });
});
