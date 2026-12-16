import {
  compareReleaseVersions,
  type ImagePolicy,
  parseReleaseVersion,
  type TrooperEvent,
} from '@jumpmaster/protocol';
import { type IssueComments, parseComments } from '../issue-comments.js';
import { STICK_GONE_MS } from '../stick-gone.js';
import { defang } from '../terminal.js';
import type { Db } from './open.js';

export type WorkItemState = 'ready' | 'in_flight' | 'pr_open' | 'parked' | 'done';
export type DropState =
  | 'queued'
  | 'leased'
  | 'running'
  | 'push_pending'
  | 'succeeded'
  | 'failed'
  | 'lost'
  | 'cancelled';

/**
 * The states in which a drop holds its item (and its branch): nothing else may start on it. A pending
 * push is one of them.
 */
export const ACTIVE_DROP_STATES = ['queued', 'leased', 'running', 'push_pending'] as const;

/** `ACTIVE_DROP_STATES` as an SQL list, e.g. for `state IN (${ACTIVE_STATES_SQL})`. */
export const ACTIVE_STATES_SQL = ACTIVE_DROP_STATES.map((s) => `'${s}'`).join(', ');

/** How long an unrevoked grant reservation blocks another grant for the same drop. */
export const GRANT_HOLD_MS = 15 * 60_000;

/** How long a pending push is kept before it is given up on. */
export const PUSH_RETENTION_MS = 24 * 3_600_000;

/** How long after it went `lost` a drop that had reached `running` may still be salvaged. */
export const RECLAIM_WINDOW_MS = 15 * 60_000;

export type PushKind = 'final' | 'checkpoint' | 'salvage';

export interface DropZoneRow {
  id: string;
  repo: string;
  defaultBranch: string;
  configJson: string;
}

export interface WorkItem {
  id: number;
  dropZoneId: string;
  issueNumber: number;
  title: string;
  body: string;
  author: string;
  priority: number;
  isFix: boolean;
  issueCreatedAt: string;
  state: WorkItemState;
  reason: string | null;
  prNumber: number | null;
  retryLabelSeen: boolean;
  waitingSince: string | null;
  /** Open native "blocked by" links; a ready item with any is never started. */
  blockedBy: string[];
  /** The issue's kept comments as sync last read them (#957); none until read. */
  comments: IssueComments;
}

export type NewWorkItem = Omit<
  WorkItem,
  | 'id'
  | 'state'
  | 'reason'
  | 'prNumber'
  | 'retryLabelSeen'
  | 'waitingSince'
  | 'blockedBy'
  | 'comments'
> & {
  blockedBy?: string[];
  /** Absent: the stored comments stay (a failed read changes nothing). */
  comments?: IssueComments;
};

export interface Drop {
  id: string;
  dropZoneId: string;
  /** Null for a crew drop, which works for the zone rather than one work item. */
  workItemId: number | null;
  role: string;
  state: DropState;
  stickId: string | null;
  epoch: number;
  leaseExpiresAt: string | null;
  promptVersion: string | null;
  image: string | null;
  resultJson: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  fingerprint: string | null;
  prNumber: number | null;
  headSha: string | null;
  inputJson: string | null;
  /** Comma-separated AttemptKeys the enqueue charged, e.g. `resolve,resolve_total`. */
  chargedKey: string | null;
  /** The model the payload asked for (set when the drop is leased). */
  requestedModel: string | null;
  /** The model that actually served the drop, as its result reported. */
  servedModel: string | null;
  /** Why a review ran on Fable (#836), recorded with requestedModel; null otherwise. */
  fableReason: string | null;
  /** Set when the drop went `push_pending`: what its push container is to push. */
  pushKind: PushKind | null;
  pushExpectSha: string | null;
  /** ISO time after which a pending push is given up on. */
  pushDeadline: string | null;
  /** Stamped on the first heartbeat that moved the drop to `running`. */
  runningAt: string | null;
  /** 1 once the result's usage has been applied (a push-requested result applies it early). */
  usageApplied: number;
  /** 1 when the drop held the usage probe at the time its usage was applied. */
  wasProbe: number;
  /**
   * For a rate-limited result: 1 when usage was paused as its usage was applied (a requeue is
   * due), 0 when not; null when not decided (any other result, or applied before v23).
   */
  rateLimitRequeue: number | null;
}

export type NewDrop = Pick<Drop, 'id' | 'dropZoneId' | 'workItemId' | 'role' | 'state'> &
  Partial<
    Pick<
      Drop,
      | 'stickId'
      | 'epoch'
      | 'leaseExpiresAt'
      | 'promptVersion'
      | 'image'
      | 'createdAt'
      | 'fingerprint'
      | 'prNumber'
      | 'headSha'
      | 'inputJson'
      | 'chargedKey'
    >
  >;

export type DropPatch = Partial<Omit<Drop, 'id' | 'dropZoneId' | 'workItemId' | 'createdAt'>>;

export interface StoredEvent {
  seq: number;
  ts: string;
  kind: TrooperEvent['kind'];
  data: Record<string, unknown>;
}

export interface Stick {
  id: string;
  name: string;
  tokenHash: string;
  slots: number;
  lastSeenAt: string | null;
  createdAt: string;
  /** As advertised on its last enroll or lease (v15). */
  capabilities: string[];
  imagePolicy: ImagePolicy;
  version: string | null;
  pinnedImages: string[];
  /** The trooper count the operator set (v26); null: the enrolled `slots`. */
  desiredSlots: number | null;
  /** The ceiling the stick last reported (v26); null: too old to report one. */
  maxSlots: number | null;
  /** Enrolled from an Auto invite (v28): its ceiling governs while no count is set. */
  autoSlots: boolean;
  /** The Docker engine version it last reported (v28); null: none yet. */
  dockerVersion: string | null;
  /** The free space on its drop volumes it last measured (v28); null: unmeasured. */
  freeBytes: number | null;
  /**
   * The egress ceiling it last reported (v62, #780); null: none. A stored value that doesn't
   * parse reads as `[]`, a ceiling that covers nothing.
   */
  egressCeiling: string[] | null;
}

/** The most troopers a stick will run: what it reported, or its enrolled `slots` for an old one. */
export const stickCeiling = (s: Pick<Stick, 'slots' | 'maxSlots'>): number => s.maxSlots ?? s.slots;

/**
 * How many troopers a stick runs at once: the operator's count, capped. With none set, its
 * ceiling when it enrolled from an Auto invite (issue #138), else its enrolled count.
 */
export const effectiveSlots = (
  s: Pick<Stick, 'slots' | 'maxSlots' | 'desiredSlots'> & { autoSlots?: boolean },
): number => Math.min(s.desiredSlots ?? (s.autoSlots ? stickCeiling(s) : s.slots), stickCeiling(s));

const wallClock = () => new Date().toISOString();
const iso = (now?: Date) => (now ? now.toISOString() : wallClock());

const WORK_ITEM_COLS = `id, drop_zone_id AS dropZoneId, issue_number AS issueNumber, title, body, author,
  priority, is_fix AS isFix, issue_created_at AS issueCreatedAt, state, reason, pr_number AS prNumber,
  retry_label_seen AS retryLabelSeen, waiting_since AS waitingSince, blocked_by AS blockedBy,
  comments_json AS comments`;

const DROP_COLS = `id, drop_zone_id AS dropZoneId, work_item_id AS workItemId, role, state, stick_id AS stickId,
  epoch, lease_expires_at AS leaseExpiresAt, prompt_version AS promptVersion, image,
  result_json AS resultJson, created_at AS createdAt, started_at AS startedAt, finished_at AS finishedAt,
  fingerprint, pr_number AS prNumber, head_sha AS headSha, input_json AS inputJson, charged_key AS chargedKey,
  requested_model AS requestedModel, served_model AS servedModel, fable_reason AS fableReason,
  push_kind AS pushKind,
  push_expect_sha AS pushExpectSha, push_deadline AS pushDeadline, running_at AS runningAt,
  usage_applied AS usageApplied, was_probe AS wasProbe,
  rate_limit_requeue AS rateLimitRequeue`;

type WorkItemRow = Omit<WorkItem, 'isFix' | 'retryLabelSeen' | 'blockedBy' | 'comments'> & {
  isFix: number;
  retryLabelSeen: number;
  blockedBy: string;
  comments: string | null;
};
const toWorkItem = (r: WorkItemRow): WorkItem => ({
  ...r,
  isFix: r.isFix === 1,
  retryLabelSeen: r.retryLabelSeen === 1,
  blockedBy: JSON.parse(r.blockedBy) as string[],
  comments: parseComments(r.comments),
});

export function upsertDropZone(db: Db, z: DropZoneRow): void {
  db.prepare(
    `INSERT INTO drop_zones (id, repo, default_branch, config_json)
     VALUES (@id, @repo, @defaultBranch, @configJson)
     ON CONFLICT(id) DO UPDATE SET repo = excluded.repo,
       default_branch = excluded.default_branch, config_json = excluded.config_json`,
  ).run(z);
}

export function setDropZoneDefaultBranch(db: Db, id: string, defaultBranch: string): void {
  db.prepare('UPDATE drop_zones SET default_branch = ? WHERE id = ?').run(defaultBranch, id);
}

/**
 * Inserts a new ready work item, or refreshes issue fields of an existing one. A refresh keeps the
 * state and `updated_at`: that is when the state last changed, which `syncParkBriefings` reads as
 * when the item parked (a refresh every pass would pass for a fresh park and re-brief it).
 */
export function upsertWorkItem(db: Db, w: NewWorkItem, now?: Date): WorkItem {
  const row = db
    .prepare(
      `INSERT INTO work_items (drop_zone_id, issue_number, title, body, author, priority, is_fix,
         issue_created_at, blocked_by, comments_json, updated_at)
       VALUES (@dropZoneId, @issueNumber, @title, @body, @author, @priority, @isFix, @issueCreatedAt,
         @blockedBy, @comments, @updatedAt)
       ON CONFLICT(drop_zone_id, issue_number) DO UPDATE SET title = excluded.title, body = excluded.body,
         author = excluded.author, priority = excluded.priority, is_fix = excluded.is_fix,
         issue_created_at = excluded.issue_created_at, blocked_by = excluded.blocked_by,
         comments_json = COALESCE(excluded.comments_json, work_items.comments_json)
       RETURNING ${WORK_ITEM_COLS}`,
    )
    .get({
      dropZoneId: w.dropZoneId,
      issueNumber: w.issueNumber,
      title: w.title,
      body: w.body,
      author: w.author,
      priority: w.priority,
      isFix: w.isFix ? 1 : 0,
      issueCreatedAt: w.issueCreatedAt,
      blockedBy: JSON.stringify(w.blockedBy ?? []),
      comments: w.comments ? JSON.stringify(w.comments) : null,
      updatedAt: iso(now),
    }) as WorkItemRow;
  return toWorkItem(row);
}

export function listWorkItems(db: Db, zoneId: string, state?: WorkItemState): WorkItem[] {
  const rows = db
    .prepare(
      `SELECT ${WORK_ITEM_COLS} FROM work_items
       WHERE drop_zone_id = @zoneId AND (@state IS NULL OR state = @state) ORDER BY id`,
    )
    .all({ zoneId, state: state ?? null }) as WorkItemRow[];
  return rows.map(toWorkItem);
}

/** A zone's work item for an issue number, if it has one. */
export function findWorkItem(db: Db, zoneId: string, issueNumber: number): WorkItem | undefined {
  const row = db
    .prepare(`SELECT ${WORK_ITEM_COLS} FROM work_items WHERE drop_zone_id = ? AND issue_number = ?`)
    .get(zoneId, issueNumber) as WorkItemRow | undefined;
  return row && toWorkItem(row);
}

export function getWorkItem(db: Db, id: number): WorkItem | undefined {
  const row = db.prepare(`SELECT ${WORK_ITEM_COLS} FROM work_items WHERE id = ?`).get(id) as
    | WorkItemRow
    | undefined;
  return row && toWorkItem(row);
}

export function setWorkItemState(
  db: Db,
  id: number,
  state: WorkItemState,
  reason?: string,
  now?: Date,
): void {
  db.prepare('UPDATE work_items SET state = ?, reason = ?, updated_at = ? WHERE id = ?').run(
    state,
    reason ?? null,
    iso(now),
    id,
  );
}

/** Sets the reason alone, leaving the state and `updated_at` as they are. */
export function setWorkItemReason(db: Db, id: number, reason: string | null): void {
  db.prepare('UPDATE work_items SET reason = ? WHERE id = ?').run(reason, id);
}

/**
 * Stores the files an open PR changes (#291): a sorted, de-duplicated path list, or null when
 * unknown (a list GitHub cut short).
 */
export function setWorkItemPrFiles(db: Db, id: number, paths: readonly string[] | null): void {
  const json = paths === null ? null : JSON.stringify([...new Set(paths)].sort());
  db.prepare('UPDATE work_items SET pr_files = ? WHERE id = ?').run(json, id);
}

