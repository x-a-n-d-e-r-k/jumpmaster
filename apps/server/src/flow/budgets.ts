import { createHash } from 'node:crypto';
import type { Budgets } from '../config.js';
import type { Db } from '../db/open.js';
import { type AttemptKey, getAttempts, setAttempts } from '../db/repo.js';

export const RATE_LIMIT_REQUEUE_MAX = 3;

export type ChargeResult = { ok: true; charged: AttemptKey[] } | { ok: false; reason: string };

/** sha256 of the parts joined with NUL, first 16 hex chars. */
export function fingerprint(parts: (string | number | null)[]): string {
  return createHash('sha256').update(parts.join('\0')).digest('hex').slice(0, 16);
}

const exhausted = (key: string): ChargeResult => ({
  ok: false,
  reason: `budget exhausted: ${key}`,
});

function bump(db: Db, itemId: number, key: AttemptKey): void {
  const a = getAttempts(db, itemId, key);
  setAttempts(db, itemId, key, a.count + 1, a.lastFingerprint);
}

/** No base sync is left: neither a forge update nor a resolve may run. */
export const baseSyncExhausted = (db: Db, itemId: number, budgets: Budgets): boolean =>
  getAttempts(db, itemId, 'base_sync').count >= budgets.maxBaseSync;

/**
 * Charges one budget key. Over the limit nothing is written. Callers run this in the same
 * transaction as the drop insert and store `charged.join(',')` as the drop's `chargedKey`.
 */
export function chargeBudget(
  db: Db,
  itemId: number,
  key: 'heal' | 'resolve' | 'resume' | 'review' | 'forge_update',
  fp: string,
  budgets: Budgets,
): ChargeResult {
  switch (key) {
    case 'heal':
    case 'resume': {
      const limit = key === 'heal' ? budgets.maxHeal : budgets.maxResume;
      if (getAttempts(db, itemId, key).count >= limit) return exhausted(key);
      bump(db, itemId, key);
      return { ok: true, charged: [key] };
    }
    case 'review': {
      const a = getAttempts(db, itemId, key);
      const count = a.lastFingerprint === fp ? a.count + 1 : 1;
      if (count > budgets.maxReviewRepeat) return exhausted(key);
      setAttempts(db, itemId, key, count, fp);
      return { ok: true, charged: [key] };
    }
    case 'forge_update': {
      // The forge merged the base in (no drop): a base sync, never a resolve.
      if (baseSyncExhausted(db, itemId, budgets)) return exhausted('base-sync');
      bump(db, itemId, 'base_sync');
      return { ok: true, charged: ['base_sync'] };
    }
    case 'resolve': {
      // Every clean base sync is given back to resolve_total (`creditBaseSync`): this bounds them.
      if (baseSyncExhausted(db, itemId, budgets)) return exhausted('base-sync');
      const total = getAttempts(db, itemId, 'resolve_total');
      if (total.count >= budgets.maxResolveTotal) return exhausted('resolve-total');
      const r = getAttempts(db, itemId, 'resolve');
      const repeat = r.lastFingerprint === fp;
      if (repeat && r.count >= budgets.maxResolve) return exhausted('resolve');
      setAttempts(db, itemId, 'resolve_total', total.count + 1, total.lastFingerprint);
      if (!repeat) {
        setAttempts(db, itemId, 'resolve', r.count, fp);
        return { ok: true, charged: ['resolve_total'] };
      }
      setAttempts(db, itemId, 'resolve', r.count + 1, fp);
      return { ok: true, charged: ['resolve', 'resolve_total'] };
    }
  }
}

/**
 * A resolve that ended in a carried verdict (the change is identical after merging the base): it
 * spends `base_sync` instead of `resolve_total`, which is kept for real conflicts. Call once per
 * carried verdict, in the transaction that inserts it.
 */
export function creditBaseSync(db: Db, itemId: number): void {
  const total = getAttempts(db, itemId, 'resolve_total');
  setAttempts(db, itemId, 'resolve_total', Math.max(0, total.count - 1), total.lastFingerprint);
  bump(db, itemId, 'base_sync');
}

