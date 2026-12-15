import { createHash } from 'node:crypto';
import type { DropResult } from '@jumpmaster/protocol';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import {
  applyPendingRulings,
  listBriefings,
  listRulings,
  raiseBriefing,
  ruleBriefing,
} from '../briefings.js';
import {
  getOutbox,
  getWorkItem,
  insertDrop,
  listWorkItems,
  setKilled,
  setWorkItemPrFiles,
  setWorkItemState,
  setZoneMode,
  updateDrop,
  upsertPullRequest,
  upsertWorkItem,
} from '../db/repo.js';
import { reconcileZone } from '../flow/reconcile.js';
import { zonePass } from '../flow/snapshot.js';
import { isJmIssueBody, opKeys, opMarker, resolveUnknown, sanitizeCrewText } from '../outbox.js';
import { promptVersions } from '../payloads.js';
import { applyResult } from '../results.js';
import { enqueueNext } from '../scheduler.js';
import { syncDropZone } from '../sync.js';
import { crewWorld, ISSUE_BODY, parsedCrew } from '../test/crew.js';
import { makeZone, usageCfg, type ZoneWorld, zoneWorld } from '../test/fixtures.js';
import { plus, t0 } from '../test/helpers.js';
import { crewIssueSlots } from './actions.js';
import {
  flushCrewOps,
  OBJECTIVE_IN_FLIGHT,
  PROMOTE_OPTIONS,
  promotionWait,
  waitsFor,
} from './flush.js';
import { enqueueCrew } from './schedule.js';
import {
  type CrewIssueState,
  getCrewIssue,
  insertCrewIssue,
  listCrewIssues,
  parseAfter,
  setCrewIssue,
} from './store.js';

const MIN = 60_000;
const SECRET = 'sekret-token-value';
const crewOn = makeZone({}).crew;
const zone = makeZone({ crew: { ...crewOn, enabled: true } });

let w: ZoneWorld;
beforeEach(() => {
  w = zoneWorld({ crew: { ...crewOn, enabled: true } });
});

function intent(
  o: Partial<{
    key: string;
    objective: string;
    title: string;
    body: string;
    state: CrewIssueState;
  }> = {},
): number {
  return insertCrewIssue(w.db, {
    zoneId: 'main',
    key: o.key ?? 'add-docs',
    source: 'crew-lead',
    sourceRef: 'drop-1',
    objective: o.objective ?? 'document-every-endpoint',
    title: o.title ?? 'Add docs',
    body: o.body ?? 'Write the docs.',
    priority: 'high',
    state: o.state ?? 'filing',
    createdAt: t0.toISOString(),
  });
}

const flush = (at = t0) => flushCrewOps(w.db, w.forges, zone, [SECRET], at);
const writes = (method: string) => w.f.author.calls.filter((c) => c.method === method);
const sha = (s: string) => createHash('sha256').update(s).digest('hex');

