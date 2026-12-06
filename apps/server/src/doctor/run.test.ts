import nock from 'nock';
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'vitest';
import { secretList } from '../config.js';
import { resetBudgets } from '../forge/github-budget.js';
import { GitLabForge } from '../forge/gitlab.js';
import { serverScrubSet } from '../forge/scrub-set.js';
import { zoneGuidance } from '../github/guidance.js';
import {
  AUTHOR_TOKEN,
  CLAUDE_TOKEN,
  READ_TOKEN,
  REVIEWER_TOKEN,
  world,
} from '../test/doctorWorld.js';
import { ACCESS, type FakeGitLab, fakeGitLab } from '../test/fake-gitlab.js';
import { FORGE_WRITES } from '../test/fakes.js';
import { makeZone } from '../test/fixtures.js';
import { fingerprintOf } from '../vault/vault.js';
import type { DoctorCheck } from './checks.js';
import { DoctorBusyError, latestDoctorRun, runDoctor, summarize } from './run.js';

describe('runDoctor', () => {
  test('a full doctor run makes zero forge write calls', async () => {
    const w = world({ readToken: true, zone: { reviewReadToken: true } });
    w.f.state.access.author.private = true;
    // Problems everywhere, so every check reads all it can.
    w.f.state.labels = [];
    const run = await runDoctor(w.deps);
    expect(run.checks.length).toBeGreaterThan(20);
    const calls = [...w.f.author.calls, ...w.f.reviewer.calls, ...w.read.author.calls];
    expect(calls.length).toBeGreaterThan(10);
    expect(calls.filter((c) => FORGE_WRITES.includes(c.method as never))).toEqual([]);
  });

  test('no secret value appears in any stored or returned check', async () => {
    const w = world({ readToken: true, zone: { reviewReadToken: true } });
    w.f.state.access.author.private = true;
    // Errors that quote tokens, as a proxy or a misbehaving library might.
    w.f.author.failNext('listLabels', { status: 500, message: `upstream said ${AUTHOR_TOKEN}` });
    w.f.reviewer.failNext('viewerLogin', { status: 502, message: `bad ${REVIEWER_TOKEN}` });
    w.read.author.failNext('listDir', {
      status: 500,
      message: `read ${READ_TOKEN} ${CLAUDE_TOKEN}`,
    });
    const run = await runDoctor(w.deps);
    const stored = w.db.prepare('SELECT results_json AS r FROM doctor_runs').all() as {
      r: string;
    }[];
    const texts = [JSON.stringify(run), ...stored.map((s) => s.r)];
    for (const secret of secretList(w.config.secrets))
      for (const t of texts) expect(t).not.toContain(secret);
    // The redaction left the rest of the message readable.
    expect(JSON.stringify(run)).toContain('upstream said [REDACTED]');
  });

  test('D5: a value only the scrub set holds is redacted from a stored and returned run', async () => {
    const w = world();
    const minted = 'minted-only-in-scrub-set-0002';
    serverScrubSet.add(minted);
    let texts: string[];
    try {
      w.f.author.failNext('listLabels', { status: 500, message: `upstream said ${minted}` });
      const run = await runDoctor(w.deps);
      const stored = w.db.prepare('SELECT results_json AS r FROM doctor_runs').all() as {
        r: string;
      }[];
      texts = [JSON.stringify(run), ...stored.map((s) => s.r)];
    } finally {
      serverScrubSet.clear();
    }
    expect(secretList(w.config.secrets)).not.toContain(minted);
    for (const t of texts) expect(t).not.toContain(minted);
    expect(texts[0]).toContain('upstream said [REDACTED]');
  });

  test('one doctor run at a time', async () => {
    const w = world();
    const first = runDoctor(w.deps);
    await expect(runDoctor(w.deps)).rejects.toBeInstanceOf(DoctorBusyError);
    await first;
    await expect(runDoctor(w.deps)).resolves.toMatchObject({ checks: expect.any(Array) });
  });

  test('I-3: a run older than the lock lifetime no longer holds the doctor at 409', async () => {
    const hung = world();
    let at = hung.deps.now().getTime();
    hung.deps.now = () => new Date(at);
    // A check that never answers, with no deadline in force: the first run hangs.
    let answer: (labels: string[]) => void = () => {};
    hung.f.author.listLabels = () => new Promise<string[]>((resolve) => (answer = resolve));
    const first = runDoctor(hung.deps);
    await expect(runDoctor(hung.deps)).rejects.toBeInstanceOf(DoctorBusyError);
    at += 11 * 60_000;
    const ok = world();
    ok.deps.now = () => new Date(at);
    await expect(runDoctor(ok.deps)).resolves.toMatchObject({ finishedAt: expect.any(String) });
    // Let the stalled run finish, so no timer or promise outlives the test; the lock is free.
    answer(['drop-ready', 'agent-retry']);
    await first;
    await expect(runDoctor(ok.deps)).resolves.toMatchObject({ finishedAt: expect.any(String) });
  });

  test('a run is stored, the latest is read back, and a zone filter limits the zone checks', async () => {
    resetBudgets();
    const w = world({ readToken: true });
    expect(latestDoctorRun(w.db)).toBeNull();
    const all = await runDoctor(w.deps);
    const only = await runDoctor(w.deps, { zoneId: 'nope' });
    expect(only.checks.some((c) => c.zoneId !== null)).toBe(false);
    const latest = latestDoctorRun(w.db);
    expect(latest?.id).toBe(only.id);
    expect(latest?.id).toBeGreaterThan(all.id);
    expect(latest?.finishedAt).toBeTruthy();
    expect(summarize(all.checks)).toEqual({
      pass: all.checks.length - 5,
      warn: 0,
      fail: 0,
      // claude.token-age, zone.doctor-drop and install.github-rate-limit (no GitHub read yet).
      skip: 3,
      info: 2,
    });
  });

  test('a check that throws becomes a fail with a redacted message, and the run goes on', async () => {
    const w = world();
    w.deps.forges = () => {
      throw new Error(`no forge for ${AUTHOR_TOKEN}`);
    };
    const run = await runDoctor(w.deps);
    const forge = run.checks.filter((c) => c.id.startsWith('forge.'));
    expect(forge.length).toBeGreaterThan(5);
    expect(forge.filter((c) => c.status === 'pass')).toEqual([]);
    expect(forge.every((c) => /could not/.test(c.summary))).toBe(true);
    expect(JSON.stringify(run)).not.toContain(AUTHOR_TOKEN);
    expect(run.checks.find((c) => c.id === 'config.listen')?.status).toBe('pass');
  });
});

