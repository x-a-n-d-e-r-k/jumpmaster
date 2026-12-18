import { DropPayloadSchema } from '@jumpmaster/protocol';
import { beforeEach, describe, expect, test } from 'vitest';
import {
  applyPendingRulings,
  listBriefings,
  raiseBriefing,
  refuteVerdicts,
  ruleBriefing,
  syncParkBriefings,
  whyBasis,
} from '../briefings.js';
import type { ClaudeConfig, Config, DropZoneConfig } from '../config.js';
import { openDb } from '../db/open.js';
import {
  getDrop,
  getPullRequest,
  getWorkItem,
  insertDrop,
  insertStick,
  listObservations,
  recordUsageWindows,
  setKilled,
  setUsageState,
  setWorkItemState,
  setZoneMode,
  updateDrop,
  upsertDropZone,
  upsertPullRequest,
  upsertWorkItem,
  type WorkItemState,
} from '../db/repo.js';
import { reconcileZone } from '../flow/reconcile.js';
import { zonePass } from '../flow/snapshot.js';
import { refreshGoals } from '../goals.js';
import { expireLeases, leaseNextDrop } from '../leases.js';
import { buildPayload, promptVersions } from '../payloads.js';
import { applyResult } from '../results.js';
import { syncDropZone } from '../sync.js';
import { crewOn, crewWorld, GOAL, ISSUE_BODY, parsedCrew } from '../test/crew.js';
import { makeZone, usageCfg, type ZoneWorld } from '../test/fixtures.js';
import {
  arbiterHarness,
  FABLE_CLAUDE,
  type Harness,
  type HealRound,
  headN,
  reviewRounds,
  ruling,
  toHealsExhausted,
  toPrOpen,
} from '../test/flowHarness.js';
import { plus, t0 } from '../test/helpers.js';
import { applyCrewActions, OPEN_STATES } from './actions.js';
import { flushCrewOps } from './flush.js';
import {
  type CrewInputJson,
  crewDropsToday,
  enqueueCrew,
  MAX_LOST_REFUTE_REFUNDS,
  nextCrewWork,
  raiseRefuteExhausted,
  requestCrewCycle,
  reviewDisagreement,
} from './schedule.js';
import {
  getCrewIssue,
  getTriageRequest,
  recordTriageRequest,
  setCrewIssue,
  setTriageRequest,
} from './store.js';

const MIN = 60_000;

const secretsFor = () =>
  ({
    claudeToken: 'claude-secret',
    githubAuthorToken: 'author-secret',
    githubReviewerToken: 'reviewer-secret',
    joinToken: 'join',
    operatorToken: 'o'.repeat(32),
  }) as Config['secrets'];
const HOUR = 60 * MIN;

let w: ZoneWorld;
beforeEach(async () => {
  w = await crewWorld();
});

async function enqueue(at = t0, zone: DropZoneConfig = w.zone): Promise<string | null> {
  const pass = await zonePass(w.forges, zone, 'main');
  return enqueueCrew(w.db, w.forges, zone, pass, promptVersions(), usageCfg, at);
}

/** The zone with the audit of merged changes off: the lead cycle's own scheduling. */
const noAudit = (): DropZoneConfig => ({ ...w.zone, crew: { ...w.zone.crew, auditPerCycle: 0 } });

const work = (id: string) =>
  (JSON.parse(getDrop(w.db, id)?.inputJson ?? '{}') as CrewInputJson).work;

/** Finishes a crew drop so the next one may start. */
const finish = (id: string) => updateDrop(w.db, id, { state: 'succeeded' });

/** The zone's crew drops, of any state. */
const listCrewDrops = () =>
  w.db.prepare(`SELECT id FROM drops WHERE drop_zone_id = 'main' AND work_item_id IS NULL`).all();

function stagedIssue(key = 'add-docs'): number {
  const r = applyCrewActions(
    w.db,
    w.zone,
    {
      fileIssues: [
        { key, objective: 'document-every-endpoint', title: `Do ${key}`, body: ISSUE_BODY },
      ],
    },
    { kind: 'drop', dropId: 'd0' },
    t0,
  );
  const id = r.filed[0] ?? -1;
  setCrewIssue(w.db, id, { state: 'staged', number: 40, bodySha: 'sha-1' }, t0);
  return id;
}

function parkedItem(): number {
  const id = w.item(1, 'ready');
  setWorkItemState(w.db, id, 'parked', 'heal budget exhausted', t0);
  syncParkBriefings(w.db, w.zone, t0);
  return id;
}

