import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { describe, expect, test } from 'vitest';
import { createApp } from '../app.js';
import { loadBoot } from '../config/boot.js';
import { ConfigStore } from '../config/store.js';
import { openDb } from '../db/open.js';
import { patTemplateUrl, repoOf, zoneGuidance } from '../github/guidance.js';
import { makeZone } from '../test/fixtures.js';
import { t0, tmpDbFile } from '../test/helpers.js';
import { fingerprintOf } from '../vault/vault.js';
import { ACTION_IDS, actionFor, NO_ACTION, PAGES_M45A, type Pages, pagesOf } from './actions.js';
import { CHECK_IDS, DOC, type DoctorCheck } from './checks.js';

const zone = makeZone({ id: 'web', repo: 'octo/web' });
const fail = (id: string, o: Partial<DoctorCheck> = {}): DoctorCheck => ({
  id,
  zoneId: id.startsWith('zone.') || id.startsWith('forge.') ? 'web' : null,
  status: 'fail',
  summary: 's',
  ...o,
});
const guidance = zoneGuidance(
  zone,
  {
    defaultBranch: 'trunk',
    ciJobs: [
      { workflow: 'ci.yml', job: 'test' },
      { workflow: 'ci.yml', job: 'lint' },
    ],
    ownerType: 'User',
    visibility: 'public',
  },
  { author: 'jm-author', reviewer: 'jm-reviewer', codeowners: ['alice'] },
);
const all: Pages = { zones: true, settings: true, credentials: true };