describe('actions on a run (Task 8)', () => {
  const guidanceWith = (_text: string) =>
    zoneGuidance(
      makeZone({ id: 'main', repo: 'octo/demo' }),
      { defaultBranch: 'main', ciJobs: [], ownerType: 'User', visibility: 'public' },
      { reviewer: 'jm-reviewer' },
    );

  test('each fail carries its action, and a pass none; guidance is read only for a zone that needs it', async () => {
    const w = world();
    w.f.state.labels = [];
    let asked = 0;
    w.deps.guidance = async () => {
      asked++;
      return guidanceWith('');
    };
    const run = await runDoctor(w.deps);
    const labels = run.checks.find((c) => c.id === 'forge.labels');
    expect(labels?.status).toBe('fail');
    expect(labels?.action).toMatchObject({
      kind: 'app',
      method: 'POST',
      label: 'Create the missing labels',
    });
    for (const c of run.checks.filter((x) => x.status === 'pass')) expect(c.action).toBeUndefined();
    // forge.branch-rules, forge.codeowners and forge.ci all pass in this world: no guidance read.
    expect(asked).toBe(0);
  });

  test('an artifact the doctor offers never carries a secret value, stored or returned', async () => {
    const w = world();
    w.f.state.rules = { author: { kind: 'none' }, reviewer: { kind: 'none' } };
    const g = guidanceWith('');
    g.ruleset = { ...g.ruleset, text: `{"leak": "${AUTHOR_TOKEN}"}` };
    g.codeowners = { ...g.codeowners, text: `* @x ${REVIEWER_TOKEN}` };
    w.deps.guidance = async () => g;
    const run = await runDoctor(w.deps);
    const rules = run.checks.find((c) => c.id === 'forge.branch-rules');
    expect(rules?.status).not.toBe('pass');
    expect(rules?.action?.artifact?.filename).toBe(g.ruleset.filename);
    const stored = w.db.prepare('SELECT results_json AS r FROM doctor_runs').all() as {
      r: string;
    }[];
    for (const text of [JSON.stringify(run), ...stored.map((s) => s.r)])
      for (const secret of secretList(w.config.secrets)) expect(text).not.toContain(secret);
  });
});

