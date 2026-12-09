// The zone stall check in a reconcile pass (#1041): one `zone_stalled` briefing once the zone has
// stood still for an hour with every crew slot held by a waiting promotion; kept, never raised
// twice, while it lasts; withdrawn on the first pass it is over; raised afresh only after a new
// hour-long stall.
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { type Briefing, listBriefings, ruleBriefing } from '../briefings.js';
import { insertCrewIssue } from '../crew/store.js';
import { insertDrop, setWorkItemState, setZoneMode, updateDrop } from '../db/repo.js';
import { promptVersions } from '../payloads.js';
import { makeZone, usageCfg, zoneWorld } from '../test/fixtures.js';
import { reconcileZone } from './reconcile.js';
import { zonePass } from './snapshot.js';

const T0 = new Date('2026-01-01T00:00:00.000Z');
const at = (minutes: number) => new Date(T0.getTime() + minutes * 60_000);

let w: ReturnType<typeof zoneWorld>;
/** Work item of #1, parked at T0. */
let parked: number;

const crew = makeZone({}).crew;

beforeEach(() => {
  w = zoneWorld({ crew: { ...crew, enabled: false, maxStaged: 1 } });
  // Crew issue A (#1) promoted, its item parked; B (#2) promoting, waits for A in `after`.
  const base = {
    zoneId: 'main',
    source: 'crew-lead',
    sourceRef: 'drop-1',
    objective: 'o',
    body: 'b',
    priority: 'high',
    createdAt: T0.toISOString(),
  };
  insertCrewIssue(w.db, { ...base, key: 'a', title: 'A', number: 1, state: 'promoted', after: [] });
  insertCrewIssue(w.db, {
    ...base,
    key: 'b',
    title: 'B',
    number: 2,
    state: 'promoting',
    after: ['a'],
  });
  parked = w.item(1);
  setWorkItemState(w.db, parked, 'parked', 'gate failed', T0);
});

const pass = async (now: Date) => {
  const p = await zonePass(w.forges, w.zone, 'main');
  return reconcileZone(w.db, w.forges, w.zone, p, promptVersions(), usageCfg, [], now);
};
const stalls = (state?: Briefing['state']) =>
  listBriefings(w.db, { zoneId: 'main', ...(state ? { state } : {}) }).filter(
    (b) => b.kind === 'zone_stalled',
  );
const parkBriefing = () =>
  listBriefings(w.db, { zoneId: 'main', state: 'open' }).find(
    (b) => b.subject === `item:${parked}`,
  );

