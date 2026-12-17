import type { DropResult } from '@jumpmaster/protocol';
import { describe, expect, test } from 'vitest';
import {
  dismissZoneBriefings,
  listBriefings,
  ruleBriefing,
  syncParkBriefings,
} from '../briefings.js';
import type { DropZoneConfig } from '../config.js';
import { listWorkItems, setWorkItemReason } from '../db/repo.js';
import { crewOn } from '../test/crew.js';
import { type Harness, harness } from '../test/flowHarness.js';
import {
  MAX_WAIT_MS,
  MAX_WOKEN_WAITS,
  passItemWaits,
  WAIT_REFUSED,
  waitingReason,
  wakeLine,
} from './item-waits.js';
import { insertItemWait, listItemWaits, moveItemWait } from './store.js';

const completed = (crew: unknown): DropResult => ({ status: 'completed', crew, gates: [] });
const implementFailed: DropResult = { status: 'failed', reason: 'gate test failed', gates: [] };
const PARK = 'gate test failed';
const DIAGNOSIS = 'The implementer stopped: the table #12 adds is not on the default branch yet.';

const waitFor = (issues: number[], o: Record<string, unknown> = {}) => ({
  diagnosis: DIAGNOSIS,
  recommendation: 'wait_for',
  detail: 'Wait for the table to be merged.',
  waitFor: issues,
  ...o,
});

const issue = (number: number) => ({
  number,
  title: `Issue ${number}`,
  body: 'b',
  author: 'human',
  labels: ['agent-ready'],
  createdAt: '2026-01-01T00:00:00.000Z',
});

/**
 * Issue 1 with the crew on: issue 1's implement fails, it parks and
 * is briefed, and its diagnose drop is queued. Issues 12 and 15 are open, unlabelled.
 */
async function parked(zone: Partial<DropZoneConfig> = {}): Promise<Harness> {
  const h = await harness({
    zone: { crew: crewOn, triage: { gate: false }, ...zone },
    issues: [issue(1)],
  });
  // Unlabelled, by an author without write access: never triaged nor worked on.
  h.forge.state.addIssue({ number: 12, author: 'stranger' });
  h.forge.state.addIssue({ number: 15, author: 'stranger' });
  await h.reconcile();
  expect(await h.finishDrop('implement', implementFailed)).toBe(204);
  await h.reconcile();
  expect(item(h)?.state).toBe('parked');
  return h;
}

const item = (h: Harness, id = 1) => listWorkItems(h.db, 'main').find((i) => i.id === id);
const openBriefing = (h: Harness) =>
  listBriefings(h.db, { zoneId: 'main', kind: 'parked', state: 'open' }).find(
    (b) => b.subject === 'item:1',
  );
const waits = (h: Harness) => listItemWaits(h.db, 1);
const implementDrops = (h: Harness) =>
  (
    h.db
      .prepare(`SELECT COUNT(*) AS n FROM drops WHERE role = 'implement' AND work_item_id = 1`)
      .get() as { n: number }
  ).n;
const deps = (h: Harness, zone: DropZoneConfig = h.zone) => ({
  forges: () => h.forges,
  zone: () => zone,
});

async function diagnose(h: Harness, out: unknown): Promise<void> {
  const { dropId, epoch, payload } = await h.lease();
  expect(payload.role).toBe('diagnose');
  expect(await h.postResult(dropId, epoch, completed(out))).toBe(204);
}

/** Issue 1 diagnosed `wait_for` the issues, and the pass that checks them run. */
async function waiting(issues: number[], o: Record<string, unknown> = {}): Promise<Harness> {
  const h = await parked();
  await diagnose(h, waitFor(issues, o));
  await h.reconcile();
  expect(waits(h)[0]?.state).toBe('waiting');
  return h;
}

