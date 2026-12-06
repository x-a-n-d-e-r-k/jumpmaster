import { describe, expect, test } from 'vitest';
import { listBriefings } from '../briefings.js';
import { getAttempts, getPullRequest, getWorkItem, listWorkItems } from '../db/repo.js';
import type { CheckAnnotation } from '../forge/github.js';
import { type Harness, harness, headN } from '../test/flowHarness.js';

/** #991: one CI failure shared by many open PRs is briefed once and holds their heals. */

const gateOk = { name: 'test', exitCode: 0, durationMs: 10, timedOut: false, outputTail: '' };
const failing: CheckAnnotation = {
  path: 'src/a.test.ts',
  startLine: 177,
  level: 'failure',
  title: 'AssertionError',
  message: 'expected 1 to be 2',
};
const exitLine: CheckAnnotation = {
  path: '.github',
  startLine: 1,
  level: 'failure',
  title: '',
  message: 'Process completed with exit code 1.',
};
const issue = (number: number) => ({
  number,
  title: `Issue ${number}`,
  body: 'b',
  author: 'human',
  labels: ['agent-ready'],
  createdAt: `2026-01-01T00:00:0${number}.000Z`,
});
const REASON = 'waiting: shared CI failure (preflight) on 4 PRs';

/** Issues 1–5 each get an approved, posted PR at `headN(n)` with CI still pending. */
async function fivePrs(): Promise<Harness> {
  const h = await harness({ zone: { ciRequired: true }, issues: [1, 2, 3, 4, 5].map(issue) });
  for (const id of ['author', 'reviewer'] as const) {
    const r = h.forge.state.rules[id];
    if (r.kind === 'ok') r.rules.requiredChecks = ['ci'];
  }
  for (let round = 0; round < 40; round++) {
    await h.reconcile();
    const queued = h.queuedRoles();
    if (queued.length === 0) {
      const items = listWorkItems(h.db, 'main');
      if (items.length === 5 && items.every((i) => i.state === 'pr_open')) break;
      continue;
    }
    const { dropId, epoch, payload } = await h.lease();
    if (payload.role === 'implement') {
      const n = Number(/(\d+)$/.exec(payload.branch)?.[1]);
      h.forge.state.branches.set(payload.branch, headN(n));
      await h.postResult(dropId, epoch, {
        status: 'completed',
        headSha: headN(n),
        gates: [gateOk],
      });
    } else if (payload.role === 'review') {
      await h.postResult(dropId, epoch, {
        status: 'completed',
        gates: [gateOk],
        verdict: { decision: 'approve', summary: 'ok', findings: [] },
      });
    } else throw new Error(`unexpected ${payload.role} drop`);
  }
  // One more pass posts the last review.
  await h.reconcile();
  expect(listWorkItems(h.db, 'main', 'pr_open')).toHaveLength(5);
  expect(h.queuedRoles()).toEqual([]);
  return h;
}

const prOf = (h: Harness, n: number): number => {
  const pr = getPullRequest(h.db, n);
  if (!pr) throw new Error(`no PR for item ${n}`);
  return pr.number;
};

/** `preflight` fails on item `n`'s head with `annotations`. */
function preflightFails(h: Harness, n: number, annotations: CheckAnnotation[]): void {
  const checkRunId = 900 + n;
  h.forge.state.checks.set(headN(n), {
    state: 'failure',
    names: ['ci', 'preflight'],
    failed: [{ name: 'preflight', conclusion: 'failure', checkRunId, app: 'github-actions' }],
  });
  h.forge.state.annotations.set(checkRunId, annotations);
}

const green = (h: Harness, n: number): void =>
  void h.forge.state.checks.set(headN(n), { state: 'success', names: ['ci', 'preflight'] });

const sharedBriefings = (h: Harness, state?: 'open' | 'withdrawn') =>
  listBriefings(h.db, { zoneId: 'main', ...(state ? { state } : {}) }).filter(
    (b) => b.kind === 'shared_failure',
  );

const roleRows = (h: Harness, role: string) =>
  h.db
    .prepare(`SELECT work_item_id AS itemId FROM drops WHERE role = ? ORDER BY rowid`)
    .all(role) as {
    itemId: number;
  }[];

