/**
 * Spec §16 failure classes, driven end to end through the harness (server routes, reconcile, the
 * fake forge with both identities). Each test checks the visible end state and the forge call log.
 */
import type { DropResult, GateResult, Verdict } from '@jumpmaster/protocol';
import { describe, expect, test } from 'vitest';
import {
  activeDropFor,
  getAttempts,
  getCheckRestart,
  getPullRequest,
  getUsageState,
  insertOutbox,
  insertVerdict,
  listDrops,
  listOutbox,
  setAttempts,
  setZoneMode,
  verdictsForHead,
} from '../db/repo.js';
import { expireLeases } from '../leases.js';
import { markPendingUnknown, opKeys } from '../outbox.js';
import { usageCfg } from '../test/fixtures.js';
import { type Harness, harness, toApproved, toPrOpen } from '../test/flowHarness.js';
import { workItem } from '../test/helpers.js';
import { dispatchGate } from '../usage.js';
import { MAX_LOST_REFUNDS } from './budgets.js';
import { HOLD_REASON, OVERRIDE_HINT } from './decide.js';

const gateOk: GateResult = {
  name: 'test',
  exitCode: 0,
  durationMs: 10,
  timedOut: false,
  outputTail: '',
};
const approve: Verdict = { decision: 'approve', summary: 'ok', findings: [] };
const changes: Verdict = {
  decision: 'request_changes',
  summary: 'needs work',
  findings: [{ severity: 'major', file: 'src/a.ts', detail: 'handle the empty case' }],
};
const reviewed = (verdict: Verdict): DropResult => ({
  status: 'completed',
  gates: [gateOk],
  verdict,
});
const implemented = (headSha: string): DropResult => ({
  status: 'completed',
  headSha,
  gates: [gateOk],
});

const issue = (n: number) => ({
  number: n,
  title: `Issue ${n}`,
  body: 'b',
  author: 'human',
  labels: ['agent-ready'],
  createdAt: `2026-01-01T00:00:0${n}.000Z`,
});

const count = (h: Harness, method: string, identity?: 'author' | 'reviewer'): number =>
  [...h.forge.author.calls, ...h.forge.reviewer.calls].filter(
    (c) => c.method === method && (identity === undefined || c.identity === identity),
  ).length;
const item = (h: Harness, id = 1) => workItem(h.db, id);
const requireCi = (h: Harness, checks: string[] = ['ci']): void => {
  for (const id of ['author', 'reviewer'] as const) {
    const r = h.forge.state.rules[id];
    if (r.kind === 'ok') r.rules.requiredChecks = checks;
  }
};

/** Review RC on `sha`, then a heal drop is queued. */
async function toHealQueued(h: Harness, sha: string): Promise<void> {
  await toPrOpen(h, sha);
  await h.reconcile();
  await h.finishDrop('review', reviewed(changes));
  await h.reconcile();
}

describe('§16 outbox and merge', () => {
  test('5xx after a successful merge: exactly one merge; outcome read back', async () => {
    const h = await harness();
    await toApproved(h, '7368613100000000000000000000000000000000');
    h.forge.author.failNext('merge', '5xx-after-success');
    await h.reconcile();
    await h.reconcile();
    expect(h.forge.state.merges).toHaveLength(1);
    expect(count(h, 'merge')).toBe(1);
    expect(item(h)).toMatchObject({ state: 'done', reason: 'merged' });
  });

  test('server restart with a pending merge: pending row read back after restart; no second merge', async () => {
    const h = await harness();
    await toApproved(h, '7368613100000000000000000000000000000000');
    // The process died after the forge merged but before the row left `pending`.
    await h.forge.author.merge(1, {
      sha: '7368613100000000000000000000000000000000',
      title: 'Issue 1',
      message: 'Closes #1',
    });
    insertOutbox(h.db, {
      id: 'op-m',
      opKey: opKeys.merge(1, '7368613100000000000000000000000000000000'),
      kind: 'merge',
      workItemId: 1,
      zoneId: 'main',
      payloadJson: JSON.stringify({
        pr: 1,
        sha: '7368613100000000000000000000000000000000',
        title: 'Issue 1',
        message: 'Closes #1',
      }),
      state: 'pending',
      createdAt: h.now().toISOString(),
    });
    markPendingUnknown(h.db, h.now());
    await h.reconcile();
    expect(count(h, 'merge')).toBe(1);
    expect(item(h)).toMatchObject({ state: 'done', reason: 'merged' });
  });

  test('merge rejected (405): parks merge rejected; never re-merges', async () => {
    const h = await harness();
    await toApproved(h, '7368613100000000000000000000000000000000');
    h.forge.author.failNext('merge', { status: 405, message: 'not mergeable' });
    await h.reconcile();
    await h.reconcile();
    await h.reconcile();
    expect(item(h).state).toBe('parked');
    expect(item(h).reason).toMatch(/^merge rejected/);
    expect(count(h, 'merge')).toBe(1);
  });

  test('outbox never resolves: unknown merge row fails at the deadline, then parks', async () => {
    const h = await harness();
    await toApproved(h, '7368613100000000000000000000000000000000');
    h.forge.author.failNext('merge', 'throw');
    await h.reconcile();
    expect(listOutbox(h.db, ['unknown'])).toHaveLength(1);
    await h.reconcile();
    expect(item(h).state).toBe('pr_open');
    h.at(h.zone.ciDeadlineMinutes + 5);
    await h.reconcile();
    await h.reconcile();
    expect(item(h).state).toBe('parked');
    expect(item(h).reason).toMatch(/^merge rejected/);
    expect(count(h, 'merge')).toBe(1);
  });

  test('restore from an older backup: adopts unknown PRs; nothing merged twice', async () => {
    const h = await harness();
    await toApproved(h, '7368613100000000000000000000000000000000');
    await h.reconcile();
    await h.reconcile();
    expect(h.forge.state.merges).toHaveLength(1);
    h.forge.state.addPull({
      number: 5,
      headRef: 'agent/issue-1',
      headSha: '7368613900000000000000000000000000000000',
      author: 'author-bot',
    });
    h.forge.state.pulls.get(5)!.state = 'closed';
    h.wipeDbKeepIssues();
    for (let i = 0; i < 3; i++) await h.reconcile();
    expect(h.forge.state.merges).toHaveLength(1);
    expect(count(h, 'merge')).toBe(1);
  });
});

describe('§16 drops and results', () => {
  test('partitioned trooper / second lease: stale epoch result rejected; one PR', async () => {
    const h = await harness();
    await h.reconcile();
    const first = await h.lease();
    h.at(10);
    expireLeases(h.db, h.now(), usageCfg, () => 0);
    await h.reconcile();
    const second = await h.lease();
    expect(second.payload.role).toBe('implement');
    expect(second.dropId).not.toBe(first.dropId);
    h.forge.state.branches.set('agent/issue-1', '7368613100000000000000000000000000000000');
    expect(
      await h.postResult(
        first.dropId,
        first.epoch,
        implemented('7368613100000000000000000000000000000000'),
      ),
    ).toBe(409);
    expect(
      await h.postResult(
        second.dropId,
        second.epoch,
        implemented('7368613100000000000000000000000000000000'),
      ),
    ).toBe(204);
    expect(h.forge.state.pulls.size).toBe(1);
    expect(count(h, 'findOrCreatePullRequest', 'author')).toBe(1);
  });

  test('duplicate result post: one verdict, one review', async () => {
    const h = await harness();
    await toPrOpen(h, '7368613100000000000000000000000000000000');
    await h.reconcile();
    const { dropId, epoch } = await h.lease();
    expect(await h.postResult(dropId, epoch, reviewed(approve))).toBe(204);
    await h.postResult(dropId, epoch, reviewed(approve));
    expect(h.db.prepare('SELECT COUNT(*) AS n FROM verdicts').get()).toEqual({ n: 1 });
    expect(count(h, 'createReview', 'reviewer')).toBe(1);
  });

  test('implement ends without a PR: no_changes parks after maxNoChange', async () => {
    const h = await harness();
    for (let i = 0; i <= h.zone.budgets.maxNoChange; i++) {
      await h.reconcile();
      await h.finishDrop('implement', { status: 'no_changes', gates: [] });
    }
    expect(item(h)).toMatchObject({ state: 'parked', reason: 'no_changes' });
    expect(count(h, 'findOrCreatePullRequest')).toBe(0);
  });

  test("Jumpmaster's own comments and reviews never reset or change a fingerprint", async () => {
    const h = await harness();
    h.forge.state.trusted.push('author-bot', 'reviewer-bot');
    await toHealQueued(h, '7368613100000000000000000000000000000000');
    const before = getAttempts(h.db, 1, 'heal');
    h.forge.state.review({
      author: 'author-bot',
      state: 'CHANGES_REQUESTED',
      body: 'bot',
      commitId: '7368613100000000000000000000000000000000',
    });
    h.forge.state.review({
      author: 'reviewer-bot',
      state: 'COMMENTED',
      body: 'note',
      commitId: '7368613100000000000000000000000000000000',
    });
    await h.finishDrop('heal', { status: 'no_changes', gates: [] });
    await h.reconcile();
    const after = getAttempts(h.db, 1, 'heal');
    expect(after.lastFingerprint).toBe(before.lastFingerprint);
    expect(after.count).toBe(before.count + 1);
  });

  test('implement interrupted: resumes with resume:true; three interruptions park', async () => {
    const h = await harness();
    await h.reconcile();
    await h.finishDrop('implement', {
      status: 'interrupted',
      headSha: '636b310000000000000000000000000000000000',
      gates: [],
    });
    const { payload, dropId, epoch } = await h.lease();
    expect(payload).toMatchObject({
      role: 'implement',
      resume: true,
      resumeSha: '636b310000000000000000000000000000000000',
    });
    await h.postResult(dropId, epoch, {
      status: 'interrupted',
      headSha: '636b320000000000000000000000000000000000',
      gates: [],
    });
    await h.finishDrop('implement', {
      status: 'interrupted',
      headSha: '636b330000000000000000000000000000000000',
      gates: [],
    });
    expect(item(h)).toMatchObject({ state: 'parked', reason: 'budget exhausted: resume' });
  });

  test('claim race: one active drop per item under concurrent enqueue', async () => {
    const h = await harness();
    await Promise.all([h.reconcile(), h.reconcile(), h.reconcile()]);
    expect(h.queuedRoles()).toEqual(['implement']);
    await toPrOpen(await harness(), 'f'.repeat(40)); // sanity: harness still usable
  });

  test('dead in_flight: create_pr 5xx with no PR: item resumes after the row fails', async () => {
    const h = await harness();
    await h.reconcile();
    h.forge.author.failNext('findOrCreatePullRequest', '5xx');
    await h.finishDrop('implement', implemented('7368613100000000000000000000000000000000'));
    expect(item(h).state).toBe('in_flight');
    await h.reconcile();
    expect(h.queuedRoles()).toEqual([]);
    h.at(h.zone.ciDeadlineMinutes + 5);
    await h.reconcile();
    await h.reconcile();
    const { payload } = await h.lease();
    expect(payload).toMatchObject({
      role: 'implement',
      resume: true,
      resumeSha: '7368613100000000000000000000000000000000',
    });
  });
});

