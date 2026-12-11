import { beforeEach, describe, expect, test } from 'vitest';
import { raiseBriefing, ruleBriefing, withdrawBriefing } from './briefings.js';
import type { DropZoneConfig } from './config.js';
import { type Db, openDb } from './db/open.js';
import {
  getDrop,
  getWorkItem,
  insertOutbox,
  listWorkItems,
  setWorkItemPrFiles,
  setWorkItemState,
  updateDrop,
  updateOutbox,
  upsertDropZone,
  upsertPullRequest,
  upsertWorkItem,
} from './db/repo.js';
import { ciBacklogSubject } from './flow/ci-backlog.js';
import {
  ciBacklogHold,
  enqueueNext,
  implementHold,
  mergeStall,
  OVERLAP_PREFIX,
  placementPaths,
  STALL_MIN_OPEN,
  zoneHold,
  zonePass,
} from './scheduler.js';
import { sharedFailures, syncSharedFailureBriefings } from './shared-failure.js';
import { plus, t0, tmpDbFile } from './test/helpers.js';
import { DEFAULT_USAGE_CONFIG } from './usage.js';
import type { CredentialProblem } from './vault/problems.js';

const zone: DropZoneConfig = {
  id: 'main',
  repo: 'octo/demo',
  readyLabel: 'agent-ready',
  gates: [],
  image: 'img:1',
  model: 'm',
  maxTurns: 10,
};

let db: Db;
const add = (n: number, priority: number, body = 'b') =>
  upsertWorkItem(db, {
    dropZoneId: 'main',
    issueNumber: n,
    title: 't',
    body,
    author: 'a',
    priority,
    isFix: false,
    issueCreatedAt: t0.toISOString(),
  });

beforeEach(() => {
  db = openDb(tmpDbFile());
  upsertDropZone(db, { id: 'main', repo: 'octo/demo', defaultBranch: 'main', configJson: '{}' });
});

describe('enqueueNext', () => {
  test('one implement drop per zone at a time', () => {
    add(1, 2);
    add(2, 2);
    expect(enqueueNext(db, zone, 'v1', DEFAULT_USAGE_CONFIG, t0)).not.toBeNull();
    expect(enqueueNext(db, zone, 'v1', DEFAULT_USAGE_CONFIG, t0)).toBeNull();
  });

  test('queues an implement drop for the top item and marks it in_flight', () => {
    add(1, 2);
    const top = add(2, 0);
    const id = enqueueNext(db, zone, 'v7', DEFAULT_USAGE_CONFIG, t0)!;
    expect(getDrop(db, id)).toMatchObject({
      state: 'queued',
      role: 'implement',
      workItemId: top.id,
      promptVersion: 'v7',
      image: 'img:1',
    });
    expect(listWorkItems(db, 'main', 'in_flight').map((w) => w.id)).toEqual([top.id]);
  });

  test('skips a blocked ready item and starts the next', () => {
    const blocked = add(1, 0);
    upsertWorkItem(db, { ...blocked, blockedBy: ['#9'] });
    const next = add(2, 2);
    const id = enqueueNext(db, zone, 'v1', DEFAULT_USAGE_CONFIG, t0)!;
    expect(getDrop(db, id)?.workItemId).toBe(next.id);
    expect(listWorkItems(db, 'main', 'ready').map((w) => w.id)).toEqual([blocked.id]);
  });

  test('a lone blocked item starts nothing', () => {
    const blocked = add(1, 0);
    upsertWorkItem(db, { ...blocked, blockedBy: ['1 unreadable blocker'] });
    expect(enqueueNext(db, zone, 'v1', DEFAULT_USAGE_CONFIG, t0)).toBeNull();
  });

  test('returns null when nothing is ready', () => {
    expect(enqueueNext(db, zone, 'v1', DEFAULT_USAGE_CONFIG, t0)).toBeNull();
  });

  test('enqueues again once the previous drop is finished', () => {
    add(1, 2);
    add(2, 2);
    const id = enqueueNext(db, zone, 'v1', DEFAULT_USAGE_CONFIG, t0)!;
    db.prepare("UPDATE drops SET state = 'succeeded' WHERE id = ?").run(id);
    expect(enqueueNext(db, zone, 'v1', DEFAULT_USAGE_CONFIG, t0)).not.toBeNull();
  });
});

