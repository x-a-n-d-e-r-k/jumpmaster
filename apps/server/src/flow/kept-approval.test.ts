// A kept (carried) approval is posted as a short note pointing at the review it keeps (#1040).
import type { GateResult, Verdict } from '@jumpmaster/protocol';
import nock from 'nock';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import {
  getWorkItem,
  insertOutbox,
  insertVerdict,
  type OutboxState,
  verdictsForItem,
} from '../db/repo.js';
import { GitLabForge } from '../forge/gitlab.js';
import { opKeys, opMarker } from '../outbox.js';
import { promptVersions } from '../payloads.js';
import { renderReviewBody } from '../results.js';
import { ACCESS, type FakeGitLab, fakeGitLab } from '../test/fake-gitlab.js';
import { usageCfg, zoneWorld } from '../test/fixtures.js';
import {
  carriedVerdictId,
  isCarriedVerdictId,
  originalVerdictId,
  postReview,
  reconcileZone,
} from './reconcile.js';
import type { Snapshot } from './snapshot.js';
import { zonePass } from './snapshot.js';

const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
const C = 'c'.repeat(40);
const D = 'd'.repeat(40);
const t = new Date('2026-01-01T01:00:00Z');

const LINE1 = (from7: string) =>
  `Approval kept: this head only merged the base branch into ${from7}, and the pull request's own changes are unchanged, so the review of ${from7} stands.`;
const LINE2 = (n: number) => `That review's findings (${n}) still apply; see it above.`;

const twoFindings: Verdict['findings'] = [
  { severity: 'minor', file: 'src/a.ts', detail: 'name this better' },
  { severity: 'nit', detail: 'a typo' },
];
const redGate: GateResult = {
  name: 'lint',
  exitCode: 1,
  durationMs: 5,
  timedOut: false,
  outputTail: '',
};

describe('carried verdict ids', () => {
  test('a fresh id is not carried and is its own original', () => {
    expect(isCarriedVerdictId('rev-1')).toBe(false);
    expect(originalVerdictId('rev-1')).toBe('rev-1');
  });

  test('carry:<id>:<sha> is carried and resolves to <id>', () => {
    const id = carriedVerdictId('rev-1', B);
    expect(id).toBe(`carry:rev-1:${B}`);
    expect(isCarriedVerdictId(id)).toBe(true);
    expect(originalVerdictId(id)).toBe('rev-1');
  });

  test('carry:carry:<id>:<sha1>:<sha2> is carried and resolves to the original id', () => {
    const id = carriedVerdictId(carriedVerdictId('rev-1', B), C);
    expect(id).toBe(`carry:carry:rev-1:${B}:${C}`);
    expect(isCarriedVerdictId(id)).toBe(true);
    expect(originalVerdictId(id)).toBe('rev-1');
  });

  test('an original id holding colons resolves whole', () => {
    expect(originalVerdictId(carriedVerdictId(carriedVerdictId('x:y', B), C))).toBe('x:y');
  });
});

let w: ReturnType<typeof zoneWorld>;
beforeEach(() => {
  w = zoneWorld();
});

const pass = async () => {
  const p = await zonePass(w.forges, w.zone, 'main');
  return reconcileZone(w.db, w.forges, w.zone, p, promptVersions(), usageCfg, [], t);
};

function verdict(
  itemId: number,
  id: string,
  headSha: string,
  o: { decision?: Verdict['decision']; summary?: string; findings?: Verdict['findings'] } = {},
  gates: GateResult[] = [],
): void {
  insertVerdict(w.db, {
    id,
    workItemId: itemId,
    headSha,
    decision: o.decision ?? 'approve',
    forced: false,
    summary: o.summary ?? 'ok',
    findingsJson: JSON.stringify(o.findings ?? []),
    gatesJson: JSON.stringify(gates),
    createdAt: t.toISOString(),
  });
}

/** The carried row as `carryVerdict` writes it: the source's summary, findings and gates. */
function carried(itemId: number, fromId: string, fromHead: string, headSha: string): string {
  const from = verdictsForItem(w.db, itemId).find((v) => v.id === fromId);
  if (!from) throw new Error(`no verdict ${fromId}`);
  const id = carriedVerdictId(fromId, headSha);
  insertVerdict(w.db, {
    ...from,
    id,
    headSha,
    summary: `Carried from ${fromHead.slice(0, 7)}: the change is identical after merging the base branch.\n\n${from.summary}`,
    createdAt: t.toISOString(),
  });
  return id;
}

/** Record the `post_review` op of a verdict in `state` (`done`: its review is on the forge). */
function reviewOp(itemId: number, id: string, headSha: string, state: OutboxState = 'done'): void {
  insertOutbox(w.db, {
    id: `op-${id}`,
    opKey: opKeys.review(itemId, headSha, id),
    kind: 'post_review',
    workItemId: itemId,
    zoneId: w.zone.id,
    payloadJson: JSON.stringify({ pr: 1, event: 'APPROVE', commitId: headSha, body: '' }),
    state,
    createdAt: t.toISOString(),
  });
}