describe('the action table', () => {
  test('every doctor check id has an action or a reason in NO_ACTION, and the install runbook lists the same ids', () => {
    const covered = [...ACTION_IDS, ...Object.keys(NO_ACTION)].sort();
    expect(covered).toEqual([...CHECK_IDS].sort());
    for (const why of Object.values(NO_ACTION)) expect(why.length).toBeGreaterThan(10);
    const runbook = readFileSync(
      join(import.meta.dirname, '../../../../docs/runbooks/install.md'),
      'utf8',
    );
    const listed = [...runbook.matchAll(/^### `([a-z]+\.[a-z-]+)`$/gm)].map((m) => m[1]);
    expect([...new Set(listed)].sort()).toEqual([...CHECK_IDS].sort());
  });

  test('server.image-mirror (issue #140) links to the Images tab of Sticks', () => {
    expect(actionFor(fail('server.image-mirror'), { pages: PAGES_M45A })).toEqual({
      kind: 'app',
      label: 'See the images on Sticks',
      href: '/system/sticks/images',
    });
  });

  test('the docs fallback is the check own runbook anchor, or the anchor named by the check', () => {
    expect(actionFor(fail('config.uid'), { pages: PAGES_M45A })).toEqual({
      kind: 'docs',
      label: 'Read the runbook: config.uid',
      href: `${DOC}#configuid`,
    });
    expect(actionFor(fail('config.uid', { doc: `${DOC}#uid` }), { pages: PAGES_M45A })?.href).toBe(
      `${DOC}#uid`,
    );
  });
});

describe('where each fail leads', () => {
  test('a zone check links to its zone page section once the zones page exists and to the runbook before', () => {
    const egress = fail('zone.egress', { doc: `${DOC}#egress` });
    expect(actionFor(egress, { zone, pages: all })).toEqual({
      kind: 'app',
      label: 'Edit the egress of web',
      href: '/projects/web/setup#egress',
    });
    expect(actionFor(egress, { zone, pages: PAGES_M45A })).toMatchObject({
      kind: 'docs',
      href: `${DOC}#egress`,
    });
    expect(actionFor(fail('zone.mode'), { zone, pages: all })?.href).toBe('/projects');
    expect(actionFor(fail('zone.mode'), { zone, pages: PAGES_M45A })?.href).toBe('/');
    expect(actionFor(fail('zone.mode'), { zone, pages: PAGES_M45A })?.label).toBe(
      'Open Home (project modes)',
    );
    const odd = makeZone({ id: 'a b<c', repo: 'octo/x' });
    expect(actionFor(fail('zone.preset'), { zone: odd, pages: all })?.href).toBe(
      // The zone page's Stack section holds the preset (Task 11).
      '/projects/a%20b%3Cc/setup#stack',
    );
  });

  test('a credential check links to the Credentials tab, and before it exists to the wizard step that sets it', () => {
    for (const id of ['credential.missing', 'forge.author', 'claude.token-age', 'vault.key'])
      expect(actionFor(fail(id), { zone, pages: all })).toMatchObject({
        kind: 'app',
        href: '/system/credentials',
      });
    expect(
      actionFor(fail('credential.missing', { credentials: ['claudeToken'] }), {
        pages: PAGES_M45A,
      })?.href,
    ).toBe('/setup/claude');
    // The check's credential decides, never the wording of its summary.
    expect(
      actionFor(
        fail('credential.missing', {
          summary: 'claudeToken: reworded',
          credentials: ['githubAuthorToken'],
        }),
        { pages: PAGES_M45A },
      )?.href,
    ).toBe('/setup/forge');
    expect(actionFor(fail('claude.token-age'), { pages: PAGES_M45A })?.href).toBe('/setup/claude');
    expect(actionFor(fail('forge.reviewer'), { zone, pages: PAGES_M45A })?.href).toBe(
      '/setup/forge',
    );
    expect(
      actionFor(fail('vault.key', { doc: `${DOC}#tokens` }), { pages: PAGES_M45A }),
    ).toMatchObject({ kind: 'docs' });
  });

  test('forge.branch-rules and forge.codeowners carry the generated file as an artifact, and forge.ci names the detected jobs', () => {
    expect(actionFor(fail('forge.branch-rules'), { zone, guidance, pages: PAGES_M45A })).toEqual({
      kind: 'forge',
      label: 'Import the ruleset file on GitHub',
      href: 'https://github.com/octo/web/settings/rules',
      artifact: { filename: guidance.ruleset.filename, text: guidance.ruleset.text },
    });
    expect(actionFor(fail('forge.codeowners'), { zone, guidance, pages: PAGES_M45A })).toEqual({
      kind: 'forge',
      label: 'Create .github/CODEOWNERS on GitHub',
      href: guidance.codeowners.newFileUrl,
      artifact: { filename: 'CODEOWNERS', text: guidance.codeowners.text },
    });
    expect(actionFor(fail('forge.ci'), { zone, guidance, pages: PAGES_M45A })).toEqual({
      kind: 'forge',
      label: 'Open GitHub Actions (detected jobs: test, lint)',
      href: 'https://github.com/octo/web/actions',
    });
    // Without the guidance (GitHub unreadable), the zone's GitHub page has every file.
    expect(actionFor(fail('forge.branch-rules'), { zone, pages: PAGES_M45A })).toEqual({
      kind: 'app',
      label: 'Get the ruleset file for web',
      href: '/projects/web/setup#github',
    });
  });

  test('forge.author-reads and forge.reviewer-reads link the template URL for that role', () => {
    // The article follows the word: an author token, a reviewer token.
    for (const [role, label] of [
      ['author', 'Make an author token with the right permissions'],
      ['reviewer', 'Make a reviewer token with the right permissions'],
    ] as const)
      expect(actionFor(fail(`forge.${role}-reads`), { zone, pages: PAGES_M45A })).toEqual({
        kind: 'forge',
        label,
        href: patTemplateUrl(role, repoOf(zone), { expirationDays: 90 }),
      });
  });

  test('forge.labels offers the create action as a POST, never a link; the doctor drop is its run button', () => {
    expect(actionFor(fail('forge.labels'), { zone, pages: PAGES_M45A })).toEqual({
      kind: 'app',
      label: 'Create the missing labels',
      href: '/api/control/zones/web/labels',
      method: 'POST',
    });
    expect(actionFor(fail('zone.doctor-drop'), { zone, pages: PAGES_M45A })).toEqual({
      kind: 'app',
      label: 'Run a doctor drop for web',
      href: '/api/control/doctor/drop',
      method: 'POST',
      body: { zone: 'web' },
    });
  });

  test('a passing check has no action', () => {
    expect(actionFor({ ...fail('forge.labels'), status: 'pass' }, { zone, pages: all })).toBe(
      undefined,
    );
  });
});

test('install and history doctor checks now link to their tabs', async () => {
  const db = openDb(tmpDbFile());
  const dir = mkdtempSync(join(tmpdir(), 'jm-actions-'));
  const store = ConfigStore.open({
    db,
    boot: loadBoot({}, undefined),
    env: { JM_OPERATOR_TOKEN: 'o'.repeat(32), JM_JOIN_TOKEN: 'join-secret-value-4' },
    now: () => t0,
    imageLockPath: join(dir, 'no-lock.json'),
  });
  const app = createApp({ db, config: store, now: () => t0 });
  await app.ready();
  // The running app registers the tabs, so the flag is true with no one flipping it.
  const pages = pagesOf(app);
  expect(pages).toEqual({ zones: true, settings: true, credentials: true });
  for (const id of ['config.listen', 'claude.plan', 'usage.gate', 'config.restart'])
    expect([id, actionFor(fail(id), { pages })]).toEqual([
      id,
      { kind: 'app', label: 'Open System, Server', href: '/system/server' },
    ]);
  expect(actionFor(fail('config.file'), { pages })).toEqual({
    kind: 'app',
    label: 'Open System, History',
    href: '/system/history',
  });
  await app.close();
});

test('pagesOf reads which pages are registered, so a later task cannot forget to flip a flag', async () => {
  const app = Fastify();
  app.get('/projects', async () => '');
  app.get('/system/credentials', async () => '');
  await app.ready();
  expect(pagesOf(app)).toEqual({ zones: true, settings: false, credentials: true });
  await app.close();
});

test('no doctor action for a seeded zone points at a /zones page path (#631)', () => {
  const pages: Pages = { zones: true, settings: true, credentials: true };
  const hrefs = CHECK_IDS.map((id) => actionFor(fail(id), { zone, guidance, pages })?.href ?? '');
  expect(hrefs.filter((h) => h.startsWith('/zones'))).toEqual([]);
  expect(hrefs.some((h) => h.startsWith('/projects/web'))).toBe(true);
  expect(hrefs).toContain('/projects');
});

test('the zone.mode action says Projects on the /projects link (#664)', () => {
  const pages: Pages = { zones: true, settings: true, credentials: true };
  const a = actionFor(fail('zone.mode'), { zone, guidance, pages });
  expect(a?.href).toBe('/projects');
  expect(a?.label).toMatch(/Projects/);
  expect(a?.label).not.toMatch(/zones/i);
});

describe('a GitLab zone (#976): fix links lead into the project on its own GitLab host', () => {
  const GL = 'https://gitlab.example.com';
  const gl = makeZone({
    id: 'gl',
    repo: 'acme/sub/demo',
    forge: 'gitlab',
    gitlab: { baseUrl: GL },
  });
  const gfail = (id: string) => ({ ...fail(id), zoneId: 'gl' });
  const IDS = ['forge.branch-rules', 'forge.codeowners', 'forge.ci', 'zone.ready-label'];

  test.each([
    ['with every page', all],
    ['before the pages', PAGES_M45A],
  ])('%s: no GitHub label, ruleset or github.com href, and no loop to Setup', (_n, pages) => {
    for (const id of IDS) {
      // Guidance for a GitLab zone can only be a mistake: it is ignored all the same.
      for (const ctx of [
        { zone: gl, pages },
        { zone: gl, guidance, pages },
      ]) {
        const a = actionFor(gfail(id), ctx);
        expect([id, a?.label]).not.toEqual([id, expect.stringMatching(/GitHub|ruleset/i)]);
        expect(a?.href).toBeDefined();
        const href = a?.href ?? '';
        expect(href).not.toMatch(/github\.com/);
        expect(href).not.toContain('/setup#github');
        expect(href.startsWith(`${GL}/acme/sub/demo/`)).toBe(true);
        expect(new URL(href).protocol).toBe('https:');
        expect(new URL(href).search).toBe('');
        expect(a?.artifact).toBeUndefined();
        expect(a?.kind).toBe('forge');
      }
    }
  });

  test('each check opens the GitLab page that fixes it', () => {
    const at = (id: string) => actionFor(gfail(id), { zone: gl, pages: all });
    expect(at('forge.branch-rules')).toEqual({
      kind: 'forge',
      label: 'Open the protected branches on GitLab',
      href: `${GL}/acme/sub/demo/-/settings/repository#js-protected-branches-settings`,
    });
    expect(at('forge.codeowners')).toEqual({
      kind: 'forge',
      label: 'Open the repository files on GitLab (CODEOWNERS)',
      href: `${GL}/acme/sub/demo/-/tree/HEAD`,
    });
    expect(at('forge.ci')).toEqual({
      kind: 'forge',
      label: 'Open the merge request settings on GitLab (Pipelines must succeed)',
      href: `${GL}/acme/sub/demo/-/settings/merge_requests`,
    });
    expect(at('zone.ready-label')).toEqual({
      kind: 'forge',
      label: 'Open the labels on GitLab',
      href: `${GL}/acme/sub/demo/-/labels`,
    });
  });

  test('the base URL trailing slash, a port, and odd path characters are handled', () => {
    const z = makeZone({
      id: 'gl2',
      repo: 'a b/c?d',
      forge: 'gitlab',
      gitlab: { baseUrl: 'https://git.example.com:8443/' },
    });
    expect(actionFor(gfail('zone.ready-label'), { zone: z, pages: all })?.href).toBe(
      'https://git.example.com:8443/a%20b/c%3Fd/-/labels',
    );
  });

  test('without a usable https base URL (config refuses it) there is no link, never github.com', () => {
    for (const gitlab of [undefined, { baseUrl: 'http://gitlab.example.com' }]) {
      const z = makeZone({ id: 'gl3', repo: 'acme/demo', forge: 'gitlab', gitlab } as never);
      for (const id of IDS) {
        expect(actionFor(gfail(id), { zone: z, pages: all })).toBeUndefined();
      }
    }
  });

  test('forge.labels keeps its POST action', () => {
    expect(actionFor(gfail('forge.labels'), { zone: gl, pages: all })).toEqual({
      kind: 'app',
      label: 'Create the missing labels',
      href: '/api/control/zones/gl/labels',
      method: 'POST',
    });
  });

  test('no action for any check carries a planted gitlab-pat token value or its fingerprint', () => {
    const token = ['glpat', 'Z'.repeat(20)].join('-');
    const fp = fingerprintOf(token);
    const z = makeZone({ ...gl, gitlab: { baseUrl: GL } });
    const text = JSON.stringify(
      CHECK_IDS.map((id) =>
        actionFor(
          { ...fail(id), zoneId: 'gl', summary: `s ${token}`, fix: `f ${fp}` },
          { zone: z, pages: all },
        ),
      ),
    );
    expect(text).not.toContain(token);
    expect(text).not.toContain(fp);
    expect(text).not.toContain(fp.slice(0, 12));
    expect(text).not.toMatch(/glpat-/);
  });
});