describe('credential problems park dispatch (Task 4)', () => {
  const problem: CredentialProblem = {
    zoneId: 'main',
    kind: 'missing',
    credential: 'githubReviewerToken',
    message: 'zone main uses two bots, and no GitHub reviewer token is set',
  };

  test('a zone with a credential problem is parked by the scheduler with the problem as its reason, and dispatches once the credential arrives', async () => {
    add(1, 0);
    const logs: string[] = [];
    const run = async () => {
      enqueueNext(db, zone, 'v1', DEFAULT_USAGE_CONFIG, t0);
    };
    const drops = () => (db.prepare('SELECT COUNT(*) AS n FROM drops').get() as { n: number }).n;
    expect(await zonePass(zone, [problem], run, (l) => logs.push(l))).toEqual({
      held: `credentials: ${problem.message}`,
    });
    expect(zoneHold('main')).toBe(`credentials: ${problem.message}`);
    expect(drops()).toBe(0);
    // Said once while it lasts, not every pass.
    await zonePass(zone, [problem], run, (l) => logs.push(l));
    expect(logs).toEqual([`zone main parked: credentials: ${problem.message}`]);
    // The credential arrives: the next pass dispatches and the hold clears.
    expect(await zonePass(zone, [], run, (l) => logs.push(l))).toEqual({ held: null });
    expect(zoneHold('main')).toBeUndefined();
    expect(drops()).toBe(1);
    expect(logs.at(-1)).toBe('zone main: credentials in order, dispatch resumes');
  });
});

describe('an app zone whose recorded ids GitHub refuses is parked (issue #267)', () => {
  test('the refusal is the park reason; nothing of the zone runs; it dispatches once the ids verify', async () => {
    add(1, 0);
    const logs: string[] = [];
    let ran = 0;
    const run = async () => {
      ran++;
    };
    let refusal: string | undefined =
      'main: the recorded author repository id does not match octo/demo';
    const verify = async () => refusal;
    expect(await zonePass(zone, [], run, (l) => logs.push(l), verify)).toEqual({
      held: `app: ${refusal}`,
    });
    expect(zoneHold('main')).toBe(`app: ${refusal}`);
    expect(ran).toBe(0);
    expect(logs).toEqual([`zone main parked: app: ${refusal}`]);
    refusal = undefined;
    expect(await zonePass(zone, [], run, (l) => logs.push(l), verify)).toEqual({ held: null });
    expect(zoneHold('main')).toBeUndefined();
    expect(ran).toBe(1);
  });

  test('a credential problem parks first, without asking GitHub', async () => {
    let asked = 0;
    const problem: CredentialProblem = {
      zoneId: 'main',
      kind: 'missing',
      credential: 'claudeToken',
      message: 'no Claude token is set',
    };
    await zonePass(
      zone,
      [problem],
      async () => {},
      () => {},
      async () => {
        asked++;
        return 'refused';
      },
    );
    expect(asked).toBe(0);
    await zonePass(
      zone,
      [],
      async () => {},
      () => {},
    );
  });
});

describe('push_pending', () => {
  test('scheduler counts pending pushes toward maxConcurrentImplement', () => {
    add(1, 2);
    add(2, 2);
    const first = enqueueNext(
      db,
      { ...zone, maxConcurrentImplement: 1 },
      'v1',
      DEFAULT_USAGE_CONFIG,
      t0,
    )!;
    updateDrop(db, first, { state: 'push_pending' });
    expect(
      enqueueNext(db, { ...zone, maxConcurrentImplement: 1 }, 'v1', DEFAULT_USAGE_CONFIG, t0),
    ).toBeNull();
    expect(
      enqueueNext(db, { ...zone, maxConcurrentImplement: 2 }, 'v1', DEFAULT_USAGE_CONFIG, t0),
    ).not.toBeNull();
  });
});