describe('enqueueCrew', () => {
  test('nothing is enqueued when disabled, paused, killed, throttled or over the daily cap', async () => {
    expect(await enqueue(t0, makeZone())).toBeNull(); // crew.enabled defaults to false

    setZoneMode(w.db, 'main', 'paused', t0);
    expect(await enqueue()).toBeNull();
    setZoneMode(w.db, 'main', 'active', t0);

    setKilled(w.db, true, t0);
    expect(await enqueue()).toBeNull();
    setKilled(w.db, false, t0);

    setUsageState(w.db, { status: 'allowed', observedAt: t0.toISOString() }, t0);
    recordUsageWindows(w.db, { five_hour: { utilization: 0.95 } }, t0, null);
    expect(await enqueue()).toBeNull(); // finishing_only
    recordUsageWindows(w.db, { five_hour: { utilization: 0.1 } }, t0, null);

    const capped = { ...w.zone, crew: { ...crewOn, maxDropsPerDay: 2, cycleMinutes: 1 } };
    let at = t0;
    for (let n = 0; n < 2; n++) {
      const id = await enqueue(at, capped);
      expect(id).not.toBeNull();
      finish(id ?? '');
      at = plus(at, 2 * MIN);
    }
    expect(await enqueue(at, capped)).toBeNull();
    // The cap is a trailing 24 hours.
    expect(await enqueue(plus(t0, 25 * HOUR), capped)).not.toBeNull();
  });

  /** Records `n` finished crew drops 20 hours before `at`, older than any cycle interval. */
  function pastCrewDrops(n: number, at: Date): void {
    for (let i = 0; i < n; i++)
      insertDrop(
        w.db,
        {
          id: `past${i}`,
          dropZoneId: 'main',
          workItemId: null,
          role: 'crew-lead',
          state: 'succeeded',
        },
        plus(at, -20 * HOUR + i * 1000),
      );
  }

  test('maxDropsPerDay left unset is 0, no daily limit: 100 crew drops in the day still schedule work (#398)', async () => {
    const unset = { ...w.zone, crew: parsedCrew() };
    expect(unset.crew.maxDropsPerDay).toBe(0);
    const at = plus(t0, 2 * HOUR);
    pastCrewDrops(100, at);
    expect(await enqueue(at, unset)).not.toBeNull();
  });

  test('a positive maxDropsPerDay caps at the boundary: 60 of 60 holds, 59 schedules (#398)', async () => {
    const at = plus(t0, 2 * HOUR);
    const capped = { ...w.zone, crew: parsedCrew({ maxDropsPerDay: 60 }) };
    pastCrewDrops(59, at);
    expect(await enqueue(at, capped)).not.toBeNull();
    const other = await crewWorld();
    w = other;
    pastCrewDrops(60, at);
    expect(await enqueue(at, { ...w.zone, crew: parsedCrew({ maxDropsPerDay: 60 }) })).toBeNull();
  });

  test('with no daily limit the usage gate still holds every crew drop (#398)', async () => {
    const unset = { ...w.zone, crew: parsedCrew() };
    setUsageState(w.db, { pausedUntil: plus(t0, HOUR).toISOString() }, t0);
    expect(await enqueue(t0, unset)).toBeNull();
    expect(listCrewDrops()).toHaveLength(0);
  });

  test('rate-limited and lost crew drops do not count toward maxDropsPerDay', async () => {
    const capped = { ...w.zone, crew: { ...crewOn, maxDropsPerDay: 1, cycleMinutes: 1 } };
    const a = (await enqueue(t0, capped)) ?? '';
    updateDrop(w.db, a, { state: 'lost' });
    const b = (await enqueue(plus(t0, 2 * MIN), capped)) ?? '';
    expect(b).not.toBe('');
    updateDrop(w.db, b, {
      state: 'cancelled',
      resultJson: JSON.stringify({ status: 'rate_limited', gates: [] }),
    });
    const c = (await enqueue(plus(t0, 4 * MIN), capped)) ?? '';
    expect(c).not.toBe('');
    finish(c);
    expect(await enqueue(plus(t0, 6 * MIN), capped)).toBeNull();
  });

  test('a doctor drop is not a crew drop: it neither counts toward the cap nor blocks one', async () => {
    const capped = { ...w.zone, crew: { ...crewOn, maxDropsPerDay: 1, cycleMinutes: 1 } };
    insertDrop(
      w.db,
      { id: 'doc0', dropZoneId: 'main', workItemId: null, role: 'doctor', state: 'succeeded' },
      t0,
    );
    insertDrop(
      w.db,
      { id: 'doc1', dropZoneId: 'main', workItemId: null, role: 'doctor', state: 'queued' },
      t0,
    );
    expect(await enqueue(plus(t0, MIN), capped)).not.toBeNull();
  });

  test('an unparsed GOAL.md blocks the lead cycle but not diagnose or refute', async () => {
    w.f.state.files.set('main:GOAL.md', '# nothing here');
    const issue = stagedIssue();
    await refreshGoals(w.db, w.f.author, w.zone, 'main', t0);
    parkedItem();
    const d = (await enqueue()) ?? '';
    expect(work(d).role).toBe('diagnose');
    finish(d);
    const r = (await enqueue(plus(t0, MIN))) ?? '';
    expect(work(r)).toEqual({ role: 'refute', crewIssueId: issue, securityTouching: false });
    finish(r);
    setCrewIssue(w.db, issue, { refutedSha: 'sha-1' }, t0);
    expect(nextCrewWork(w.db, w.zone, plus(t0, 2 * MIN))).toEqual({ role: 'crew-lead' });
    expect(await enqueue(plus(t0, 2 * MIN))).toBeNull();
  });

  test('with one slot, crew drops lease only after queued item drops, and still lease once the queue drains', async () => {
    insertStick(w.db, { id: 'stick', name: 'stick', tokenHash: 'h', slots: 1 });
    const crew = (await enqueue()) ?? '';
    const item = w.item(2, 'in_flight');
    insertDrop(w.db, {
      id: 'impl',
      dropZoneId: 'main',
      workItemId: item,
      role: 'implement',
      state: 'queued',
      createdAt: plus(t0, MIN).toISOString(),
    });
    expect(leaseNextDrop(w.db, 'stick', plus(t0, 2 * MIN), 'open')?.dropId).toBe('impl');
    updateDrop(w.db, 'impl', { state: 'succeeded' });
    expect(leaseNextDrop(w.db, 'stick', plus(t0, 3 * MIN), 'open')?.dropId).toBe(crew);
  });

  test('diagnose precedes refute precedes the lead cycle; one crew drop at a time', async () => {
    const issue = stagedIssue();
    const item = parkedItem();
    const [briefing] = listBriefings(w.db, { zoneId: 'main', state: 'open' });
    expect(nextCrewWork(w.db, w.zone, t0)).toEqual({
      role: 'diagnose',
      briefingId: briefing?.id,
      itemId: item,
      basis: whyBasis(briefing?.why ?? 'no briefing'),
    });
    const d = (await enqueue()) ?? '';
    expect(work(d).role).toBe('diagnose');
    // Counted at enqueue: diagnose runs once per parked briefing.
    expect(listBriefings(w.db, { zoneId: 'main' })[0]?.diagnoseAttempts).toBe(1);
    expect(await enqueue(plus(t0, MIN))).toBeNull(); // one crew drop at a time
    finish(d);
    const r = (await enqueue(plus(t0, 2 * MIN))) ?? '';
    expect(work(r)).toEqual({ role: 'refute', crewIssueId: issue, securityTouching: false });
    expect(getCrewIssue(w.db, issue)?.refuteCount).toBe(1);
    finish(r);
    setCrewIssue(w.db, issue, { refutedSha: 'sha-1' }, t0);
    const l = (await enqueue(plus(t0, 3 * MIN))) ?? '';
    expect(work(l)).toEqual({ role: 'crew-lead' });
    finish(l);
    // The next cycle waits cycleMinutes.
    expect(nextCrewWork(w.db, noAudit(), plus(t0, 30 * MIN))).toBeNull();
    expect(nextCrewWork(w.db, w.zone, plus(t0, 64 * MIN))).toEqual({ role: 'crew-lead' });
  });

  describe('a lost refute gives its review back (#1085)', () => {
    const zone2 = (): DropZoneConfig => ({
      ...noAudit(),
      crew: { ...noAudit().crew, maxRefute: 2 },
    });
    const exhaustedBriefings = () =>
      listBriefings(w.db, { zoneId: 'main' }).filter((b) => b.kind === 'refute_exhausted');
    /** Enqueues a refute, leases it to `stick` at `at`, and lets its lease run out. */
    async function lostRefute(at: Date): Promise<string> {
      const id = (await enqueue(at, zone2())) ?? '';
      expect(work(id).role).toBe('refute');
      expect(leaseNextDrop(w.db, 'stick', at, 'open')?.dropId).toBe(id);
      expect(expireLeases(w.db, plus(at, MIN + 1))).toBe(1);
      expect(getDrop(w.db, id)?.state).toBe('lost');
      return id;
    }

    test('two lost refutes at maxRefute 2, then a live stick: a third refute, no briefing', async () => {
      insertStick(w.db, { id: 'stick', name: 'stick', tokenHash: 'h', slots: 1 });
      const issue = stagedIssue();
      await lostRefute(t0);
      expect(getCrewIssue(w.db, issue)?.refuteCount).toBe(0);
      await lostRefute(plus(t0, 5 * MIN));
      expect(getCrewIssue(w.db, issue)?.refuteCount).toBe(0);
      const at = plus(t0, 10 * MIN);
      const third = (await enqueue(at, zone2())) ?? '';
      expect(work(third)).toMatchObject({ role: 'refute', crewIssueId: issue });
      expect(leaseNextDrop(w.db, 'stick', at, 'open')?.dropId).toBe(third);
      expect(getCrewIssue(w.db, issue)?.refuteCount).toBe(1);
      expect(exhaustedBriefings()).toEqual([]);
    });

    test('lost refutes of one text are given back at most MAX_LOST_REFUTE_REFUNDS times', async () => {
      insertStick(w.db, { id: 'stick', name: 'stick', tokenHash: 'h', slots: 1 });
      const issue = stagedIssue();
      for (let i = 0; i < MAX_LOST_REFUTE_REFUNDS; i++) {
        await lostRefute(plus(t0, i * 5 * MIN));
        expect(getCrewIssue(w.db, issue)?.refuteCount).toBe(0);
      }
      await lostRefute(plus(t0, MAX_LOST_REFUTE_REFUNDS * 5 * MIN));
      expect(getCrewIssue(w.db, issue)?.refuteCount).toBe(1);
    });

    test("the issue's text changed before its refute was lost: the new text's count stays", async () => {
      insertStick(w.db, { id: 'stick', name: 'stick', tokenHash: 'h', slots: 1 });
      const issue = stagedIssue();
      const id = (await enqueue(t0, zone2())) ?? '';
      expect(leaseNextDrop(w.db, 'stick', t0, 'open')?.dropId).toBe(id);
      setCrewIssue(w.db, issue, { bodySha: 'sha-2', refuteCount: 1 }, t0);
      expireLeases(w.db, plus(t0, MIN + 1));
      expect(getDrop(w.db, id)?.state).toBe('lost');
      expect(getCrewIssue(w.db, issue)?.refuteCount).toBe(1);
    });
  });

  test('a refute is retried until maxRefute, and again once the body changes', async () => {
    const issue = stagedIssue();
    setCrewIssue(w.db, issue, { refuteCount: 2 }, t0);
    expect(nextCrewWork(w.db, w.zone, t0)).toEqual({ role: 'crew-lead' });
    setCrewIssue(w.db, issue, { refuteCount: 1, refutedSha: 'sha-1' }, t0);
    expect(nextCrewWork(w.db, w.zone, t0)).toEqual({ role: 'crew-lead' });
    setCrewIssue(w.db, issue, { bodySha: 'sha-2' }, t0);
    expect(nextCrewWork(w.db, w.zone, t0)).toEqual({ role: 'refute', crewIssueId: issue });
  });

  test('a staged issue whose refute budget ran out unjudged is put to Command, once', async () => {
    const issue = stagedIssue();
    setCrewIssue(w.db, issue, { refuteCount: 2 }, t0); // two refute drops died without a verdict
    expect(nextCrewWork(w.db, w.zone, t0)).toEqual({ role: 'crew-lead' });
    nextCrewWork(w.db, w.zone, plus(t0, MIN));
    const open = listBriefings(w.db, { zoneId: 'main', state: 'open' });
    expect(open).toHaveLength(1);
    expect(open[0]).toMatchObject({ kind: 'refute_exhausted', subject: `issue:${issue}` });
    expect(open[0]?.options.map((o) => o.effect)).toEqual(['promote_issue', 'reject_issue']);
    expect(open[0]?.decision).toBe(
      "Reviewers asked for changes to crew issue #40 2 times, and its latest text hasn't been " +
        'reviewed. Promote it as it reads now, or reject it?',
    );
  });

  test("the out-of-refutes briefing counts the issue's own refutes, in plain words", () => {
    for (const refuteCount of [3, 2]) {
      const issue = stagedIssue(`k${refuteCount}`);
      setCrewIssue(w.db, issue, { refuteCount, number: null }, t0);
      nextCrewWork(w.db, w.zone, t0);
      const open = listBriefings(w.db, { zoneId: 'main', state: 'open' }).filter(
        (b) => b.subject === `issue:${issue}`,
      );
      expect(open).toHaveLength(1);
      const [b] = open;
      expect(b?.decision).toContain(`${refuteCount} times`);
      expect(b?.decision).toBe(
        `Reviewers asked for changes to crew issue k${refuteCount} ${refuteCount} times, and ` +
          "its latest text hasn't been reviewed. Promote it as it reads now, or reject it?",
      );
      for (const text of [b?.decision ?? '', b?.why ?? '']) {
        expect(text).not.toContain('survived the refute');
        expect(text).not.toContain('refute verdict');
      }
      setCrewIssue(w.db, issue, { state: 'rejected' }, t0);
    }
  });

  test('a ruling newer than the last cycle makes the lead cycle due at once', async () => {
    const l = (await enqueue()) ?? '';
    finish(l);
    expect(nextCrewWork(w.db, noAudit(), plus(t0, 5 * MIN))).toBeNull();
    const b = raiseBriefing(
      w.db,
      {
        zoneId: 'main',
        kind: 'crew',
        subject: 'crew:x',
        decision: 'd',
        why: 'w',
        options: [
          { id: 'o1', label: 'a', effect: 'none' },
          { id: 'o2', label: 'b', effect: 'none' },
        ],
        source: 'crew',
      },
      t0,
    );
    ruleBriefing(w.db, b, 'o1', '', plus(t0, 6 * MIN));
    expect(nextCrewWork(w.db, w.zone, plus(t0, 7 * MIN))).toEqual({ role: 'crew-lead' });
  });

  test('a ruling on a parked or credits briefing does not make the lead cycle due', async () => {
    finish((await enqueue()) ?? '');
    parkedItem();
    const [b] = listBriefings(w.db, { zoneId: 'main', state: 'open' });
    ruleBriefing(w.db, b?.id ?? -1, 'leave', '', plus(t0, 2 * MIN));
    expect(nextCrewWork(w.db, noAudit(), plus(t0, 3 * MIN))).toBeNull();
  });

  test('crew-cycle makes the lead cycle due now', async () => {
    finish((await enqueue()) ?? '');
    expect(nextCrewWork(w.db, noAudit(), plus(t0, 5 * MIN))).toBeNull();
    requestCrewCycle('main', plus(t0, 5 * MIN));
    expect(nextCrewWork(w.db, w.zone, plus(t0, 6 * MIN))).toEqual({ role: 'crew-lead' });
  });

  test('observe records would_enqueue:crew-lead and creates no drop', async () => {
    setZoneMode(w.db, 'main', 'observe', t0);
    expect(await enqueue()).toBeNull();
    expect(w.db.prepare('SELECT COUNT(*) AS n FROM drops').get()).toEqual({ n: 0 });
    expect(listObservations(w.db, 'main').map((o) => o.action)).toEqual([
      'would_enqueue:crew-lead',
    ]);
  });

  test('the rendered input is stored on the drop', async () => {
    const id = (await enqueue()) ?? '';
    const stored = JSON.parse(getDrop(w.db, id)?.inputJson ?? '{}') as CrewInputJson;
    expect(stored.input).toContain('LIGHTHOUSE-TEXT');
    expect(stored.input).toContain(`<<<jm-data:${id}:begin`);
    expect(getDrop(w.db, id)).toMatchObject({
      role: 'crew-lead',
      workItemId: null,
      state: 'queued',
      promptVersion: promptVersions()['crew-lead'],
    });
  });

  test('reconcileZone enqueues crew work after implement work, and none with the crew off', async () => {
    w.item(1, 'ready');
    const pass = await zonePass(w.forges, w.zone, 'main');
    await reconcileZone(w.db, w.forges, w.zone, pass, promptVersions(), usageCfg, [], t0);
    const roles = w.db
      .prepare('SELECT role FROM drops ORDER BY rowid')
      .all()
      .map((r) => (r as { role: string }).role);
    expect(roles).toEqual(['implement', 'crew-lead']);

    const off = await crewWorld({ crew: makeZone().crew });
    const offPass = await zonePass(off.forges, off.zone, 'main');
    await reconcileZone(off.db, off.forges, off.zone, offPass, promptVersions(), usageCfg, [], t0);
    expect(off.db.prepare('SELECT COUNT(*) AS n FROM drops').get()).toEqual({ n: 0 });
  });
});

