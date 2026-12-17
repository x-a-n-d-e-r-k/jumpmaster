import type { DiagnoseOutput } from '@jumpmaster/protocol';
import type { DropZoneConfig } from '../config.js';
import type { Db } from '../db/open.js';
import { type Drop, getWorkItem, setWorkItemReason, type WorkItem } from '../db/repo.js';
import type { IssueFacts } from '../forge/github.js';
import type { ForgePair } from '../outbox.js';
import { retryParkedItem } from '../sync.js';
import {
  type ItemWait,
  insertItemWait,
  lastItemWait,
  listItemWaits,
  listOpenItemWaits,
  moveItemWait,
} from './store.js';

/**
 * An item parked on another issue's change waits for it (#1088). The crew's `wait_for` diagnosis
 * is recorded here (`recordItemWait`), checked on the next active pass, and the item is retried by
 * itself once every named issue is closed as completed (`passItemWaits`). Never a ruling, and
 * never one of the crew's own retries (`MAX_CREW_ACTIONS`).
 */

/** How long a wait may last: one older than this ends, and Command is briefed. */
export const MAX_WAIT_MS = 14 * 24 * 60 * 60_000;

/**
 * How many of an item's waits may have woken it (#1100): past this, a `wait_for` is refused and
 * Command is briefed. Each wake costs an implement run and a diagnose run, and a wait is not one of
 * the crew's own retries (`MAX_CREW_ACTIONS`), so this is what bounds them. Three wakes is one per
 * issue an item plausibly depends on in turn; a fourth means the diagnosis is not converging.
 */
export const MAX_WOKEN_WAITS = 3;

/** How long a `waking` wait may stay claimed before a later pass takes it back to `waiting`. */
const STUCK_WAKE_MS = 10 * 60_000;

/** `#12, #15`. */
const numbers = (issues: readonly number[]): string => issues.map((n) => `#${n}`).join(', ');

/** A waiting item's park reason: listed as waiting, never as Command's. */
export const waitingReason = (issues: readonly number[]): string =>
  `waiting for ${numbers(issues)} to be merged`;

/** Whether a park reason is a wait's (`waitingReason`). */
export const isWaitingReason = (reason: string | null): boolean =>
  reason !== null && /^waiting for #\d+(, #\d+)* to be merged$/.test(reason);

/** The server's line for the run that starts when the wait ends. */
export const wakeLine = (issues: readonly number[]): string =>
  `${numbers(issues)} ${issues.length === 1 ? 'is' : 'are'} now closed as completed; bring the branch up to date with the default branch and continue.`;

/** Opens the line a refused wait adds to the diagnosis on its briefing. */
export const WAIT_REFUSED = 'The wait was not recorded: ';

type WaitDeps = {
  forges(zoneId: string): ForgePair;
  zone(zoneId: string): DropZoneConfig;
};

/**
 * Records a `wait_for` diagnosis as a `pending` wait, in the diagnosis's transaction, for an item
 * the crew may act on (`mayAct`, which the caller reads: `crew.autoRetry` on and a park that is not
 * Command's). Nothing is withdrawn yet: the next active pass reads the named issues first. An item
 * whose earlier wait ended without coming true, whose waits already woke it `MAX_WOKEN_WAITS`
 * times, or with a wait already open, gets none. Returns
 * what the crew does, or why nothing was recorded.
 */
export function recordItemWait(
  db: Db,
  a: {
    zoneId: string;
    itemId: number;
    briefingId: number;
    dropId: string;
    parkReason: string;
    out: Pick<DiagnoseOutput, 'diagnosis' | 'waitFor' | 'instruction'>;
  },
  now: Date,
): string {
  const issues = [...new Set(a.out.waitFor ?? [])];
  const earlier = listItemWaits(db, a.itemId).find(
    (w) => w.outcome === 'not_completed' || w.outcome === 'expired',
  );
  if (earlier) {
    const why = 'an earlier wait of this item ended without its issues being completed';
    noteRefusal(db, a.briefingId, why, now);
    return `wait not recorded: ${why}`;
  }
  if (wokenWaits(db, a.itemId) >= MAX_WOKEN_WAITS) {
    const why = `waits of this item already woke it ${MAX_WOKEN_WAITS} times`;
    noteRefusal(db, a.briefingId, why, now);
    return `wait not recorded: ${why}`;
  }
  try {
    insertItemWait(
      db,
      {
        zoneId: a.zoneId,
        itemId: a.itemId,
        briefingId: a.briefingId,
        dropId: a.dropId,
        issues,
        diagnosis: a.out.diagnosis,
        instruction: a.out.instruction?.trim() ? a.out.instruction : '',
        parkReason: a.parkReason,
      },
      now,
    );
  } catch (e) {
    if (e instanceof Error && 'code' in e && String(e.code).startsWith('SQLITE_CONSTRAINT')) {
      return 'wait not recorded: the item has one already';
    }
    throw e;
  }
  return `the item waits for ${numbers(issues)}; the server checks them first`;
}