const placement = (...spans: string[]) =>
  `## Summary\n\nx\n\n## Placement\n\n${spans.map((p) => `\`${p}\``).join(', ')}\n\n## Out of scope\n\n- none\n`;

describe('placementPaths', () => {
  test('the issue examples', () => {
    expect(
      placementPaths(
        placement('apps/server/src/flow/decide.ts', 'apps/server/src/flow/snapshot.ts'),
      ),
    ).toEqual(['apps/server/src/flow/decide.ts', 'apps/server/src/flow/snapshot.ts']);
    expect(placementPaths(placement('apps/server/src/flow/'))).toEqual(['apps/server/src/flow/']);
    expect(placementPaths('## Placement\n\nTests beside each.\n')).toEqual([]);
  });

  test('[] without a Placement section', () => {
    expect(placementPaths('## Summary\n\nSee `apps/x.ts`.\n')).toEqual([]);
    expect(placementPaths('')).toEqual([]);
  });

  test('a fenced block under Placement is ignored', () => {
    const body = [
      '## Placement',
      '',
      '`apps/a.ts`',
      '```',
      '`apps/fenced.ts`',
      '```',
      '~~~ts',
      'const x = `apps/tilde.ts`;',
      '~~~',
      '`apps/b.ts`',
    ].join('\n');
    expect(placementPaths(body)).toEqual(['apps/a.ts', 'apps/b.ts']);
  });

  test('spans outside Placement are ignored', () => {
    const body =
      '## Summary\n\n`apps/before.ts`\n\n## Placement\n\n`apps/in.ts`\n\n## Order\n\n`apps/after.ts`\n';
    expect(placementPaths(body)).toEqual(['apps/in.ts']);
  });

  test('a leading ./ is stripped, duplicates go, and the result is sorted', () => {
    expect(placementPaths(placement('./src/z.ts', 'src/a.ts', 'src/z.ts'))).toEqual([
      'src/a.ts',
      'src/z.ts',
    ]);
  });

  test('a directory keeps its trailing /', () => {
    expect(placementPaths(placement('./apps/server/src/db/', 'docs/'))).toEqual([
      'apps/server/src/db/',
      'docs/',
    ]);
  });

  test('spans that are not paths are ignored', () => {
    expect(
      placementPaths(placement('npm test', 'maxOpenPrs', 'pr_open', 'README.md', 'enqueueNext()')),
    ).toEqual(['README.md']);
  });

  test("this issue's own Placement", () => {
    const body =
      '## Placement\n\n`apps/server/src/scheduler.ts`, `apps/server/src/flow/snapshot.ts`, `apps/server/src/flow/reconcile.ts` (observe mode), the zone config schema and docs, a migration under `apps/server/src/db/`, the status text on the floor and in `ctl`, and tests beside each.\n\n## Out of scope\n';
    expect(placementPaths(body)).toEqual([
      'apps/server/src/db/',
      'apps/server/src/flow/reconcile.ts',
      'apps/server/src/flow/snapshot.ts',
      'apps/server/src/scheduler.ts',
    ]);
  });
});