describe('an item blocked on another issue waits for it (#1088)', () => {
  test('one open issue: the briefing is withdrawn and the reason set; closed as completed, one retry carrying the server line', async () => {
    const h = await parked();
    const raised = openBriefing(h);
    await diagnose(h, waitFor([12], { instruction: 'Use the new table.' }));
    // Recorded, not yet checked: the briefing stays open with the diagnosis.
    expect(waits(h)).toMatchObject([{ state: 'pending', issues: [12], parkReason: PARK }]);
    expect(openBriefing(h)).toMatchObject({ id: raised?.id, diagnosis: DIAGNOSIS });
    // No crew action: a wait is not one of the crew's own retries.
    expect(h.db.prepare('SELECT COUNT(*) AS n FROM crew_retries').get()).toEqual({ n: 0 });

    await h.reconcile();
    expect(waits(h)[0]?.state).toBe('waiting');
    expect(openBriefing(h)).toBeUndefined();
    expect(item(h)).toMatchObject({ state: 'parked', reason: 'waiting for #12 to be merged' });
    expect(h.queuedRoles()).toEqual([]);
    await h.reconcile();
    expect(openBriefing(h)).toBeUndefined();
    expect(implementDrops(h)).toBe(1);

    h.forge.state.closeIssue(12, 'completed');
    await h.reconcile();
    expect(waits(h)[0]).toMatchObject({ state: 'ended', outcome: 'woken' });
    expect(item(h)?.state).not.toBe('parked');
    expect(h.queuedRoles()).toEqual(['implement']);
    expect(h.db.prepare('SELECT COUNT(*) AS n FROM rulings').get()).toEqual({ n: 0 });
    const { payload } = await h.lease();
    const prompt = payload.role === 'implement' ? (payload.prompt ?? '') : '';
    expect(prompt).toContain(
      '#12 is now closed as completed; bring the branch up to date with the default branch and continue.',
    );
    // The diagnosis's instruction rides after it, as the crew's retry instruction does.
    expect(prompt.indexOf('Use the new table.')).toBeGreaterThan(prompt.indexOf(wakeLine([12])));

    await h.reconcile();
    await h.reconcile();
    expect(implementDrops(h)).toBe(2);
    expect(waits(h)).toHaveLength(1);
  });

  test('two issues with one closed: no retry until the second closes', async () => {
    const h = await waiting([12, 15]);
    expect(item(h)?.reason).toBe(waitingReason([12, 15]));
    h.forge.state.closeIssue(12, 'completed');
    await h.reconcile();
    await h.reconcile();
    expect(item(h)?.state).toBe('parked');
    expect(implementDrops(h)).toBe(1);
    expect(openBriefing(h)).toBeUndefined();
    h.forge.state.closeIssue(15, 'completed');
    await h.reconcile();
    expect(h.queuedRoles()).toEqual(['implement']);
    const { payload } = await h.lease();
    expect(payload.role === 'implement' ? payload.prompt : '').toContain(
      '#12, #15 are now closed as completed;',
    );
  });

  test('a named issue closed as not planned: no retry, and a briefing naming it', async () => {
    const h = await waiting([12, 15]);
    h.forge.state.closeIssue(15, 'completed');
    h.forge.state.closeIssue(12, 'not_planned');
    await h.reconcile();
    await h.reconcile();
    expect(implementDrops(h)).toBe(1);
    expect(waits(h)[0]).toMatchObject({ state: 'ended', outcome: 'not_completed' });
    expect(item(h)).toMatchObject({ state: 'parked', reason: PARK });
    expect(openBriefing(h)?.why).toContain('#12 was closed as not planned');
  });

  describe('refused: the briefing stays open with the diagnosis and why', () => {
    const cases: [string, number[], string][] = [
      ["the item's own number", [1], "#1 is this item's own issue"],
      ['a pull request', [40], '#40 is a pull request, not an issue'],
      ['a number that does not exist', [999], '#999 does not exist in this repository'],
    ];
    for (const [name, issues, why] of cases) {
      test(name, async () => {
        const h = await parked();
        h.forge.state.addPull({
          number: 40,
          headRef: 'feature/x',
          headSha: 'a'.repeat(40),
          author: 'human',
        });
        await diagnose(h, waitFor(issues));
        await h.reconcile();
        expect(waits(h)[0]).toMatchObject({ state: 'ended', outcome: 'refused', reason: why });
        const b = openBriefing(h);
        expect(b?.diagnosis).toBe(DIAGNOSIS);
        expect(b?.recommendation).toContain(`${WAIT_REFUSED}${why}.`);
        expect(item(h)).toMatchObject({ state: 'parked', reason: PARK });
        await h.reconcile();
        expect(openBriefing(h)?.recommendation).toContain(`${WAIT_REFUSED}${why}.`);
        expect(implementDrops(h)).toBe(1);
      });
    }

    /** Items of issues 2 and 3, parked, each waiting as `chain` says (issue → issues waited for). */
    async function loop(chain: [number, number[]][]): Promise<void> {
      const h = await parked();
      for (const [number, issues] of chain) {
        h.forge.state.addIssue({ number, author: 'stranger' });
        const id = Number(
          h.db
            .prepare(
              `INSERT INTO work_items (drop_zone_id, issue_number, title, body, author,
                 issue_created_at, state, reason, updated_at)
               VALUES ('main', ?, 't', 'b', 'human', 't', 'parked', ?, 't')`,
            )
            .run(number, PARK).lastInsertRowid,
        );
        const b = h.db
          .prepare(
            `INSERT INTO briefings (zone_id, kind, subject, decision, why, options_json, source,
               state, created_at, updated_at)
             VALUES ('main', 'parked', ?, 'd', 'w', '[]', 'server', 'withdrawn', 't', 't')`,
          )
          .run(`item:${id}`);
        const w = insertItemWait(
          h.db,
          {
            zoneId: 'main',
            itemId: id,
            briefingId: Number(b.lastInsertRowid),
            dropId: `d${id}`,
            issues,
            diagnosis: 'd',
            instruction: '',
            parkReason: PARK,
          },
          h.now(),
        );
        moveItemWait(h.db, w, 'pending', 'waiting', h.now());
        setWorkItemReason(h.db, id, waitingReason(issues));
      }
      await diagnose(h, waitFor([2]));
      await h.reconcile();
      const why = '#2 waits, directly or through others, for this item';
      expect(waits(h)[0]).toMatchObject({ state: 'ended', outcome: 'refused', reason: why });
      expect(openBriefing(h)?.diagnosis).toBe(DIAGNOSIS);
      expect(openBriefing(h)?.recommendation).toContain(`${WAIT_REFUSED}${why}.`);
    }

    test('a loop of two items', async () => {
      await loop([[2, [1]]]);
    });

    test('a loop of three items', async () => {
      await loop([
        [2, [3]],
        [3, [1]],
      ]);
    });
  });

  test('a read that throws changes nothing, and the next pass completes it; never taken for closed', async () => {
    const h = await parked();
    await diagnose(h, waitFor([12]));
    const author = h.forges.author;
    const real = author.getIssue.bind(author);
    let fail = true;
    author.getIssue = async (n) => {
      if (n === 12 && fail) throw new Error('boom');
      return real(n);
    };
    await h.reconcile();
    expect(waits(h)[0]?.state).toBe('pending');
    expect(openBriefing(h)).toBeDefined();
    fail = false;
    await h.reconcile();
    expect(waits(h)[0]?.state).toBe('waiting');
    expect(openBriefing(h)).toBeUndefined();

    fail = true;
    await h.reconcile();
    await h.reconcile();
    expect(waits(h)[0]?.state).toBe('waiting');
    expect(item(h)?.state).toBe('parked');
    expect(implementDrops(h)).toBe(1);
    expect(openBriefing(h)).toBeUndefined();
    fail = false;
    h.forge.state.closeIssue(12, 'completed');
    await h.reconcile();
    expect(waits(h)[0]?.outcome).toBe('woken');
    expect(h.queuedRoles()).toEqual(['implement']);
  });

  test('14 days and one millisecond: the wait ends with a briefing; at exactly 14 days it does not', async () => {
    const h = await waiting([12]);
    const created = Date.parse(waits(h)[0]?.createdAt ?? '');
    const at = new Date(created + MAX_WAIT_MS);
    expect(await passItemWaits(h.db, deps(h), 'main', at)).toBe(0);
    syncParkBriefings(h.db, h.zone, at);
    expect(waits(h)[0]?.state).toBe('waiting');
    expect(openBriefing(h)).toBeUndefined();

    const after = new Date(created + MAX_WAIT_MS + 1);
    await passItemWaits(h.db, deps(h), 'main', after);
    syncParkBriefings(h.db, h.zone, after);
    expect(waits(h)[0]).toMatchObject({ state: 'ended', outcome: 'expired' });
    expect(item(h)).toMatchObject({ state: 'parked', reason: PARK });
    expect(openBriefing(h)?.why).toContain(
      'The crew waited for #12 to be merged; the wait ended after 14 days without that.',
    );
  });

  test("Command's Retry during a wait, then the issue closes: one retry in all", async () => {
    const h = await waiting([12]);
    h.forge.state.setLabels(1, ['agent-ready', h.zone.retryLabel]);
    await h.reconcile();
    expect(waits(h)[0]).toMatchObject({ state: 'ended', outcome: 'ended' });
    expect(h.queuedRoles()).toEqual(['implement']);
    // The retry fails and parks again: the ended wait does nothing more.
    expect(await h.finishDrop('implement', implementFailed)).toBe(204);
    await h.reconcile();
    expect(item(h)?.state).toBe('parked');
    h.forge.state.closeIssue(12, 'completed');
    await h.reconcile();
    await h.reconcile();
    expect(item(h)?.state).toBe('parked');
    expect(implementDrops(h)).toBe(2);
    expect(waits(h)).toHaveLength(1);
    expect(openBriefing(h)).toBeDefined();
  });

  test('two passes at once wake the item once', async () => {
    const h = await waiting([12]);
    h.forge.state.closeIssue(12, 'completed');
    const now = h.now();
    const counts = await Promise.all([
      passItemWaits(h.db, deps(h), 'main', now),
      passItemWaits(h.db, deps(h), 'main', now),
    ]);
    expect(counts.reduce((a, b) => a + b, 0)).toBe(1);
    expect(waits(h)[0]).toMatchObject({ state: 'ended', outcome: 'woken' });
    await h.reconcile();
    expect(implementDrops(h)).toBe(2);
  });

  test('crew.autoRetry off, and a park only Command may act on: nothing is recorded', async () => {
    const off = await parked({ crew: { ...crewOn, autoRetry: false } });
    await diagnose(off, waitFor([12]));
    await off.reconcile();
    expect(waits(off)).toEqual([]);
    expect(openBriefing(off)?.diagnosis).toBe(DIAGNOSIS);
    expect(item(off)?.reason).toBe(PARK);

    const command = await parked();
    // A protected path is the owner's: the crew never acts on it.
    setWorkItemReason(command.db, 1, 'protected path: .github/workflows/ci.yml');
    await diagnose(command, waitFor([12]));
    expect(waits(command)).toEqual([]);
    expect(openBriefing(command)?.diagnosis).toBe(DIAGNOSIS);
  });
});