/** How many of the item's waits ended by waking it, from its `item_waits` rows. */
function wokenWaits(db: Db, itemId: number): number {
  return listItemWaits(db, itemId).filter((w) => w.outcome === 'woken').length;
}

/** Whether the wait's briefing is still open: once Command ruled or it was dismissed, it is not. */
function briefingOpen(db: Db, briefingId: number): boolean {
  const b = db.prepare('SELECT state FROM briefings WHERE id = ?').get(briefingId) as
    | { state: string }
    | undefined;
  return b?.state === 'open';
}

/** Adds why a wait was refused to its briefing's recommendation, beside the diagnosis. */
function noteRefusal(db: Db, briefingId: number, why: string, now: Date): void {
  db.prepare(
    `UPDATE briefings SET recommendation = recommendation || ?, updated_at = ?
       WHERE id = ? AND state = 'open'`,
  ).run(`\n\n${WAIT_REFUSED}${why}.`, now.toISOString(), briefingId);
}

/**
 * Ends the item's open wait, if it has one, because something else moved the item (a Retry):
 * a `waking` wait is the wake's own retry and is left to it. Returns whether one ended.
 */
export function endItemWait(db: Db, itemId: number, reason: string, now: Date): boolean {
  const w = lastItemWait(db, itemId);
  if (!w || (w.state !== 'pending' && w.state !== 'waiting')) return false;
  return moveItemWait(db, w.id, w.state, 'ended', now, { outcome: 'ended', reason });
}

/** One named issue as a pass read it: null when the forge has no such issue or pull request. */
type Read = { n: number; facts: IssueFacts | null };

/** Reads every named issue; null when any read throws: never taken for a closed issue. */
async function readAll(forges: ForgePair, issues: readonly number[]): Promise<Read[] | null> {
  const reads: Read[] = [];
  for (const n of issues) {
    try {
      reads.push({ n, facts: await forges.author.getIssue(n) });
    } catch {
      return null;
    }
  }
  return reads;
}

/**
 * Whether following the zone's other open waits from `issues` (an issue to the waits of its
 * items, and on) leads back to `own`: the two would wait for each other for ever.
 */
function leadsBack(db: Db, w: ItemWait, own: number): number | undefined {
  const waitsOf = new Map<number, number[]>();
  for (const other of listOpenItemWaits(db, w.zoneId)) {
    if (other.id === w.id) continue;
    const item = getWorkItem(db, other.itemId);
    if (!item) continue;
    waitsOf.set(item.issueNumber, [...(waitsOf.get(item.issueNumber) ?? []), ...other.issues]);
  }
  for (const start of w.issues) {
    const seen = new Set<number>();
    const queue = [start];
    while (queue.length > 0) {
      const n = queue.shift() as number;
      if (n === own) return start;
      if (seen.has(n)) continue;
      seen.add(n);
      queue.push(...(waitsOf.get(n) ?? []));
    }
  }
  return undefined;
}

/** Why the named issues can't be waited for as read, if they can't. */
function refusal(db: Db, w: ItemWait, item: WorkItem, reads: Read[]): string | undefined {
  for (const r of reads) {
    if (r.facts === null) return `#${r.n} does not exist in this repository`;
    if (r.facts.pullRequest) return `#${r.n} is a pull request, not an issue`;
  }
  // After a wake, a wait that would wake at once is the same retry again: Command decides.
  const done = reads.every(
    (r) => r.facts?.state === 'closed' && r.facts.stateReason === 'completed',
  );
  if (done && wokenWaits(db, item.id) > 0) {
    return `${numbers(w.issues)} ${w.issues.length === 1 ? 'is' : 'are'} already closed as completed, and an earlier wait of this item already woke it`;
  }
  const back = leadsBack(db, w, item.issueNumber);
  if (back !== undefined) return `#${back} waits, directly or through others, for this item`;
  return undefined;
}

/**
 * Ends a wait that can't come true, and gives the item back its park reason, so the pass's
 * `syncParkBriefings` briefs Command again with `itemWaitWhy`'s line.
 */
function endWithBriefing(
  db: Db,
  w: ItemWait,
  outcome: 'not_completed' | 'expired',
  reason: string,
  now: Date,
): void {
  db.transaction(() => {
    if (!moveItemWait(db, w.id, 'waiting', 'ended', now, { outcome, reason })) return;
    const item = getWorkItem(db, w.itemId);
    if (item?.state === 'parked' && isWaitingReason(item.reason)) {
      setWorkItemReason(db, item.id, w.parkReason);
    }
  })();
}

