import { createHash } from 'node:crypto';
import { DropResultSchema, redact } from '@jumpmaster/protocol';
import type { DropZoneConfig } from './config.js';
import { applyCreditsEffect, CREDITS_STOP } from './credits.js';
import { crewBodySha, liveCrewBody } from './crew/flush.js';
import { isItemWaiting, itemWaitWhy } from './crew/item-waits.js';
import {
  type ClosedIssue,
  COMMAND_DONE_REASON,
  type CrewIssue,
  closedList,
  closedWithoutMerging,
  getArbitration,
  getCrewIssue,
  getCrewRetry,
  issueArbitrationSubject,
  listCrewIssues,
  listCrewRetries,
  reopenFailedTriage,
  setCrewIssue,
  type UnfinishedIssue,
  unfinishedList,
  unfinishedObjectiveIssues,
} from './crew/store.js';
import type { Db } from './db/open.js';
import {
  ACTIVE_STATES_SQL,
  activeDropFor,
  deleteOutbox,
  type GatePark,
  getGatePark,
  getOutbox,
  getPullRequest,
  getWorkItem,
  getZoneMode,
  isKilled,
  listWorkItems,
  recordGateAllowance,
  setWorkItemState,
  type WorkItem,
} from './db/repo.js';
import { enableFable } from './fable.js';
import { GATE_PARK_PREFIXES, gateParkAllowable } from './flow/decide.js';
import { gateDigest } from './flow/snapshot.js';
import { serverScrubSet } from './forge/scrub-set.js';
import { gateFailureWhy } from './gate-output.js';
import {
  closeProposedGoalChange,
  GOAL_CHANGE_PREFIX,
  getGoalChange,
  openGoalChange,
} from './goal-change.js';
import { GOAL_KEY, recordObjectiveDone } from './goals.js';
import {
  type CommentIssuePayload,
  commentMarker,
  type ForgePair,
  type Op,
  runOp,
  sanitizeCrewText,
  type UpdateIssuePayload,
} from './outbox.js';
import { retryParkedItem } from './sync.js';

export type BriefingKind =
  | 'parked'
  | 'promote'
  | 'promote_held'
  | 'refute_exhausted'
  | 'crew'
  | 'credits_required'
  | 'objective_done'
  | 'goal_change'
  | 'ci_backlog'
  /** One CI failure shared by many open PRs (#991). */
  | 'shared_failure'
  /** A zone stalled for an hour, every crew slot held by a waiting promotion (#1041). */
  | 'zone_stalled';
/** Every option effect the server defines. */
export const EFFECTS = [
  'none',
  'retry_item',
  'close_item',
  'promote_issue',
  'reject_issue',
  'restage_issue',
  'enable_fable',
  'allow_gate_change',
  'resume_after_credits',
  'advance_objective',
  'open_goal_change',
  'retry_triage',
] as const;
export type Effect = (typeof EFFECTS)[number];

/**
 * What each option effect does, in one line beside its label on the page and in `ctl briefings`.
 * `byKind` says it more exactly for a kind whose `none` means something else (Leave parked, Noted).
 */
export const EFFECT_TEXT: Record<
  Effect,
  { text: string; byKind?: Partial<Record<BriefingKind, string>> }
> = {
  none: {
    text: 'recorded as guidance for the crew; nothing changes on GitHub',
    byKind: {
      parked: 'the item stays parked; nothing runs and nothing changes on GitHub',
      credits_required: 'recorded; nothing runs on credits and nothing changes on GitHub',
      ci_backlog:
        'Noted: the briefing is not raised again while this backlog lasts; the hold lifts by itself once checks start',
      zone_stalled:
        'Noted: the briefing is not raised again while this stall lasts; nothing else changes',
      shared_failure:
        'Noted: the hold lifts by itself once fewer than 3 open PRs fail this way; fix the cause on the default branch',
    },
  },
  retry_item: {
    text: 'the parked item goes back to work: an agent runs it again from where it parked, with your note, if you wrote one, as direction',
  },
  close_item: {
    text: 'closes the issue as completed with a comment and stops work on it; nothing is merged',
  },
  promote_issue: { text: 'the issue gets the ready label; an implementer takes it as written' },
  reject_issue: { text: 'the issue is closed; the crew may file a replacement' },
  restage_issue: {
    text: 'the issue text is taken as edited on GitHub, and a fresh refute reviews it before any promotion',
  },
  enable_fable: { text: 'drops may run on Fable again; nothing changes on GitHub' },
  allow_gate_change: {
    text: 'the gate changes listed are allowed for this head only; the item can then merge',
  },
  resume_after_credits: {
    text: 'drops start again and run on credits until the limit given; nothing changes on GitHub',
  },
  advance_objective: {
    text: 'the objective is recorded as done; the crew moves to the next one in the goal file',
  },
  open_goal_change: {
    text: 'a pull request changing the goal file is opened; it merges only after you confirm it in the browser',
  },
  retry_triage: {
    text: 'the issue is triaged again, with fresh attempts, told why the last result was refused and given your note, if you wrote one, as direction',
  },
};

/** The line beside an option's label: what choosing it does. */
export const effectText = (kind: BriefingKind, effect: Effect): string =>
  EFFECT_TEXT[effect].byKind?.[kind] ?? EFFECT_TEXT[effect].text;
/**
 * `sha` is set by the server on an `allow_gate_change` option: the head it was offered for. A crew
 * briefing carries effect `none` only, so it can never offer one.
 */
export type BriefingOption = {
  id: string;
  label: string;
  effect: Effect;
  sha?: string;
  /** With `sha`: the merge base and gateDigest of the changes the briefing listed. */
  mergeBase?: string;
  digest?: string;
  prNumber?: number;
};
/** `dismissed`: Command took it off the floor without ruling; its condition is not ruled on. */
export type BriefingState = 'open' | 'ruled' | 'withdrawn' | 'dismissed';
/**
 * Who raised a briefing: the server, a crew drop, or Command's own assistant over MCP. Only the
 * server defines effects; `crew` and `mcp` briefings carry effect `none` only.
 */
export type BriefingSource = 'server' | 'crew' | 'mcp';

export type NewBriefing = {
  zoneId: string;
  kind: BriefingKind;
  /** What the briefing is about (`item:<id>`, `issue:<crewIssueId>`, or crew text). */
  subject: string;
  decision: string;
  why: string;
  options: BriefingOption[];
  recommendation?: string;
  onHold?: string;
  source: BriefingSource;
  sourceRef?: string | null;
  /**
   * An `objective_done` briefing's why as the crew lead reported it, kept apart from the lines the
   * server adds to `why` (`objectiveDoneWhy`, #978). Null or absent for every other briefing.
   */
  leadWhy?: string | null;
  /**
   * The key of the crew issue of the same zone whose decision a crew briefing asks for (#1074),
   * so Command's ruling on it reaches that issue's drops. Null or absent: no link. Updating an
   * open briefing sets it to this, so an entry without it clears the link.
   */
  issueKey?: string | null;
};

export type Briefing = Required<Omit<NewBriefing, 'sourceRef' | 'leadWhy' | 'issueKey'>> & {
  id: number;
  sourceRef: string | null;
  state: BriefingState;
  diagnoseAttempts: number;
  /** A parked briefing's diagnosis by the crew, shown beside the server-built `why`. */
  diagnosis: string | null;
  /** `whyBasis` of the `why` the diagnosis was about. */
  diagnosisBasis: string | null;
  createdAt: string;
  updatedAt: string;
};

export type Ruling = {
  id: number;
  zoneId: string;
  briefingId: number;
  choice: string;
  note: string;
  createdAt: string;
  appliedAt: string | null;
  applyError: string | null;
  /** The ruled briefing's diagnosis, if it had one: what Command read when it ruled. */
  diagnosis: string | null;
  /** The chosen option's effect, as recorded when Command ruled (`null` if unknown). */
  effect: Effect | null;
  /** The chosen option's label, as recorded when Command ruled (`null` if unknown). */
  label: string | null;
};

/**
 * Effects that move a crew issue toward work (or read the forge for it): with the zone's crew
 * disabled they wait, recorded, and apply once it is enabled again. `reject_issue` never waits:
 * it is Command's brake on a promoted issue before its work starts.
 */
export const WAITS_FOR_CREW: ReadonlySet<Effect> = new Set<Effect>([
  'promote_issue',
  'restage_issue',
]);

/**
 * What a diagnosis is about: the sha256 of the server-built `why` it was asked for. A diagnosis is
 * shown only while the briefing's `why` still hashes to it.
 */