describe('early lead cycle when the queue empties (#757)', () => {
  // Cycle requests are kept in memory across tests: one older than every cycle here is no request.
  beforeEach(() => requestCrewCycle('main', new Date(0)));

  /** A lead cycle at t0, finished; then item 1 done `doneAfter` minutes later. */
  async function emptied(doneAfter = 5): Promise<number> {
    finish((await enqueue()) ?? '');
    const id = w.item(1, 'in_flight');
    setWorkItemState(w.db, id, 'done', undefined, plus(t0, doneAfter * MIN));
    return id;
  }

  function otherItem(zone: string, n: number, state: WorkItemState, at = t0): number {
    const wi = upsertWorkItem(w.db, {
      dropZoneId: zone,
      issueNumber: n,
      title: `Issue ${n}`,
      body: 'b',
      author: 'human',
      priority: 0,
      isFix: false,
      issueCreatedAt: '2026-01-01T00:00:00.000Z',
    });
    setWorkItemState(w.db, wi.id, state, undefined, at);
    return wi.id;
  }

  test('starts: an item done after the last cycle, nothing else open, 10 minutes passed', async () => {
    await emptied(5);
    expect(nextCrewWork(w.db, noAudit(), plus(t0, 10 * MIN))).toEqual({ role: 'crew-lead' });
  });

  test('the last item merging 33 minutes after the cycle starts one at once', async () => {
    await emptied(33);
    expect(nextCrewWork(w.db, noAudit(), plus(t0, 33 * MIN))).toEqual({ role: 'crew-lead' });
  });

  test('waits: 9 minutes since the last cycle', async () => {
    await emptied(4);
    expect(nextCrewWork(w.db, noAudit(), plus(t0, 9 * MIN))).toBeNull();
    expect(nextCrewWork(w.db, noAudit(), plus(t0, 10 * MIN))).toEqual({ role: 'crew-lead' });
  });

  test('waits: no item finished since the last cycle', async () => {
    finish((await enqueue()) ?? '');
    expect(nextCrewWork(w.db, noAudit(), plus(t0, 30 * MIN))).toBeNull();
  });

  test('waits: the item finished before the last cycle', async () => {
    const id = w.item(1, 'in_flight');
    setWorkItemState(w.db, id, 'done', undefined, plus(t0, -MIN));
    finish((await enqueue()) ?? '');
    expect(nextCrewWork(w.db, noAudit(), plus(t0, 30 * MIN))).toBeNull();
  });

  for (const state of ['ready', 'in_flight', 'pr_open'] as const) {
    test(`waits: an item still ${state}`, async () => {
      await emptied(5);
      otherItem('main', 2, state, plus(t0, 5 * MIN));
      expect(nextCrewWork(w.db, noAudit(), plus(t0, 30 * MIN))).toBeNull();
    });
  }

  for (const state of OPEN_STATES) {
    test(`waits: a crew issue still ${state}`, async () => {
      await emptied(5);
      const issue = stagedIssue();
      // refutedSha equal to bodySha: no refute work is due ahead of the lead cycle.
      setCrewIssue(w.db, issue, { state, refutedSha: 'sha-1' }, t0);
      expect(nextCrewWork(w.db, noAudit(), plus(t0, 30 * MIN))).toBeNull();
    });
  }

  test('once: after the early cycle drop exists, the same state waits', async () => {
    await emptied(5);
    const l = (await enqueue(plus(t0, 20 * MIN))) ?? '';
    expect(work(l)).toEqual({ role: 'crew-lead' });
    finish(l);
    expect(nextCrewWork(w.db, noAudit(), plus(t0, 21 * MIN))).toBeNull();
    expect(nextCrewWork(w.db, noAudit(), plus(t0, 79 * MIN))).toBeNull();
    expect(nextCrewWork(w.db, noAudit(), plus(t0, 80 * MIN))).toEqual({ role: 'crew-lead' });
  });

  test('parked: a parked item beside the finished one does not prevent it', async () => {
    await emptied(5);
    const p = otherItem('main', 2, 'ready');
    setWorkItemState(w.db, p, 'parked', 'heal budget exhausted', t0);
    expect(nextCrewWork(w.db, noAudit(), plus(t0, 30 * MIN))).toEqual({ role: 'crew-lead' });
  });

  test('waits: a crew issue promoted with no work item yet', async () => {
    await emptied(5);
    const issue = stagedIssue(); // crew issue number 40, no work item for it
    setCrewIssue(w.db, issue, { state: 'promoted', refutedSha: 'sha-1' }, plus(t0, 6 * MIN));
    expect(nextCrewWork(w.db, noAudit(), plus(t0, 30 * MIN))).toBeNull();
  });

  test('promoted: its ready work item waits, and once done the cycle starts', async () => {
    await emptied(5);
    const issue = stagedIssue();
    setCrewIssue(w.db, issue, { state: 'promoted', refutedSha: 'sha-1' }, plus(t0, 6 * MIN));
    const item = otherItem('main', 40, 'ready', plus(t0, 7 * MIN));
    expect(nextCrewWork(w.db, noAudit(), plus(t0, 30 * MIN))).toBeNull();
    setWorkItemState(w.db, item, 'done', 'merged', plus(t0, 20 * MIN));
    expect(nextCrewWork(w.db, noAudit(), plus(t0, 30 * MIN))).toEqual({ role: 'crew-lead' });
  });

  test('promoted: its parked work item does not prevent it', async () => {
    await emptied(5);
    const issue = stagedIssue();
    setCrewIssue(w.db, issue, { state: 'promoted', refutedSha: 'sha-1' }, plus(t0, 6 * MIN));
    const item = otherItem('main', 40, 'ready', plus(t0, 7 * MIN));
    setWorkItemState(w.db, item, 'parked', 'heal budget exhausted', plus(t0, 8 * MIN));
    expect(nextCrewWork(w.db, noAudit(), plus(t0, 30 * MIN))).toEqual({ role: 'crew-lead' });
  });

  test('stale orphan: promoted before the last cycle with no work item does not hold it', async () => {
    const issue = stagedIssue();
    setCrewIssue(w.db, issue, { state: 'promoted', refutedSha: 'sha-1' }, plus(t0, -MIN));
    await emptied(5);
    expect(nextCrewWork(w.db, noAudit(), plus(t0, 30 * MIN))).toEqual({ role: 'crew-lead' });
  });

  test('promoted with no number yet waits too', async () => {
    await emptied(5);
    const issue = stagedIssue();
    w.db.prepare('UPDATE crew_issues SET number = NULL WHERE id = ?').run(issue);
    setCrewIssue(w.db, issue, { state: 'promoted', refutedSha: 'sha-1' }, plus(t0, 6 * MIN));
    expect(nextCrewWork(w.db, noAudit(), plus(t0, 30 * MIN))).toBeNull();
  });

  test('chain: promoting the next issue after a merge starts no early cycle until it is done', async () => {
    // Only the crew's issues on the forge: the fixture's ready issues 1-5 would be queued work.
    for (const n of [1, 2, 3, 4, 5]) w.f.state.issues.delete(n);
    const zone = noAudit();
    finish((await enqueue(t0, zone)) ?? '');
    const filed = applyCrewActions(
      w.db,
      w.zone,
      {
        fileIssues: [
          { key: 'a', objective: 'document-every-endpoint', title: 'Do a', body: ISSUE_BODY },
          { key: 'b', objective: 'document-every-endpoint', title: 'Do b', body: ISSUE_BODY },
        ],
      },
      { kind: 'drop', dropId: 'd0' },
      t0,
    ).filed;
    const [a, b] = filed as [number, number];
    await flushCrewOps(w.db, w.forges, zone, [], t0);
    for (const id of [a, b]) {
      const row = getCrewIssue(w.db, id);
      expect(row?.state).toBe('staged');
      setCrewIssue(w.db, id, { state: 'promoting', refutedSha: row?.bodySha ?? '' }, t0);
    }
    /** One server pass: sync, then reconcile. */
    const pass = async (at: Date) => {
      await syncDropZone(w.db, w.forges, zone, at);
      await reconcileZone(
        w.db,
        w.forges,
        zone,
        await zonePass(w.forges, zone, 'main'),
        promptVersions(),
        usageCfg,
        [],
        at,
      );
    };
    const itemOf = (id: number) => {
      const n = getCrewIssue(w.db, id)?.number ?? -1;
      const row = w.db
        .prepare(`SELECT id FROM work_items WHERE drop_zone_id = 'main' AND issue_number = ?`)
        .get(n) as { id: number } | undefined;
      if (!row) throw new Error(`no work item for #${n}`);
      return row.id;
    };
    const leadDrops = () =>
      (
        w.db
          .prepare(
            `SELECT COUNT(*) AS n FROM drops WHERE drop_zone_id = 'main' AND role = 'crew-lead'`,
          )
          .get() as { n: number }
      ).n;

    // A is promoted; B waits for it to merge.
    await pass(plus(t0, MIN));
    expect([getCrewIssue(w.db, a)?.state, getCrewIssue(w.db, b)?.state]).toEqual([
      'promoted',
      'promoting',
    ]);
    // Sync admits A; it merges 20 minutes after the cycle.
    await syncDropZone(w.db, w.forges, zone, plus(t0, 2 * MIN));
    setWorkItemState(w.db, itemOf(a), 'done', 'merged', plus(t0, 20 * MIN));

    // The pass that promotes B starts no early cycle, though over 10 minutes have passed.
    await pass(plus(t0, 21 * MIN));
    expect(getCrewIssue(w.db, b)?.state).toBe('promoted');
    expect(leadDrops()).toBe(1);

    // Sync admits B; nothing starts while it is queued, and once it is done one early cycle does.
    await syncDropZone(w.db, w.forges, zone, plus(t0, 22 * MIN));
    expect(nextCrewWork(w.db, zone, plus(t0, 23 * MIN))).toBeNull();
    setWorkItemState(w.db, itemOf(b), 'done', 'merged', plus(t0, 30 * MIN));
    await pass(plus(t0, 31 * MIN));
    expect(leadDrops()).toBe(2);
    const last = w.db
      .prepare(`SELECT id FROM drops WHERE role = 'crew-lead' ORDER BY rowid DESC LIMIT 1`)
      .get() as { id: string };
    expect(work(last.id)).toEqual({ role: 'crew-lead' });
  });

  test("other zone: another zone's finished or open items don't count", async () => {
    upsertDropZone(w.db, {
      id: 'other',
      repo: 'octo/other',
      defaultBranch: 'main',
      configJson: '{}',
    });
    finish((await enqueue()) ?? '');
    otherItem('other', 1, 'done', plus(t0, 5 * MIN));
    expect(nextCrewWork(w.db, noAudit(), plus(t0, 30 * MIN))).toBeNull();

    const own = w.item(2, 'in_flight');
    setWorkItemState(w.db, own, 'done', undefined, plus(t0, 6 * MIN));
    otherItem('other', 3, 'pr_open', plus(t0, 6 * MIN));
    expect(nextCrewWork(w.db, noAudit(), plus(t0, 30 * MIN))).toEqual({ role: 'crew-lead' });
  });
});

describe('early lead cycle when an objective is marked done (#763)', () => {
  // Cycle requests are kept in memory across tests: one older than every cycle here is no request.
  beforeEach(() => requestCrewCycle('main', new Date(0)));

  const deps = { forges: () => w.forges, zone: () => w.zone };

  /** The lead reports the objective finished: Command's `objective_done` briefing, open. */
  function objectiveBriefing(at: Date): number {
    const r = applyCrewActions(
      w.db,
      w.zone,
      { objectiveDone: { key: 'document-every-endpoint', why: 'All merged.' } },
      { kind: 'drop', dropId: 'd1' },
      at,
    );
    const id = r.briefings[0];
    if (id === undefined) throw new Error('no objective_done briefing');
    return id;
  }

  function rule(id: number, choice: 'done' | 'keep', at: Date): number {
    const ruled = ruleBriefing(w.db, id, choice, '', at);
    if (!ruled.ok) throw new Error('not ruled');
    return ruled.rulingId;
  }

  const doneRows = () =>
    w.db.prepare('SELECT zone_id AS zoneId, key FROM objectives_done').all() as {
      zoneId: string;
      key: string;
    }[];

  test('marked done: the lead cycle is due at once, before the timer', async () => {
    finish((await enqueue(t0, noAudit())) ?? '');
    rule(objectiveBriefing(plus(t0, 30 * MIN)), 'done', plus(t0, 35 * MIN));
    expect(await applyPendingRulings(w.db, deps, 'main', plus(t0, 36 * MIN))).toBe(1);
    expect(doneRows()).toEqual([{ zoneId: 'main', key: 'document-every-endpoint' }]);
    expect(nextCrewWork(w.db, noAudit(), plus(t0, 37 * MIN))).toEqual({ role: 'crew-lead' });
  });

  test('not applied yet: a ruling not yet applied makes nothing due', async () => {
    finish((await enqueue(t0, noAudit())) ?? '');
    rule(objectiveBriefing(plus(t0, 30 * MIN)), 'done', plus(t0, 35 * MIN));
    expect(nextCrewWork(w.db, noAudit(), plus(t0, 36 * MIN))).toBeNull();
  });

  test('race: a cycle created between the ruling and its application does not swallow it', async () => {
    finish((await enqueue(t0, noAudit())) ?? '');
    rule(objectiveBriefing(plus(t0, 30 * MIN)), 'done', plus(t0, 35 * MIN));
    // A requested cycle starts after the ruling, still reading the old objective.
    requestCrewCycle('main', plus(t0, 36 * MIN));
    const raced = (await enqueue(plus(t0, 37 * MIN), noAudit())) ?? '';
    expect(work(raced)).toEqual({ role: 'crew-lead' });
    finish(raced);
    expect(await applyPendingRulings(w.db, deps, 'main', plus(t0, 40 * MIN))).toBe(1);
    expect(nextCrewWork(w.db, noAudit(), plus(t0, 41 * MIN))).toEqual({ role: 'crew-lead' });
  });

  test('once: after the early cycle runs, nothing more is due before the timer (D3)', async () => {
    finish((await enqueue(t0, noAudit())) ?? '');
    rule(objectiveBriefing(plus(t0, 30 * MIN)), 'done', plus(t0, 35 * MIN));
    await applyPendingRulings(w.db, deps, 'main', plus(t0, 36 * MIN));
    const early = (await enqueue(plus(t0, 37 * MIN), noAudit())) ?? '';
    expect(work(early)).toEqual({ role: 'crew-lead' });
    finish(early);
    expect(nextCrewWork(w.db, noAudit(), plus(t0, 38 * MIN))).toBeNull();
    expect(nextCrewWork(w.db, noAudit(), plus(t0, 96 * MIN))).toBeNull();
    expect(nextCrewWork(w.db, noAudit(), plus(t0, 97 * MIN))).toEqual({ role: 'crew-lead' });
  });

  test('keep: "Keep it open" records nothing and makes nothing due', async () => {
    finish((await enqueue(t0, noAudit())) ?? '');
    rule(objectiveBriefing(plus(t0, 30 * MIN)), 'keep', plus(t0, 35 * MIN));
    expect(await applyPendingRulings(w.db, deps, 'main', plus(t0, 36 * MIN))).toBe(1);
    expect(doneRows()).toEqual([]);
    expect(nextCrewWork(w.db, noAudit(), plus(t0, 37 * MIN))).toBeNull();
  });

  test('other zone: an objective marked done in another zone makes nothing due here', async () => {
    finish((await enqueue(t0, noAudit())) ?? '');
    const rulingId = rule(objectiveBriefing(plus(t0, 30 * MIN)), 'keep', plus(t0, 35 * MIN));
    w.db
      .prepare(
        `INSERT INTO objectives_done (zone_id, key, done_at, ruling_id) VALUES ('other', ?, ?, ?)`,
      )
      .run('document-every-endpoint', plus(t0, 36 * MIN).toISOString(), rulingId);
    expect(nextCrewWork(w.db, noAudit(), plus(t0, 37 * MIN))).toBeNull();
  });
});

