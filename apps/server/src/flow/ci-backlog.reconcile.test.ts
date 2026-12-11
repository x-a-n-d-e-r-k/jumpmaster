// The zone's CI backlog check in a reconcile pass (#997): one `ci_backlog` briefing while enough
// open PRs' checks wait for a runner, withdrawn once they start, left alone by a pass that could
// not read every PR's checks, and the implement hold it brings. No forge request of its own.
import nock from 'nock';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { type Briefing, dismissZoneBriefings, listBriefings, ruleBriefing } from '../briefings.js';
import type { DropZoneConfig } from '../config.js';
import { activeDropFor, getWorkItem, insertVerdict, listObservations } from '../db/repo.js';
import { type ChecksFacts, GitHubForge } from '../forge/github.js';
import { GitLabForge } from '../forge/gitlab.js';
import { promptVersions } from '../payloads.js';
import { ACCESS, fakeGitLab } from '../test/fake-gitlab.js';
import { usageCfg, zoneWorld } from '../test/fixtures.js';
import { reconcileZone } from './reconcile.js';
import { zonePass } from './snapshot.js';

// prItem heads are first seen at 2026-01-01T00:00Z.
const at = (minutes: number) => new Date(Date.parse('2026-01-01T00:00:00Z') + minutes * 60_000);
const QUEUED: ChecksFacts = {
  state: 'pending',
  names: ['preflight'],
  failed: [],
  queued: ['preflight'],
};

let w: ReturnType<typeof zoneWorld>;

/** A world whose branch rules require `required`; the CI deadline far off, so nothing parks. */
function world(zone: Partial<DropZoneConfig> = {}, required = ['preflight']) {
  const made = zoneWorld({ ciDeadlineMinutes: 600, ...zone });
  for (const id of ['author', 'reviewer'] as const) {
    const r = made.f.state.rules[id];
    if (r?.kind === 'ok') r.rules = { ...r.rules, requiredChecks: required };
  }
  return made;
}

const pass = async (now: Date) => {
  const p = await zonePass(w.forges, w.zone, 'main');
  return reconcileZone(w.db, w.forges, w.zone, p, promptVersions(), usageCfg, [], now);
};
const backlogBriefings = (state?: Briefing['state']) =>
  listBriefings(w.db, { zoneId: 'main', ...(state ? { state } : {}) }).filter(
    (b) => b.kind === 'ci_backlog',
  );
/** Open PRs #1..#n, each with `checks` on its head. */
const openPrs = (n: number, checks: ChecksFacts = QUEUED) =>
  Array.from({ length: n }, (_, i) => {
    const id = w.prItem(i + 1);
    w.f.state.checks.set(`sha${i + 1}`, checks);
    return id;
  });

beforeEach(() => {
  w = world();
});

/** Open PRs #1..#3 with `preflight` queued; #3 also has a failed Actions check (run 903). */
const withFailedLint = () => {
  openPrs(3);
  w.f.state.checks.set('sha3', {
    state: 'failure',
    names: ['preflight', 'lint'],
    failed: [{ name: 'lint', conclusion: 'failure', checkRunId: 903, app: 'github-actions' }],
    queued: ['preflight'],
  });
};
/** Every annotation read throws from now on: the PR's checks are read, its annotations are not. */
const annotationReadThrows = () => {
  w.forges.author.checkAnnotations = async () => {
    throw Object.assign(new Error('boom'), { status: 502 });
  };
};