export const whyBasis = (why: string): string => createHash('sha256').update(why).digest('hex');

/**
 * Writes a diagnosis beside a briefing's server-written why: `basis` is the `whyBasis` of the why
 * it answers, so a refresh that changes the why clears it. With `spent`, the briefing counts as
 * diagnosed (`diagnose_attempts` at least 1), so no diagnose drop runs on top.
 */
export function recordDiagnosis(
  db: Db,
  briefingId: number,
  d: { diagnosis: string; basis: string; recommendation: string },
  now: Date,
  opts: { spent?: boolean } = {},
): void {
  db.prepare(
    `UPDATE briefings SET diagnosis = ?, diagnosis_basis = ?, recommendation = ?, updated_at = ?
       WHERE id = ?`,
  ).run(d.diagnosis, d.basis, d.recommendation, now.toISOString(), briefingId);
  if (opts.spent) {
    db.prepare(
      'UPDATE briefings SET diagnose_attempts = MAX(diagnose_attempts, 1) WHERE id = ?',
    ).run(briefingId);
  }
}

const BRIEFING_COLS = `id, zone_id AS zoneId, kind, subject, decision, why, options_json AS optionsJson,
  recommendation, on_hold AS onHold, source, source_ref AS sourceRef, state,
  diagnose_attempts AS diagnoseAttempts, diagnosis, diagnosis_basis AS diagnosisBasis,
  created_at AS createdAt, updated_at AS updatedAt`;

const RULING_COLS = `r.id, r.zone_id AS zoneId, r.briefing_id AS briefingId, r.choice, r.note,
  r.created_at AS createdAt, r.applied_at AS appliedAt, r.apply_error AS applyError,
  r.choice_label AS choiceLabel, r.choice_effect AS choiceEffect,
  b.diagnosis, b.options_json AS optionsJson`;

/**
 * A short digest of what a briefing shows Command (decision, why, recommendation, on hold, and
 * the options' ids, labels and effects): given by the page and `ctl briefings`, so a ruling can
 * say what it was made on.
 */
export const optionsDigest = (
  b: Pick<Briefing, 'decision' | 'why' | 'recommendation' | 'onHold' | 'options'>,
): string =>
  createHash('sha256')
    .update(
      JSON.stringify([
        b.decision,
        b.why,
        b.recommendation,
        b.onHold,
        b.options.map((o) => [o.id, o.label, o.effect]),
      ]),
    )
    .digest('hex')
    .slice(0, 16);

type BriefingRow = Omit<Briefing, 'options'> & { optionsJson: string };
const toBriefing = ({ optionsJson, ...r }: BriefingRow): Briefing => ({
  ...r,
  options: JSON.parse(optionsJson) as BriefingOption[],
});

/**
 * Raises a briefing, or updates the open one on the same subject. A crew-raised briefing may only
 * carry options with effect `none`: only the server defines effects. Never touches a diagnosis:
 * `syncParkBriefings` decides when one no longer applies.
 */
export function raiseBriefing(db: Db, b: NewBriefing, now: Date): number {
  if (b.source !== 'server' && b.options.some((o) => o.effect !== 'none')) {
    throw new Error(`a ${b.source} briefing may only carry options with effect none`);
  }
  const at = now.toISOString();
  const params = {
    zoneId: b.zoneId,
    kind: b.kind,
    subject: b.subject,
    decision: b.decision,
    why: b.why,
    optionsJson: JSON.stringify(b.options),
    recommendation: b.recommendation ?? '',
    onHold: b.onHold ?? '',
    source: b.source,
    sourceRef: b.sourceRef ?? null,
    leadWhy: b.leadWhy ?? null,
    issueKey: b.issueKey ?? null,
    at,
  };
  return db.transaction(() => {
    const open = db
      .prepare(`SELECT id FROM briefings WHERE zone_id = ? AND subject = ? AND state = 'open'`)
      .get(b.zoneId, b.subject) as { id: number } | undefined;
    if (open) {
      db.prepare(
        `UPDATE briefings SET kind = @kind, decision = @decision, why = @why,
           options_json = @optionsJson, recommendation = @recommendation, on_hold = @onHold,
           source = @source, source_ref = @sourceRef, lead_why = @leadWhy, issue_key = @issueKey,
           updated_at = @at
           WHERE id = @id`,
      ).run({ ...params, id: open.id });
      return open.id;
    }
    const r = db
      .prepare(
        `INSERT INTO briefings (zone_id, kind, subject, decision, why, options_json, recommendation,
           on_hold, source, source_ref, lead_why, issue_key, state, created_at, updated_at)
         VALUES (@zoneId, @kind, @subject, @decision, @why, @optionsJson, @recommendation, @onHold,
           @source, @sourceRef, @leadWhy, @issueKey, 'open', @at, @at)`,
      )
      .run(params);
    return Number(r.lastInsertRowid);
  })();
}

/**
 * The subject's latest briefing if Command answered it (ruled or dismissed) and it is still in
 * force: its `source_ref` not yet cleared by `endAnsweredBriefing`. Else null. For a briefing
 * that stands for a condition lasting over many passes (#1031): once answered it is not raised
 * again while the condition lasts.
 */
export function answeredBriefingInForce(
  db: Db,
  zoneId: string,
  subject: string,
): { id: number; sourceRef: string } | null {
  const row = db
    .prepare(
      `SELECT id, state, source_ref AS sourceRef FROM briefings
         WHERE zone_id = ? AND subject = ? ORDER BY id DESC LIMIT 1`,
    )
    .get(zoneId, subject) as { id: number; state: string; sourceRef: string | null } | undefined;
  if (!row || (row.state !== 'ruled' && row.state !== 'dismissed')) return null;
  if (row.sourceRef === null || row.sourceRef === '') return null;
  return { id: row.id, sourceRef: row.sourceRef };
}

/** Keep an answered briefing's `source_ref` current while its condition lasts (#1031). */
export function refreshAnsweredBriefing(db: Db, id: number, sourceRef: string): void {
  db.prepare(
    `UPDATE briefings SET source_ref = ? WHERE id = ? AND state IN ('ruled','dismissed')`,
  ).run(sourceRef, id);
}

/**
 * The condition behind the subject's answered briefings is over (#1031): their `source_ref` is
 * cleared, so they no longer count as in force and a later occurrence is briefed afresh. Their
 * `updated_at` becomes `now`, when it was found over (#1052).
 */
export function endAnsweredBriefing(db: Db, zoneId: string, subject: string, now: Date): void {
  db.prepare(
    `UPDATE briefings SET source_ref = NULL, updated_at = ?
       WHERE zone_id = ? AND subject = ? AND state IN ('ruled','dismissed')
         AND source_ref IS NOT NULL`,
  ).run(now.toISOString(), zoneId, subject);
}

export function withdrawBriefing(db: Db, zoneId: string, subject: string, now: Date): void {
  db.prepare(
    `UPDATE briefings SET state = 'withdrawn', updated_at = ?
       WHERE zone_id = ? AND subject = ? AND state = 'open'`,
  ).run(now.toISOString(), zoneId, subject);
}

/**
 * Whether a briefing is the credits stop: it holds all dispatch, not its zone, which is only the
 * zone of the drop that tripped it (or `''`). `syncCreditsBriefing` alone withdraws it, so a zone's
 * removal leaves it open and the floor lists it whatever its zone (#541).
 */
export const isCreditsStop = (b: Pick<Briefing, 'subject'>): boolean =>
  b.subject.startsWith(CREDITS_STOP);

/** SQL: the briefing is not the credits stop (`isCreditsStop`); binds `@stop`. */
const NOT_CREDITS_STOP = `substr(subject, 1, length(@stop)) <> @stop`;

/**
 * Withdraws every open briefing of a zone (issue #178): the zone was removed, so nothing will
 * rule them. The credits stop stays open (#541). Returns how many were withdrawn.
 */
export function withdrawZoneBriefings(db: Db, zoneId: string, now: Date): number {
  return db
    .prepare(
      `UPDATE briefings SET state = 'withdrawn', updated_at = @now
         WHERE zone_id = @zoneId AND state = 'open' AND ${NOT_CREDITS_STOP}`,
    )
    .run({ now: now.toISOString(), zoneId, stop: CREDITS_STOP }).changes;
}

/**
 * Withdraws every open briefing whose zone is not among `zoneIds`, except the credits stop
 * (#541); returns how many.
 */
