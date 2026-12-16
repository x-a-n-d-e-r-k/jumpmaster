import type { Db } from '../db/open.js';
import {
  addCheckRestartFailure,
  getCheckRestart,
  getPullRequest,
  isKilled,
  listClosingCheckRestarts,
  setCheckRestartError,
  setCheckRestartState,
  setWorkItemState,
  startCheckRestart,
} from '../db/repo.js';
import type { ForgePair } from '../outbox.js';
import { type CheckRestart, restartGaveUpReason } from './decide.js';

/** Failed reopens of a PR closed to restart its checks before the item parks (#1082). */
export const REOPEN_TRIES = 3;

/** Head `headSha`'s check restart as decide reads it; null when it has none. */
export function checkRestartOf(
  db: Db,
  itemId: number,
  headSha: string | null,
): CheckRestart | null {
  const row = headSha ? getCheckRestart(db, itemId, headSha) : undefined;
  if (!row) return null;
  return { state: row.state, reopenedAt: row.state === 'reopened' ? row.updatedAt : null };
}

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/**
 * Sends the reopen of a `closing` restart (#1082): `reopened` once it succeeds; a failure is
 * counted, and the third gives up and parks the item, its PR left closed.
 */
async function reopen(
  db: Db,
  forges: ForgePair,
  itemId: number,
  headSha: string,
  prNumber: number,
  now: Date,
): Promise<void> {
  try {
    if (!forges.author.reopenPull) throw new Error('the forge cannot reopen a pull request');
    await forges.author.reopenPull(prNumber);
  } catch (err) {
    const error = errorText(err);
    db.transaction(() => {
      if (addCheckRestartFailure(db, itemId, headSha, error, now) < REOPEN_TRIES) return;
      setCheckRestartState(db, itemId, headSha, 'gave_up', now);
      setWorkItemState(db, itemId, 'parked', restartGaveUpReason(error), now);
    })();
    return;
  }
  setCheckRestartState(db, itemId, headSha, 'reopened', now);
}

/**
 * decide's `restart_checks` (#1082): records the head's restart as `closing` before anything is
 * written, then closes the PR and reopens it with the author identity, so GitHub sends `reopened`
 * and starts its checks. A failed close still sends the reopen. Once per head: a head that already
 * has a row is left alone.
 */
export async function restartChecks(
  db: Db,
  forges: ForgePair,
  itemId: number,
  prNumber: number,
  headSha: string,
  now: Date,
): Promise<void> {
  if (!forges.author.closePull || !forges.author.reopenPull) return;
  if (!startCheckRestart(db, itemId, headSha, now)) return;
  try {
    await forges.author.closePull(prNumber);
  } catch (err) {
    setCheckRestartError(db, itemId, headSha, errorText(err), now);
  }
  await reopen(db, forges, itemId, headSha, prNumber, now);
}

/**
 * Finishes every half-done restart of the zone (#1082), at the start of its pass and whatever its
 * mode, since it undoes Jumpmaster's own close: the reopen is sent again without reading whether
 * it is needed (a stale read could say open just after the close; reopening an open PR is
 * harmless). Only a PR read as merged is marked `reopened` with no write. Nothing is written while
 * the kill switch is on; the rows wait for it to lift.
 */
export async function finishCheckRestarts(
  db: Db,
  forges: ForgePair,
  zoneId: string,
  now: Date,
): Promise<void> {
  if (isKilled(db)) return;
  for (const row of listClosingCheckRestarts(db, zoneId)) {
    const prNumber = getPullRequest(db, row.workItemId)?.number;
    if (prNumber === undefined) continue;
    let merged = false;
    try {
      merged = (await forges.author.getPull(prNumber))?.merged === true;
    } catch {
      // Unknown: the reopen is sent all the same.
    }
    if (merged) {
      setCheckRestartState(db, row.workItemId, row.headSha, 'reopened', now);
      continue;
    }
    await reopen(db, forges, row.workItemId, row.headSha, prNumber, now);
  }
}
