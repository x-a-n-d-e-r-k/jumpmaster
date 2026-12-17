import { createHash } from 'node:crypto';
import type { Db } from '../db/open.js';

/**
 * `source` of a row the in-app intake filed: Command's own issue, filed ready (never staged) by
 * the intake route, and moved on only by it and by `confirmIntakeIssues`, never by the crew flush.
 */
export const INTAKE_SOURCE = 'intake';

/** The most replacements a chain of crew issues may hold (#784): the original and two refilings. */
export const MAX_REPLACEMENTS = 2;

export type CrewIssueState =
  | 'filing'
  | 'staged'
  | 'promote_held'
  | 'promoting'
  | 'promoted'
  | 'revising'
  | 'rejecting'
  | 'rejected'
  | 'failed';

export type CrewIssue = {
  id: number;
  zoneId: string;
  /** The crew's output key, unique per zone; the op key adds the zone and objective. */
  key: string;
  source: string;
  sourceRef: string | null;
  objective: string;
  title: string;
  titleNorm: string;
  /** The crew's text; sanitised when an op is built from it. */
  body: string;
  /** sha256 of the sanitised body as last written, without its marker line. */
  bodySha: string | null;
  priority: string | null;
  number: number | null;
  state: CrewIssueState;
  refuteCount: number;
  refutedSha: string | null;
  findingsJson: string | null;
  holdUntil: string | null;
  /** The key of the rejected crew issue this one replaces (#784), or null. */
  replaces: string | null;
  /**
   * The keys of its objective's crew issues that must merge before it is promoted (#843): `[]`
   * when independent; null when absent (after every earlier unmerged issue of the objective), as
   * is a stored value that does not read as a list of keys, the stricter rule.
   */
  after: string[] | null;
  createdAt: string;
  updatedAt: string;
};

export type NewCrewIssue = Pick<
  CrewIssue,
  'zoneId' | 'key' | 'source' | 'objective' | 'title' | 'body' | 'priority' | 'createdAt'
> &
  Partial<Pick<CrewIssue, 'sourceRef' | 'state' | 'number' | 'bodySha' | 'replaces' | 'after'>>;

export type CrewIssuePatch = Partial<
  Pick<
    CrewIssue,
    | 'state'
    | 'number'
    | 'title'
    | 'body'
    | 'bodySha'
    | 'priority'
    | 'refuteCount'
    | 'refutedSha'
    | 'findingsJson'
    | 'holdUntil'
  >
>;

/** Lowercased, punctuation and runs of space folded: how two titles are compared. */
export const normTitle = (title: string): string =>
  title
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();

const COLS = `id, zone_id AS zoneId, key, source, source_ref AS sourceRef, objective, title,
  title_norm AS titleNorm, body, body_sha AS bodySha, priority, number, state,
  refute_count AS refuteCount, refuted_sha AS refutedSha, findings_json AS findingsJson,
  hold_until AS holdUntil, replaces, after_json AS afterJson, created_at AS createdAt,
  updated_at AS updatedAt`;

type CrewIssueRow = Omit<CrewIssue, 'after'> & { afterJson: string | null };

/**
 * A stored `after_json` as its keys, or null when absent. A value that is not a JSON array of
 * strings reads as absent too (D2): one at a time, after every earlier issue, the stricter rule.
 */
export function parseAfter(json: string | null): string[] | null {
  if (json === null) return null;
  try {
    const v: unknown = JSON.parse(json);
    return Array.isArray(v) && v.every((k) => typeof k === 'string') ? (v as string[]) : null;
  } catch {
    return null;
  }
}

const crewFromRow = ({ afterJson, ...r }: CrewIssueRow): CrewIssue => ({
  ...r,
  after: parseAfter(afterJson),
});
const crewFromRowMaybe = (r: unknown): CrewIssue | undefined =>
  r === undefined ? undefined : crewFromRow(r as CrewIssueRow);

const COLUMN: Record<keyof CrewIssuePatch, string> = {
  state: 'state',
  number: 'number',
  title: 'title',
  body: 'body',
  bodySha: 'body_sha',
  priority: 'priority',
  refuteCount: 'refute_count',
  refutedSha: 'refuted_sha',
  findingsJson: 'findings_json',
  holdUntil: 'hold_until',
};

export function insertCrewIssue(db: Db, row: NewCrewIssue): number {
  const r = db
    .prepare(
      `INSERT INTO crew_issues (zone_id, key, source, source_ref, objective, title, title_norm, body,
         body_sha, priority, number, state, replaces, after_json, created_at, updated_at)
       VALUES (@zoneId, @key, @source, @sourceRef, @objective, @title, @titleNorm, @body, @bodySha,
         @priority, @number, @state, @replaces, @afterJson, @createdAt, @createdAt)`,
    )
    .run({
      sourceRef: null,
      number: null,
      bodySha: null,
      replaces: null,
      state: 'filing',
      ...(({ after: _after, ...rest }) => rest)(row),
      afterJson: row.after == null ? null : JSON.stringify(row.after),
      titleNorm: normTitle(row.title),
    });
  return Number(r.lastInsertRowid);
}

export function getCrewIssueByKey(db: Db, zoneId: string, key: string): CrewIssue | undefined {
  return crewFromRowMaybe(
    db.prepare(`SELECT ${COLS} FROM crew_issues WHERE zone_id = ? AND key = ?`).get(zoneId, key),
  );
}

/**
 * Command's latest ruling to reject the crew issue (a chosen option whose effect is
 * `reject_issue`, on the issue's briefing), with its note; `applied` says whether it was applied.
 * Undefined when Command never ruled to reject it.
 */
export function commandRejection(
  db: Db,
  issue: Pick<CrewIssue, 'id' | 'zoneId'>,
): { note: string; applied: boolean } | undefined {
  const row = db
    .prepare(
      `SELECT r.note, r.applied_at AS appliedAt
         FROM rulings r JOIN briefings b ON b.id = r.briefing_id, json_each(b.options_json) o
       WHERE b.zone_id = ? AND b.subject = ?
         AND json_extract(o.value, '$.id') = r.choice
         AND json_extract(o.value, '$.effect') = 'reject_issue'
       ORDER BY (r.applied_at IS NOT NULL) DESC, r.id DESC LIMIT 1`,
    )
    .get(issue.zoneId, `issue:${issue.id}`) as
    | { note: string | null; appliedAt: string | null }
    | undefined;
  return row && { note: row.note ?? '', applied: row.appliedAt !== null };
}