describe('lost drops give their attempt back (#1085)', () => {
  test('two lost reviews on one head, then a completed one: merges, never parks', async () => {
    const h = await harness();
    const sha = '7368613100000000000000000000000000000000';
    await toPrOpen(h, sha);
    for (let i = 0; i < 2; i++) {
      await h.reconcile();
      expect(h.queuedRoles()).toEqual(['review']);
      await h.lease();
      // The stick went to sleep: its lease runs out.
      h.at(2);
      expect(expireLeases(h.db, h.now(), usageCfg, () => 0)).toBe(1);
      await h.reconcile();
      expect(item(h).state).toBe('pr_open');
    }
    expect(await h.finishDrop('review', reviewed(approve))).toBe(204);
    await h.reconcile();
    await h.reconcile();
    expect(item(h)).toMatchObject({ state: 'done', reason: 'merged' });
    expect(h.forge.state.merges).toHaveLength(1);
  });

  test('after MAX_LOST_REFUNDS lost reviews in a row, further ones are charged and the item parks', async () => {
    const h = await harness();
    const sha = '7368613100000000000000000000000000000000';
    await toPrOpen(h, sha);
    let lost = 0;
    while (item(h).state === 'pr_open' && lost < 20) {
      await h.reconcile();
      if (item(h).state !== 'pr_open') break;
      expect(h.queuedRoles()).toEqual(['review']);
      await h.lease();
      h.at(2);
      expect(expireLeases(h.db, h.now(), usageCfg, () => 0)).toBe(1);
      lost++;
      await h.reconcile();
    }
    expect(item(h)).toMatchObject({ state: 'parked', reason: 'budget exhausted: review' });
    // The first five were given back; the review limit was spent by the ones after.
    expect(lost).toBeGreaterThan(MAX_LOST_REFUNDS);
    expect(getAttempts(h.db, item(h).id, 'lost').count).toBe(MAX_LOST_REFUNDS);
  });
});

describe('§16 closed issues', () => {
  test('landed: closed issue with the work on base is done', async () => {
    const h = await harness();
    await toPrOpen(h, '7368613100000000000000000000000000000000');
    h.forge.state.compares.set('main...7368613100000000000000000000000000000000', {
      aheadBy: 0,
      behindBy: 0,
      baseSha: 'b',
      mergeBaseSha: 'b',
    });
    h.forge.state.closeIssue(1);
    await h.reconcile();
    expect(item(h)).toMatchObject({ state: 'done', reason: 'already on base' });
    expect(count(h, 'merge')).toBe(0);
  });

  test('not landed: parks issue closed', async () => {
    const h = await harness();
    await toPrOpen(h, '7368613100000000000000000000000000000000');
    h.forge.state.closeIssue(1);
    await h.reconcile();
    expect(item(h)).toMatchObject({ state: 'parked', reason: 'issue closed' });
  });

  test('conflicted: parks issue closed without a resolve', async () => {
    const h = await harness();
    await toPrOpen(h, '7368613100000000000000000000000000000000');
    h.forge.state.compares.set('main...7368613100000000000000000000000000000000', {
      aheadBy: 1,
      behindBy: 3,
      baseSha: 'b2',
      mergeBaseSha: 'b',
    });
    h.forge.state.closeIssue(1);
    await h.reconcile();
    expect(item(h)).toMatchObject({ state: 'parked', reason: 'issue closed' });
    expect(h.queuedRoles()).not.toContain('resolve');
  });

  test('branch gone: parks issue closed', async () => {
    const h = await harness();
    await toPrOpen(h, '7368613100000000000000000000000000000000');
    h.forge.state.branches.delete('agent/issue-1');
    h.forge.state.closeIssue(1);
    await h.reconcile();
    expect(item(h)).toMatchObject({ state: 'parked', reason: 'issue closed' });
  });

  test('never blocks dispatch of another ready item', async () => {
    const h = await harness({ issues: [issue(1), issue(2)] });
    await toPrOpen(h, '7368613100000000000000000000000000000000');
    h.forge.state.closeIssue(1);
    await h.reconcile();
    expect(item(h, 1).state).toBe('parked');
    const { payload } = await h.lease();
    expect(payload).toMatchObject({ role: 'implement', issue: { number: 2 } });
  });
});

describe('§16 reviews and heals', () => {
  test("stale CHANGES_REQUESTED on an old SHA: one review, then park 'human block stands'; no merge call", async () => {
    const h = await harness();
    await toPrOpen(h, '7368613100000000000000000000000000000000');
    h.forge.state.review({
      author: 'alice',
      state: 'CHANGES_REQUESTED',
      body: 'no',
      commitId: '7368613100000000000000000000000000000000',
    });
    h.forge.state.setHead(1, '7368613200000000000000000000000000000000');
    await h.reconcile();
    expect(h.queuedRoles()).toEqual(['review']);
    await h.finishDrop('review', reviewed(approve));
    await h.reconcile();
    await h.reconcile();
    expect(item(h)).toMatchObject({ state: 'parked', reason: 'human block stands' });
    expect(count(h, 'merge')).toBe(0);
    expect(h.db.prepare("SELECT COUNT(*) AS n FROM drops WHERE role = 'review'").get()).toEqual({
      n: 1,
    });
  });

  test('heal that pushes nothing: never reaches approval; parks on the second identical try', async () => {
    const h = await harness();
    await toHealQueued(h, '7368613100000000000000000000000000000000');
    for (let i = 0; i < h.zone.budgets.maxHeal + 2 && item(h).state === 'pr_open'; i++) {
      if (h.queuedRoles().includes('heal'))
        await h.finishDrop('heal', { status: 'no_changes', gates: [] });
      await h.reconcile();
    }
    expect(item(h)).toMatchObject({
      state: 'parked',
      reason: 'heal made no changes for the same findings',
    });
    expect(h.db.prepare("SELECT COUNT(*) AS n FROM drops WHERE role = 'heal'").get()).toEqual({
      n: 2,
    });
    expect(count(h, 'merge')).toBe(0);
    const approvals = h.forge.state.reviews.filter((r) => r.state === 'APPROVED');
    expect(approvals).toHaveLength(0);
  });

  test('waiver: marking a criterion (manual) and adding the retry label reviews the same head afresh', async () => {
    const issues = [{ ...issue(1), body: '- [ ] works in a browser' }];
    const h = await harness({ issues });
    await toHealQueued(h, '7368613100000000000000000000000000000000');
    await h.finishDrop('heal', { status: 'no_changes', gates: [] });
    await h.reconcile();
    await h.finishDrop('heal', { status: 'no_changes', gates: [] });
    await h.reconcile();
    expect(item(h)).toMatchObject({
      state: 'parked',
      reason: 'heal made no changes for the same findings',
    });
    issues[0]!.body = '- [ ] works in a browser (manual)';
    h.forge.state.setLabels(1, ['agent-ready', 'agent-retry']);
    await h.reconcile();
    await h.reconcile();
    expect(h.queuedRoles()).toEqual(['review']);
    const { payload } = await h.lease();
    expect(payload).toMatchObject({
      role: 'review',
      pr: { headSha: '7368613100000000000000000000000000000000' },
    });
    expect(payload.prompt).toContain('works in a browser (manual)');
  });

  test('a heal that answers review findings with evidence gets re-reviews, bounded by the review budget', async () => {
    const h = await harness();
    await toHealQueued(h, '7368613100000000000000000000000000000000');
    for (let i = 0; i < 10 && item(h).state === 'pr_open'; i++) {
      const role = h.queuedRoles()[0];
      if (role === 'heal') {
        await h.finishDrop('heal', {
          status: 'no_changes',
          summary: 'ran it: 3 passed',
          gates: [],
        });
      } else if (role === 'review') {
        const l = await h.lease();
        expect(l.payload.prompt).toContain('ran it: 3 passed');
        await h.postResult(l.dropId, l.epoch, reviewed(changes));
      }
      await h.reconcile();
    }
    expect(item(h)).toMatchObject({ state: 'parked', reason: 'budget exhausted: review' });
    expect(h.db.prepare("SELECT COUNT(*) AS n FROM drops WHERE role = 'review'").get()).toEqual({
      n: h.zone.budgets.maxReviewRepeat,
    });
    expect(count(h, 'merge')).toBe(0);
  });

  test('a failed PR read during a retry skips the item without consuming the label', async () => {
    const h = await harness();
    await toHealQueued(h, '7368613100000000000000000000000000000000');
    await h.finishDrop('heal', { status: 'no_changes', gates: [] });
    await h.reconcile();
    await h.finishDrop('heal', { status: 'no_changes', gates: [] });
    await h.reconcile();
    expect(item(h).state).toBe('parked');
    h.forge.state.setLabels(1, ['agent-ready', 'agent-retry']);
    h.forge.author.failNext('getPull', 'throw');
    await h.sync();
    expect(item(h)).toMatchObject({ state: 'parked', retryLabelSeen: false });
    expect(getAttempts(h.db, 1, 'heal_no_change').count).toBe(1);
    expect(getPullRequest(h.db, 1)?.state).toBe('open');
    await h.reconcile();
    await h.reconcile();
    expect(item(h)).toMatchObject({ state: 'pr_open', prNumber: 1 });
    expect(h.queuedRoles()).toEqual(['review']);
    expect(h.forge.state.pulls.size).toBe(1);
  });

  test('the retry label never leaves a stale approve standing alone on a request-changes head', async () => {
    const h = await harness();
    await toHealQueued(h, '7368613100000000000000000000000000000000');
    insertVerdict(h.db, {
      id: 'v-late',
      workItemId: 1,
      headSha: '7368613100000000000000000000000000000000',
      decision: 'approve',
      forced: false,
      summary: 'ok now',
      findingsJson: '[]',
      gatesJson: '[]',
      createdAt: h.at(1).toISOString(),
    });
    await h.finishDrop('heal', { status: 'no_changes', gates: [] });
    await h.reconcile();
    await h.finishDrop('heal', { status: 'no_changes', gates: [] });
    await h.reconcile();
    expect(item(h).state).toBe('parked');
    h.forge.state.setLabels(1, ['agent-ready', 'agent-retry']);
    await h.reconcile();
    await h.reconcile();
    expect(h.queuedRoles()).toEqual(['review']);
    expect(count(h, 'merge')).toBe(0);
  });

  test('reviewer blocked SHA X, then the same SHA is approved: never merges', async () => {
    const h = await harness();
    await toHealQueued(h, '7368613100000000000000000000000000000000');
    insertVerdict(h.db, {
      id: 'v-late',
      workItemId: 1,
      headSha: '7368613100000000000000000000000000000000',
      decision: 'approve',
      forced: false,
      summary: 'ok now',
      findingsJson: '[]',
      gatesJson: '[]',
      createdAt: h.at(1).toISOString(),
    });
    await h.finishDrop('heal', { status: 'no_changes', gates: [] });
    await h.reconcile();
    await h.reconcile();
    expect(count(h, 'merge')).toBe(0);
    expect(h.forge.state.merges).toEqual([]);
  });

  test('head moved under review: re-decided, not parked', async () => {
    const h = await harness();
    await toPrOpen(h, '7368613100000000000000000000000000000000');
    await h.reconcile();
    const { dropId, epoch } = await h.lease();
    h.forge.state.setHead(1, '7368613200000000000000000000000000000000');
    await h.postResult(dropId, epoch, reviewed(approve));
    await h.reconcile();
    expect(item(h).state).toBe('pr_open');
    expect(h.queuedRoles()).toEqual(['review']);
    expect(count(h, 'merge')).toBe(0);
  });

  test('head moved under heal: re-decided, not parked', async () => {
    const h = await harness();
    await toHealQueued(h, '7368613100000000000000000000000000000000');
    h.forge.state.setHead(1, '7368613200000000000000000000000000000000');
    await h.finishDrop('heal', {
      status: 'failed',
      reason: 'head moved: expected sha1 got sha2',
      gates: [],
    });
    await h.reconcile();
    expect(item(h).state).toBe('pr_open');
    expect(h.queuedRoles()).toEqual(['review']);
  });

  test('untrusted or bot CHANGES_REQUESTED is ignored', async () => {
    const h = await harness();
    await toApproved(h, '7368613100000000000000000000000000000000');
    h.forge.state.review({
      author: 'mallory',
      state: 'CHANGES_REQUESTED',
      body: 'x',
      commitId: '7368613100000000000000000000000000000000',
    });
    h.forge.state.review({
      author: 'author-bot',
      state: 'CHANGES_REQUESTED',
      body: 'y',
      commitId: '7368613100000000000000000000000000000000',
    });
    await h.reconcile();
    await h.reconcile();
    expect(h.forge.state.merges.map((m) => m.sha)).toEqual([
      '7368613100000000000000000000000000000000',
    ]);
  });

  test('a failed trust lookup waits instead of dropping the block; never merges', async () => {
    const h = await harness();
    await toApproved(h, '7368613100000000000000000000000000000000');
    h.forge.state.review({
      author: 'alice',
      state: 'CHANGES_REQUESTED',
      body: 'x',
      commitId: '7368613100000000000000000000000000000000',
    });
    const real = h.forge.author.isTrusted;
    let down = true;
    h.forge.author.isTrusted = async (login) => {
      if (login === 'alice' && down) throw new Error('fake 502 in isTrusted');
      return real(login);
    };
    await h.reconcile();
    await h.reconcile();
    expect(count(h, 'merge')).toBe(0);
    expect(item(h).state).toBe('pr_open');
    down = false;
    await h.reconcile();
    expect(h.queuedRoles()).toEqual(['heal']);
    expect(count(h, 'merge')).toBe(0);
  });
});