const closedHow = (f: IssueFacts): string =>
  f.stateReason === 'not_planned'
    ? 'closed as not planned'
    : f.stateReason === 'duplicate'
      ? 'closed as a duplicate'
      : 'closed without being completed';

/**
 * A `pending` wait's first check: the named issues are read. One that is a pull request, does not
 * exist, or is the item's own issue, every named issue already closed as completed after an
 * earlier wait woke the item (#1100), or a wait that leads back to the item through the zone's
 * other waits, is refused: the briefing stays open with the diagnosis and why. Otherwise the wait
 * is `waiting`: the briefing is withdrawn and the item's reason is `waitingReason`. A failed read
 * leaves it `pending` for the next pass. A wait whose briefing is no longer open (ruled, dismissed,
 * withdrawn) ends, changing nothing else: Command has decided the item (#1100).
 */
async function checkPending(db: Db, deps: WaitDeps, w: ItemWait, now: Date): Promise<void> {
  const item = getWorkItem(db, w.itemId);
  if (item?.state !== 'parked') {
    moveItemWait(db, w.id, 'pending', 'ended', now, {
      outcome: 'ended',
      reason: 'the item left parked',
    });
    return;
  }
  const leftOpen = () =>
    moveItemWait(db, w.id, 'pending', 'ended', now, {
      outcome: 'ended',
      reason: 'its briefing is no longer open: Command ruled or dismissed it, or it was withdrawn',
    });
  if (!briefingOpen(db, w.briefingId)) {
    leftOpen();
    return;
  }
  const refuse = (why: string) =>
    db.transaction(() => {
      if (moveItemWait(db, w.id, 'pending', 'ended', now, { outcome: 'refused', reason: why })) {
        noteRefusal(db, w.briefingId, why, now);
      }
    })();
  if (!deps.zone(w.zoneId).crew.autoRetry) return refuse('the crew may no longer retry it');
  if (w.issues.includes(item.issueNumber))
    return refuse(`#${item.issueNumber} is this item's own issue`);
  const reads = await readAll(deps.forges(w.zoneId), w.issues);
  if (reads === null) return;
  const why = refusal(db, w, item, reads);
  if (why !== undefined) return refuse(why);
  db.transaction(() => {
    const current = getWorkItem(db, w.itemId);
    if (current?.state !== 'parked') return;
    if (!briefingOpen(db, w.briefingId)) {
      leftOpen();
      return;
    }
    if (!moveItemWait(db, w.id, 'pending', 'waiting', now)) return;
    db.prepare(
      `UPDATE briefings SET state = 'withdrawn', updated_at = ? WHERE id = ? AND state = 'open'`,
    ).run(now.toISOString(), w.briefingId);
    db.prepare(
      `UPDATE briefings SET state = 'withdrawn', updated_at = ?
         WHERE zone_id = ? AND subject = ? AND kind = 'parked' AND state = 'open'`,
    ).run(now.toISOString(), w.zoneId, `item:${w.itemId}`);
    setWorkItemReason(db, w.itemId, waitingReason(w.issues));
  })();
}

/**
 * A `waiting` wait's pass: the item no longer parked (a Retry, its issue closed) ends it; a wait
 * older than `MAX_WAIT_MS`, `crew.autoRetry` turned off, or a named issue closed other than as
 * completed ends it with Command briefed again. When every named issue is closed as completed, the
 * item is retried as Command's Retry would (`retryParkedItem`), once: the wait is claimed
 * (`waking`) first, so of two passes one retries. A failed read, or a PR read that fails in the
 * retry, leaves it for the next pass. Returns whether the item was retried.
 */