describe('enqueueNext holds back overlap and caps open PRs (issue #291)', () => {
  /** A pr_open item with PR #`pr` whose stored file list is `files` (null: unknown). */
  const openPr = (n: number, pr: number, files: string[] | null) => {
    const item = add(n, 5);
    setWorkItemState(db, item.id, 'pr_open', undefined, t0);
    upsertPullRequest(
      db,
      { workItemId: item.id, number: pr, headRef: `agent/issue-${n}`, headSha: 's', state: 'open' },
      t0,
    );
    setWorkItemPrFiles(db, item.id, files);
    return item;
  };
  const started = (id: string | null) => (id === null ? null : getDrop(db, id)?.workItemId);

  test('an overlapping top item is skipped and the next starts; the held one says why', () => {
    openPr(10, 257, ['apps/server/src/flow/decide.ts', 'docs/x.md']);
    const top = add(
      1,
      0,
      placement('apps/server/src/flow/decide.ts', 'apps/server/src/flow/snapshot.ts'),
    );
    const next = add(2, 1, placement('apps/stick/src/runner.ts'));
    expect(started(enqueueNext(db, zone, 'v1', DEFAULT_USAGE_CONFIG, t0))).toBe(next.id);
    expect(getWorkItem(db, top.id)).toMatchObject({
      state: 'ready',
      reason: 'waiting: overlaps #257 on apps/server/src/flow/decide.ts',
    });
    expect(getWorkItem(db, top.id)?.reason?.startsWith(OVERLAP_PREFIX)).toBe(true);
  });

  test('the hold goes once the PR leaves pr_open, and the item starts', () => {
    const pr = openPr(10, 257, ['src/a.ts']);
    const top = add(1, 0, placement('src/a.ts'));
    expect(enqueueNext(db, zone, 'v1', DEFAULT_USAGE_CONFIG, t0)).toBeNull();
    expect(getWorkItem(db, top.id)?.reason).toBe('waiting: overlaps #257 on src/a.ts');
    setWorkItemState(db, pr.id, 'done', 'merged', t0);
    expect(started(enqueueNext(db, zone, 'v1', DEFAULT_USAGE_CONFIG, t0))).toBe(top.id);
    expect(getWorkItem(db, top.id)).toMatchObject({ state: 'in_flight', reason: null });
  });

  test('a directory in Placement overlaps a PR file under it', () => {
    openPr(10, 31, ['apps/server/src/flow/decide.ts']);
    const top = add(1, 0, placement('apps/server/src/flow/'));
    const next = add(2, 1, placement('apps/server/src/flowers.ts'));
    expect(started(enqueueNext(db, zone, 'v1', DEFAULT_USAGE_CONFIG, t0))).toBe(next.id);
    expect(getWorkItem(db, top.id)?.reason).toBe(
      'waiting: overlaps #31 on apps/server/src/flow/decide.ts',
    );
  });

  test('the first match in sorted order is the one named', () => {
    openPr(10, 40, ['b/z.ts']);
    openPr(11, 41, ['a/y.ts']);
    const top = add(1, 0, placement('b/z.ts', 'a/y.ts'));
    enqueueNext(db, zone, 'v1', DEFAULT_USAGE_CONFIG, t0);
    expect(getWorkItem(db, top.id)?.reason).toBe('waiting: overlaps #41 on a/y.ts');
  });

  test('an open PR with an unknown file list holds nothing back', () => {
    openPr(10, 257, null);
    const top = add(1, 0, placement('src/a.ts'));
    expect(started(enqueueNext(db, zone, 'v1', DEFAULT_USAGE_CONFIG, t0))).toBe(top.id);
  });

  test('an item with no Placement paths is never held', () => {
    openPr(10, 257, ['src/a.ts']);
    const top = add(1, 0, '## Placement\n\nTests beside each.\n');
    expect(started(enqueueNext(db, zone, 'v1', DEFAULT_USAGE_CONFIG, t0))).toBe(top.id);
  });

  test('maxOpenPrs reached starts no implement drop; one leaving pr_open lets one start', () => {
    const capped = { ...zone, maxOpenPrs: 2 };
    const a = openPr(10, 100, ['x/a.ts']);
    openPr(11, 101, ['x/b.ts']);
    const top = add(1, 0, placement('y/c.ts'));
    expect(enqueueNext(db, capped, 'v1', DEFAULT_USAGE_CONFIG, t0)).toBeNull();
    expect(getWorkItem(db, top.id)?.state).toBe('ready');
    setWorkItemState(db, a.id, 'done', 'merged', t0);
    expect(started(enqueueNext(db, capped, 'v1', DEFAULT_USAGE_CONFIG, t0))).toBe(top.id);
  });

  test('maxOpenPrs absent: open PRs never cap', () => {
    for (let n = 10; n < 15; n++) openPr(n, n, null);
    const top = add(1, 0);
    expect(started(enqueueNext(db, zone, 'v1', DEFAULT_USAGE_CONFIG, t0))).toBe(top.id);
  });
});