describe('§16 hostile PR content', () => {
  const pkg = (test: string, dev: Record<string, string> = { vitest: '^3.0.0' }) =>
    JSON.stringify({ scripts: { test }, devDependencies: dev });
  const lock = JSON.stringify({ lockfileVersion: 3, packages: {} });

  async function withFiles(paths: string[]): Promise<Harness> {
    const h = await harness();
    await toPrOpen(h, '7368613100000000000000000000000000000000');
    h.forge.state.pullFiles.set(1, { files: paths.map((path) => ({ path })), complete: true });
    return h;
  }

  test('protected path parks', async () => {
    const h = await withFiles(['.github/workflows/ci.yml']);
    await h.reconcile();
    expect(item(h)).toMatchObject({
      state: 'parked',
      reason: 'protected path: .github/workflows/ci.yml',
    });
    expect(h.queuedRoles()).toEqual([]);
  });

  test("rewriting the test script parks 'gate script changed'", async () => {
    const h = await withFiles(['package.json']);
    h.forge.state.files.set('base0:package.json', pkg('vitest run'));
    h.forge.state.files.set('7368613100000000000000000000000000000000:package.json', pkg('true'));
    await h.reconcile();
    expect(item(h)).toMatchObject({
      state: 'parked',
      reason: `gate script changed: test${OVERRIDE_HINT}`,
    });
  });

  test('a maintainer approval of the head lifts a gate park and the PR is reviewed', async () => {
    const h = await withFiles(['package.json']);
    h.forge.state.maintainers = ['alice'];
    h.forge.state.files.set('base0:package.json', pkg('vitest run'));
    h.forge.state.files.set(
      '7368613100000000000000000000000000000000:package.json',
      pkg('vitest run --bail'),
    );
    await h.reconcile();
    expect(item(h).state).toBe('parked');
    h.forge.state.review({
      author: 'alice',
      state: 'APPROVED',
      commitId: '7368613100000000000000000000000000000000',
    });
    await h.sync();
    expect(item(h).state).toBe('pr_open');
    await h.reconcile();
    expect(h.queuedRoles()).toEqual(['review']);
  });

  test('a maintainer approval of an older head does not lift a gate park', async () => {
    const h = await withFiles(['package.json']);
    h.forge.state.maintainers = ['alice'];
    h.forge.state.review({
      author: 'alice',
      state: 'APPROVED',
      commitId: '7368613100000000000000000000000000000000',
    });
    h.forge.state.setHead(1, '7368613200000000000000000000000000000000');
    h.forge.state.files.set('base0:package.json', pkg('vitest run'));
    h.forge.state.files.set(
      '7368613200000000000000000000000000000000:package.json',
      pkg('vitest run --bail'),
    );
    await h.reconcile();
    await h.sync();
    expect(item(h)).toMatchObject({
      state: 'parked',
      reason: `gate script changed: test${OVERRIDE_HINT}`,
    });
    expect(h.queuedRoles()).toEqual([]);
  });

  test('an unchanged gate park costs one review read per sync pass, not a snapshot', async () => {
    const h = await withFiles(['package.json']);
    h.forge.state.maintainers = ['alice'];
    h.forge.state.files.set('base0:package.json', pkg('vitest run'));
    h.forge.state.files.set(
      '7368613100000000000000000000000000000000:package.json',
      pkg('vitest run --bail'),
    );
    await h.reconcile();
    expect(item(h).state).toBe('parked');
    const snapshotReads = () => count(h, 'compare') + count(h, 'listPullFiles');
    const before = { reviews: count(h, 'listReviews'), snap: snapshotReads() };
    await h.sync();
    await h.sync();
    expect(count(h, 'listReviews') - before.reviews).toBe(2);
    expect(snapshotReads()).toBe(before.snap);
    expect(item(h).state).toBe('parked');
    // A new review is re-decided at once.
    h.forge.state.review({
      author: 'alice',
      state: 'APPROVED',
      commitId: '7368613100000000000000000000000000000000',
    });
    await h.sync();
    expect(snapshotReads()).toBeGreaterThan(before.snap);
    expect(item(h).state).toBe('pr_open');
  });

  test('an unchanged gate park is re-decided at most hourly', async () => {
    const h = await withFiles(['package.json']);
    h.forge.state.files.set('base0:package.json', pkg('vitest run'));
    h.forge.state.files.set(
      '7368613100000000000000000000000000000000:package.json',
      pkg('vitest run --bail'),
    );
    await h.reconcile();
    const snapshotReads = () => count(h, 'compare') + count(h, 'listPullFiles');
    const before = snapshotReads();
    h.at(30);
    await h.sync();
    expect(snapshotReads()).toBe(before);
    h.at(31);
    await h.sync();
    expect(snapshotReads()).toBeGreaterThan(before);
    expect(item(h).state).toBe('parked');
  });

  test('a maintainer approval does not lift a protected-path park', async () => {
    const h = await withFiles(['pnpm-workspace.yaml']);
    h.forge.state.maintainers = ['alice'];
    h.forge.state.review({
      author: 'alice',
      state: 'APPROVED',
      commitId: '7368613100000000000000000000000000000000',
    });
    await h.reconcile();
    await h.sync();
    expect(item(h)).toMatchObject({
      state: 'parked',
      reason: 'protected path: pnpm-workspace.yaml',
    });
  });

  test("an npm: alias for the runner parks 'gate tool changed'", async () => {
    const h = await withFiles(['package.json', 'package-lock.json']);
    h.forge.state.files.set('base0:package.json', pkg('vitest run'));
    h.forge.state.files.set(
      '7368613100000000000000000000000000000000:package.json',
      pkg('vitest run', { vitest: 'npm:evil@1.0.0' }),
    );
    h.forge.state.files.set('base0:package-lock.json', lock);
    h.forge.state.files.set('7368613100000000000000000000000000000000:package-lock.json', lock);
    await h.reconcile();
    expect(item(h).state).toBe('parked');
    expect(item(h).reason).toMatch(/^gate tool changed: .*vitest/);
  });

  test('base changing a gate script does not park a behind PR', async () => {
    const h = await withFiles(['src/a.ts']);
    h.forge.state.files.set('base0:package.json', pkg('vitest run'));
    h.forge.state.files.set(
      '7368613100000000000000000000000000000000:package.json',
      pkg('vitest run'),
    );
    h.forge.state.files.set('b2:package.json', pkg('vitest run --coverage'));
    h.forge.state.compares.set('main...7368613100000000000000000000000000000000', {
      aheadBy: 1,
      behindBy: 1,
      baseSha: 'b2',
      mergeBaseSha: 'base0',
    });
    await h.reconcile();
    expect(item(h).state).toBe('pr_open');
    expect(h.queuedRoles()).toEqual(['resolve']);
  });
});