describe('a GitLab zone in a run (#976)', () => {
  const GL = 'https://gitlab.example.com';
  const PATH = 'acme/demo';
  // Made-up tokens, built at run time so no token-shaped literal sits in the tracked file.
  const glpat = (c: string) => ['glpat', c.repeat(20)].join('-');
  const A_TOKEN = glpat('A');
  const R_TOKEN = glpat('R');
  let gl: FakeGitLab | undefined;

  beforeAll(() => nock.disableNetConnect());
  afterEach(() => {
    gl?.stop();
    gl = undefined;
    nock.cleanAll();
  });
  afterAll(() => nock.enableNetConnect());

  test('its fails carry GitLab links, and only the GitHub zone has its guidance read', async () => {
    const w = world();
    // The GitHub zone `main`: no rules, so forge.branch-rules fails and wants its guidance.
    w.f.state.rules = { author: { kind: 'none' }, reviewer: { kind: 'none' } };
    const glZone = makeZone({
      ...w.zone,
      id: 'gl',
      repo: PATH,
      forge: 'gitlab',
      gitlab: { baseUrl: GL },
      ciRequired: true,
      egress: { mode: 'enforce', allow: ['gitlab.example.com'] },
    });
    w.config.dropZones = [w.zone, glZone];
    gl = fakeGitLab({
      baseUrl: GL,
      project: {
        id: 7,
        path: PATH,
        visibility: 'private',
        onlyAllowMergeIfPipelineSucceeds: false,
      },
    });
    for (const [username, token] of [
      ['jm-author', A_TOKEN],
      ['jm-reviewer', R_TOKEN],
    ] as const)
      gl.addUser({ username, token, accessLevel: ACCESS.developer, scopes: ['api'] });
    // No .gitlab-ci.yml, no protected branch, Pipelines must succeed off.
    gl.seedCommit({ branch: 'main', message: 'init', files: { 'README.md': 'hi\n' } });
    const github = w.deps.forges;
    w.deps.forges = (zoneId) =>
      zoneId === 'gl'
        ? {
            author: new GitLabForge(GL, PATH, A_TOKEN),
            reviewer: new GitLabForge(GL, PATH, R_TOKEN),
          }
        : github(zoneId);
    const asked: string[] = [];
    w.deps.guidance = async (zoneId) => {
      asked.push(zoneId);
      return zoneGuidance(
        w.zone,
        { defaultBranch: 'main', ciJobs: [], ownerType: 'User', visibility: 'public' },
        { reviewer: 'jm-reviewer' },
      );
    };
    const run = await runDoctor(w.deps);
    const of = (zoneId: string, id: string) =>
      run.checks.find((c) => c.zoneId === zoneId && c.id === id);
    for (const id of ['forge.ci', 'forge.branch-rules']) {
      const c = of('gl', id);
      expect([id, c?.status]).not.toEqual([id, 'pass']);
      expect(c?.action?.href.startsWith(`${GL}/${PATH}/-/`)).toBe(true);
    }
    const stored = w.db
      .prepare('SELECT results_json AS r FROM doctor_runs ORDER BY id DESC LIMIT 1')
      .get() as { r: string };
    const storedChecks = JSON.parse(stored.r) as DoctorCheck[];
    const glActions = [...run.checks, ...storedChecks]
      .filter((c) => c.zoneId === 'gl' && c.action)
      .map((c) => c.action);
    expect(glActions.length).toBeGreaterThan(1);
    const text = JSON.stringify(glActions);
    const named = ['forge.branch-rules', 'forge.codeowners', 'forge.ci', 'zone.ready-label'];
    const fixes = [...run.checks, ...storedChecks].filter(
      (c) => c.zoneId === 'gl' && named.includes(c.id) && c.action,
    );
    expect(fixes.length).toBeGreaterThanOrEqual(4);
    expect(JSON.stringify(fixes.map((c) => c.action))).not.toMatch(
      /github\.com|setup#github|GitHub|ruleset/,
    );
    for (const t of [A_TOKEN, R_TOKEN, fingerprintOf(A_TOKEN), fingerprintOf(R_TOKEN)])
      expect(text).not.toContain(t);
    // No guidance read for the GitLab zone; the GitHub zone's still happens (once, shared).
    expect(asked).toEqual(['main']);
    expect(of('main', 'forge.branch-rules')?.action?.artifact).toBeDefined();
    // Never gitlab.com: every request went to the fake on the zone's own host.
    expect(gl.requests.length).toBeGreaterThan(0);
  });
});
