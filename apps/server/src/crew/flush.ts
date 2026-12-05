import { createHash } from 'node:crypto';
import { hasOpenBriefing, raiseBriefing, withdrawBriefing } from '../briefings.js';
import type { DropZoneConfig } from '../config.js';
import type { Db } from '../db/open.js';
import { getOutbox, getZoneMode, isKilled } from '../db/repo.js';
import {
  bodyWithoutMarker,
  type CreateIssuePayload,
  type ForgePair,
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
  INTAKE_SOURCE,
  listCrewIssues,
  MAX_REPLACEMENTS,
  parseAfter,
  setCrewIssue,
} from './store.js';

const sha256 = (s: string): string => createHash('sha256').update(s).digest('hex');

/** Line endings normalised to LF, so a forge that stores CRLF compares equal. */
const lf = (s: string): string => s.replace(/\r\n?/g, '\n');

/** The hash a promotion compares: the sanitised body as written, without its marker line. */
export const crewBodySha = (sanitised: string): string => sha256(lf(sanitised).trimEnd());

/** The live forge body as a crew issue stores it: marker line removed, LF line endings. */
export const liveCrewBody = (body: string): string => bodyWithoutMarker(lf(body));

/** The briefing subject for a crew issue. */
export const subjectOf = (row: Pick<CrewIssue, 'id'>): string => `issue:${row.id}`;

export const PROMOTE_OPTIONS = [
  { id: 'promote', label: 'Promote', effect: 'promote_issue' as const },
  { id: 'reject', label: 'Reject', effect: 'reject_issue' as const },
];

const PENDING: CrewIssueState[] = ['filing', 'promote_held', 'promoting', 'revising', 'rejecting'];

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

/**
 * The other crew issues of `row`'s objective in flight, each holding one of its slots: promoted
 * and not merged, or promoting with its label swap already recorded in the outbox (the claim
 * `promote` takes in the transaction that checks the limit, so two passes never both take one).
 */