describe('§16 PR lifecycle edges', () => {
  test('closed PR, then retry: retry resumes the branch and opens a new PR (create_pr keyed by head)', async () => {
    const h = await harness();
    await toPrOpen(h, '7368613100000000000000000000000000000000');
    h.forge.state.close(1);
    await h.reconcile();
    expect(item(h)).toMatchObject({ state: 'parked', reason: 'pr closed' });
    h.forge.state.setLabels(1, ['agent-ready', 'agent-retry']);
    await h.reconcile();
    const { payload, dropId, epoch } = await h.lease();
    expect(payload).toMatchObject({
      role: 'implement',
      resume: true,
      resumeSha: '7368613100000000000000000000000000000000',
    });
    h.forge.state.branches.set('agent/issue-1', '7368613200000000000000000000000000000000');
    await h.postResult(dropId, epoch, implemented('7368613200000000000000000000000000000000'));
    expect(item(h).state).toBe('pr_open');
    expect([...h.forge.state.pulls.values()].filter((p) => p.state === 'open')).toHaveLength(1);
    expect(listOutbox(h.db, ['done']).map((o) => o.opKey)).toContain(
      opKeys.pr(1, '7368613200000000000000000000000000000000'),
    );
  });

  test("a retried PR at the same SHA is reviewed afresh, never merged on the closed PR's approval", async () => {
    const h = await harness();
    await toPrOpen(h, '7368613100000000000000000000000000000000');
    await h.reconcile();
    const review = await h.lease();
    h.forge.state.close(1); // a human closes PR 1 while its approval is being posted
    await h.postResult(review.dropId, review.epoch, reviewed(approve));
    await h.reconcile();
    expect(item(h)).toMatchObject({ state: 'parked', reason: 'pr closed' });
    h.forge.state.setLabels(1, ['agent-ready', 'agent-retry']);
    await h.reconcile();
    await h.finishDrop('implement', implemented('7368613100000000000000000000000000000000'));
    expect(item(h)).toMatchObject({ state: 'pr_open', prNumber: 2 });
    await h.reconcile();
    expect(h.forge.state.merges).toEqual([]);
    expect(h.queuedRoles()).toEqual(['review']);
  });

  test('orphan (rule 10, agent branch deleted) parks', async () => {
    const h = await harness();
    await toPrOpen(h, '7368613100000000000000000000000000000000');
    h.forge.state.branches.delete('agent/issue-1');
    await h.reconcile();
    expect(item(h)).toMatchObject({ state: 'parked', reason: 'agent branch deleted' });
  });

  test('orphan (rule 4, pr closed) parks', async () => {
    const h = await harness();
    await toPrOpen(h, '7368613100000000000000000000000000000000');
    h.forge.state.close(1);
    await h.reconcile();
    expect(item(h)).toMatchObject({ state: 'parked', reason: 'pr closed' });
  });

  test('a null-SHA preparing PR waits', async () => {
    const h = await harness();
    await toPrOpen(h, '7368613100000000000000000000000000000000');
    h.forge.state.pulls.get(1)!.headSha = null;
    await h.reconcile();
    expect(item(h).state).toBe('pr_open');
    expect(h.queuedRoles()).toEqual([]);
  });

  test('stale conflict flag while the branch contains base: no resolve loop', async () => {
    const h = await harness();
    await toApproved(h, '7368613100000000000000000000000000000000');
    (h.forge.state.pulls.get(1) as unknown as Record<string, unknown>).mergeable = false;
    await h.reconcile();
    await h.reconcile();
    expect(h.queuedRoles()).not.toContain('resolve');
    expect(h.forge.state.merges.map((m) => m.sha)).toEqual([
      '7368613100000000000000000000000000000000',
    ]);
  });

  test('every merge moves base: three approved PRs: clean resolves are free; none parks', async () => {
    const h = await harness({ issues: [issue(1), issue(2), issue(3)] });
    const behindAll = () => {
      for (const p of h.forge.state.pulls.values()) {
        if (p.state === 'open' && p.headSha) {
          h.forge.state.compares.set(`main...${p.headSha}`, {
            aheadBy: 1,
            behindBy: 1,
            baseSha: `b${h.forge.state.merges.length}`,
            mergeBaseSha: 'b0',
          });
        }
      }
    };
    for (let pass = 0; pass < 30 && h.forge.state.merges.length < 3; pass++) {
      const merged = h.forge.state.merges.length;
      await h.reconcile();
      if (h.forge.state.merges.length > merged) behindAll();
      while (h.queuedRoles().length > 0) {
        const { payload, dropId, epoch } = await h.lease();
        if (payload.role === 'implement') {
          const sha = String(payload.issue.number).padStart(40, '0');
          h.forge.state.branches.set(payload.branch, sha);
          await h.postResult(dropId, epoch, implemented(sha));
        } else if (payload.role === 'review') {
          await h.postResult(dropId, epoch, reviewed(approve));
        } else if (payload.role === 'resolve') {
          const sha = `${payload.pr.headSha.slice(0, 37)}e${pass.toString(16).padStart(2, '0')}`;
          h.forge.state.setHead(payload.pr.number, sha);
          await h.postResult(dropId, epoch, {
            status: 'completed',
            headSha: sha,
            mergeOutcome: 'clean',
            gates: [gateOk],
          });
        } else {
          throw new Error(`unexpected ${payload.role}`);
        }
      }
    }
    expect(h.forge.state.merges).toHaveLength(3);
    for (const n of [1, 2, 3]) {
      expect(item(h, n)).toMatchObject({ state: 'done', reason: 'merged' });
      expect(getAttempts(h.db, n, 'resolve').count).toBe(0);
    }
  });

  test('busy base: free resolves stop at maxResolveTotal', async () => {
    const h = await harness();
    await toPrOpen(h, '7368613100000000000000000000000000000000');
    let head = '7368613100000000000000000000000000000000';
    for (let i = 0; i < h.zone.budgets.maxResolveTotal + 2 && item(h).state === 'pr_open'; i++) {
      h.forge.state.compares.set(`main...${head}`, {
        aheadBy: 1,
        behindBy: 1,
        baseSha: `b${i}`,
        mergeBaseSha: 'b',
      });
      await h.reconcile();
      if (!h.queuedRoles().includes('resolve')) break;
      const next = `${'e'.repeat(38)}${i.toString(16).padStart(2, '0')}`;
      await h.finishDrop('resolve', {
        status: 'completed',
        headSha: next,
        mergeOutcome: 'clean',
        gates: [gateOk],
      });
      head = next;
    }
    expect(item(h)).toMatchObject({ state: 'parked', reason: 'budget exhausted: resolve-total' });
  });
});

describe('§16 server-side parks', () => {
  test('unsafe branch protection: parks before any merge call', async () => {
    const h = await harness();
    const r = h.forge.state.rules.author;
    if (r.kind === 'ok') r.rules.viewerCanBypass = true;
    await toPrOpen(h, '7368613100000000000000000000000000000000');
    await h.reconcile();
    expect(item(h).state).toBe('parked');
    expect(item(h).reason).toMatch(/^unsafe branch protection/);
    expect(count(h, 'merge')).toBe(0);
    expect(count(h, 'createReview')).toBe(0);
  });

  test('a required code owner review the reviewer bot cannot give parks with the named fix, before any merge call', async () => {
    const h = await harness();
    for (const id of ['author', 'reviewer'] as const) {
      const r = h.forge.state.rules[id];
      if (r.kind === 'ok') r.rules.requireCodeOwnerReview = true;
    }
    h.forge.state.files.set('main:.github/CODEOWNERS', '* @human\n.github/** @human\n');
    await toPrOpen(h, '7368613100000000000000000000000000000000');
    await h.reconcile();
    expect(item(h).state).toBe('parked');
    expect(item(h).reason).toContain(
      'code owner review blocks the reviewer bot: CODEOWNERS line 1 (*) does not name @reviewer-bot',
    );
    expect(item(h).reason).toContain('name @reviewer-bot on that line');
    expect(count(h, 'merge')).toBe(0);
    // Named on the catch-all, with the protected line people-only: it merges as before.
    h.forge.state.files.set(
      'main:.github/CODEOWNERS',
      '* @human @reviewer-bot\n.github/** @human\n',
    );
    await h.reconcile();
    expect(item(h).reason ?? '').not.toContain('code owner review blocks');
  });

  test('unsafe protection park is cleared by the cause going away', async () => {
    const h = await harness();
    const r = h.forge.state.rules.author;
    if (r.kind === 'ok') r.rules.viewerCanBypass = true;
    await toPrOpen(h, '7368613100000000000000000000000000000000');
    await h.reconcile();
    if (r.kind === 'ok') r.rules.viewerCanBypass = false;
    await h.reconcile();
    expect(item(h).state).toBe('pr_open');
  });

  test('a merge rejected park is retried after an hour, so a cleared human blocker merges', async () => {
    const h = await harness();
    await toApproved(h, '7368613100000000000000000000000000000000');
    h.forge.author.failNext('merge', { status: 405, message: 'unresolved conversations' });
    await h.reconcile();
    await h.reconcile();
    expect(item(h).reason).toMatch(/^merge rejected/);
    h.at(30);
    await h.reconcile();
    expect(item(h).state).toBe('parked');
    expect(count(h, 'merge')).toBe(1);
    h.at(31); // the human resolved the conversation meanwhile
    await h.reconcile();
    await h.reconcile();
    expect(item(h)).toMatchObject({ state: 'done', reason: 'merged' });
    expect(count(h, 'merge')).toBe(2);
  });

  test('merge rejected park is cleared by the retry label', async () => {
    const h = await harness();
    await toApproved(h, '7368613100000000000000000000000000000000');
    h.forge.author.failNext('merge', { status: 405 });
    await h.reconcile();
    await h.reconcile();
    expect(item(h).reason).toMatch(/^merge rejected/);
    h.forge.state.setLabels(1, ['agent-ready', 'agent-retry']);
    await h.reconcile();
    await h.reconcile();
    expect(item(h)).toMatchObject({ state: 'done', reason: 'merged' });
  });

  test('human block park is cleared by the cause going away', async () => {
    const h = await harness();
    await toPrOpen(h, '7368613100000000000000000000000000000000');
    const rc = h.forge.state.review({
      author: 'alice',
      state: 'CHANGES_REQUESTED',
      commitId: 'sha0',
    });
    await h.reconcile();
    await h.finishDrop('review', reviewed(approve));
    await h.reconcile();
    await h.reconcile();
    expect(item(h).reason).toBe('human block stands');
    h.forge.state.review({
      author: 'alice',
      state: 'APPROVED',
      commitId: '7368613100000000000000000000000000000000',
      id: rc.id + 10,
    });
    await h.reconcile();
    expect(item(h).state).not.toBe('parked');
  });

  test('a hold added during a review blocks the approval until it is removed', async () => {
    const h = await harness();
    await toPrOpen(h, '7368613100000000000000000000000000000000');
    await h.reconcile();
    const pull = [...h.forge.state.pulls.values()][0];
    if (!pull) throw new Error('no pull');
    pull.labels = ['JM:Hold'];
    await h.finishDrop('review', reviewed(approve));
    expect(h.forge.state.reviews).toHaveLength(0);
    await h.reconcile();
    expect(item(h)).toMatchObject({ state: 'parked', reason: HOLD_REASON });
    expect(h.forge.state.reviews).toHaveLength(0);
    expect(h.forge.state.merges).toHaveLength(0);
    pull.labels = [];
    await h.sync();
    expect(item(h).state).not.toBe('parked');
    await h.reconcile();
    expect(h.forge.state.reviews.map((r) => r.state)).toEqual(['APPROVED']);
  });

  test('a held PR stays parked through sync and starts no agent work', async () => {
    const h = await harness();
    await toPrOpen(h, '7368613100000000000000000000000000000000');
    const pull = [...h.forge.state.pulls.values()][0];
    if (!pull) throw new Error('no pull');
    pull.labels = ['jm:hold'];
    await h.reconcile();
    expect(item(h)).toMatchObject({ state: 'parked', reason: HOLD_REASON });
    await h.sync();
    await h.reconcile();
    expect(item(h)).toMatchObject({ state: 'parked', reason: HOLD_REASON });
    expect(h.queuedRoles()).toEqual([]);
  });

  test('budgets counted before the run; retry label resets once', async () => {
    const h = await harness();
    await toPrOpen(h, '7368613100000000000000000000000000000000');
    await h.reconcile();
    expect(getAttempts(h.db, 1, 'review').count).toBe(1); // charged at enqueue, before the drop ran
    await h.finishDrop('review', reviewed(changes));
    setAttempts(h.db, 1, 'heal', h.zone.budgets.maxHeal, 'old');
    await h.reconcile();
    expect(item(h)).toMatchObject({ state: 'parked', reason: 'budget exhausted: heal' });
    h.forge.state.setLabels(1, ['agent-ready', 'agent-retry']);
    await h.sync();
    expect(item(h).state).toBe('pr_open');
    expect(getAttempts(h.db, 1, 'heal').count).toBe(0);
    // The retry label clears the request-changes on the head, so it is reviewed afresh first.
    await h.reconcile();
    expect(h.queuedRoles()).toEqual(['review']);
    await h.finishDrop('review', reviewed(changes));
    setAttempts(h.db, 1, 'heal', h.zone.budgets.maxHeal, 'old2');
    await h.reconcile();
    expect(item(h).reason).toBe('budget exhausted: heal');
    await h.sync(); // label still on: no second reset
    expect(item(h).state).toBe('parked');
  });
});