/** The stored file list of an item's open PR: null when unknown or never read. */
export function getWorkItemPrFiles(db: Db, id: number): string[] | null {
  const row = db.prepare('SELECT pr_files AS f FROM work_items WHERE id = ?').get(id) as
    | { f: string | null }
    | undefined;
  return row?.f ? (JSON.parse(row.f) as string[]) : null;
}

/** A zone's pr_open items with their PR number and stored file list (null: unknown), by item id. */
export function listOpenPrTouches(
  db: Db,
  zoneId: string,
): { itemId: number; prNumber: number | null; files: string[] | null }[] {
  const rows = db
    .prepare(
      `SELECT w.id AS itemId, COALESCE(p.number, w.pr_number) AS prNumber, w.pr_files AS files
         FROM work_items w LEFT JOIN pull_requests p ON p.work_item_id = w.id
        WHERE w.drop_zone_id = ? AND w.state = 'pr_open' ORDER BY w.id`,
    )
    .all(zoneId) as { itemId: number; prNumber: number | null; files: string | null }[];
  return rows.map((r) => ({ ...r, files: r.files ? (JSON.parse(r.files) as string[]) : null }));
}

export function setWaitingSince(db: Db, id: number, at: string | null): void {
  db.prepare('UPDATE work_items SET waiting_since = ? WHERE id = ?').run(at, id);
}

export function setRetryLabelSeen(db: Db, id: number, seen: boolean): void {
  db.prepare('UPDATE work_items SET retry_label_seen = ? WHERE id = ?').run(seen ? 1 : 0, id);
}

/** For a gate park: the newest review submittedAt seen, and when the item was last re-decided. */
export function getParkMark(
  db: Db,
  id: number,
): { reviewsSeen: string | null; checkedAt: string | null } {
  return (
    (db
      .prepare(
        'SELECT park_reviews_seen AS reviewsSeen, park_checked_at AS checkedAt FROM work_items WHERE id = ?',
      )
      .get(id) as { reviewsSeen: string | null; checkedAt: string | null } | undefined) ?? {
      reviewsSeen: null,
      checkedAt: null,
    }
  );
}

export function setParkMark(db: Db, id: number, reviewsSeen: string, checkedAt: Date): void {
  db.prepare('UPDATE work_items SET park_reviews_seen = ?, park_checked_at = ? WHERE id = ?').run(
    reviewsSeen,
    checkedAt.toISOString(),
    id,
  );
}

export type GateDetails = { scripts: string[]; tools: string[] };
export type GatePark = {
  itemId: number;
  prNumber: number;
  headSha: string;
  mergeBaseSha: string;
  details: GateDetails;
  /** When this content was first recorded (unchanged by re-recording the same judgement). */
  recordedAt: string;
};

/** Records what a gate park judged; recorded_at moves only when the judgement changes. */
export function recordGatePark(db: Db, p: Omit<GatePark, 'recordedAt'>, now: Date): void {
  db.prepare(
    `INSERT INTO gate_parks (item_id, pr_number, head_sha, merge_base_sha, details_json, recorded_at)
       VALUES (@itemId, @prNumber, @headSha, @mergeBaseSha, @detailsJson, @at)
     ON CONFLICT (item_id) DO UPDATE SET pr_number = excluded.pr_number,
       head_sha = excluded.head_sha, merge_base_sha = excluded.merge_base_sha,
       details_json = excluded.details_json, recorded_at = excluded.recorded_at
     WHERE pr_number IS NOT excluded.pr_number OR head_sha IS NOT excluded.head_sha
       OR merge_base_sha IS NOT excluded.merge_base_sha
       OR details_json IS NOT excluded.details_json`,
  ).run({
    itemId: p.itemId,
    prNumber: p.prNumber,
    headSha: p.headSha,
    mergeBaseSha: p.mergeBaseSha,
    detailsJson: JSON.stringify(p.details),
    at: now.toISOString(),
  });
}

export function getGatePark(db: Db, itemId: number): GatePark | undefined {
  const r = db
    .prepare(
      `SELECT item_id AS itemId, pr_number AS prNumber, head_sha AS headSha,
         merge_base_sha AS mergeBaseSha, details_json AS detailsJson, recorded_at AS recordedAt
         FROM gate_parks WHERE item_id = ?`,
    )
    .get(itemId) as (Omit<GatePark, 'details'> & { detailsJson: string }) | undefined;
  if (!r) return undefined;
  const { detailsJson, ...rest } = r;
  return { ...rest, details: JSON.parse(detailsJson) as GateDetails };
}

/**
 * Command's allowance of one judged diff: the head, the merge base it was judged against, and the
 * digest of every change listed (gateDigest).
 */
export type GateAllowance = {
  itemId: number;
  prNumber: number;
  headSha: string;
  mergeBaseSha: string;
  digest: string;
  ruledAt: string;
  rulingId: number;
  /** The head this allowance was carried from (main merged in, the branch unchanged), or null. */
  carriedFromHead: string | null;
};

const GATE_ALLOWANCE_COLUMNS = `item_id AS itemId, pr_number AS prNumber, head_sha AS headSha,
  merge_base_sha AS mergeBaseSha, reason_digest AS digest, ruled_at AS ruledAt,
  ruling_id AS rulingId, carried_from_head AS carriedFromHead`;

/**
 * Records Command's allowance of `headSha`'s gate changes. Repeating the same allowance is a no-op
 * (the first ruled_at kept); a later ruling on the same head for another judgement replaces it
 * (a carried row included: it is then Command's own ruling on that head).
 */
export function recordGateAllowance(
  db: Db,
  a: Omit<GateAllowance, 'ruledAt' | 'carriedFromHead'>,
  now: Date,
): void {
  db.prepare(
    `INSERT INTO gate_allowances (item_id, pr_number, head_sha, merge_base_sha, reason_digest,
       ruled_at, ruling_id) VALUES (@itemId, @prNumber, @headSha, @mergeBaseSha, @digest, @at,
       @rulingId)
     ON CONFLICT (item_id, pr_number, head_sha) DO UPDATE SET merge_base_sha = excluded.merge_base_sha,
       reason_digest = excluded.reason_digest, ruled_at = excluded.ruled_at,
       ruling_id = excluded.ruling_id, carried_from_head = NULL
     WHERE merge_base_sha IS NOT excluded.merge_base_sha
       OR reason_digest IS NOT excluded.reason_digest`,
  ).run({ ...a, at: now.toISOString() });
}

/** Command's allowance for exactly this item, PR and head, if any. */
export function getGateAllowance(
  db: Db,
  itemId: number,
  prNumber: number,
  headSha: string,
): GateAllowance | undefined {
  return db
    .prepare(
      `SELECT ${GATE_ALLOWANCE_COLUMNS}
         FROM gate_allowances WHERE item_id = ? AND pr_number = ? AND head_sha = ?`,
    )
    .get(itemId, prNumber, headSha) as GateAllowance | undefined;
}

/** The item's newest allowance on any head of PR `prNumber`, carried rows included. */
export function newestGateAllowance(
  db: Db,
  itemId: number,
  prNumber: number,
): GateAllowance | undefined {
  return db
    .prepare(
      `SELECT ${GATE_ALLOWANCE_COLUMNS}
         FROM gate_allowances WHERE item_id = ? AND pr_number = ?
         ORDER BY ruled_at DESC, rowid DESC LIMIT 1`,
    )
    .get(itemId, prNumber) as GateAllowance | undefined;
}

/**
 * Carries Command's allowance `from` to `headSha` on `mergeBaseSha`: a new row keeping the ruling
 * and digest, naming the source head. A row already on that head (another pass carried it, or
 * Command ruled on it) is left as it is.
 */
export function carryGateAllowance(
  db: Db,
  from: GateAllowance,
  to: { headSha: string; mergeBaseSha: string },
  now: Date,
): void {
  db.prepare(
    `INSERT INTO gate_allowances (item_id, pr_number, head_sha, merge_base_sha, reason_digest,
       ruled_at, ruling_id, carried_from_head)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (item_id, pr_number, head_sha) DO NOTHING`,
  ).run(
    from.itemId,
    from.prNumber,
    to.headSha,
    to.mergeBaseSha,
    from.digest,
    now.toISOString(),
    from.rulingId,
    from.headSha,
  );
}

export function insertDrop(db: Db, d: NewDrop, now?: Date): void {
  db.prepare(
    `INSERT INTO drops (id, drop_zone_id, work_item_id, role, state, stick_id, epoch, lease_expires_at,
       prompt_version, image, created_at, fingerprint, pr_number, head_sha, input_json, charged_key)
     VALUES (@id, @dropZoneId, @workItemId, @role, @state, @stickId, @epoch, @leaseExpiresAt,
       @promptVersion, @image, @createdAt, @fingerprint, @prNumber, @headSha, @inputJson, @chargedKey)`,
  ).run({
    stickId: null,
    epoch: 0,
    leaseExpiresAt: null,
    promptVersion: null,
    image: null,
    fingerprint: null,
    prNumber: null,
    headSha: null,
    inputJson: null,
    chargedKey: null,
    createdAt: iso(now),
    ...d,
  });
}

export function getDrop(db: Db, id: string): Drop | undefined {
  return db.prepare(`SELECT ${DROP_COLS} FROM drops WHERE id = ?`).get(id) as Drop | undefined;
}

const DROP_COLUMN: Record<keyof DropPatch, string> = {
  role: 'role',
  state: 'state',
  stickId: 'stick_id',
  epoch: 'epoch',
  leaseExpiresAt: 'lease_expires_at',
  promptVersion: 'prompt_version',
  image: 'image',
  resultJson: 'result_json',
  startedAt: 'started_at',
  finishedAt: 'finished_at',
  fingerprint: 'fingerprint',
  prNumber: 'pr_number',
  headSha: 'head_sha',
  inputJson: 'input_json',
  chargedKey: 'charged_key',
  requestedModel: 'requested_model',
  servedModel: 'served_model',
  fableReason: 'fable_reason',
  pushKind: 'push_kind',
  pushExpectSha: 'push_expect_sha',
  pushDeadline: 'push_deadline',
  runningAt: 'running_at',
  usageApplied: 'usage_applied',
  wasProbe: 'was_probe',
  rateLimitRequeue: 'rate_limit_requeue',
};

export function updateDrop(db: Db, id: string, patch: DropPatch): void {
  const keys = (Object.keys(patch) as (keyof DropPatch)[]).filter((k) => patch[k] !== undefined);
  if (keys.length === 0) return;
  const sets = keys.map((k) => `${DROP_COLUMN[k]} = @${k}`).join(', ');
  db.prepare(`UPDATE drops SET ${sets} WHERE id = @id`).run({ ...patch, id });
  if (patch.state !== undefined && ENDED_NOT_LOST.has(patch.state)) clearLostStreak(db, id);
}

const ENDED_NOT_LOST: ReadonlySet<string> = new Set(['succeeded', 'failed', 'cancelled']);

/** A drop of the item ended other than lost: the run of lost ones (`lost` attempts) is over. */
export function clearLostStreak(db: Db, dropId: string): void {
  db.prepare(
    `DELETE FROM attempts WHERE key = 'lost'
       AND work_item_id = (SELECT work_item_id FROM drops WHERE id = ?)`,
  ).run(dropId);
}

/**
 * An egress event as stored: its host and decision with each terminal control replaced by `?`
 * (issue #264). The proxy records a refused request's Host verbatim, and an agent chooses it.
 */
function storedData(e: TrooperEvent): unknown {
  if (e.kind !== 'egress' || e.data === null || typeof e.data !== 'object') return e.data;
  const data = { ...(e.data as Record<string, unknown>) };
  for (const k of ['host', 'decision'])
    if (typeof data[k] === 'string') data[k] = defang(data[k] as string);
  return data;
}

/** Appends events after the drop's current highest seq (seq starts at 1), atomically. */
export function appendEvents(db: Db, dropId: string, events: TrooperEvent[]): void {
  const max = db.prepare('SELECT COALESCE(MAX(seq), 0) AS m FROM drop_events WHERE drop_id = ?');
  const ins = db.prepare(
    'INSERT INTO drop_events (drop_id, seq, ts, kind, data_json) VALUES (?, ?, ?, ?, ?)',
  );
  db.transaction(() => {
    let seq = (max.get(dropId) as { m: number }).m;
    for (const e of events) ins.run(dropId, ++seq, e.ts, e.kind, JSON.stringify(storedData(e)));
  })();
}

export function listEvents(db: Db, dropId: string): StoredEvent[] {
  const rows = db
    .prepare(
      'SELECT seq, ts, kind, data_json AS dataJson FROM drop_events WHERE drop_id = ? ORDER BY seq',
    )
    .all(dropId) as { seq: number; ts: string; kind: StoredEvent['kind']; dataJson: string }[];
  return rows.map((r) => ({ seq: r.seq, ts: r.ts, kind: r.kind, data: JSON.parse(r.dataJson) }));
}