describe('enqueueNext holds back an item overlapping one building now (#843)', () => {
  const two = { ...zone, maxConcurrentImplement: 2 };
  const started = (id: string | null) => (id === null ? null : getDrop(db, id)?.workItemId);

  test("an in-flight item's directory Placement holds an item naming a file in it, until it leaves in_flight", () => {
    const building = add(840, 0, placement('apps/server/src/vault/'));
    const drop = enqueueNext(db, two, 'v1', DEFAULT_USAGE_CONFIG, t0);
    expect(started(drop)).toBe(building.id);
    const held = add(841, 0, placement('apps/server/src/vault/gitlab.ts'));
    const free = add(842, 1, placement('apps/server/src/clone/'));
    expect(started(enqueueNext(db, two, 'v1', DEFAULT_USAGE_CONFIG, t0))).toBe(free.id);
    expect(getWorkItem(db, held.id)).toMatchObject({
      state: 'ready',
      reason: 'waiting: overlaps #840 on apps/server/src/vault/gitlab.ts',
    });
    // The building item opens a PR touching other files only: no PR overlaps, the hold clears.
    updateDrop(db, drop ?? '', { state: 'succeeded' });
    setWorkItemState(db, building.id, 'pr_open', undefined, t0);
    upsertPullRequest(
      db,
      {
        workItemId: building.id,
        number: 900,
        headRef: 'agent/issue-840',
        headSha: 's',
        state: 'open',
      },
      t0,
    );
    setWorkItemPrFiles(db, building.id, ['docs/x.md']);
    setWorkItemState(db, free.id, 'done', 'merged', t0);
    expect(started(enqueueNext(db, two, 'v1', DEFAULT_USAGE_CONFIG, t0))).toBe(held.id);
    expect(getWorkItem(db, held.id)).toMatchObject({ state: 'in_flight', reason: null });
  });

  test('an in-flight item that names no path overlaps nothing', () => {
    const building = add(1, 0, '## Placement\n\nTests beside each.\n');
    expect(started(enqueueNext(db, two, 'v1', DEFAULT_USAGE_CONFIG, t0))).toBe(building.id);
    const next = add(2, 0, placement('src/a.ts'));
    expect(started(enqueueNext(db, two, 'v1', DEFAULT_USAGE_CONFIG, t0))).toBe(next.id);
  });
});

describe('enqueueNext starts no implement while a shared CI failure is open (#991)', () => {
  const rows = [3, 5, 9].map((n) => ({
    itemId: n,
    prNumber: n,
    headSha: 's',
    signatures: ['preflight|src/a.test.ts:177'],
  }));

  test('held with the reason while open; starts once it is withdrawn', () => {
    const top = add(1, 0, '## Placement\n\n`src/x.ts`\n');
    syncSharedFailureBriefings(db, 'main', sharedFailures(rows), t0);
    expect(enqueueNext(db, zone, 'v1', DEFAULT_USAGE_CONFIG, t0)).toBeNull();
    expect(getWorkItem(db, top.id)).toMatchObject({
      state: 'ready',
      reason: 'waiting: shared CI failure (preflight) on 3 PRs',
    });
    syncSharedFailureBriefings(db, 'main', sharedFailures(rows.slice(0, 2)), t0);
    const id = enqueueNext(db, zone, 'v1', DEFAULT_USAGE_CONFIG, t0);
    expect(id === null ? null : getDrop(db, id)?.workItemId).toBe(top.id);
    expect(getWorkItem(db, top.id)?.reason).toBeNull();
  });
});