describe('filing', () => {
  test('a filed intent creates exactly one issue with the staged label and the op marker as last line', async () => {
    const id = intent();
    await flush();
    await flush(plus(t0, MIN));
    expect(writes('createIssue')).toHaveLength(1);
    const row = getCrewIssue(w.db, id);
    expect(row).toMatchObject({ state: 'staged', bodySha: sha('Write the docs.') });
    const issue = await w.f.author.getIssue(row?.number ?? -1);
    expect(issue?.labels).toEqual(['agent-staged', 'high']);
    const last = issue?.body.trimEnd().split('\n').pop();
    expect(last).toBe(opMarker('issue:main:document-every-endpoint:add-docs'));
    expect(isJmIssueBody(issue?.body ?? '')).toBe(true);
  });

  test('5xx-after-success on create_issue finds the issue by marker and never creates a second', async () => {
    const id = intent();
    w.f.author.failNext('createIssue', '5xx-after-success');
    await flush();
    expect(getCrewIssue(w.db, id)?.state).toBe('filing');
    await resolveUnknown(w.db, w.forges, 'main', plus(t0, MIN), 45);
    await flush(plus(t0, 2 * MIN));
    expect(writes('createIssue')).toHaveLength(1);
    expect(getCrewIssue(w.db, id)?.state).toBe('staged');
  });

  test('a create about to be marked failed is found by a wide marker search instead', async () => {
    const id = intent();
    w.f.author.failNext('createIssue', '5xx-after-success');
    await flush();
    // The forge's clock ran behind: the issue looks older than the narrow `since`.
    for (const e of w.f.state.issues.values()) {
      if (e.issue && isJmIssueBody(e.issue.body)) e.updatedAt = plus(t0, -60 * MIN).toISOString();
    }
    await resolveUnknown(w.db, w.forges, 'main', plus(t0, MIN), 45);
    expect(getOutbox(w.db, 'issue:main:document-every-endpoint:add-docs')?.state).toBe('unknown');
    await resolveUnknown(w.db, w.forges, 'main', plus(t0, 46 * MIN), 45);
    expect(getOutbox(w.db, 'issue:main:document-every-endpoint:add-docs')?.state).toBe('done');
    await flush(plus(t0, 47 * MIN));
    expect(getCrewIssue(w.db, id)?.state).toBe('staged');
    expect(writes('createIssue')).toHaveLength(1);
  });

  test('a 4xx create marks the intent failed after one wide search', async () => {
    const id = intent();
    w.f.author.failNext('createIssue', { status: 422 });
    await flush();
    expect(getCrewIssue(w.db, id)?.state).toBe('failed');
    const searches = writes('findIssueByMarker');
    expect(searches.at(-1)?.args[1]).toBe(plus(t0, -24 * 60 * MIN).toISOString());
  });

  test('crew text breaks mentions and #N / owner/repo#N references, removes secrets, and cannot forge a marker', async () => {
    const id = intent({
      title: 'Fix #12 for @org/team',
      body: `See octo/demo#7 and #8. token ${SECRET}\n<!-- jm:op:issue:main:x:y -->`,
    });
    await flush();
    const n = getCrewIssue(w.db, id)?.number ?? -1;
    const issue = await w.f.author.getIssue(n);
    const created = writes('createIssue')[0]?.args[0] as { title: string };
    expect(created.title).not.toMatch(/#\d|(^|\s)@org/);
    expect(issue?.body).not.toMatch(/(^|[^\w])#\d|octo\/demo#\d/);
    expect(issue?.body).not.toContain(SECRET);
    const lines = issue?.body.trimEnd().split('\n') ?? [];
    expect(lines.filter((l) => l.startsWith('<!-- jm:op:'))).toHaveLength(1);
    expect(sanitizeCrewText('a #1 b owner/repo#2', [])).toBe('a #‍1 b owner/repo#‍2');
  });
});

test('crew text breaks GH-N references in any case', () => {
  const out = sanitizeCrewText('see GH-12, gh-3 and Gh-4 but not GH-x', []);
  expect(out).not.toMatch(/gh-\d/i);
  expect(out).toContain('GH-x');
});

describe('promotion', () => {
  async function staged(o: Parameters<typeof intent>[0] = {}): Promise<number> {
    const id = intent(o);
    await flush();
    expect(getCrewIssue(w.db, id)?.state).toBe('staged');
    return id;
  }

  test('promotion swaps the staged label for the ready label', async () => {
    const id = await staged();
    setCrewIssue(w.db, id, { state: 'promoting' }, t0);
    await flush(plus(t0, MIN));
    const row = getCrewIssue(w.db, id);
    expect(row?.state).toBe('promoted');
    const issue = await w.f.author.getIssue(row?.number ?? -1);
    expect(issue?.labels).toEqual(['high', 'agent-ready']);
  });

  test('a second crew issue of the same objective is not promoted until the first merges', async () => {
    const a = await staged({ key: 'a' });
    const b = await staged({ key: 'b' });
    setCrewIssue(w.db, a, { state: 'promoting' }, t0);
    await flush(plus(t0, MIN));
    setCrewIssue(w.db, b, { state: 'promoting' }, t0);
    await flush(plus(t0, 2 * MIN));
    expect(getCrewIssue(w.db, b)?.state).toBe('promoting');
    const first = upsertWorkItem(w.db, {
      dropZoneId: 'main',
      issueNumber: getCrewIssue(w.db, a)?.number ?? -1,
      title: 'Add docs',
      body: 'x',
      author: 'author-bot',
      priority: 1,
      isFix: false,
      issueCreatedAt: t0.toISOString(),
    });
    setWorkItemState(w.db, first.id, 'done', 'merged');
    await flush(plus(t0, 3 * MIN));
    expect(getCrewIssue(w.db, b)?.state).toBe('promoted');
  });

  test('a crew issue repointed between the forge read and the recording transaction waits (#1029)', async () => {
    const id = await staged();
    const n = getCrewIssue(w.db, id)?.number ?? -1;
    setCrewIssue(w.db, id, { state: 'promoting' }, t0);
    // A kept duplicate's move (#987) lands while the promotion reads the forge.
    const read = w.f.author.getIssue.bind(w.f.author);
    const spy = vi.spyOn(w.f.author, 'getIssue').mockImplementationOnce(async (k) => {
      const live = await read(k);
      w.db.prepare('UPDATE crew_issues SET number = ? WHERE id = ?').run(n + 100, id);
      return live;
    });
    await flush(plus(t0, MIN));
    expect(spy).toHaveBeenCalledWith(n);
    spy.mockRestore();
    expect(getCrewIssue(w.db, id)).toMatchObject({ state: 'promoting', number: n + 100 });
    expect(getOutbox(w.db, opKeys.promote(id))).toBeUndefined();
    expect(writes('setLabels')).toHaveLength(0);
    expect((await w.f.author.getIssue(n))?.labels).not.toContain('agent-ready');
  });

  test('promotion stays staged when the forge body no longer matches body_sha', async () => {
    const id = await staged();
    const n = getCrewIssue(w.db, id)?.number ?? -1;
    const e = w.f.state.issues.get(n);
    if (e?.issue) e.issue.body = `Edited by someone.\n\n${opMarker('issue:main:x:y')}`;
    setCrewIssue(w.db, id, { state: 'promoting' }, t0);
    await flush(plus(t0, MIN));
    expect(getCrewIssue(w.db, id)?.state).toBe('staged');
    expect(writes('setLabels')).toHaveLength(0);
  });

  test('a body-changed briefing offers Re-stage and Reject; Re-stage takes the edited text for a fresh refute', async () => {
    const id = await staged();
    setCrewIssue(w.db, id, { refuteCount: 2, refutedSha: getCrewIssue(w.db, id)?.bodySha }, t0);
    const n = getCrewIssue(w.db, id)?.number ?? -1;
    const e = w.f.state.issues.get(n);
    if (e?.issue) e.issue.body = `Edited by someone.\n\n${opMarker('issue:main:x:y')}`;
    setCrewIssue(w.db, id, { state: 'promoting' }, t0);
    await flush(plus(t0, MIN));
    const [b] = listBriefings(w.db, { zoneId: 'main', state: 'open' });
    expect(b?.options.map((o) => [o.label, o.effect])).toEqual([
      ['Re-stage', 'restage_issue'],
      ['Reject', 'reject_issue'],
    ]);
    ruleBriefing(w.db, b?.id ?? -1, 'restage', '', plus(t0, 2 * MIN));
    expect(await applyPendingRulings(w.db, rulingDeps(), 'main', plus(t0, 2 * MIN))).toBe(1);
    expect(getCrewIssue(w.db, id)).toMatchObject({
      state: 'staged',
      body: 'Edited by someone.',
      bodySha: sha('Edited by someone.'),
      refutedSha: null,
      refuteCount: 0,
    });
  });

  test('a body that differs only by CRLF line endings still promotes', async () => {
    const id = await staged({ body: 'Line one.\nLine two.\n\n- [ ] done' });
    const n = getCrewIssue(w.db, id)?.number ?? -1;
    const e = w.f.state.issues.get(n);
    if (e?.issue) e.issue.body = e.issue.body.replace(/\n/g, '\r\n');
    setCrewIssue(w.db, id, { state: 'promoting' }, t0);
    await flush(plus(t0, MIN));
    expect(getCrewIssue(w.db, id)?.state).toBe('promoted');
  });

  test('a promote_held issue moves to promoting only after hold_until, while its briefing is open', async () => {
    const id = await staged();
    raiseBriefing(
      w.db,
      {
        zoneId: 'main',
        kind: 'promote_held',
        subject: `issue:${id}`,
        decision: 'd',
        why: 'w',
        options: [
          { id: 'reject', label: 'Reject', effect: 'reject_issue' },
          { id: 'now', label: 'Promote now', effect: 'promote_issue' },
        ],
        source: 'server',
      },
      t0,
    );
    setCrewIssue(
      w.db,
      id,
      { state: 'promote_held', holdUntil: plus(t0, 10 * MIN).toISOString() },
      t0,
    );
    await flush(plus(t0, 5 * MIN));
    expect(getCrewIssue(w.db, id)?.state).toBe('promote_held');
    await flush(plus(t0, 11 * MIN));
    expect(getCrewIssue(w.db, id)?.state).toBe('promoted');
    expect(listBriefings(w.db, { zoneId: 'main', state: 'open' })).toEqual([]);
  });

  function holdBriefing(id: number): void {
    raiseBriefing(
      w.db,
      {
        zoneId: 'main',
        kind: 'promote_held',
        subject: `issue:${id}`,
        decision: 'd',
        why: 'w',
        options: [
          { id: 'reject', label: 'Reject', effect: 'reject_issue' },
          { id: 'now', label: 'Promote now', effect: 'promote_issue' },
        ],
        source: 'server',
      },
      t0,
    );
  }

  test('a held promotion starts its hold at the first active flush, so a pause never skips it', async () => {
    const id = await staged();
    holdBriefing(id);
    setCrewIssue(w.db, id, { state: 'promote_held' }, t0);
    setZoneMode(w.db, 'main', 'paused', t0);
    await flush(plus(t0, 5 * MIN));
    setZoneMode(w.db, 'main', 'active', t0);
    const resumed = plus(t0, 10 * 60 * MIN);
    await flush(resumed);
    expect(getCrewIssue(w.db, id)).toMatchObject({
      state: 'promote_held',
      holdUntil: plus(resumed, MIN).toISOString(),
    });
    await flush(plus(resumed, 30_000));
    expect(getCrewIssue(w.db, id)?.state).toBe('promote_held');
    await flush(plus(resumed, 2 * MIN));
    expect(getCrewIssue(w.db, id)?.state).toBe('promoted');
  });

  test('a restart long past the refute still gives Command one active pass', async () => {
    const id = await staged();
    holdBriefing(id);
    setCrewIssue(w.db, id, { state: 'promote_held' }, t0);
    await flush(plus(t0, 5 * 24 * 60 * MIN));
    expect(getCrewIssue(w.db, id)?.state).toBe('promote_held');
  });

  const rulingDeps = () => ({ forges: () => w.forges, zone: () => zone });

  function promoteBriefing(id: number): number {
    return raiseBriefing(
      w.db,
      {
        zoneId: 'main',
        kind: 'promote',
        subject: `issue:${id}`,
        decision: 'd',
        why: 'w',
        options: [
          { id: 'promote', label: 'Promote', effect: 'promote_issue' },
          { id: 'reject', label: 'Reject', effect: 'reject_issue' },
        ],
        source: 'server',
      },
      t0,
    );
  }

  test('a Reject applied while the promote write is in flight wins over the promotion', async () => {
    const id = await staged();
    const b = promoteBriefing(id);
    setCrewIssue(w.db, id, { state: 'promoting' }, t0);
    const author = w.forges.author;
    const setLabels = author.setLabels.bind(author);
    author.setLabels = async (...args: Parameters<typeof setLabels>) => {
      ruleBriefing(w.db, b, 'reject', '', t0);
      await applyPendingRulings(w.db, rulingDeps(), 'main', t0);
      return setLabels(...args);
    };
    await flush(plus(t0, MIN));
    expect(getCrewIssue(w.db, id)?.state).toBe('rejecting');
    author.setLabels = setLabels;
    await flush(plus(t0, 2 * MIN));
    const row = getCrewIssue(w.db, id);
    expect(row?.state).toBe('rejected');
    expect((await w.f.author.getIssue(row?.number ?? -1))?.state).toBe('closed');
    expect(listRulings(w.db, 'main')[0]).toMatchObject({ applyError: null });
  });

  test('a Reject on a promoted issue whose work has not started rejects it and drops the item', async () => {
    const id = await staged();
    const b = promoteBriefing(id);
    setCrewIssue(w.db, id, { state: 'promoted' }, t0);
    const n = getCrewIssue(w.db, id)?.number ?? -1;
    const item = upsertWorkItem(w.db, {
      dropZoneId: 'main',
      issueNumber: n,
      title: 't',
      body: 'b',
      author: 'author-bot',
      priority: 2,
      isFix: false,
      issueCreatedAt: t0.toISOString(),
    });
    ruleBriefing(w.db, b, 'reject', '', t0);
    expect(await applyPendingRulings(w.db, rulingDeps(), 'main', t0)).toBe(1);
    expect(getCrewIssue(w.db, id)?.state).toBe('rejecting');
    expect(w.db.prepare('SELECT state, reason FROM work_items WHERE id = ?').get(item.id)).toEqual({
      state: 'done',
      reason: 'rejected by Command',
    });
  });

  test('a Reject on a promoted issue whose work started records apply_error', async () => {
    const id = await staged();
    const b = promoteBriefing(id);
    setCrewIssue(w.db, id, { state: 'promoted' }, t0);
    const item = upsertWorkItem(w.db, {
      dropZoneId: 'main',
      issueNumber: getCrewIssue(w.db, id)?.number ?? -1,
      title: 't',
      body: 'b',
      author: 'author-bot',
      priority: 2,
      isFix: false,
      issueCreatedAt: t0.toISOString(),
    });
    setWorkItemState(w.db, item.id, 'in_flight', undefined, t0);
    ruleBriefing(w.db, b, 'reject', '', t0);
    await applyPendingRulings(w.db, rulingDeps(), 'main', t0);
    expect(getCrewIssue(w.db, id)?.state).toBe('promoted');
    expect(listRulings(w.db, 'main')[0]?.applyError).toBe('already started');
  });

  test('the hold ending withdraws its briefing as the row moves to promoting, though the objective is busy (#449)', async () => {
    const a = await staged({ key: 'a' });
    const b = await staged({ key: 'b' });
    // An earlier issue of the same objective is promoted, its work not merged.
    setCrewIssue(w.db, a, { state: 'promoting' }, t0);
    await flush(plus(t0, MIN));
    expect(getCrewIssue(w.db, a)?.state).toBe('promoted');
    holdBriefing(b);
    setCrewIssue(w.db, b, { state: 'promote_held', holdUntil: plus(t0, MIN).toISOString() }, t0);
    await flush(plus(t0, 2 * MIN));
    expect(getCrewIssue(w.db, b)?.state).toBe('promoting');
    expect(listBriefings(w.db, { zoneId: 'main', state: 'open' })).toEqual([]);
    const [withdrawn] = listBriefings(w.db, { zoneId: 'main' }).filter(
      (x) => x.subject === `issue:${b}`,
    );
    expect(withdrawn?.state).toBe('withdrawn');
    // It waits on the objective with no open briefing, then goes ahead once the first merges.
    await flush(plus(t0, 3 * MIN));
    expect(getCrewIssue(w.db, b)?.state).toBe('promoting');
    expect(listBriefings(w.db, { zoneId: 'main', state: 'open' })).toEqual([]);
    const first = upsertWorkItem(w.db, {
      dropZoneId: 'main',
      issueNumber: getCrewIssue(w.db, a)?.number ?? -1,
      title: 'Add docs',
      body: 'x',
      author: 'author-bot',
      priority: 1,
      isFix: false,
      issueCreatedAt: t0.toISOString(),
    });
    setWorkItemState(w.db, first.id, 'done', 'merged');
    await flush(plus(t0, 4 * MIN));
    expect(getCrewIssue(w.db, b)?.state).toBe('promoted');
  });

  test('within the hold the briefing stays open (#449)', async () => {
    const id = await staged();
    holdBriefing(id);
    setCrewIssue(w.db, id, { state: 'promote_held' }, t0);
    await flush(plus(t0, MIN)); // starts the hold
    await flush(plus(t0, MIN + 30_000));
    expect(getCrewIssue(w.db, id)?.state).toBe('promote_held');
    expect(listBriefings(w.db, { zoneId: 'main', state: 'open' }).map((x) => x.kind)).toEqual([
      'promote_held',
    ]);
  });

  test('a Reject ruled within the hold rejects, and the issue is never promoted (#449)', async () => {
    const id = await staged();
    const bid = (holdBriefing(id), listBriefings(w.db, { zoneId: 'main', state: 'open' })[0]?.id);
    setCrewIssue(w.db, id, { state: 'promote_held' }, t0);
    await flush(plus(t0, MIN)); // starts the hold
    ruleBriefing(w.db, bid ?? -1, 'reject', '', plus(t0, MIN + 10_000));
    await applyPendingRulings(w.db, rulingDeps(), 'main', plus(t0, MIN + 20_000));
    await flush(plus(t0, 3 * MIN));
    await flush(plus(t0, 4 * MIN));
    expect(getCrewIssue(w.db, id)?.state).toBe('rejected');
    expect(writes('setLabels')).toHaveLength(0);
  });

  test('a Reject ruled as the hold expires wins: no promotion, and the issue goes to rejecting (#449)', async () => {
    const id = await staged();
    const bid = (holdBriefing(id), listBriefings(w.db, { zoneId: 'main', state: 'open' })[0]?.id);
    setCrewIssue(w.db, id, { state: 'promote_held', holdUntil: t0.toISOString() }, t0);
    // Ruled, not yet applied, in the pass whose flush finds the hold expired.
    ruleBriefing(w.db, bid ?? -1, 'reject', '', plus(t0, MIN));
    await flush(plus(t0, MIN));
    expect(getCrewIssue(w.db, id)?.state).toBe('promote_held');
    expect(writes('setLabels')).toHaveLength(0);
    await applyPendingRulings(w.db, rulingDeps(), 'main', plus(t0, MIN));
    expect(getCrewIssue(w.db, id)?.state).toBe('rejecting');
    await flush(plus(t0, 2 * MIN));
    expect(getCrewIssue(w.db, id)?.state).toBe('rejected');
    expect(writes('setLabels')).toHaveLength(0);
  });

  test('a promote_held issue whose briefing is gone does not move', async () => {
    const id = await staged();
    setCrewIssue(w.db, id, { state: 'promote_held', holdUntil: t0.toISOString() }, t0);
    await flush(plus(t0, MIN));
    expect(getCrewIssue(w.db, id)?.state).toBe('promote_held');
  });

  test('revising updates the body with a new marker; rejecting closes the issue', async () => {
    const a = await staged({ key: 'a' });
    const b = await staged({ key: 'b' });
    setCrewIssue(w.db, a, { state: 'revising', body: 'Better docs.' }, t0);
    setCrewIssue(w.db, b, { state: 'rejecting' }, t0);
    await flush(plus(t0, MIN));
    const ra = getCrewIssue(w.db, a);
    expect(ra).toMatchObject({ state: 'staged', bodySha: sha('Better docs.') });
    const ia = await w.f.author.getIssue(ra?.number ?? -1);
    expect(ia?.body.startsWith('Better docs.')).toBe(true);
    expect(isJmIssueBody(ia?.body ?? '')).toBe(true);
    expect(getCrewIssue(w.db, b)?.state).toBe('rejected');
    expect((await w.f.author.getIssue(getCrewIssue(w.db, b)?.number ?? -1))?.state).toBe('closed');
  });
});

describe('crew disabled', () => {
  const off = makeZone({ crew: { ...crewOn, enabled: false } });
  const flushOff = (at = t0) => flushCrewOps(w.db, w.forges, off, [SECRET], at);
  const depsOff = () => ({ forges: () => w.forges, zone: () => off });
  const depsOn = () => ({ forges: () => w.forges, zone: () => zone });
  const outboxRows = () =>
    (w.db.prepare('SELECT COUNT(*) AS n FROM outbox').get() as { n: number }).n;

  async function staged(key = 'add-docs'): Promise<number> {
    const id = intent({ key });
    await flush();
    expect(getCrewIssue(w.db, id)?.state).toBe('staged');
    return id;
  }

  function briefingFor(id: number, kind: 'promote' | 'promote_held'): number {
    return raiseBriefing(
      w.db,
      {
        zoneId: 'main',
        kind,
        subject: `issue:${id}`,
        decision: 'd',
        why: 'w',
        options: [
          { id: 'promote', label: 'Promote', effect: 'promote_issue' },
          { id: 'reject', label: 'Reject', effect: 'reject_issue' },
          { id: 'restage', label: 'Re-stage', effect: 'restage_issue' },
        ],
        source: 'server',
      },
      t0,
    );
  }

  test('a promoting issue stays promoting and nothing is written', async () => {
    const id = await staged();
    setCrewIssue(w.db, id, { state: 'promoting' }, t0);
    const before = outboxRows();
    expect(await flushOff(plus(t0, MIN))).toBe(0);
    expect(getCrewIssue(w.db, id)?.state).toBe('promoting');
    expect(outboxRows()).toBe(before);
    expect(writes('setLabels')).toHaveLength(0);
  });

  test('an MCP-filed intent is filed staged with the crew off, and is still not started', async () => {
    const id = insertCrewIssue(w.db, {
      zoneId: 'main',
      key: 'mcp-docs',
      source: 'mcp',
      sourceRef: 'token-1',
      objective: 'document-every-endpoint',
      title: 'Add docs',
      body: 'Write the docs.',
      priority: null,
      createdAt: t0.toISOString(),
    });
    expect(await flushOff()).toBe(1);
    const row = getCrewIssue(w.db, id);
    expect(row?.state).toBe('staged');
    const created = writes('createIssue');
    expect(created).toHaveLength(1);
    expect((created[0]?.args[0] as { labels: string[] }).labels).toEqual([off.crew.stagedLabel]);
    // Staged, not ready: the next sync starts nothing.
    await syncDropZone(w.db, w.forges, off, t0);
    expect(listWorkItems(w.db, 'main').filter((i) => i.issueNumber === row?.number)).toEqual([]);
  });

  /** An assistant's (MCP) proposal, waiting to be filed. */
  const mcpIntent = (key = 'mcp-docs') =>
    insertCrewIssue(w.db, {
      zoneId: 'main',
      key,
      source: 'mcp',
      sourceRef: 'token-1',
      objective: 'document-every-endpoint',
      title: `Add docs ${key}`,
      body: 'Write the docs.',
      priority: null,
      createdAt: t0.toISOString(),
    });
  const briefingsOn = (id: number) =>
    listBriefings(w.db).filter((b) => b.subject === `issue:${id}`);

  test('crew off: filed → server Promote briefing → Promote → ready label → the issue starts', async () => {
    const id = mcpIntent();
    await flushOff();
    expect(getCrewIssue(w.db, id)?.state).toBe('staged');
    const [b] = briefingsOn(id);
    expect(b).toMatchObject({ kind: 'promote', source: 'server', state: 'open' });
    expect(b?.options.map((o) => [o.id, o.effect])).toEqual(
      PROMOTE_OPTIONS.map((o) => [o.id, o.effect]),
    );
    expect(ruleBriefing(w.db, b?.id ?? -1, 'promote', '', t0).ok).toBe(true);
    expect(await applyPendingRulings(w.db, depsOff(), 'main', plus(t0, MIN))).toBe(1);
    expect(getCrewIssue(w.db, id)?.state).toBe('promoting');
    await flushOff(plus(t0, 2 * MIN));
    const row = getCrewIssue(w.db, id);
    expect(row?.state).toBe('promoted');
    const labels = w.f.state.issues.get(row?.number ?? -1)?.labels;
    expect(labels).toContain(off.readyLabel);
    expect(labels).not.toContain(off.crew.stagedLabel);
    // Eligible to start: the next sync admits it as a ready work item.
    await syncDropZone(w.db, w.forges, off, plus(t0, 3 * MIN));
    expect(listWorkItems(w.db, 'main').find((i) => i.issueNumber === row?.number)?.state).toBe(
      'ready',
    );
  });

  test('crew off: a second flush, or a restart, raises no second briefing', async () => {
    const id = mcpIntent();
    await flushOff();
    await flushOff(plus(t0, MIN));
    expect(briefingsOn(id)).toHaveLength(1);
    // Ruled and closed: still never raised again.
    const [b] = briefingsOn(id);
    ruleBriefing(w.db, b?.id ?? -1, 'reject', '', t0);
    await applyPendingRulings(w.db, depsOff(), 'main', plus(t0, 2 * MIN));
    await flushOff(plus(t0, 3 * MIN));
    await flushOff(plus(t0, 4 * MIN));
    expect(briefingsOn(id)).toHaveLength(1);
    expect(getCrewIssue(w.db, id)?.state).toBe('rejected');
  });

  /** Rules `option` on the issue's open briefing and applies it with the crew off. */
  async function ruleOff(id: number, option: string, at: Date): Promise<void> {
    const open = briefingsOn(id).find((b) => b.state === 'open');
    expect(open, `an open briefing on issue:${id}`).toBeDefined();
    expect(ruleBriefing(w.db, open?.id ?? -1, option, '', at).ok).toBe(true);
    expect(await applyPendingRulings(w.db, depsOff(), 'main', at)).toBe(1);
  }

  test('a Promote on an issue closed on GitHub is not applied: no label swap, and Command is told', async () => {
    const id = mcpIntent();
    await flushOff();
    await ruleOff(id, 'promote', plus(t0, MIN));
    const n = getCrewIssue(w.db, id)?.number ?? -1;
    w.f.state.closeIssue(n);
    const labelWrites = writes('setLabels').length;
    await flushOff(plus(t0, 2 * MIN));
    expect(writes('setLabels')).toHaveLength(labelWrites);
    const row = getCrewIssue(w.db, id);
    expect(row?.state).not.toBe('promoted');
    expect(row?.state).toBe('staged');
    const open = briefingsOn(id).filter((b) => b.state === 'open');
    expect(open).toHaveLength(1);
    expect(open[0]?.decision).toMatch(/closed on GitHub/);
    // A second flush neither promotes it nor stacks briefings.
    await flushOff(plus(t0, 3 * MIN));
    expect(writes('setLabels')).toHaveLength(labelWrites);
    expect(briefingsOn(id).filter((b) => b.state === 'open')).toHaveLength(1);
  });

  test('crew off: edit on GitHub → Re-stage → a fresh Promote briefing → Promote → ready', async () => {
    const id = mcpIntent();
    await flushOff();
    await ruleOff(id, 'promote', plus(t0, MIN));
    const n = getCrewIssue(w.db, id)?.number ?? -1;
    const live = w.f.state.issues.get(n);
    if (live?.issue)
      live.issue.body = live.issue.body.replace('Write the docs.', 'Write better docs.');
    await flushOff(plus(t0, 2 * MIN)); // the promotion sees the edit: back to staged, Re-stage briefing
    expect(getCrewIssue(w.db, id)?.state).toBe('staged');
    await ruleOff(id, 'restage', plus(t0, 3 * MIN));
    expect(getCrewIssue(w.db, id)?.body).toContain('Write better docs.');
    await flushOff(plus(t0, 4 * MIN)); // a new body: a fresh Promote briefing
    const open = briefingsOn(id).filter((b) => b.state === 'open');
    expect(open).toHaveLength(1);
    expect(open[0]?.options.map((o) => o.id)).toEqual(PROMOTE_OPTIONS.map((o) => o.id));
    await ruleOff(id, 'promote', plus(t0, 5 * MIN));
    await flushOff(plus(t0, 6 * MIN));
    expect(getCrewIssue(w.db, id)?.state).toBe('promoted');
    expect(w.f.state.issues.get(n)?.labels).toContain(off.readyLabel);
  });

  test('crew off: a crew-drop staged issue gets no server briefing', async () => {
    const id = await staged();
    await flushOff(plus(t0, MIN));
    expect(briefingsOn(id)).toEqual([]);
  });

  test('crew on: an MCP filing gets no server briefing; the refute owns promotion', async () => {
    const id = mcpIntent();
    await flush();
    expect(getCrewIssue(w.db, id)?.state).toBe('staged');
    expect(briefingsOn(id)).toEqual([]);
  });

  test('a filing intent is not filed, and revising waits too', async () => {
    const r = await staged('other');
    const id = intent();
    setCrewIssue(w.db, r, { state: 'revising', body: 'Better docs.' }, t0);
    const updates = writes('updateIssue').length;
    expect(await flushOff()).toBe(0);
    expect(getCrewIssue(w.db, id)?.state).toBe('filing');
    expect(getCrewIssue(w.db, r)?.state).toBe('revising');
    expect(writes('createIssue')).toHaveLength(1); // only `other`, filed while the crew was on
    expect(writes('updateIssue')).toHaveLength(updates);
  });

  test('a Promote ruling is recorded but applies only once the crew is enabled again', async () => {
    const id = await staged();
    const b = briefingFor(id, 'promote');
    expect(ruleBriefing(w.db, b, 'promote', '', t0).ok).toBe(true);
    expect(await applyPendingRulings(w.db, depsOff(), 'main', plus(t0, MIN))).toBe(0);
    expect(listRulings(w.db, 'main')[0]).toMatchObject({ appliedAt: null, applyError: null });
    expect(getCrewIssue(w.db, id)?.state).toBe('staged');
    expect(await applyPendingRulings(w.db, depsOn(), 'main', plus(t0, 2 * MIN))).toBe(1);
    expect(getCrewIssue(w.db, id)?.state).toBe('promoting');
    await flush(plus(t0, 3 * MIN));
    expect(getCrewIssue(w.db, id)?.state).toBe('promoted');
  });

  test('a Re-stage ruling waits for the crew too', async () => {
    const id = await staged();
    const b = briefingFor(id, 'promote');
    ruleBriefing(w.db, b, 'restage', '', t0);
    const reads = writes('getIssue').length;
    expect(await applyPendingRulings(w.db, depsOff(), 'main', plus(t0, MIN))).toBe(0);
    expect(writes('getIssue')).toHaveLength(reads);
    expect(listRulings(w.db, 'main')[0]).toMatchObject({ appliedAt: null, applyError: null });
  });

  test('a Reject applies with the crew off: a promoted issue never starts', async () => {
    const id = await staged();
    const b = briefingFor(id, 'promote');
    setCrewIssue(w.db, id, { state: 'promoted' }, t0);
    const item = upsertWorkItem(w.db, {
      dropZoneId: 'main',
      issueNumber: getCrewIssue(w.db, id)?.number ?? -1,
      title: 't',
      body: 'b',
      author: 'author-bot',
      priority: 2,
      isFix: false,
      issueCreatedAt: t0.toISOString(),
    });
    ruleBriefing(w.db, b, 'reject', '', t0);
    await reconcileZone(
      w.db,
      w.forges,
      off,
      await zonePass(w.forges, off, 'main'),
      promptVersions(),
      usageCfg,
      [],
      plus(t0, MIN),
    );
    expect(listRulings(w.db, 'main')[0]).toMatchObject({ applyError: null });
    expect(listRulings(w.db, 'main')[0]?.appliedAt).not.toBeNull();
    // Command's Reject is the one forge write the disabled crew still makes: the issue closes.
    const row = getCrewIssue(w.db, id);
    expect(row?.state).toBe('rejected');
    expect((await w.f.author.getIssue(row?.number ?? -1))?.state).toBe('closed');
    expect(w.db.prepare('SELECT state FROM work_items WHERE id = ?').get(item.id)).toEqual({
      state: 'done',
    });
    expect(
      w.db.prepare('SELECT COUNT(*) AS n FROM drops WHERE work_item_id = ?').get(item.id),
    ).toEqual({ n: 0 });
  });

  test('a refute rejection landing while disabled closes nothing until the crew is enabled', async () => {
    const id = await staged();
    // What applyRefute records for a refute `reject` verdict: no ruling by Command.
    setCrewIssue(w.db, id, { state: 'rejecting' }, t0);
    const n = getCrewIssue(w.db, id)?.number ?? -1;
    const closes = () => writes('updateIssue').length;
    const before = closes();
    await flushOff(plus(t0, MIN));
    await flushOff(plus(t0, 2 * MIN));
    expect(getCrewIssue(w.db, id)?.state).toBe('rejecting');
    expect(closes()).toBe(before);
    expect((await w.f.author.getIssue(n))?.state).toBe('open');
    await flush(plus(t0, 3 * MIN));
    await flush(plus(t0, 4 * MIN));
    expect(getCrewIssue(w.db, id)?.state).toBe('rejected');
    expect((await w.f.author.getIssue(n))?.state).toBe('closed');
    expect(closes()).toBe(before + 1);
  });

  test('a Retry on a parked item applies with the crew off', async () => {
    const item = w.item(5, 'ready');
    setWorkItemState(w.db, item, 'parked', 'stuck', t0);
    const b = raiseBriefing(
      w.db,
      {
        zoneId: 'main',
        kind: 'parked',
        subject: `item:${item}`,
        decision: 'd',
        why: 'stuck',
        options: [{ id: 'retry', label: 'Retry', effect: 'retry_item' }],
        source: 'server',
      },
      t0,
    );
    ruleBriefing(w.db, b, 'retry', '', t0);
    expect(await applyPendingRulings(w.db, depsOff(), 'main', plus(t0, MIN))).toBe(1);
    expect(w.db.prepare('SELECT state FROM work_items WHERE id = ?').get(item)).not.toEqual({
      state: 'parked',
    });
  });

  test('an expired refute hold does not promote while disabled; it does once enabled', async () => {
    const id = await staged();
    briefingFor(id, 'promote_held');
    setCrewIssue(w.db, id, { state: 'promote_held', holdUntil: t0.toISOString() }, t0);
    await flushOff(plus(t0, 10 * MIN));
    expect(getCrewIssue(w.db, id)?.state).toBe('promote_held');
    expect(writes('setLabels')).toHaveLength(0);
    await flush(plus(t0, 11 * MIN));
    expect(getCrewIssue(w.db, id)?.state).toBe('promoted');
  });

  test('a filed row whose number was never recorded learns it on a disabled pass', async () => {
    const id = intent();
    w.f.author.failNext('createIssue', '5xx-after-success');
    await flush();
    await resolveUnknown(w.db, w.forges, 'main', plus(t0, MIN), 45);
    const n = getCrewIssue(w.db, id)?.number;
    expect(n).toEqual(expect.any(Number));
    // As a database from before the number was recorded at resolution would have it.
    w.db.prepare('UPDATE crew_issues SET number = NULL WHERE id = ?').run(id);
    await flushOff(plus(t0, 2 * MIN));
    expect(getCrewIssue(w.db, id)).toMatchObject({ state: 'filing', number: n });
    expect(writes('createIssue')).toHaveLength(1);
  });

  test('a filing whose create resolves while disabled gets its one issue after re-enable', async () => {
    const id = intent();
    w.f.author.failNext('createIssue', '5xx-after-success');
    await flush();
    expect(getCrewIssue(w.db, id)?.state).toBe('filing');
    await resolveUnknown(w.db, w.forges, 'main', plus(t0, MIN), 45);
    await flushOff(plus(t0, 2 * MIN));
    expect(getCrewIssue(w.db, id)?.state).toBe('filing');
    await flush(plus(t0, 3 * MIN));
    expect(getCrewIssue(w.db, id)).toMatchObject({ state: 'staged', number: expect.any(Number) });
    expect(writes('createIssue')).toHaveLength(1);
  });
});

describe('zone controls', () => {
  test('nothing flushes while paused, observing or killed; it all flushes after resume', async () => {
    const id = intent();
    for (const mode of ['paused', 'observe'] as const) {
      setZoneMode(w.db, 'main', mode, t0);
      expect(await flush()).toBe(0);
    }
    setZoneMode(w.db, 'main', 'active', t0);
    setKilled(w.db, true, t0);
    expect(await flush()).toBe(0);
    expect(writes('createIssue')).toHaveLength(0);
    expect(listCrewIssues(w.db, 'main').map((r) => r.state)).toEqual(['filing']);
    setKilled(w.db, false, t0);
    expect(await flush()).toBe(1);
    expect(getCrewIssue(w.db, id)?.state).toBe('staged');
  });
});

describe('a passing refute, by default (#318)', () => {
  /** Files one crew issue through the real flush and applies a passing refute to it. */
  async function refutedPromote(crew: Record<string, unknown>) {
    w = await crewWorld({ crew: parsedCrew(crew) });
    const z = w.zone;
    const id = intent({ body: ISSUE_BODY });
    await flushCrewOps(w.db, w.forges, z, [], t0);
    expect(getCrewIssue(w.db, id)?.state).toBe('staged');
    const pass = await zonePass(w.forges, z, 'main');
    const drop = await enqueueCrew(w.db, w.forges, z, pass, promptVersions(), usageCfg, t0);
    if (!drop) throw new Error('no refute drop enqueued');
    updateDrop(w.db, drop, { state: 'running', startedAt: t0.toISOString() });
    const deps = { forges: w.forges, zone: z, secrets: [], usageCfg, rand: () => 0.5 };
    const result: DropResult = {
      status: 'completed',
      crew: { decision: 'promote', findings: ['every criterion holds'] },
      gates: [],
    };
    await applyResult(w.db, deps, drop, result, t0);
    return { id, z };
  }

  test('a zone whose config leaves refutePromotes out promotes after the hold, with no ruling', async () => {
    const { id, z } = await refutedPromote({});
    expect(getCrewIssue(w.db, id)?.state).toBe('promote_held');
    expect(listBriefings(w.db, { zoneId: 'main', state: 'open' }).map((b) => b.kind)).toEqual([
      'promote_held',
    ]);
    await flushCrewOps(w.db, w.forges, z, [], plus(t0, MIN)); // starts the hold
    expect(getCrewIssue(w.db, id)?.state).toBe('promote_held');
    await flushCrewOps(w.db, w.forges, z, [], plus(t0, 3 * MIN));
    const row = getCrewIssue(w.db, id);
    expect(row?.state).toBe('promoted');
    expect(w.f.state.issues.get(row?.number ?? -1)?.labels).toContain(z.readyLabel);
    expect(listRulings(w.db, 'main')).toEqual([]);
  });

  test('an explicit refutePromotes false leaves it staged with an open Promote briefing', async () => {
    const { id, z } = await refutedPromote({ refutePromotes: false });
    await flushCrewOps(w.db, w.forges, z, [], plus(t0, MIN));
    await flushCrewOps(w.db, w.forges, z, [], plus(t0, 60 * MIN));
    const row = getCrewIssue(w.db, id);
    expect(row?.state).toBe('staged');
    expect(w.f.state.issues.get(row?.number ?? -1)?.labels).not.toContain(z.readyLabel);
    expect(listBriefings(w.db, { zoneId: 'main', state: 'open' })).toMatchObject([
      { kind: 'promote', subject: `issue:${id}` },
    ]);
  });
});

describe('an objective’s independent issues build at once (#843)', () => {
  const zoneOf = (max: number) =>
    makeZone({ crew: { ...crewOn, enabled: true }, maxConcurrentImplement: max });
  const two = zoneOf(2);
  let tick = 0;
  const flushAt = (z = two) => flushCrewOps(w.db, w.forges, z, [SECRET], plus(t0, ++tick * MIN));
  const placed = (path: string) => `Write it.\n\n## Placement\n\n- \`${path}\`\n`;

  /** Crew issues of one objective, filed (staged); `null` leaves `after` absent. */
  async function filed(
    spec: { key: string; after: string[] | null; path?: string }[],
    z = two,
  ): Promise<number[]> {
    const ids = spec.map((s) =>
      insertCrewIssue(w.db, {
        zoneId: 'main',
        key: s.key,
        source: 'crew-lead',
        sourceRef: 'drop-1',
        objective: 'clone-container',
        title: `Issue ${s.key}`,
        body: placed(s.path ?? `src/${s.key}.ts`),
        priority: 'high',
        after: s.after,
        createdAt: t0.toISOString(),
      }),
    );
    await flushAt(z);
    for (const id of ids) expect(getCrewIssue(w.db, id)?.state).toBe('staged');
    return ids;
  }
  const promoting = (...ids: number[]) => {
    for (const id of ids) setCrewIssue(w.db, id, { state: 'promoting' }, t0);
  };
  const states = (ids: number[]) => ids.map((id) => getCrewIssue(w.db, id)?.state);
  const numberOf = (id: number) => getCrewIssue(w.db, id)?.number ?? -1;
  /** The work item of a crew issue, as sync would make it, set to `state`. */
  const work = (id: number, state: 'ready' | 'parked' | 'done', reason?: string, priority = 1) => {
    const row = getCrewIssue(w.db, id);
    const item = upsertWorkItem(w.db, {
      dropZoneId: 'main',
      issueNumber: row?.number ?? -1,
      title: row?.title ?? '',
      body: row?.body ?? '',
      author: 'author-bot',
      priority,
      isFix: false,
      issueCreatedAt: t0.toISOString(),
    });
    setWorkItemState(w.db, item.id, state, reason);
    return item.id;
  };
  const merge = (id: number) => work(id, 'done', 'merged');
  const waitOf = (id: number, z = two) => {
    const row = getCrewIssue(w.db, id);
    return row ? promotionWait(w.db, z, row) : 'gone';
  };

  test('A, B and C with after [] and two slots: two are promoted, the third when one merges', async () => {
    const ids = await filed([
      { key: 'a', after: [] },
      { key: 'b', after: [] },
      { key: 'c', after: [] },
    ]);
    promoting(...ids);
    await flushAt();
    expect(states(ids)).toEqual(['promoted', 'promoted', 'promoting']);
    expect(waitOf(ids[2] ?? -1)).toBe(OBJECTIVE_IN_FLIGHT);
    await flushAt();
    expect(states(ids)).toEqual(['promoted', 'promoted', 'promoting']);
    merge(ids[1] ?? -1);
    await flushAt();
    expect(states(ids)).toEqual(['promoted', 'promoted', 'promoted']);
  });

  test('B with after [a] waits until A merges, and says so', async () => {
    const [a = -1, b = -1] = await filed([
      { key: 'a', after: [] },
      { key: 'b', after: ['a'] },
    ]);
    promoting(a, b);
    await flushAt();
    expect(states([a, b])).toEqual(['promoted', 'promoting']);
    expect(waitOf(b)).toBe(waitsFor('a', numberOf(a)));
    expect(waitOf(b)).toBe(`waiting: after a (#${numberOf(a)}), not merged yet`);
    work(a, 'ready');
    await flushAt();
    expect(states([a, b])).toEqual(['promoted', 'promoting']);
    merge(a);
    await flushAt();
    expect(states([a, b])).toEqual(['promoted', 'promoted']);
  });

  test('A parks: B with after [] goes on, C with after [a] waits', async () => {
    const [a = -1, b = -1, c = -1] = await filed([
      { key: 'a', after: [] },
      { key: 'b', after: [] },
      { key: 'c', after: ['a'] },
    ]);
    promoting(a);
    await flushAt();
    work(a, 'parked', 'gate failed');
    promoting(b, c);
    await flushAt();
    expect(states([a, b, c])).toEqual(['promoted', 'promoted', 'promoting']);
    expect(waitOf(c)).toBe(waitsFor('a', numberOf(a)));
  });

  test('A and B with after [] and the same file: both promoted; B builds after A’s PR merges', async () => {
    const [a = -1, b = -1] = await filed([
      { key: 'a', after: [], path: 'apps/server/src/vault/gitlab.ts' },
      { key: 'b', after: [], path: 'apps/server/src/vault/gitlab.ts' },
    ]);
    promoting(a, b);
    await flushAt();
    expect(states([a, b])).toEqual(['promoted', 'promoted']);
    const ia = work(a, 'ready', undefined, 0);
    const ib = work(b, 'ready', undefined, 1);
    const drop = enqueueNext(w.db, two, 'v1', usageCfg, t0);
    expect(drop).not.toBeNull();
    expect(getWorkItem(w.db, ia)?.state).toBe('in_flight');
    expect(enqueueNext(w.db, two, 'v1', usageCfg, t0)).toBeNull();
    expect(getWorkItem(w.db, ib)?.reason).toBe(
      `waiting: overlaps #${numberOf(a)} on apps/server/src/vault/gitlab.ts`,
    );
    // A's build opens its PR: B now waits for the PR.
    updateDrop(w.db, drop ?? '', { state: 'succeeded' });
    setWorkItemState(w.db, ia, 'pr_open');
    upsertPullRequest(
      w.db,
      { workItemId: ia, number: 901, headRef: 'agent/issue-a', headSha: 's', state: 'open' },
      t0,
    );
    setWorkItemPrFiles(w.db, ia, ['apps/server/src/vault/gitlab.ts']);
    expect(enqueueNext(w.db, two, 'v1', usageCfg, t0)).toBeNull();
    expect(getWorkItem(w.db, ib)?.reason).toBe(
      'waiting: overlaps #901 on apps/server/src/vault/gitlab.ts',
    );
    setWorkItemState(w.db, ia, 'done', 'merged');
    expect(enqueueNext(w.db, two, 'v1', usageCfg, t0)).not.toBeNull();
    expect(getWorkItem(w.db, ib)).toMatchObject({ state: 'in_flight', reason: null });
  });

  test('issues without after land one at a time, as before', async () => {
    const [a = -1, b = -1] = await filed([
      { key: 'a', after: null },
      { key: 'b', after: null },
    ]);
    promoting(a, b);
    await flushAt();
    expect(states([a, b])).toEqual(['promoted', 'promoting']);
    expect(waitOf(b)).toBe(OBJECTIVE_IN_FLIGHT);
    merge(a);
    await flushAt();
    expect(states([a, b])).toEqual(['promoted', 'promoted']);
  });

  /** A crew issue of the objective that replaces the rejected `old`, not filed yet. */
  const replacementRow = (key: string, old: string) =>
    insertCrewIssue(w.db, {
      zoneId: 'main',
      key,
      source: 'crew-lead',
      sourceRef: 'drop-2',
      objective: 'clone-container',
      title: `Issue ${key}`,
      body: placed(`src/${key}.ts`),
      priority: 'high',
      after: [],
      replaces: old,
      createdAt: t0.toISOString(),
    });
  /** A crew issue of the objective that replaces the rejected `old`, filed (staged). */
  async function replacement(key: string, old: string, z = two): Promise<number> {
    const id = replacementRow(key, old);
    await flushAt(z);
    expect(getCrewIssue(w.db, id)?.state).toBe('staged');
    return id;
  }
  const briefingsOf = (id: number) =>
    listBriefings(w.db, 'main').filter((b) => b.subject === `issue:${id}`);
  const rulingDeps = () => ({ forges: () => w.forges, zone: () => two });
  async function rule(id: number, option: 'promote' | 'reject'): Promise<void> {
    const open = briefingsOf(id).find((b) => b.state === 'open');
    const at = plus(t0, ++tick * MIN);
    expect(ruleBriefing(w.db, open?.id ?? -1, option, '', at).ok).toBe(true);
    expect(await applyPendingRulings(w.db, rulingDeps(), 'main', at)).toBe(1);
  }

  let leadDrops = 0;
  /** A crew-lead drop created now and finished: the lead's chance to replace passes (#1016). */
  const leadChance = () =>
    insertDrop(
      w.db,
      {
        id: `lead-${++leadDrops}`,
        dropZoneId: 'main',
        workItemId: null,
        role: 'crew-lead',
        state: 'succeeded',
      },
      plus(t0, ++tick * MIN),
    );
  /** Rejects a crew issue as a refute verdict does, at the current tick. */
  const refuteRejected = (id: number) =>
    setCrewIssue(w.db, id, { state: 'rejected' }, plus(t0, ++tick * MIN));
  const openOf = (id: number) => briefingsOf(id).filter((b) => b.state === 'open');

  test('after [a] with A rejected and B (replaces a) merged: the wait clears (#956)', async () => {
    const [a = -1, c = -1] = await filed([
      { key: 'a', after: [] },
      { key: 'c', after: ['a'] },
    ]);
    setCrewIssue(w.db, a, { state: 'rejected' }, t0);
    const b = await replacement('b', 'a');
    promoting(b);
    await flushAt();
    promoting(c);
    await flushAt();
    expect(states([b, c])).toEqual(['promoted', 'promoting']);
    expect(waitOf(c)).toBe(waitsFor('b', numberOf(b)));
    merge(b);
    await flushAt();
    expect(states([c])).toEqual(['promoted']);
    expect(briefingsOf(c)).toHaveLength(0);
  });

  test('a chain A → B → C: waits on C, named, until C merges (#956)', async () => {
    const [a = -1, d = -1] = await filed([
      { key: 'a', after: [] },
      { key: 'd', after: ['a'] },
    ]);
    setCrewIssue(w.db, a, { state: 'rejected' }, t0);
    const b = await replacement('b', 'a');
    setCrewIssue(w.db, b, { state: 'rejected' }, t0);
    const c = await replacement('c', 'b');
    promoting(c, d);
    await flushAt();
    expect(states([c, d])).toEqual(['promoted', 'promoting']);
    expect(waitOf(d)).toBe(waitsFor('c', numberOf(c)));
    expect(waitOf(d)).toBe(`waiting: after c (#${numberOf(c)}), not merged yet`);
    merge(c);
    await flushAt();
    expect(states([d])).toEqual(['promoted']);
  });

  test('the replacement walk stops at MAX_REPLACEMENTS (#956)', async () => {
    const [a = -1, e = -1] = await filed([
      { key: 'a', after: [] },
      { key: 'e', after: ['a'] },
    ]);
    let prev = 'a';
    let prevId = a;
    const chain: number[] = [];
    for (const key of ['b', 'c', 'd']) {
      setCrewIssue(w.db, prevId, { state: 'rejected' }, t0);
      prevId = await replacement(key, prev);
      chain.push(prevId);
      prev = key;
    }
    // d is a third replacement, past the bound: its merge is not followed.
    merge(chain[2] ?? -1);
    const c = chain[1] ?? -1;
    expect(waitOf(e)).not.toBeNull();
    expect(waitOf(e)).toMatch(/after c\b/);
    merge(c);
    expect(waitOf(e)).toBeNull();
  });

  test('A rejected with no replacement: one briefing, raised once; Reject frees the slot (#956)', async () => {
    const [a = -1, c = -1] = await filed([
      { key: 'a', after: [] },
      { key: 'c', after: ['a'] },
    ]);
    setCrewIssue(w.db, a, { state: 'rejected' }, t0);
    promoting(c);
    leadChance();
    await flushAt();
    await flushAt();
    await flushAt();
    expect(states([c])).toEqual(['promoting']);
    expect(waitOf(c)).toBe(`waiting: after a (#${numberOf(a)}), rejected with no replacement`);
    const raised = briefingsOf(c);
    expect(raised).toHaveLength(1);
    expect(raised[0]?.state).toBe('open');
    expect(raised[0]?.options.map((o) => o.label)).toEqual(['Promote anyway', 'Reject']);
    expect(raised[0]?.decision).toMatch(/after a/);
    await rule(c, 'reject');
    await flushAt();
    await flushAt();
    expect(states([c])).toEqual(['rejected']);
    expect(briefingsOf(c)).toHaveLength(1);
    expect(crewIssueSlots(w.db, two)).toBe(two.crew.maxStaged);
  });

  test('a dead after target, ruled Promote anyway: the issue is promoted (#956)', async () => {
    const [a = -1, b = -1, c = -1] = await filed([
      { key: 'a', after: [] },
      { key: 'b', after: [] },
      { key: 'c', after: ['a', 'b'] },
    ]);
    setCrewIssue(w.db, a, { state: 'failed' }, t0);
    promoting(b);
    await flushAt();
    work(b, 'done', 'closed');
    promoting(c);
    await flushAt();
    expect(waitOf(c)).toBe(`waiting: after a (#${numberOf(a)}), failed with no replacement`);
    expect(briefingsOf(c)).toHaveLength(1);
    await rule(c, 'promote');
    await flushAt();
    // A was waived; B (closed unmerged) now raises its own briefing.
    expect(states([c])).toEqual(['promoting']);
    expect(waitOf(c)).toBe(`waiting: after b (#${numberOf(b)}), closed without merging`);
    await flushAt();
    expect(briefingsOf(c)).toHaveLength(2);
    await rule(c, 'promote');
    await flushAt();
    expect(states([c])).toEqual(['promoted']);
    expect(briefingsOf(c)).toHaveLength(2);
  });

  /** C (after [a]) promoting and waiting on A, then A refute-rejected and the lead's chance gone. */
  async function deadBriefed(): Promise<{ a: number; c: number }> {
    const [a = -1, c = -1] = await filed([
      { key: 'a', after: [] },
      { key: 'c', after: ['a'] },
    ]);
    promoting(a, c);
    await flushAt();
    expect(states([a, c])).toEqual(['promoted', 'promoting']);
    expect(waitOf(c)).toBe(waitsFor('a', numberOf(a)));
    refuteRejected(a);
    await flushAt();
    expect(openOf(c)).toHaveLength(0);
    leadChance();
    await flushAt();
    const open = openOf(c);
    expect(open).toHaveLength(1);
    expect(open[0]?.sourceRef).toBe('after:a');
    return { a, c };
  }

  test('a dead-target briefing is withdrawn once the replacement is filed (#1016)', async () => {
    const { c } = await deadBriefed();
    const b = await replacement('b', 'a');
    await flushAt();
    expect(openOf(c)).toHaveLength(0);
    expect(states([c])).toEqual(['promoting']);
    expect(waitOf(c)).toBe(waitsFor('b', numberOf(b)));
  });

  test('withdrawn for its replacement, the dependent is promoted once the replacement merges (#1016)', async () => {
    const { c } = await deadBriefed();
    const b = await replacement('b', 'a');
    promoting(b);
    await flushAt();
    expect(states([b, c])).toEqual(['promoted', 'promoting']);
    expect(openOf(c)).toHaveLength(0);
    merge(b);
    await flushAt();
    expect(states([c])).toEqual(['promoted']);
    expect(openOf(c)).toHaveLength(0);
  });

  test('a replaceable target briefs nothing until the lead has had its chance, then once (#1016)', async () => {
    const [a = -1, c = -1] = await filed([
      { key: 'a', after: [] },
      { key: 'c', after: ['a'] },
    ]);
    refuteRejected(a);
    promoting(c);
    await flushAt();
    expect(briefingsOf(c)).toHaveLength(0);
    expect(waitOf(c)).toBe(
      `waiting: after a (#${numberOf(a)}), rejected; the crew lead may replace it`,
    );
    // A lead drop still running, or one created before the rejection, is not its chance.
    insertDrop(
      w.db,
      {
        id: 'lead-early',
        dropZoneId: 'main',
        workItemId: null,
        role: 'crew-lead',
        state: 'succeeded',
      },
      t0,
    );
    insertDrop(
      w.db,
      {
        id: 'lead-running',
        dropZoneId: 'main',
        workItemId: null,
        role: 'crew-lead',
        state: 'running',
      },
      plus(t0, ++tick * MIN),
    );
    await flushAt();
    expect(briefingsOf(c)).toHaveLength(0);
    leadChance();
    await flushAt();
    await flushAt();
    await flushAt();
    expect(briefingsOf(c)).toHaveLength(1);
    expect(openOf(c)[0]?.sourceRef).toBe('after:a');
  });

  test('a rejected replacement with no further one: one briefing naming its key (#1016)', async () => {
    const { c } = await deadBriefed();
    const b = await replacement('b', 'a');
    await flushAt();
    expect(openOf(c)).toHaveLength(0);
    refuteRejected(b);
    await flushAt();
    expect(openOf(c)).toHaveLength(0);
    leadChance();
    await flushAt();
    await flushAt();
    const open = openOf(c);
    expect(open).toHaveLength(1);
    expect(open[0]?.sourceRef).toBe('after:b');
    expect(open[0]?.decision).toMatch(/after b\b/);
    expect(waitOf(c)).toBe(`waiting: after b (#${numberOf(b)}), rejected with no replacement`);
  });

  test('a target Command rejected, a failed one, and a full chain brief on the first flush, once (#1016)', async () => {
    const [a = -1, f = -1, x = -1, c = -1, d = -1, e = -1] = await filed([
      { key: 'a', after: [] },
      { key: 'f', after: [] },
      { key: 'x', after: [] },
      { key: 'c', after: ['a'] },
      { key: 'd', after: ['f'] },
      { key: 'e', after: ['x'] },
    ]);
    // A: Command rules Reject on its Promote briefing, and the flush closes it.
    raiseBriefing(
      w.db,
      {
        zoneId: 'main',
        kind: 'promote',
        subject: `issue:${a}`,
        decision: 'Promote a?',
        why: 'test',
        options: PROMOTE_OPTIONS,
        source: 'server',
      },
      t0,
    );
    await rule(a, 'reject');
    await flushAt();
    expect(states([a])).toEqual(['rejected']);
    setCrewIssue(w.db, f, { state: 'failed' }, plus(t0, ++tick * MIN));
    // X → Y → Z, every one refute-rejected: Z ends a full chain.
    refuteRejected(x);
    const y = await replacement('y', 'x');
    refuteRejected(y);
    const z = await replacement('z', 'y');
    refuteRejected(z);
    promoting(c, d, e);
    await flushAt();
    for (const [id, key] of [
      [c, 'a'],
      [d, 'f'],
      [e, 'z'],
    ] as const) {
      expect(briefingsOf(id)).toHaveLength(1);
      expect(openOf(id)[0]?.sourceRef).toBe(`after:${key}`);
    }
    await flushAt();
    await flushAt();
    for (const id of [c, d, e]) expect(briefingsOf(id)).toHaveLength(1);
  });

  test('a briefing that overwrote the dead-target one stays open once the replacement is filed (#1016)', async () => {
    const { c } = await deadBriefed();
    raiseBriefing(
      w.db,
      {
        zoneId: 'main',
        kind: 'promote',
        subject: `issue:${c}`,
        decision: 'Something else about c',
        why: 'test',
        options: PROMOTE_OPTIONS,
        source: 'server',
        sourceRef: 'other',
      },
      plus(t0, ++tick * MIN),
    );
    await replacement('b', 'a');
    await flushAt();
    const open = openOf(c);
    expect(open).toHaveLength(1);
    expect(open[0]?.sourceRef).toBe('other');
  });

  test('Promote anyway ruled after the replacement is filed waives the chain: promoted (#1016)', async () => {
    const { c } = await deadBriefed();
    const b = replacementRow('b', 'a');
    await rule(c, 'promote');
    await flushAt();
    await flushAt();
    expect(states([b])).toEqual(['staged']);
    expect(states([c])).toEqual(['promoted']);
    expect(openOf(c)).toHaveLength(0);
  });

  test('Promote anyway on a dead target with no replacement: promoted (#1016)', async () => {
    const { c } = await deadBriefed();
    await rule(c, 'promote');
    await flushAt();
    expect(states([c])).toEqual(['promoted']);
    expect(openOf(c)).toHaveLength(0);
  });

  /** C waiting on A, refute-rejected, with an `after:a` briefing raised before any lead drop, as before #1016. */
  async function briefedEarly(): Promise<{ a: number; c: number }> {
    const [a = -1, c = -1] = await filed([
      { key: 'a', after: [] },
      { key: 'c', after: ['a'] },
    ]);
    promoting(a, c);
    await flushAt();
    refuteRejected(a);
    raiseBriefing(
      w.db,
      {
        zoneId: 'main',
        kind: 'promote',
        subject: `issue:${c}`,
        decision: 'Crew issue waits for after a, which was rejected with no replacement.',
        why: 'test',
        options: PROMOTE_OPTIONS,
        source: 'server',
        sourceRef: 'after:a',
      },
      plus(t0, ++tick * MIN),
    );
    await flushAt();
    return { a, c };
  }

  test('a dead-target briefing open while the lead may still replace the target is not lost (#1048)', async () => {
    const { a, c } = await briefedEarly();
    leadChance();
    await flushAt();
    await flushAt();
    expect(waitOf(c)).toBe(`waiting: after a (#${numberOf(a)}), rejected with no replacement`);
    const open = openOf(c);
    expect(open).toHaveLength(1);
    expect(open[0]?.sourceRef).toBe('after:a');
  });

  test('Promote anyway on a briefing raised before the lead drop, ruled after its chance: promoted (#1048)', async () => {
    const { c } = await briefedEarly();
    leadChance();
    await flushAt();
    await rule(c, 'promote');
    await flushAt();
    expect(states([c])).toEqual(['promoted']);
    expect(openOf(c)).toHaveLength(0);
    await flushAt();
    expect(briefingsOf(c).filter((b) => b.state !== 'withdrawn')).toHaveLength(1);
  });

  test('a briefing raised before the lead drop is still withdrawn once the replacement is filed (#1048)', async () => {
    const { c } = await briefedEarly();
    const b = await replacement('b', 'a');
    await flushAt();
    expect(openOf(c)).toHaveLength(0);
    expect(waitOf(c)).toBe(waitsFor('b', numberOf(b)));
  });

  test('the rejected target rewritten later, then another lead drop: one open briefing remains (#1048)', async () => {
    const { a, c } = await deadBriefed();
    setCrewIssue(w.db, a, {}, plus(t0, ++tick * MIN));
    await flushAt();
    expect(openOf(c)).toHaveLength(1);
    leadChance();
    await flushAt();
    await flushAt();
    const open = openOf(c);
    expect(open).toHaveLength(1);
    expect(open[0]?.sourceRef).toBe('after:a');
    expect(briefingsOf(c)).toHaveLength(1);
  });

  test('a withdrawn dead-target briefing does not stop a new one once the target is dead again (#1048)', async () => {
    const { c } = await deadBriefed();
    w.db
      .prepare(`UPDATE briefings SET state = 'withdrawn' WHERE subject = ? AND state = 'open'`)
      .run(`issue:${c}`);
    await flushAt();
    const open = openOf(c);
    expect(open).toHaveLength(1);
    expect(open[0]?.sourceRef).toBe('after:a');
    await flushAt();
    expect(openOf(c)).toHaveLength(1);
    expect(briefingsOf(c)).toHaveLength(2);
  });

  test('a dependent closed on the forge while it waits is handled as closed (#956)', async () => {
    const [a = -1, c = -1] = await filed([
      { key: 'a', after: [] },
      { key: 'c', after: ['a'] },
    ]);
    promoting(a, c);
    await flushAt();
    expect(states([a, c])).toEqual(['promoted', 'promoting']);
    w.f.state.closeIssue(numberOf(c));
    await flushAt();
    expect(states([c])).toEqual(['staged']);
    const open = briefingsOf(c).filter((b) => b.state === 'open');
    expect(open).toHaveLength(1);
    expect(open[0]?.decision).toMatch(/closed on GitHub/);
  });

  test('a promoted old-style issue holds a new issue with after []', async () => {
    const [a = -1, b = -1] = await filed([
      { key: 'a', after: null },
      { key: 'b', after: [] },
    ]);
    promoting(a);
    await flushAt();
    promoting(b);
    await flushAt();
    expect(states([a, b])).toEqual(['promoted', 'promoting']);
    expect(waitOf(b)).toBe(OBJECTIVE_IN_FLIGHT);
  });

  test('with one slot, three issues with after [] are promoted one at a time', async () => {
    const one = zoneOf(1);
    const ids = await filed(
      [
        { key: 'a', after: [] },
        { key: 'b', after: [] },
        { key: 'c', after: [] },
      ],
      one,
    );
    promoting(...ids);
    await flushAt(one);
    expect(states(ids)).toEqual(['promoted', 'promoting', 'promoting']);
    merge(ids[0] ?? -1);
    await flushAt(one);
    expect(states(ids)).toEqual(['promoted', 'promoted', 'promoting']);
    merge(ids[1] ?? -1);
    await flushAt(one);
    expect(states(ids)).toEqual(['promoted', 'promoted', 'promoted']);
  });

  test('two passes at once never promote more than the limit (D3)', async () => {
    const [a = -1, b = -1, c = -1] = await filed([
      { key: 'a', after: [] },
      { key: 'b', after: [] },
      { key: 'c', after: [] },
    ]);
    promoting(a);
    await flushAt();
    // Pass 1 sees only C promoting, passes the first check (one slot of two taken), and is held
    // in its forge read while pass 2 promotes B into the last slot.
    promoting(c);
    let release = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const slowAuthor = new Proxy(w.f.author, {
      get: (t, k) =>
        k === 'getIssue'
          ? async (n: number) => {
              await gate;
              return t.getIssue(n);
            }
          : Reflect.get(t, k),
    });
    const at = plus(t0, 50 * MIN);
    const first = flushCrewOps(w.db, { ...w.forges, author: slowAuthor }, two, [SECRET], at);
    await new Promise((r) => setImmediate(r));
    setCrewIssue(w.db, c, { state: 'staged' }, t0); // pass 2 sees B, not C
    promoting(b);
    await flushCrewOps(w.db, w.forges, two, [SECRET], at);
    expect(states([a, b])).toEqual(['promoted', 'promoted']);
    setCrewIssue(w.db, c, { state: 'promoting' }, t0);
    release();
    await first;
    await Promise.all([flushAt(), flushAt()]);
    expect(states([a, b, c])).toEqual(['promoted', 'promoted', 'promoting']);
    expect(getOutbox(w.db, `labels:${c}:promote`)).toBeUndefined();
  });

  describe('a parked issue does not hold its objective (#1041)', () => {
    const one = zoneOf(1);

    test('A promoted and parked: B with no after is promoted on the next pass', async () => {
      const [a = -1, b = -1] = await filed(
        [
          { key: 'a', after: null },
          { key: 'b', after: null },
        ],
        one,
      );
      promoting(a);
      await flushAt(one);
      work(a, 'parked', 'gate failed');
      promoting(b);
      expect(waitOf(b, one)).toBeNull();
      await flushAt(one);
      expect(states([a, b])).toEqual(['promoted', 'promoted']);
    });

    test('a parked issue takes no maxConcurrentImplement slot, in the wait and in the claim', async () => {
      const [a = -1, b = -1] = await filed(
        [
          { key: 'a', after: [] },
          { key: 'b', after: [] },
        ],
        one,
      );
      promoting(a);
      await flushAt(one);
      promoting(b);
      expect(waitOf(b, one)).toBe(OBJECTIVE_IN_FLIGHT);
      work(a, 'parked', 'gate failed');
      expect(waitOf(b, one)).toBeNull();
      await flushAt(one);
      expect(states([a, b])).toEqual(['promoted', 'promoted']);
      expect(getOutbox(w.db, `labels:${b}:promote`)).toBeDefined();
    });

    test('B naming a parked A in after still waits for A to merge', async () => {
      const [a = -1, b = -1] = await filed(
        [
          { key: 'a', after: [] },
          { key: 'b', after: ['a'] },
        ],
        one,
      );
      promoting(a);
      await flushAt(one);
      work(a, 'parked', 'gate failed');
      promoting(b);
      await flushAt(one);
      expect(states([a, b])).toEqual(['promoted', 'promoting']);
      expect(waitOf(b, one)).toBe(waitsFor('a', numberOf(a)));
    });

    test('A retried out of parked holds B with no after again', async () => {
      const [a = -1, b = -1] = await filed(
        [
          { key: 'a', after: null },
          { key: 'b', after: null },
        ],
        one,
      );
      promoting(a);
      await flushAt(one);
      const item = work(a, 'parked', 'gate failed');
      setWorkItemState(w.db, item, 'in_flight', null);
      promoting(b);
      expect(waitOf(b, one)).toBe(OBJECTIVE_IN_FLIGHT);
      await flushAt(one);
      expect(states([a, b])).toEqual(['promoted', 'promoting']);
    });
  });

  test('an unreadable after_json reads as absent, the stricter rule (D2)', async () => {
    const [a = -1, b = -1] = await filed([
      { key: 'a', after: [] },
      { key: 'b', after: [] },
    ]);
    promoting(a);
    await flushAt();
    w.db.prepare(`UPDATE crew_issues SET after_json = '{"not":"a list"' WHERE id = ?`).run(b);
    expect(getCrewIssue(w.db, b)?.after).toBeNull();
    promoting(b);
    await flushAt();
    expect(states([a, b])).toEqual(['promoted', 'promoting']);
    expect(waitOf(b)).toBe(OBJECTIVE_IN_FLIGHT);
    expect(parseAfter('[1, 2]')).toBeNull();
    expect(parseAfter('{"a":1}')).toBeNull();
    expect(parseAfter('["a"]')).toEqual(['a']);
    expect(parseAfter(null)).toBeNull();
  });

  describe('issues that wait for each other (#1076)', () => {
    /**
     * The loop as the database can hold it: A refute-rejected, B after [a], then C replacing A
     * with after [b]. B waits for C, the newest of A's chain, and C waits for B. Both promoting.
     */
    async function looped(): Promise<{ a: number; b: number; c: number }> {
      const [a = -1, b = -1] = await filed([
        { key: 'a', after: [] },
        { key: 'b', after: ['a'] },
      ]);
      refuteRejected(a);
      const c = insertCrewIssue(w.db, {
        zoneId: 'main',
        key: 'c',
        source: 'crew-lead',
        sourceRef: 'drop-2',
        objective: 'clone-container',
        title: 'Issue c',
        body: placed('src/c.ts'),
        priority: 'high',
        after: ['b'],
        replaces: 'a',
        createdAt: t0.toISOString(),
      });
      await flushAt();
      promoting(b, c);
      expect(waitOf(b)).toBe(waitsFor('c', numberOf(c)));
      expect(waitOf(c)).toBe(waitsFor('b', numberOf(b)));
      return { a, b, c };
    }

    test('two passes raise one briefing, on the older issue, naming both numbers', async () => {
      const { b, c } = await looped();
      await flushAt();
      await flushAt();
      await flushAt();
      expect(states([b, c])).toEqual(['promoting', 'promoting']);
      expect(briefingsOf(c)).toHaveLength(0);
      const raised = briefingsOf(b);
      expect(raised).toHaveLength(1);
      expect(raised[0]?.state).toBe('open');
      expect(raised[0]?.options.map((o) => o.label)).toEqual(['Promote anyway', 'Reject']);
      expect(raised[0]?.decision).toContain('wait for each other');
      expect(raised[0]?.decision).toContain(`#${numberOf(b)}`);
      expect(raised[0]?.decision).toContain(`#${numberOf(c)}`);
    });

    test('Promote anyway: the older one is promoted, and the other once it merges', async () => {
      const { b, c } = await looped();
      await flushAt();
      await rule(b, 'promote');
      await flushAt();
      expect(states([b, c])).toEqual(['promoted', 'promoting']);
      expect(waitOf(c)).toBe(waitsFor('b', numberOf(b)));
      await flushAt();
      expect(states([c])).toEqual(['promoting']);
      expect(briefingsOf(c)).toHaveLength(0);
      merge(b);
      await flushAt();
      expect(states([b, c])).toEqual(['promoted', 'promoted']);
      expect(briefingsOf(b)).toHaveLength(1);
    });

    test('Reject: the older one is rejected, and the other gets a dead-target briefing', async () => {
      const { b, c } = await looped();
      await flushAt();
      await rule(b, 'reject');
      await flushAt();
      await flushAt();
      expect(states([b, c])).toEqual(['rejected', 'promoting']);
      expect(crewIssueSlots(w.db, two)).toBe(two.crew.maxStaged - 1);
      expect(waitOf(c)).toBe(`waiting: after b (#${numberOf(b)}), rejected with no replacement`);
      const open = openOf(c);
      expect(open).toHaveLength(1);
      expect(open[0]?.sourceRef).toBe('after:b');
      expect(open[0]?.options.map((o) => o.label)).toEqual(['Promote anyway', 'Reject']);
      await flushAt();
      expect(briefingsOf(c)).toHaveLength(1);
    });

    test('an issue waiting on both from outside the loop gets no briefing', async () => {
      const { b, c } = await looped();
      const d = insertCrewIssue(w.db, {
        zoneId: 'main',
        key: 'd',
        source: 'crew-lead',
        sourceRef: 'drop-3',
        objective: 'clone-container',
        title: 'Issue d',
        body: placed('src/d.ts'),
        priority: 'high',
        after: ['b', 'c'],
        createdAt: t0.toISOString(),
      });
      await flushAt();
      promoting(d);
      await flushAt();
      await flushAt();
      expect(states([b, c, d])).toEqual(['promoting', 'promoting', 'promoting']);
      expect(briefingsOf(d)).toHaveLength(0);
      expect(briefingsOf(c)).toHaveLength(0);
      expect(briefingsOf(b)).toHaveLength(1);
    });

    test('the loop gone before a ruling, one of the two rejected: its briefing is withdrawn', async () => {
      const { b, c } = await looped();
      await flushAt();
      expect(openOf(b)).toHaveLength(1);
      refuteRejected(c);
      await flushAt();
      expect(openOf(b)).toHaveLength(0);
      expect(briefingsOf(b).map((x) => x.state)).toEqual(['withdrawn']);
      expect(waitOf(b)).toBe(
        `waiting: after c (#${numberOf(c)}), rejected; the crew lead may replace it`,
      );
    });

    test('a chain of waits with no loop raises nothing', async () => {
      const [a = -1, b = -1, c = -1] = await filed([
        { key: 'a', after: [] },
        { key: 'b', after: ['a'] },
        { key: 'c', after: ['b'] },
      ]);
      promoting(b, c);
      await flushAt();
      await flushAt();
      expect(states([a, b, c])).toEqual(['staged', 'promoting', 'promoting']);
      for (const id of [a, b, c]) expect(briefingsOf(id)).toHaveLength(0);
    });

    test('a merged or waived target is never part of a loop', async () => {
      const { b, c } = await looped();
      await flushAt();
      await rule(b, 'promote');
      await flushAt();
      // B's wait on C is waived: C waiting on B is no loop, and raises nothing.
      await flushAt();
      expect(briefingsOf(c)).toHaveLength(0);
      merge(b);
      await flushAt();
      expect(states([b, c])).toEqual(['promoted', 'promoted']);
      expect(briefingsOf(c)).toHaveLength(0);
    });
  });
});