const postedBody = (commitId: string): string | undefined =>
  w.f.state.reviews.find((r) => r.commitId === commitId)?.body;
const withMarker = (body: string, opKey: string) => `${body.trimEnd()}\n\n${opMarker(opKey)}`;

describe('postReview of a kept approval (GitHub)', () => {
  test('a carried approval with 2 findings posts exactly the two lines', async () => {
    const id = w.prItem(1, B);
    verdict(id, 'rev-1', A, { summary: 'looks fine', findings: twoFindings }, [redGate]);
    reviewOp(id, 'rev-1', A);
    const cid = carried(id, 'rev-1', A, B);
    await pass();
    expect(postedBody(B)).toBe(
      withMarker(`${LINE1('aaaaaaa')}\n${LINE2(2)}`, opKeys.review(id, B, cid)),
    );
    expect(w.f.state.reviews.find((r) => r.commitId === B)?.state).toBe('APPROVED');
  });

  test('a carried approval of a no-findings review posts line 1 only', async () => {
    const id = w.prItem(1, B);
    verdict(id, 'rev-1', A);
    reviewOp(id, 'rev-1', A);
    const cid = carried(id, 'rev-1', A, B);
    await pass();
    expect(postedBody(B)).toBe(withMarker(LINE1('aaaaaaa'), opKeys.review(id, B, cid)));
  });

  test('a two-step carry names the original head and its findings, not the middle one', async () => {
    const id = w.prItem(1, C);
    verdict(id, 'rev-1', A, { findings: twoFindings });
    reviewOp(id, 'rev-1', A);
    const mid = carried(id, 'rev-1', A, B);
    // The middle row differs from the original, so reading it instead would show.
    w.db.prepare('UPDATE verdicts SET findings_json = ? WHERE id = ?').run('[]', mid);
    const cid = carried(id, mid, B, C);
    await pass();
    const body = postedBody(C);
    expect(body).toBe(withMarker(`${LINE1('aaaaaaa')}\n${LINE2(2)}`, opKeys.review(id, C, cid)));
    // The op key in the marker names every head of the chain; the note itself names only aaaaaaa.
    expect(body?.split('<!--')[0]).not.toContain('bbbbbbb');
  });

  test('a carried approval whose original review was never posted posts the full review', async () => {
    const id = w.prItem(1, B);
    verdict(id, 'rev-1', A, { summary: 'looks fine', findings: twoFindings }, [redGate]);
    const cid = carried(id, 'rev-1', A, B);
    // No review of A exists on the forge and no post_review op is recorded for it.
    expect(w.f.state.reviews.filter((r) => r.commitId === A)).toHaveLength(0);
    await pass();
    const body = postedBody(B);
    expect(body).not.toContain('see it above');
    const v = verdictsForItem(w.db, id).find((x) => x.id === cid);
    expect(body).toBe(
      withMarker(
        renderReviewBody(
          { decision: 'approve', summary: v?.summary ?? '', findings: twoFindings },
          [redGate],
          [],
        ),
        opKeys.review(id, B, cid),
      ),
    );
  });

  test.each(['failed', 'pending'] as const)(
    'a carried approval whose original op is %s posts the full review',
    async (state) => {
      const id = w.prItem(1, B);
      verdict(id, 'rev-1', A, { summary: 'looks fine', findings: twoFindings }, [redGate]);
      reviewOp(id, 'rev-1', A, state);
      const cid = carried(id, 'rev-1', A, B);
      const v = verdictsForItem(w.db, id).find((x) => x.id === cid);
      if (!v) throw new Error('no carried row');
      const item = getWorkItem(w.db, id);
      if (!item) throw new Error('no item');
      const s = { item, pr: { number: 1, headSha: B }, verdictsOnHead: [v] } as unknown as Snapshot;
      await postReview(w.db, w.forges, s, cid, [], t);
      const body = postedBody(B);
      expect(body).not.toContain('Approval kept');
      expect(body).toBe(
        withMarker(
          renderReviewBody(
            { decision: 'approve', summary: v.summary, findings: twoFindings },
            [redGate],
            [],
          ),
          opKeys.review(id, B, cid),
        ),
      );
    },
  );

  test('a two-step carry checks the original op, not the middle one', async () => {
    const id = w.prItem(1, C);
    verdict(id, 'rev-1', A, { findings: twoFindings });
    const mid = carried(id, 'rev-1', A, B);
    // Only the middle review is posted: the original never reached the forge.
    reviewOp(id, mid, B);
    const cid = carried(id, mid, B, C);
    await pass();
    const body = postedBody(C);
    expect(body).not.toContain('Approval kept');
    const v = verdictsForItem(w.db, id).find((x) => x.id === cid);
    expect(body).toBe(
      withMarker(
        renderReviewBody(
          { decision: 'approve', summary: v?.summary ?? '', findings: twoFindings },
          [],
          [],
        ),
        opKeys.review(id, C, cid),
      ),
    );
  });

  test('a fresh verdict posts the body renderReviewBody gives for it', async () => {
    const id = w.prItem(1, D);
    verdict(id, 'rev-d', D, { summary: 'all good', findings: twoFindings }, [redGate]);
    await pass();
    const expected = renderReviewBody(
      { decision: 'approve', summary: 'all good', findings: twoFindings },
      [redGate],
      [],
    );
    expect(postedBody(D)).toBe(withMarker(expected, opKeys.review(id, D, 'rev-d')));
  });

  test('a carried request_changes never gets the short body', async () => {
    const id = w.prItem(1, B);
    verdict(id, 'rev-1', A, { decision: 'request_changes', summary: 'fix', findings: twoFindings });
    const cid = carried(id, 'rev-1', A, B);
    const v = verdictsForItem(w.db, id).find((x) => x.id === cid);
    if (!v) throw new Error('no carried row');
    const item = getWorkItem(w.db, id);
    if (!item) throw new Error('no item');
    const s = {
      item,
      pr: { number: 1, headSha: B },
      verdictsOnHead: [v],
    } as unknown as Snapshot;
    await postReview(w.db, w.forges, s, cid, [], t);
    const posted = w.f.state.reviews.find((r) => r.commitId === B);
    expect(posted?.state).toBe('CHANGES_REQUESTED');
    expect(posted?.body).not.toContain('Approval kept');
    expect(posted?.body).toBe(
      withMarker(
        renderReviewBody(
          { decision: 'request_changes', summary: v.summary, findings: twoFindings },
          [],
          [],
        ),
        opKeys.review(id, B, cid),
      ),
    );
  });

  test('the carried row still holds the full summary, findings and gates after the post', async () => {
    const id = w.prItem(1, B);
    verdict(id, 'rev-1', A, { summary: 'looks fine', findings: twoFindings }, [redGate]);
    reviewOp(id, 'rev-1', A);
    const cid = carried(id, 'rev-1', A, B);
    const before = verdictsForItem(w.db, id).find((v) => v.id === cid);
    await pass();
    expect(postedBody(B)).toContain('Approval kept');
    const after = verdictsForItem(w.db, id).find((v) => v.id === cid);
    expect(after).toEqual(before);
    expect(JSON.parse(after?.findingsJson ?? '')).toEqual(twoFindings);
    expect(JSON.parse(after?.gatesJson ?? '')).toEqual([redGate]);
    expect(after?.summary).toContain('looks fine');
  });

  test('a kept approval posts once under its op key, read back on the next pass', async () => {
    const id = w.prItem(1, B);
    verdict(id, 'rev-1', A);
    reviewOp(id, 'rev-1', A);
    const cid = carried(id, 'rev-1', A, B);
    await pass();
    await pass();
    // One post: the read-back finds the marker under the same op key, nothing is sent again.
    expect(w.f.state.reviews.filter((r) => r.commitId === B)).toHaveLength(1);
    expect(postedBody(B)).toContain(opMarker(opKeys.review(id, B, cid)));
  });
});