describe('the zone_stalled briefing', () => {
  test('raised once over several passes, naming B, its parked target and its briefing', async () => {
    await pass(at(30));
    expect(stalls()).toEqual([]);
    await pass(at(60));
    const open = stalls('open');
    expect(open).toHaveLength(1);
    const park = parkBriefing();
    expect(park).toBeDefined();
    expect(open[0]).toMatchObject({
      subject: 'zone-stalled:main',
      source: 'server',
      options: [{ id: 'noted', label: 'Noted', effect: 'none' }],
    });
    expect(open[0]?.why).toContain(
      `Crew issue #2 waits for #1 to merge; #1 is parked, see briefing ${park?.id}.`,
    );
    for (const m of [70, 120, 180]) await pass(at(m));
    expect(stalls()).toHaveLength(1);
    expect(stalls('open')[0]?.id).toBe(open[0]?.id);
  });

  test('withdrawn when an item becomes ready, raised again only after a new 60-minute stall', async () => {
    await pass(at(60));
    expect(stalls('open')).toHaveLength(1);
    const other = w.item(3);
    setWorkItemState(w.db, other, 'ready', null, at(65));
    await pass(at(66));
    expect(stalls('open')).toEqual([]);
    expect(stalls('withdrawn')).toHaveLength(1);
    // The pass started it; its work finishes and merges: the zone is still again, from then.
    w.db.prepare(`UPDATE drops SET state = 'succeeded' WHERE drop_zone_id = 'main'`).run();
    setWorkItemState(w.db, other, 'done', 'merged', at(70));
    // A new stall is measured from no earlier than the withdrawal (minute 66).
    await pass(at(100));
    expect(stalls('open')).toEqual([]);
    await pass(at(125));
    expect(stalls('open')).toEqual([]);
    await pass(at(126));
    expect(stalls('open')).toHaveLength(1);
    expect(stalls()).toHaveLength(2);
  });

  test('a pass with a failed read neither withdraws nor raises: absence is not proof', async () => {
    await pass(at(60));
    expect(stalls('open')).toHaveLength(1);
    // The zone is no longer stalled, but this pass cannot read its drops.
    setWorkItemState(w.db, w.item(3), 'ready', null, at(65));
    const prepare = w.db.prepare.bind(w.db);
    const spy = vi.spyOn(w.db, 'prepare').mockImplementation(((sql: string) => {
      if (sql.startsWith('SELECT role FROM drops WHERE drop_zone_id = ?')) {
        throw new Error('read failed');
      }
      return prepare(sql);
    }) as typeof w.db.prepare);
    await pass(at(66));
    spy.mockRestore();
    expect(stalls('open')).toHaveLength(1);
    expect(stalls('withdrawn')).toEqual([]);
    // The next pass reads everything and finds the stall over.
    await pass(at(67));
    expect(stalls('open')).toEqual([]);
    expect(stalls('withdrawn')).toHaveLength(1);
  });

  test('a stall Command noted is not raised again while it lasts', async () => {
    await pass(at(60));
    const b = stalls('open')[0];
    ruleBriefing(w.db, b?.id ?? -1, 'noted', '', at(61));
    for (const m of [70, 120, 240]) await pass(at(m));
    expect(stalls()).toHaveLength(1);
    expect(stalls('open')).toEqual([]);
  });

  test('a running implement drop: never stalled', async () => {
    const other = w.item(3, 'in_flight');
    setWorkItemState(w.db, other, 'in_flight', null, T0);
    for (const m of [60, 120]) await pass(at(m));
    expect(stalls()).toEqual([]);
  });

  test('a running non-crew drop, with every item parked or done: never stalled', async () => {
    insertDrop(w.db, {
      id: 'diag-1',
      dropZoneId: 'main',
      workItemId: null,
      role: 'diagnose',
      state: 'running',
    });
    for (const m of [60, 120]) await pass(at(m));
    expect(stalls()).toEqual([]);
    updateDrop(w.db, 'diag-1', { state: 'succeeded' });
    insertDrop(w.db, {
      id: 'lead-1',
      dropZoneId: 'main',
      workItemId: null,
      role: 'crew-lead',
      state: 'running',
    });
    await pass(at(180));
    expect(stalls('open')).toHaveLength(1);
  });

  test('a paused zone: never stalled, and an open one is withdrawn', async () => {
    await pass(at(60));
    expect(stalls('open')).toHaveLength(1);
    setZoneMode(w.db, 'main', 'paused', at(61));
    await pass(at(120));
    expect(stalls('open')).toEqual([]);
    expect(stalls('withdrawn')).toHaveLength(1);
  });

  test('a free slot: never stalled', async () => {
    w.zone = { ...w.zone, crew: { ...w.zone.crew, maxStaged: 2 } };
    for (const m of [60, 120]) await pass(at(m));
    expect(stalls()).toEqual([]);
  });

  test('slots full of staged crew issues, one parked item, no promotion: never stalled', async () => {
    w.db.prepare(`DELETE FROM crew_issues WHERE zone_id = 'main'`).run();
    insertCrewIssue(w.db, {
      zoneId: 'main',
      source: 'crew-lead',
      sourceRef: 'drop-1',
      objective: 'o',
      body: 'b',
      priority: 'high',
      createdAt: T0.toISOString(),
      key: 's',
      title: 'S',
      number: null,
      state: 'staged',
      after: [],
    });
    for (const m of [60, 120]) await pass(at(m));
    expect(stalls()).toEqual([]);
  });

  test('maxStaged 0, one parked item, no crew issues: never stalled', async () => {
    w.db.prepare(`DELETE FROM crew_issues WHERE zone_id = 'main'`).run();
    w.zone = { ...w.zone, crew: { ...w.zone.crew, maxStaged: 0 } };
    for (const m of [60, 120]) await pass(at(m));
    expect(stalls()).toEqual([]);
  });

  test('a noted stall interrupted for one pass is raised again only after a new 60 minutes', async () => {
    await pass(at(60));
    const b = stalls('open')[0];
    ruleBriefing(w.db, b?.id ?? -1, 'noted', '', at(61));
    insertDrop(w.db, {
      id: 'doc-1',
      dropZoneId: 'main',
      workItemId: null,
      role: 'doctor',
      state: 'running',
    });
    await pass(at(70));
    updateDrop(w.db, 'doc-1', { state: 'succeeded' });
    await pass(at(71));
    expect(stalls('open')).toEqual([]);
    await pass(at(129));
    expect(stalls('open')).toEqual([]);
    await pass(at(130));
    expect(stalls('open')).toHaveLength(1);
    expect(stalls()).toHaveLength(2);
  });
});
