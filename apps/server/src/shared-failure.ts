import { createHash } from 'node:crypto';
import { raiseBriefing, withdrawBriefing } from './briefings.js';
import type { Db } from './db/open.js';
import type { CheckAnnotation, FailedCheck } from './forge/github.js';

/**
 * One CI failure shared by many open PRs (#991): the same check failing at the same places on
 * several heads. Its cause is likely on the default branch or in CI, so it is briefed once, and
 * the zone's CI heals and new implements wait on it until it clears.
 */

/** PRs that must carry one failure signature before it counts as shared. */
export const SHARED_FAILURE_MIN_PRS = 3;

/** The annotation a runner adds to every failed step: it carries nothing a heal can use. */
export const EXIT_CODE_ONLY = /^Process completed with exit code \d+\.$/;

/**
 * A failed check's signature: `<check name>|<sorted unique path:startLine list, comma-joined>`,
 * from its failure annotations less the runner's exit-code lines. null when none is left.
 */
export function failureSignature(
  check: FailedCheck,
  annotations: readonly CheckAnnotation[],
): string | null {
  const locations = [
    ...new Set(
      annotations
        .filter((a) => !EXIT_CODE_ONLY.test(a.message))
        .map((a) => `${a.path}:${a.startLine}`),
    ),
  ].sort();
  return locations.length === 0 ? null : `${check.name}|${locations.join(',')}`;
}

export type SharedFailureItem = {
  itemId: number;
  prNumber: number;
  headSha: string;
  signatures: string[];
};

export type SharedFailure = {
  signature: string;
  check: string;
  locations: string[];
  prNumbers: number[];
};

/** A signature's check and locations (the check name is everything before the last `|`). */
function parseSignature(signature: string): { check: string; locations: string[] } {
  const bar = signature.lastIndexOf('|');
  return {
    check: signature.slice(0, bar),
    locations: signature.slice(bar + 1).split(','),
  };
}

/**
 * The signatures seen on at least `min` distinct PR numbers, sorted by signature, each with its
 * PR numbers ascending.
 */
export function sharedFailures(
  items: readonly SharedFailureItem[],
  min = SHARED_FAILURE_MIN_PRS,
): SharedFailure[] {
  const prs = new Map<string, Set<number>>();
  for (const i of items) {
    for (const s of i.signatures) {
      const set = prs.get(s) ?? new Set<number>();
      set.add(i.prNumber);
      prs.set(s, set);
    }
  }
  return [...prs]
    .filter(([, set]) => set.size >= min)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([signature, set]) => ({
      signature,
      ...parseSignature(signature),
      prNumbers: [...set].sort((a, b) => a - b),
    }));
}

const REASON_PREFIX = 'waiting: shared CI failure (';
/** The reason of an item held by a shared failure: a CI heal, or a ready item's implement. */
export const sharedFailureReason = (check: string, prs: number): string =>
  `${REASON_PREFIX}${check}) on ${prs} PRs`;
export const isSharedFailureReason = (reason: string | null): boolean =>
  reason?.startsWith(REASON_PREFIX) === true;

const SUBJECT_PREFIX = 'shared-failure:';
/** A shared failure's briefing subject: its check and the first 8 hex of its signature's sha256. */
export const sharedFailureSubject = (f: Pick<SharedFailure, 'check' | 'signature'>): string =>
  `${SUBJECT_PREFIX}${f.check}:${createHash('sha256').update(f.signature).digest('hex').slice(0, 8)}`;

const decisionText = (f: SharedFailure): string =>
  `${f.prNumbers.length} open PRs fail ${f.check} at ${f.locations.join(', ')}. The cause is likely on the default branch or in CI, not in these PRs.`;

/**
 * Raises (or refreshes) one briefing per shared failure and withdraws every open shared-failure
 * briefing of the zone no longer among them. A pass that could not read every open PR's checks
 * and annotations (`complete` false) withdraws none: absence is not proof, and withdrawing on
 * missing data would lift the holds while the shared cause is still there.
 */
export function syncSharedFailureBriefings(
  db: Db,
  zoneId: string,
  shared: readonly SharedFailure[],
  now: Date,
  complete = true,
): void {
  const keep = new Set<string>();
  for (const f of shared) {
    const subject = sharedFailureSubject(f);
    keep.add(subject);
    raiseBriefing(
      db,
      {
        zoneId,
        kind: 'shared_failure',
        subject,
        decision: decisionText(f),
        why: `PRs failing it: ${f.prNumbers.map((n) => `#${n}`).join(', ')}. Their CI heals and new implements wait until fewer than ${SHARED_FAILURE_MIN_PRS} PRs fail it.`,
        options: [{ id: 'noted', label: 'Noted', effect: 'none' }],
        recommendation: 'noted',
        onHold: 'CI heals of these PRs and new implements in this zone',
        source: 'server',
      },
      now,
    );
  }
  if (!complete) return;
  for (const subject of openSharedFailures(db, zoneId).keys()) {
    if (!keep.has(subject)) withdrawBriefing(db, zoneId, subject, now);
  }
}

/** The PR count a shared-failure briefing's decision text opens with. */
const decisionPrs = (decision: string): number =>
  Number(/^(\d+) /.exec(decision)?.[1] ?? SHARED_FAILURE_MIN_PRS);

/** The check name in a shared-failure briefing's subject. */
const subjectCheck = (subject: string): string => {
  const rest = subject.slice(SUBJECT_PREFIX.length);
  return rest.slice(0, rest.lastIndexOf(':'));
};

export type OpenSharedFailure = { check: string; prs: number };

/** The zone's open shared-failure briefings, by subject, each with its check and PR count. */
export function openSharedFailures(db: Db, zoneId: string): Map<string, OpenSharedFailure> {
  const rows = db
    .prepare(
      `SELECT subject, decision FROM briefings WHERE zone_id = ? AND kind = 'shared_failure'
         AND state = 'open'`,
    )
    .all(zoneId) as { subject: string; decision: string }[];
  return new Map(
    rows.map((r) => [r.subject, { check: subjectCheck(r.subject), prs: decisionPrs(r.decision) }]),
  );
}

/**
 * The waiting reason of the zone's first open shared-failure briefing (by subject), or null when
 * there is none: while one is open, no implement starts in the zone.
 */
export function openSharedFailureHold(db: Db, zoneId: string): string | null {
  const row = db
    .prepare(
      `SELECT subject, decision FROM briefings WHERE zone_id = ? AND kind = 'shared_failure'
         AND state = 'open' ORDER BY subject LIMIT 1`,
    )
    .get(zoneId) as { subject: string; decision: string } | undefined;
  if (!row) return null;
  return sharedFailureReason(subjectCheck(row.subject), decisionPrs(row.decision));
}