describe('mergeStall (#989)', () => {
  const H = 3_600_000;
  const stall = { mergeStallHours: 4 };
  const last = t0.toISOString();

  test('STALL_MIN_OPEN is 3', () => {
    expect(STALL_MIN_OPEN).toBe(3);
  });

  test('exactly H hours holds, and past it', () => {
    expect(mergeStall(stall, 5, last, plus(t0, 4 * H))).toBe(
      'waiting: no merge in 4h with 5 open PRs',
    );
    expect(mergeStall(stall, 5, last, plus(t0, 4 * H + 60_000))).toBe(
      'waiting: no merge in 4h with 5 open PRs',
    );
  });

  test('H hours minus a minute does not hold', () => {
    expect(mergeStall(stall, 5, last, plus(t0, 4 * H - 60_000))).toBeNull();
  });

  test('below STALL_MIN_OPEN open PRs does not hold; at it, it does', () => {
    expect(mergeStall(stall, 2, last, plus(t0, 10 * H))).toBeNull();
    expect(mergeStall(stall, 3, last, plus(t0, 10 * H))).toBe(
      'waiting: no merge in 4h with 3 open PRs',
    );
  });

  test('key 0 does not hold', () => {
    expect(mergeStall({ mergeStallHours: 0 }, 20, last, plus(t0, 96 * H))).toBeNull();
  });

  test('no clock start does not hold', () => {
    expect(mergeStall(stall, 5, null, plus(t0, 96 * H))).toBeNull();
  });
});