describe('postReview of a kept approval (GitLab)', () => {
  const GITLAB = 'https://gitlab.example.com';
  const PROJECT = { id: 77, path: 'group/kept', defaultBranch: 'trunk' };
  const AGENT = ['glpat', 'K'.repeat(20)].join('-');
  let gl: FakeGitLab;

  beforeAll(() => nock.disableNetConnect());
  afterAll(() => nock.enableNetConnect());
  afterEach(() => gl?.stop());

  test('the note posted for a carried approval holds the short body', async () => {
    gl = fakeGitLab({ baseUrl: GITLAB, project: PROJECT });
    gl.addUser({ username: 'agent', token: AGENT, accessLevel: ACCESS.developer });
    const base = gl.seedCommit({ branch: 'trunk', files: { a: '1\n' }, message: 'base' });
    gl.seedBranch('agent/one', base);
    const head = gl.seedCommit({ branch: 'agent/one', files: { a: '2\n' }, message: 'work' });
    gl.seedMergeRequest({ sourceBranch: 'agent/one', targetBranch: 'trunk', title: 'w' });
    const forge = new GitLabForge(GITLAB, PROJECT.path, AGENT);

    const id = w.prItem(1, head);
    verdict(id, 'rev-1', A, { findings: twoFindings });
    reviewOp(id, 'rev-1', A);
    const cid = carried(id, 'rev-1', A, head);
    const v = verdictsForItem(w.db, id).find((x) => x.id === cid);
    const item = getWorkItem(w.db, id);
    if (!v || !item) throw new Error('missing rows');
    const s = {
      item,
      pr: { number: 1, headSha: head },
      verdictsOnHead: [v],
    } as unknown as Snapshot;
    await postReview(w.db, { author: forge, reviewer: forge }, s, cid, [], t);

    expect(gl.approvals(1)).toEqual([{ username: 'agent', sha: head }]);
    const notes = gl.notes.filter((n) => n.noteable_type === 'MergeRequest');
    expect(notes).toHaveLength(1);
    expect(notes[0]?.body).toBe(
      `<!-- jm-review: APPROVE ${head} -->\n${LINE1('aaaaaaa')}\n${LINE2(2)}\n\n${opMarker(opKeys.review(id, head, cid))}`,
    );
  });
});