function inFlight(db: Db, row: CrewIssue): { after: string[] | null }[] {
  const rows = db
    .prepare(
      `SELECT c.after_json AS afterJson FROM crew_issues c
         WHERE c.zone_id = ? AND c.objective = ? AND c.id <> ?
           AND (c.state = 'promoted' OR (c.state = 'promoting' AND EXISTS (
             SELECT 1 FROM outbox o WHERE o.op_key = 'labels:' || c.id || ':promote'
               AND o.state <> 'failed')))
           AND NOT ${MERGED_SQL}`,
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

/** Why an `after` target will never merge, with no replacement to wait for instead. */
type DeadReason =
  | 'rejected with no replacement'
  | 'failed with no replacement'
  | 'closed without merging';

/** An `after` target that will never merge (#956): the issue at the end of its chain. */
export type DeadAfter = { key: string; number: number | null; reason: DeadReason };

type AfterTarget =
  | { kind: 'merged' }
  | { kind: 'waits'; key: string; number: number | null }
  | ({ kind: 'dead' } & DeadAfter);

/**
 * Where an `after` key stands: merged when it, or an issue of its replacement chain (followed
 * forward through `replaces`, at most `MAX_REPLACEMENTS` steps), has merged; else it waits on the
 * newest issue of the chain, which is dead when rejected or failed, or closed on the forge unmerged.
 */
function afterTarget(db: Db, zoneId: string, key: string): AfterTarget {
  const read = db.prepare(
    `SELECT c.key, c.number, c.state, ${MERGED_SQL} AS merged,
       EXISTS (SELECT 1 FROM work_items w WHERE w.drop_zone_id = c.zone_id
         AND w.issue_number = c.number AND w.state = 'done') AS done
     FROM crew_issues c WHERE c.zone_id = ? AND c.key = ?`,
  );
  const next = db.prepare(
    'SELECT key FROM crew_issues WHERE zone_id = ? AND replaces = ? ORDER BY id LIMIT 1',
  );
  type Row = { key: string; number: number | null; state: string; merged: number; done: number };
  const first = read.get(zoneId, key) as Row | undefined;
  if (!first) return { kind: 'waits', key, number: null };
  let at: Row = first;
  for (let steps = 0; ; steps++) {
    if (at.merged === 1) return { kind: 'merged' };
    if (steps >= MAX_REPLACEMENTS) break;
    const by = next.get(zoneId, at.key) as { key: string } | undefined;
    const replacement = by && (read.get(zoneId, by.key) as Row | undefined);
    if (!replacement) break;
    at = replacement;
  }
  const dead: DeadReason | null =
    at.state === 'rejected'
      ? 'rejected with no replacement'
      : at.state === 'failed'
        ? 'failed with no replacement'
        : at.done === 1
          ? 'closed without merging'
          : null;
  return dead === null
    ? { kind: 'waits', key: at.key, number: at.number }
    : { kind: 'dead', key: at.key, number: at.number, reason: dead };
}

/** Whether Command ruled Promote anyway on the dead-target briefing raised for `key` (#956). */
function deadAfterWaived(db: Db, row: CrewIssue, key: string): boolean {
  return (
    db
      .prepare(
        `SELECT 1 FROM rulings r JOIN briefings b ON b.id = r.briefing_id
           WHERE b.zone_id = ? AND b.subject = ? AND b.source_ref = ?
             AND r.choice_effect = 'promote_issue' AND r.applied_at IS NOT NULL LIMIT 1`,
      )
      .get(row.zoneId, subjectOf(row), deadAfterRef(key)) !== undefined
  );
}

/** The waiting reason of a promotion held by an `after` target that will never merge (#956). */
export const waitsOnDead = (d: DeadAfter): string =>
  `waiting: after ${d.key}${d.number === null ? '' : ` (#${d.number})`}, ${d.reason}`;

/**
 * Why `row`'s `after` holds it, or null when every target has merged (or Command waived a dead
 * one): the first target still to merge, with `dead` set when it never will.
 */
function afterWait(db: Db, row: CrewIssue): { reason: string; dead?: DeadAfter } | null {
  for (const key of row.after ?? []) {
    const t = afterTarget(db, row.zoneId, key);
    if (t.kind === 'merged') continue;
    if (t.kind === 'waits') return { reason: waitsFor(t.key, t.number) };
    const dead: DeadAfter = { key: t.key, number: t.number, reason: t.reason };
    if (deadAfterWaived(db, row, dead.key)) continue;
    return { reason: waitsOnDead(dead), dead };
  }
  return null;
}

/**
 * Why `row`'s promotion waits (#843), or null when it may go now. Without `after` it waits while
 * any other issue of its objective is in flight, so its issues land one at a time as before. With
 * `after` it waits until every issue it names has merged, or the newest issue of its replacement
 * chain has (#956); a target that never will (rejected, failed or closed, with no replacement)
 * holds it until Command rules Promote anyway on its briefing. It also waits while its objective
 * has `maxConcurrentImplement` issues in flight, and while an in-flight issue has no `after`,
 * which still lands alone.
 */
export function promotionWait(
  db: Db,
  zone: Pick<DropZoneConfig, 'maxConcurrentImplement'>,
  row: CrewIssue,
): string | null {
  const flying = inFlight(db, row);
  if (row.after === null) return flying.length > 0 ? OBJECTIVE_IN_FLIGHT : null;
  const held = afterWait(db, row);
  if (held) return held.reason;
  if (flying.length >= (zone.maxConcurrentImplement ?? 1)) return OBJECTIVE_IN_FLIGHT;
  if (flying.some((f) => f.after === null)) return OBJECTIVE_IN_FLIGHT;
  return null;
}

/**
 * Puts a promotion held by a dead `after` target to Command (#956): Promote anyway, or Reject
 * (which closes it and frees its slot). Once per target: never while a briefing on the issue is
 * open, and never again once one was raised for that target.
 */
function briefDeadAfter(
  db: Db,
  zone: DropZoneConfig,
  row: CrewIssue,
  dead: DeadAfter,
  now: Date,
): boolean {
  const ref = deadAfterRef(dead.key);
  const briefed = db
    .prepare(
      `SELECT 1 FROM briefings WHERE zone_id = ? AND subject = ?
         AND (state = 'open' OR source_ref = ?) LIMIT 1`,
    )
    .get(zone.id, subjectOf(row), ref);
  if (briefed) return false;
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
  return { result, done: { state: 'staged', ...(number !== undefined ? { number } : {}) } };
}

/** `null` when the promotion must wait (or go back to staged) instead of writing labels. */
async function promote(
  db: Db,
  forges: ForgePair,
  zone: DropZoneConfig,
  row: CrewIssue,
  now: Date,
  /** Called with the dead `after` target that holds the promotion, if one does (#956). */
  onDead: (dead: DeadAfter) => void = () => {},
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
    const dead = row.after === null ? undefined : afterWait(db, row)?.dead;
    if (dead) onDead(dead);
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
    { kind: 'set_labels', opKey: opKeys.promote(row.id), zoneId: zone.id, itemId: null, payload },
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
    { kind: 'update_issue', opKey: opKeys.close(row.id), zoneId: zone.id, itemId: null, payload },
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
  let moved = 0;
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
    const onDead = (dead: DeadAfter): void => {
      if (briefDeadAfter(db, zone, row, dead, now)) moved++;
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
          step = await promote(db, forges, zone, { ...row, state: 'promoting' }, now, onDead);
          break;
        case 'promoting':
          step = await promote(db, forges, zone, row, now, onDead);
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