describe('the ci_backlog briefing', () => {
  test('a backlog raises one briefing naming the pull requests, the checks and the oldest wait', async () => {
    openPrs(3);
    await pass(at(90));
    const open = backlogBriefings('open');
    expect(open).toHaveLength(1);
    expect(open[0]).toMatchObject({
      kind: 'ci_backlog',
      subject: 'ci-backlog:main',
      source: 'server',
      decision: 'CI checks on 3 pull requests have waited over 60 minutes for a runner.',
      recommendation: "Check that the project's CI runners are online.",
      options: [{ id: 'noted', label: 'Noted', effect: 'none' }],
    });
    const why = open[0]?.why ?? '';
    expect(why).toContain('#1, #2, #3');
    expect(why).toContain('preflight');
    expect(why).toContain('90 minutes');
    expect(why).toMatch(/runner may be offline/);
    expect(why).toMatch(/too few runners/);
  });

  test('a second pass updates the one open briefing rather than adding another', async () => {
    openPrs(3);
    await pass(at(90));
    const first = backlogBriefings('open')[0];
    await pass(at(100));
    const open = backlogBriefings('open');
    expect(open).toHaveLength(1);
    expect(open[0]?.id).toBe(first?.id);
    expect(open[0]?.why).toContain('100 minutes');
    expect(backlogBriefings()).toHaveLength(1);
  });

  test('a cleared queue, with every snapshot read, withdraws it', async () => {
    openPrs(3);
    await pass(at(90));
    for (const n of [1, 2, 3])
      w.f.state.checks.set(`sha${n}`, { state: 'pending', names: ['preflight'] });
    await pass(at(95));
    expect(backlogBriefings('open')).toEqual([]);
    expect(backlogBriefings('withdrawn')).toHaveLength(1);
  });

  test('fewer waiting than ciBacklogPrs raises nothing', async () => {
    openPrs(2);
    await pass(at(90));
    expect(backlogBriefings()).toEqual([]);
  });

  test('ciBacklogMinutes 0 turns it off, and withdraws one left open', async () => {
    openPrs(3);
    await pass(at(90));
    w.zone = { ...w.zone, ciBacklogMinutes: 0 };
    await pass(at(95));
    expect(backlogBriefings('open')).toEqual([]);
  });

  test('a pass where one snapshot could not read its checks neither withdraws nor raises (absence is not proof)', async () => {
    openPrs(3);
    await pass(at(90));
    // The queue clears, but one PR's checks read throws: the briefing stays open.
    for (const n of [1, 2, 3])
      w.f.state.checks.set(`sha${n}`, { state: 'pending', names: ['preflight'] });
    w.f.author.failNext('checksFor', 'throw');
    await pass(at(95));
    expect(backlogBriefings('open')).toHaveLength(1);
  });

  test('a backlog seen in a pass with a failed read raises nothing', async () => {
    openPrs(4);
    w.f.author.failNext('checksFor', 'throw');
    await pass(at(90));
    expect(backlogBriefings()).toEqual([]);
    await pass(at(91));
    expect(backlogBriefings('open')).toHaveLength(1);
  });

  test('a PR whose annotation read failed still counts: the briefing stays open', async () => {
    withFailedLint();
    await pass(at(90));
    expect(backlogBriefings('open')).toHaveLength(1);

    annotationReadThrows();
    await pass(at(100));
    expect(backlogBriefings('open')).toHaveLength(1);
    expect(backlogBriefings('withdrawn')).toEqual([]);
    expect(backlogBriefings('open')[0]?.why).toContain('#1, #2, #3');
  });

  test('a Noted briefing stays in force through a pass whose annotation read failed', async () => {
    withFailedLint();
    const ready = w.item(4);
    await pass(at(90));
    const first = backlogBriefings('open')[0];
    if (!first) throw new Error('no briefing');
    expect(ruleBriefing(w.db, first.id, 'noted', '', at(91)).ok).toBe(true);
    const before = backlogBriefings()[0]?.sourceRef;
    expect(before).toBeTruthy();

    annotationReadThrows();
    await pass(at(100));
    const all = backlogBriefings();
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({ state: 'ruled', sourceRef: before });
    for (const n of [1, 2, 3]) expect(all[0]?.sourceRef).toContain(String(n));
    expect(activeDropFor(w.db, ready)).toBeUndefined();
    expect(getWorkItem(w.db, ready)?.state).toBe('ready');
  });

  test('the check makes no forge request: the same pass with it off makes the same requests', async () => {
    const requests = async (zone: Partial<DropZoneConfig>) => {
      w = world(zone);
      openPrs(3);
      w.item(4);
      await pass(at(90));
      return {
        author: w.f.author.calls.map((c) => c.method),
        reviewer: w.f.reviewer.calls.map((c) => c.method),
        briefings: backlogBriefings('open').length,
      };
    };
    const on = await requests({});
    const off = await requests({ ciBacklogMinutes: 0 });
    expect(on.briefings).toBe(1);
    expect(off.briefings).toBe(0);
    expect(on.author).toEqual(off.author);
    expect(on.reviewer).toEqual(off.reviewer);
  });
});