describe('a CI failure shared by 4 open PRs (#991)', () => {
  test('one briefing; no heal, no budget, no implement; a green PR merges; recovery heals', async () => {
    const h = await fivePrs();
    for (const n of [1, 2, 3, 4]) preflightFails(h, n, [failing, exitLine]);
    green(h, 5);
    h.forge.state.addIssue({ ...issue(6), authorType: 'User' });
    const implementsBefore = roleRows(h, 'implement').length;

    await h.reconcile();
    const open = sharedBriefings(h, 'open');
    expect(open).toHaveLength(1);
    const prs = [1, 2, 3, 4].map((n) => prOf(h, n));
    expect(open[0]).toMatchObject({
      kind: 'shared_failure',
      source: 'server',
      subject: expect.stringMatching(/^shared-failure:preflight:[0-9a-f]{8}$/),
      decision:
        '4 open PRs fail preflight at src/a.test.ts:177. The cause is likely on the default branch or in CI, not in these PRs.',
      options: [expect.objectContaining({ effect: 'none' })],
    });
    for (const n of prs) expect(open[0]?.why).toContain(`#${n}`);
    // No heal drop and no heal budget for the four; each waits with the reason, not parked.
    expect(roleRows(h, 'heal')).toEqual([]);
    for (const n of [1, 2, 3, 4]) {
      expect(getAttempts(h.db, n, 'heal').count).toBe(0);
      expect(getWorkItem(h.db, n)).toMatchObject({ state: 'pr_open', reason: REASON });
    }
    // No implement starts for the ready issue: it says why.
    expect(roleRows(h, 'implement')).toHaveLength(implementsBefore);
    const ready = listWorkItems(h.db, 'main', 'ready');
    expect(ready.map((i) => i.issueNumber)).toEqual([6]);
    expect(ready[0]?.reason).toBe(REASON);
    // The green, approved PR merges meanwhile.
    expect(h.forge.state.merges.map((m) => m.number)).toEqual([prOf(h, 5)]);
    expect(getWorkItem(h.db, 5)?.state).toBe('done');

    // Idempotent: another pass on the same state leaves exactly one briefing, still open.
    h.at(1);
    await h.reconcile();
    expect(sharedBriefings(h)).toHaveLength(1);
    expect(sharedBriefings(h, 'open')).toHaveLength(1);
    expect(roleRows(h, 'heal')).toEqual([]);
    expect(roleRows(h, 'implement')).toHaveLength(implementsBefore);

    // Recovery: two PRs go green; the other two still fail. Withdrawn, and each failing one heals.
    green(h, 1);
    green(h, 2);
    h.at(1);
    await h.reconcile();
    expect(sharedBriefings(h, 'open')).toEqual([]);
    expect(sharedBriefings(h, 'withdrawn')).toHaveLength(1);
    expect(roleRows(h, 'heal').map((r) => r.itemId)).toEqual([3, 4]);
    for (const n of [3, 4]) {
      expect(getAttempts(h.db, n, 'heal').count).toBe(1);
      expect(getWorkItem(h.db, n)?.reason).toBeNull();
    }
    // Implements resume on the same pass.
    expect(roleRows(h, 'implement')).toHaveLength(implementsBefore + 1);
  });

  test('3 PRs failing at different lines: no briefing, normal heals', async () => {
    const h = await fivePrs();
    for (const n of [1, 2, 3]) preflightFails(h, n, [{ ...failing, startLine: 100 + n }]);
    await h.reconcile();
    expect(sharedBriefings(h)).toEqual([]);
    expect(roleRows(h, 'heal').map((r) => r.itemId)).toEqual([1, 2, 3]);
  });

  test('only exit-code annotations: no signature, normal heals', async () => {
    const h = await fivePrs();
    for (const n of [1, 2, 3, 4]) preflightFails(h, n, [exitLine]);
    await h.reconcile();
    expect(sharedBriefings(h)).toEqual([]);
    expect(roleRows(h, 'heal').map((r) => r.itemId)).toEqual([1, 2, 3, 4]);
  });

  test('a pass with a failed read keeps the briefing and its holds: no heal, no second briefing', async () => {
    const h = await fivePrs();
    for (const n of [1, 2, 3]) preflightFails(h, n, [failing]);
    await h.reconcile();
    expect(sharedBriefings(h, 'open')).toHaveLength(1);
    const reason = 'waiting: shared CI failure (preflight) on 3 PRs';

    const author = h.forge.author;
    const readAnnotations = author.checkAnnotations.bind(author);
    const readChecks = author.checksFor.bind(author);
    const stillHeld = () => {
      expect(sharedBriefings(h)).toHaveLength(1);
      expect(sharedBriefings(h, 'open')).toHaveLength(1);
      expect(roleRows(h, 'heal')).toEqual([]);
      for (const n of [1, 2, 3]) {
        expect(getAttempts(h.db, n, 'heal').count).toBe(0);
        expect(getWorkItem(h.db, n)).toMatchObject({ state: 'pr_open', reason });
      }
    };

    // Item 3's annotation read fails: only 2 PRs show the signature this pass.
    author.checkAnnotations = async (id) => {
      if (id === 903) throw Object.assign(new Error('boom'), { status: 502 });
      return readAnnotations(id);
    };
    h.at(1);
    await h.reconcile();
    stillHeld();
    author.checkAnnotations = readAnnotations;

    // Item 2's checks read fails.
    author.checksFor = async (sha) => {
      if (sha === headN(2)) throw Object.assign(new Error('boom'), { status: 502 });
      return readChecks(sha);
    };
    h.at(1);
    await h.reconcile();
    stillHeld();
    author.checksFor = readChecks;

    // Reads recover: still the one briefing, not a second row.
    h.at(1);
    await h.reconcile();
    stillHeld();
  });
});