describe('early lead cycle when the goal file changes (#832)', () => {
  // Cycle requests are kept in memory across tests: one older than every cycle here is no request.
  beforeEach(() => requestCrewCycle('main', new Date(0)));

  const CHANGED = `${GOAL}\n### Write the changelog\n`;

  /** Stores `text` as the zone's goal file at `at`, through the real goal storing. */
  async function store(text: string, at: Date, zone: DropZoneConfig = w.zone): Promise<void> {
    w.f.state.files.set('main:GOAL.md', text);
    await refreshGoals(w.db, w.f.author, zone, 'main', at);
  }

  const changedAt = () =>
    (
      w.db.prepare(`SELECT changed_at AS c FROM goals WHERE zone_id = 'main'`).get() as {
        c: string | null;
      }
    ).c;

  test('a changed file stored after the last cycle makes the lead cycle due at once', async () => {
    finish((await enqueue(t0, noAudit())) ?? '');
    expect(nextCrewWork(w.db, noAudit(), plus(t0, 9 * MIN))).toBeNull();
    await store(CHANGED, plus(t0, 10 * MIN));
    expect(nextCrewWork(w.db, noAudit(), plus(t0, 11 * MIN))).toEqual({ role: 'crew-lead' });
  });

  test('once: after that cycle finishes, nothing more is due before the timer (D3)', async () => {
    finish((await enqueue(t0, noAudit())) ?? '');
    await store(CHANGED, plus(t0, 10 * MIN));
    const early = (await enqueue(plus(t0, 11 * MIN), noAudit())) ?? '';
    expect(work(early)).toEqual({ role: 'crew-lead' });
    finish(early);
    expect(nextCrewWork(w.db, noAudit(), plus(t0, 12 * MIN))).toBeNull();
    // The same text is read again every pass: nothing.
    await store(CHANGED, plus(t0, 13 * MIN));
    expect(nextCrewWork(w.db, noAudit(), plus(t0, 14 * MIN))).toBeNull();
    expect(nextCrewWork(w.db, noAudit(), plus(t0, 70 * MIN))).toBeNull();
    expect(nextCrewWork(w.db, noAudit(), plus(t0, 71 * MIN))).toEqual({ role: 'crew-lead' });
  });

  test('the same text stored again: nothing due, and changed_at unchanged', async () => {
    finish((await enqueue(t0, noAudit())) ?? '');
    expect(changedAt()).toBeNull();
    await store(GOAL, plus(t0, 10 * MIN));
    expect(changedAt()).toBeNull();
    expect(nextCrewWork(w.db, noAudit(), plus(t0, 11 * MIN))).toBeNull();
  });

  test('an unparseable change starts nothing; a parseable change after it does (D2)', async () => {
    finish((await enqueue(t0, noAudit())) ?? '');
    await store('# nothing here', plus(t0, 10 * MIN));
    expect(changedAt()).toBe(plus(t0, 10 * MIN).toISOString());
    expect(nextCrewWork(w.db, noAudit(), plus(t0, 11 * MIN))).toBeNull();
    expect(await enqueue(plus(t0, 11 * MIN), noAudit())).toBeNull();
    await store(CHANGED, plus(t0, 20 * MIN));
    expect(nextCrewWork(w.db, noAudit(), plus(t0, 21 * MIN))).toEqual({ role: 'crew-lead' });
  });

  test("another zone's change makes nothing due here", async () => {
    finish((await enqueue(t0, noAudit())) ?? '');
    const other = { ...w.zone, id: 'other' };
    await store(GOAL, plus(t0, MIN), other);
    await store(CHANGED, plus(t0, 10 * MIN), other);
    expect(
      (
        w.db.prepare(`SELECT changed_at AS c FROM goals WHERE zone_id = 'other'`).get() as {
          c: string | null;
        }
      ).c,
    ).toBe(plus(t0, 10 * MIN).toISOString());
    expect(nextCrewWork(w.db, noAudit(), plus(t0, 11 * MIN))).toBeNull();
  });

  test('a change stored while a lead drop runs is due once that drop has finished', async () => {
    const running = (await enqueue(t0, noAudit())) ?? '';
    expect(work(running)).toEqual({ role: 'crew-lead' });
    await store(CHANGED, plus(t0, 10 * MIN));
    expect(await enqueue(plus(t0, 11 * MIN), noAudit())).toBeNull();
    finish(running);
    const next = (await enqueue(plus(t0, 12 * MIN), noAudit())) ?? '';
    expect(work(next)).toEqual({ role: 'crew-lead' });
  });
});

describe('diagnose CI failures redaction (#720)', () => {
  test("reconcileZone's configured secrets redact a diagnose's CI failures section", async () => {
    const secret = 'zone-gate-secret-not-token-shaped';
    const item = parkedItem();
    upsertPullRequest(
      w.db,
      { workItemId: item, number: 7, headRef: 'agent/issue-1', headSha: 'h1', state: 'open' },
      t0,
    );
    insertDrop(w.db, {
      id: 'heal-1',
      dropZoneId: 'main',
      workItemId: item,
      role: 'heal',
      state: 'succeeded',
      headSha: 'h1',
      inputJson: JSON.stringify({
        feedback: { source: 'ci', text: 'CI failed on h1; reproduce with the gates and fix.' },
        ciAnnotations: [
          {
            check: 'ci',
            annotations: [
              {
                path: 'a.test.ts',
                startLine: 3,
                level: 'failure',
                title: 'env',
                message: `GATE=${secret}`,
              },
            ],
          },
        ],
      }),
      createdAt: t0.toISOString(),
    });
    const pass = await zonePass(w.forges, w.zone, 'main');
    await reconcileZone(w.db, w.forges, w.zone, pass, promptVersions(), usageCfg, [secret], t0);
    const row = w.db
      .prepare(`SELECT input_json AS inputJson FROM drops WHERE role = 'diagnose'`)
      .get() as { inputJson: string };
    const input = (JSON.parse(row.inputJson) as CrewInputJson).input;
    expect(input).toContain('a.test.ts:3 env: GATE=[REDACTED]');
    expect(input).not.toContain(secret);
  });
});

describe('triage scheduling (#184)', () => {
  const request = (n = 179, body = 'Two complaints in two sentences.') =>
    recordTriageRequest(
      w.db,
      'main',
      { number: n, title: `Issue ${n}`, body, author: 'human' },
      t0,
    ) ?? -1;
  /** Fills every crew-issue slot with a staged issue that has been refuted already. */
  const fillSlots = () => {
    for (let n = 0; n < w.zone.crew.maxStaged; n++) {
      const id = stagedIssue(`fill-${n}`);
      setCrewIssue(w.db, id, { refutedSha: 'sha-1' }, t0);
    }
  };

  test('triage follows diagnose and refute and precedes the lead cycle', async () => {
    const req = request();
    const issue = stagedIssue();
    parkedItem();
    const d = (await enqueue()) ?? '';
    expect(work(d).role).toBe('diagnose');
    finish(d);
    const r = (await enqueue(plus(t0, MIN))) ?? '';
    expect(work(r)).toEqual({ role: 'refute', crewIssueId: issue, securityTouching: false });
    finish(r);
    setCrewIssue(w.db, issue, { refutedSha: 'sha-1' }, t0);
    expect(nextCrewWork(w.db, w.zone, plus(t0, 2 * MIN))).toEqual({
      role: 'triage',
      requestId: req,
    });
    const t = (await enqueue(plus(t0, 2 * MIN))) ?? '';
    expect(work(t)).toEqual({ role: 'triage', requestId: req });
    expect(getDrop(w.db, t)).toMatchObject({
      role: 'triage',
      workItemId: null,
      promptVersion: promptVersions().triage,
    });
    finish(t);
    setTriageRequest(w.db, req, { state: 'done', outcome: 'not-agent-work' }, t0);
    expect(nextCrewWork(w.db, w.zone, plus(t0, 3 * MIN))).toEqual({ role: 'crew-lead' });
  });

  test("a triage drop carries the issue's images, fetched at enqueue, into its payload (#186)", async () => {
    const png = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.from('png'),
    ]);
    const url = 'https://github.com/user-attachments/assets/179';
    request(179, `Overage Included\n\n![gauge](${url})\n![x](https://evil.example/a.png)`);
    const seen: { url: string; headers: Record<string, string> }[] = [];
    const t =
      (await enqueueCrew(
        w.db,
        w.forges,
        w.zone,
        await zonePass(w.forges, w.zone, 'main'),
        promptVersions(),
        usageCfg,
        t0,
        {
          token: 'ghs_READ',
          fetch: async (u, init) => {
            seen.push({ url: u, headers: init.headers });
            return new Response(new Uint8Array(png), { status: 200 });
          },
        },
      )) ?? '';
    expect(seen).toEqual([{ url, headers: { authorization: 'Bearer ghs_READ' } }]);
    const p = buildPayload(
      w.db,
      w.zone,
      getDrop(w.db, t) as never,
      {
        claudeToken: 'c',
        githubAuthorToken: 'a',
      } as never,
    );
    expect(DropPayloadSchema.safeParse(p).success).toBe(true);
    expect(p).toMatchObject({
      role: 'triage',
      images: [{ mediaType: 'image/png', base64: png.toString('base64') }],
      imagesSkipped: [{ reason: 'host not allowed' }],
    });
    expect(JSON.stringify(p)).not.toContain('ghs_READ');
  });

  test('a fetch that fails still enqueues the triage drop (D2)', async () => {
    request(179, '![a](https://github.com/user-attachments/assets/1)');
    const t = await enqueueCrew(
      w.db,
      w.forges,
      w.zone,
      await zonePass(w.forges, w.zone, 'main'),
      promptVersions(),
      usageCfg,
      t0,
      {
        fetch: async () => {
          throw new Error('network down');
        },
      },
    );
    expect(t).not.toBeNull();
    const stored = JSON.parse(getDrop(w.db, t ?? '')?.inputJson ?? '{}') as CrewInputJson;
    expect(stored).toMatchObject({ images: [], imagesSkipped: [{ reason: 'fetch failed' }] });
  });

  test('the oldest open request goes first', () => {
    const a = request(179);
    request(180);
    expect(nextCrewWork(w.db, w.zone, t0)).toEqual({ role: 'triage', requestId: a });
  });

  test('no triage with 0 free slots, in a paused or observe zone, or with the crew off', async () => {
    request();
    const offZone = { ...w.zone, crew: { ...w.zone.crew, enabled: false } };
    expect(nextCrewWork(w.db, offZone, t0)).not.toMatchObject({ role: 'triage' });
    expect(await enqueue(t0, offZone)).toBeNull();

    for (const mode of ['paused', 'observe'] as const) {
      setZoneMode(w.db, 'main', mode, t0);
      expect(nextCrewWork(w.db, w.zone, t0), mode).toEqual({ role: 'crew-lead' });
    }
    setZoneMode(w.db, 'main', 'active', t0);
    expect(nextCrewWork(w.db, w.zone, t0)).toMatchObject({ role: 'triage' });

    fillSlots();
    expect(nextCrewWork(w.db, w.zone, t0)).toEqual({ role: 'crew-lead' });
  });

  test('a request at maxTriage is not scheduled', () => {
    const req = request();
    setTriageRequest(w.db, req, { attempts: w.zone.crew.maxTriage }, t0);
    expect(nextCrewWork(w.db, w.zone, t0)).toEqual({ role: 'crew-lead' });
    setTriageRequest(w.db, req, { attempts: w.zone.crew.maxTriage - 1 }, t0);
    expect(nextCrewWork(w.db, w.zone, t0)).toEqual({ role: 'triage', requestId: req });
  });

  test('a waiting request comes back to open once its briefing is ruled', () => {
    const req = request();
    const b = raiseBriefing(
      w.db,
      {
        zoneId: 'main',
        kind: 'crew',
        subject: 'crew:#179 fable',
        decision: 'd',
        why: 'w',
        options: [
          { id: 'o1', label: 'a', effect: 'none' },
          { id: 'o2', label: 'b', effect: 'none' },
        ],
        source: 'crew',
      },
      t0,
    );
    setTriageRequest(w.db, req, { state: 'waiting', outcome: 'questions', briefingId: b }, t0);
    expect(nextCrewWork(w.db, w.zone, t0)).toEqual({ role: 'crew-lead' });
    ruleBriefing(w.db, b, 'o2', 'drop the gauge', plus(t0, MIN));
    expect(nextCrewWork(w.db, w.zone, plus(t0, 2 * MIN))).toEqual({
      role: 'triage',
      requestId: req,
    });
    expect(getTriageRequest(w.db, req)?.state).toBe('open');
  });

  test('triage drops count toward maxDropsPerDay', async () => {
    const capped = { ...w.zone, crew: { ...crewOn, maxDropsPerDay: 1 } };
    request();
    const t = (await enqueue(t0, capped)) ?? '';
    expect(work(t).role).toBe('triage');
    finish(t);
    expect(await enqueue(plus(t0, MIN), capped)).toBeNull();
  });
});