/** What a stick advertises; an advert without `egressCeiling` reports none (null). */
type StickAdvert = Pick<Stick, 'capabilities' | 'imagePolicy' | 'version' | 'pinnedImages'> &
  Partial<Pick<Stick, 'egressCeiling'>>;
const NO_ADVERT: StickAdvert = {
  capabilities: [],
  imagePolicy: 'allowlist',
  version: null,
  pinnedImages: [],
  egressCeiling: null,
};
const advertParams = (a: StickAdvert) => ({
  caps: JSON.stringify(a.capabilities),
  policy: a.imagePolicy,
  version: a.version,
  pinned: JSON.stringify(a.pinnedImages),
  ceiling: a.egressCeiling == null ? null : JSON.stringify(a.egressCeiling),
});

export function insertStick(
  db: Db,
  s: Pick<Stick, 'id' | 'name' | 'tokenHash' | 'slots'> &
    Partial<StickAdvert> & { desiredSlots?: number | null; autoSlots?: boolean },
): void {
  const { id, name, tokenHash, slots, desiredSlots, autoSlots, ...advert } = s;
  db.prepare(
    `INSERT INTO sticks (id, name, token_hash, slots, created_at, capabilities_json, image_policy,
       version, pinned_json, egress_ceiling_json, desired_slots, auto_slots)
     VALUES (@id, @name, @tokenHash, @slots, @createdAt, @caps, @policy, @version, @pinned,
       @ceiling, @desiredSlots, @autoSlots)`,
  ).run({
    id,
    name,
    tokenHash,
    slots,
    desiredSlots: desiredSlots ?? null,
    autoSlots: autoSlots ? 1 : 0,
    createdAt: wallClock(),
    ...advertParams({ ...NO_ADVERT, ...advert }),
  });
}

/**
 * Records what the stick advertised on this lease, and that it was seen now. `maxSlots` and
 * `slots` (its starting count), when the stick reports them, replace the stored ceiling and
 * enrolled count; an older stick's lease leaves them as they were.
 */
export function stampStick(
  db: Db,
  id: string,
  advert: StickAdvert,
  now: Date,
  counts: {
    maxSlots?: number | undefined;
    slots?: number | undefined;
    /** The health it reported (issue #138); absent, the stored health stays. */
    health?: { docker: string; freeBytes: number | null } | undefined;
  } = {},
): void {
  db.prepare(
    `UPDATE sticks SET last_seen_at = @now, capabilities_json = @caps, image_policy = @policy,
       version = @version, pinned_json = @pinned, egress_ceiling_json = @ceiling,
       max_slots = COALESCE(@maxSlots, max_slots),
       slots = COALESCE(@slots, slots),
       docker_version = CASE WHEN @hasHealth THEN @docker ELSE docker_version END,
       free_bytes = CASE WHEN @hasHealth THEN @freeBytes ELSE free_bytes END
     WHERE id = @id`,
  ).run({
    id,
    now: now.toISOString(),
    maxSlots: counts.maxSlots ?? null,
    slots: counts.slots ?? null,
    hasHealth: counts.health ? 1 : 0,
    docker: counts.health?.docker ?? null,
    freeBytes: counts.health?.freeBytes ?? null,
    ...advertParams(advert),
  });
}

/** Sets the operator's trooper count for a stick (the caller checks it against the ceiling). */
export function setStickDesiredSlots(db: Db, id: string, slots: number): void {
  db.prepare('UPDATE sticks SET desired_slots = ? WHERE id = ?').run(slots, id);
}

/** Drops holding one of the stick's lease slots now (leased or running; a pending push holds none). */
export function liveDropsOn(db: Db, stickId: string): number {
  return (
    db
      .prepare(
        `SELECT COUNT(*) AS n FROM drops WHERE stick_id = ? AND state IN ('leased','running')`,
      )
      .get(stickId) as { n: number }
  ).n;
}

const STICK_COLS = `id, name, token_hash AS tokenHash, slots, last_seen_at AS lastSeenAt,
  created_at AS createdAt, capabilities_json AS capabilitiesJson, image_policy AS imagePolicy,
  version, pinned_json AS pinnedJson, desired_slots AS desiredSlots, max_slots AS maxSlots,
  auto_slots AS autoSlots, docker_version AS dockerVersion, free_bytes AS freeBytes,
  egress_ceiling_json AS egressCeilingJson`;