describe('checks GitHub never started (#1082)', () => {
  const SHA = '7368613100000000000000000000000000000000';
  /** Approved, its review posted, on a head with none of its required checks. */
  async function missingChecks(opts: { zone?: Parameters<typeof harness>[0] } = {}) {
    const h = await harness({ zone: { ciRequired: true }, ...opts.zone });
    requireCi(h);
    await toApproved(h, SHA);
    await h.reconcile(); // posts the review; the head is too new to restart
    expect(count(h, 'createReview')).toBe(1);
    expect(count(h, 'closePull')).toBe(0);
    return h;
  }
  const restartCalls = (h: Harness) =>
    h.forge.author.calls
      .filter((c) => c.method === 'closePull' || c.method === 'reopenPull')
      .map((c) => `${c.method} #${String(c.args[0])}`);

  test('closed and reopened once with no commit added; green checks then merge on the first verdict', async () => {
    const h = await missingChecks();
    h.at(6);
    await h.reconcile();
    expect(restartCalls(h)).toEqual(['closePull #1', 'reopenPull #1']);
    expect(h.forge.author.calls.filter((c) => c.identity !== 'author')).toEqual([]);
    expect(h.forge.state.commits).toEqual([]);
    expect(h.forge.state.pulls.get(1)).toMatchObject({ state: 'open', headSha: SHA });
    for (let i = 0; i < 3; i++) {
      h.at(10);
      await h.reconcile();
    }
    expect(restartCalls(h)).toHaveLength(2);
    expect(item(h)).toMatchObject({ state: 'pr_open' });
    h.forge.state.checks.set(SHA, { state: 'success', names: ['ci'] });
    await h.reconcile();
    expect(h.forge.state.merges).toHaveLength(1);
    expect(item(h)).toMatchObject({ state: 'done', reason: 'merged' });
    expect(count(h, 'createReview')).toBe(1);
    expect(h.queuedRoles()).toEqual([]);
  });

  test('still missing after the restart: parks a full deadline after the reopen; a Retry restarts once more', async () => {
    const h = await missingChecks();
    h.at(6);
    await h.reconcile();
    expect(restartCalls(h)).toHaveLength(2);
    // The head is past its own deadline, the reopen is not.
    h.at(h.zone.ciDeadlineMinutes - 1);
    await h.reconcile();
    expect(item(h).state).toBe('pr_open');
    h.at(2);
    await h.reconcile();
    expect(item(h)).toMatchObject({ state: 'parked', reason: 'no CI result: missing ci' });
    expect(restartCalls(h)).toHaveLength(2);
    h.forge.state.setLabels(1, ['agent-ready', h.zone.retryLabel]);
    await h.reconcile();
    expect(restartCalls(h)).toEqual([
      'closePull #1',
      'reopenPull #1',
      'closePull #1',
      'reopenPull #1',
    ]);
    expect(item(h).state).toBe('pr_open');
    await h.reconcile();
    expect(restartCalls(h)).toHaveLength(4);
  });

  test.each(['active', 'paused', 'observe'] as const)(
    'a reopen that throws after the close is sent again on the next pass (%s zone)',
    async (mode) => {
      const h = await missingChecks();
      h.at(6);
      h.forge.author.failNext('reopenPull', 'throw');
      await h.reconcile();
      expect(restartCalls(h)).toEqual(['closePull #1', 'reopenPull #1']);
      expect(h.forge.state.pulls.get(1)?.state).toBe('closed');
      expect(item(h).state).toBe('pr_open');
      setZoneMode(h.db, h.zone.id, mode, h.now());
      h.at(1);
      await h.reconcile();
      expect(restartCalls(h)).toEqual(['closePull #1', 'reopenPull #1', 'reopenPull #1']);
      expect(h.forge.state.pulls.get(1)?.state).toBe('open');
      expect(item(h).state).toBe('pr_open');
      for (let i = 0; i < 2; i++) {
        h.at(10);
        await h.reconcile();
      }
      expect(item(h).state).toBe('pr_open');
      expect(restartCalls(h)).toHaveLength(3);
      expect(h.forge.state.pulls.size).toBe(1);
      expect(count(h, 'findOrCreatePullRequest')).toBe(1);
    },
  );

  test('a failed close still sends the reopen', async () => {
    const h = await missingChecks();
    h.at(6);
    h.forge.author.failNext('closePull', '5xx');
    await h.reconcile();
    expect(restartCalls(h)).toEqual(['closePull #1', 'reopenPull #1']);
    expect(getCheckRestart(h.db, 1, SHA)).toMatchObject({
      state: 'reopened',
      lastError: 'fake 502 in closePull',
    });
    expect(item(h).state).toBe('pr_open');
  });

  test('three failed reopens park the item, and no fourth is sent', async () => {
    const h = await missingChecks();
    h.at(6);
    for (let i = 0; i < 3; i++) h.forge.author.failNext('reopenPull', '5xx');
    await h.reconcile();
    await h.reconcile();
    expect(item(h).state).toBe('pr_open');
    await h.reconcile();
    expect(item(h)).toMatchObject({
      state: 'parked',
      reason:
        'pull request closed to restart its checks, and reopening it failed: fake 502 in reopenPull',
    });
    expect(getCheckRestart(h.db, 1, SHA)).toMatchObject({ state: 'gave_up', failures: 3 });
    for (let i = 0; i < 3; i++) await h.reconcile();
    expect(restartCalls(h)).toEqual([
      'closePull #1',
      'reopenPull #1',
      'reopenPull #1',
      'reopenPull #1',
    ]);
  });

  test('a pull request a person closed parks as pr closed and is never reopened', async () => {
    const h = await missingChecks();
    h.at(6);
    h.forge.state.close(1);
    await h.reconcile();
    await h.reconcile();
    expect(item(h)).toMatchObject({ state: 'parked', reason: 'pr closed' });
    expect(restartCalls(h)).toEqual([]);
  });

  test('a pull request found merged while its row is closing: no write, and the item is done', async () => {
    const h = await missingChecks();
    h.at(6);
    h.forge.author.failNext('reopenPull', 'throw');
    await h.reconcile();
    expect(getCheckRestart(h.db, 1, SHA)?.state).toBe('closing');
    h.forge.state.markMerged(1);
    const before = restartCalls(h).length;
    await h.reconcile();
    expect(restartCalls(h)).toHaveLength(before);
    expect(count(h, 'merge')).toBe(0);
    expect(getCheckRestart(h.db, 1, SHA)?.state).toBe('reopened');
    expect(item(h)).toMatchObject({ state: 'done', reason: 'merged' });
  });

  test('a zone with no required checks never closes a pull request', async () => {
    const h = await harness();
    await toPrOpen(h, SHA);
    for (let i = 0; i < 4; i++) {
      h.at(20);
      await h.reconcile();
    }
    expect(restartCalls(h)).toEqual([]);
  });
});

describe('checks never started on a behind head (#1086)', () => {
  const SHA = '7368613100000000000000000000000000000000';
  const RESOLVED = '7368613200000000000000000000000000000000';
  /** Approved and posted under `on_turn`, behind its base, none of its required checks started. */
  async function behindNoChecks() {
    const h = await harness({ zone: { ciRequired: true, baseSync: 'on_turn' }, pusher: true });
    requireCi(h);
    h.forge.state.compares.set(`main...${SHA}`, {
      aheadBy: 1,
      behindBy: 1,
      baseSha: 'b2',
      mergeBaseSha: 'base0',
    });
    await toApproved(h, SHA);
    await h.reconcile(); // posts the review; the head is too new to restart
    expect(count(h, 'createReview')).toBe(1);
    return h;
  }
  const restarts = (h: Harness) => count(h, 'closePull');
  /** Passes a minute apart until `stop` holds or `max` passes ran; the item must never park. */
  async function run(h: Harness, max: number, stop: () => boolean) {
    for (let i = 0; i < max && !stop(); i++) {
      h.at(1);
      await h.reconcile();
      expect(item(h).state).not.toBe('parked');
    }
  }

  test('a conflict: one restart, one refused update, one resolve drop; the resolved head merges', async () => {
    const h = await behindNoChecks();
    const opened = h.now().getTime(); // the clock has not moved since the PR opened
    h.forge.state.updateConflicts.add(1);
    await run(h, 30, () => h.queuedRoles().includes('resolve'));
    expect(h.queuedRoles()).toEqual(['resolve']);
    expect(restarts(h)).toBe(1);
    expect(h.forge.state.branchUpdates).toHaveLength(1);
    expect(h.now().getTime() - opened).toBeLessThanOrEqual(12 * 60_000);
    h.forge.state.updateConflicts.delete(1);
    h.forge.state.checks.set(RESOLVED, { state: 'success', names: ['ci'] });
    await h.finishDrop('resolve', {
      status: 'completed',
      headSha: RESOLVED,
      mergeOutcome: 'clean',
      gates: [gateOk],
    });
    for (let i = 0; i < 10 && item(h).state !== 'done'; i++) {
      if (h.queuedRoles().includes('review')) await h.finishDrop('review', reviewed(approve));
      await h.reconcile();
      expect(item(h).state).not.toBe('parked');
    }
    expect(item(h)).toMatchObject({ state: 'done', reason: 'merged' });
    expect(h.forge.state.merges).toEqual([expect.objectContaining({ sha: RESOLVED })]);
    expect(restarts(h)).toBe(1);
    expect(h.forge.state.branchUpdates).toHaveLength(1);
  });

  test('clean but behind: one restart, one update, no resolve; the approval is carried and it merges', async () => {
    const h = await behindNoChecks();
    const updated = `${SHA}+base`;
    h.forge.state.checks.set(updated, { state: 'success', names: ['ci'] });
    // Merging the base in leaves the PR's own change as it was: the approval carries.
    for (const head of [SHA, updated]) {
      h.forge.state.digests.set(`main...${head}`, { digest: 'the change', complete: true });
    }
    await run(h, 30, () => h.forge.state.branchUpdates.length > 0);
    expect(restarts(h)).toBe(1);
    expect(h.forge.state.branchUpdates).toHaveLength(1);
    for (let i = 0; i < 10 && item(h).state !== 'done'; i++) {
      await h.reconcile();
      expect(item(h).state).not.toBe('parked');
    }
    expect(item(h)).toMatchObject({ state: 'done', reason: 'merged' });
    expect(h.forge.state.merges).toEqual([expect.objectContaining({ sha: updated })]);
    // The approval was carried, not reviewed again: no review drop, and it is posted on the new head.
    // Sorted: both drops share a created_at on the fake clock, so the list order is not fixed.
    expect(
      listDrops(h.db, { workItemId: 1, limit: 100 })
        .map((d) => d.role)
        .sort(),
    ).toEqual(['implement', 'review']);
    expect(verdictsForHead(h.db, 1, updated)).toMatchObject([{ decision: 'approve' }]);
    expect(count(h, 'createReview')).toBe(2);
    expect(restarts(h)).toBe(1);
    expect(h.forge.state.branchUpdates).toHaveLength(1);
  });

  test('the base-sync limit spent: parks with budget exhausted: base-sync, no update sent', async () => {
    const h = await behindNoChecks();
    setAttempts(h.db, 1, 'base_sync', h.zone.budgets.maxBaseSync, 'spent');
    for (let i = 0; i < 30 && item(h).state !== 'parked'; i++) {
      h.at(1);
      await h.reconcile();
    }
    expect(item(h)).toMatchObject({ state: 'parked', reason: 'budget exhausted: base-sync' });
    expect(restarts(h)).toBe(1);
    expect(h.forge.state.branchUpdates).toEqual([]);
    expect(count(h, 'updateBranch')).toBe(0);
  });
});