describe('enqueueNext holds new implements while merges stall (#989)', () => {
  const H = 3_600_000;
  const stalled = { ...zone, mergeStallHours: 4 };
  const started = (id: string | null) => (id === null ? null : getDrop(db, id)?.workItemId);
  const implementDrops = () =>
    (
      db.prepare("SELECT COUNT(*) AS n FROM drops WHERE role = 'implement'").get() as {
        n: number;
      }
    ).n;
  /** A pr_open item whose PR was first seen at `when`. */
  const openPr = (n: number, when: Date = t0) => {
    const item = add(n, 5);
    setWorkItemState(db, item.id, 'pr_open', undefined, when);
    upsertPullRequest(
      db,
      { workItemId: item.id, number: n, headRef: `agent/issue-${n}`, headSha: 's', state: 'open' },
      when,
    );
    setWorkItemPrFiles(db, item.id, []);
    return item;
  };
  const outboxMerge = (itemId: number, when: Date) => {
    insertOutbox(db, {
      id: `o-${itemId}`,
      opKey: `merge:${itemId}`,
      kind: 'merge',
      workItemId: itemId,
      zoneId: 'main',
      payloadJson: '{}',
      state: 'pending',
      createdAt: when.toISOString(),
    });
    updateOutbox(db, `merge:${itemId}`, { state: 'done' }, when);
  };

  test('stalled: no implement drop row is inserted; after a merge is recorded, one is', () => {
    const merged = openPr(9);
    outboxMerge(merged.id, t0);
    setWorkItemState(db, merged.id, 'done', 'merged', t0);
    for (let n = 10; n < 15; n++) openPr(n);
    const top = add(1, 0);
    const now = plus(t0, 4 * H + 60_000);
    expect(implementHold(db, stalled, now)).toBe('waiting: no merge in 4h with 5 open PRs');
    expect(enqueueNext(db, stalled, 'v1', DEFAULT_USAGE_CONFIG, now)).toBeNull();
    expect(implementDrops()).toBe(0);
    expect(getWorkItem(db, top.id)?.state).toBe('ready');
    // Under the threshold, the same zone starts one.
    expect(implementHold(db, stalled, plus(t0, 4 * H - 60_000))).toBeNull();
    // A PR merges (through the outbox) while still 5 stay open: the clock restarts.
    const next = openPr(15);
    outboxMerge(next.id, now);
    setWorkItemState(db, next.id, 'done', 'merged', now);
    expect(started(enqueueNext(db, stalled, 'v1', DEFAULT_USAGE_CONFIG, now))).toBe(top.id);
    expect(implementDrops()).toBe(1);
  });

  test('a merge seen on the forge (no outbox row) restarts the clock too', () => {
    const items = [10, 11, 12, 13].map((n) => openPr(n));
    const top = add(1, 0);
    const now = plus(t0, 5 * H);
    expect(enqueueNext(db, stalled, 'v1', DEFAULT_USAGE_CONFIG, now)).toBeNull();
    setWorkItemState(db, items[0]!.id, 'done', 'merged', now);
    expect(started(enqueueNext(db, stalled, 'v1', DEFAULT_USAGE_CONFIG, now))).toBe(top.id);
  });

  test('with no merge ever, the clock starts at the earliest open PR of the pr_open items', () => {
    // A closed item's older PR row does not start the clock.
    const gone = openPr(9, plus(t0, -48 * H));
    setWorkItemState(db, gone.id, 'done', 'closed', t0);
    openPr(10, plus(t0, 1 * H));
    openPr(11, plus(t0, 2 * H));
    openPr(12, plus(t0, 3 * H));
    add(1, 0);
    expect(implementHold(db, stalled, plus(t0, 5 * H - 60_000))).toBeNull();
    expect(implementHold(db, stalled, plus(t0, 5 * H))).toBe(
      'waiting: no merge in 4h with 3 open PRs',
    );
    expect(enqueueNext(db, stalled, 'v1', DEFAULT_USAGE_CONFIG, plus(t0, 5 * H))).toBeNull();
    expect(implementDrops()).toBe(0);
  });

  test('with no merge ever, a new head on the earliest PR does not restart the clock (#1038)', () => {
    const first = openPr(10, plus(t0, -6 * H));
    openPr(11, plus(t0, -3 * H));
    openPr(12, plus(t0, -3 * H));
    // A resolve push to the earliest PR within the last hour.
    upsertPullRequest(
      db,
      { workItemId: first.id, number: 10, headRef: 'agent/issue-10', headSha: 's2', state: 'open' },
      plus(t0, -30 * 60_000),
    );
    add(1, 0);
    expect(implementHold(db, stalled, t0)).toBe('waiting: no merge in 4h with 3 open PRs');
    expect(enqueueNext(db, stalled, 'v1', DEFAULT_USAGE_CONFIG, t0)).toBeNull();
    expect(implementDrops()).toBe(0);
  });

  test('a last merge older than the open PRs starts the clock: the third PR holds at once', () => {
    const merged = openPr(9, plus(t0, -48 * H));
    setWorkItemState(db, merged.id, 'done', 'merged', plus(t0, -48 * H));
    openPr(10, plus(t0, -2 * H));
    openPr(11, plus(t0, -1 * H));
    expect(implementHold(db, stalled, t0)).toBeNull();
    openPr(12, t0);
    expect(implementHold(db, stalled, t0)).toBe('waiting: no merge in 4h with 3 open PRs');
  });

  test('with no merge ever and no PR row for the pr_open items, nothing holds', () => {
    for (let n = 10; n < 15; n++) setWorkItemState(db, add(n, 5).id, 'pr_open', undefined, t0);
    const top = add(1, 0);
    const now = plus(t0, 96 * H);
    expect(implementHold(db, stalled, now)).toBeNull();
    expect(started(enqueueNext(db, stalled, 'v1', DEFAULT_USAGE_CONFIG, now))).toBe(top.id);
  });

  test('2 open PRs never hold, nor mergeStallHours 0', () => {
    openPr(10);
    openPr(11);
    const top = add(1, 0);
    const now = plus(t0, 10 * H);
    expect(implementHold(db, stalled, now)).toBeNull();
    for (let n = 12; n < 30; n++) openPr(n);
    expect(implementHold(db, { ...zone, mergeStallHours: 0 }, plus(t0, 96 * H))).toBeNull();
    expect(
      started(enqueueNext(db, { ...zone, mergeStallHours: 0 }, 'v1', DEFAULT_USAGE_CONFIG, now)),
    ).toBe(top.id);
  });

  test('when the open PR cap and the hold both apply, the cap is the reason', () => {
    for (let n = 10; n < 15; n++) openPr(n);
    add(1, 0);
    const both = { ...stalled, maxOpenPrs: 3 };
    const now = plus(t0, 10 * H);
    expect(mergeStall(both, 5, t0.toISOString(), now)).not.toBeNull();
    expect(implementHold(db, both, now)).toBe('waiting: 5 open PRs (cap 3)');
    expect(enqueueNext(db, both, 'v1', DEFAULT_USAGE_CONFIG, now)).toBeNull();
  });
});