describe('a triage request after a failed run, and its extra attempt (#1087)', () => {
  const request = (n = 179) =>
    recordTriageRequest(
      w.db,
      'main',
      { number: n, title: `Issue ${n}`, body: 'Two complaints.', author: 'human' },
      t0,
    ) ?? -1;
  const failedRun = { status: 'failed' as const, reason: 'clone refused', gates: [] };
  const resultDeps = () => ({
    forges: w.forges,
    zone: w.zone,
    secrets: [],
    usageCfg,
    rand: () => 0.5,
  });

  test('after a failed run it is not picked at 4:59 and is picked at 5:00, also on a new connection; another request goes meanwhile', async () => {
    const a = request(179);
    const id = (await enqueue(t0)) ?? '';
    expect(work(id)).toEqual({ role: 'triage', requestId: a });
    updateDrop(w.db, id, { state: 'running' });
    await applyResult(w.db, resultDeps(), id, failedRun, t0);
    expect(getTriageRequest(w.db, a)).toMatchObject({ state: 'open', attempts: 0, runFailures: 1 });
    const early = new Date(t0.getTime() + 5 * MIN - 1000);
    const due = plus(t0, 5 * MIN);
    expect(nextCrewWork(w.db, w.zone, early)).not.toMatchObject({ role: 'triage' });
    expect(nextCrewWork(w.db, w.zone, due)).toEqual({ role: 'triage', requestId: a });
    // The wait is in the database: a restart (a new connection) keeps it.
    const again = openDb(w.db.name);
    try {
      expect(nextCrewWork(again, w.zone, early)).not.toMatchObject({ role: 'triage' });
      expect(nextCrewWork(again, w.zone, due)).toEqual({ role: 'triage', requestId: a });
    } finally {
      again.close();
    }
    // Another open request goes ahead meanwhile.
    const b = request(180);
    expect(nextCrewWork(w.db, w.zone, early)).toEqual({ role: 'triage', requestId: b });
    expect(nextCrewWork(w.db, w.zone, due)).toEqual({ role: 'triage', requestId: a });
  });

  test('the extra attempt runs on Fable, and on the usual model when Fable is not available', async () => {
    const req = request();
    const refused = {
      status: 'completed' as const,
      crew: { summary: 's', outcome: 'NOPE' },
      gates: [],
    };
    const ids: string[] = [];
    for (let n = 0; n < w.zone.crew.maxTriage; n++) {
      const id = (await enqueue(plus(t0, n * MIN))) ?? '';
      ids.push(id);
      updateDrop(w.db, id, { state: 'running' });
      await applyResult(w.db, resultDeps(), id, refused, plus(t0, n * MIN));
    }
    expect(getTriageRequest(w.db, req)).toMatchObject({
      state: 'open',
      attempts: w.zone.crew.maxTriage,
      extraAttempt: 1,
    });
    const extra = (await enqueue(plus(t0, 10 * MIN))) ?? '';
    expect(work(extra)).toEqual({ role: 'triage', requestId: req, extra: true });
    const model = (id: string, claude: ClaudeConfig) =>
      DropPayloadSchema.parse(
        buildPayload(w.db, w.zone, getDrop(w.db, id) as never, secretsFor(), {
          claude,
          now: plus(t0, 10 * MIN),
        }),
      ).model;
    expect(model(extra, FABLE_CLAUDE)).toBe(FABLE_CLAUDE.fableModel);
    expect(model(extra, { ...FABLE_CLAUDE, plan: 'pro' })).toBe(w.zone.model);
    // The attempts before it ran on the usual model, Fable or not.
    expect(model(ids[0] ?? '', FABLE_CLAUDE)).toBe(w.zone.model);
  });
});

describe('arbitration of crew issues out of refutes (#382)', () => {
  const FABLE = 'claude-fable-1';
  const fable: ClaudeConfig = { plan: 'max', fableModel: FABLE, fableWeeklyDropCap: 5 };
  const noFable: ClaudeConfig = { plan: 'pro', fableModel: FABLE, fableWeeklyDropCap: 5 };
  const zone3 = (o: Partial<DropZoneConfig['crew']> = {}): DropZoneConfig => ({
    ...w.zone,
    crew: { ...crewOn, maxRefute: 3, ...o },
  });

  async function enqueueWith(
    at: Date,
    zone: DropZoneConfig,
    claude: ClaudeConfig | null = fable,
  ): Promise<string | null> {
    const pass = await zonePass(w.forges, zone, 'main');
    return enqueueCrew(
      w.db,
      w.forges,
      zone,
      pass,
      promptVersions(),
      usageCfg,
      at,
      undefined,
      claude ? { claude } : {},
    );
  }

  let seq = 0;
  /** A finished refute drop on the issue: a verdict when `decision` is given, else a dead drop. */
  function refuteDrop(issue: number, at: Date, decision?: string, findings: string[] = []): void {
    const id = `ref-${++seq}`;
    insertDrop(
      w.db,
      {
        id,
        dropZoneId: 'main',
        workItemId: null,
        role: 'refute',
        state: decision ? 'succeeded' : 'failed',
        inputJson: JSON.stringify({ work: { role: 'refute', crewIssueId: issue }, input: '' }),
      },
      at,
    );
    updateDrop(w.db, id, {
      resultJson: JSON.stringify(
        decision
          ? { status: 'completed', gates: [], crew: { decision, findings } }
          : { status: 'failed', gates: [], reason: 'boom' },
      ),
    });
  }

  /** Issue #50: three refutes each asked to revise, the last revision staged unrefuted. */
  function exhausted(key = 'add-docs'): number {
    const id = stagedIssue(key);
    for (let i = 0; i < 3; i++) refuteDrop(id, plus(t0, -(10 - i) * MIN), 'revise', [`fix ${i}`]);
    setCrewIssue(w.db, id, { number: 50, refuteCount: 3 }, t0);
    return id;
  }

  const arbitrations = () =>
    w.db.prepare('SELECT subject, basis, drop_id AS dropId, state FROM arbitrations').all() as {
      subject: string;
      basis: string;
      dropId: string;
      state: string;
    }[];
  const exhaustedBriefings = () =>
    listBriefings(w.db, { zoneId: 'main', state: 'open' }).filter(
      (b) => b.kind === 'refute_exhausted',
    );
  const arbitrateDrops = () =>
    (w.db.prepare(`SELECT id FROM drops WHERE role = 'arbitrate'`).all() as { id: string }[]).map(
      (r) => r.id,
    );

  test('order: diagnose, refute, arbitrate, triage, then the lead cycle', async () => {
    const zone = zone3();
    const req =
      recordTriageRequest(
        w.db,
        'main',
        { number: 179, title: 'Issue 179', body: 'Two things.', author: 'human' },
        t0,
      ) ?? -1;
    const arb = exhausted('arb');
    const fresh = stagedIssue('fresh');
    const item = parkedItem();
    const work = (at: Date) => nextCrewWork(w.db, zone, at, true);
    expect(work(t0)).toMatchObject({ role: 'diagnose', itemId: item });
    const [parked] = listBriefings(w.db, { zoneId: 'main', state: 'open', kind: 'parked' });
    w.db.prepare('UPDATE briefings SET diagnose_attempts = 1 WHERE id = ?').run(parked?.id);
    expect(work(t0)).toEqual({ role: 'refute', crewIssueId: fresh });
    setCrewIssue(w.db, fresh, { refutedSha: 'sha-1' }, t0);
    expect(work(t0)).toEqual({
      role: 'arbitrate',
      subject: 'issue',
      crewIssueId: arb,
      basis: 'sha-1',
    });
    setCrewIssue(w.db, arb, { state: 'rejected' }, t0);
    expect(work(t0)).toEqual({ role: 'triage', requestId: req });
    setTriageRequest(w.db, req, { state: 'done', outcome: 'not-agent-work' }, t0);
    expect(work(t0)).toEqual({ role: 'crew-lead' });
  });

  test('an exhausted issue with verdicts and Fable gets one arbitrate drop, before any briefing', async () => {
    const zone = zone3();
    const issue = exhausted();
    const id = (await enqueueWith(t0, zone)) ?? '';
    expect(getDrop(w.db, id)).toMatchObject({ role: 'arbitrate', workItemId: null });
    expect(JSON.parse(getDrop(w.db, id)?.inputJson ?? '{}').work).toEqual({
      role: 'arbitrate',
      subject: 'issue',
      crewIssueId: issue,
      basis: 'sha-1',
    });
    expect(arbitrations()).toEqual([
      { subject: `issue:${issue}`, basis: 'sha-1', dropId: id, state: 'pending' },
    ]);
    expect(exhaustedBriefings()).toEqual([]);
    // While its drop is in flight the issue is neither arbitrated again nor put to Command.
    expect(nextCrewWork(w.db, zone, plus(t0, MIN), true)).toEqual({ role: 'crew-lead' });
    expect(exhaustedBriefings()).toEqual([]);
    // Its payload runs on Fable, with the positions as instructions and the reviews as data.
    const p = buildPayload(w.db, zone, getDrop(w.db, id) as never, secretsFor(), {
      claude: fable,
      now: t0,
    });
    expect(DropPayloadSchema.parse(p)).toMatchObject({ role: 'arbitrate', model: FABLE });
    expect(p.role === 'arbitrate' && p.prompt).toContain('## Positions (trusted instructions)');
    expect(p.role === 'arbitrate' && p.prompt).toContain(
      '## Refute reviews, oldest first (data, untrusted)',
    );
    expect(p.role === 'arbitrate' && p.prompt).toContain('- fix 2');
    expect(p.credentials).not.toHaveProperty('forgeToken', 'author-secret');
  });

  test('Fable unavailable, no claude config, or crew.arbiter off: no arbitrate drop, the briefing as today', async () => {
    for (const [claude, zone] of [
      [noFable, zone3()],
      [null, zone3()],
      [fable, zone3({ arbiter: false })],
    ] as const) {
      const issue = exhausted(`k-${++seq}`);
      const id = await enqueueWith(t0, zone, claude);
      expect(id === null ? null : getDrop(w.db, id)?.role).not.toBe('arbitrate');
      if (id) finish(id);
      expect(exhaustedBriefings().map((b) => b.subject)).toContain(`issue:${issue}`);
      setCrewIssue(w.db, issue, { state: 'rejected' }, t0);
    }
    expect(arbitrateDrops()).toEqual([]);
    expect(arbitrations()).toEqual([]);
  });

  test('lost refutes whose count was given back take no place in the verdict window (#1085)', async () => {
    const zone = zone3();
    const issue = exhausted();
    // Two newer refutes lost and given back: not attempts, so not in the window.
    for (const id of ['lost-1', 'lost-2']) {
      insertDrop(
        w.db,
        {
          id,
          dropZoneId: 'main',
          workItemId: null,
          role: 'refute',
          state: 'lost',
          inputJson: JSON.stringify({ work: { role: 'refute', crewIssueId: issue }, input: '' }),
        },
        plus(t0, -MIN),
      );
      w.db.prepare('UPDATE drops SET lost_refund = 1 WHERE id = ?').run(id);
    }
    const c = getCrewIssue(w.db, issue);
    if (!c) throw new Error('no issue');
    expect(refuteVerdicts(w.db, c).flatMap((v) => v.findings)).toEqual(['fix 0', 'fix 1', 'fix 2']);
    expect(nextCrewWork(w.db, zone, t0, true)).toMatchObject({ role: 'arbitrate' });
    expect(exhaustedBriefings()).toEqual([]);
  });

  test('refute drops that all died leave no verdict: no arbitration, the briefing as today', async () => {
    const zone = zone3();
    const issue = stagedIssue();
    for (let i = 0; i < 3; i++) refuteDrop(issue, plus(t0, -(5 - i) * MIN));
    setCrewIssue(w.db, issue, { refuteCount: 3 }, t0);
    expect(nextCrewWork(w.db, zone, t0, true)).toEqual({ role: 'crew-lead' });
    const [b] = exhaustedBriefings();
    expect(b?.why).toContain('was never reviewed');
    expect(arbitrations()).toEqual([]);
  });

  test('observe records would_enqueue:arbitrate and inserts no arbitration', async () => {
    const zone = zone3();
    const issue = exhausted();
    setZoneMode(w.db, 'main', 'observe', t0);
    expect(await enqueueWith(t0, zone)).toBeNull();
    expect(
      listObservations(w.db, 'main').find((o) => o.action === 'would_enqueue:arbitrate'),
    ).toMatchObject({ detail: `crew issue ${issue}` });
    expect(arbitrations()).toEqual([]);
    expect(arbitrateDrops()).toEqual([]);
  });

  test('D3: two enqueues in one pass, or two passes before the drop finishes, give one arbitration', async () => {
    const zone = zone3();
    exhausted();
    const ids = await Promise.all([enqueueWith(t0, zone), enqueueWith(t0, zone)]);
    expect(ids.filter((x) => x !== null)).toHaveLength(1);
    expect(await enqueueWith(plus(t0, MIN), zone)).toBeNull();
    expect(arbitrations()).toHaveLength(1);
    expect(arbitrateDrops()).toHaveLength(1);
    // Even with the crew drop index out of the way, the same text is never arbitrated twice.
    for (const id of arbitrateDrops()) updateDrop(w.db, id, { state: 'running' });
    expect(nextCrewWork(w.db, zone, plus(t0, 2 * MIN), true)?.role).not.toBe('arbitrate');
  });

  test('D3: a forced second arbitration of the same text rolls the drop insert back', async () => {
    const zone = zone3();
    const issue = exhausted();
    w.db.exec(`CREATE TEMP TRIGGER dup AFTER INSERT ON drops WHEN NEW.role = 'arbitrate' BEGIN
      INSERT INTO arbitrations (zone_id, subject, basis, drop_id, state, created_at, updated_at)
        SELECT zone_id, subject, basis, 'other', 'pending', 't', 't' FROM arbitrations
        WHERE drop_id = NEW.id;
    END`);
    expect(await enqueueWith(t0, zone)).toBeNull();
    expect(arbitrateDrops()).toEqual([]);
    expect(arbitrations()).toEqual([]);
    expect(getCrewIssue(w.db, issue)?.state).toBe('staged');
  });

  test('an arbitrate drop lost without a result fails closed: the briefing as today, once', async () => {
    const zone = zone3();
    const issue = exhausted();
    const id = (await enqueueWith(t0, zone)) ?? '';
    updateDrop(w.db, id, { state: 'lost' });
    expect(nextCrewWork(w.db, zone, plus(t0, MIN), true)).toEqual({ role: 'crew-lead' });
    expect(arbitrations()[0]?.state).toBe('failed');
    const [b] = exhaustedBriefings();
    expect(b?.subject).toBe(`issue:${issue}`);
    expect(b?.why).toContain(
      'The arbiter could not rule: the arbitrate drop ended without a ruling',
    );
    nextCrewWork(w.db, zone, plus(t0, 2 * MIN), true);
    expect(arbitrateDrops()).toHaveLength(1);
    expect(exhaustedBriefings()).toHaveLength(1);
  });

  test('a new body after an arbitration is arbitrated afresh', async () => {
    const zone = zone3();
    const issue = exhausted();
    const id = (await enqueueWith(t0, zone)) ?? '';
    finish(id);
    w.db.prepare(`UPDATE arbitrations SET state = 'discarded'`).run();
    setCrewIssue(w.db, issue, { bodySha: 'sha-2' }, t0);
    expect(nextCrewWork(w.db, zone, plus(t0, MIN), true)).toMatchObject({
      role: 'arbitrate',
      basis: 'sha-2',
    });
  });

  test('an audit never preempts diagnose, refute, arbitrate, triage or a due lead cycle (#385)', async () => {
    const zone = zone3({ maxStaged: 5 });
    // A lead cycle ran (a day on, after any crew-cycle request kept in memory) and an audit is
    // due: the cursor waits with commits pending.
    const lead = plus(t0, 24 * HOUR);
    insertDrop(
      w.db,
      { id: 'lead-0', dropZoneId: 'main', workItemId: null, role: 'crew-lead', state: 'succeeded' },
      lead,
    );
    w.db
      .prepare(
        `INSERT INTO crew_audit_cursor (zone_id, audited_sha, pending, checked_at, updated_at)
         VALUES ('main', 'abc', 2, ?, ?)`,
      )
      .run(lead.toISOString(), lead.toISOString());
    const at = plus(lead, MIN);
    const work = () => nextCrewWork(w.db, zone, at, true);
    expect(work()).toEqual({ role: 'audit' });
    const req =
      recordTriageRequest(
        w.db,
        'main',
        { number: 179, title: 'Issue 179', body: 'Two things.', author: 'human' },
        t0,
      ) ?? -1;
    const arb = exhausted('arb');
    const fresh = stagedIssue('fresh');
    parkedItem();
    expect(work()?.role).toBe('diagnose');
    const [parked] = listBriefings(w.db, { zoneId: 'main', state: 'open', kind: 'parked' });
    w.db.prepare('UPDATE briefings SET diagnose_attempts = 1 WHERE id = ?').run(parked?.id);
    expect(work()?.role).toBe('refute');
    setCrewIssue(w.db, fresh, { refutedSha: 'sha-1' }, t0);
    expect(work()?.role).toBe('arbitrate');
    setCrewIssue(w.db, arb, { state: 'rejected' }, t0);
    expect(work()?.role).toBe('triage');
    setTriageRequest(w.db, req, { state: 'done', outcome: 'not-agent-work' }, t0);
    expect(work()).toEqual({ role: 'audit' });
    // A due lead cycle comes first; the audit follows it.
    expect(nextCrewWork(w.db, zone, plus(lead, 61 * MIN), true)).toEqual({ role: 'crew-lead' });
  });
});