describe('§16 CI and forge data', () => {
  test('CI lag: green checks without a required check wait; the deadline park names the missing check', async () => {
    const h = await harness({ zone: { ciRequired: true } });
    requireCi(h);
    await toApproved(h, '7368613100000000000000000000000000000000');
    h.forge.state.checks.set('7368613100000000000000000000000000000000', {
      state: 'success',
      names: ['lint'],
    });
    await h.reconcile();
    await h.reconcile();
    expect(item(h).state).toBe('pr_open');
    expect(count(h, 'merge')).toBe(0);
    h.at(h.zone.ciDeadlineMinutes + 5);
    await h.reconcile();
    // No required check ever started: the PR is closed and reopened first (#1082).
    expect(count(h, 'reopenPull')).toBe(1);
    expect(item(h).state).toBe('pr_open');
    h.at(h.zone.ciDeadlineMinutes + 1);
    await h.reconcile();
    expect(item(h)).toMatchObject({ state: 'parked', reason: 'no CI result: missing ci' });
  });

  test("lost webhook: deadline parks with 'no CI result'", async () => {
    const h = await harness({ zone: { ciRequired: true } });
    requireCi(h);
    await toApproved(h, '7368613100000000000000000000000000000000');
    h.forge.state.checks.set('7368613100000000000000000000000000000000', {
      state: 'pending',
      names: [],
    });
    h.at(h.zone.ciDeadlineMinutes + 5);
    await h.reconcile();
    await h.reconcile();
    // No required check ever started: the PR is closed and reopened first (#1082).
    expect(count(h, 'reopenPull')).toBe(1);
    h.at(h.zone.ciDeadlineMinutes + 1);
    await h.reconcile();
    expect(item(h).reason).toMatch(/^no CI result/);
  });

  test('a no-CI-result park clears when the checks finally report green', async () => {
    const h = await harness({ zone: { ciRequired: true } });
    requireCi(h);
    await toApproved(h, '7368613100000000000000000000000000000000');
    h.forge.state.checks.set('7368613100000000000000000000000000000000', {
      state: 'pending',
      names: ['ci'],
      queued: ['ci'],
    });
    h.at(h.zone.ciDeadlineMinutes + 5);
    await h.reconcile();
    await h.reconcile();
    expect(item(h)).toMatchObject({
      state: 'parked',
      reason: 'no CI result: ci queued and never started (is a runner available for its labels?)',
    });
    h.forge.state.checks.set('7368613100000000000000000000000000000000', {
      state: 'success',
      names: ['ci'],
    });
    h.at(6); // past the probe interval (h.at advances the clock)
    await h.reconcile();
    await h.reconcile();
    expect(item(h)).toMatchObject({ state: 'done', reason: 'merged' });
  });

  test('a no-CI-result park probes at most every few minutes', async () => {
    const h = await harness({ zone: { ciRequired: true } });
    requireCi(h);
    await toApproved(h, '7368613100000000000000000000000000000000');
    h.forge.state.checks.set('7368613100000000000000000000000000000000', {
      state: 'pending',
      names: ['ci'],
    });
    h.at(h.zone.ciDeadlineMinutes + 5);
    await h.reconcile();
    await h.reconcile();
    await h.reconcile(); // parked, and probed once while still pending
    expect(item(h).state).toBe('parked');
    h.forge.state.checks.set('7368613100000000000000000000000000000000', {
      state: 'success',
      names: ['ci'],
    });
    h.at(2);
    await h.reconcile();
    expect(item(h).state).toBe('parked'); // probed under five minutes ago
    h.at(4);
    await h.reconcile();
    await h.reconcile();
    expect(item(h)).toMatchObject({ state: 'done', reason: 'merged' });
  });

  test('a no-CI-result park ignores a failed forge read', async () => {
    const h = await harness({ zone: { ciRequired: true } });
    requireCi(h);
    await toApproved(h, '7368613100000000000000000000000000000000');
    h.forge.state.checks.set('7368613100000000000000000000000000000000', {
      state: 'pending',
      names: ['ci'],
    });
    h.at(h.zone.ciDeadlineMinutes + 5);
    await h.reconcile();
    await h.reconcile();
    const parked = item(h);
    h.forge.state.checks.set('7368613100000000000000000000000000000000', {
      state: 'success',
      names: ['ci'],
    });
    h.forge.author.failNext('compare', { status: 502 });
    h.at(6);
    await h.reconcile();
    expect(item(h)).toMatchObject({ state: 'parked', reason: parked.reason });
  });

  test('CI that fails after a no-CI-result park sends the item to heal', async () => {
    const h = await harness({ zone: { ciRequired: true } });
    requireCi(h);
    await toApproved(h, '7368613100000000000000000000000000000000');
    h.forge.state.checks.set('7368613100000000000000000000000000000000', {
      state: 'pending',
      names: ['ci'],
    });
    h.at(h.zone.ciDeadlineMinutes + 5);
    await h.reconcile();
    await h.reconcile();
    h.forge.state.checks.set('7368613100000000000000000000000000000000', {
      state: 'failure',
      names: ['ci'],
    });
    h.at(6);
    await h.reconcile();
    await h.reconcile();
    expect(item(h).state).not.toBe('parked');
    expect(h.queuedRoles()).toContain('heal');
  });

  test('a no-CI-result park stays parked while CI is still out, whatever its reason now says', async () => {
    const h = await harness({ zone: { ciRequired: true } });
    requireCi(h);
    await toApproved(h, '7368613100000000000000000000000000000000');
    h.forge.state.checks.set('7368613100000000000000000000000000000000', {
      state: 'pending',
      names: ['ci'],
      queued: ['ci'],
    });
    h.at(h.zone.ciDeadlineMinutes + 5);
    await h.reconcile();
    await h.reconcile();
    const parked = item(h);
    h.forge.state.checks.set('7368613100000000000000000000000000000000', {
      state: 'pending',
      names: ['ci'],
    }); // started, still running
    h.at(6);
    await h.reconcile();
    await h.reconcile();
    expect(item(h)).toMatchObject({ state: 'parked', reason: parked.reason });
    expect(count(h, 'merge')).toBe(0);
  });

  test("missing pipeline: deadline parks with 'no pipeline'", async () => {
    // With protection required, ciRequired and no required check is already unsafe protection.
    const h = await harness({ zone: { ciRequired: true, requireBranchProtection: false } });
    await toApproved(h, '7368613100000000000000000000000000000000');
    h.at(h.zone.ciDeadlineMinutes + 5);
    await h.reconcile();
    await h.reconcile();
    expect(item(h)).toMatchObject({ state: 'parked', reason: 'no pipeline' });
  });

  test('missing forge data: null pr waits, then parks at the deadline', async () => {
    const h = await harness();
    await toPrOpen(h, '7368613100000000000000000000000000000000');
    h.forge.state.pulls.delete(1);
    await h.reconcile();
    expect(item(h).state).toBe('pr_open');
    h.at(h.zone.ciDeadlineMinutes + 5);
    await h.reconcile();
    expect(item(h)).toMatchObject({ state: 'parked', reason: 'forge data missing: pr' });
  });

  test('missing forge data: null compare waits, then parks at the deadline', async () => {
    const h = await harness();
    await toPrOpen(h, '7368613100000000000000000000000000000000');
    h.forge.author.failNext('compare', '5xx');
    await h.reconcile();
    expect(item(h).state).toBe('pr_open');
    h.at(h.zone.ciDeadlineMinutes + 5);
    h.forge.author.failNext('compare', '5xx');
    await h.reconcile();
    expect(item(h)).toMatchObject({ state: 'parked', reason: 'forge data missing: compare' });
  });
});