export function withdrawBriefingsOutside(db: Db, zoneIds: readonly string[], now: Date): number {
  return db
    .prepare(
      `UPDATE briefings SET state = 'withdrawn', updated_at = @now
         WHERE state = 'open' AND zone_id NOT IN (SELECT value FROM json_each(@zoneIds))
           AND ${NOT_CREDITS_STOP}`,
    )
    .run({ now: now.toISOString(), zoneIds: JSON.stringify(zoneIds), stop: CREDITS_STOP }).changes;
}

export function listBriefings(
  db: Db,
  q: { zoneId?: string; state?: BriefingState } = {},
): Briefing[] {
  const rows = db
    .prepare(
      `SELECT ${BRIEFING_COLS} FROM briefings
         WHERE (@zoneId IS NULL OR zone_id = @zoneId) AND (@state IS NULL OR state = @state)
         ORDER BY id`,
    )
    .all({ zoneId: q.zoneId ?? null, state: q.state ?? null }) as BriefingRow[];
  return rows.map(toBriefing);
}

/** A zone whose open briefings the floor holds back: one line for the lot, not each briefing. */
export type HeldZone = { zoneId: string; repo: string; mode: string; count: number };

/** Modes in which a zone starts no work, so its briefings wait off the floor (issue #98). */
export const HELD_MODES: ReadonlySet<string> = new Set(['paused', 'observe']);

/**
 * Briefing kinds that are notices with a veto, not requests: they go ahead unless Command stops
 * them, so they never count as needing Command (#449).
 */
export const NOTICE_KINDS: ReadonlySet<BriefingKind> = new Set<BriefingKind>(['promote_held']);

/** Whether an open briefing is a notice (goes ahead unless stopped), not one that needs Command. */
export const isNotice = (b: Pick<Briefing, 'kind'>): boolean => NOTICE_KINDS.has(b.kind);

/**
 * The open briefings the floor lists as needing Command, the notices that go ahead unless Command
 * stops them, and the zones (paused or observing) whose briefings it holds back (every kind). Only
 * the floor's view: the briefings are unchanged, and resuming the zone lists them again. A
 * briefing of a zone not among `zones` (removed from the config) is not counted at all (#178),
 * except the credits stop, which holds all dispatch whatever its zone (#541).
 */
export function floorBriefings(
  db: Db,
  zones: readonly Pick<DropZoneConfig, 'id' | 'repo' | 'mode'>[],
): { listed: Briefing[]; notices: Briefing[]; held: HeldZone[] } {
  const open = listBriefings(db, { state: 'open' });
  const held = zones
    .map((z) => ({ zoneId: z.id, repo: z.repo, mode: getZoneMode(db, z.id, z.mode), count: 0 }))
    .filter((z) => HELD_MODES.has(z.mode));
  const byZone = new Map(held.map((z) => [z.zoneId, z]));
  const configured = new Set(zones.map((z) => z.id));
  const listed: Briefing[] = [];
  const notices: Briefing[] = [];
  for (const b of open) {
    if (!configured.has(b.zoneId) && !isCreditsStop(b)) continue;
    const h = byZone.get(b.zoneId);
    if (h) h.count++;
    else if (isNotice(b)) notices.push(b);
    else listed.push(b);
  }
  return { listed, notices, held: held.filter((z) => z.count > 0) };
}

export function getBriefing(db: Db, id: number): Briefing | undefined {
  const r = db.prepare(`SELECT ${BRIEFING_COLS} FROM briefings WHERE id = ?`).get(id) as
    | BriefingRow
    | undefined;
  return r && toBriefing(r);
}

/** Whether an open briefing exists on `subject`. */
export function hasOpenBriefing(db: Db, zoneId: string, subject: string): boolean {
  return (
    db
      .prepare(`SELECT 1 FROM briefings WHERE zone_id = ? AND subject = ? AND state = 'open'`)
      .get(zoneId, subject) !== undefined
  );
}

/**
 * Whether Command has ruled on a briefing on `subject` and the ruling waits to be applied: neither
 * applied nor failed. A ruling that failed to apply is not pending, so the question can be asked again.
 */
export function hasPendingRuling(db: Db, zoneId: string, subject: string): boolean {
  return (
    db
      .prepare(
        `SELECT 1 FROM rulings r JOIN briefings b ON b.id = r.briefing_id
         WHERE r.zone_id = ? AND b.zone_id = ? AND b.subject = ?
           AND r.applied_at IS NULL AND r.apply_error IS NULL`,
      )
      .get(zoneId, zoneId, subject) !== undefined
  );
}

/**
 * Who made a ruling: the browser (`session`), `ctl` (`token`) or the chat assistant (`chat`). Only
 * Command's own (`COMMAND_VIAS`) note rides a retried item's next attempt as direction.
 */
export type RulingVia = 'session' | 'token' | 'chat';
export const COMMAND_VIAS: readonly RulingVia[] = ['session', 'token'];

/**
 * Records Command's ruling in one transaction; it is applied by the next pass. `seen.via` records
 * who made it (absent: unknown, and its note is never carried as direction). A briefing is
 * ruled once: a second ruling (another tab) is 409. The chosen option's label and effect are
 * recorded with it. An assistant (MCP) briefing can be rewritten while open, so a ruling on one
 * must name the option set it was made on (`optionsDigest`); otherwise, or if they changed, 409.
 */