export function getCrewIssue(db: Db, id: number): CrewIssue | undefined {
  return crewFromRowMaybe(db.prepare(`SELECT ${COLS} FROM crew_issues WHERE id = ?`).get(id));
}

export function getCrewIssueByNumber(db: Db, zoneId: string, n: number): CrewIssue | undefined {
  return crewFromRowMaybe(
    db
      .prepare(`SELECT ${COLS} FROM crew_issues WHERE zone_id = ? AND number = ? ORDER BY id DESC`)
      .get(zoneId, n),
  );
}

export function listCrewIssues(db: Db, zoneId: string, states?: CrewIssueState[]): CrewIssue[] {
  const filter = states?.length ? ` AND state IN (${states.map(() => '?').join(', ')})` : '';
  return (
    db
      .prepare(`SELECT ${COLS} FROM crew_issues WHERE zone_id = ?${filter} ORDER BY id`)
      .all(zoneId, ...(states ?? [])) as CrewIssueRow[]
  ).map(crewFromRow);
}

/** Crew issues that hold a slot: not yet promoted, and not rejected or failed. */
export const OPEN_STATES: readonly CrewIssueState[] = [
  'filing',
  'staged',
  'promote_held',
  'promoting',
  'revising',
];

/** The work item's state once a verified claim closed its issue. */
export const CLAIM_DONE_REASON = 'already done (crew, verified)';
/** The work item's state once Command's Close as done ruling closed its issue. */
export const COMMAND_DONE_REASON = 'closed by Command as done';

/**
 * The `done` reasons that finish a promoted crew issue's work: merged, or closed as already done
 * (by Command, or on a crew claim the server verified). Any other `done` does not.
 */
export const FINISHED_REASONS: readonly string[] = [
  'merged',
  COMMAND_DONE_REASON,
  CLAIM_DONE_REASON,
];

/**
 * A crew issue of an objective whose work is unfinished (#882): its key, its forge number when it
 * has one, and what holds it (its crew state, or its work item's state once promoted). Never its
 * title.
 */
export type UnfinishedIssue = { key: string; number: number | null; state: string };

/**
 * The crew issues of `objective` in the zone that are unfinished, oldest first: in an open crew
 * state (`OPEN_STATES`), or `promoted` without a `done` work item. A promoted issue with no number
 * or no work item counts as unfinished (D2). Rejected, rejecting and failed issues never count, nor
 * does a promoted issue whose work item is `done` for a reason outside `FINISHED_REASONS`: nothing
 * moves it on, so it is named apart (`closedWithoutMerging`, #978).
 */
export function unfinishedObjectiveIssues(
  db: Db,
  zoneId: string,
  objective: string,
): UnfinishedIssue[] {
  const open = OPEN_STATES.map(() => '?').join(', ');
  return db
    .prepare(
      `SELECT c.key, c.number, CASE WHEN c.state = 'promoted'
           THEN COALESCE((SELECT w.state FROM work_items w
             WHERE w.drop_zone_id = c.zone_id AND w.issue_number = c.number), 'promoted')
           ELSE c.state END AS state
         FROM crew_issues c WHERE c.zone_id = ? AND c.objective = ?
           AND (c.state IN (${open}) OR (c.state = 'promoted' AND NOT EXISTS (
             SELECT 1 FROM work_items w WHERE w.drop_zone_id = c.zone_id
               AND w.issue_number = c.number AND w.state = 'done')))
         ORDER BY c.id`,
    )
    .all(zoneId, objective, ...OPEN_STATES) as UnfinishedIssue[];
}

/**
 * A promoted crew issue of an objective whose work item is `done` for a reason outside
 * `FINISHED_REASONS` (#978): closed on the forge, already on base, rejected, no longer ready.
 * Its number and that reason (null: none); never its title.
 */
export type ClosedIssue = { number: number; reason: string | null };

/** The objective's promoted crew issues closed without merging (`ClosedIssue`), oldest first. */
export function closedWithoutMerging(db: Db, zoneId: string, objective: string): ClosedIssue[] {
  const finished = FINISHED_REASONS.map(() => '?').join(', ');
  return db
    .prepare(
      `SELECT c.number, w.reason FROM crew_issues c
         JOIN work_items w ON w.drop_zone_id = c.zone_id AND w.issue_number = c.number
         WHERE c.zone_id = ? AND c.objective = ? AND c.state = 'promoted' AND w.state = 'done'
           AND (w.reason IS NULL OR w.reason NOT IN (${finished}))
         ORDER BY c.id`,
    )
    .all(zoneId, objective, ...FINISHED_REASONS) as ClosedIssue[];
}

/** The most unfinished issues a refusal or a briefing line names; the rest are counted. */
export const MAX_UNFINISHED_NAMED = 5;