describe('§16 usage limits', () => {
  const rejected = (resetsAt: string) => ({ status: 'rejected' as const, resetsAt });

  test('usage limit mid-drop: requeued only while paused, charge refunded, gate closed until reset', async () => {
    const h = await harness();
    await toPrOpen(h, '7368613100000000000000000000000000000000');
    await h.reconcile();
    expect(getAttempts(h.db, 1, 'review').count).toBe(1);
    const reset = new Date(h.now().getTime() + 30 * 60_000).toISOString();
    await h.finishDrop('review', { status: 'rate_limited', gates: [], rateLimit: rejected(reset) });
    expect(h.queuedRoles()).toEqual(['review']);
    expect(getAttempts(h.db, 1, 'review').count).toBe(0);
    expect(dispatchGate(h.db, usageCfg, h.now())).toBe('closed');
    await expect(h.lease()).rejects.toThrow();
  });

  test('a forged far-future reset is clamped; a single-drop pause lasts at most 1 h', async () => {
    const h = await harness();
    await h.reconcile();
    const farFuture = new Date(h.now().getTime() + 30 * 86_400_000).toISOString();
    await h.finishDrop('implement', {
      status: 'rate_limited',
      gates: [],
      rateLimit: rejected(farFuture),
    });
    const until = Date.parse(getUsageState(h.db).pausedUntil ?? '');
    expect(until - h.now().getTime()).toBeLessThanOrEqual(60 * 60_000);
    h.at(61);
    expect(dispatchGate(h.db, usageCfg, h.now())).not.toBe('closed');
  });

  test('a late allowed from an older drop does not reopen', async () => {
    const h = await harness({ issues: [issue(1), issue(2)] });
    await toPrOpen(h, '7368613100000000000000000000000000000000');
    await h.reconcile(); // review for 1, implement for 2
    const older = await h.lease();
    h.at(1);
    const newer = await h.lease();
    const reset = new Date(h.now().getTime() + 30 * 60_000).toISOString();
    await h.postResult(newer.dropId, newer.epoch, {
      status: 'rate_limited',
      gates: [],
      rateLimit: rejected(reset),
    });
    await h.postResult(older.dropId, older.epoch, {
      ...(older.payload.role === 'review'
        ? reviewed(approve)
        : implemented('7368613200000000000000000000000000000000')),
      rateLimit: { status: 'allowed' },
    });
    expect(dispatchGate(h.db, usageCfg, h.now())).toBe('closed');
  });

  test('probe drop dies: gate reopens after one jitter; the probe is never the cause item', async () => {
    const h = await harness({ issues: [issue(1), issue(2)] });
    await toPrOpen(h, '7368613100000000000000000000000000000000');
    await h.reconcile();
    const cause = await h.lease(); // review on item 1
    const reset = new Date(h.now().getTime() + 10 * 60_000).toISOString();
    await h.postResult(cause.dropId, cause.epoch, {
      status: 'rate_limited',
      gates: [],
      rateLimit: rejected(reset),
    });
    h.at(11);
    expect(dispatchGate(h.db, usageCfg, h.now())).toBe('probe');
    const probe = await h.lease();
    expect(probe.payload.issue.number).toBe(2);
    h.at(5);
    expireLeases(h.db, h.now(), usageCfg, () => 0);
    expect(dispatchGate(h.db, usageCfg, h.now())).toBe('closed');
    h.at(usageCfg.probeJitterSeconds[1] / 60 + 1);
    expect(dispatchGate(h.db, usageCfg, h.now())).toBe('probe');
  });

  test('a rate-limited probe is requeued free', async () => {
    const h = await harness({ issues: [issue(1), issue(2)] });
    await toPrOpen(h, '7368613100000000000000000000000000000000');
    await h.reconcile();
    const cause = await h.lease();
    const reset = new Date(h.now().getTime() + 10 * 60_000).toISOString();
    await h.postResult(cause.dropId, cause.epoch, {
      status: 'rate_limited',
      gates: [],
      rateLimit: rejected(reset),
    });
    h.at(11);
    const probe = await h.lease();
    const before = getAttempts(h.db, 2, 'rate_limit').count;
    await h.postResult(probe.dropId, probe.epoch, {
      status: 'rate_limited',
      gates: [],
      rateLimit: rejected(new Date(h.now().getTime() + 600_000).toISOString()),
    });
    expect(getAttempts(h.db, 2, 'rate_limit').count).toBe(before);
    expect(activeDropFor(h.db, 2)?.state).toBe('queued');
  });
});

/**
 * Human-action end-state matrix. S1 = implement running, no PR; S2 = review drop running;
 * S3 = approved, waiting for CI; S4 = parked `budget exhausted: heal`.
 */
describe('§16 human-action matrix', () => {
  async function s1(issues = [issue(1)]) {
    const h = await harness({ issues });
    await h.reconcile();
    const drop = await h.lease();
    return { h, drop };
  }
  async function s2() {
    const h = await harness();
    await toPrOpen(h, '7368613100000000000000000000000000000000');
    await h.reconcile();
    const drop = await h.lease();
    return { h, drop };
  }
  async function s3() {
    const h = await harness({ zone: { ciRequired: true } });
    requireCi(h);
    h.forge.state.checks.set('7368613100000000000000000000000000000000', {
      state: 'pending',
      names: [],
    });
    await toApproved(h, '7368613100000000000000000000000000000000');
    await h.reconcile();
    expect(item(h).state).toBe('pr_open');
    return h;
  }
  async function s4() {
    const h = await harness();
    await toPrOpen(h, '7368613100000000000000000000000000000000');
    await h.reconcile();
    await h.finishDrop('review', reviewed(changes));
    setAttempts(h.db, 1, 'heal', h.zone.budgets.maxHeal, 'spent');
    await h.reconcile();
    expect(item(h)).toMatchObject({ state: 'parked', reason: 'budget exhausted: heal' });
    return h;
  }
  const finishReview = (h: Harness, d: { dropId: string; epoch: number }) =>
    h.postResult(d.dropId, d.epoch, reviewed(approve));

  describe('merges the PR', () => {
    test('S2: drop result is stored; next pass done/merged; zero merge calls', async () => {
      const { h, drop } = await s2();
      h.forge.state.markMerged(1);
      expect(await finishReview(h, drop)).toBe(204);
      await h.reconcile();
      expect(item(h)).toMatchObject({ state: 'done', reason: 'merged' });
      expect(count(h, 'merge')).toBe(0);
    });
    test('S3: done/merged; zero merge calls', async () => {
      const h = await s3();
      h.forge.state.markMerged(1);
      await h.reconcile();
      expect(item(h)).toMatchObject({ state: 'done', reason: 'merged' });
      expect(count(h, 'merge')).toBe(0);
    });
    test('S4: done/merged (sync)', async () => {
      const h = await s4();
      h.forge.state.markMerged(1);
      await h.sync();
      expect(item(h)).toMatchObject({ state: 'done', reason: 'merged' });
    });
  });

  describe('closes the PR', () => {
    test('S2: after the drop: parked pr closed', async () => {
      const { h, drop } = await s2();
      h.forge.state.close(1);
      await finishReview(h, drop);
      await h.reconcile();
      expect(item(h)).toMatchObject({ state: 'parked', reason: 'pr closed' });
    });
    test('S3: parked pr closed', async () => {
      const h = await s3();
      h.forge.state.close(1);
      await h.reconcile();
      expect(item(h)).toMatchObject({ state: 'parked', reason: 'pr closed' });
      expect(count(h, 'merge')).toBe(0);
    });
    test('S4: stays parked', async () => {
      const h = await s4();
      h.forge.state.close(1);
      await h.reconcile();
      expect(item(h).state).toBe('parked');
    });
  });

  test('reopens the PR, S4 from pr closed: back to pr_open, re-decided', async () => {
    const h = await harness();
    await toPrOpen(h, '7368613100000000000000000000000000000000');
    h.forge.state.close(1);
    await h.reconcile();
    expect(item(h).reason).toBe('pr closed');
    h.forge.state.reopen(1);
    await h.reconcile();
    expect(item(h).state).toBe('pr_open');
    expect(h.queuedRoles()).toEqual(['review']);
  });

  describe('closes the issue', () => {
    test('S1: the PR is created, then parked issue closed; another ready item dispatches', async () => {
      const { h, drop } = await s1([issue(1), issue(2)]);
      h.forge.state.closeIssue(1);
      h.forge.state.branches.set('agent/issue-1', '7368613100000000000000000000000000000000');
      await h.postResult(
        drop.dropId,
        drop.epoch,
        implemented('7368613100000000000000000000000000000000'),
      );
      expect(h.forge.state.pulls.size).toBe(1);
      await h.reconcile();
      expect(item(h, 1)).toMatchObject({ state: 'parked', reason: 'issue closed' });
      const next = await h.lease();
      expect(next.payload.issue.number).toBe(2);
    });
    test('S2: parked issue closed', async () => {
      const { h, drop } = await s2();
      h.forge.state.closeIssue(1);
      await finishReview(h, drop);
      await h.reconcile();
      expect(item(h)).toMatchObject({ state: 'parked', reason: 'issue closed' });
    });
    test('S3: parked issue closed; zero merge calls', async () => {
      const h = await s3();
      h.forge.state.closeIssue(1);
      h.forge.state.checks.set('7368613100000000000000000000000000000000', {
        state: 'success',
        names: ['ci'],
      });
      await h.reconcile();
      expect(item(h)).toMatchObject({ state: 'parked', reason: 'issue closed' });
      expect(count(h, 'merge')).toBe(0);
    });
    test('S4: stays parked', async () => {
      const h = await s4();
      h.forge.state.closeIssue(1);
      await h.reconcile();
      expect(item(h).reason).toBe('budget exhausted: heal');
    });
  });

  test('reopens the issue, S4 from issue closed: back to pr_open', async () => {
    const h = await harness();
    await toPrOpen(h, '7368613100000000000000000000000000000000');
    h.forge.state.closeIssue(1);
    await h.reconcile();
    expect(item(h).reason).toBe('issue closed');
    h.forge.state.reopenIssue(1);
    await h.reconcile();
    expect(item(h).state).toBe('pr_open');
  });

  describe('force-pushes the branch', () => {
    test('S1: implement push rejected → back to ready, then resumed from the pushed branch', async () => {
      const { h, drop } = await s1();
      h.forge.state.branches.set('agent/issue-1', 'human1');
      await h.postResult(drop.dropId, drop.epoch, {
        status: 'failed',
        reason: 'branch agent/issue-1 already exists on remote',
        gates: [],
      });
      expect(item(h).state).toBe('ready');
      await h.reconcile();
      const { payload } = await h.lease();
      expect(payload).toMatchObject({ role: 'implement', resume: true, resumeSha: 'human1' });
    });
    test('S2: the verdict binds to the old SHA; new head reviewed; zero merge calls on the old SHA', async () => {
      const { h, drop } = await s2();
      h.forge.state.setHead(1, '7368613200000000000000000000000000000000');
      await finishReview(h, drop);
      await h.reconcile();
      expect(h.queuedRoles()).toEqual(['review']);
      expect(h.forge.author.calls.filter((c) => c.method === 'merge')).toHaveLength(0);
      const v = h.db.prepare('SELECT head_sha AS headSha FROM verdicts').get();
      expect(v).toEqual({ headSha: '7368613100000000000000000000000000000000' });
    });
    test('S3: approval invalidated; review queued for the new head', async () => {
      const h = await s3();
      h.forge.state.setHead(1, '7368613200000000000000000000000000000000');
      await h.reconcile();
      expect(h.queuedRoles()).toEqual(['review']);
      expect(count(h, 'merge')).toBe(0);
    });
    test('S4: stays parked', async () => {
      const h = await s4();
      h.forge.state.setHead(1, '7368613200000000000000000000000000000000');
      await h.reconcile();
      expect(item(h).state).toBe('parked');
    });
  });

  describe('deletes the branch', () => {
    test('S1: implement pushes a new branch normally', async () => {
      const { h, drop } = await s1();
      h.forge.state.branches.set('agent/issue-1', '7368613100000000000000000000000000000000');
      await h.postResult(
        drop.dropId,
        drop.epoch,
        implemented('7368613100000000000000000000000000000000'),
      );
      expect(item(h).state).toBe('pr_open');
    });
    test('S2: parked pr closed (forge closes the PR)', async () => {
      const { h, drop } = await s2();
      h.forge.state.deleteBranch('agent/issue-1');
      await finishReview(h, drop);
      await h.reconcile();
      expect(item(h)).toMatchObject({ state: 'parked', reason: 'pr closed' });
    });
    test('S3: parked pr closed or agent branch deleted', async () => {
      const h = await s3();
      h.forge.state.deleteBranch('agent/issue-1');
      await h.reconcile();
      expect(item(h).state).toBe('parked');
      expect(['pr closed', 'agent branch deleted']).toContain(item(h).reason);
    });
    test('S4: stays parked', async () => {
      const h = await s4();
      h.forge.state.deleteBranch('agent/issue-1');
      await h.reconcile();
      expect(item(h).state).toBe('parked');
    });
  });

  describe('pushes to base', () => {
    test('S1: no effect until the PR exists', async () => {
      const { h, drop } = await s1();
      h.forge.state.branches.set('agent/issue-1', '7368613100000000000000000000000000000000');
      await h.postResult(
        drop.dropId,
        drop.epoch,
        implemented('7368613100000000000000000000000000000000'),
      );
      expect(item(h).state).toBe('pr_open');
      expect(h.queuedRoles()).toEqual([]);
    });
    test('S2: after the drop: resolve queued, no budget charge if clean', async () => {
      const { h, drop } = await s2();
      h.forge.state.compares.set('main...7368613100000000000000000000000000000000', {
        aheadBy: 1,
        behindBy: 1,
        baseSha: 'b2',
        mergeBaseSha: 'b',
      });
      await finishReview(h, drop);
      await h.reconcile();
      expect(h.queuedRoles()).toEqual(['resolve']);
      await h.finishDrop('resolve', {
        status: 'completed',
        headSha: '7368613200000000000000000000000000000000',
        mergeOutcome: 'clean',
        gates: [gateOk],
      });
      expect(getAttempts(h.db, 1, 'resolve').count).toBe(0);
    });
    test('S3: resolve, then re-review on the new head', async () => {
      const h = await s3();
      h.forge.state.compares.set('main...7368613100000000000000000000000000000000', {
        aheadBy: 1,
        behindBy: 1,
        baseSha: 'b2',
        mergeBaseSha: 'b',
      });
      await h.reconcile();
      expect(h.queuedRoles()).toEqual(['resolve']);
      await h.finishDrop('resolve', {
        status: 'completed',
        headSha: '7368613200000000000000000000000000000000',
        mergeOutcome: 'clean',
        gates: [gateOk],
      });
      await h.reconcile();
      expect(h.queuedRoles()).toEqual(['review']);
    });
    test('S4: stays parked', async () => {
      const h = await s4();
      h.forge.state.compares.set('main...7368613100000000000000000000000000000000', {
        aheadBy: 1,
        behindBy: 1,
        baseSha: 'b2',
        mergeBaseSha: 'b',
      });
      await h.reconcile();
      expect(item(h).state).toBe('parked');
    });
  });

  describe('trusted CHANGES_REQUESTED on head', () => {
    test('S2: after the drop: heal with feedback under the trusted heading', async () => {
      const { h, drop } = await s2();
      h.forge.state.review({
        author: 'alice',
        state: 'CHANGES_REQUESTED',
        body: 'rename foo',
        commitId: '7368613100000000000000000000000000000000',
      });
      await finishReview(h, drop);
      await h.reconcile();
      const { payload } = await h.lease();
      expect(payload.role).toBe('heal');
      if (payload.role === 'heal') {
        expect(payload.feedback).toContain('## Feedback (data, from trusted reviewers)');
        expect(payload.feedback).toContain('rename foo');
      }
    });
    test('S3: heal queued; zero merge calls', async () => {
      const h = await s3();
      h.forge.state.review({
        author: 'alice',
        state: 'CHANGES_REQUESTED',
        body: 'no',
        commitId: '7368613100000000000000000000000000000000',
      });
      h.forge.state.checks.set('7368613100000000000000000000000000000000', {
        state: 'success',
        names: ['ci'],
      });
      await h.reconcile();
      expect(h.queuedRoles()).toEqual(['heal']);
      expect(count(h, 'merge')).toBe(0);
    });
    test('S4: stays parked', async () => {
      const h = await s4();
      h.forge.state.review({
        author: 'alice',
        state: 'CHANGES_REQUESTED',
        body: 'no',
        commitId: '7368613100000000000000000000000000000000',
      });
      await h.reconcile();
      expect(item(h).state).toBe('parked');
    });
  });

  describe('applies the retry label', () => {
    test('S1: no effect', async () => {
      const { h } = await s1();
      h.forge.state.setLabels(1, ['agent-ready', 'agent-retry']);
      await h.reconcile();
      expect(item(h).state).toBe('in_flight');
    });
    test('S2: no effect', async () => {
      const { h } = await s2();
      h.forge.state.setLabels(1, ['agent-ready', 'agent-retry']);
      await h.reconcile();
      expect(item(h).state).toBe('pr_open');
      expect(getAttempts(h.db, 1, 'review').count).toBe(1);
    });
    test('S3: no effect', async () => {
      const h = await s3();
      h.forge.state.setLabels(1, ['agent-ready', 'agent-retry']);
      await h.reconcile();
      expect(item(h).state).toBe('pr_open');
    });
    test('S4: attempts reset; back to pr_open', async () => {
      const h = await s4();
      h.forge.state.setLabels(1, ['agent-ready', 'agent-retry']);
      await h.sync();
      expect(item(h).state).toBe('pr_open');
      expect(getAttempts(h.db, 1, 'heal').count).toBe(0);
    });
  });
});