describe('the implement hold', () => {
  test('while the briefing is open no implement starts; once withdrawn the ready item starts', async () => {
    openPrs(3);
    const ready = w.item(4);
    await pass(at(90));
    expect(backlogBriefings('open')).toHaveLength(1);
    expect(activeDropFor(w.db, ready)).toBeUndefined();
    expect(getWorkItem(w.db, ready)?.state).toBe('ready');
    for (const n of [1, 2, 3])
      w.f.state.checks.set(`sha${n}`, { state: 'pending', names: ['preflight'] });
    await pass(at(95));
    expect(activeDropFor(w.db, ready)).toMatchObject({ role: 'implement' });
  });

  test('heals still run in the held zone', async () => {
    const [, , third] = openPrs(3);
    if (third === undefined) throw new Error('no item');
    insertVerdict(w.db, {
      id: 'rc-3',
      workItemId: third,
      headSha: 'sha3',
      decision: 'request_changes',
      forced: false,
      summary: 'fix it',
      findingsJson: '[]',
      gatesJson: '[]',
      createdAt: at(10).toISOString(),
    });
    const ready = w.item(4);
    await pass(at(90));
    expect(backlogBriefings('open')).toHaveLength(1);
    expect(activeDropFor(w.db, third)).toMatchObject({ role: 'heal' });
    expect(activeDropFor(w.db, ready)).toBeUndefined();
  });

  test('observe mode records would_wait:ci_backlog and assigns no implement slot', async () => {
    w = world({ mode: 'observe' });
    openPrs(3);
    const ready = w.item(4);
    await pass(at(90));
    const obs = listObservations(w.db, 'main');
    expect(obs.filter((o) => o.action === 'would_wait:ci_backlog').map((o) => o.detail)).toEqual([
      'waiting: CI backlog (3 pull requests waiting for a runner)',
    ]);
    expect(obs.some((o) => o.action === 'would_enqueue:implement')).toBe(false);
    expect(activeDropFor(w.db, ready)).toBeUndefined();
  });

  test('observe mode without a backlog still assigns the slot', async () => {
    w = world({ mode: 'observe' });
    openPrs(2);
    w.item(4);
    await pass(at(90));
    const obs = listObservations(w.db, 'main');
    expect(obs.some((o) => o.action === 'would_wait:ci_backlog')).toBe(false);
    expect(obs.some((o) => o.action === 'would_enqueue:implement')).toBe(true);
  });
});

describe('sibling parity: GitHub and GitLab snapshots raise the same briefing', () => {
  afterEach(() => nock.cleanAll());

  /** GitHub check runs: `preflight` queued, `lint` in progress. */
  async function githubChecks(): Promise<ChecksFacts> {
    const api = 'https://api.github.com';
    nock(api)
      .get('/repos/o/r/commits/sha1/check-runs')
      .query(true)
      .reply(200, {
        total_count: 2,
        check_runs: [
          { name: 'preflight', status: 'queued', conclusion: null },
          { name: 'lint', status: 'in_progress', conclusion: null },
        ],
      });
    nock(api)
      .get('/repos/o/r/commits/sha1/status')
      .query(true)
      .reply(200, { state: 'pending', statuses: [] });
    return new GitHubForge('o', 'r', 'tok').checksFor('sha1');
  }

  /** GitLab jobs: `preflight` pending, `lint` running. */
  async function gitlabChecks(): Promise<ChecksFacts> {
    const base = 'https://gitlab.example.com';
    const token = ['glpat', 'Q'.repeat(20)].join('-');
    const gl = fakeGitLab({
      baseUrl: base,
      project: { id: 92, path: 'group/backlog', defaultBranch: 'main' },
    });
    try {
      gl.addUser({ username: 'agent', token, accessLevel: ACCESS.developer });
      const sha = gl.seedCommit({ branch: 'main', files: { a: '1' }, message: 'a' });
      gl.seedPipeline({
        sha,
        jobs: [
          { name: 'preflight', status: 'pending' },
          { name: 'lint', status: 'running' },
        ],
      });
      return await new GitLabForge(base, 'group/backlog', token).checksFor(sha);
    } finally {
      gl.stop();
    }
  }

  test.each([
    ['GitHub (check runs queued)', githubChecks],
    ['GitLab (jobs pending)', gitlabChecks],
  ])('%s', async (_forge, read) => {
    const checks = await read();
    expect(checks.queued).toEqual(['preflight']);
    w = world({}, []);
    openPrs(3, checks);
    await pass(at(75));
    const open = backlogBriefings('open');
    expect(open.map((b) => [b.decision, b.why])).toEqual([
      [
        'CI checks on 3 pull requests have waited over 60 minutes for a runner.',
        'Pull requests #1, #2, #3 have checks that no runner has started: preflight. The oldest has waited 75 minutes. A runner may be offline, or there may be too few runners for the queue. No new implement starts until the checks start, so the queue does not grow.',
      ],
    ]);
  });
});