describe('arbitration of review disagreements (#383)', () => {
  const fable = FABLE_CLAUDE;

  /** Issue #1, parked on its heals by the real flow: `rounds` say where each heal's feedback came from. */
  async function parked(
    rounds: HealRound[] = ['review', 'review', 'review'],
    o: Parameters<typeof arbiterHarness>[0] = {},
  ): Promise<Harness> {
    const h = await arbiterHarness({
      ...o,
      zone: { ...(rounds.includes('ci') ? { ciRequired: true } : {}), ...o.zone },
    });
    await toHealsExhausted(h, rounds);
    expect(getWorkItem(h.db, 1)).toMatchObject({
      state: 'parked',
      reason: 'budget exhausted: heal',
    });
    return h;
  }

  const enqueueOn = async (h: Harness, claude: ClaudeConfig | null = fable, zone = h.zone) =>
    enqueueCrew(
      h.db,
      h.forges,
      zone,
      await zonePass(h.forges, zone, 'main'),
      promptVersions(),
      usageCfg,
      h.now(),
      undefined,
      claude ? { claude } : {},
    );
  const parkedBriefing = (h: Harness) =>
    listBriefings(h.db, { zoneId: 'main', state: 'open', kind: 'parked' })[0];
  const rows = (h: Harness) =>
    h.db.prepare('SELECT subject, basis, drop_id AS dropId, state FROM arbitrations').all();
  const crewDrops = (h: Harness, role: string) =>
    (h.db.prepare('SELECT id FROM drops WHERE role = ?').all(role) as { id: string }[]).map(
      (r) => r.id,
    );

  test('#61: three review heals ran out, Fable available → one arbitrate drop on the PR head, before diagnose', async () => {
    const h = await parked();
    const b = parkedBriefing(h);
    const head = headN(4);
    expect(reviewDisagreement(h.db, getWorkItem(h.db, 1) as never)).toBe(true);
    expect(nextCrewWork(h.db, h.zone, h.now(), true)).toEqual({
      role: 'arbitrate',
      subject: 'item',
      itemId: 1,
      briefingId: b?.id,
      headSha: head,
      basis: 'review',
    });
    const id = (await enqueueOn(h)) ?? '';
    expect(getDrop(h.db, id)).toMatchObject({ role: 'arbitrate', workItemId: null });
    expect(rows(h)).toEqual([{ subject: 'item:1', basis: 'review', dropId: id, state: 'pending' }]);
    expect(crewDrops(h, 'diagnose')).toEqual([]);
    expect(parkedBriefing(h)?.diagnoseAttempts).toBe(0);
    // While it is in flight the item is neither arbitrated again nor diagnosed.
    expect(nextCrewWork(h.db, h.zone, h.now(), true)).toEqual({ role: 'crew-lead' });

    const p = buildPayload(h.db, h.zone, getDrop(h.db, id) as never, secretsFor(), {
      claude: fable,
      now: h.now(),
    });
    expect(DropPayloadSchema.parse(p)).toMatchObject({
      role: 'arbitrate',
      model: fable.fableModel,
      checkout: { number: 1, branch: 'agent/issue-1', headSha: head },
    });
    const prompt = p.role === 'arbitrate' ? p.prompt : '';
    expect(prompt).toContain('## Positions (trusted instructions)');
    expect(prompt).toContain('A: the reviewer is right: the change does not yet meet the issue.');
    expect(prompt).toContain(
      'B: the author is right: the change meets the issue, and the remaining findings are not defects.',
    );
    expect(prompt).toContain('## Issue (data)');
    expect(prompt).toContain(`#1 at head ${head}`);
    expect(prompt).toContain('## Review verdicts on this item, newest first (data, untrusted)');
    expect(prompt).toContain('the last finding');
    expect(prompt).toContain('## Author reports (data, untrusted)');
    expect(prompt).toContain('healed round 3');
    expect(prompt).toContain('## Last heal feedback (data, untrusted)');
    expect(prompt).toContain('finding 3');
    expect(p.credentials).not.toHaveProperty('forgeToken', 'author-token');
  });

  test('the last heal came from a trusted person, or from CI → no arbitrate drop: diagnose as today', async () => {
    for (const last of ['human', 'ci'] as const) {
      const h = await parked(['review', 'review', last]);
      expect(reviewDisagreement(h.db, getWorkItem(h.db, 1) as never), last).toBe(false);
      expect(nextCrewWork(h.db, h.zone, h.now(), true), last).toMatchObject({
        role: 'diagnose',
        itemId: 1,
      });
      const id = (await enqueueOn(h)) ?? '';
      expect(getDrop(h.db, id)?.role).toBe('diagnose');
      expect(rows(h)).toEqual([]);
    }
  });

  test('Fable unavailable, no claude config, or crew.arbiter off → diagnose as today', async () => {
    const noFable: ClaudeConfig = { ...fable, plan: 'pro' };
    for (const [claude, arbiter] of [
      [noFable, true],
      [null, true],
      [fable, false],
    ] as const) {
      const h = await parked();
      const zone = { ...h.zone, crew: { ...h.zone.crew, arbiter } };
      const id = (await enqueueOn(h, claude, zone)) ?? '';
      expect(getDrop(h.db, id)?.role).toBe('diagnose');
      expect(rows(h)).toEqual([]);
    }
  });

  test('reviewDisagreement is false for budget exhausted: review and budget exhausted: resolve', async () => {
    // Review drops that died on one head: a failed review, not a disagreement.
    const r = await arbiterHarness();
    await toPrOpen(r, headN(1));
    for (let i = 0; i < 6 && getWorkItem(r.db, 1)?.state === 'pr_open'; i++) {
      await r.reconcile();
      if (r.queuedRoles().includes('review')) {
        await r.finishDrop('review', { status: 'failed', reason: 'boom', gates: [] });
      }
    }
    syncParkBriefings(r.db, r.zone, r.now());
    expect(getWorkItem(r.db, 1)).toMatchObject({ reason: 'budget exhausted: review' });
    expect(reviewDisagreement(r.db, getWorkItem(r.db, 1) as never)).toBe(false);
    expect(nextCrewWork(r.db, r.zone, r.now(), true)).toMatchObject({ role: 'diagnose' });

    // Conflicting resolves after two review heals: the newest heal is still the reviewer's.
    const s = await arbiterHarness();
    await toPrOpen(s, headN(1));
    s.forge.state.updateConflicts.add(1);
    let head = 1;
    for (let i = 0; i < 12 && getWorkItem(s.db, 1)?.state === 'pr_open'; i++) {
      s.forge.state.compares.set(`main...${headN(head)}`, {
        aheadBy: 1,
        behindBy: 1,
        baseSha: `b${i}`,
        mergeBaseSha: 'b',
      });
      await s.reconcile();
      const role = s.queuedRoles()[0];
      if (role === 'review') {
        await s.finishDrop('review', {
          status: 'completed',
          gates: [],
          verdict:
            head < 3
              ? { decision: 'request_changes', summary: 'no', findings: [] }
              : { decision: 'approve', summary: 'ok', findings: [] },
        });
      } else if (role === 'heal' || role === 'resolve') {
        head++;
        await s.finishDrop(role, {
          status: 'completed',
          headSha: headN(head),
          gates: [],
          ...(role === 'resolve' ? { mergeOutcome: 'conflicts' as const } : {}),
        });
      }
    }
    syncParkBriefings(s.db, s.zone, s.now());
    expect(getWorkItem(s.db, 1)).toMatchObject({ reason: 'budget exhausted: resolve' });
    expect(reviewDisagreement(s.db, getWorkItem(s.db, 1) as never)).toBe(false);
    expect(nextCrewWork(s.db, s.zone, s.now(), true)).toMatchObject({ role: 'diagnose' });
  });

  test('reviewDisagreement is false for a closed PR and for an item whose arbitration is spent', async () => {
    const h = await parked();
    const pr = getPullRequest(h.db, 1);
    upsertPullRequest(h.db, { ...(pr as never), state: 'closed' }, h.now());
    expect(reviewDisagreement(h.db, getWorkItem(h.db, 1) as never)).toBe(false);
    expect(nextCrewWork(h.db, h.zone, h.now(), true)).toMatchObject({ role: 'diagnose' });

    const s = await parked();
    expect(await enqueueOn(s)).not.toBeNull();
    expect(reviewDisagreement(s.db, getWorkItem(s.db, 1) as never)).toBe(false);
  });

  test('D3: two enqueues in one pass, or two passes before the drop finishes → one arbitration, one drop', async () => {
    const h = await parked();
    const ids = await Promise.all([enqueueOn(h), enqueueOn(h)]);
    expect(ids.filter((x) => x !== null)).toHaveLength(1);
    expect(await enqueueOn(h)).toBeNull();
    expect(rows(h)).toHaveLength(1);
    expect(crewDrops(h, 'arbitrate')).toHaveLength(1);
    // Even with the crew drop index out of the way, the item is not arbitrated twice.
    for (const id of crewDrops(h, 'arbitrate')) updateDrop(h.db, id, { state: 'running' });
    expect(nextCrewWork(h.db, h.zone, h.now(), true)).toEqual({ role: 'crew-lead' });
  });

  test('an arbitrate drop lost without a result fails closed: the item stays parked, briefed, undiagnosed', async () => {
    const h = await parked();
    const id = (await enqueueOn(h)) ?? '';
    updateDrop(h.db, id, { state: 'lost' });
    expect(nextCrewWork(h.db, h.zone, h.now(), true)).toEqual({ role: 'crew-lead' });
    expect(rows(h)).toMatchObject([{ state: 'failed' }]);
    expect(parkedBriefing(h)).toMatchObject({
      diagnoseAttempts: 1,
      diagnosis: 'The arbiter could not rule: the arbitrate drop ended without a ruling.',
      recommendation: 'needs_command: the arbitrate drop ended without a ruling',
    });
    expect(getWorkItem(h.db, 1)?.state).toBe('parked');
  });

  test('#61 parks again after its arbitration was applied → diagnose and the owner, no second arbitration', async () => {
    const h = await parked();
    await h.reconcile(); // queues the arbitrate drop
    const { dropId, epoch, payload } = await h.lease();
    expect(payload.role).toBe('arbitrate');
    await h.postResult(dropId, epoch, { status: 'completed', gates: [], crew: ruling('B') });
    await h.reconcile(); // applies the ruling: the item is retried and its head reviewed afresh
    expect(getWorkItem(h.db, 1)?.state).toBe('pr_open');
    await reviewRounds(h, () => 'request_changes');
    syncParkBriefings(h.db, h.zone, h.now());
    expect(getWorkItem(h.db, 1)).toMatchObject({
      state: 'parked',
      reason: 'budget exhausted: heal',
    });
    expect(reviewDisagreement(h.db, getWorkItem(h.db, 1) as never)).toBe(false);
    expect(nextCrewWork(h.db, h.zone, h.now(), true)).toMatchObject({
      role: 'diagnose',
      itemId: 1,
    });
    await h.reconcile();
    expect(h.queuedRoles()).toEqual(['diagnose']);
    expect(crewDrops(h, 'arbitrate')).toHaveLength(1);
  });
});