describe('an open ci_backlog briefing holds new implements in its zone (#997)', () => {
  const raise = (zoneId: string, prs: number[]) =>
    raiseBriefing(
      db,
      {
        zoneId,
        kind: 'ci_backlog',
        subject: ciBacklogSubject(zoneId),
        decision: 'd',
        why: 'w',
        options: [{ id: 'noted', label: 'Noted', effect: 'none' }],
        source: 'server',
        sourceRef: prs.join(','),
      },
      t0,
    );

  test('no implement starts while it is open, with the exact wait reason; withdrawn, one starts', () => {
    const top = add(1, 0);
    raise('main', [10, 11, 12]);
    expect(ciBacklogHold(db, 'main')).toBe(
      'waiting: CI backlog (3 pull requests waiting for a runner)',
    );
    expect(enqueueNext(db, zone, 'v1', DEFAULT_USAGE_CONFIG, t0)).toBeNull();
    expect(getWorkItem(db, top.id)?.state).toBe('ready');
    withdrawBriefing(db, 'main', ciBacklogSubject('main'), t0);
    expect(ciBacklogHold(db, 'main')).toBeNull();
    const id = enqueueNext(db, zone, 'v1', DEFAULT_USAGE_CONFIG, t0);
    expect(id === null ? null : getDrop(db, id)?.workItemId).toBe(top.id);
  });

  test('an open briefing in zone A does not hold zone B', () => {
    upsertDropZone(db, { id: 'b', repo: 'octo/b', defaultBranch: 'main', configJson: '{}' });
    const inB = upsertWorkItem(db, {
      dropZoneId: 'b',
      issueNumber: 7,
      title: 't',
      body: 'b',
      author: 'a',
      priority: 0,
      isFix: false,
      issueCreatedAt: t0.toISOString(),
    });
    add(1, 0);
    raise('main', [10, 11]);
    expect(ciBacklogHold(db, 'b')).toBeNull();
    const id = enqueueNext(db, { ...zone, id: 'b' }, 'v1', DEFAULT_USAGE_CONFIG, t0);
    expect(id === null ? null : getDrop(db, id)?.workItemId).toBe(inB.id);
    expect(enqueueNext(db, zone, 'v1', DEFAULT_USAGE_CONFIG, t0)).toBeNull();
  });

  test('a briefing ruled while the backlog lasts still holds its zone, and only its zone (#1031)', () => {
    upsertDropZone(db, { id: 'b', repo: 'octo/b', defaultBranch: 'main', configJson: '{}' });
    const inB = upsertWorkItem(db, {
      dropZoneId: 'b',
      issueNumber: 7,
      title: 't',
      body: 'b',
      author: 'a',
      priority: 0,
      isFix: false,
      issueCreatedAt: t0.toISOString(),
    });
    const top = add(1, 0);
    const id = raise('main', [10, 11, 12]);
    expect(ruleBriefing(db, id, 'noted', '', t0).ok).toBe(true);
    expect(ciBacklogHold(db, 'main')).toBe(
      'waiting: CI backlog (3 pull requests waiting for a runner)',
    );
    expect(enqueueNext(db, zone, 'v1', DEFAULT_USAGE_CONFIG, t0)).toBeNull();
    expect(getWorkItem(db, top.id)?.state).toBe('ready');
    expect(ciBacklogHold(db, 'b')).toBeNull();
    const inBDrop = enqueueNext(db, { ...zone, id: 'b' }, 'v1', DEFAULT_USAGE_CONFIG, t0);
    expect(inBDrop === null ? null : getDrop(db, inBDrop)?.workItemId).toBe(inB.id);
  });
});
