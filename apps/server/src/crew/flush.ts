import { hasOpenBriefing, raiseBriefing, withdrawBriefing } from '../briefings.js';
import type { DropZoneConfig } from '../config.js';
import type { Db } from '../db/open.js';
import { ACTIVE_STATES_SQL, getOutbox, getZoneMode, isKilled } from '../db/repo.js';
import {
  type CreateIssuePayload,
  crewBodySha,
  type ForgePair,
  liveCrewBody,
  type OpResult,
  opKeys,
  recordFiledNumber,
  runOp,
  runOpIf,
  type SetLabelsPayload,
  sanitizeCrewText,
  type UpdateIssuePayload,
} from '../outbox.js';
import {
  type CrewIssue,
  type CrewIssuePatch,
  type CrewIssueState,
  commandRejection,
  getCrewIssue,
  getCrewIssueByKey,
  INTAKE_SOURCE,
  listCrewIssues,
  MAX_REPLACEMENTS,
  OPEN_STATES,
  parseAfter,
  setCrewIssue,
} from './store.js';

/** Re-exported where crew code has always found them; defined beside the outbox's own reads. */
export { crewBodySha, liveCrewBody } from '../outbox.js';

/** The briefing subject for a crew issue. */
export const subjectOf = (row: Pick<CrewIssue, 'id'>): string => `issue:${row.id}`;

export const PROMOTE_OPTIONS = [
  { id: 'promote', label: 'Promote', effect: 'promote_issue' as const },
  { id: 'reject', label: 'Reject', effect: 'reject_issue' as const },
];

export const PENDING: CrewIssueState[] = [
  'filing',
  'promote_held',
  'promoting',
  'revising',
  'rejecting',
];

type Step = { result: OpResult; done: CrewIssuePatch };

/** The waiting reason of a promotion held for an in-flight issue it does not name (#843). */
export const OBJECTIVE_IN_FLIGHT = 'waiting: another issue of the objective is in flight';