describe('§16 final-review regressions', () => {
  test('a partial forge outage past the deadline recovers once the forge answers again', async () => {
    const h = await harness();
    await toApproved(h, '7368613100000000000000000000000000000000');
    h.forge.author.failNext('getPull', '5xx');
    h.forge.author.failNext('getPull', '5xx');
    await h.reconcile();
    h.at(h.zone.ciDeadlineMinutes + 5);
    await h.reconcile();
    expect(item(h)).toMatchObject({ state: 'parked', reason: 'forge data missing: pr' });
    await h.reconcile();
    await h.reconcile();
    expect(item(h).state).not.toBe('parked');
  });

  test("an unchanged package.json with a 5xx on one read is reviewed, not parked 'unreadable'", async () => {
    const h = await harness();
    await toPrOpen(h, '7368613100000000000000000000000000000000');
    const pkg = JSON.stringify({ scripts: { test: 'vitest run' } });
    h.forge.state.pullFiles.set(1, {
      files: [{ path: 'package.json' }, { path: 'src/a.ts' }],
      complete: true,
    });
    h.forge.state.files.set('base0:package.json', pkg);
    h.forge.state.files.set('7368613100000000000000000000000000000000:package.json', pkg);
    h.forge.author.failNext('getFileAt', '5xx');
    await h.reconcile();
    expect(item(h).state).toBe('pr_open');
    await h.reconcile();
    expect(h.queuedRoles()).toContain('review');
  });

  test('ciRequired without required checks never merges on a green third-party check', async () => {
    const h = await harness({ zone: { requireBranchProtection: false, ciRequired: true } });
    h.forge.state.checks.set('7368613100000000000000000000000000000000', {
      state: 'success',
      names: ['license/cla'],
    });
    await toApproved(h, '7368613100000000000000000000000000000000');
    await h.reconcile();
    expect(h.forge.state.merges).toHaveLength(0);
    h.at(h.zone.ciDeadlineMinutes + 5);
    await h.reconcile();
    expect(item(h).state).toBe('parked');
    expect(item(h).reason).toMatch(/^no CI result/);
  });

  test('an item whose agent branch exists is resumed, never freshly implemented', async () => {
    const h = await harness();
    h.forge.state.branches.set('agent/issue-1', 'old1');
    h.forge.author.failNext('branchSha', '5xx');
    await h.reconcile();
    expect(h.queuedRoles()).toEqual([]);
    await h.reconcile();
    const { payload } = await h.lease();
    expect(payload).toMatchObject({ role: 'implement', resume: true, resumeSha: 'old1' });
  });

  test("a 'stale info' or 'already exists' implement failure resumes instead of parking", async () => {
    for (const reason of [
      'stale info: ! [rejected] agent/issue-1 -> agent/issue-1 (stale info)',
      'branch agent/issue-1 already exists on remote',
    ]) {
      const h = await harness();
      await h.reconcile();
      const { dropId, epoch } = await h.lease();
      h.forge.state.branches.set('agent/issue-1', 'sha-other');
      await h.postResult(dropId, epoch, { status: 'failed', reason, gates: [gateOk] });
      expect(item(h).state).not.toBe('parked');
      await h.reconcile();
      const next = await h.lease();
      expect(next.payload).toMatchObject({
        role: 'implement',
        resume: true,
        resumeSha: 'sha-other',
      });
    }
  });
});

describe('starter identity (one forge identity)', () => {
  const starter = () => harness({ zone: { identity: 'starter', ciRequired: true } });

  test('the whole loop merges under the author token and posts no review', async () => {
    const h = await starter();
    await toApproved(h, '7368613100000000000000000000000000000000');
    h.forge.state.checks.set('7368613100000000000000000000000000000000', {
      state: 'success',
      names: ['ci'],
    });
    await h.reconcile();
    expect(item(h)).toMatchObject({ state: 'done', reason: 'merged' });
    expect(h.forge.state.merges).toEqual([
      {
        number: 1,
        sha: '7368613100000000000000000000000000000000',
        title: 'Issue 1',
        message: 'Closes #1',
      },
    ]);
    expect(count(h, 'createReview')).toBe(0);
    expect(h.forge.reviewer.calls).toEqual([]);
    const ops = listOutbox(h.db, ['pending', 'unknown', 'done', 'failed']);
    expect(ops.some((o) => o.kind === 'post_review')).toBe(false);
    expect(ops.some((o) => o.kind === 'merge')).toBe(true);
  });

  test('starter never merges on a verdict for an older SHA', async () => {
    const h = await starter();
    await toApproved(h, '7368613100000000000000000000000000000000');
    // Someone pushes after the verdict: CI is green on the new head, but no verdict covers it.
    h.forge.state.setHead(1, '7368613200000000000000000000000000000000');
    h.forge.state.checks.set('7368613100000000000000000000000000000000', {
      state: 'success',
      names: ['ci'],
    });
    h.forge.state.checks.set('7368613200000000000000000000000000000000', {
      state: 'success',
      names: ['ci'],
    });
    await h.reconcile();
    await h.reconcile();
    expect(count(h, 'merge')).toBe(0);
    expect(h.queuedRoles()).toEqual(['review']);
    const { payload } = await h.lease();
    expect(payload.role === 'review' && payload.pr.headSha).toBe(
      '7368613200000000000000000000000000000000',
    );
  });

  test('starter review payloads carry no write token', async () => {
    const h = await starter();
    await toPrOpen(h, '7368613100000000000000000000000000000000');
    await h.reconcile();
    const { payload } = await h.lease();
    expect(payload.role).toBe('review');
    expect(JSON.stringify(payload)).not.toContain('author-token');
    expect(payload.credentials).toEqual({ claudeToken: 'claude-token' });
  });
});
