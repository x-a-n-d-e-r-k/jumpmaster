import { createHash } from 'node:crypto';
import { isRateLimited } from './github.js';

/**
 * GitHub's REST budget per credential (issue #995), process-wide: what the last response's
 * `x-ratelimit-*` headers said, and how long a rate-limited credential waits before its zones'
 * passes run again. Keyed by `credentialKey`, a SHA-256 of the credential: never the credential.
 */

type Budget = {
  limit: number | null;
  remaining: number | null;
  resetAt: number | null;
  blockedUntil: number | null;
  skippedPasses: number;
  lastLimitedAt: number | null;
  /** When anything was last recorded for it, in epoch milliseconds. */
  seenAt: number;
};

export type BudgetRow = {
  key: string;
  limit: number | null;
  remaining: number | null;
  resetAt: string | null;
  blockedUntil: string | null;
  skippedPasses: number;
  lastLimitedAt: string | null;
};

/** A block whose reset is unknown is short, never unbounded (D2). */
export const UNKNOWN_RESET_BLOCK_MS = 60_000;

/**
 * A row nothing was recorded for in this long, and that is not blocked, is dropped: GitHub's
 * window is an hour, so it says nothing current, and a forge whose key is gone adds no line.
 */
export const STALE_BUDGET_MS = 2 * 60 * 60_000;

const budgets = new Map<string, Budget>();

/** Whether a row is unseen for `STALE_BUDGET_MS` and not blocked at `now`. */
function isStale(b: Budget, now: number): boolean {
  return now - b.seenAt > STALE_BUDGET_MS && (b.blockedUntil === null || b.blockedUntil <= now);
}

/** Drops every row unseen for `STALE_BUDGET_MS` that is not blocked at `now`. */
function pruneStale(now: number): void {
  for (const [key, b] of budgets) if (isStale(b, now)) budgets.delete(key);
}

/** The SHA-256 (hex) of a credential, or of a stable credential identity: the budget's key. */
export function credentialKey(credential: string): string {
  return createHash('sha256').update(credential, 'utf8').digest('hex');
}

function budgetOf(key: string, now: number = Date.now()): Budget {
  let b = budgets.get(key);
  if (!b) {
    pruneStale(now);
    b = {
      limit: null,
      remaining: null,
      resetAt: null,
      blockedUntil: null,
      skippedPasses: 0,
      lastLimitedAt: null,
      seenAt: now,
    };
    budgets.set(key, b);
  }
  b.seenAt = Math.max(b.seenAt, now);
  return b;
}

type Headers = Record<string, unknown> | undefined | null;

/** A header's value as a finite, non-negative number, or null. */
function num(headers: Headers, name: string): number | null {
  const v = headers?.[name];
  if (v === undefined || v === null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/** Records a GitHub response's rate-limit headers; a response without them changes nothing. */
export function noteHeaders(key: string, headers: Headers, now: Date = new Date()): void {
  const limit = num(headers, 'x-ratelimit-limit');
  const remaining = num(headers, 'x-ratelimit-remaining');
  const reset = num(headers, 'x-ratelimit-reset');
  if (limit === null && remaining === null && reset === null) return;
  const b = budgetOf(key, now.getTime());
  if (limit !== null) b.limit = limit;
  if (remaining !== null) b.remaining = remaining;
  if (reset !== null) b.resetAt = reset * 1000;
}

/**
 * Blocks the credential when `err` is a rate limit (`isRateLimited`): until `retry-after` seconds
 * from now, else `x-ratelimit-reset`, else for `UNKNOWN_RESET_BLOCK_MS`. Any other error is ignored.
 */
export function noteLimited(key: string, err: unknown, now: Date): boolean {
  if (!isRateLimited(err)) return false;
  const headers = (err as { response?: { headers?: Record<string, unknown> } }).response?.headers;
  noteHeaders(key, headers, now);
  const at = now.getTime();
  const retryAfter = num(headers, 'retry-after');
  const reset = num(headers, 'x-ratelimit-reset');
  const until =
    retryAfter !== null
      ? at + retryAfter * 1000
      : reset !== null && reset * 1000 > at
        ? reset * 1000
        : at + UNKNOWN_RESET_BLOCK_MS;
  const b = budgetOf(key, at);
  b.blockedUntil = Math.max(b.blockedUntil ?? 0, until);
  b.lastLimitedAt = at;
  return true;
}

/** When the credential may be used again, or null when it is not blocked (from that instant on). */
export function blockedUntil(key: string, now: Date): Date | null {
  const until = budgets.get(key)?.blockedUntil ?? null;
  return until !== null && until > now.getTime() ? new Date(until) : null;
}

/** Counts a zone pass skipped because the credential waits for its reset. */
export function noteSkipped(key: string): void {
  budgetOf(key).skippedPasses += 1;
}

const iso = (t: number | null) => (t === null ? null : new Date(t).toISOString());

/**
 * Every credential with anything recorded that is not stale at `now` (#1033): a row unseen for
 * `STALE_BUDGET_MS` and not blocked is left out, whether or not a new key was recorded since.
 * Each key shortened to its first 8 hex characters.
 */
export function budgetSnapshot(now: Date = new Date()): BudgetRow[] {
  const at = now.getTime();
  return [...budgets.entries()]
    .filter(([, b]) => !isStale(b, at))
    .map(([key, b]) => ({
      key: key.slice(0, 8),
      limit: b.limit,
      remaining: b.remaining,
      resetAt: iso(b.resetAt),
      blockedUntil: iso(b.blockedUntil),
      skippedPasses: b.skippedPasses,
      lastLimitedAt: iso(b.lastLimitedAt),
    }));
}

/** `HH:MM UTC` of an ISO time or a date. */
export function hhmmUtc(at: string | Date): string {
  return `${new Date(at).toISOString().slice(11, 16)} UTC`;
}

/** Forgets every credential (tests). */
export function resetBudgets(): void {
  budgets.clear();
}