describe('a wait never retries an item without limit, nor against Command (#1100)', () => {
  /** Issue 1 woken by its wait for `n`, its retry failed the same way, parked again. */
  async function wokenAndParkedAgain(h: Harness, n: number): Promise<void> {
    await diagnose(h, waitFor([n]));
    await h.reconcile();
    expect(waits(h).at(-1)?.state).toBe('waiting');
    h.forge.state.closeIssue(n, 'completed');
    await h.reconcile();
    expect(waits(h).at(-1)).toMatchObject({ state: 'ended', outcome: 'woken' });
    expect(await h.finishDrop('implement', implementFailed)).toBe(204);
    await h.reconcile();
    expect(item(h)?.state).toBe('parked');
  }

  test('a second wait_for after a woken wait on the same closed issue is not retried again', async () => {
    const h = await waiting([12]);
    h.forge.state.closeIssue(12, 'completed');
    await h.reconcile();
    expect(waits(h)[0]).toMatchObject({ state: 'ended', outcome: 'woken' });
    // The retried run fails the same way, and the item parks again.
    expect(await h.finishDrop('implement', implementFailed)).toBe(204);
    await h.reconcile();
    expect(item(h)?.state).toBe('parked');
    const before = implementDrops(h);
    await diagnose(h, waitFor([12]));
    await h.reconcile();
    await h.reconcile();
    expect(implementDrops(h)).toBe(before);
    expect(item(h)?.state).toBe('parked');
    expect(item(h)?.reason).toBe(PARK);
    expect(waits(h)[1]).toMatchObject({ state: 'ended', outcome: 'refused' });
    expect(openBriefing(h)?.diagnosis).toBe(DIAGNOSIS);
    expect(openBriefing(h)?.recommendation).toContain(WAIT_REFUSED);
  });

  test(`past ${MAX_WOKEN_WAITS} woken waits, a further wait_for is refused`, async () => {
    const h = await parked();
    const others = Array.from({ length: MAX_WOKEN_WAITS + 1 }, (_, i) => 20 + i);
    for (const n of others) h.forge.state.addIssue({ number: n, author: 'stranger' });
    for (const n of others.slice(0, MAX_WOKEN_WAITS)) await wokenAndParkedAgain(h, n);
    const before = implementDrops(h);
    await diagnose(h, waitFor([others[MAX_WOKEN_WAITS] as number]));
    await h.reconcile();
    await h.reconcile();
    expect(waits(h).filter((w) => w.state === 'waiting')).toEqual([]);
    expect(waits(h).filter((w) => w.outcome === 'woken')).toHaveLength(MAX_WOKEN_WAITS);
    expect(implementDrops(h)).toBe(before);
    expect(item(h)).toMatchObject({ state: 'parked', reason: PARK });
    expect(openBriefing(h)?.diagnosis).toBe(DIAGNOSIS);
    expect(openBriefing(h)?.recommendation).toContain(WAIT_REFUSED);
  });

  test('a first wait_for on an issue closed as completed before the check: retried exactly once', async () => {
    const h = await parked();
    await diagnose(h, waitFor([12]));
    h.forge.state.closeIssue(12, 'completed');
    await h.reconcile();
    expect(waits(h)).toMatchObject([{ state: 'ended', outcome: 'woken' }]);
    expect(h.queuedRoles()).toEqual(['implement']);
    await h.reconcile();
    await h.reconcile();
    expect(implementDrops(h)).toBe(2);
    expect(waits(h)).toHaveLength(1);
  });

  const endedBy: [string, (h: Harness, id: number) => void][] = [
    [
      'ruled Leave parked',
      (h, id) => expect(ruleBriefing(h.db, id, 'leave', '', h.now())).toMatchObject({ ok: true }),
    ],
    [
      'dismissed',
      (h, id) => expect(dismissZoneBriefings(h.db, 'main', [id], h.now())).toEqual([id]),
    ],
  ];
  for (const [name, end] of endedBy) {
    test(`a pending wait whose briefing Command ${name}: it ends, and the issue closing retries nothing`, async () => {
      const h = await parked();
      await diagnose(h, waitFor([12]));
      const b = openBriefing(h);
      expect(b).toBeDefined();
      end(h, b?.id as number);
      await h.reconcile();
      expect(waits(h)[0]).toMatchObject({ state: 'ended', outcome: 'ended' });
      expect(waits(h)[0]?.reason).toContain('briefing');
      expect(item(h)).toMatchObject({ state: 'parked', reason: PARK });
      h.forge.state.closeIssue(12, 'completed');
      await h.reconcile();
      await h.reconcile();
      expect(implementDrops(h)).toBe(1);
      expect(item(h)).toMatchObject({ state: 'parked', reason: PARK });
    });
  }
});