type StickRow = Omit<Stick, 'capabilities' | 'pinnedImages' | 'autoSlots' | 'egressCeiling'> & {
  capabilitiesJson: string;
  pinnedJson: string;
  autoSlots: number;
  egressCeilingJson: string | null;
};
const parseList = (json: string): string[] => {
  try {
    const v: unknown = JSON.parse(json);
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
};
/** A stored ceiling: null is none; anything that isn't a JSON array reads as `[]` (covers nothing). */
const parseCeiling = (json: string | null): string[] | null =>
  json === null ? null : parseList(json);
const toStick = ({ capabilitiesJson, pinnedJson, egressCeilingJson, ...r }: StickRow): Stick => ({
  ...r,
  egressCeiling: parseCeiling(egressCeilingJson),
  // Anything but an exact 'signed' reads as the weaker policy.
  imagePolicy: r.imagePolicy === 'signed' ? 'signed' : 'allowlist',
  capabilities: parseList(capabilitiesJson),
  pinnedImages: parseList(pinnedJson),
  autoSlots: r.autoSlots === 1,
});

export function getStickByTokenHash(db: Db, tokenHash: string): Stick | undefined {
  const row = db
    .prepare(`SELECT ${STICK_COLS} FROM sticks WHERE token_hash = ? AND removed_at IS NULL`)
    .get(tokenHash) as StickRow | undefined;
  return row ? toStick(row) : undefined;
}

export function getStick(db: Db, id: string): Stick | undefined {
  const row = db
    .prepare(`SELECT ${STICK_COLS} FROM sticks WHERE id = ? AND removed_at IS NULL`)
    .get(id) as StickRow | undefined;
  return row ? toStick(row) : undefined;
}

/**
 * A stick by id, or else by name: `ambiguous` when several share the name (each needs its id).
 */
export function findStick(db: Db, idOrName: string): Stick | 'ambiguous' | undefined {
  const byId = getStick(db, idOrName);
  if (byId) return byId;
  const rows = db
    .prepare(`SELECT ${STICK_COLS} FROM sticks WHERE name = ? AND removed_at IS NULL LIMIT 2`)
    .all(idOrName) as StickRow[];
  if (rows.length > 1) return 'ambiguous';
  return rows[0] ? toStick(rows[0]) : undefined;
}

/** Every enrolled stick not removed, most recently seen first. */
export function listSticks(db: Db): Stick[] {
  return (
    db
      .prepare(
        `SELECT ${STICK_COLS} FROM sticks WHERE removed_at IS NULL ORDER BY last_seen_at IS NULL, last_seen_at DESC, name`,
      )
      .all() as StickRow[]
  ).map(toStick);
}

/** A zone's active drops (queued, leased, running or push_pending), oldest first. */
export function listActiveDrops(db: Db, zoneId: string): Drop[] {
  return db
    .prepare(
      `SELECT ${DROP_COLS} FROM drops WHERE drop_zone_id = ? AND state IN (${ACTIVE_STATES_SQL})
       ORDER BY created_at, id`,
    )
    .all(zoneId) as Drop[];
}

/** Drops newest first, optionally of one zone, one work item and some states, at most `limit`. */
export function listDrops(
  db: Db,
  f: {
    zoneId?: string;
    workItemId?: number;
    states?: readonly DropState[];
    /** Issue work (a work item), crew (no work item, not the doctor), or the doctor's drops. */
    kind?: 'work' | 'crew' | 'doctor';
    limit: number;
  },
): Drop[] {
  const where: string[] = [];
  const args: (string | number)[] = [];
  if (f.zoneId !== undefined) {
    where.push('drop_zone_id = ?');
    args.push(f.zoneId);
  }
  if (f.workItemId !== undefined) {
    where.push('work_item_id = ?');
    args.push(f.workItemId);
  }
  if (f.states !== undefined) {
    where.push(`state IN (${f.states.map(() => '?').join(', ') || 'NULL'})`);
    args.push(...f.states);
  }
  if (f.kind === 'work') where.push('work_item_id IS NOT NULL');
  if (f.kind === 'crew') where.push("work_item_id IS NULL AND role != 'doctor'");
  if (f.kind === 'doctor') where.push("work_item_id IS NULL AND role = 'doctor'");
  return db
    .prepare(
      `SELECT ${DROP_COLS} FROM drops ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
       ORDER BY created_at DESC, id LIMIT ?`,
    )
    .all(...args, f.limit) as Drop[];
}

export function latestRateLimitEvent(db: Db): (StoredEvent & { dropId: string }) | undefined {
  const r = db
    .prepare(
      `SELECT drop_id AS dropId, seq, ts, kind, data_json AS dataJson FROM drop_events
       WHERE kind = 'rate_limit' ORDER BY ts DESC, seq DESC LIMIT 1`,
    )
    .get() as
    | { dropId: string; seq: number; ts: string; kind: StoredEvent['kind']; dataJson: string }
    | undefined;
  return (
    r && { dropId: r.dropId, seq: r.seq, ts: r.ts, kind: r.kind, data: JSON.parse(r.dataJson) }
  );
}

export function activeDropFor(db: Db, itemId: number): Drop | undefined {
  return db
    .prepare(
      `SELECT ${DROP_COLS} FROM drops
       WHERE work_item_id = ? AND state IN (${ACTIVE_STATES_SQL})`,
    )
    .get(itemId) as Drop | undefined;
}

/**
 * The one reclaim predicate (Ruling 10, as ledgered): a `lost` drop that had reached `running` and
 * was lost no more than `RECLAIM_WINDOW_MS` ago, so its stick may still salvage it. `alias` names
 * the `drops` row; the statement binds `@reclaimCutoff` to `reclaimCutoff(now)`. A drop given up on
 * (retention expiry, a salvage that found nothing) has `running_at` cleared and never matches.
 */
export const reclaimableSql = (alias: string): string =>
  `(${alias}.state = 'lost' AND ${alias}.running_at IS NOT NULL
    AND ${alias}.finished_at >= @reclaimCutoff)`;

/** The `@reclaimCutoff` binding for `reclaimableSql` at `now`. */
export const reclaimCutoff = (now: Date): string =>
  new Date(now.getTime() - RECLAIM_WINDOW_MS).toISOString();

/** Whether this drop may still be salvaged at `now` (`reclaimableSql`). */
export function isReclaimable(db: Db, dropId: string, now: Date): boolean {
  return (
    db
      .prepare(`SELECT 1 FROM drops d WHERE d.id = @id AND ${reclaimableSql('d')}`)
      .get({ id: dropId, reclaimCutoff: reclaimCutoff(now) }) !== undefined
  );
}

/**
 * The item's most recent drop that may still be salvaged (`reclaimableSql`). Callers deciding
 * whether to start work on an item treat it like `activeDropFor`: nothing else starts under it.
 */
export function reclaimableDropFor(db: Db, itemId: number, now: Date): Drop | undefined {
  return db
    .prepare(
      `SELECT ${DROP_COLS} FROM drops d WHERE d.work_item_id = @itemId AND ${reclaimableSql('d')}
       ORDER BY d.finished_at DESC, d.rowid DESC LIMIT 1`,
    )
    .get({ itemId, reclaimCutoff: reclaimCutoff(now) }) as Drop | undefined;
}

/**
 * The drop that keeps anything else from starting on the item at `now`: its active drop, or else
 * a lost one that may still be salvaged (Ruling 10). What `decide` and the reconciler wait on.
 */
export function holdingDropFor(db: Db, itemId: number, now: Date): Drop | undefined {
  return activeDropFor(db, itemId) ?? reclaimableDropFor(db, itemId, now);
}

// ---- M1: pull requests -------------------------------------------------------------------------

export type AttemptKey =
  | 'heal'
  | 'resolve'
  | 'resolve_total'
  | 'resume'
  | 'review'
  | 'no_change'
  /** A heal that changed nothing; `lastFingerprint` is the findings it could not act on. */
  | 'heal_no_change'
  | 'rate_limit'
  /** Resolves that ended in a carried verdict (a clean merge of the base), bounded by maxBaseSync. */
  | 'base_sync'
  /** Lost drops in a row whose charge was given back (`refundLost`), bounded by MAX_LOST_REFUNDS. */
  | 'lost';

/** Every attempt key, in the order the pages and the item focus list them. */
export const ATTEMPT_KEYS: readonly AttemptKey[] = [
  'heal',
  'resolve',
  'resolve_total',
  'resume',
  'review',
  'no_change',
  'heal_no_change',
  'rate_limit',
  'base_sync',
  'lost',
];

export interface PullRequestRow {
  workItemId: number;
  number: number;
  headRef: string;
  headSha: string;
  headFirstSeenAt: string;
  state: 'open' | 'closed' | 'merged';
  observedAt: string;
}

const PR_COLS = `work_item_id AS workItemId, number, head_ref AS headRef, head_sha AS headSha,
  head_first_seen_at AS headFirstSeenAt, state, observed_at AS observedAt`;

export function getPullRequest(db: Db, itemId: number): PullRequestRow | undefined {
  return db.prepare(`SELECT ${PR_COLS} FROM pull_requests WHERE work_item_id = ?`).get(itemId) as
    | PullRequestRow
    | undefined;
}

/**
 * Records the observed PR. `headFirstSeenAt` (the CI clock) is reset when `headSha` or `number`
 * changes; `pr_first_seen_at` (the merge-stall clock, #1038) only when `number` does. Mirrors
 * `number` into `work_items.pr_number` (a UI copy; `pull_requests` is authoritative).
 */
export function upsertPullRequest(
  db: Db,
  row: Omit<PullRequestRow, 'headFirstSeenAt' | 'observedAt'>,
  now: Date,
): void {
  const at = now.toISOString();
  db.transaction(() => {
    const prev = db
      .prepare('SELECT number FROM pull_requests WHERE work_item_id = ?')
      .get(row.workItemId) as { number: number } | undefined;
    // A verdict belongs to the PR it was posted on: a new PR (retry after a close) starts clean,
    // even at the same head SHA, and gets its own CI clock.
    const newPr = prev !== undefined && prev.number !== row.number;
    if (newPr) db.prepare('DELETE FROM verdicts WHERE work_item_id = ?').run(row.workItemId);
    db.prepare(
      `INSERT INTO pull_requests (work_item_id, number, head_ref, head_sha, head_first_seen_at, state,
         observed_at, pr_first_seen_at)
       VALUES (@workItemId, @number, @headRef, @headSha, @at, @state, @at, @at)
       ON CONFLICT(work_item_id) DO UPDATE SET number = excluded.number, head_ref = excluded.head_ref,
         head_first_seen_at = CASE
           WHEN pull_requests.head_sha = excluded.head_sha AND pull_requests.number = excluded.number
           THEN pull_requests.head_first_seen_at ELSE excluded.head_first_seen_at END,
         pr_first_seen_at = CASE
           WHEN pull_requests.number = excluded.number AND pull_requests.pr_first_seen_at IS NOT NULL
           THEN pull_requests.pr_first_seen_at ELSE excluded.pr_first_seen_at END,
         head_sha = excluded.head_sha, state = excluded.state, observed_at = excluded.observed_at`,
    ).run({ ...row, at });
    db.prepare('UPDATE work_items SET pr_number = ? WHERE id = ?').run(row.number, row.workItemId);
  })();
}

// ---- M1: verdicts ------------------------------------------------------------------------------

export interface VerdictRow {
  id: string;
  workItemId: number;
  headSha: string;
  decision: 'approve' | 'request_changes';
  forced: boolean;
  summary: string;
  findingsJson: string;
  gatesJson: string;
  createdAt: string;
}

const VERDICT_COLS = `id, work_item_id AS workItemId, head_sha AS headSha, decision, forced, summary,
  findings_json AS findingsJson, gates_json AS gatesJson, created_at AS createdAt`;

type VerdictDbRow = Omit<VerdictRow, 'forced'> & { forced: number };
const toVerdict = (r: VerdictDbRow): VerdictRow => ({ ...r, forced: r.forced === 1 });

/** Returns whether a row was inserted (false when a verdict with this id already exists). */
export function insertVerdict(db: Db, v: VerdictRow): boolean {
  const r = db
    .prepare(
      `INSERT OR IGNORE INTO verdicts (id, work_item_id, head_sha, decision, forced, summary,
         findings_json, gates_json, created_at)
       VALUES (@id, @workItemId, @headSha, @decision, @forced, @summary, @findingsJson, @gatesJson,
         @createdAt)`,
    )
    .run({ ...v, forced: v.forced ? 1 : 0 });
  return r.changes === 1;
}

export function latestVerdict(db: Db, itemId: number): VerdictRow | undefined {
  const r = db
    .prepare(
      `SELECT ${VERDICT_COLS} FROM verdicts WHERE work_item_id = ?
       ORDER BY created_at DESC, rowid DESC LIMIT 1`,
    )
    .get(itemId) as VerdictDbRow | undefined;
  return r && toVerdict(r);
}

/**
 * When a head carries a request-changes verdict, forgets every verdict on it so the next pass
 * reviews it afresh (a request-changes there outranks any later approve, so none may survive
 * alone). A head with only approvals is left as it is. Only the retry label calls this: the owner
 * may have waived a criterion in the issue. Returns whether anything was forgotten.
 */
export function clearRequestChangesOnHead(db: Db, itemId: number, headSha: string): boolean {
  const rc = db
    .prepare(
      `SELECT 1 FROM verdicts WHERE work_item_id = ? AND head_sha = ?
       AND decision = 'request_changes' LIMIT 1`,
    )
    .get(itemId, headSha);
  if (!rc) return false;
  db.prepare('DELETE FROM verdicts WHERE work_item_id = ? AND head_sha = ?').run(itemId, headSha);
  return true;
}

/** Every verdict on the item, oldest first (the order `latestVerdict` picks the last of). */
export function verdictsForItem(db: Db, itemId: number): VerdictRow[] {
  const rows = db
    .prepare(
      `SELECT ${VERDICT_COLS} FROM verdicts WHERE work_item_id = ? ORDER BY created_at, rowid`,
    )
    .all(itemId) as VerdictDbRow[];
  return rows.map(toVerdict);
}

export function verdictsForHead(db: Db, itemId: number, headSha: string): VerdictRow[] {
  const rows = db
    .prepare(
      `SELECT ${VERDICT_COLS} FROM verdicts WHERE work_item_id = ? AND head_sha = ?
       ORDER BY created_at, rowid`,
    )
    .all(itemId, headSha) as VerdictDbRow[];
  return rows.map(toVerdict);
}

// ---- M1: attempts ------------------------------------------------------------------------------

export function getAttempts(
  db: Db,
  itemId: number,
  key: AttemptKey,
): { count: number; lastFingerprint: string | null } {
  const r = db
    .prepare(
      'SELECT count, last_fingerprint AS lastFingerprint FROM attempts WHERE work_item_id = ? AND key = ?',
    )
    .get(itemId, key) as { count: number; lastFingerprint: string | null } | undefined;
  return r ?? { count: 0, lastFingerprint: null };
}

export function setAttempts(
  db: Db,
  itemId: number,
  key: AttemptKey,
  count: number,
  fingerprint: string | null,
): void {
  db.prepare(
    `INSERT INTO attempts (work_item_id, key, count, last_fingerprint) VALUES (?, ?, ?, ?)
     ON CONFLICT(work_item_id, key) DO UPDATE SET count = excluded.count,
       last_fingerprint = excluded.last_fingerprint`,
  ).run(itemId, key, count, fingerprint);
}

export function resetAttempts(db: Db, itemId: number): void {
  db.prepare('DELETE FROM attempts WHERE work_item_id = ?').run(itemId);
}

// ---- branch updates (#292) ---------------------------------------------------------------------

/** What came of asking the forge to merge `baseSha` into head `headSha` of an item's PR. */
export type BranchUpdateRow = { failures: number; outcome: 'updated' | 'conflict' | null };

export function getBranchUpdate(
  db: Db,
  itemId: number,
  headSha: string,
  baseSha: string,
): BranchUpdateRow | undefined {
  return db
    .prepare(
      `SELECT failures, outcome FROM branch_updates
       WHERE work_item_id = ? AND head_sha = ? AND base_sha = ?`,
    )
    .get(itemId, headSha, baseSha) as BranchUpdateRow | undefined;
}

/**
 * Sets the outcome for `(head, base)` once: returns false when one is already recorded (so a
 * caller charging on `updated` charges once).
 */
export function setBranchUpdateOutcome(
  db: Db,
  itemId: number,
  headSha: string,
  baseSha: string,
  outcome: 'updated' | 'conflict',
  now: Date,
): boolean {
  const r = db
    .prepare(
      `INSERT INTO branch_updates (work_item_id, head_sha, base_sha, failures, outcome, updated_at)
       VALUES (?, ?, ?, 0, ?, ?)
       ON CONFLICT(work_item_id, head_sha, base_sha) DO UPDATE SET
         outcome = excluded.outcome, updated_at = excluded.updated_at
       WHERE branch_updates.outcome IS NULL`,
    )
    .run(itemId, headSha, baseSha, outcome, now.toISOString());
  return r.changes === 1;
}

/** Counts one failed update request for `(head, base)`; returns the failures so far. */
export function addBranchUpdateFailure(
  db: Db,
  itemId: number,
  headSha: string,
  baseSha: string,
  now: Date,
): number {
  db.prepare(
    `INSERT INTO branch_updates (work_item_id, head_sha, base_sha, failures, updated_at)
     VALUES (?, ?, ?, 1, ?)
     ON CONFLICT(work_item_id, head_sha, base_sha) DO UPDATE SET
       failures = failures + 1, updated_at = excluded.updated_at`,
  ).run(itemId, headSha, baseSha, now.toISOString());
  return getBranchUpdate(db, itemId, headSha, baseSha)?.failures ?? 0;
}

/** Whether the forge brought head `headSha` up to date (with any base): it made the next head. */
export function forgeUpdatedFrom(db: Db, itemId: number, headSha: string): boolean {
  return (
    db
      .prepare(
        `SELECT 1 FROM branch_updates WHERE work_item_id = ? AND head_sha = ? AND outcome = 'updated'`,
      )
      .get(itemId, headSha) !== undefined
  );
}

/**
 * The bases the forge brought head `headSha` up to date with (outcome `updated`), oldest first: the
 * second parent a forge-made merge of that head may have (#1037).
 */
export function updatedBasesFrom(db: Db, itemId: number, headSha: string): string[] {
  const rows = db
    .prepare(
      `SELECT base_sha AS baseSha FROM branch_updates
       WHERE work_item_id = ? AND head_sha = ? AND outcome = 'updated' ORDER BY rowid`,
    )
    .all(itemId, headSha) as { baseSha: string }[];
  return rows.map((r) => r.baseSha);
}

// ---- check restarts (#1082) --------------------------------------------------------------------

/**
 * A pull request closed and reopened to make GitHub start the checks it never started for a head:
 * `closing` from before the close until the reopen succeeds, then `reopened`; `gave_up` after
 * `failures` reopens failed.
 */
export type CheckRestartState = 'closing' | 'reopened' | 'gave_up';
export type CheckRestartRow = {
  workItemId: number;
  headSha: string;
  state: CheckRestartState;
  failures: number;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
};

const CHECK_RESTART_COLS = `work_item_id AS workItemId, head_sha AS headSha, state, failures,
  last_error AS lastError, created_at AS createdAt, updated_at AS updatedAt`;

export function getCheckRestart(
  db: Db,
  itemId: number,
  headSha: string,
): CheckRestartRow | undefined {
  return db
    .prepare(
      `SELECT ${CHECK_RESTART_COLS} FROM check_restarts WHERE work_item_id = ? AND head_sha = ?`,
    )
    .get(itemId, headSha) as CheckRestartRow | undefined;
}

/** The item's restart still `closing` (any head), if one is. */
export function closingCheckRestart(db: Db, itemId: number): CheckRestartRow | undefined {
  return db
    .prepare(
      `SELECT ${CHECK_RESTART_COLS} FROM check_restarts
       WHERE work_item_id = ? AND state = 'closing' ORDER BY created_at LIMIT 1`,
    )
    .get(itemId) as CheckRestartRow | undefined;
}

/** Every `closing` restart of the zone's items, oldest first. */
export function listClosingCheckRestarts(db: Db, zoneId: string): CheckRestartRow[] {
  return db
    .prepare(
      `SELECT ${CHECK_RESTART_COLS} FROM check_restarts
       WHERE state = 'closing' AND work_item_id IN (SELECT id FROM work_items WHERE drop_zone_id = ?)
       ORDER BY created_at, work_item_id`,
    )
    .all(zoneId) as CheckRestartRow[];
}

/** Records a restart of `headSha` as `closing`; false when the head already has a row. */
export function startCheckRestart(db: Db, itemId: number, headSha: string, now: Date): boolean {
  const at = now.toISOString();
  const r = db
    .prepare(
      `INSERT INTO check_restarts (work_item_id, head_sha, state, failures, created_at, updated_at)
       VALUES (?, ?, 'closing', 0, ?, ?) ON CONFLICT DO NOTHING`,
    )
    .run(itemId, headSha, at, at);
  return r.changes === 1;
}

export function setCheckRestartState(
  db: Db,
  itemId: number,
  headSha: string,
  state: CheckRestartState,
  now: Date,
): void {
  db.prepare(
    'UPDATE check_restarts SET state = ?, updated_at = ? WHERE work_item_id = ? AND head_sha = ?',
  ).run(state, now.toISOString(), itemId, headSha);
}

/** Counts one failed reopen of a `closing` restart; returns the failures so far. */
export function addCheckRestartFailure(
  db: Db,
  itemId: number,
  headSha: string,
  error: string,
  now: Date,
): number {
  db.prepare(
    `UPDATE check_restarts SET failures = failures + 1, last_error = ?, updated_at = ?
     WHERE work_item_id = ? AND head_sha = ?`,
  ).run(error, now.toISOString(), itemId, headSha);
  return getCheckRestart(db, itemId, headSha)?.failures ?? 0;
}

/** Records the last error of a restart's close (a failed close is not counted). */
export function setCheckRestartError(
  db: Db,
  itemId: number,
  headSha: string,
  error: string,
  now: Date,
): void {
  db.prepare(
    'UPDATE check_restarts SET last_error = ?, updated_at = ? WHERE work_item_id = ? AND head_sha = ?',
  ).run(error, now.toISOString(), itemId, headSha);
}

/** A Retry allows one more restart: the item's settled rows go, a `closing` one stays. */
export function deleteSettledCheckRestarts(db: Db, itemId: number): void {
  db.prepare("DELETE FROM check_restarts WHERE work_item_id = ? AND state != 'closing'").run(
    itemId,
  );
}

/** Deletes an op's row (a failed branch update, so a later pass sends it again). */
export function deleteOutbox(db: Db, opKey: string): void {
  db.prepare('DELETE FROM outbox WHERE op_key = ?').run(opKey);
}

// ---- M1: outbox --------------------------------------------------------------------------------

export type OutboxState = 'pending' | 'done' | 'unknown' | 'failed';

export interface OutboxRow {
  id: string;
  opKey: string;
  kind:
    | 'create_pr'
    | 'post_review'
    | 'merge'
    | 'create_issue'
    | 'update_issue'
    | 'set_labels'
    | 'create_labels'
    | 'comment_issue'
    | 'add_blocked_by'
    | 'update_branch';
  /** Null for a zone-level op (issue and label writes). */
  workItemId: number | null;
  zoneId: string;
  payloadJson: string;
  state: OutboxState;
  resultJson: string | null;
  error: string | null;
  createdAt: string;
  updatedAt: string;
  /** How many times an `unknown` write was sent again after a clean read-back (#787). */
  resends: number;
  /** Clean read-backs in a row since the last send, for an issue filing or a review (#900). */
  cleanReads: number;
  /** When the last of `cleanReads` counted; null when none has. */
  cleanReadAt: string | null;
}

const OUTBOX_COLS = `o.id, o.op_key AS opKey, o.kind, o.work_item_id AS workItemId, o.zone_id AS zoneId,
  o.payload_json AS payloadJson, o.state, o.result_json AS resultJson, o.error,
  o.created_at AS createdAt, o.updated_at AS updatedAt, o.resends,
  o.clean_reads AS cleanReads, o.clean_read_at AS cleanReadAt`;

export function getOutbox(db: Db, opKey: string): OutboxRow | undefined {
  return db.prepare(`SELECT ${OUTBOX_COLS} FROM outbox o WHERE o.op_key = ?`).get(opKey) as
    | OutboxRow
    | undefined;
}

/** `INSERT OR IGNORE` on `op_key`; returns whether a row was inserted. */
export function insertOutbox(
  db: Db,
  row: Omit<
    OutboxRow,
    'resultJson' | 'error' | 'updatedAt' | 'resends' | 'cleanReads' | 'cleanReadAt'
  >,
): boolean {
  const r = db
    .prepare(
      `INSERT OR IGNORE INTO outbox (id, op_key, kind, work_item_id, zone_id, payload_json, state,
         created_at, updated_at)
       VALUES (@id, @opKey, @kind, @workItemId, @zoneId, @payloadJson, @state, @createdAt, @createdAt)`,
    )
    .run(row);
  return r.changes === 1;
}

export function updateOutbox(
  db: Db,
  opKey: string,
  patch: Pick<Partial<OutboxRow>, 'state' | 'resultJson' | 'error'>,
  now: Date,
): void {
  const cols = { state: 'state', resultJson: 'result_json', error: 'error' } as const;
  const keys = (Object.keys(cols) as (keyof typeof cols)[]).filter((k) => patch[k] !== undefined);
  const sets = [...keys.map((k) => `${cols[k]} = @${k}`), 'updated_at = @updatedAt'].join(', ');
  db.prepare(`UPDATE outbox SET ${sets} WHERE op_key = @opKey`).run({
    ...patch,
    opKey,
    updatedAt: now.toISOString(),
  });
}

/** Merges done since `since` (by `updated_at`), each with its work item and zone, oldest first. */
export function listMergesSince(
  db: Db,
  since: Date,
): Array<{ zoneId: string; at: string; workItemId: number | null }> {
  return db
    .prepare(
      `SELECT COALESCE(w.drop_zone_id, o.zone_id) AS zoneId, o.updated_at AS at,
         o.work_item_id AS workItemId FROM outbox o
       LEFT JOIN work_items w ON w.id = o.work_item_id
       WHERE o.kind = 'merge' AND o.state = 'done' AND o.updated_at >= ?
       ORDER BY o.updated_at, o.rowid`,
    )
    .all(since.toISOString()) as Array<{ zoneId: string; at: string; workItemId: number | null }>;
}

/**
 * The latest time a PR in the zone merged, or null if none ever did (#989). Both paths count: a
 * merge Jumpmaster made through its outbox, and one made on the forge and seen by `decide`, which
 * ends the item `done` with reason `merged`.
 */
export function lastMergeAt(db: Db, zoneId: string): string | null {
  const row = db
    .prepare(
      `SELECT MAX(at) AS at FROM (
         SELECT o.updated_at AS at FROM outbox o
         LEFT JOIN work_items w ON w.id = o.work_item_id
         WHERE o.kind = 'merge' AND o.state = 'done' AND COALESCE(w.drop_zone_id, o.zone_id) = ?
         UNION ALL
         SELECT updated_at AS at FROM work_items
         WHERE drop_zone_id = ? AND state = 'done' AND reason = 'merged')`,
    )
    .get(zoneId, zoneId) as { at: string | null };
  return row.at;
}

/**
 * When the earliest PR of the zone's current `pr_open` items was first seen (its row's
 * `pr_first_seen_at`, which a new head does not move, #1038), or null when none of them has a PR
 * row (#989).
 */
export function earliestOpenPrAt(db: Db, zoneId: string): string | null {
  const row = db
    .prepare(
      `SELECT MIN(p.pr_first_seen_at) AS at FROM pull_requests p
       JOIN work_items w ON w.id = p.work_item_id
       WHERE w.drop_zone_id = ? AND w.state = 'pr_open'`,
    )
    .get(zoneId) as { at: string | null };
  return row.at;
}

export function listOutbox(db: Db, states: OutboxState[], zoneId?: string): OutboxRow[] {
  if (states.length === 0) return [];
  const marks = states.map(() => '?').join(', ');
  return db
    .prepare(
      `SELECT ${OUTBOX_COLS} FROM outbox o
       WHERE o.state IN (${marks}) AND (? IS NULL OR o.zone_id = ?)
       ORDER BY o.created_at, o.rowid`,
    )
    .all(...states, zoneId ?? null, zoneId ?? null) as OutboxRow[];
}

/** Deletes failed ops for an item (all kinds when `kind` is omitted); returns the count deleted. */
export function deleteFailedOutbox(db: Db, itemId: number, kind?: OutboxRow['kind']): number {
  return db
    .prepare(
      `DELETE FROM outbox WHERE work_item_id = ? AND state = 'failed' AND (? IS NULL OR kind = ?)`,
    )
    .run(itemId, kind ?? null, kind ?? null).changes;
}

/**
 * Claims one resend of an `unknown` write: a compare-and-set on its state and the `resends` count
 * the caller read, which counts the resend, stamps `updated_at` (the last send) and starts the
 * clean reads again (#900). Of two passes that read the same row, one wins; returns whether this
 * caller did.
 */
export function claimOutboxResend(db: Db, opKey: string, resends: number, now: Date): boolean {
  return (
    db
      .prepare(
        `UPDATE outbox SET resends = resends + 1, updated_at = ?, clean_reads = 0,
           clean_read_at = NULL
           WHERE op_key = ? AND state = 'unknown' AND resends = ?`,
      )
      .run(now.toISOString(), opKey, resends).changes === 1
  );
}

/**
 * Counts one clean read-back of an `unknown` write (#900), when the last one counted at least
 * `gapMs` before `now`: a compare-and-set, so of two passes at once only one counts. Returns the
 * count after it, or null when this read did not count. Leaves `updated_at` (the last send) alone.
 */
export function countOutboxCleanRead(
  db: Db,
  opKey: string,
  now: Date,
  gapMs: number,
): number | null {
  const changed = db
    .prepare(
      `UPDATE outbox SET clean_reads = clean_reads + 1, clean_read_at = @at
         WHERE op_key = @opKey AND state = 'unknown'
           AND (clean_read_at IS NULL OR clean_read_at <= @earliest)`,
    )
    .run({ opKey, at: now.toISOString(), earliest: new Date(now.getTime() - gapMs).toISOString() });
  if (changed.changes !== 1) return null;
  return getOutbox(db, opKey)?.cleanReads ?? null;
}

/** A failed read-back: the clean reads of an `unknown` write start again (#900, D2). */
export function resetOutboxCleanReads(db: Db, opKey: string): void {
  db.prepare(
    `UPDATE outbox SET clean_reads = 0, clean_read_at = NULL WHERE op_key = ? AND state = 'unknown'`,
  ).run(opKey);
}

/**
 * Done issue filings resent at least once (#900) and done since `since` (by `updated_at`), which
 * the duplicate search looks at.
 */
export function listResentIssueFilings(db: Db, zoneId: string, since: Date): OutboxRow[] {
  return db
    .prepare(
      `SELECT ${OUTBOX_COLS} FROM outbox o
       WHERE o.zone_id = ? AND o.kind = 'create_issue' AND o.state = 'done' AND o.resends > 0
         AND o.updated_at >= ?
       ORDER BY o.created_at, o.rowid`,
    )
    .all(zoneId, since.toISOString()) as OutboxRow[];
}

/** Repoints a done row's result, leaving `updated_at` alone (a kept duplicate, #900). */
export function setOutboxResult(db: Db, opKey: string, resultJson: string): void {
  db.prepare(`UPDATE outbox SET result_json = ? WHERE op_key = ? AND state = 'done'`).run(
    resultJson,
    opKey,
  );
}

/**
 * Compare-and-set `done` -> `pending` for an op that must run again; restarts its `created_at`
 * clock. Returns whether this caller won the reset.
 */
export function resetDoneOutbox(db: Db, opKey: string, now: Date): boolean {
  const at = now.toISOString();
  return (
    db
      .prepare(
        `UPDATE outbox SET state = 'pending', result_json = NULL, error = NULL, created_at = ?,
           updated_at = ? WHERE op_key = ? AND state = 'done'`,
      )
      .run(at, at, opKey).changes === 1
  );
}

// ---- M1: usage state ---------------------------------------------------------------------------

export interface UsageStateRow {
  status: 'allowed' | 'allowed_warning' | 'rejected' | null;
  pausedUntil: string | null;
  fiveHourUtil: number | null;
  fiveHourResetsAt: string | null;
  sevenDayUtil: number | null;
  sevenDayResetsAt: string | null;
  observedAt: string | null;
  pausedAt: string | null;
  pauseConfirmed: boolean;
  probeDropId: string | null;
  probeNotBefore: string | null;
  causeDropId: string | null;
  causeWorkItemId: number | null;
  /** Set while a credits stop is recorded; in force until `overageUntil` (see credits.ts). */
  overageStoppedAt: string | null;
  /** The drop whose report of credit use set the stop. */
  overageDropId: string | null;
  /** When the exhausted window resets and the stop lifts by itself. */
  overageUntil: string | null;
  /** JSON `CreditSignal`: what the stopping drop reported, for the briefing and status page. */
  overageSignalJson: string | null;
  /** Command's Resume: credits may run until then, for the bound drop only. */
  overageResumeUntil: string | null;
  overageResumeDropId: string | null;
  overageResumeWorkItemId: number | null;
  overageResumedAt: string | null;
  /** Set when a stop or a Resume horizon ended: one drop probes until a live in-plan report. */
  overageProbeSince: string | null;
  /** Command's override of the usage throttle (#728): until when; null for none. */
  overrideUntil: string | null;
  /** The starts granted, and those left. */
  overrideStarts: number | null;
  overrideStartsLeft: number | null;
  /** `session` or `token`: who set it. */
  overrideBy: string | null;
  /** The last `allowed_warning` (#739): the warned window, null when unnamed or invalid. */
  warningWindow: string | null;
  /** When it came; null when no warning is stored. */
  warningAt: string | null;
  /** When the warned window resets, if reported. */
  warningResetsAt: string | null;
  updatedAt: string | null;
}

/** No override of the usage throttle, as a patch of the usage row (#728). */
export const NO_OVERRIDE = {
  overrideUntil: null,
  overrideStarts: null,
  overrideStartsLeft: null,
  overrideBy: null,
} satisfies Partial<UsageStateRow>;

const USAGE_COLUMN: Record<keyof UsageStateRow, string> = {
  status: 'status',
  pausedUntil: 'paused_until',
  fiveHourUtil: 'five_hour_util',
  fiveHourResetsAt: 'five_hour_resets_at',
  sevenDayUtil: 'seven_day_util',
  sevenDayResetsAt: 'seven_day_resets_at',
  observedAt: 'observed_at',
  pausedAt: 'paused_at',
  pauseConfirmed: 'pause_confirmed',
  probeDropId: 'probe_drop_id',
  probeNotBefore: 'probe_not_before',
  causeDropId: 'cause_drop_id',
  causeWorkItemId: 'cause_work_item_id',
  overageStoppedAt: 'overage_stopped_at',
  overageDropId: 'overage_drop_id',
  overageUntil: 'overage_until',
  overageSignalJson: 'overage_signal_json',
  overageResumeUntil: 'overage_resume_until',
  overageResumeDropId: 'overage_resume_drop_id',
  overageResumeWorkItemId: 'overage_resume_work_item_id',
  overageResumedAt: 'overage_resumed_at',
  overageProbeSince: 'overage_probe_since',
  overrideUntil: 'override_until',
  overrideStarts: 'override_starts',
  overrideStartsLeft: 'override_starts_left',
  overrideBy: 'override_by',
  warningWindow: 'warning_window',
  warningAt: 'warning_at',
  warningResetsAt: 'warning_resets_at',
  updatedAt: 'updated_at',
};

export function getUsageState(db: Db): UsageStateRow {
  const cols = (Object.keys(USAGE_COLUMN) as (keyof UsageStateRow)[])
    .map((k) => `${USAGE_COLUMN[k]} AS ${k}`)
    .join(', ');
  const r = db.prepare(`SELECT ${cols} FROM usage_state WHERE id = 1`).get() as Omit<
    UsageStateRow,
    'pauseConfirmed'
  > & { pauseConfirmed: number };
  return { ...r, pauseConfirmed: r.pauseConfirmed === 1 };
}

/** Merges `patch` onto the single usage row (a key set to `null` clears it; `undefined` is skipped). */
export function setUsageState(db: Db, patch: Partial<UsageStateRow>, now: Date): void {
  const keys = (Object.keys(patch) as (keyof UsageStateRow)[]).filter(
    (k) => k !== 'updatedAt' && patch[k] !== undefined,
  );
  const sets = [...keys.map((k) => `${USAGE_COLUMN[k]} = @${k}`), 'updated_at = @updatedAt'].join(
    ', ',
  );
  const params: Record<string, unknown> = { ...patch, updatedAt: now.toISOString() };
  if (patch.pauseConfirmed !== undefined) params.pauseConfirmed = patch.pauseConfirmed ? 1 : 0;
  db.prepare(`UPDATE usage_state SET ${sets} WHERE id = 1`).run(params);
}

/** One usage window's latest reported value (#144). */
export interface UsageWindowRow {
  key: string;
  utilization: number | null;
  resetsAt: string | null;
  observedAt: string | null;
  /** The model of the drop that reported it (#377); null if unknown or stored before v40. */
  model: string | null;
}

/**
 * Replaces the stored windows with the reported set, each stamped `now` and the reporting `model`;
 * a stored window the report no longer names is forgotten (#737: `ultra` has no 5-hour window).
 * An empty set forgets nothing. Upserts and deletes run in one transaction.
 */
export function recordUsageWindows(
  db: Db,
  windows: Record<string, { utilization: number; resetsAt?: string | undefined }>,
  now: Date,
  model: string | null,
): void {
  const keys = Object.keys(windows);
  if (keys.length === 0) return;
  const up = db.prepare(
    `INSERT INTO usage_windows (key, utilization, resets_at, observed_at, model)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (key) DO UPDATE SET utilization = excluded.utilization,
       resets_at = excluded.resets_at, observed_at = excluded.observed_at, model = excluded.model`,
  );
  const forget = db.prepare(
    `DELETE FROM usage_windows WHERE key NOT IN (${keys.map(() => '?').join(', ')})`,
  );
  db.transaction(() => {
    forget.run(...keys);
    for (const [key, w] of Object.entries(windows)) {
      up.run(key, w.utilization, w.resetsAt ?? null, now.toISOString(), model);
    }
  })();
}

/** Every stored usage window, by key. */
export function listUsageWindows(db: Db): UsageWindowRow[] {
  return db
    .prepare(
      `SELECT key, utilization, resets_at AS resetsAt, observed_at AS observedAt, model
       FROM usage_windows ORDER BY key`,
    )
    .all() as UsageWindowRow[];
}

/** The zone's default branch as last synced from the forge, or null before the first sync. */
export function getDropZoneDefaultBranch(db: Db, zoneId: string): string | null {
  const r = db.prepare('SELECT default_branch AS b FROM drop_zones WHERE id = ?').get(zoneId) as
    | { b: string }
    | undefined;
  return r?.b ?? null;
}

/** Whether the item has a create_pr outbox row that is still pending or unknown. */
export function hasOpenCreatePr(db: Db, itemId: number): boolean {
  return (
    db
      .prepare(
        `SELECT 1 FROM outbox WHERE work_item_id = ? AND kind = 'create_pr'
           AND state IN ('pending', 'unknown') LIMIT 1`,
      )
      .get(itemId) !== undefined
  );
}

export const ZONE_MODES = ['active', 'paused', 'observe'] as const;
export type ZoneMode = (typeof ZONE_MODES)[number];

/** The zone's stored mode; `fallback` (from config) applies only until one is stored. */
export function getZoneMode(db: Db, zoneId: string, fallback: ZoneMode): ZoneMode {
  const row = db.prepare('SELECT mode FROM zone_controls WHERE zone_id = ?').get(zoneId) as
    | { mode: ZoneMode }
    | undefined;
  return row?.mode ?? fallback;
}

export function setZoneMode(db: Db, zoneId: string, mode: ZoneMode, now: Date): void {
  db.prepare(
    `INSERT INTO zone_controls (zone_id, mode, updated_at) VALUES (?, ?, ?)
       ON CONFLICT (zone_id) DO UPDATE SET mode = excluded.mode, updated_at = excluded.updated_at`,
  ).run(zoneId, mode, now.toISOString());
}

export function isKilled(db: Db): boolean {
  const row = db.prepare('SELECT engaged FROM kill_switch WHERE id = 1').get() as
    | { engaged: number }
    | undefined;
  return row?.engaged === 1;
}

/**
 * Whether the kill switch is engaged, or was released no more than `RECLAIM_WINDOW_MS` before
 * `now` (its `updated_at` is the release): how long a kill-cancelled drop may still be salvaged.
 */
export function killHeldOrRecent(db: Db, now: Date): boolean {
  const row = db.prepare('SELECT engaged, updated_at AS at FROM kill_switch WHERE id = 1').get() as
    | { engaged: number; at: string }
    | undefined;
  if (!row) return false;
  return row.engaged === 1 || row.at >= reclaimCutoff(now);
}

/** The item's most recent drop, whatever its state. */
export function latestDropFor(db: Db, itemId: number): Drop | undefined {
  return db
    .prepare(
      `SELECT ${DROP_COLS} FROM drops WHERE work_item_id = ?
       ORDER BY created_at DESC, rowid DESC LIMIT 1`,
    )
    .get(itemId) as Drop | undefined;
}

/**
 * Engages or releases the kill switch. `engaged_at` is set only on an off-to-on transition (a repeat
 * engage keeps it); on on-to-off it is cleared and the paused milliseconds are returned (0 otherwise).
 */
export function setKilled(db: Db, engaged: boolean, now: Date): number {
  return db.transaction((): number => {
    const prev = db
      .prepare('SELECT engaged, engaged_at AS at FROM kill_switch WHERE id = 1')
      .get() as { engaged: number; at: string | null } | undefined;
    const was = prev?.engaged === 1;
    const at = engaged ? (was && prev?.at ? prev.at : now.toISOString()) : null;
    db.prepare(
      `INSERT INTO kill_switch (id, engaged, updated_at, engaged_at) VALUES (1, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET engaged = excluded.engaged, updated_at = excluded.updated_at,
           engaged_at = excluded.engaged_at`,
    ).run(engaged ? 1 : 0, now.toISOString(), at);
    if (engaged || !was || !prev?.at) return 0;
    return Math.max(0, now.getTime() - new Date(prev.at).getTime());
  })();
}

/**
 * Reserves a push grant for a drop. One unrevoked reservation younger than `GRANT_HOLD_MS` blocks
 * another (`reserved`); otherwise older ones are revoked and a new row, `seq + 1`, is inserted.
 */
export function reserveGrant(db: Db, dropId: string, epoch: number, now: Date): 'ok' | 'reserved' {
  return db.transaction((): 'ok' | 'reserved' => {
    const live = db
      .prepare('SELECT reserved_at AS at FROM push_tokens WHERE drop_id = ? AND revoked_at IS NULL')
      .all(dropId) as { at: string }[];
    if (live.some((r) => now.getTime() - new Date(r.at).getTime() < GRANT_HOLD_MS))
      return 'reserved';
    db.prepare(
      'UPDATE push_tokens SET revoked_at = ? WHERE drop_id = ? AND revoked_at IS NULL',
    ).run(now.toISOString(), dropId);
    const { m } = db
      .prepare('SELECT COALESCE(MAX(seq), 0) AS m FROM push_tokens WHERE drop_id = ? AND epoch = ?')
      .get(dropId, epoch) as { m: number };
    db.prepare(
      'INSERT INTO push_tokens (drop_id, epoch, seq, reserved_at) VALUES (?, ?, ?, ?)',
    ).run(dropId, epoch, m + 1, now.toISOString());
    return 'ok';
  })();
}

/** Marks the drop's live reservation for this epoch as minted. */
export function markMinted(db: Db, dropId: string, epoch: number, now: Date): void {
  db.prepare(
    `UPDATE push_tokens SET minted_at = ? WHERE drop_id = ? AND epoch = ? AND revoked_at IS NULL`,
  ).run(now.toISOString(), dropId, epoch);
}

/** Revokes every unrevoked reservation of the drop, so the next grant is allowed at once. */
export function revokeGrants(db: Db, dropId: string, now: Date): void {
  db.prepare('UPDATE push_tokens SET revoked_at = ? WHERE drop_id = ? AND revoked_at IS NULL').run(
    now.toISOString(),
    dropId,
  );
}

/**
 * Reserves a clone grant for a drop (#840): one live reservation blocks another (`reserved`), so a
 * second `clone-token` needs a new `clone-plan` first, which revokes the old one. Never touches
 * `push_tokens`. Run it inside the transaction that checked the grant's rules.
 */
export function reserveCloneGrant(
  db: Db,
  dropId: string,
  epoch: number,
  now: Date,
): 'ok' | 'reserved' {
  return db.transaction((): 'ok' | 'reserved' => {
    const live = db
      .prepare('SELECT 1 FROM clone_grants WHERE drop_id = ? AND revoked_at IS NULL')
      .get(dropId);
    if (live) return 'reserved';
    const { m } = db
      .prepare(
        'SELECT COALESCE(MAX(seq), 0) AS m FROM clone_grants WHERE drop_id = ? AND epoch = ?',
      )
      .get(dropId, epoch) as { m: number };
    db.prepare(
      'INSERT INTO clone_grants (drop_id, epoch, seq, reserved_at) VALUES (?, ?, ?, ?)',
    ).run(dropId, epoch, m + 1, now.toISOString());
    return 'ok';
  })();
}

/** Marks the drop's live clone reservation for this epoch as minted. */
export function markCloneMinted(db: Db, dropId: string, epoch: number, now: Date): void {
  db.prepare(
    'UPDATE clone_grants SET minted_at = ? WHERE drop_id = ? AND epoch = ? AND revoked_at IS NULL',
  ).run(now.toISOString(), dropId, epoch);
}

/** Revokes every live clone reservation of the drop (bookkeeping: a GitLab token stays valid). */
export function revokeCloneGrants(db: Db, dropId: string, now: Date): void {
  db.prepare('UPDATE clone_grants SET revoked_at = ? WHERE drop_id = ? AND revoked_at IS NULL').run(
    now.toISOString(),
    dropId,
  );
}

/** Drops in flight plus forge writes not yet settled in the zone. */
export function activeWorkCount(db: Db, zoneId: string): number {
  const row = db
    .prepare(
      `SELECT
         (SELECT COUNT(*) FROM drops
            WHERE drop_zone_id = @zone AND state IN (${ACTIVE_STATES_SQL})
              -- A queued doctor drop has done nothing yet: it never blocks a mode change.
              AND NOT (role = 'doctor' AND state = 'queued'))
       + (SELECT COUNT(*) FROM outbox o
            WHERE o.zone_id = @zone AND o.state IN ('pending', 'unknown')) AS n`,
    )
    .get({ zone: zoneId }) as { n: number };
  return row.n;
}

/** What a zone still waits for before it is drained, by kind (the sum is `activeWorkCount`). */
export type ZoneWaits = { drops: number; pushes: number; outbox: number };

export function zoneWaits(db: Db, zoneId: string): ZoneWaits {
  return db
    .prepare(
      `SELECT
         (SELECT COUNT(*) FROM drops
            WHERE drop_zone_id = @zone AND state IN (${ACTIVE_STATES_SQL}) AND state <> 'push_pending'
              AND NOT (role = 'doctor' AND state = 'queued')) AS drops,
         (SELECT COUNT(*) FROM drops
            WHERE drop_zone_id = @zone AND state = 'push_pending') AS pushes,
         (SELECT COUNT(*) FROM outbox o
            WHERE o.zone_id = @zone AND o.state IN ('pending', 'unknown')) AS outbox`,
    )
    .get({ zone: zoneId }) as ZoneWaits;
}

export type ZoneStopping = { since: string; via: 'ui' | 'ctl' };

/**
 * The operator stopped managing the zone: it goes to observe (no new work, no GitHub write) and
 * is marked stopping, so it is removed once drained, whenever that is. A second ask keeps the
 * first one's time and via.
 */
export function markZoneStopping(db: Db, zoneId: string, via: 'ui' | 'ctl', now: Date): void {
  db.prepare(
    `INSERT INTO zone_controls (zone_id, mode, updated_at, stopping_since, stopping_via)
       VALUES (@zone, 'observe', @now, @now, @via)
       ON CONFLICT (zone_id) DO UPDATE SET
         mode = 'observe',
         updated_at = CASE WHEN mode = 'observe' THEN updated_at ELSE excluded.updated_at END,
         stopping_since = COALESCE(stopping_since, excluded.stopping_since),
         stopping_via = COALESCE(stopping_via, excluded.stopping_via)`,
  ).run({ zone: zoneId, now: now.toISOString(), via });
}

/** Withdraws a stop (the operator chose a mode again); the mode stays as it is. */
export function clearZoneStopping(db: Db, zoneId: string): void {
  db.prepare(
    'UPDATE zone_controls SET stopping_since = NULL, stopping_via = NULL WHERE zone_id = ?',
  ).run(zoneId);
}

export function zoneStopping(db: Db, zoneId: string): ZoneStopping | undefined {
  const row = db
    .prepare(
      'SELECT stopping_since AS since, stopping_via AS via FROM zone_controls WHERE zone_id = ? AND stopping_since IS NOT NULL',
    )
    .get(zoneId) as ZoneStopping | undefined;
  return row;
}

/** Every zone marked stopping, oldest ask first. */
export function stoppingZones(db: Db): string[] {
  return (
    db
      .prepare(
        'SELECT zone_id AS id FROM zone_controls WHERE stopping_since IS NOT NULL ORDER BY stopping_since, zone_id',
      )
      .all() as { id: string }[]
  ).map((r) => r.id);
}

export function zoneIsDrained(db: Db, zoneId: string): boolean {
  return activeWorkCount(db, zoneId) === 0;
}

/**
 * A zone that may be removed: in observe (the stored mode; a zone with no mode row is not known
 * to be), with no drop in flight and no forge write unsettled. The same guard as the move to
 * observe, plus the mode.
 */
export function zoneDrained(db: Db, zoneId: string): boolean {
  const row = db.prepare('SELECT mode FROM zone_controls WHERE zone_id = ?').get(zoneId) as
    | { mode: ZoneMode }
    | undefined;
  return row?.mode === 'observe' && zoneIsDrained(db, zoneId);
}

/** Whether a zone id has a past: work items, drops, outbox rows, crew issues or goals. */
export function zoneHasHistory(db: Db, zoneId: string): boolean {
  const row = db
    .prepare(
      `SELECT EXISTS (SELECT 1 FROM work_items WHERE drop_zone_id = @zone)
           OR EXISTS (SELECT 1 FROM drops WHERE drop_zone_id = @zone)
           OR EXISTS (SELECT 1 FROM outbox WHERE zone_id = @zone)
           OR EXISTS (SELECT 1 FROM crew_issues WHERE zone_id = @zone)
           OR EXISTS (SELECT 1 FROM goals WHERE zone_id = @zone) AS h`,
    )
    .get({ zone: zoneId }) as { h: number };
  return row.h === 1;
}

/** What a zone id's history holds, by kind: what Resume brings back. */
export function zoneHistoryCounts(
  db: Db,
  zoneId: string,
): { workItems: number; drops: number; outbox: number; crewIssues: number; goals: number } {
  return db
    .prepare(
      `SELECT (SELECT COUNT(*) FROM work_items WHERE drop_zone_id = @zone) AS workItems,
              (SELECT COUNT(*) FROM drops WHERE drop_zone_id = @zone) AS drops,
              (SELECT COUNT(*) FROM outbox WHERE zone_id = @zone) AS outbox,
              (SELECT COUNT(*) FROM crew_issues WHERE zone_id = @zone) AS crewIssues,
              (SELECT COUNT(*) FROM goals WHERE zone_id = @zone) AS goals`,
    )
    .get({ zone: zoneId }) as {
    workItems: number;
    drops: number;
    outbox: number;
    crewIssues: number;
    goals: number;
  };
}

/** The repository a zone id's history was recorded against, when the sync ever saw it. */
export function zoneHistoryRepo(db: Db, zoneId: string): string | undefined {
  const row = db.prepare('SELECT repo FROM drop_zones WHERE id = ?').get(zoneId) as
    | { repo: string }
    | undefined;
  return row?.repo;
}

/** A removed zone loses its mode row only; its history stays. */
export function deleteZoneControls(db: Db, zoneId: string): void {
  db.prepare('DELETE FROM zone_controls WHERE zone_id = ?').run(zoneId);
}

/** Stores the config's starting mode the first time a zone is seen; a stored mode then wins. */
export function ensureZoneMode(db: Db, zoneId: string, mode: ZoneMode, now: Date): void {
  db.prepare(
    `INSERT INTO zone_controls (zone_id, mode, updated_at) VALUES (?, ?, ?)
       ON CONFLICT (zone_id) DO NOTHING`,
  ).run(zoneId, mode, now.toISOString());
}

export type Observation = {
  id: number;
  zoneId: string;
  itemId: number | null;
  action: string;
  detail: string;
  firstAt: string;
  lastAt: string;
  count: number;
};

/** What observe mode would have done. A repeat of the same decision only raises its count. */
export function recordObservation(
  db: Db,
  zoneId: string,
  itemId: number | null,
  action: string,
  detail: string,
  now: Date,
): void {
  const at = now.toISOString();
  db.prepare(
    `INSERT INTO observations (zone_id, item_id, action, detail, first_at, last_at, count)
       VALUES (@zoneId, @itemId, @action, @detail, @at, @at, 1)
       ON CONFLICT (zone_id, COALESCE(item_id, 0), action, detail)
       DO UPDATE SET last_at = @at, count = count + 1`,
  ).run({ zoneId, itemId, action, detail, at });
}

export function listObservations(db: Db, zoneId?: string): Observation[] {
  return db
    .prepare(
      `SELECT id, zone_id AS zoneId, item_id AS itemId, action, detail,
              first_at AS firstAt, last_at AS lastAt, count
         FROM observations WHERE @zoneId IS NULL OR zone_id = @zoneId ORDER BY last_at DESC, id DESC`,
    )
    .all({ zoneId: zoneId ?? null }) as Observation[];
}

/** How an invite will be installed (issue #269): the pasted line, or cloud-init user data. */
export type InviteKind = 'line' | 'cloud_init';

/** A one-time enrollment code (issue #138), by its hash only. */
export interface StickInvite {
  id: string;
  name: string;
  /** The trooper count the stick enrolls with; null: Auto (its ceiling). */
  slots: number | null;
  kind: InviteKind;
  createdAt: string;
  expiresAt: string;
  /** When the code was swapped for an install token (issue #269); the code is spent from then. */
  exchangedAt: string | null;
  /** Until when that install token works. */
  tokenExpiresAt: string | null;
  usedAt: string | null;
  stickId: string | null;
  cancelledAt: string | null;
}

const INVITE_COLS = `id, name, slots, kind, created_at AS createdAt, expires_at AS expiresAt,
  exchanged_at AS exchangedAt, token_expires_at AS tokenExpiresAt,
  used_at AS usedAt, stick_id AS stickId, cancelled_at AS cancelledAt`;

/** Neither used nor cancelled. */
const LIVE_SQL = 'used_at IS NULL AND cancelled_at IS NULL';
/** A code that still works: an invite not used, cancelled, exchanged or expired at `now`. */
const PENDING_INVITE_SQL = `${LIVE_SQL} AND exchanged_at IS NULL AND expires_at > @now`;
/** An install token that still works (issue #269): exchanged, its token unexpired at `now`. */
const EXCHANGED_INVITE_SQL = `${LIVE_SQL} AND exchanged_at IS NOT NULL AND token_expires_at > @now`;
/** An invite still waiting for its stick: pending, or exchanged with a live token. */
const OPEN_INVITE_SQL = `((${PENDING_INVITE_SQL}) OR (${EXCHANGED_INVITE_SQL}))`;

export function insertStickInvite(
  db: Db,
  i: Pick<StickInvite, 'id' | 'name' | 'slots' | 'kind' | 'createdAt' | 'expiresAt'> & {
    codeHash: string;
  },
): void {
  db.prepare(
    `INSERT INTO stick_invites (id, name, slots, kind, code_hash, created_at, expires_at)
     VALUES (@id, @name, @slots, @kind, @codeHash, @createdAt, @expiresAt)`,
  ).run(i);
}

/** Whether a stick (not removed) or an open invite already has this name. */
export function stickNameTaken(db: Db, name: string, now: Date): boolean {
  const row = db
    .prepare(
      `SELECT 1 FROM sticks WHERE name = @name AND removed_at IS NULL
       UNION ALL SELECT 1 FROM stick_invites WHERE name = @name AND ${OPEN_INVITE_SQL} LIMIT 1`,
    )
    .get({ name, now: now.toISOString() });
  return row !== undefined;
}

/** The invites waiting for their stick to check in (pending or exchanged), oldest first. */
export function listPendingInvites(db: Db, now: Date): StickInvite[] {
  return db
    .prepare(
      `SELECT ${INVITE_COLS} FROM stick_invites WHERE ${OPEN_INVITE_SQL}
       ORDER BY created_at, rowid`,
    )
    .all({ now: now.toISOString() }) as StickInvite[];
}

/** The pending invite whose code hashes to `codeHash`, if any. Consumes nothing. */
export function pendingInviteByHash(db: Db, codeHash: string, now: Date): StickInvite | undefined {
  return db
    .prepare(
      `SELECT ${INVITE_COLS} FROM stick_invites WHERE code_hash = @codeHash AND ${PENDING_INVITE_SQL}`,
    )
    .get({ codeHash, now: now.toISOString() }) as StickInvite | undefined;
}

/** The exchanged invite whose live install token hashes to `tokenHash`, if any (issue #269). */
export function exchangedInviteByToken(
  db: Db,
  tokenHash: string,
  now: Date,
): StickInvite | undefined {
  return db
    .prepare(
      `SELECT ${INVITE_COLS} FROM stick_invites WHERE token_hash = @tokenHash AND ${EXCHANGED_INVITE_SQL}`,
    )
    .get({ tokenHash, now: now.toISOString() }) as StickInvite | undefined;
}

/** Whether the code hashing to `codeHash` was spent: swapped for a token, or enrolled with. */
export function inviteCodeSpent(db: Db, codeHash: string): boolean {
  return (
    db
      .prepare(
        `SELECT 1 FROM stick_invites WHERE code_hash = ?
         AND (exchanged_at IS NOT NULL OR used_at IS NOT NULL)`,
      )
      .get(codeHash) !== undefined
  );
}

/**
 * Swaps a pending invite's code for an install token (issue #269), in one statement: the invite
 * is marked exchanged with the token's hash and expiry, so the code works nowhere after. Of two
 * exchanges of one code, exactly one matches. Undefined when no pending invite has that code.
 */
export function exchangeInvite(
  db: Db,
  codeHash: string,
  token: { hash: string; expiresAt: string },
  now: Date,
): StickInvite | undefined {
  return db
    .prepare(
      `UPDATE stick_invites
          SET exchanged_at = @now, token_hash = @tokenHash, token_expires_at = @tokenExpiresAt
        WHERE code_hash = @codeHash AND ${PENDING_INVITE_SQL}
        RETURNING ${INVITE_COLS}`,
    )
    .get({
      codeHash,
      tokenHash: token.hash,
      tokenExpiresAt: token.expiresAt,
      now: now.toISOString(),
    }) as StickInvite | undefined;
}

/** Where an invite is at `now`; an exchanged one whose token expired counts as cancelled. */
export type InviteState = 'pending' | 'exchanged' | 'used' | 'cancelled' | 'expired';

export function inviteState(db: Db, id: string, now: Date): InviteState | undefined {
  const i = db.prepare(`SELECT ${INVITE_COLS} FROM stick_invites WHERE id = ?`).get(id) as
    | StickInvite
    | undefined;
  if (!i) return undefined;
  if (i.usedAt !== null) return 'used';
  if (i.cancelledAt !== null) return 'cancelled';
  const at = now.toISOString();
  if (i.exchangedAt !== null) return (i.tokenExpiresAt ?? '') > at ? 'exchanged' : 'cancelled';
  return i.expiresAt > at ? 'pending' : 'expired';
}

/** Cancels an open invite (pending or exchanged); undefined when there is none by that id. */
export function cancelStickInvite(db: Db, id: string, now: Date): StickInvite | undefined {
  return db
    .prepare(
      `UPDATE stick_invites SET cancelled_at = @now WHERE id = @id AND ${OPEN_INVITE_SQL}
       RETURNING ${INVITE_COLS}`,
    )
    .get({ id, now: now.toISOString() }) as StickInvite | undefined;
}

/**
 * The installer's cancel (issue #269): the exchanged invite whose install token hashes to
 * `tokenHash` is cancelled. True when it is cancelled now or was already (idempotent, while the
 * token has not expired); false for an unknown, expired or used token.
 */
export function cancelInviteByToken(db: Db, tokenHash: string, now: Date): boolean {
  return db
    .transaction((): boolean => {
      const at = now.toISOString();
      const done = db
        .prepare(
          `UPDATE stick_invites SET cancelled_at = @now
            WHERE token_hash = @tokenHash AND ${EXCHANGED_INVITE_SQL}`,
        )
        .run({ tokenHash, now: at });
      if (done.changes === 1) return true;
      return (
        db
          .prepare(
            `SELECT 1 FROM stick_invites WHERE token_hash = @tokenHash AND used_at IS NULL
               AND cancelled_at IS NOT NULL AND token_expires_at > @now`,
          )
          .get({ tokenHash, now: at }) !== undefined
      );
    })
    .immediate();
}

/** What enrolls a stick from an invite: its pending code, or the install token it was swapped for. */
export type InviteCredential = { codeHash: string } | { tokenHash: string };

/**
 * Enrolls a stick from the open invite the credential matches: a pending invite's code, or an
 * exchanged invite's live install token (issue #269). The stick takes the invite's name and count
 * (Auto: no count, its ceiling governs), and the invite is marked used, in one transaction.
 * Undefined when nothing matches (used, expired, cancelled, exchanged code or unknown); of two
 * enrollments with one credential, exactly one gets the invite.
 */
export function enrollFromInvite(
  db: Db,
  cred: InviteCredential,
  now: Date,
  stick: Pick<Stick, 'id' | 'tokenHash' | 'slots'> & Partial<StickAdvert>,
): StickInvite | { nameTaken: string } | undefined {
  return db
    .transaction((): StickInvite | { nameTaken: string } | undefined => {
      const invite =
        'codeHash' in cred
          ? pendingInviteByHash(db, cred.codeHash, now)
          : exchangedInviteByToken(db, cred.tokenHash, now);
      if (!invite) return undefined;
      // A live stick took the name since the invite was made (say, by the join token): refused,
      // and the invite stays unused.
      const taken = db
        .prepare(`SELECT 1 FROM sticks WHERE name = ? AND removed_at IS NULL LIMIT 1`)
        .get(invite.name);
      if (taken) return { nameTaken: invite.name };
      insertStick(db, {
        ...stick,
        name: invite.name,
        desiredSlots: invite.slots,
        autoSlots: invite.slots === null,
      });
      const used = db
        .prepare(
          `UPDATE stick_invites SET used_at = @now, stick_id = @stickId
         WHERE id = @id AND ${OPEN_INVITE_SQL}`,
        )
        .run({ id: invite.id, stickId: stick.id, now: now.toISOString() });
      if (used.changes !== 1) throw new Error(`invite ${invite.id} was used concurrently`);
      return { ...invite, usedAt: now.toISOString(), stickId: stick.id };
    })
    .immediate();
}

/**
 * Removes a stick (issue #138): its token is revoked (the row stays, for its drops' history), and
 * every drop it holds in state `leased` has its lease ended now (issue #255; `leaseNextDrop` stamps
 * started_at at lease time, so that is no test), so the lost-stick path (`expireLeases`) takes it
 * at its next run. A `running` drop is left to that path's own clock. Undefined when there is no
 * such stick.
 */
export function removeStick(db: Db, id: string, now: Date): Stick | undefined {
  return db.transaction((): Stick | undefined => {
    const stick = getStick(db, id);
    if (!stick) return undefined;
    db.prepare(
      `UPDATE sticks SET removed_at = @now, token_hash = 'removed:' || id WHERE id = @id`,
    ).run({ id, now: now.toISOString() });
    db.prepare(
      `UPDATE drops SET lease_expires_at = @past
       WHERE stick_id = @id AND state = 'leased'`,
    ).run({ id, past: new Date(now.getTime() - 1).toISOString() });
    db.prepare('DELETE FROM stick_upgrades WHERE stick_id = ?').run(id);
    return stick;
  })();
}

/** What the server offers a stick (issue #427): its own release, and the stick image's digest. */
export type UpgradeTarget = { version: string; image: string };
export type UpgradeState = 'pending' | 'ok' | 'failed' | 'refused';
export type StickUpgrade = {
  stickId: string;
  targetVersion: string;
  image: string;
  requestedBy: 'auto' | 'command';
  state: UpgradeState;
  reason: string | null;
  requestedAt: string;
  drainedSince: string | null;
  updatedAt: string;
};

/** How long a drained stick has to come back on the target before its upgrade is failed. */
export const UPGRADE_DRAIN_TIMEOUT_MS = 30 * 60_000;
export const UPGRADE_TIMEOUT_REASON =
  'the stick did not finish the upgrade within 30 minutes of draining';

const UPGRADE_COLS = `stick_id AS stickId, target_version AS targetVersion, image,
  requested_by AS requestedBy, state, reason, requested_at AS requestedAt,
  drained_since AS drainedSince, updated_at AS updatedAt`;

export function getStickUpgrade(db: Db, stickId: string): StickUpgrade | undefined {
  return db.prepare(`SELECT ${UPGRADE_COLS} FROM stick_upgrades WHERE stick_id = ?`).get(stickId) as
    | StickUpgrade
    | undefined;
}

/**
 * Asks the stick to upgrade to `target`: inserts or replaces its one row as `pending`. One
 * statement, so concurrent calls leave one row.
 */
export function requestStickUpgrade(
  db: Db,
  stickId: string,
  target: UpgradeTarget,
  by: 'auto' | 'command',
  now: Date = new Date(),
): StickUpgrade {
  db.prepare(
    `INSERT INTO stick_upgrades (stick_id, target_version, image, requested_by, state, reason,
       requested_at, drained_since, updated_at)
     VALUES (@stickId, @version, @image, @by, 'pending', NULL, @now, NULL, @now)
     ON CONFLICT (stick_id) DO UPDATE SET target_version = excluded.target_version,
       image = excluded.image, requested_by = excluded.requested_by, state = 'pending',
       reason = NULL, requested_at = excluded.requested_at, drained_since = NULL,
       updated_at = excluded.updated_at`,
  ).run({ stickId, version: target.version, image: target.image, by, now: now.toISOString() });
  return getStickUpgrade(db, stickId) as StickUpgrade;
}

/**
 * The automatic request: only when the stick has no row for `target`'s version, so a failed or
 * refused target is never asked again. Checked and written in one transaction.
 */
export function autoRequestStickUpgrade(
  db: Db,
  stickId: string,
  target: UpgradeTarget,
  now: Date,
): boolean {
  return db.transaction((): boolean => {
    const row = getStickUpgrade(db, stickId);
    if (row && row.targetVersion === target.version) return false;
    requestStickUpgrade(db, stickId, target, 'auto', now);
    return true;
  })();
}

/** The stick's report of its last attempt, as the lease body carries it. */
export type UpgradeReportIn = {
  version: string;
  result: 'ok' | 'failed' | 'refused';
  reason?: string;
};

/**
 * Settles the stick's row from one lease: `ok` when it runs the target (whatever it claims, from
 * any state), else the `failed` or `refused` it reports for the target while pending. A claimed
 * `ok`, or a report for another version, changes nothing.
 */
export function settleStickUpgrade(
  db: Db,
  stickId: string,
  running: string | null,
  report: UpgradeReportIn | undefined,
  now: Date,
): void {
  const row = getStickUpgrade(db, stickId);
  if (!row) return;
  const set = db.prepare(
    `UPDATE stick_upgrades SET state = @state, reason = @reason, drained_since = NULL,
       updated_at = @now WHERE stick_id = @stickId AND target_version = @target`,
  );
  const at = now.toISOString();
  if (running !== null && running === row.targetVersion) {
    if (row.state !== 'ok')
      set.run({ stickId, target: row.targetVersion, state: 'ok', reason: null, now: at });
    return;
  }
  if (
    row.state === 'pending' &&
    report &&
    report.version === row.targetVersion &&
    (report.result === 'failed' || report.result === 'refused')
  )
    set.run({
      stickId,
      target: row.targetVersion,
      state: report.result,
      reason: report.reason ?? null,
      now: at,
    });
}

/**
 * The stick's pending upgrade as a lease answers it, after the drain bookkeeping: `drained_since`
 * is set while it has no live drop and cleared while it has one, and a stick drained for 30
 * minutes has its upgrade failed (undefined: drops are leased again).
 */
export function holdForUpgrade(db: Db, stickId: string, now: Date): StickUpgrade | undefined {
  return db.transaction((): StickUpgrade | undefined => {
    const row = getStickUpgrade(db, stickId);
    if (!row || row.state !== 'pending') return undefined;
    const at = now.toISOString();
    if (liveDropsOn(db, stickId) > 0) {
      if (row.drainedSince !== null)
        db.prepare(
          'UPDATE stick_upgrades SET drained_since = NULL, updated_at = ? WHERE stick_id = ?',
        ).run(at, stickId);
      return { ...row, drainedSince: null };
    }
    if (row.drainedSince === null) {
      db.prepare(
        'UPDATE stick_upgrades SET drained_since = ?, updated_at = ? WHERE stick_id = ?',
      ).run(at, at, stickId);
      return { ...row, drainedSince: at };
    }
    if (now.getTime() - Date.parse(row.drainedSince) >= UPGRADE_DRAIN_TIMEOUT_MS) {
      db.prepare(
        `UPDATE stick_upgrades SET state = 'failed', reason = ?, drained_since = NULL,
           updated_at = ? WHERE stick_id = ?`,
      ).run(UPGRADE_TIMEOUT_REASON, at, stickId);
      return undefined;
    }
    return row;
  })();
}

/** Advertises `upgrade-v1` and runs under the `signed` policy. */
export const upgradeEligible = (s: Pick<Stick, 'capabilities' | 'imagePolicy'>): boolean =>
  s.capabilities.includes('upgrade-v1') && s.imagePolicy === 'signed';

/** Its version is a release version older than `target`'s (`0.0.0-dev`, `dev`: never behind). */
export function upgradeBehind(version: string | null, target: UpgradeTarget): boolean {
  const mine = version === null ? null : parseReleaseVersion(version);
  const theirs = parseReleaseVersion(target.version);
  return mine !== null && theirs !== null && compareReleaseVersions(mine, theirs) < 0;
}

/** Not seen for longer than STICK_GONE_MS, or never seen. */
const stickGone = (s: Pick<Stick, 'lastSeenAt'>, now: Date): boolean =>
  s.lastSeenAt === null || now.getTime() - Date.parse(s.lastSeenAt) > STICK_GONE_MS;

export type StickUpgradeStatus =
  | { status: 'none' | 'up-to-date' | 'available' | 'needs-reinstall' | 'upgrading' | 'waiting' }
  | { status: 'failed' | 'refused'; reason: string };

/**
 * Where a stick stands against the server's release (issue #427), for the sticks page: `none`
 * without a target, else its row for the target's version, else whether it is behind and can
 * upgrade in place. A pending request on a stick gone longer than STICK_GONE_MS, or never seen,
 * is `waiting` (#1079): the upgrade only starts once the stick asks for work again.
 */
export function stickUpgradeStatus(
  db: Db,
  stick: Pick<Stick, 'id' | 'capabilities' | 'imagePolicy' | 'version' | 'lastSeenAt'>,
  target: UpgradeTarget | null,
  now: Date,
): StickUpgradeStatus {
  if (!target) return { status: 'none' };
  const row = getStickUpgrade(db, stick.id);
  const behind = upgradeBehind(stick.version, target);
  if (row && row.targetVersion === target.version && behind) {
    if (row.state === 'pending') return { status: stickGone(stick, now) ? 'waiting' : 'upgrading' };
    if (row.state === 'failed' || row.state === 'refused')
      return { status: row.state, reason: row.reason ?? '' };
  }
  if (!behind) return { status: 'up-to-date' };
  return { status: upgradeEligible(stick) ? 'available' : 'needs-reinstall' };
}