/** `#879 (in_flight), add-docs (staged), and 2 more`: by number, or by key before it has one. */
export function unfinishedList(list: readonly UnfinishedIssue[]): string {
  return namedList(list.map((u) => `${u.number === null ? u.key : `#${u.number}`} (${u.state})`));
}

/** `#50 (issue closed as not planned), #51 (no reason), and 2 more`, as `unfinishedList` counts. */
export function closedList(list: readonly ClosedIssue[]): string {
  return namedList(list.map((c) => `#${c.number} (${c.reason ?? 'no reason'})`));
}

/** The first `MAX_UNFINISHED_NAMED` names, then how many more. */
function namedList(names: readonly string[]): string {
  const named = names.slice(0, MAX_UNFINISHED_NAMED).join(', ');
  const more = names.length - MAX_UNFINISHED_NAMED;
  return more > 0 ? `${named}, and ${more} more` : named;
}

export function setCrewIssue(db: Db, id: number, patch: CrewIssuePatch, now: Date): void {
  const keys = (Object.keys(patch) as (keyof CrewIssuePatch)[]).filter(
    (k) => patch[k] !== undefined,
  );
  const sets = keys.map((k) => `${COLUMN[k]} = @${k}`);
  if (patch.title !== undefined) sets.push('title_norm = @titleNorm');
  sets.push('updated_at = @updatedAt');
  db.prepare(`UPDATE crew_issues SET ${sets.join(', ')} WHERE id = @id`).run({
    ...patch,
    ...(patch.title !== undefined ? { titleNorm: normTitle(patch.title) } : {}),
    updatedAt: now.toISOString(),
    id,
  });
}

export type TriageState = 'open' | 'waiting' | 'verifying' | 'done' | 'failed';
export type TriageOutcome = 'split' | 'questions' | 'not-agent-work' | 'already-done';
/** What an `already-done` verdict cites as having done the work (#466). */
export type TriageEvidence = { pulls?: number[]; issues?: number[] };

/** One triage-labeled issue text by a trusted author: what a triage drop works on (#184). */
export type TriageRequest = {
  id: number;
  zoneId: string;
  issueNumber: number;
  title: string;
  body: string;
  bodySha: string;
  author: string;
  state: TriageState;
  outcome: TriageOutcome | null;
  reason: string | null;
  /** Why sync's triage gate held the issue back (#247), or null when it recorded none. */
  gateReasons: string[] | null;
  attempts: number;
  briefingId: number | null;
  /** An `already-done` verdict's citations, while and after the server verifies them. */
  evidence: TriageEvidence | null;
  /**
   * Why the server refused the last attempt's result, in the server's own words (never the issue's
   * or the agent's), for the next attempt's input. A run that failed leaves it.
   */
  lastError: string | null;
  /** Runs in a row that ended without a result (#1087); a result sets it back to 0. */
  runFailures: number;
  /** When the next attempt may start after a failed run, or null for no wait. */
  retryAt: string | null;
  /** 1 once the request has its one extra attempt after its last allowed one was refused. */
  extraAttempt: number;
  /** The drop of the attempt in flight, cleared once its result is applied. */
  dropId: string | null;
  createdAt: string;
  updatedAt: string;
};

export type TriagePatch = Partial<
  Pick<
    TriageRequest,
    | 'state'
    | 'outcome'
    | 'reason'
    | 'attempts'
    | 'briefingId'
    | 'evidence'
    | 'lastError'
    | 'runFailures'
    | 'retryAt'
    | 'extraAttempt'
    | 'dropId'
  >
>;

const TRIAGE_COLS = `id, zone_id AS zoneId, issue_number AS issueNumber, title, body,
  body_sha AS bodySha, author, state, outcome, reason, gate_reasons AS gateReasons, attempts,
  briefing_id AS briefingId, evidence_json AS evidence, last_error AS lastError,
  run_failures AS runFailures, retry_at AS retryAt, extra_attempt AS extraAttempt,
  drop_id AS dropId, created_at AS createdAt, updated_at AS updatedAt`;

type TriageRow = Omit<TriageRequest, 'gateReasons' | 'evidence'> & {
  gateReasons: string | null;
  evidence: string | null;
};

const triageOf = (r: TriageRow): TriageRequest => ({
  ...r,
  gateReasons: r.gateReasons === null ? null : (JSON.parse(r.gateReasons) as string[]),
  evidence: r.evidence === null ? null : (JSON.parse(r.evidence) as TriageEvidence),
});

const TRIAGE_COLUMN: Record<keyof TriagePatch, string> = {
  state: 'state',
  outcome: 'outcome',
  reason: 'reason',
  attempts: 'attempts',
  briefingId: 'briefing_id',
  evidence: 'evidence_json',
  lastError: 'last_error',
  runFailures: 'run_failures',
  retryAt: 'retry_at',
  extraAttempt: 'extra_attempt',
  dropId: 'drop_id',
};

export const triageBodySha = (body: string): string =>
  createHash('sha256').update(body).digest('hex');

/**
 * The reason sync gives an untouched open request whose issue left both triage listings. Only a
 * row with this reason, no outcome and no attempts was never triaged, so only it is reopened.
 */
export const TRIAGE_WITHDRAWN = 'withdrawn';

/** The next `recorded_seq` (#1098): above every request's, so the last text recorded holds the highest. */
const NEXT_RECORDED_SEQ = 'SELECT COALESCE(MAX(recorded_seq), 0) + 1 FROM triage_requests';

/**
 * Records a request for an issue's current text, once per body (`UNIQUE(zone, number, sha)`):
 * the same body again records nothing, unless its request was withdrawn untouched, which is
 * reopened. A new body supersedes the issue's request still open, waiting on Command or having
 * its evidence verified. Returns the new or reopened request's id, or null when nothing was recorded.
 */
export function recordTriageRequest(
  db: Db,
  zoneId: string,
  issue: { number: number; title: string; body: string; author: string },
  now: Date,
  gateReasons: readonly string[] = [],
): number | null {
  const sha = triageBodySha(issue.body);
  const at = now.toISOString();
  return db.transaction(() => {
    const seen = db
      .prepare(
        `SELECT id, state, outcome, reason, attempts FROM triage_requests
           WHERE zone_id = ? AND issue_number = ? AND body_sha = ?`,
      )
      .get(zoneId, issue.number, sha) as
      | Pick<TriageRequest, 'id' | 'state' | 'outcome' | 'reason' | 'attempts'>
      | undefined;
    const withdrawn =
      seen?.state === 'done' &&
      seen.reason === TRIAGE_WITHDRAWN &&
      seen.outcome === null &&
      seen.attempts === 0;
    if (seen && !withdrawn) return null;
    db.prepare(
      // A verdict still being verified loses its outcome: a superseded request leaves no trail.
      `UPDATE triage_requests SET state = 'done', reason = 'superseded', updated_at = ?,
         outcome = CASE WHEN state = 'verifying' THEN NULL ELSE outcome END
         WHERE zone_id = ? AND issue_number = ? AND state IN ('open', 'waiting', 'verifying')`,
    ).run(at, zoneId, issue.number);
    if (seen) {
      // The same text, never triaged: the withdrawn row is sent again with the issue's current facts.
      db.prepare(
        `UPDATE triage_requests SET state = 'open', reason = NULL, title = ?, author = ?,
           gate_reasons = ?, updated_at = ?, recorded_seq = (${NEXT_RECORDED_SEQ}) WHERE id = ?`,
      ).run(
        issue.title,
        issue.author,
        gateReasons.length > 0 ? JSON.stringify(gateReasons) : null,
        at,
        seen.id,
      );
      return seen.id;
    }
    const r = db
      .prepare(
        `INSERT INTO triage_requests (zone_id, issue_number, title, body, body_sha, author, state,
           gate_reasons, created_at, updated_at, recorded_seq)
           VALUES (?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, (${NEXT_RECORDED_SEQ}))`,
      )
      .run(
        zoneId,
        issue.number,
        issue.title,
        issue.body,
        sha,
        issue.author,
        gateReasons.length > 0 ? JSON.stringify(gateReasons) : null,
        at,
        at,
      );
    return Number(r.lastInsertRowid);
  })();
}

export function getTriageRequest(db: Db, id: number): TriageRequest | undefined {
  const row = db.prepare(`SELECT ${TRIAGE_COLS} FROM triage_requests WHERE id = ?`).get(id) as
    | TriageRow
    | undefined;
  return row && triageOf(row);
}

/**
 * Command's `Try again` on a failed triage request's briefing (#1087): the request is `open`
 * again with its attempts, failed runs and extra attempt reset, its last refusal kept for the next
 * attempt's input, and its briefing kept, so the ruling's note reaches that input. Only a `failed`
 * request whose issue has no newer text, so a ruling applied twice opens it once. "Newer text" is
 * another request for the same zone and issue recorded after it: one with a higher `recorded_seq`,
 * which a new request takes and a withdrawn request reopened for the issue's text takes again, so
 * an older row reopened for the current text counts as newer whatever its id. True when opened.
 */
export function reopenFailedTriage(db: Db, briefingId: number, now: Date): boolean {
  const r = db
    .prepare(
      `UPDATE triage_requests SET state = 'open', reason = NULL, attempts = 0, run_failures = 0,
         extra_attempt = 0, retry_at = NULL, drop_id = NULL, updated_at = ?
       WHERE briefing_id = ? AND state = 'failed'
         AND NOT EXISTS (SELECT 1 FROM triage_requests n WHERE n.zone_id = triage_requests.zone_id
           AND n.issue_number = triage_requests.issue_number AND n.id <> triage_requests.id
           AND n.recorded_seq > triage_requests.recorded_seq)`,
    )
    .run(now.toISOString(), briefingId);
  return r.changes > 0;
}

export function listTriageRequests(db: Db, zoneId: string): TriageRequest[] {
  return (
    db
      .prepare(`SELECT ${TRIAGE_COLS} FROM triage_requests WHERE zone_id = ? ORDER BY id`)
      .all(zoneId) as TriageRow[]
  ).map(triageOf);
}

export function setTriageRequest(db: Db, id: number, patch: TriagePatch, now: Date): void {
  const keys = (Object.keys(patch) as (keyof TriagePatch)[]).filter((k) => patch[k] !== undefined);
  const sets = [...keys.map((k) => `${TRIAGE_COLUMN[k]} = @${k}`), 'updated_at = @updatedAt'];
  db.prepare(`UPDATE triage_requests SET ${sets.join(', ')} WHERE id = @id`).run({
    ...Object.fromEntries(
      keys.map((k) => [k, k === 'evidence' && patch[k] ? JSON.stringify(patch[k]) : patch[k]]),
    ),
    updatedAt: now.toISOString(),
    id,
  });
}

export type ArbitrationState = 'pending' | 'ruled' | 'failed' | 'discarded';
export type ArbitrationRuling = 'A' | 'B' | 'insufficient_evidence';

/**
 * One arbiter ruling on a contested decision: `subject` names what was contested
 * (`issue:<crewIssueId>`, or `item:<workItemId>` for a review disagreement), `basis` the exact text
 * judged (the crew issue's `body_sha`, or `review` for an item: once per item ever). One per
 * subject and basis (`UNIQUE`), inserted in the arbitrate drop's own transaction.
 */
export type Arbitration = {
  id: number;
  zoneId: string;
  subject: string;
  basis: string;
  dropId: string;
  state: ArbitrationState;
  ruling: ArbitrationRuling | null;
  acted: boolean;
  because: string | null;
  instruction: string | null;
  /** Why it failed, was discarded or did not act. */
  reason: string | null;
  /** When an acting item ruling was applied (Command's Retry on the item); null until then. */
  appliedAt: string | null;
  createdAt: string;
  updatedAt: string;
};

export type ArbitrationSettle = {
  state: Exclude<ArbitrationState, 'pending'>;
  ruling?: ArbitrationRuling;
  acted?: boolean;
  because?: string;
  instruction?: string;
  reason?: string;
};

const ARB_COLS = `id, zone_id AS zoneId, subject, basis, drop_id AS dropId, state, ruling, acted, because,
  instruction, reason, applied_at AS appliedAt, created_at AS createdAt, updated_at AS updatedAt`;

type ArbitrationRow = Omit<Arbitration, 'acted'> & { acted: number };
const arbitrationOf = (r: ArbitrationRow): Arbitration => ({ ...r, acted: r.acted === 1 });

/** The subject of a crew issue's arbitration (and of its briefings). */
export const issueArbitrationSubject = (crewIssueId: number): string => `issue:${crewIssueId}`;

/** The subject of a work item's arbitration: the same as its parked briefing's. */
export const itemArbitrationSubject = (itemId: number): string => `item:${itemId}`;

/**
 * The basis of a work item's arbitration: a review disagreement. One per item ever, so a second
 * disagreement on the same item goes to diagnose and Command.
 */
export const ITEM_ARBITRATION_BASIS = 'review';

/** The work item's review arbitration, if it ever had one. */
export const getItemArbitration = (db: Db, itemId: number): Arbitration | undefined =>
  getArbitration(db, itemArbitrationSubject(itemId), ITEM_ARBITRATION_BASIS);

/** The item's arbitration if it acted and was applied: its ruling goes to the next rounds. */
export function appliedItemArbitration(db: Db, itemId: number): Arbitration | undefined {
  const row = getItemArbitration(db, itemId);
  return row && row.state === 'ruled' && row.acted && row.appliedAt !== null ? row : undefined;
}

/** The zone's item arbitrations that ruled to act and are not yet applied, oldest first. */
export function unappliedItemArbitrations(db: Db, zoneId: string): Arbitration[] {
  const rows = db
    .prepare(
      `SELECT ${ARB_COLS} FROM arbitrations WHERE zone_id = ? AND subject LIKE 'item:%'
         AND basis = ? AND state = 'ruled' AND acted = 1 AND applied_at IS NULL ORDER BY id`,
    )
    .all(zoneId, ITEM_ARBITRATION_BASIS) as ArbitrationRow[];
  return rows.map(arbitrationOf);
}

/**
 * Claims an acting ruling for applying: sets `applied_at` only where it is unset, so of two passes
 * one applies it. Returns false, changing nothing, when it was claimed already.
 */
export function claimArbitrationApply(db: Db, id: number, now: Date): boolean {
  const r = db
    .prepare('UPDATE arbitrations SET applied_at = ? WHERE id = ? AND applied_at IS NULL')
    .run(now.toISOString(), id);
  return r.changes > 0;
}

/** Undoes `claimArbitrationApply` when the apply could not run yet: the next pass tries again. */
export function releaseArbitrationApply(db: Db, id: number, now: Date): void {
  db.prepare('UPDATE arbitrations SET applied_at = NULL WHERE id = ? AND applied_at = ?').run(
    id,
    now.toISOString(),
  );
}

/** Records a pending arbitration; throws a UNIQUE violation if (subject, basis) has one already. */
export function insertArbitration(
  db: Db,
  row: { zoneId: string; subject: string; basis: string; dropId: string },
  now: Date,
): number {
  const at = now.toISOString();
  const r = db
    .prepare(
      `INSERT INTO arbitrations (zone_id, subject, basis, drop_id, state, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'pending', ?, ?)`,
    )
    .run(row.zoneId, row.subject, row.basis, row.dropId, at, at);
  return Number(r.lastInsertRowid);
}

export function getArbitration(db: Db, subject: string, basis: string): Arbitration | undefined {
  const row = db
    .prepare(`SELECT ${ARB_COLS} FROM arbitrations WHERE subject = ? AND basis = ?`)
    .get(subject, basis) as ArbitrationRow | undefined;
  return row && arbitrationOf(row);
}

export function getArbitrationByDrop(db: Db, dropId: string): Arbitration | undefined {
  const row = db.prepare(`SELECT ${ARB_COLS} FROM arbitrations WHERE drop_id = ?`).get(dropId) as
    | ArbitrationRow
    | undefined;
  return row && arbitrationOf(row);
}

/**
 * Settles a pending arbitration. Only from `pending`: returns false, changing nothing, when it was
 * settled already, so a re-delivered result acts once.
 */
export function settleArbitration(db: Db, id: number, s: ArbitrationSettle, now: Date): boolean {
  const r = db
    .prepare(
      `UPDATE arbitrations SET state = @state, ruling = @ruling, acted = @acted, because = @because,
         instruction = @instruction, reason = @reason, updated_at = @at
       WHERE id = @id AND state = 'pending'`,
    )
    .run({
      id,
      state: s.state,
      ruling: s.ruling ?? null,
      acted: s.acted ? 1 : 0,
      because: s.because ?? null,
      instruction: s.instruction ?? null,
      reason: s.reason ?? null,
      at: now.toISOString(),
    });
  return r.changes > 0;
}

/** A zone's audit cursor: the last merged commit audited (or the head when audits started). */
export type AuditCursor = {
  zoneId: string;
  auditedSha: string;
  /** Commits known to wait after `auditedSha` when it was set; 0 when none were. */
  pending: number;
  checkedAt: string;
  updatedAt: string;
};

export function getAuditCursor(db: Db, zoneId: string): AuditCursor | undefined {
  return db
    .prepare(
      `SELECT zone_id AS zoneId, audited_sha AS auditedSha, pending, checked_at AS checkedAt,
         updated_at AS updatedAt FROM crew_audit_cursor WHERE zone_id = ?`,
    )
    .get(zoneId) as AuditCursor | undefined;
}

/** Stores a zone's first cursor; a cursor stored meanwhile by another pass is kept. */
export function insertAuditCursor(db: Db, zoneId: string, sha: string, now: Date): void {
  const at = now.toISOString();
  db.prepare(
    `INSERT INTO crew_audit_cursor (zone_id, audited_sha, pending, checked_at, updated_at)
     VALUES (?, ?, 0, ?, ?) ON CONFLICT (zone_id) DO NOTHING`,
  ).run(zoneId, sha, at, at);
}

/**
 * Moves the cursor from `from` (the SHA this pass read) to `to`. Returns false, changing nothing,
 * when another pass moved it first.
 */
export function moveAuditCursor(
  db: Db,
  zoneId: string,
  from: string,
  to: string,
  pending: number,
  now: Date,
): boolean {
  const at = now.toISOString();
  const r = db
    .prepare(
      `UPDATE crew_audit_cursor SET audited_sha = ?, pending = ?, checked_at = ?, updated_at = ?
       WHERE zone_id = ? AND audited_sha = ?`,
    )
    .run(to, pending, at, at, zoneId, from);
  return r.changes > 0;
}

export type AuditState = 'running' | 'holds' | 'filed' | 'refused' | 'failed';

/** One audit of one merged commit, by its drop. One per zone and commit (`UNIQUE`). */
export type CrewAudit = {
  id: number;
  zoneId: string;
  sha: string;
  dropId: string;
  state: AuditState;
  crewIssueId: number | null;
  /** Why it was refused or failed. */
  reason: string | null;
  createdAt: string;
  updatedAt: string;
};

const AUDIT_COLS = `id, zone_id AS zoneId, sha, drop_id AS dropId, state, crew_issue_id AS crewIssueId,
  reason, created_at AS createdAt, updated_at AS updatedAt`;

/** Records a running audit; throws a UNIQUE violation if the zone audited this commit already. */
export function insertAudit(
  db: Db,
  row: { zoneId: string; sha: string; dropId: string },
  now: Date,
): number {
  const at = now.toISOString();
  const r = db
    .prepare(
      `INSERT INTO crew_audits (zone_id, sha, drop_id, state, created_at, updated_at)
       VALUES (?, ?, ?, 'running', ?, ?)`,
    )
    .run(row.zoneId, row.sha, row.dropId, at, at);
  return Number(r.lastInsertRowid);
}

export function getAuditByDrop(db: Db, dropId: string): CrewAudit | undefined {
  return db.prepare(`SELECT ${AUDIT_COLS} FROM crew_audits WHERE drop_id = ?`).get(dropId) as
    | CrewAudit
    | undefined;
}

export function listAudits(db: Db, zoneId: string): CrewAudit[] {
  return db
    .prepare(`SELECT ${AUDIT_COLS} FROM crew_audits WHERE zone_id = ? ORDER BY id`)
    .all(zoneId) as CrewAudit[];
}

/**
 * Settles a running audit. Only from `running`: returns false, changing nothing, when it was
 * settled already, so a re-delivered result acts once.
 */
export function settleAudit(
  db: Db,
  id: number,
  s: { state: Exclude<AuditState, 'running'>; crewIssueId?: number; reason?: string },
  now: Date,
): boolean {
  const r = db
    .prepare(
      `UPDATE crew_audits SET state = ?, crew_issue_id = ?, reason = ?, updated_at = ?
       WHERE id = ? AND state = 'running'`,
    )
    .run(s.state, s.crewIssueId ?? null, s.reason ?? null, now.toISOString(), id);
  return r.changes > 0;
}

/** What became of a crew retry once a pass applied it. */
export type CrewRetryOutcome = 'retried' | 'skipped';

/**
 * A crew action on a parked item (#396, #420): a `retry` on its own diagnosis, or a `rerun` of
 * failed checks it judged flaky, then a retry.
 */
export type CrewActionKind = 'retry' | 'rerun';

/**
 * A crew action on a parked work item on its own diagnosis (#396, #420; up to `MAX_CREW_ACTIONS`
 * per item, #1084): recorded with the diagnose result, applied by the next active pass.
 */
export type CrewRetry = {
  id: number;
  zoneId: string;
  itemId: number;
  briefingId: number;
  /** The diagnose drop whose result asked for it. */
  dropId: string;
  kind: CrewActionKind;
  diagnosis: string;
  /** A retry's instruction for the next attempt; empty for a rerun. */
  instruction: string;
  /** A rerun's check names. */
  checks: string[];
  createdAt: string;
  appliedAt: string | null;
  /** When the forge re-ran a rerun's checks. */
  rerunAt: string | null;
  outcome: CrewRetryOutcome | null;
  /** Why a skipped action did nothing, in plain words. */
  reason: string | null;
  /** The item's park reason when the action was recorded; null on a row from before #1084. */
  parkReason: string | null;
  /** The item's PR head when the action was recorded; null with no PR, or before #1084. */
  headSha: string | null;
};

export type NewCrewRetry = Pick<
  CrewRetry,
  'zoneId' | 'itemId' | 'briefingId' | 'dropId' | 'diagnosis' | 'instruction'
> & {
  createdAt: Date;
  kind?: CrewActionKind;
  checks?: string[];
  parkReason?: string | null;
  headSha?: string | null;
};

const RETRY_COLS = `id, zone_id AS zoneId, item_id AS itemId, briefing_id AS briefingId,
  drop_id AS dropId, kind, diagnosis, instruction, checks, created_at AS createdAt,
  applied_at AS appliedAt, rerun_at AS rerunAt, outcome, reason, park_reason AS parkReason,
  head_sha AS headSha`;

type CrewRetryRow = Omit<CrewRetry, 'checks'> & { checks: string | null };

const fromRow = (r: CrewRetryRow): CrewRetry => {
  let checks: string[] = [];
  try {
    const parsed = JSON.parse(r.checks ?? '[]') as unknown;
    if (Array.isArray(parsed)) checks = parsed.filter((c): c is string => typeof c === 'string');
  } catch {
    checks = [];
  }
  return { ...r, checks };
};

/**
 * Records a crew action. The caps (`MAX_CREW_ACTIONS`, one unapplied, never the same try twice)
 * are `crewActionRefusal`'s in `crew/results.ts`, checked in the same transaction.
 */
export function insertCrewRetry(db: Db, r: NewCrewRetry): number {
  const res = db
    .prepare(
      `INSERT INTO crew_retries (zone_id, item_id, briefing_id, drop_id, kind, diagnosis,
         instruction, checks, created_at, park_reason, head_sha)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      r.zoneId,
      r.itemId,
      r.briefingId,
      r.dropId,
      r.kind ?? 'retry',
      r.diagnosis,
      r.instruction,
      r.checks ? JSON.stringify(r.checks) : null,
      r.createdAt.toISOString(),
      r.parkReason ?? null,
      r.headSha ?? null,
    );
  return Number(res.lastInsertRowid);
}

/** The work item's newest crew action, if it ever had one. */
export function getCrewRetry(db: Db, itemId: number): CrewRetry | undefined {
  const r = db
    .prepare(`SELECT ${RETRY_COLS} FROM crew_retries WHERE item_id = ? ORDER BY id DESC LIMIT 1`)
    .get(itemId) as CrewRetryRow | undefined;
  return r && fromRow(r);
}

/** Every crew action of the work item, oldest first. */
export function listCrewRetries(db: Db, itemId: number): CrewRetry[] {
  return (
    db
      .prepare(`SELECT ${RETRY_COLS} FROM crew_retries WHERE item_id = ? ORDER BY id`)
      .all(itemId) as CrewRetryRow[]
  ).map(fromRow);
}

/** The zone's crew actions not yet applied, oldest first. */
export function listUnappliedCrewRetries(db: Db, zoneId: string): CrewRetry[] {
  return (
    db
      .prepare(
        `SELECT ${RETRY_COLS} FROM crew_retries WHERE zone_id = ? AND applied_at IS NULL
         ORDER BY id`,
      )
      .all(zoneId) as CrewRetryRow[]
  ).map(fromRow);
}

/** Claims a crew retry for one pass to apply: false when another pass has it already. */
export function claimCrewRetryApply(db: Db, id: number, now: Date): boolean {
  return (
    db
      .prepare('UPDATE crew_retries SET applied_at = ? WHERE id = ? AND applied_at IS NULL')
      .run(now.toISOString(), id).changes === 1
  );
}

/** Undoes `claimCrewRetryApply` when the retry could not run yet: the next pass tries again. */
export function releaseCrewRetryApply(db: Db, id: number, now: Date): void {
  db.prepare(
    'UPDATE crew_retries SET applied_at = NULL WHERE id = ? AND applied_at = ? AND outcome IS NULL',
  ).run(id, now.toISOString());
}

/** Records that the forge re-ran a rerun's checks: a later pass only retries the item. */
export function markCrewRerun(db: Db, id: number, now: Date): void {
  db.prepare('UPDATE crew_retries SET rerun_at = ? WHERE id = ?').run(now.toISOString(), id);
}

/** Records what became of a claimed crew action, and why a skipped one did nothing. */
export function settleCrewRetry(
  db: Db,
  id: number,
  outcome: CrewRetryOutcome,
  reason?: string,
): void {
  db.prepare('UPDATE crew_retries SET outcome = ?, reason = ? WHERE id = ?').run(
    outcome,
    reason ?? null,
    id,
  );
}

/** Where a diagnose drop's `already_done` claim on a parked item stands (#536). */
export type DoneClaimState = 'verifying' | 'done' | 'refused' | 'superseded';

/** What a claim cites as having done the work: merged pulls and issues closed as completed. */
export type DoneEvidence = { pulls?: number[]; issues?: number[] };

/**
 * A diagnose drop's claim that a parked item is already done (#536). Recorded `verifying` with
 * the diagnose result; the trail pass verifies its evidence on the forge before anything is written.
 */
export type DoneClaim = {
  id: number;
  zoneId: string;
  itemId: number;
  briefingId: number;
  dropId: string;
  /** The parked briefing's why basis the diagnosis was made on. */
  basis: string;
  diagnosis: string;
  evidence: DoneEvidence;
  state: DoneClaimState;
  /** Why a claim was refused or superseded, in numbers and plain words only. */
  reason: string | null;
  createdAt: string;
  updatedAt: string;
};

export type NewDoneClaim = Pick<
  DoneClaim,
  'zoneId' | 'itemId' | 'briefingId' | 'dropId' | 'basis' | 'diagnosis' | 'evidence'
>;

const CLAIM_COLS = `id, zone_id AS zoneId, item_id AS itemId, briefing_id AS briefingId,
  drop_id AS dropId, basis, diagnosis, evidence_json AS evidenceJson, state, reason,
  created_at AS createdAt, updated_at AS updatedAt`;

type DoneClaimRow = Omit<DoneClaim, 'evidence'> & { evidenceJson: string };

const positiveInts = (v: unknown): number[] | undefined =>
  Array.isArray(v)
    ? v.filter((n): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n > 0)
    : undefined;

const claimOfRow = ({ evidenceJson, ...r }: DoneClaimRow): DoneClaim => {
  let parsed: { pulls?: unknown; issues?: unknown } = {};
  try {
    parsed = (JSON.parse(evidenceJson) ?? {}) as typeof parsed;
  } catch {
    parsed = {};
  }
  const pulls = positiveInts(parsed.pulls);
  const issues = positiveInts(parsed.issues);
  return { ...r, evidence: { ...(pulls ? { pulls } : {}), ...(issues ? { issues } : {}) } };
};

/**
 * Records a `verifying` claim; throws a UNIQUE violation when the item has one verifying already,
 * or the drop has one at all (D3).
 */
export function insertDoneClaim(db: Db, c: NewDoneClaim, now: Date): number {
  const at = now.toISOString();
  const res = db
    .prepare(
      `INSERT INTO crew_done_claims (zone_id, item_id, briefing_id, drop_id, basis, diagnosis,
         evidence_json, state, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'verifying', ?, ?)`,
    )
    .run(
      c.zoneId,
      c.itemId,
      c.briefingId,
      c.dropId,
      c.basis,
      c.diagnosis,
      JSON.stringify(c.evidence),
      at,
      at,
    );
  return Number(res.lastInsertRowid);
}

export function getDoneClaim(db: Db, id: number): DoneClaim | undefined {
  const r = db.prepare(`SELECT ${CLAIM_COLS} FROM crew_done_claims WHERE id = ?`).get(id) as
    | DoneClaimRow
    | undefined;
  return r && claimOfRow(r);
}

/** The item's claims, oldest first. */
export function listItemDoneClaims(db: Db, itemId: number): DoneClaim[] {
  return (
    db
      .prepare(`SELECT ${CLAIM_COLS} FROM crew_done_claims WHERE item_id = ? ORDER BY id`)
      .all(itemId) as DoneClaimRow[]
  ).map(claimOfRow);
}

/** The zone's claims still `verifying`, oldest first. */
export function listVerifyingDoneClaims(db: Db, zoneId: string): DoneClaim[] {
  return (
    db
      .prepare(
        `SELECT ${CLAIM_COLS} FROM crew_done_claims WHERE zone_id = ? AND state = 'verifying'
         ORDER BY id`,
      )
      .all(zoneId) as DoneClaimRow[]
  ).map(claimOfRow);
}

/** Whether the item has a claim still `verifying`: no new diagnosis is asked for meanwhile. */
export function hasVerifyingDoneClaim(db: Db, itemId: number): boolean {
  return (
    db
      .prepare(`SELECT 1 FROM crew_done_claims WHERE item_id = ? AND state = 'verifying'`)
      .get(itemId) !== undefined
  );
}

/** Settles a `verifying` claim; false when it was settled already. */
export function settleDoneClaim(
  db: Db,
  id: number,
  state: Exclude<DoneClaimState, 'verifying'>,
  reason: string | null,
  now: Date,
): boolean {
  return (
    db
      .prepare(
        `UPDATE crew_done_claims SET state = ?, reason = ?, updated_at = ?
           WHERE id = ? AND state = 'verifying'`,
      )
      .run(state, reason, now.toISOString(), id).changes === 1
  );
}

/**
 * Where an item's wait for other issues stands (#1088): `pending` until a pass has read the
 * issues, `waiting` once it has, `waking` while one pass retries the item, then `ended`.
 */
export type ItemWaitState = 'pending' | 'waiting' | 'waking' | 'ended';

/**
 * Why a wait ended: `refused` when a pass found it could not come true as named, `woken` when the
 * item was retried, `not_completed` when a named issue was closed other than as completed,
 * `expired` after `MAX_WAIT_MS`, `ended` by any other change (a Retry, the item leaving parked).
 */
export type ItemWaitOutcome = 'refused' | 'woken' | 'not_completed' | 'expired' | 'ended';

/** An item's wait for other issues of its repository to be closed as completed (#1088). */
export type ItemWait = {
  id: number;
  zoneId: string;
  itemId: number;
  briefingId: number;
  dropId: string;
  /** The issues named, in the diagnosis's order, each once. */
  issues: number[];
  diagnosis: string;
  /** The diagnosis's instruction for the run that starts when the wait ends; '' when none. */
  instruction: string;
  /** The item's park reason when the wait was recorded: it is the reason again if the wait ends. */
  parkReason: string;
  state: ItemWaitState;
  outcome: ItemWaitOutcome | null;
  /** Why it ended, in the server's words. */
  reason: string | null;
  createdAt: string;
  checkedAt: string | null;
  endedAt: string | null;
};

const WAIT_COLS = `id, zone_id AS zoneId, item_id AS itemId, briefing_id AS briefingId,
  drop_id AS dropId, issues, diagnosis, instruction, park_reason AS parkReason, state, outcome,
  reason, created_at AS createdAt, checked_at AS checkedAt, ended_at AS endedAt`;

type ItemWaitRow = Omit<ItemWait, 'issues'> & { issues: string };

const waitFromRow = (r: ItemWaitRow): ItemWait => ({
  ...r,
  issues: JSON.parse(r.issues) as number[],
});

/**
 * Records a `pending` wait. Throws a UNIQUE violation when the item has a wait not yet ended: one
 * open wait per item, by the schema.
 */
export function insertItemWait(
  db: Db,
  w: Pick<
    ItemWait,
    | 'zoneId'
    | 'itemId'
    | 'briefingId'
    | 'dropId'
    | 'issues'
    | 'diagnosis'
    | 'instruction'
    | 'parkReason'
  >,
  now: Date,
): number {
  const res = db
    .prepare(
      `INSERT INTO item_waits (zone_id, item_id, briefing_id, drop_id, issues, diagnosis,
         instruction, park_reason, state, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
    )
    .run(
      w.zoneId,
      w.itemId,
      w.briefingId,
      w.dropId,
      JSON.stringify(w.issues),
      w.diagnosis,
      w.instruction,
      w.parkReason,
      now.toISOString(),
    );
  return Number(res.lastInsertRowid);
}

export function getItemWait(db: Db, id: number): ItemWait | undefined {
  const r = db.prepare(`SELECT ${WAIT_COLS} FROM item_waits WHERE id = ?`).get(id) as
    | ItemWaitRow
    | undefined;
  return r && waitFromRow(r);
}

/** The item's newest wait, ended or not. */
export function lastItemWait(db: Db, itemId: number): ItemWait | undefined {
  const r = db
    .prepare(`SELECT ${WAIT_COLS} FROM item_waits WHERE item_id = ? ORDER BY id DESC LIMIT 1`)
    .get(itemId) as ItemWaitRow | undefined;
  return r && waitFromRow(r);
}

/** Every wait of the item, oldest first. */
export function listItemWaits(db: Db, itemId: number): ItemWait[] {
  return (
    db
      .prepare(`SELECT ${WAIT_COLS} FROM item_waits WHERE item_id = ? ORDER BY id`)
      .all(itemId) as ItemWaitRow[]
  ).map(waitFromRow);
}

/** The zone's waits not yet ended, oldest first; `states` narrows them. */
export function listOpenItemWaits(
  db: Db,
  zoneId: string,
  states: readonly ItemWaitState[] = ['pending', 'waiting', 'waking'],
): ItemWait[] {
  return (
    db
      .prepare(
        `SELECT ${WAIT_COLS} FROM item_waits
           WHERE zone_id = ? AND state IN (SELECT value FROM json_each(?)) ORDER BY id`,
      )
      .all(zoneId, JSON.stringify(states)) as ItemWaitRow[]
  ).map(waitFromRow);
}

/**
 * Moves a wait from `from` to `to`, stamping `checked_at` (and `ended_at` when it ends) with the
 * outcome and reason given. Returns false, changing nothing, when it was no longer `from`: of two
 * passes, only one moves it.
 */
export function moveItemWait(
  db: Db,
  id: number,
  from: ItemWaitState,
  to: ItemWaitState,
  now: Date,
  end: { outcome?: ItemWaitOutcome; reason?: string } = {},
): boolean {
  const at = now.toISOString();
  return (
    db
      .prepare(
        `UPDATE item_waits SET state = ?, checked_at = ?, ended_at = ?, outcome = ?, reason = ?
           WHERE id = ? AND state = ?`,
      )
      .run(to, at, to === 'ended' ? at : null, end.outcome ?? null, end.reason ?? null, id, from)
      .changes === 1
  );
}