async function passWaiting(db: Db, deps: WaitDeps, w: ItemWait, now: Date): Promise<boolean> {
  const item = getWorkItem(db, w.itemId);
  if (item?.state !== 'parked') {
    moveItemWait(db, w.id, 'waiting', 'ended', now, {
      outcome: 'ended',
      reason: 'the item left parked',
    });
    return false;
  }
  if (now.getTime() - Date.parse(w.createdAt) > MAX_WAIT_MS) {
    endWithBriefing(
      db,
      w,
      'expired',
      `The crew waited for ${numbers(w.issues)} to be merged; the wait ended after 14 days without that.`,
      now,
    );
    return false;
  }
  if (!deps.zone(w.zoneId).crew.autoRetry) {
    db.transaction(() => {
      if (
        moveItemWait(db, w.id, 'waiting', 'ended', now, {
          outcome: 'ended',
          reason: 'the crew may no longer retry it',
        })
      ) {
        setWorkItemReason(db, w.itemId, w.parkReason);
      }
    })();
    return false;
  }
  const forges = deps.forges(w.zoneId);
  const reads = await readAll(forges, w.issues);
  if (reads === null) return false;
  for (const r of reads) {
    if (r.facts === null || r.facts.pullRequest) {
      endWithBriefing(
        db,
        w,
        'not_completed',
        `The crew waited for ${numbers(w.issues)} to be merged; the wait ended because #${r.n} can no longer be read as an issue of this repository.`,
        now,
      );
      return false;
    }
    if (r.facts.state === 'closed' && r.facts.stateReason !== 'completed') {
      endWithBriefing(
        db,
        w,
        'not_completed',
        `The crew waited for ${numbers(w.issues)} to be merged; the wait ended because #${r.n} was ${closedHow(r.facts)}.`,
        now,
      );
      return false;
    }
  }
  if (reads.some((r) => r.facts?.state !== 'closed')) return false;
  if (!moveItemWait(db, w.id, 'waiting', 'waking', now)) return false;
  const current = getWorkItem(db, w.itemId);
  if (current?.state !== 'parked') {
    moveItemWait(db, w.id, 'waking', 'ended', now, {
      outcome: 'ended',
      reason: 'the item left parked',
    });
    return false;
  }
  if (!(await retryParkedItem(db, forges, current, now))) {
    moveItemWait(db, w.id, 'waking', 'waiting', now);
    return false;
  }
  moveItemWait(db, w.id, 'waking', 'ended', now, {
    outcome: 'woken',
    reason: wakeLine(w.issues),
  });
  return true;
}

/**
 * One active pass over the zone's open waits (#1088): each `pending` one is checked, then each
 * `waiting` one is passed (`passWaiting`). Runs before `syncParkBriefings`, so a wait that ended
 * with a briefing is briefed this pass. Returns how many items were retried.
 */
export async function passItemWaits(
  db: Db,
  deps: WaitDeps,
  zoneId: string,
  now: Date,
): Promise<number> {
  // A wake whose pass died before it settled goes back to waiting, after `STUCK_WAKE_MS`.
  for (const w of listOpenItemWaits(db, zoneId, ['waking'])) {
    if (now.getTime() - Date.parse(w.checkedAt ?? w.createdAt) > STUCK_WAKE_MS) {
      moveItemWait(db, w.id, 'waking', 'waiting', now);
    }
  }
  for (const w of listOpenItemWaits(db, zoneId, ['pending'])) {
    await checkPending(db, deps, w, now);
  }
  let retried = 0;
  for (const w of listOpenItemWaits(db, zoneId, ['waiting'])) {
    if (await passWaiting(db, deps, w, now)) retried++;
  }
  return retried;
}

/** Whether the item is waiting (#1088): its briefing withdrawn, not Command's to rule. */
export function isItemWaiting(db: Db, itemId: number): boolean {
  const w = lastItemWait(db, itemId);
  return w?.state === 'waiting' || w?.state === 'waking';
}

/**
 * The line a parked briefing opens with when the item's wait ended without coming true, since it
 * last parked: the wait ended at or after the item's `updated_at`.
 */
export function itemWaitWhy(db: Db, itemId: number): string | undefined {
  const w = lastItemWait(db, itemId);
  if (!w || (w.outcome !== 'not_completed' && w.outcome !== 'expired')) return undefined;
  const parked = db.prepare('SELECT updated_at AS at FROM work_items WHERE id = ?').get(itemId) as
    | { at: string }
    | undefined;
  if (w.endedAt === null || !parked || w.endedAt < parked.at) return undefined;
  return w.reason ?? undefined;
}

/**
 * The wake of the item's wait, for a drop of the retry it started (#1088): the wait was `woken`,
 * the drop was created at or after, and the item was not briefed as parked since. The server's
 * line, and the diagnosis's instruction when it gave one.
 */
export function itemWaitNote(
  db: Db,
  item: Pick<WorkItem, 'id' | 'dropZoneId'>,
  drop: Pick<Drop, 'createdAt'>,
): { line: string; diagnosis: string; instruction: string } | undefined {
  const w = lastItemWait(db, item.id);
  if (w?.outcome !== 'woken' || w.endedAt === null || drop.createdAt < w.endedAt) return undefined;
  const parkedSince = db
    .prepare(
      `SELECT 1 FROM briefings WHERE zone_id = ? AND kind = 'parked' AND subject = ?
         AND created_at > ? AND created_at <= ? LIMIT 1`,
    )
    .get(item.dropZoneId, `item:${item.id}`, w.endedAt, drop.createdAt);
  if (parkedSince) return undefined;
  return { line: wakeLine(w.issues), diagnosis: w.diagnosis, instruction: w.instruction };
}