describe('a ruled or dismissed ci_backlog briefing (#1031)', () => {
  const answers = {
    ruled: (id: number, now: Date) =>
      expect(ruleBriefing(w.db, id, 'noted', '', now).ok).toBe(true),
    dismissed: (id: number, now: Date) =>
      expect(dismissZoneBriefings(w.db, 'main', [id], now)).toEqual([id]),
  };
  const firstOpen = () => {
    const first = backlogBriefings('open')[0];
    if (!first) throw new Error('no briefing');
    return first;
  };
  const clearQueue = () => {
    for (const n of [1, 2, 3])
      w.f.state.checks.set(`sha${n}`, { state: 'pending', names: ['preflight'] });
  };

  for (const [how, answer] of Object.entries(answers)) {
    describe(how, () => {
      test('raises no second briefing and keeps the hold while the backlog lasts', async () => {
        openPrs(3);
        const ready = w.item(4);
        await pass(at(90));
        answer(firstOpen().id, at(91));
        await pass(at(95));
        await pass(at(100));
        expect(backlogBriefings()).toHaveLength(1);
        expect(activeDropFor(w.db, ready)).toBeUndefined();
        expect(getWorkItem(w.db, ready)?.state).toBe('ready');
      });

      test('then a pass with a failed checks read starts no implement', async () => {
        openPrs(3);
        const ready = w.item(4);
        await pass(at(90));
        answer(firstOpen().id, at(91));
        clearQueue();
        w.f.author.failNext('checksFor', 'throw');
        await pass(at(95));
        expect(activeDropFor(w.db, ready)).toBeUndefined();
        expect(getWorkItem(w.db, ready)?.state).toBe('ready');
        expect(backlogBriefings()).toHaveLength(1);
      });

      test('a complete pass with the queue cleared starts the ready item; a new backlog raises a new briefing', async () => {
        openPrs(3);
        const ready = w.item(4);
        await pass(at(90));
        const first = firstOpen();
        answer(first.id, at(91));
        clearQueue();
        await pass(at(95));
        expect(activeDropFor(w.db, ready)).toMatchObject({ role: 'implement' });
        expect(backlogBriefings('open')).toEqual([]);
        for (const n of [1, 2, 3]) w.f.state.checks.set(`sha${n}`, QUEUED);
        await pass(at(200));
        const open = backlogBriefings('open');
        expect(open).toHaveLength(1);
        expect(open[0]?.id).not.toBe(first.id);
        expect(backlogBriefings()).toHaveLength(2);
      });

      test('ciBacklogMinutes 0 lifts the hold', async () => {
        openPrs(3);
        const ready = w.item(4);
        await pass(at(90));
        answer(firstOpen().id, at(91));
        w.zone = { ...w.zone, ciBacklogMinutes: 0 };
        await pass(at(95));
        expect(activeDropFor(w.db, ready)).toMatchObject({ role: 'implement' });
      });

      test('observe mode still records would_wait:ci_backlog with the current count', async () => {
        w = world({ mode: 'observe' });
        openPrs(3);
        w.item(4);
        await pass(at(90));
        answer(firstOpen().id, at(91));
        w.prItem(5);
        w.f.state.checks.set('sha5', QUEUED);
        await pass(at(95));
        const details = listObservations(w.db, 'main')
          .filter((o) => o.action === 'would_wait:ci_backlog')
          .map((o) => o.detail);
        expect(details[0]).toBe('waiting: CI backlog (4 pull requests waiting for a runner)');
      });
    });
  }
});