export function ruleBriefing(
  db: Db,
  id: number,
  optionId: string,
  note: string,
  now: Date,
  seen: { optionsDigest?: string; via?: RulingVia } = {},
):
  | { ok: true; rulingId: number }
  | { ok: false; status: 404 | 409 | 400; reason?: 'options changed' } {
  return db.transaction(() => {
    const b = getBriefing(db, id);
    if (!b) return { ok: false as const, status: 404 as const };
    const option = b.options.find((o) => o.id === optionId);
    if (!option) return { ok: false as const, status: 400 as const };
    if (b.source === 'mcp' && seen.optionsDigest !== optionsDigest(b)) {
      return { ok: false as const, status: 409 as const, reason: 'options changed' as const };
    }
    const at = now.toISOString();
    const won = db
      .prepare(
        `UPDATE briefings SET state = 'ruled', updated_at = ? WHERE id = ? AND state = 'open'`,
      )
      .run(at, id).changes;
    if (won === 0) return { ok: false as const, status: 409 as const };
    const r = db
      .prepare(
        `INSERT INTO rulings (zone_id, briefing_id, choice, note, created_at, choice_label,
           choice_effect, via) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(b.zoneId, id, optionId, note, at, option.label, option.effect, seen.via ?? null);
    return { ok: true as const, rulingId: Number(r.lastInsertRowid) };
  })();
}

/**
 * Dismisses the zone's open briefings among `ids` (the ones Command was shown), each as one
 * dismissal: no ruling is recorded, so no effect applies and nothing is written to the forge.
 * Returns the ids dismissed; another zone's briefing, or one no longer open, is left alone.
 */
export function dismissZoneBriefings(
  db: Db,
  zoneId: string,
  ids: readonly number[],
  now: Date,
): number[] {
  const dismiss = db.prepare(
    `UPDATE briefings SET state = 'dismissed', updated_at = ?
       WHERE id = ? AND zone_id = ? AND state = 'open'`,
  );
  return db.transaction(() =>
    [...new Set(ids)].filter((id) => dismiss.run(now.toISOString(), id, zoneId).changes === 1),
  )();
}

/** Whether every one of `ids` names a briefing of `zoneId` (and there is at least one). */
export function allBriefingsOfZone(db: Db, zoneId: string, ids: readonly number[]): boolean {
  if (ids.length === 0) return false;
  const of = db.prepare(`SELECT zone_id AS zoneId FROM briefings WHERE id = ?`);
  return ids.every((id) => (of.get(id) as { zoneId: string } | undefined)?.zoneId === zoneId);
}

/** listRulings' limit for every ruling: SQLite reads a negative LIMIT as none. */
export const ALL_RULINGS = -1;

export function listRulings(db: Db, zoneId: string, limit = 50): Ruling[] {
  const rows = db
    .prepare(
      `SELECT ${RULING_COLS} FROM rulings r JOIN briefings b ON b.id = r.briefing_id
         WHERE r.zone_id = ? ORDER BY r.id DESC LIMIT ?`,
    )
    .all(zoneId, limit) as (Omit<Ruling, 'effect' | 'label'> & {
    optionsJson: string;
    choiceLabel: string | null;
    choiceEffect: Effect | null;
  })[];
  return rows.map(({ optionsJson, choiceLabel, choiceEffect, ...r }) => {
    // Rulings from before v14 recorded no snapshot: fall back to the briefing's options.
    const current = (JSON.parse(optionsJson) as BriefingOption[]).find((o) => o.id === r.choice);
    return {
      ...r,
      effect: choiceEffect ?? current?.effect ?? null,
      label: choiceLabel ?? current?.label ?? null,
    };
  });
}

export type RulingDeps = {
  forges(zoneId: string): ForgePair;
  zone(zoneId: string): DropZoneConfig;
};

const ISSUE_ACTIONABLE = new Set(['staged', 'promote_held', 'promoting']);

const idOf = (subject: string, prefix: string): number | null => {
  if (!subject.startsWith(prefix)) return null;
  const n = Number(subject.slice(prefix.length));
  return Number.isInteger(n) ? n : null;
};

/** What an `objective_done` briefing is about: `objective:<goal key>`. */
export const OBJECTIVE_PREFIX = 'objective:';

/**
 * Applies one effect to the briefing's subject. Idempotent: an effect whose subject has moved on
 * does nothing. Returns false when it could not run yet (try again next pass); throws on error.
 * `ruling` is the ruling applying it and its briefing's source: `advance_objective` and
 * `open_goal_change` apply only through a ruling on a server briefing.
 */
export async function applyEffect(
  db: Db,
  deps: RulingDeps,
  zoneId: string,
  subject: string,
  effect: Effect,
  now: Date,
  ruling: { rulingId?: number; source?: BriefingSource } = {},
): Promise<boolean> {
  switch (effect) {
    case 'none':
      return true;
    case 'retry_item': {
      const id = idOf(subject, 'item:');
      if (id === null) throw new Error(`retry_item needs an item subject, got ${subject}`);
      const item = getWorkItem(db, id);
      if (!item || item.state !== 'parked') return true;
      return retryParkedItem(db, deps.forges(zoneId), item, now);
    }
    case 'promote_issue':
    case 'reject_issue': {
      const id = idOf(subject, 'issue:');
      if (id === null) throw new Error(`${effect} needs a crew issue subject, got ${subject}`);
      const issue = getCrewIssue(db, id);
      if (!issue) return true;
      if (effect === 'reject_issue' && issue.state === 'promoted') {
        // Promoted, perhaps by a write in flight when Command ruled: still rejectable until the
        // work starts. Closing the issue (rejecting) takes it out of intake.
        const item =
          issue.number === null
            ? undefined
            : listWorkItems(db, issue.zoneId).find((w) => w.issueNumber === issue.number);
        if (item && (item.state !== 'ready' || activeDropFor(db, item.id))) {
          throw new Error('already started');
        }
        if (item) setWorkItemState(db, item.id, 'done', 'rejected by Command', now);
        setCrewIssue(db, id, { state: 'rejecting' }, now);
        return true;
      }
      if (!ISSUE_ACTIONABLE.has(issue.state)) return true;
      const state = effect === 'promote_issue' ? 'promoting' : 'rejecting';
      setCrewIssue(db, id, { state }, now);
      return true;
    }
    case 'restage_issue': {
      // Takes the body as edited on the forge, so a fresh refute judges what will be promoted.
      const id = idOf(subject, 'issue:');
      if (id === null) throw new Error(`restage_issue needs a crew issue subject, got ${subject}`);
      const issue = getCrewIssue(db, id);
      if (!issue || issue.state !== 'staged' || issue.number === null) return true;
      const live = await deps.forges(zoneId).author.getIssue(issue.number);
      if (!live) return false;
      const body = liveCrewBody(live.body);
      setCrewIssue(
        db,
        id,
        { body, bodySha: crewBodySha(body), refutedSha: null, refuteCount: 0 },
        now,
      );
      return true;
    }
    case 'enable_fable':
      enableFable(db, now);
      return true;
    case 'allow_gate_change':
      throw new Error('allow_gate_change applies only through a ruling');
    case 'close_item':
      throw new Error('close_item applies only through a ruling');
    case 'resume_after_credits':
      applyCreditsEffect(db, subject, effect, now);
      return true;
    case 'advance_objective': {
      // The key is the briefing's own subject: a late ruling marks only what it was raised for.
      const key = subject.startsWith(OBJECTIVE_PREFIX)
        ? subject.slice(OBJECTIVE_PREFIX.length)
        : '';
      if (!GOAL_KEY.test(key)) {
        throw new Error(`advance_objective needs an objective subject, got ${subject}`);
      }
      if (ruling.rulingId === undefined || ruling.source !== 'server') {
        throw new Error('advance_objective applies only through a ruling');
      }
      recordObjectiveDone(db, zoneId, key, ruling.rulingId, now);
      return true;
    }
    case 'open_goal_change': {
      // The change is the briefing's own subject: a ruling opens only what it was raised for.
      const id = idOf(subject, GOAL_CHANGE_PREFIX);
      if (id === null) {
        throw new Error(`open_goal_change needs a goal-change subject, got ${subject}`);
      }
      if (ruling.rulingId === undefined || ruling.source !== 'server') {
        throw new Error('open_goal_change applies only through a ruling');
      }
      const change = getGoalChange(db, id);
      if (!change || change.zoneId !== zoneId || change.source !== 'crew') {
        throw new Error('no such goal change from the crew');
      }
      // Opens the PR and nothing more: merging waits for the owner's confirmation in the browser.
      const opened = await openGoalChange(db, deps.forges(zoneId), deps.zone(zoneId), id, now);
      if (opened === 'retry') return false;
      if (opened === 'refused') {
        throw new Error(getGoalChange(db, id)?.error ?? 'goal change refused');
      }
      return true;
    }
    case 'retry_triage': {
      // The request is the one this ruling's briefing was raised for: once per ruling.
      if (ruling.rulingId === undefined || ruling.source !== 'server') {
        throw new Error('retry_triage applies only through a ruling');
      }
      const row = db
        .prepare('SELECT briefing_id AS b FROM rulings WHERE id = ? AND zone_id = ?')
        .get(ruling.rulingId, zoneId) as { b: number } | undefined;
      if (row) reopenFailedTriage(db, row.b, now);
      return true;
    }
  }
}

const NOT_ALLOWABLE = 'allow_gate_change needs a server parked briefing with a head';
/** An Allow ruled on a briefing that no longer says what the item is parked on. */
const OUT_OF_DATE = 'briefing out of date';
/** PR reads that fail (other than a 404) before an allow ruling gives up. */
const MAX_APPLY_ATTEMPTS = 10;

/**
 * Applies an `allow_gate_change` ruling: records Command's allowance of the option's head for the
 * item. Allows nothing (throws `head moved`) when the PR's head is no longer that SHA. Idempotent;
 * an item that left parked meanwhile is left alone. Returns false when the PR can't be read yet.
 */
export async function applyGateAllowance(
  db: Db,
  deps: RulingDeps,
  zoneId: string,
  ruling: {
    id: number;
    subject: string;
    kind: BriefingKind;
    source: BriefingSource;
    why: string;
  },
  option: BriefingOption,
  now: Date,
): Promise<boolean> {
  const itemId = idOf(ruling.subject, 'item:');
  const { sha, mergeBase, digest, prNumber } = option;
  if (ruling.source !== 'server' || ruling.kind !== 'parked' || itemId === null) {
    throw new Error(NOT_ALLOWABLE);
  }
  if (!sha || !mergeBase || !digest || prNumber === undefined) throw new Error(NOT_ALLOWABLE);
  const item = getWorkItem(db, itemId);
  if (!item || item.dropZoneId !== zoneId || item.state !== 'parked') return true;
  // Command allowed what its briefing showed: the briefing raised now must be the same one.
  const current = parkBriefing(db, zoneId, item);
  const allowNow = current.options.find((o) => o.effect === 'allow_gate_change');
  if (current.why !== ruling.why || JSON.stringify(allowNow) !== JSON.stringify(option)) {
    throw new Error(OUT_OF_DATE);
  }
  // (parkBriefing offers Allow only while the item's current PR is the one judged.)
  let pr: Awaited<ReturnType<ForgePair['author']['getPull']>>;
  try {
    pr = await deps.forges(zoneId).author.getPull(prNumber);
  } catch {
    // Not a 404 (that reads as null): try again next pass, but not forever.
    const tries = db
      .prepare(
        'UPDATE rulings SET apply_attempts = apply_attempts + 1 WHERE id = ? RETURNING apply_attempts AS n',
      )
      .get(ruling.id) as { n: number } | undefined;
    if ((tries?.n ?? MAX_APPLY_ATTEMPTS) >= MAX_APPLY_ATTEMPTS)
      throw new Error('forge unavailable');
    return false;
  }
  if (!pr || pr.state !== 'open' || pr.merged) throw new Error('pull request not open');
  if (pr.headSha !== sha) throw new Error('head moved');
  recordGateAllowance(
    db,
    { itemId, prNumber, headSha: sha, mergeBaseSha: mergeBase, digest, rulingId: ruling.id },
    now,
  );
  return true;
}

/** How a Close as done's `apply_error` starts once it gave up: its parked briefing is raised again. */
export const CLOSE_FAILED = 'close as done failed';
/** A Close as done's forge writes: found again by keys derived from the ruling's id. */
export const closeItemKeys = (zoneId: string, rulingId: number) => ({
  comment: `comment:${zoneId}:close-done:${rulingId}`,
  marker: commentMarker(zoneId, `close-done:${rulingId}`),
  close: `close:${zoneId}:close-done:${rulingId}`,
});

/**
 * Applies a Close as done ruling (`close_item`): a comment on the issue (with Command's note,
 * sanitized, and a line for a PR still open), then the issue closed as completed, then the item
 * `done`; each step only once the one before it is `done` in the outbox, so each write happens
 * once. An item no longer parked, or of another zone, is left alone. Returns false when a step is
 * not done yet: refused by the kill switch or observe mode (tried again, uncounted), or a forge
 * failure (tried again, at most `MAX_APPLY_ATTEMPTS` times; then it throws `CLOSE_FAILED`, and the
 * item stays parked).
 */
export async function applyCloseItem(
  db: Db,
  deps: RulingDeps,
  zoneId: string,
  ruling: { id: number; subject: string; note: string },
  now: Date,
): Promise<boolean> {
  const itemId = idOf(ruling.subject, 'item:');
  if (itemId === null) throw new Error(`close_item needs an item subject, got ${ruling.subject}`);
  const item = getWorkItem(db, itemId);
  if (!item || item.dropZoneId !== zoneId || item.state !== 'parked') return true;
  const keys = closeItemKeys(zoneId, ruling.id);
  const forges = deps.forges(zoneId);
  const failedTry = (error: string): false => {
    const tries = db
      .prepare(
        'UPDATE rulings SET apply_attempts = apply_attempts + 1 WHERE id = ? RETURNING apply_attempts AS n',
      )
      .get(ruling.id) as { n: number } | undefined;
    if ((tries?.n ?? MAX_APPLY_ATTEMPTS) >= MAX_APPLY_ATTEMPTS) {
      throw new Error(`${CLOSE_FAILED}: ${error}`);
    }
    return false;
  };
  const note = ruling.note.trim();
  const pr = getPullRequest(db, item.id);
  const body = [
    'Closed by Command as already done.',
    ...(note ? [sanitizeCrewText(note, [...serverScrubSet.values()])] : []),
    // Outside the sanitized note, so its number links.
    ...(pr?.state === 'open' ? [`PR #${pr.number} is still open.`] : []),
  ].join('\n\n');
  const comment: Op = {
    kind: 'comment_issue',
    opKey: keys.comment,
    zoneId,
    itemId: null,
    payload: { number: item.issueNumber, body, marker: keys.marker } satisfies CommentIssuePayload,
  };
  const close: Op = {
    kind: 'update_issue',
    opKey: keys.close,
    zoneId,
    itemId: null,
    payload: {
      number: item.issueNumber,
      state: 'closed',
      stateReason: 'completed',
    } satisfies UpdateIssuePayload,
  };
  try {
    // A refused comment (4xx) is tried afresh; one whose answer was lost is read back by marker.
    if (getOutbox(db, comment.opKey)?.state === 'failed') deleteOutbox(db, comment.opKey);
    const c = await runOp(db, forges, comment, now);
    if (c.state !== 'done') return failedTry(c.error ?? `comment ${c.state}`);
    // A close is read back by the issue's state, so one not done is sent again only if still open.
    const row = getOutbox(db, close.opKey);
    if (row && row.state !== 'done') deleteOutbox(db, close.opKey);
    const cl = await runOp(db, forges, close, now);
    if (cl.state !== 'done') return failedTry(cl.error ?? `close ${cl.state}`);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (message.startsWith(CLOSE_FAILED)) throw err;
    // The kill switch or observe mode refused the write: nothing was sent; wait for it to lift.
    if (isKilled(db) || getZoneMode(db, zoneId, deps.zone(zoneId).mode) === 'observe') {
      return false;
    }
    return failedTry(message);
  }
  setWorkItemState(db, item.id, 'done', COMMAND_DONE_REASON, now);
  return true;
}

/**
 * Applies the zone's recorded rulings that are neither applied nor failed, each exactly once. A
 * failed effect records `apply_error` and is not tried again. A ruling whose effect waits for the
 * crew (`WAITS_FOR_CREW`) stays pending while the zone's crew is disabled. `credits:*` rulings are
 * the pass's global step (`creditsPass`), in any zone mode. Returns how many were applied.
 */
/**
 * A Promote or Re-stage on an assistant's (MCP) staged issue applies with the crew off: the server
 * raised its briefing, the promotion is the same label write the crew's path makes, and a re-stage
 * (one forge read) earns a fresh Promote briefing for the edited body.
 */
function promotesWithoutCrew(db: Db, effect: Effect, subject: string): boolean {
  if (effect !== 'promote_issue' && effect !== 'restage_issue') return false;
  const id = idOf(subject, 'issue:');
  return id !== null && getCrewIssue(db, id)?.source === 'mcp';
}

export async function applyPendingRulings(
  db: Db,
  deps: RulingDeps,
  zoneId: string,
  now: Date,
): Promise<number> {
  const pending = db
    .prepare(
      `SELECT r.id, r.choice, r.note, b.subject, b.kind, b.source, b.why,
         b.options_json AS optionsJson
         FROM rulings r JOIN briefings b ON b.id = r.briefing_id
       WHERE r.zone_id = ? AND r.applied_at IS NULL AND r.apply_error IS NULL
         AND b.subject NOT LIKE 'credits:%' ORDER BY r.id`,
    )
    .all(zoneId) as {
    id: number;
    choice: string;
    note: string;
    subject: string;
    kind: BriefingKind;
    source: BriefingSource;
    why: string;
    optionsJson: string;
  }[];
  let applied = 0;
  for (const r of pending) {
    const option = (JSON.parse(r.optionsJson) as BriefingOption[]).find((o) => o.id === r.choice);
    try {
      if (!option) throw new Error(`option ${r.choice} is not on the briefing`);
      if (
        WAITS_FOR_CREW.has(option.effect) &&
        !deps.zone(zoneId).crew?.enabled &&
        !promotesWithoutCrew(db, option.effect, r.subject)
      )
        continue;
      const done =
        option.effect === 'allow_gate_change'
          ? await applyGateAllowance(db, deps, zoneId, r, option, now)
          : option.effect === 'close_item'
            ? await applyCloseItem(db, deps, zoneId, r, now)
            : await applyEffect(db, deps, zoneId, r.subject, option.effect, now, {
                rulingId: r.id,
                source: r.source,
              });
      if (!done) continue;
      if (r.kind === 'goal_change' && r.source === 'server' && option.effect === 'none') {
        // Leave the goals as they are: the crew's proposal is closed, so nothing ever opens it.
        const id = idOf(r.subject, GOAL_CHANGE_PREFIX);
        if (id !== null) closeProposedGoalChange(db, zoneId, id, now);
      }
      db.prepare('UPDATE rulings SET applied_at = ? WHERE id = ?').run(now.toISOString(), r.id);
      applied++;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      db.prepare('UPDATE rulings SET apply_error = ? WHERE id = ?').run(message, r.id);
    }
  }
  return applied;
}

/**
 * One open `parked` briefing per parked item, withdrawn once the item leaves parked, and refreshed
 * while open when what it would say has changed (a new head judged, a park that became or stopped
 * being fully read). A refresh keeps the crew's diagnosis and recommendation while the server-built
 * `why` is unchanged; when the `why` changes they no longer apply: they are cleared and the
 * briefing is diagnosed afresh. An item whose briefing was ruled is not briefed again until it
 * parks again or its gate park is judged afresh (a new head, merge base or change list), unless
 * the ruling was refused as out of date: then Command is asked again about what it is parked on,
 * or its Close as done gave up (`CLOSE_FAILED`): then it is asked again, the error in the why.
 * A dismissed briefing counts as answered the same way. An item with a crew retry recorded and not
 * yet applied is not briefed: the crew is retrying it (#396). Nor is an item waiting for other
 * issues to be merged (#1088): it starts again by itself.
 */
export function syncParkBriefings(db: Db, zone: DropZoneConfig, now: Date): void {
  const parked = listWorkItems(db, zone.id, 'parked');
  const parkedIds = new Set(parked.map((i) => i.id));
  for (const b of listBriefings(db, { zoneId: zone.id, state: 'open' })) {
    if (b.kind !== 'parked') continue;
    const id = idOf(b.subject, 'item:');
    if (id === null || !parkedIds.has(id)) withdrawBriefing(db, zone.id, b.subject, now);
  }
  const parkedAt = db.prepare('SELECT updated_at AS at FROM work_items WHERE id = ?');
  const ruledSince = db.prepare(
    `SELECT 1 FROM briefings b WHERE b.zone_id = ? AND b.subject = ?
       AND b.state IN ('ruled','dismissed')
       AND b.updated_at >= ?
       AND NOT EXISTS (SELECT 1 FROM rulings r WHERE r.briefing_id = b.id
         AND (r.apply_error = ? OR r.apply_error LIKE ? || '%'))
     LIMIT 1`,
  );
  const forget = db.prepare(
    `UPDATE briefings SET diagnosis = NULL, diagnosis_basis = NULL, diagnose_attempts = 0
       WHERE id = ?`,
  );
  const open = new Map(
    listBriefings(db, { zoneId: zone.id, state: 'open' }).map((b) => [b.subject, b]),
  );
  for (const item of parked) {
    // The crew retries it on its own diagnosis (#396) once a pass applies it: not Command's yet.
    const crewRetry = getCrewRetry(db, item.id);
    if (crewRetry && crewRetry.appliedAt === null) continue;
    // It waits for other issues to be merged (#1088): it starts again by itself, not Command's.
    if (isItemWaiting(db, item.id)) continue;
    const subject = `item:${item.id}`;
    const want = parkBriefing(db, zone.id, item);
    const current = open.get(subject);
    if (current) {
      const whySame = current.why === want.why;
      const same =
        whySame &&
        current.decision === want.decision &&
        JSON.stringify(current.options) === JSON.stringify(want.options);
      if (same) continue;
      db.transaction(() => {
        raiseBriefing(db, { ...want, recommendation: whySame ? current.recommendation : '' }, now);
        if (!whySame) forget.run(current.id);
      })();
      continue;
    }
    const parkedAtTime = (parkedAt.get(item.id) as { at: string }).at;
    const judged = GATE_PARK_PREFIXES.some((p) => (item.reason ?? '').startsWith(p))
      ? getGatePark(db, item.id)?.recordedAt
      : undefined;
    const at = judged && judged > parkedAtTime ? judged : parkedAtTime;
    if (ruledSince.get(zone.id, subject, at, OUT_OF_DATE, CLOSE_FAILED)) continue;
    raiseBriefing(db, want, now);
  }
}

/** How the line an open `objective_done` briefing gains for unfinished issues begins (#882). */
export const SINCE_RAISED = 'Since this was raised, ';
const SINCE_SEP = `\n\n${SINCE_RAISED}`;

/** How the line naming the objective's issues closed without merging begins (#978). */
export const CLOSED_WITHOUT_MERGING = 'Closed without merging: ';
const CLOSED_SEP = `\n\n${CLOSED_WITHOUT_MERGING}`;

/** The why without a trailing `SINCE_RAISED` line: an old briefing's lead text (#882). */
function withoutSinceLine(why: string): string {
  const at = why.lastIndexOf(SINCE_SEP);
  return at >= 0 && !why.slice(at + SINCE_SEP.length).includes('\n') ? why.slice(0, at) : why;
}

/**
 * An `objective_done` briefing's why, built afresh from the lead's text as reported (#978): the
 * lead's text, then a line naming the issues closed without merging (if any), then a line naming
 * the issues unfinished since it was raised (if any). Issues by number and reason or state only.
 */
export function objectiveDoneWhy(
  lead: string,
  closed: readonly ClosedIssue[],
  unfinished: readonly UnfinishedIssue[],
): string {
  let why = lead;
  if (closed.length > 0) why += `${CLOSED_SEP}${closedList(closed)}.`;
  if (unfinished.length > 0) {
    why += `${SINCE_SEP}${unfinished.length} issue(s) of the objective are unfinished: ${unfinishedList(unfinished)}.`;
  }
  return why;
}

/**
 * Keeps each open `objective_done` briefing's why honest (#882, #978): rebuilt from the lead's
 * text (`lead_why`; for a briefing raised before it was kept, the why without its trailing
 * `SINCE_RAISED` line, then kept) by `objectiveDoneWhy`, so its lines change with the issues and go
 * once none is named. The briefing stays open and its options are untouched; Command still decides.
 */
export function syncObjectiveDoneBriefings(db: Db, zoneId: string, now: Date): void {
  const update = db.prepare(
    'UPDATE briefings SET why = ?, lead_why = ?, updated_at = ? WHERE id = ?',
  );
  const keepLead = db.prepare('UPDATE briefings SET lead_why = ? WHERE id = ?');
  const leadOf = db.prepare('SELECT lead_why AS lead FROM briefings WHERE id = ?');
  for (const b of listBriefings(db, { zoneId, state: 'open' })) {
    if (b.kind !== 'objective_done' || !b.subject.startsWith(OBJECTIVE_PREFIX)) continue;
    const objective = b.subject.slice(OBJECTIVE_PREFIX.length);
    const stored = (leadOf.get(b.id) as { lead: string | null }).lead;
    const lead = stored ?? withoutSinceLine(b.why);
    const why = objectiveDoneWhy(
      lead,
      closedWithoutMerging(db, zoneId, objective),
      unfinishedObjectiveIssues(db, zoneId, objective),
    );
    if (why !== b.why) update.run(why, lead, now.toISOString(), b.id);
    else if (stored === null) keepLead.run(lead, b.id);
  }
}

/** The most a briefing's why carries; a longer gate change list is cut and not allowable. */
export const MAX_BRIEFING_WHY = 8000;
const CUT_NOTE = '\n… (cut: too long to review here; merge it by hand)';

/**
 * A gate park's why: the park reason, then every change it judged in full (scripts old → new,
 * tool changes old → new where known). `complete` is false when it had to be cut.
 */
export function gateParkWhy(reason: string, park: GatePark): { why: string; complete: boolean } {
  const lines = [
    reason,
    '',
    `Every gate change on head ${park.headSha.slice(0, 7)} (merge base ${park.mergeBaseSha.slice(0, 7)}, PR #${park.prNumber}):`,
  ];
  if (park.details.scripts.length > 0) {
    lines.push('gate script changed:', ...park.details.scripts.map((d) => `  ${d}`));
  }
  if (park.details.tools.length > 0) {
    lines.push('gate tool changed:', ...park.details.tools.map((d) => `  ${d}`));
  }
  const full = lines.join('\n');
  if (full.length <= MAX_BRIEFING_WHY) return { why: full, complete: true };
  return { why: full.slice(0, MAX_BRIEFING_WHY - CUT_NOTE.length) + CUT_NOTE, complete: false };
}

/** A park reason the trooper gives when a gate went red (implement, heal and resolve). */
const GATE_FAILED = /^gate (.+) failed$/;

/**
 * A `gate <name> failed` park in plain words: `gateFailureWhy` of the red gate of that name in the
 * newest drop of the item whose stored result failed for that very reason, then the reason.
 * Undefined for any other park, or when no stored result matches (or parses): the why is then the
 * reason, as before. A pure function of stored rows, so every pass gives the same why.
 */
function gateFailureParkWhy(db: Db, item: WorkItem): string | undefined {
  const reason = item.reason ?? '';
  const gateName = GATE_FAILED.exec(reason)?.[1];
  if (gateName === undefined) return undefined;
  // json_valid first: json_extract throws on a result_json that does not parse.
  const row = db
    .prepare(
      `SELECT result_json AS resultJson FROM drops
       WHERE work_item_id = ?
         AND CASE WHEN json_valid(result_json)
           THEN json_extract(result_json, '$.status') = 'failed'
             AND json_extract(result_json, '$.reason') = ?
           ELSE 0 END
       ORDER BY created_at DESC, rowid DESC LIMIT 1`,
    )
    .get(item.id, reason) as { resultJson: string } | undefined;
  if (!row) return undefined;
  const result = DropResultSchema.safeParse(JSON.parse(row.resultJson));
  if (!result.success) return undefined;
  const gate = result.data.gates.find(
    (g) => g.name === gateName && (g.timedOut || g.exitCode !== 0),
  );
  if (!gate) return undefined;
  return `${gateFailureWhy(gate)}\n\nPark reason: ${reason}`;
}

/** How long a parked briefing waits for its first diagnose drop before the rule form returns. */
export const DIAGNOSE_WAIT_MINUTES = 60;

/**
 * Whether the crew is still to diagnose a parked briefing, so the page shows that in place of the
 * rule form: open and undiagnosed, with the zone's crew able to run (enabled, kill switch off,
 * zone active), and either a diagnose drop for it active, or none run yet and the briefing raised
 * (or refreshed) less than `DIAGNOSE_WAIT_MINUTES` ago. The bound keeps a crew that never gets to
 * it (a closed usage gate) from hiding the question for good.
 */
export function diagnosePending(db: Db, zone: DropZoneConfig, b: Briefing, now: Date): boolean {
  if (b.kind !== 'parked' || b.state !== 'open' || b.diagnosis !== null) return false;
  if (!zone.crew?.enabled || isKilled(db)) return false;
  if (getZoneMode(db, zone.id, zone.mode) !== 'active') return false;
  const active = db
    .prepare(
      `SELECT 1 FROM drops WHERE drop_zone_id = ? AND role = 'diagnose'
         AND state IN (${ACTIVE_STATES_SQL})
         AND CASE WHEN json_valid(input_json)
           THEN json_extract(input_json, '$.work.briefingId') = ? ELSE 0 END LIMIT 1`,
    )
    .get(zone.id, b.id);
  if (active) return true;
  return (
    b.diagnoseAttempts === 0 &&
    now.getTime() - Date.parse(b.updatedAt) < DIAGNOSE_WAIT_MINUTES * 60_000
  );
}

/** The ids of `briefings` the crew is still to diagnose (`diagnosePending`), each by its zone. */
export function pendingDiagnoses(
  db: Db,
  zones: readonly DropZoneConfig[],
  briefings: readonly Briefing[],
  now: Date,
): Set<number> {
  const byId = new Map(zones.map((z) => [z.id, z]));
  const pending = new Set<number>();
  for (const b of briefings) {
    const zone = byId.get(b.zoneId);
    if (zone && diagnosePending(db, zone, b, now)) pending.add(b.id);
  }
  return pending;
}

/** The most of the crew's diagnosis a parked-again briefing quotes. */
export const MAX_CREW_RETRY_DIAGNOSIS = 500;

/**
 * The parked-again why's opening (#396, #420): when the crew retried the item, its diagnosis (cut)
 * and what it told the next attempt; when it re-ran checks, which and its diagnosis; when the
 * forge refused that re-run, which checks and why. Agent-written, so redacted (the server's scrub
 * set and token shapes); the page escapes it.
 */
function crewRetriedWhy(db: Db, itemId: number): string | undefined {
  const r = getCrewRetry(db, itemId);
  if (r === undefined || r.appliedAt === null) return undefined;
  const secrets = [...serverScrubSet.values()];
  const checks = redact(r.checks.join(', '), secrets);
  if (r.kind === 'rerun' && r.outcome === 'skipped' && r.reason) {
    return `The crew tried to re-run ${checks}: ${redact(r.reason, secrets)}.`;
  }
  if (r.outcome !== 'retried') return undefined;
  // Redacted before it is cut, so a cut cannot leave part of a secret that no longer matches.
  const full = redact(r.diagnosis, secrets);
  const diagnosis =
    full.length > MAX_CREW_RETRY_DIAGNOSIS ? `${full.slice(0, MAX_CREW_RETRY_DIAGNOSIS)}…` : full;
  const day = r.appliedAt.slice(0, 10);
  const n = crewRetriedCount(db, itemId);
  const when = n > 1 ? `${n} times, most recently on ${day}` : `once on ${day}`;
  if (r.kind === 'rerun') {
    return `The crew already re-ran ${checks} and retried this ${when}. Its diagnosis: ${diagnosis}.`;
  }
  const retried = `The crew already retried this ${when}. Its diagnosis: ${diagnosis}.`;
  // A routine park's retry may carry no instruction (#1084): then there is nothing to quote.
  if (r.instruction.trim() === '') return retried;
  return `${retried} It told the next attempt: ${redact(r.instruction, secrets)}`;
}

/** How many of the item's crew actions retried it (#1084). */
function crewRetriedCount(db: Db, itemId: number): number {
  return listCrewRetries(db, itemId).filter((r) => r.outcome === 'retried').length;
}

/** "once", or "N times", for a parked-again decision. */
const timesWord = (n: number): string => (n > 1 ? `${n} times` : 'once');

/** What every non-gate parked briefing asks Command. */
const PARK_QUESTION = 'Retry it, close it as done, or leave it?';

/**
 * Why the item's last Close as done gave up, when its latest ruling was one that did: the error,
 * redacted (the server's scrub set and token shapes). Undefined otherwise.
 */
function closeFailure(db: Db, zoneId: string, itemId: number): string | undefined {
  const r = db
    .prepare(
      `SELECT r.choice_effect AS effect, r.apply_error AS error FROM rulings r
         JOIN briefings b ON b.id = r.briefing_id
       WHERE r.zone_id = ? AND b.subject = ? ORDER BY r.id DESC LIMIT 1`,
    )
    .get(zoneId, `item:${itemId}`) as { effect: string | null; error: string | null } | undefined;
  if (r?.effect !== 'close_item' || !r.error?.startsWith(CLOSE_FAILED)) return undefined;
  const text = r.error.slice(CLOSE_FAILED.length);
  return `Close as done failed${redact(text, [...serverScrubSet.values()])}`;
}

/** The parked briefing the server raises for `item` now. */
function parkBriefing(db: Db, zoneId: string, item: WorkItem): NewBriefing {
  const reason = item.reason ?? 'no reason recorded';
  const options: BriefingOption[] = [
    { id: 'retry', label: 'Retry', effect: 'retry_item' },
    { id: 'close', label: 'Close as done', effect: 'close_item' },
    { id: 'leave', label: 'Leave parked', effect: 'none' },
  ];
  let decision = `Issue #${item.issueNumber} is parked. ${PARK_QUESTION}`;
  let why = gateFailureParkWhy(db, item) ?? reason;
  const park = GATE_PARK_PREFIXES.some((p) => reason.startsWith(p))
    ? getGatePark(db, item.id)
    : undefined;
  if (park) {
    const g = gateParkWhy(reason, park);
    why = g.why;
    const sha7 = park.headSha.slice(0, 7);
    decision = `Issue #${item.issueNumber} is parked on a gate change. Read the PR diff at ${sha7} on the forge before ruling.`;
    // Allowable only for the head it judged, when every change is listed and was fully read.
    const pr = getPullRequest(db, item.id);
    const current = pr?.headSha === park.headSha && pr.number === park.prNumber;
    if (g.complete && current && gateParkAllowable(reason)) {
      const digest = gateDigest(park.details);
      options.push({
        // Bound to the head and changes shown: a page showing an older briefing can't rule this.
        id: `allow-${park.headSha.slice(0, 12)}-${digest.slice(0, 8)}`,
        label: `Allow these gate changes for ${sha7}`,
        effect: 'allow_gate_change',
        sha: park.headSha,
        mergeBase: park.mergeBaseSha,
        digest,
        prNumber: park.prNumber,
      });
    }
  }
  // A gate park keeps its own words: its decision is to read the diff, and its why is cut to fit.
  const crewRetried = park ? undefined : crewRetriedWhy(db, item.id);
  if (crewRetried !== undefined) {
    // A refused re-run did not retry the item: it is parked as it was.
    if (getCrewRetry(db, item.id)?.outcome === 'retried') {
      decision = `Issue #${item.issueNumber} is parked again after the crew retried it ${timesWord(crewRetriedCount(db, item.id))}. ${PARK_QUESTION}`;
    }
    why = `${crewRetried}\n\n${why}`;
  }
  // A wait for other issues that ended without coming true (#1088): which, and why.
  const waitEnded = itemWaitWhy(db, item.id);
  if (waitEnded !== undefined) why = `${waitEnded}\n\n${why}`;
  const closeFailed = closeFailure(db, zoneId, item.id);
  if (closeFailed !== undefined) why = `${closeFailed}\n\n${why}`;
  return {
    zoneId,
    kind: 'parked',
    subject: `item:${item.id}`,
    decision,
    why,
    options,
    recommendation: '',
    onHold: `Issue #${item.issueNumber}`,
    source: 'server',
  };
}

/** What a briefing is about, resolved for a reader: an issue's number and title, linked. */
export type About = { text: string; url?: string };

/** An issue (or pull request: GitHub redirects) of the zone's repository. */
export const issueUrl = (repo: string, n: number): string =>
  `https://github.com/${repo}/issues/${n}`;

/**
 * A briefing's subject resolved: `issue:<crewIssueId>` and `item:<workItemId>` to `#<n> <title>`
 * linked to the zone's repository (a crew issue not filed yet by its key), `crew:<text>` to the
 * text, and anything else as it is.
 */
export function briefingAbout(
  db: Db,
  zone: Pick<DropZoneConfig, 'repo'> | undefined,
  b: Pick<Briefing, 'subject'>,
): About {
  const linked = (n: number, title: string): About => ({
    text: `#${n} ${title}`,
    ...(zone ? { url: issueUrl(zone.repo, n) } : {}),
  });
  const issueId = idOf(b.subject, 'issue:');
  if (issueId !== null) {
    const c = getCrewIssue(db, issueId);
    if (c)
      return c.number === null
        ? { text: `crew issue ${c.key} (not filed yet)` }
        : linked(c.number, c.title);
  }
  const itemId = idOf(b.subject, 'item:');
  if (itemId !== null) {
    const item = getWorkItem(db, itemId);
    if (item) return linked(item.issueNumber, item.title);
  }
  if (b.subject.startsWith('crew:')) return { text: b.subject.slice('crew:'.length) };
  return { text: b.subject };
}

/** The zone's filed crew issues by key: a key named in a briefing gets its `#<number>`. */
export function crewKeyNumbers(db: Db, zoneId: string): Map<string, number> {
  const keys = new Map<string, number>();
  for (const c of listCrewIssues(db, zoneId)) if (c.number !== null) keys.set(c.key, c.number);
  return keys;
}

/** The line a `refute_exhausted` briefing ends with: written here, never by a model. */
export const REFUTE_RECOMMENDATION =
  "Promote if the last review's findings were only wording; reject if it found a design problem.";
/** The most of one finding a briefing quotes; the drop page has the full text. */
export const MAX_FINDING = 400;

type RefuteVerdict = { decision?: unknown; findings?: unknown };

const minuteUtc = (iso: string): string => `${iso.slice(0, 16).replace('T', ' ')} UTC`;

const quote = (finding: string): string => {
  const flat = finding.replace(/\s+/g, ' ').trim();
  return flat.length <= MAX_FINDING ? flat : `${flat.slice(0, MAX_FINDING - 1)}…`;
};

/** How a crew issue is named in a briefing's text. */
const crewIssueName = (c: Pick<CrewIssue, 'number' | 'key' | 'title'>): string =>
  c.number === null
    ? `Crew issue ${c.key} (not filed yet), ${c.title},`
    : `#${c.number} ${c.title}`;

/** One stored refute verdict on a crew issue: its drop, when it finished, its decision and findings. */
export type RefuteVerdictLine = { id: string; at: string; decision: string; findings: string[] };

/**
 * The stored verdicts of the issue's current refute attempts, oldest first: the latest
 * `refuteCount` refute drops that returned a decision. A drop that died without one is not a
 * verdict. A lost refute whose count was given back (`lost_refund = 1`) is not one of the
 * attempts, so it takes no place in the window.
 */
export function refuteVerdicts(db: Db, issue: CrewIssue): RefuteVerdictLine[] {
  const rows = db
    .prepare(
      `SELECT id, created_at AS createdAt, finished_at AS finishedAt, result_json AS resultJson
         FROM drops WHERE drop_zone_id = ? AND role = 'refute'
           AND json_extract(input_json, '$.work.crewIssueId') = ?
           AND lost_refund <> 1
         ORDER BY created_at DESC, rowid DESC LIMIT ?`,
    )
    .all(issue.zoneId, issue.id, Math.max(issue.refuteCount, 1)) as {
    id: string;
    createdAt: string;
    finishedAt: string | null;
    resultJson: string | null;
  }[];
  return rows.reverse().flatMap((r) => {
    let crew: RefuteVerdict | undefined;
    try {
      crew = (JSON.parse(r.resultJson ?? 'null') as { crew?: RefuteVerdict } | null)?.crew;
    } catch {
      crew = undefined;
    }
    if (!crew || typeof crew.decision !== 'string') return [];
    const findings = Array.isArray(crew.findings)
      ? crew.findings.filter((f): f is string => typeof f === 'string')
      : [];
    return [{ id: r.id, at: r.finishedAt ?? r.createdAt, decision: crew.decision, findings }];
  });
}

/** The most of an arbiter's reasons a briefing quotes; the drop page has the full text. */
export const MAX_ARBITER_QUOTE = 1500;

const RULED: Record<string, string> = {
  A: 'A (promote it as it reads)',
  B: 'B (the findings stand; reject it)',
  insufficient_evidence: 'that the evidence is insufficient',
};

/**
 * What the arbiter said about the issue's current text, when its ruling is settled: the ruling and
 * its reasons, or why it could not rule. Empty when there is no settled arbitration for this text.
 */
function arbiterPart(db: Db, issue: CrewIssue): string {
  if (issue.bodySha === null) return '';
  const a = getArbitration(db, issueArbitrationSubject(issue.id), issue.bodySha);
  if (!a || a.state === 'pending') return '';
  const link = `full text: /drops/${a.dropId}`;
  if (a.state !== 'ruled' || a.ruling === null) {
    return `The arbiter could not rule: ${a.reason ?? 'no reason recorded'}. ${link}`;
  }
  const who = a.reason === 'did not run on Fable' ? 'The arbiter' : 'A Fable arbiter';
  const acted =
    a.acted || a.ruling === 'insufficient_evidence'
      ? ''
      : ` It was not acted on: ${a.reason ?? 'no reason recorded'}.`;
  return `${who} ruled ${RULED[a.ruling] ?? a.ruling}: ${quoteUpTo(a.because ?? '', MAX_ARBITER_QUOTE)}${acted} ${link}`;
}

const quoteUpTo = (text: string, max: number): string => {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`;
};

/**
 * A `refute_exhausted` briefing's why, from the stored refute drops of the issue's current attempts:
 * how often it was reviewed, then each review's date and findings (each cut to MAX_FINDING, with
 * the drop page for the full text), then what the arbiter ruled on this text, if it ruled, then
 * REFUTE_RECOMMENDATION.
 */
export function refuteExhaustedWhy(db: Db, issue: CrewIssue): string {
  const reviews = refuteVerdicts(db, issue);
  const name = crewIssueName(issue);
  const k = reviews.length;
  const times = k === 1 ? 'once' : `${k} times`;
  const head =
    k === 0
      ? `${name} was never reviewed: its ${issue.refuteCount} refute attempts ended without a verdict.`
      : reviews.every((r) => r.decision === 'revise')
        ? `${name} was reviewed ${times}. Each review asked for changes, and the last revision hasn't been reviewed.`
        : `${name} was reviewed ${times}, and its current text hasn't been reviewed: the refute attempts are used up.`;
  const lines = [head];
  reviews.forEach((r, i) => {
    lines.push('', `Review ${i + 1} (${minuteUtc(r.at)}), asked to ${r.decision}:`);
    if (r.findings.length === 0) lines.push('  (no findings)');
    r.findings.forEach((f, j) => {
      lines.push(`  ${j + 1}. ${quote(f)}`);
    });
    lines.push(`  full text: /drops/${r.id}`);
  });
  const arbiter = arbiterPart(db, issue);
  const tail = `${arbiter ? `\n\n${arbiter}` : ''}\n\n${REFUTE_RECOMMENDATION}`;
  let body = lines.join('\n');
  if (body.length + tail.length > MAX_BRIEFING_WHY) {
    const cut = '\n… (cut: the drop pages have every finding)';
    body = body.slice(0, MAX_BRIEFING_WHY - tail.length - cut.length) + cut;
  }
  return body + tail;
}

/** What the page and `ctl briefings` show beside the briefings: each one's About, each zone's keys. */
export function briefingContext(
  db: Db,
  zones: readonly Pick<DropZoneConfig, 'id' | 'repo'>[],
  briefings: readonly Briefing[],
): { about: Map<number, About>; crewKeys: Map<string, Map<string, number>> } {
  const byId = new Map(zones.map((z) => [z.id, z]));
  return {
    about: new Map(briefings.map((b) => [b.id, briefingAbout(db, byId.get(b.zoneId), b)])),
    crewKeys: new Map(zones.map((z) => [z.id, crewKeyNumbers(db, z.id)])),
  };
}