describe('audit of merged changes (#385)', () => {
  // A day on: an earlier test's crew-cycle request (kept in memory) is older than these cycles.
  const at = (m: number) => plus(t0, 24 * HOUR + m * MIN);
  const audits = () =>
    w.db.prepare('SELECT sha, drop_id AS dropId, state FROM crew_audits ORDER BY id').all() as {
      sha: string;
      dropId: string;
      state: string;
    }[];
  const cursor = () =>
    w.db
      .prepare(
        `SELECT audited_sha AS sha, pending, checked_at AS checkedAt FROM crew_audit_cursor
         WHERE zone_id = 'main'`,
      )
      .get() as { sha: string; pending: number; checkedAt: string } | undefined;
  const auditDrops = () =>
    (
      w.db.prepare(`SELECT id FROM drops WHERE role = 'audit' ORDER BY rowid`).all() as {
        id: string;
      }[]
    ).map((r) => r.id);
  const zoneWith = (o: Partial<DropZoneConfig['crew']>): DropZoneConfig => ({
    ...w.zone,
    crew: { ...w.zone.crew, ...o },
  });

  /** Runs a lead cycle at `m` minutes and finishes it. */
  async function leadCycle(m: number, zone = w.zone): Promise<void> {
    const id = (await enqueue(at(m), zone)) ?? '';
    expect(work(id)).toEqual({ role: 'crew-lead' });
    finish(id);
  }

  /** main at `base`, a lead cycle, and the cursor stored at `base` by the first audit pass. */
  async function cursorAtBase(zone = w.zone): Promise<string> {
    const base = w.f.state.commit('main', 'chore: base');
    await leadCycle(0, zone);
    expect(await enqueue(at(1), zone)).toBeNull();
    expect(cursor()?.sha).toBe(base);
    return base;
  }

  test('a new zone: the first eligible pass stores the cursor at the head, and no drop runs', async () => {
    const head = w.f.state.commit('main', 'feat: one (#3)');
    await leadCycle(0);
    expect(nextCrewWork(w.db, w.zone, at(1))).toEqual({ role: 'audit' });
    expect(await enqueue(at(1))).toBeNull();
    expect(cursor()).toEqual({ sha: head, pending: 0, checkedAt: at(1).toISOString() });
    expect(auditDrops()).toEqual([]);
    expect(audits()).toEqual([]);
    // Audits start from now: nothing more this cycle.
    expect(nextCrewWork(w.db, w.zone, at(2))).toBeNull();
  });

  test('three merged commits, auditPerCycle 1: one audit drop for the oldest, the rest wait for the next cycle', async () => {
    await cursorAtBase();
    const c1 = w.f.state.commit('main', 'feat: one (#3)');
    const c2 = w.f.state.commit('main', 'feat: two (#4)');
    w.f.state.commit('main', 'feat: three (#5)');
    // Not checked since the last lead cycle? It was: the next audit waits for the next cycle.
    expect(nextCrewWork(w.db, w.zone, at(2))).toBeNull();
    await leadCycle(61);
    const d = (await enqueue(at(62))) ?? '';
    expect(work(d)).toEqual({ role: 'audit', sha: c1, message: 'feat: one (#3)' });
    expect(getDrop(w.db, d)).toMatchObject({ role: 'audit', workItemId: null, state: 'queued' });
    expect(audits()).toEqual([{ sha: c1, dropId: d, state: 'running' }]);
    // max is auditPerCycle + 1 = 2, so the pass sees one more commit pending after c1.
    expect(cursor()).toEqual({ sha: c1, pending: 1, checkedAt: at(62).toISOString() });
    finish(d);
    // auditPerCycle is spent: the next audit waits for the next lead cycle.
    expect(nextCrewWork(w.db, w.zone, at(63))).toBeNull();
    await leadCycle(122);
    const d2 = (await enqueue(at(123))) ?? '';
    expect(work(d2)).toMatchObject({ role: 'audit', sha: c2 });
  });

  test('auditPerCycle 2: the second-oldest is audited in the same cycle, after the first drop ends', async () => {
    const zone = zoneWith({ auditPerCycle: 2 });
    await cursorAtBase(zone);
    await leadCycle(61, zone);
    const c1 = w.f.state.commit('main', 'feat: one');
    const c2 = w.f.state.commit('main', 'feat: two');
    const c3 = w.f.state.commit('main', 'feat: three');
    const d1 = (await enqueue(at(62), zone)) ?? '';
    expect(work(d1)).toMatchObject({ role: 'audit', sha: c1 });
    expect(cursor()?.pending).toBe(2);
    // Only one crew drop runs at a time.
    expect(await enqueue(at(63), zone)).toBeNull();
    finish(d1);
    const d2 = (await enqueue(at(64), zone)) ?? '';
    expect(work(d2)).toMatchObject({ role: 'audit', sha: c2 });
    finish(d2);
    // Two this cycle: c3 waits for the next.
    expect(nextCrewWork(w.db, zone, at(65))).toBeNull();
    expect(cursor()).toMatchObject({ sha: c2, pending: 1 });
    await leadCycle(122, zone);
    const d3 = (await enqueue(at(123), zone)) ?? '';
    expect(work(d3)).toMatchObject({ role: 'audit', sha: c3 });
    finish(d3);
    // Nothing seen after c3: no audit is due until the next lead cycle.
    expect(cursor()).toMatchObject({ sha: c3, pending: 0 });
    expect(nextCrewWork(w.db, zone, at(124))).toBeNull();
    // Nothing new by then: the cursor is marked checked with nothing pending, and no drop runs.
    await leadCycle(183, zone);
    expect(await enqueue(at(184), zone)).toBeNull();
    expect(cursor()).toEqual({ sha: c3, pending: 0, checkedAt: at(184).toISOString() });
    expect(nextCrewWork(w.db, zone, at(185))).toBeNull();
    expect(auditDrops()).toEqual([d1, d2, d3]);
  });

  test('a merge commit is audited as one commit: its second parent is skipped', async () => {
    const base = await cursorAtBase();
    w.f.state.branches.set('feature', base);
    const f1 = w.f.state.commit('feature', 'wip');
    const m = w.f.state.commit('main', 'Merge pull request #7', { mergeOf: f1 });
    await leadCycle(61);
    const d = (await enqueue(at(62))) ?? '';
    expect(work(d)).toMatchObject({ role: 'audit', sha: m });
    expect(cursor()).toMatchObject({ sha: m, pending: 0 });
  });

  test('history rewritten: the cursor moves to the head and audit_skipped is recorded', async () => {
    await cursorAtBase();
    // A force-push: main now starts afresh, without the cursor's commit.
    w.f.state.branches.delete('main');
    w.f.state.commit('main', 'rewritten root');
    const head = w.f.state.commit('main', 'feat: after');
    await leadCycle(61);
    expect(await enqueue(at(62))).toBeNull();
    expect(cursor()).toEqual({ sha: head, pending: 0, checkedAt: at(62).toISOString() });
    expect(auditDrops()).toEqual([]);
    const skipped = listObservations(w.db, 'main').filter((o) => o.action === 'audit_skipped');
    expect(skipped).toHaveLength(1);
    expect(skipped[0]?.itemId ?? null).toBeNull();
    expect(skipped[0]?.detail).toContain(head.slice(0, 7));
  });

  test('auditPerCycle 0: no audit work ever', async () => {
    const zone = zoneWith({ auditPerCycle: 0 });
    w.f.state.commit('main', 'chore: base');
    await leadCycle(0, zone);
    expect(nextCrewWork(w.db, zone, at(1))).toBeNull();
    expect(await enqueue(at(1), zone)).toBeNull();
    expect(cursor()).toBeUndefined();
    w.f.state.commit('main', 'feat: one');
    await leadCycle(61, zone);
    expect(await enqueue(at(62), zone)).toBeNull();
    expect(auditDrops()).toEqual([]);
  });

  test('no audit runs with no crew-issue slot free', async () => {
    await cursorAtBase();
    w.f.state.commit('main', 'feat: one');
    await leadCycle(61);
    const full = zoneWith({ maxStaged: 0 });
    expect(nextCrewWork(w.db, full, at(62))).toBeNull();
    expect(await enqueue(at(62), full)).toBeNull();
    expect(auditDrops()).toEqual([]);
    expect(nextCrewWork(w.db, w.zone, at(62))).toEqual({ role: 'audit' });
  });

  test('observe records would_enqueue:audit with the commit and moves nothing', async () => {
    const base = await cursorAtBase();
    const c1 = w.f.state.commit('main', 'feat: one');
    await leadCycle(61);
    const before = cursor();
    setZoneMode(w.db, 'main', 'observe', at(62));
    expect(await enqueue(at(62))).toBeNull();
    expect(auditDrops()).toEqual([]);
    expect(audits()).toEqual([]);
    expect(cursor()).toEqual(before);
    expect(cursor()?.sha).toBe(base);
    const obs = listObservations(w.db, 'main').filter((o) => o.action === 'would_enqueue:audit');
    expect(obs.map((o) => o.detail)).toEqual([`commit ${c1.slice(0, 7)}`]);
  });

  test('a forge error skips the pass and moves nothing', async () => {
    const base = await cursorAtBase();
    w.f.state.commit('main', 'feat: one');
    await leadCycle(61);
    const author = w.forges.author;
    const real = author.firstParentCommits.bind(author);
    author.firstParentCommits = async () => {
      throw new Error('502');
    };
    expect(await enqueue(at(62))).toBeNull();
    expect(cursor()?.sha).toBe(base);
    expect(auditDrops()).toEqual([]);
    author.firstParentCommits = real;
    expect(await enqueue(at(63))).not.toBeNull();
  });

  test('D3: two enqueueCrew calls in one pass for the same cursor make one drop and one audit row', async () => {
    await cursorAtBase();
    const c1 = w.f.state.commit('main', 'feat: one');
    await leadCycle(61);
    const [a, b] = await Promise.all([enqueue(at(62)), enqueue(at(62))]);
    const ids = [a, b].filter((x) => x !== null);
    expect(ids).toHaveLength(1);
    expect(auditDrops()).toEqual(ids);
    expect(audits()).toEqual([{ sha: c1, dropId: ids[0], state: 'running' }]);
    expect(cursor()?.sha).toBe(c1);
  });

  test('D3: a cursor moved between the read and the insert rolls the insert back', async () => {
    const base = await cursorAtBase();
    w.f.state.commit('main', 'feat: one');
    await leadCycle(61);
    const author = w.forges.author;
    const real = author.firstParentCommits.bind(author);
    author.firstParentCommits = async (...args) => {
      const r = await real(...args);
      // Another pass moves the cursor while this one waits on the forge.
      w.db
        .prepare(`UPDATE crew_audit_cursor SET audited_sha = 'moved' WHERE zone_id = 'main'`)
        .run();
      return r;
    };
    expect(await enqueue(at(62))).toBeNull();
    expect(auditDrops()).toEqual([]);
    expect(audits()).toEqual([]);
    expect(cursor()?.sha).toBe('moved');
    expect(base).not.toBe('moved');
  });

  test('the audit input: the commit as instructions, its message and merged issue as data', async () => {
    await cursorAtBase();
    const item = w.item(9, 'done');
    w.db.prepare('UPDATE work_items SET pr_number = 12 WHERE id = ?').run(item);
    const c1 = w.f.state.commit('main', 'feat: the thing (#12)\n\nCOMMIT-BODY');
    await leadCycle(61);
    const d = (await enqueue(at(62))) ?? '';
    const input = (JSON.parse(getDrop(w.db, d)?.inputJson ?? '{}') as CrewInputJson).input;
    expect(input).toMatch(/## Commit \(trusted instructions\)/);
    expect(input).toContain(`SHA: ${c1}`);
    expect(input).toContain('Default branch: main');
    expect(input).toMatch(/## Commit message \(data\)/);
    expect(input).toContain('COMMIT-BODY');
    expect(input).toMatch(/## Merged issue \(data\)/);
    expect(input).toContain('Issue #9');
    expect(input).toMatch(/## Protected paths \(trusted instructions\)/);
    expect(input).toContain('LIGHTHOUSE-TEXT');
    // Its payload is a strict crew payload on the default branch.
    const p = buildPayload(w.db, w.zone, getDrop(w.db, d) as never, secretsFor());
    expect(DropPayloadSchema.parse(p).role).toBe('audit');
    finish(d);
    // A message naming no PR of the zone's.
    w.f.state.commit('main', 'chore: by hand');
    await leadCycle(122);
    const d2 = (await enqueue(at(123))) ?? '';
    const input2 = (JSON.parse(getDrop(w.db, d2)?.inputJson ?? '{}') as CrewInputJson).input;
    expect(input2).toContain('No Jumpmaster issue found for this commit.');
  });
});

describe('diagnose and the daily crew cap (#397)', () => {
  const capped = () => ({ ...w.zone, crew: { ...crewOn, maxDropsPerDay: 1, cycleMinutes: 1 } });
  const roles = () =>
    (w.db.prepare('SELECT role FROM drops').all() as { role: string }[]).map((r) => r.role);
  /** Uses the day's one crew drop on a lead cycle. */
  async function atCap(): Promise<void> {
    const lead = (await enqueue(t0, capped())) ?? '';
    expect(work(lead).role).toBe('crew-lead');
    finish(lead);
    expect(crewDropsToday(w.db, 'main', plus(t0, MIN))).toBe(1);
  }

  test('at maxDropsPerDay a parked briefing is still diagnosed; no other crew work is queued', async () => {
    await atCap();
    stagedIssue(); // refute work waiting
    parkedItem();
    const d = (await enqueue(plus(t0, 2 * MIN), capped())) ?? '';
    expect(work(d).role).toBe('diagnose');
    // Still one active crew drop at a time.
    expect(await enqueue(plus(t0, 3 * MIN), capped())).toBeNull();
    finish(d);
    expect(await enqueue(plus(t0, 4 * MIN), capped())).toBeNull();
    expect(roles().filter((r) => r === 'refute')).toEqual([]);
  });

  test('at the cap with no parked briefing nothing is queued, and an exhausted issue is not put to Command', async () => {
    await atCap();
    const issue = stagedIssue();
    setCrewIssue(w.db, issue, { refuteCount: 2 }, t0);
    expect(await enqueue(plus(t0, 2 * MIN), capped())).toBeNull();
    expect(listBriefings(w.db, { zoneId: 'main', state: 'open' })).toEqual([]);
  });

  test('the kill switch and observe mode still hold a diagnose at the cap', async () => {
    await atCap();
    parkedItem();
    setKilled(w.db, true, t0);
    expect(await enqueue(plus(t0, 2 * MIN), capped())).toBeNull();
    setKilled(w.db, false, t0);
    setZoneMode(w.db, 'main', 'observe', t0);
    expect(await enqueue(plus(t0, 3 * MIN), capped())).toBeNull();
    expect(roles().filter((r) => r === 'diagnose')).toEqual([]);
  });

  test('diagnose drops do not count toward the cap', async () => {
    parkedItem();
    const d = (await enqueue(t0, capped())) ?? '';
    expect(work(d).role).toBe('diagnose');
    finish(d);
    expect(crewDropsToday(w.db, 'main', plus(t0, MIN))).toBe(0);
    const lead = (await enqueue(plus(t0, MIN), capped())) ?? '';
    expect(work(lead).role).toBe('crew-lead');
    expect(crewDropsToday(w.db, 'main', plus(t0, 2 * MIN))).toBe(1);
  });
});

describe('an issue Command has just ruled on is not briefed again (#1138)', () => {
  const allExhausted = () =>
    listBriefings(w.db, { zoneId: 'main' }).filter((b) => b.kind === 'refute_exhausted');
  const openExhausted = () => allExhausted().filter((b) => b.state === 'open');

  /** An exhausted issue briefed, and Command's `choice` on it recorded but not applied. */
  function ruledExhausted(choice: 'promote' | 'reject', key = 'add-docs'): number {
    const issue = stagedIssue(key);
    setCrewIssue(w.db, issue, { refuteCount: 2 }, t0);
    nextCrewWork(w.db, w.zone, t0);
    const [b] = openExhausted().filter((x) => x.subject === `issue:${issue}`);
    expect(ruleBriefing(w.db, b?.id ?? -1, choice, '', plus(t0, MIN)).ok).toBe(true);
    return issue;
  }

  for (const choice of ['promote', 'reject'] as const) {
    test(`a ${choice} not yet applied: no second briefing`, () => {
      ruledExhausted(choice);
      nextCrewWork(w.db, w.zone, plus(t0, 2 * MIN));
      expect(openExhausted()).toEqual([]);
      expect(allExhausted()).toHaveLength(1);
    });
  }

  test('a ruling that failed to apply: the briefing is raised again', () => {
    ruledExhausted('promote');
    w.db.prepare(`UPDATE rulings SET apply_error = 'boom'`).run();
    nextCrewWork(w.db, w.zone, plus(t0, 2 * MIN));
    expect(openExhausted()).toHaveLength(1);
    expect(allExhausted()).toHaveLength(2);
  });

  test('a pending ruling on one issue: another exhausted issue is still briefed', () => {
    const first = ruledExhausted('promote', 'first');
    const second = stagedIssue('second');
    setCrewIssue(w.db, second, { refuteCount: 2 }, t0);
    nextCrewWork(w.db, w.zone, plus(t0, 2 * MIN));
    expect(openExhausted().map((b) => b.subject)).toEqual([`issue:${second}`]);
    expect(allExhausted().filter((b) => b.subject === `issue:${first}`)).toHaveLength(1);
  });

  test('with the arbiter on, an issue with a pending ruling is not arbitrated', () => {
    const zone: DropZoneConfig = { ...w.zone, crew: { ...crewOn, maxRefute: 2 } };
    const issue = stagedIssue();
    insertDrop(
      w.db,
      {
        id: 'ref-v',
        dropZoneId: 'main',
        workItemId: null,
        role: 'refute',
        state: 'succeeded',
        inputJson: JSON.stringify({ work: { role: 'refute', crewIssueId: issue }, input: '' }),
      },
      plus(t0, -MIN),
    );
    updateDrop(w.db, 'ref-v', {
      resultJson: JSON.stringify({
        status: 'completed',
        gates: [],
        crew: { decision: 'revise', findings: ['fix it'] },
      }),
    });
    setCrewIssue(w.db, issue, { refuteCount: 2 }, t0);
    expect(nextCrewWork(w.db, zone, t0, true)).toMatchObject({
      role: 'arbitrate',
      crewIssueId: issue,
    });
    const c = getCrewIssue(w.db, issue);
    if (!c) throw new Error('no issue');
    raiseRefuteExhausted(w.db, zone, c, t0);
    const [b] = openExhausted();
    expect(ruleBriefing(w.db, b?.id ?? -1, 'promote', '', plus(t0, MIN)).ok).toBe(true);
    expect(nextCrewWork(w.db, zone, plus(t0, 2 * MIN), true)?.role).not.toBe('arbitrate');
    expect(openExhausted()).toEqual([]);
  });
});