/** The waiting reason of a promotion held until a crew issue it names in `after` merges. */
export const waitsFor = (key: string, number: number | null): string =>
  `waiting: after ${key}${number === null ? '' : ` (#${number})`}, not merged yet`;

/** Whether a crew issue's work is merged: its work item is done as merged. Nothing else counts. */
const MERGED_SQL = `EXISTS (SELECT 1 FROM work_items w
  WHERE w.drop_zone_id = c.zone_id AND w.issue_number = c.number
    AND w.state = 'done' AND w.reason = 'merged')`;

/** Whether a crew issue's work item is parked (#1041): it changes nothing on the base branch. */
const PARKED_SQL = `EXISTS (SELECT 1 FROM work_items w
  WHERE w.drop_zone_id = c.zone_id AND w.issue_number = c.number AND w.state = 'parked')`;

/**
 * The other crew issues of `row`'s objective in flight, each holding one of its slots: promoted
 * and not merged, or promoting with its label swap already recorded in the outbox (the claim
 * `promote` takes in the transaction that checks the limit, so two passes never both take one).
 * One whose work item is parked is not in flight (#1041): it races no other change, so it holds
 * neither an `after`-less promotion nor a `maxConcurrentImplement` slot. Retried, it counts again.
 */
function inFlight(db: Db, row: CrewIssue): { after: string[] | null }[] {
  const rows = db
    .prepare(
      `SELECT c.after_json AS afterJson FROM crew_issues c
         WHERE c.zone_id = ? AND c.objective = ? AND c.id <> ?
           AND (c.state = 'promoted' OR (c.state = 'promoting' AND EXISTS (
             SELECT 1 FROM outbox o WHERE o.op_key = 'labels:' || c.id || ':promote'
               AND o.state <> 'failed')))
           AND NOT ${MERGED_SQL} AND NOT ${PARKED_SQL}`,
    )
    .all(row.zoneId, row.objective, row.id) as { afterJson: string | null }[];
  return rows.map((r) => ({ after: parseAfter(r.afterJson) }));
}

/** The options of a briefing on a promotion whose `after` target will never merge (#956). */
export const DEAD_AFTER_OPTIONS = [
  { id: 'promote', label: 'Promote anyway', effect: 'promote_issue' as const },
  { id: 'reject', label: 'Reject', effect: 'reject_issue' as const },
];

/** The `source_ref` of the briefing raised for a dead `after` target: once per target. */
const deadAfterRef = (key: string): string => `after:${key}`;

/** The `source_ref` of the briefing raised for a loop of waits, by the key it leaves by (#1076). */
const LOOP_PREFIX = 'loop:';
const loopRef = (key: string): string => `${LOOP_PREFIX}${key}`;

/** Why an `after` target will never merge, with no replacement to wait for instead. */
type DeadReason =
  | 'rejected with no replacement'
  | 'failed with no replacement'
  | 'closed without merging';

/** An `after` target that will never merge (#956): the issue at the end of its chain. */
export type DeadAfter = { key: string; number: number | null; reason: DeadReason };

type AfterTarget = { chain: string[] } & (
  | { kind: 'merged' }
  | { kind: 'waits'; key: string; number: number | null }
  /** Rejected by a refute, and the crew lead has not yet had its chance to replace it (#1016). */
  | { kind: 'replaceable'; key: string; number: number | null }
  | ({ kind: 'dead' } & DeadAfter)
);

/**
 * Whether the crew lead has had its chance to replace an issue rejected at `rejectedAt` (#1016):
 * a crew-lead drop of the zone created after the rejection has finished, so its result (and any
 * replacement it filed) has been applied.
 */
function leadHadChance(db: Db, zoneId: string, rejectedAt: string): boolean {
  return (
    db
      .prepare(
        `SELECT 1 FROM drops WHERE drop_zone_id = ? AND role = 'crew-lead' AND created_at > ?
           AND state NOT IN (${ACTIVE_STATES_SQL}) LIMIT 1`,
      )
      .get(zoneId, rejectedAt) !== undefined
  );
}

/**
 * Where an `after` key stands: merged when it, or an issue of its replacement chain (followed
 * forward through `replaces`, at most `MAX_REPLACEMENTS` steps), has merged; else it waits on the
 * newest issue of the chain, which is dead when rejected or failed, or closed on the forge unmerged.
 * A refute-rejected end the lead could still replace (not rejected by Command, chain not full) is
 * `replaceable`, not dead, until a crew-lead drop created after the rejection has finished (#1016).
 * `chain` lists the keys walked, the `after` key first.
 */
function afterTarget(db: Db, zoneId: string, key: string): AfterTarget {
  const read = db.prepare(
    `SELECT c.id, c.key, c.number, c.state, c.replaces, c.updated_at AS updatedAt,
       ${MERGED_SQL} AS merged,
       EXISTS (SELECT 1 FROM work_items w WHERE w.drop_zone_id = c.zone_id
         AND w.issue_number = c.number AND w.state = 'done') AS done
     FROM crew_issues c WHERE c.zone_id = ? AND c.key = ?`,
  );
  const next = db.prepare(
    'SELECT key FROM crew_issues WHERE zone_id = ? AND replaces = ? ORDER BY id LIMIT 1',
  );
  type Row = {
    id: number;
    key: string;
    number: number | null;
    state: string;
    replaces: string | null;
    updatedAt: string;
    merged: number;
    done: number;
  };
  const chain = [key];
  const first = read.get(zoneId, key) as Row | undefined;
  if (!first) return { kind: 'waits', key, number: null, chain };
  let at: Row = first;
  for (let steps = 0; ; steps++) {
    if (at.merged === 1) return { kind: 'merged', chain };
    if (steps >= MAX_REPLACEMENTS) break;
    const by = next.get(zoneId, at.key) as { key: string } | undefined;
    const replacement = by && (read.get(zoneId, by.key) as Row | undefined);
    if (!replacement) break;
    at = replacement;
    chain.push(at.key);
  }
  const dead: DeadReason | null =
    at.state === 'rejected'
      ? 'rejected with no replacement'
      : at.state === 'failed'
        ? 'failed with no replacement'
        : at.done === 1
          ? 'closed without merging'
          : null;
  if (dead === null) return { kind: 'waits', key: at.key, number: at.number, chain };
  if (
    at.state === 'rejected' &&
    replaceable(db, zoneId, at) &&
    !leadHadChance(db, zoneId, at.updatedAt)
  ) {
    return { kind: 'replaceable', key: at.key, number: at.number, chain };
  }
  return { kind: 'dead', key: at.key, number: at.number, reason: dead, chain };
}

/**
 * Whether a rejected crew issue could still be replaced by the lead, as `replacementRefusal`
 * judges it: not rejected by Command, and fewer than `MAX_REPLACEMENTS` replacements behind it.
 */
function replaceable(
  db: Db,
  zoneId: string,
  issue: { id: number; replaces: string | null },
): boolean {
  if (commandRejection(db, { id: issue.id, zoneId })) return false;
  const back = db.prepare('SELECT replaces FROM crew_issues WHERE zone_id = ? AND key = ?');
  let behind = 0;
  for (let r = issue.replaces; r != null && behind <= MAX_REPLACEMENTS; ) {
    behind++;
    r = (back.get(zoneId, r) as { replaces: string | null } | undefined)?.replaces ?? null;
  }
  return behind < MAX_REPLACEMENTS;
}

/**
 * Whether Command ruled Promote anyway on a dead-target briefing raised for any key of an `after`
 * key's replacement chain (#956, #1016), or on a loop briefing raised for one (#1076): the ruling
 * waives the whole chain, so one ruled on A still holds once B replaces A.
 */
function deadAfterWaived(db: Db, row: CrewIssue, chain: string[]): boolean {
  const waived = db.prepare(
    `SELECT 1 FROM rulings r JOIN briefings b ON b.id = r.briefing_id
       WHERE b.zone_id = ? AND b.subject = ? AND b.source_ref IN (?, ?)
         AND r.choice_effect = 'promote_issue' AND r.applied_at IS NOT NULL LIMIT 1`,
  );
  return chain.some(
    (k) => waived.get(row.zoneId, subjectOf(row), deadAfterRef(k), loopRef(k)) !== undefined,
  );
}

/**
 * A crew issue not yet in the database, counted as the newest issue of the chain it replaces
 * (#1076): how a filing is checked for a loop before it is stored.
 */
export type NewInChain = { key: string; replaces: string };

/** An issue the loop walk starts from: its key and `after`, and its row once stored. */
type WaitNode = { key: string; after: readonly string[] | null; row?: CrewIssue };

/** A loop of waits (#1076): `via` is the start's `after` key it leaves by, `path` the keys in order. */
export type WaitLoop = { via: string; path: string[] };

/**
 * The keys `node` waits on (#1076): for each of its `after` keys, the newest issue of the key's
 * replacement chain as `afterTarget` resolves it, with `fresh` counted as the newest of the chain
 * it replaces. A merged target is not waited on, nor one whose chain Command waived for it.
 */
function waitsOn(
  db: Db,
  zoneId: string,
  node: WaitNode,
  fresh: NewInChain | undefined,
): { via: string; to: string }[] {
  const out: { via: string; to: string }[] = [];
  for (const via of node.after ?? []) {
    const t = afterTarget(db, zoneId, via);
    if (t.kind === 'merged') continue;
    if (node.row && deadAfterWaived(db, node.row, t.chain)) continue;
    out.push({ via, to: fresh && t.key === fresh.replaces ? fresh.key : t.key });
  }
  return out;
}

/**
 * A path along the waits that leads from `start` back to it (#1076), or null. Only an open crew
 * issue waits (a promoted, rejected or failed one holds nothing). Each issue is visited once, so
 * the walk always ends.
 */
export function waitLoop(
  db: Db,
  zoneId: string,
  start: WaitNode,
  fresh?: NewInChain,
): WaitLoop | null {
  const seen = new Set<string>([start.key]);
  const nodeOf = (key: string): WaitNode | null => {
    const row = getCrewIssueByKey(db, zoneId, key);
    return row && (OPEN_STATES as readonly string[]).includes(row.state)
      ? { key, after: row.after, row }
      : null;
  };
  const back = (key: string): string[] | null => {
    if (key === start.key) return [];
    if (seen.has(key)) return null;
    seen.add(key);
    const node = nodeOf(key);
    if (!node) return null;
    for (const { to } of waitsOn(db, zoneId, node, fresh)) {
      const rest = back(to);
      if (rest) return [key, ...rest];
    }
    return null;
  };
  for (const { via, to } of waitsOn(db, zoneId, start, fresh)) {
    const rest = back(to);
    if (rest) return { via, path: [start.key, ...rest] };
  }
  return null;
}

/** The waiting reason of a promotion held by an `after` target that will never merge (#956). */
export const waitsOnDead = (d: DeadAfter): string =>
  `waiting: after ${d.key}${d.number === null ? '' : ` (#${d.number})`}, ${d.reason}`;

/** The waiting reason of a promotion held by a rejected target the lead may still replace. */
export const waitsOnReplacement = (key: string, number: number | null): string =>
  `waiting: after ${key}${number === null ? '' : ` (#${number})`}, rejected; the crew lead may replace it`;

/**
 * Why `row`'s `after` holds it, or null when every target has merged (or Command waived a dead
 * one's chain): the first target still to merge, with `dead` set when it never will.
 */
function afterWait(
  db: Db,
  row: CrewIssue,
): { reason: string; dead?: DeadAfter; on?: { key: string; number: number | null } } | null {
  for (const key of row.after ?? []) {
    const t = afterTarget(db, row.zoneId, key);
    if (t.kind === 'merged') continue;
    if (deadAfterWaived(db, row, t.chain)) continue;
    if (t.kind === 'waits') {
      return { reason: waitsFor(t.key, t.number), on: { key: t.key, number: t.number } };
    }
    if (t.kind === 'replaceable') return { reason: waitsOnReplacement(t.key, t.number) };
    const dead: DeadAfter = { key: t.key, number: t.number, reason: t.reason };
    return { reason: waitsOnDead(dead), dead };
  }
  return null;
}

/**
 * Withdraws `row`'s open dead-target briefing once its target is no longer dead (#1016): a
 * replacement was filed, or it merged. A target that reads `replaceable` (the lead's chance to
 * replace it is still to come, or its rejection time moved) keeps the briefing open (#1048): if
 * the lead files a replacement it is withdrawn then, and if not the target is dead again and the
 * briefing still stands. Only a briefing whose `source_ref` is `after:<key>`; one that overwrote
 * it carries another ref and stays open.
 */
function withdrawStaleDeadAfter(db: Db, zoneId: string, row: CrewIssue, now: Date): boolean {
  const open = db
    .prepare(
      `SELECT id, source_ref AS ref FROM briefings
         WHERE zone_id = ? AND subject = ? AND state = 'open' AND source_ref LIKE 'after:%'`,
    )
    .get(zoneId, subjectOf(row)) as { id: number; ref: string } | undefined;
  if (!open) return false;
  const key = open.ref.slice('after:'.length);
  const kind = afterTarget(db, zoneId, key).kind;
  if (kind === 'dead' || kind === 'replaceable') return false;
  db.prepare(
    `UPDATE briefings SET state = 'withdrawn', updated_at = ?
       WHERE id = ? AND state = 'open' AND source_ref = ?`,
  ).run(now.toISOString(), open.id, open.ref);
  return true;
}

/**
 * Why `row`'s promotion waits (#843), or null when it may go now. Without `after` it waits while
 * any other issue of its objective is in flight, so its issues land one at a time as before. With
 * `after` it waits until every issue it names has merged, or the newest issue of its replacement
 * chain has (#956); a target that never will (rejected, failed or closed, with no replacement)
 * holds it until Command rules Promote anyway on its briefing (a refute-rejected one the lead could
 * still replace holds it unbriefed until the lead has had its chance, #1016). It also waits while its objective
 * has `maxConcurrentImplement` issues in flight, and while an in-flight issue has no `after`,
 * which still lands alone.
 */
export function promotionWait(
  db: Db,
  zone: Pick<DropZoneConfig, 'maxConcurrentImplement'>,
  row: CrewIssue,
): string | null {
  return promotionHold(db, zone, row)?.reason ?? null;
}

/**
 * `promotionWait` with what holds it: `on` is the `after` target it waits to merge (its newest
 * replacement), absent when the wait is not on one such target (#1041).
 */
export type PromotionHold = { reason: string; on?: { key: string; number: number | null } };

/** `promotionWait`'s reason, and the `after` target it waits on, if any (#1041). */
export function promotionHold(
  db: Db,
  zone: Pick<DropZoneConfig, 'maxConcurrentImplement'>,
  row: CrewIssue,
): PromotionHold | null {
  const flying = inFlight(db, row);
  if (row.after === null) return flying.length > 0 ? { reason: OBJECTIVE_IN_FLIGHT } : null;
  const held = afterWait(db, row);
  if (held) return held.on ? { reason: held.reason, on: held.on } : { reason: held.reason };
  if (flying.length >= (zone.maxConcurrentImplement ?? 1)) return { reason: OBJECTIVE_IN_FLIGHT };
  if (flying.some((f) => f.after === null)) return { reason: OBJECTIVE_IN_FLIGHT };
  return null;
}

/**
 * Whether `row` has a briefing open, or one raised under `ref` that was not withdrawn: a ruled one
 * is never raised again, and a withdrawn one may be (#1048).
 */
function briefedFor(db: Db, zoneId: string, row: CrewIssue, ref: string): boolean {
  return (
    db
      .prepare(
        `SELECT 1 FROM briefings WHERE zone_id = ? AND subject = ?
           AND (state = 'open' OR (source_ref = ? AND state <> 'withdrawn')) LIMIT 1`,
      )
      .get(zoneId, subjectOf(row), ref) !== undefined
  );
}

/** `#12`, or the key of an issue not filed yet. */
const issueName = (db: Db, zoneId: string, key: string): string => {
  const n = getCrewIssueByKey(db, zoneId, key)?.number;
  return n == null ? key : `#${n}`;
};

/**
 * Puts a loop of waits to Command (#1076): issues that wait for each other are never promoted, so
 * the oldest of the loop waiting to be promoted (`row`, promoting, the lowest id among the loop's
 * promoting issues) gets the dead-target options. Promote anyway waives the chain it leaves the
 * loop by, so it is promoted and the others follow as each one merges; Reject closes it, and those
 * that waited for it follow the dead-target rules. Once per loop and target, as `briefDeadAfter`.
 */
function briefLoop(db: Db, zone: DropZoneConfig, row: CrewIssue, now: Date): boolean {
  const loop = waitLoop(db, zone.id, { key: row.key, after: row.after, row });
  if (!loop) return false;
  const promoting = loop.path
    .slice(1)
    .map((k) => getCrewIssueByKey(db, zone.id, k))
    .filter((r) => r?.state === 'promoting');
  if (promoting.some((r) => r !== undefined && r.id < row.id)) return false;
  const ref = loopRef(loop.via);
  if (briefedFor(db, zone.id, row, ref)) return false;
  const names = loop.path.map((k) => issueName(db, zone.id, k)).join(', ');
  const self = issueName(db, zone.id, row.key);
  const target = afterTarget(db, zone.id, loop.via);
  const on =
    target.kind === 'merged' ? loop.via : `${loop.via} (${issueName(db, zone.id, target.key)})`;
  raiseBriefing(
    db,
    {
      zoneId: zone.id,
      kind: 'promote',
      subject: subjectOf(row),
      decision: `Crew issues ${names} wait for each other, so none of them will ever be promoted. Promote crew issue ${self} anyway, or reject it?`,
      why: `Crew issue ${self} waits for after ${on}, and the waits lead back to it: each issue holds a crew slot and none can start. Promote anyway if its work stands without the others; they then follow as each one merges. Reject closes it and frees its slot.`,
      options: DEAD_AFTER_OPTIONS,
      onHold: `Crew issues ${names}`,
      source: 'server',
      sourceRef: ref,
    },
    now,
  );
  return true;
}

/**
 * Withdraws each open loop briefing (#1076) once its loop is gone: its issue no longer waits to be
 * promoted, or the key it was raised for no longer leads back to it.
 */
function withdrawStaleLoops(db: Db, zoneId: string, now: Date): number {
  const open = db
    .prepare(
      `SELECT id, subject, source_ref AS ref FROM briefings
         WHERE zone_id = ? AND state = 'open' AND substr(source_ref, 1, ?) = ?
           AND subject LIKE 'issue:%'`,
    )
    .all(zoneId, LOOP_PREFIX.length, LOOP_PREFIX) as { id: number; subject: string; ref: string }[];
  let n = 0;
  for (const b of open) {
    const row = getCrewIssue(db, Number(b.subject.slice('issue:'.length)));
    const via = b.ref.slice(LOOP_PREFIX.length);
    const stands =
      row !== undefined &&
      row.zoneId === zoneId &&
      row.state === 'promoting' &&
      waitLoop(db, zoneId, { key: row.key, after: [via], row }) !== null;
    if (stands) continue;
    db.prepare(
      `UPDATE briefings SET state = 'withdrawn', updated_at = ?
         WHERE id = ? AND state = 'open' AND source_ref = ?`,
    ).run(now.toISOString(), b.id, b.ref);
    n++;
  }
  return n;
}

/**
 * Puts a promotion held by a dead `after` target to Command (#956): Promote anyway, or Reject
 * (which closes it and frees its slot). Once per target: never while a briefing on the issue is
 * open, and never again once one raised for that target was ruled. One that was withdrawn, not
 * ruled, does not count (#1048): the target is dead again, so it is put to Command again.
 */
function briefDeadAfter(
  db: Db,
  zone: DropZoneConfig,
  row: CrewIssue,
  dead: DeadAfter,
  now: Date,
): boolean {
  const ref = deadAfterRef(dead.key);
  if (briefedFor(db, zone.id, row, ref)) return false;
  const target = `${dead.key}${dead.number === null ? '' : ` (#${dead.number})`}`;
  raiseBriefing(
    db,
    {
      zoneId: zone.id,
      kind: 'promote',
      subject: subjectOf(row),
      decision: `Crew issue #${row.number} waits for after ${target}, which was ${dead.reason}. Promote it anyway, or reject it?`,
      why: 'The issue names this one in its after list, and it will never merge, so the promotion would wait forever and hold a crew slot. Promote anyway if the work stands without it; Reject closes the issue and frees its slot.',
      options: DEAD_AFTER_OPTIONS,
      onHold: `Crew issue #${row.number}`,
      source: 'server',
      sourceRef: ref,
    },
    now,
  );
  return true;
}

async function file(
  db: Db,
  forges: ForgePair,
  zone: DropZoneConfig,
  row: CrewIssue,
  secrets: string[],
  now: Date,
): Promise<Step> {
  const title = sanitizeCrewText(row.title, secrets);
  const body = sanitizeCrewText(row.body, secrets);
  const bodySha = crewBodySha(body);
  if (row.bodySha !== bodySha) setCrewIssue(db, row.id, { bodySha }, now);
  const payload: CreateIssuePayload = {
    title,
    body,
    labels: [zone.crew.stagedLabel, ...(row.priority ? [row.priority] : [])],
    since: row.createdAt,
  };
  const result = await runOp(
    db,
    forges,
    {
      kind: 'create_issue',
      opKey: opKeys.issue(zone.id, row.objective, row.key),
      zoneId: zone.id,
      itemId: null,
      payload,
    },
    now,
  );
  const number = (result.result as { number?: number } | undefined)?.number;
  return {
    result,
    done: { state: 'staged', ...(number !== undefined ? { number } : {}) },
  };
}

/** `null` when the promotion must wait (or go back to staged) instead of writing labels. */
async function promote(
  db: Db,
  forges: ForgePair,
  zone: DropZoneConfig,
  row: CrewIssue,
  now: Date,
  /** Called when the promotion waits, with the dead `after` target that holds it, if any (#956). */
  onWait: (dead: DeadAfter | undefined) => void = () => {},
): Promise<Step | 'wait' | 'changed' | 'closed'> {
  if (row.number === null) return 'wait';
  // A label swap already recorded has its slot: it goes on without the check.
  const claimed = getOutbox(db, opKeys.promote(row.id)) !== undefined;
  // Read before the wait (#956): an issue closed on the forge while it waits is noticed, not held.
  const live = await forges.author.getIssue(row.number);
  if (!live) return 'wait';
  // Closed on the forge since Command ruled: a label swap would "promote" an issue no sync lists.
  if (live.state === 'closed') return 'closed';
  if (!claimed && promotionWait(db, zone, row) !== null) {
    onWait(row.after === null ? undefined : afterWait(db, row)?.dead);
    return 'wait';
  }
  // A body edited on the forge since it was staged is not what Command approved.
  if (row.bodySha === null || crewBodySha(liveCrewBody(live.body)) !== row.bodySha) {
    return 'changed';
  }
  const payload: SetLabelsPayload = {
    number: row.number,
    add: [zone.readyLabel],
    remove: [zone.crew.stagedLabel],
  };
  // The limit is checked again in the transaction that records the write (D3): another pass may
  // have taken the last slot while this one read the forge. A filing's record moved to a kept
  // duplicate meanwhile (#987) waits too, so the swap is never written on the closed issue.
  const result = await runOpIf(
    db,
    forges,
    {
      kind: 'set_labels',
      opKey: opKeys.promote(row.id),
      zoneId: zone.id,
      itemId: null,
      payload,
    },
    now,
    () => getCrewIssue(db, row.id)?.number === row.number && promotionWait(db, zone, row) === null,
  );
  if (result === null) return 'wait';
  return { result, done: { state: 'promoted' } };
}

async function revise(
  db: Db,
  forges: ForgePair,
  zone: DropZoneConfig,
  row: CrewIssue,
  secrets: string[],
  now: Date,
): Promise<Step | 'wait'> {
  if (row.number === null) return 'wait';
  const title = sanitizeCrewText(row.title, secrets);
  const body = sanitizeCrewText(row.body, secrets);
  const bodySha = crewBodySha(body);
  const payload: UpdateIssuePayload = { number: row.number, title, body };
  const result = await runOp(
    db,
    forges,
    {
      kind: 'update_issue',
      opKey: opKeys.update(row.id, bodySha.slice(0, 12)),
      zoneId: zone.id,
      itemId: null,
      payload,
    },
    now,
  );
  return { result, done: { state: 'staged', bodySha } };
}

async function reject(
  db: Db,
  forges: ForgePair,
  zone: DropZoneConfig,
  row: CrewIssue,
  now: Date,
): Promise<Step | 'wait'> {
  if (row.number === null) return 'wait';
  const payload: UpdateIssuePayload = { number: row.number, state: 'closed' };
  const result = await runOp(
    db,
    forges,
    {
      kind: 'update_issue',
      opKey: opKeys.close(row.id),
      zoneId: zone.id,
      itemId: null,
      payload,
    },
    now,
  );
  return { result, done: { state: 'rejected' } };
}

/** Whether Command rejected the issue by a ruling that has been applied (not a refute verdict). */
const rejectedByCommand = (db: Db, row: CrewIssue): boolean =>
  commandRejection(db, row)?.applied === true;

/**
 * Moves crew issues along by their forge writes, all through the outbox as the author identity.
 * Only in an active zone with the kill switch off; returns how many issues changed state. With the
 * zone's crew disabled nothing is promoted (a refute hold neither starts nor ends), revised or
 * closed by the crew, and crew drops' filings wait until it is enabled again. Two writes go ahead:
 * an assistant's (MCP) filing, which lands staged and starts nothing without a Promote ruling, and
 * the close of an issue Command rejected by ruling (its brake); a `rejecting` row from a refute
 * verdict waits like the rest.
 */
export async function flushCrewOps(
  db: Db,
  forges: ForgePair,
  zone: DropZoneConfig,
  secrets: string[],
  now: Date,
  /** How long a held refute promotion waits once an active pass has seen it (one poll). */
  holdMs = 60_000,
): Promise<number> {
  if (isKilled(db) || getZoneMode(db, zone.id, zone.mode) !== 'active') return 0;
  const crewOn = zone.crew?.enabled === true;
  let moved = withdrawStaleLoops(db, zone.id, now);
  for (const row of listCrewIssues(db, zone.id, PENDING)) {
    // An intake row is Command's issue, filed ready by its own route: never a staged crew filing.
    if (row.source === INTAKE_SOURCE) continue;
    // An assistant's (MCP) proposal is filed staged with the crew off: it starts nothing until
    // Command promotes it, and promotion still waits for the crew.
    // Its server-briefed promotion goes ahead too, once Command has ruled Promote.
    const mcpOwn = row.source === 'mcp' && (row.state === 'filing' || row.state === 'promoting');
    if (!crewOn && !mcpOwn) {
      // No forge write, but a create that already resolved gives the row its number, so intake
      // knows the issue as crew.
      if (row.state === 'filing' && row.number === null) {
        const op = getOutbox(db, opKeys.issue(zone.id, row.objective, row.key));
        if (op?.state === 'done' && op.resultJson != null) {
          recordFiledNumber(db, op.opKey, JSON.parse(op.resultJson), now);
        }
      }
      if (row.state !== 'rejecting' || !rejectedByCommand(db, row)) continue;
    }
    let step: Step | 'wait' | 'changed' | 'closed';
    const onWait = (dead: DeadAfter | undefined): void => {
      if (withdrawStaleDeadAfter(db, zone.id, row, now)) moved++;
      if (dead && briefDeadAfter(db, zone, row, dead, now)) moved++;
      else if (!dead && row.after !== null && briefLoop(db, zone, row, now)) moved++;
    };
    try {
      switch (row.state) {
        case 'filing':
          step = await file(db, forges, zone, row, secrets, now);
          break;
        case 'promote_held':
          // The hold starts at the first active flush that sees it, so a pause, kill or restart
          // never lets the promotion through without Command getting one active pass.
          if (row.holdUntil === null) {
            const holdUntil = new Date(now.getTime() + holdMs).toISOString();
            setCrewIssue(db, row.id, { holdUntil }, now);
            continue;
          }
          if (now.getTime() < Date.parse(row.holdUntil)) continue;
          // Held with a Reject option: it goes ahead only while that briefing is still unanswered.
          if (!hasOpenBriefing(db, zone.id, subjectOf(row))) continue;
          // The veto window has passed: the notice closes with it, even if the promotion now
          // waits on an earlier issue of the objective (#449).
          db.transaction(() => {
            setCrewIssue(db, row.id, { state: 'promoting' }, now);
            withdrawBriefing(db, zone.id, subjectOf(row), now);
          })();
          moved++;
          step = await promote(db, forges, zone, { ...row, state: 'promoting' }, now, onWait);
          break;
        case 'promoting':
          step = await promote(db, forges, zone, row, now, onWait);
          break;
        case 'revising':
          step = await revise(db, forges, zone, row, secrets, now);
          break;
        case 'rejecting':
          step = await reject(db, forges, zone, row, now);
          break;
        default:
          continue;
      }
    } catch {
      continue; // a forge read failed: tried again next pass
    }
    if (step === 'wait') continue;
    if (step === 'closed') {
      // Left unpromoted, and Command is told why; a fresh ruling decides (reopen, or reject).
      setCrewIssue(db, row.id, { state: 'staged' }, now);
      raiseBriefing(
        db,
        {
          zoneId: zone.id,
          kind: 'promote',
          subject: subjectOf(row),
          decision: `Crew issue #${row.number} was closed on GitHub, so it was not promoted. Reopen it and promote it, or reject it?`,
          why: 'The issue was closed on the forge after it was staged. Promoting a closed issue would start nothing: reopen it on GitHub first if the work is still wanted.',
          options: PROMOTE_OPTIONS,
          onHold: `Crew issue #${row.number}`,
          source: 'server',
          ...(row.bodySha ? { sourceRef: row.bodySha } : {}),
        },
        now,
      );
      moved++;
      continue;
    }
    if (step === 'changed') {
      setCrewIssue(db, row.id, { state: 'staged' }, now);
      raiseBriefing(
        db,
        {
          zoneId: zone.id,
          kind: 'promote',
          subject: subjectOf(row),
          decision: `Crew issue #${row.number} was edited on the forge. Re-stage it as it now reads, or reject it?`,
          why: 'The issue body changed on the forge after it was staged, so it is not the text that was proposed. Re-stage takes the edited text and has a refute judge it before any promotion.',
          options: [
            { id: 'restage', label: 'Re-stage', effect: 'restage_issue' },
            { id: 'reject', label: 'Reject', effect: 'reject_issue' },
          ],
          onHold: `Crew issue #${row.number}`,
          source: 'server',
        },
        now,
      );
      moved++;
      continue;
    }
    // A ruling applied while the write was in flight (a Reject during a promotion) wins: the
    // step's outcome is recorded only if the issue is still where this step found it.
    const current = getCrewIssue(db, row.id)?.state;
    const expected = row.state === 'promote_held' ? 'promoting' : row.state;
    if (current !== expected) continue;
    if (step.result.state === 'done') {
      setCrewIssue(db, row.id, step.done, now);
      if (step.done.state === 'promoted' || step.done.state === 'rejected') {
        withdrawBriefing(db, zone.id, subjectOf(row), now);
      }
      moved++;
    } else if (step.result.state === 'failed') {
      setCrewIssue(db, row.id, { state: 'failed' }, now);
      moved++;
    }
  }
  if (!crewOn) briefStagedMcpIssues(db, zone, now);
  return moved;
}

/**
 * With the crew off no refute drop judges a staged issue, so nothing would put it to Command: the
 * server raises the Promote briefing for an assistant's (MCP) staged issue itself, with the
 * refute path's options. Once per issue: an issue that has ever had a briefing is skipped, so a
 * re-flush or a restart raises no second one. With the crew on the refute owns promotion.
 */
function briefStagedMcpIssues(db: Db, zone: DropZoneConfig, now: Date): void {
  // Once per staged body: skipped while any briefing on the issue is open, or once one was raised
  // for this body. A Re-stage (a new body) earns a fresh Promote briefing.
  const briefed = db.prepare(
    `SELECT 1 FROM briefings WHERE zone_id = ? AND subject = ?
       AND (state = 'open' OR source_ref = ?) LIMIT 1`,
  );
  for (const row of listCrewIssues(db, zone.id, ['staged'])) {
    if (row.source !== 'mcp' || row.number === null || row.bodySha === null) continue;
    if (briefed.get(zone.id, subjectOf(row), row.bodySha)) continue;
    const label = `issue #${row.number}`;
    raiseBriefing(
      db,
      {
        zoneId: zone.id,
        kind: 'promote',
        subject: subjectOf(row),
        decision: `Promote ${label}?`,
        why: 'Proposed by the assistant (MCP) and filed staged. The crew is off, so no refute judged it: read the issue, then promote it to let an agent start, or reject it.',
        options: PROMOTE_OPTIONS,
        onHold: label,
        source: 'server',
        sourceRef: row.bodySha,
      },
      now,
    );
  }
}