function chargeCounter(db: Db, itemId: number, key: AttemptKey, limit: number): boolean {
  const a = getAttempts(db, itemId, key);
  if (a.count >= limit) return false;
  setAttempts(db, itemId, key, a.count + 1, a.lastFingerprint);
  return true;
}

export const chargeResolveConflict = (db: Db, itemId: number, budgets: Budgets): boolean =>
  chargeCounter(db, itemId, 'resolve', budgets.maxResolve);

export const chargeNoChange = (db: Db, itemId: number, budgets: Budgets): boolean =>
  chargeCounter(db, itemId, 'no_change', budgets.maxNoChange);

/**
 * Records a heal that changed nothing for findings `fp`. False when the previous no-change heal
 * had the same findings: re-running it would burn the heal budget on identical containers.
 */
export function noteHealNoChange(db: Db, itemId: number, fp: string | null): boolean {
  const a = getAttempts(db, itemId, 'heal_no_change');
  if (fp !== null && a.lastFingerprint === fp) return false;
  setAttempts(db, itemId, 'heal_no_change', a.count + 1, fp);
  return true;
}

export const chargeRateLimitRequeue = (db: Db, itemId: number): boolean =>
  chargeCounter(db, itemId, 'rate_limit', RATE_LIMIT_REQUEUE_MAX);

/** Undoes a charge: -1 (floor 0) on each key of the comma-separated `chargedKey`. */
export function refundCharge(db: Db, itemId: number, chargedKey: string | null): void {
  if (!chargedKey) return;
  for (const key of chargedKey.split(',') as AttemptKey[]) {
    const a = getAttempts(db, itemId, key);
    setAttempts(db, itemId, key, Math.max(0, a.count - 1), a.lastFingerprint);
  }
}

/**
 * Lost drops in a row whose charge is given back. A run that always kills its stick is charged
 * from the next one on, so it still parks on its limit.
 */
export const MAX_LOST_REFUNDS = 5;

type LostRow = { itemId: number | null; chargedKey: string | null; lostRefund: number };

const lostRow = (db: Db, dropId: string): LostRow | undefined =>
  db
    .prepare(
      `SELECT work_item_id AS itemId, charged_key AS chargedKey, lost_refund AS lostRefund
       FROM drops WHERE id = ?`,
    )
    .get(dropId) as LostRow | undefined;

/** `drops.lost_refund` of a drop whose charge the kill switch gave back (`engageKill`). */
export const KILL_REFUNDED = 3;

export const markLostRefund = (
  db: Db,
  dropId: string,
  value: 1 | 2 | typeof KILL_REFUNDED,
): void => {
  db.prepare('UPDATE drops SET lost_refund = ? WHERE id = ?').run(value, dropId);
};

/**
 * A work item's drop just went `lost` (its stick stopped answering): its charge is given back, in
 * the transaction that marked it, once per drop and for at most MAX_LOST_REFUNDS in a row (the
 * `lost` attempts, cleared when a drop of the item ends any other way). True when refunded.
 */
export function refundLost(db: Db, dropId: string): boolean {
  const d = lostRow(db, dropId);
  if (!d || d.itemId === null || !d.chargedKey || d.lostRefund !== 0) return false;
  const streak = getAttempts(db, d.itemId, 'lost');
  if (streak.count >= MAX_LOST_REFUNDS) return false;
  refundCharge(db, d.itemId, d.chargedKey);
  setAttempts(db, d.itemId, 'lost', streak.count + 1, streak.lastFingerprint);
  markLostRefund(db, dropId, 1);
  return true;
}

/**
 * A lost drop that was refunded and is now salvaged: its result is applied, so its charge is put
 * back (+1 on each key), and it costs what any run costs. Atomic on its own.
 */
export function rechargeSalvaged(db: Db, dropId: string): void {
  // Its own transaction (nested as a savepoint when called in one), so the bumps and the mark
  // commit together and a retry never charges twice.
  db.transaction(() => {
    const d = lostRow(db, dropId);
    if (!d || d.lostRefund !== 1) return;
    if (d.itemId !== null && d.chargedKey) {
      for (const key of d.chargedKey.split(',') as AttemptKey[]) bump(db, d.itemId, key);
    }
    markLostRefund(db, dropId, 2);
  })();
}
