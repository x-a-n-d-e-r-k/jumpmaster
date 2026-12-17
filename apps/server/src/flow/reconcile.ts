import { randomUUID } from 'node:crypto';
import { agentBranch, type GateResult, type Role, type Verdict } from '@jumpmaster/protocol';
import {
  answeredBriefingInForce,
  applyPendingRulings,
  endAnsweredBriefing,
  raiseBriefing,
  refreshAnsweredBriefing,
  syncObjectiveDoneBriefings,
  syncParkBriefings,
  withdrawBriefing,
} from '../briefings.js';
import {
  type ClaudeConfig,
  ciBacklogSettings,
  type DropZoneConfig,
  type UsageConfig,
} from '../config.js';
import { flushCrewOps } from '../crew/flush.js';
import type { ImageFetchOpts } from '../crew/images.js';
import { passItemWaits } from '../crew/item-waits.js';
import { applyArbitrations, applyCrewRetries } from '../crew/results.js';
import { enqueueCrew } from '../crew/schedule.js';
import { flushTriageTrail } from '../crew/trail.js';
import type { Db } from '../db/open.js';
import {
  addBranchUpdateFailure,
  closingCheckRestart,
  deleteFailedOutbox,
  deleteOutbox,
  ensureZoneMode,
  forgeUpdatedFrom,
  getOutbox,
  getPullRequest,
  getWorkItem,
  getZoneMode,
  hasOpenCreatePr,
  holdingDropFor,
  insertDrop,
  insertVerdict,
  isKilled,
  listObservations,
  listWorkItems,
  recordObservation,
  setBranchUpdateOutcome,
  setParkMark,
  setWorkItemReason,
  setWorkItemState,
  upsertPullRequest,
  type VerdictRow,
  verdictsForItem,
  type WorkItem,
} from '../db/repo.js';
import type { PullFacts } from '../forge/github.js';
import { advanceGoalChanges, openGoalChanges } from '../goal-change.js';
import {
  type ForgePair,
  isServerPrBody,
  type MergePayload,
  opKeys,
  type PostReviewPayload,
  resolveUnknown,
  runDecidedOp,
  runOp,
  type UpdateBranchPayload,
  type UpdateBranchResult,
} from '../outbox.js';
import { renderKeptApprovalBody, renderReviewBody } from '../results.js';
import {
  ciBacklogHold,
  enqueueImplement,
  enqueueNext,
  implementHold,
  isBlocked,
  readyCandidates,
} from '../scheduler.js';
import {
  failureSignature,
  isSharedFailureReason,
  type OpenSharedFailure,
  openSharedFailureHold,
  openSharedFailures,
  type SharedFailure,
  type SharedFailureItem,
  sharedFailureReason,
  sharedFailureSubject,
  sharedFailures,
  syncSharedFailureBriefings,
} from '../shared-failure.js';
import { baseSyncExhausted, chargeBudget, creditBaseSync } from './budgets.js';
import { restartChecks } from './check-restarts.js';
import {
  type CiBacklogEntry,
  ciBacklog,
  ciBacklogBriefing,
  ciBacklogSubject,
} from './ci-backlog.js';
import {
  type Action,
  decide,
  GATE_PARK_PREFIXES,
  isReservationReason,
  type MergeReservation,
  reservationReason,
  type Snapshot,
} from './decide.js';
import { malformedRetryCharge } from './malformed.js';
import {
  buildSnapshot,
  loginIn,
  mergeHolder,
  recordGateParkOf,
  type ZonePass,
} from './snapshot.js';
import {
  readZoneStallFacts,
  zoneStall,
  zoneStallBriefing,
  zoneStallSubject,
} from './zone-stall.js';

export type ReconcileReport = { actions: number; merges: number };

const isUniqueViolation = (e: unknown): boolean =>
  e instanceof Error && /UNIQUE constraint failed/.test(e.message);

/** Thrown inside a transaction to roll it back without treating the pass as failed. */
class Rollback extends Error {}

const agentIssue = (headRef: string): number | null => {
  const m = /^agent\/issue-(\d+)$/.exec(headRef);
  return m ? Number(m[1]) : null;
};

/** A PR row that is not closed (a closed row is history: retry resumes past it). */
const hasLivePr = (db: Db, itemId: number): boolean => {
  const row = getPullRequest(db, itemId);
  return row !== undefined && row.state !== 'closed';
};

const parkReason = (db: Db, itemId: number, reason: string, now: Date): void =>
  setWorkItemState(db, itemId, 'parked', reason, now);

/** The park reason of an item whose agent branch has a PR a person opened by hand. */
export const HAND_OPENED_PREFIX = 'hand-opened PR on agent branch: ';
const handOpened = (n: number): string => `${HAND_OPENED_PREFIX}#${n}`;

/** Step 2: adopt open agent PRs (an author login, same repo, marker or listing) for lost items. */
async function adopt(
  db: Db,
  forges: ForgePair,
  zone: DropZoneConfig,
  pass: ZonePass,
  pulls: PullFacts[],
  now: Date,
): Promise<number> {
  const items = listWorkItems(db, zone.id);
  const refuse = (detail: string) =>
    recordObservation(db, zone.id, null, 'adopt_refused', detail, now);
  const listed = (n: number) => zone.adoptPulls.includes(n);
  const seen = new Set<number>();
  let adopted = 0;
  for (const pr of pulls) {
    seen.add(pr.number);
    const n = agentIssue(pr.headRef);
    if (n === null || pr.headSha === null) continue;
    if (!loginIn(pr.author, pass.authorLogins)) {
      if (listed(pr.number))
        refuse(`#${pr.number} is authored by ${pr.author}, not the author account`);
      continue;
    }
    const item = items.find((i) => i.issueNumber === n);
    if (!item) {
      if (listed(pr.number)) refuse(`#${pr.number} has no work item: label issue #${n} as ready`);
      continue;
    }
    const held = item.state === 'parked' && item.reason === handOpened(pr.number);
    if (item.state !== 'ready' && item.state !== 'in_flight' && !(held && listed(pr.number)))
      continue;
    // The author login alone isn't proof: it may be a person who also opens PRs by hand.
    if (!isServerPrBody(pr.body, item.id) && !listed(pr.number)) continue;
    // No branch is adopted under a drop that may still salvage onto it (Ruling 10).
    if (holdingDropFor(db, item.id, now) || hasLivePr(db, item.id)) continue;
    upsertPullRequest(
      db,
      {
        workItemId: item.id,
        number: pr.number,
        headRef: pr.headRef,
        headSha: pr.headSha,
        state: 'open',
      },
      now,
    );
    setWorkItemState(db, item.id, 'pr_open', undefined, now);
    adopted++;
  }
  for (const n of zone.adoptPulls) {
    if (!seen.has(n)) refuse(`#${n} is not an open agent PR`);
  }
  return adopted;
}

/** Step 3 (R12): continue implement work from a pushed agent branch that has no PR. */
async function resume(
  db: Db,
  forges: ForgePair,
  zone: DropZoneConfig,
  versions: Record<Role, string>,
  usageCfg: UsageConfig,
  now: Date,
  unknown: Set<number>,
  pulls: PullFacts[],
  authorLogins: readonly string[],
): Promise<number> {
  let acted = 0;
  const observing = getZoneMode(db, zone.id, zone.mode) === 'observe';
  const candidates = listWorkItems(db, zone.id).filter(
    (i) =>
      (i.state === 'in_flight' || (i.state === 'ready' && !isBlocked(i))) &&
      !holdingDropFor(db, i.id, now) &&
      !hasLivePr(db, i.id) &&
      !hasOpenCreatePr(db, i.id),
  );
  for (const item of candidates) {
    let sha: string | null;
    try {
      sha = await forges.author.branchSha(agentBranch(item.issueNumber));
    } catch {
      unknown.add(item.id); // unknown: judge on a later pass, and never start it fresh meanwhile
      continue;
    }
    if (sha === null) {
      if (item.state === 'in_flight') {
        setWorkItemState(db, item.id, 'ready', undefined, now);
        acted++;
      }
      continue;
    }
    // `adopt` already took any PR with the server's marker, so an open one here isn't ours.
    const foreign = pulls.find((p) => p.headRef === agentBranch(item.issueNumber));
    const vouched =
      foreign && loginIn(foreign.author, authorLogins) && zone.adoptPulls.includes(foreign.number);
    if (foreign && !isServerPrBody(foreign.body, item.id) && !vouched) {
      if (observing) {
        recordObservation(db, zone.id, item.id, 'would_park', handOpened(foreign.number), now);
        unknown.add(item.id);
        continue;
      }
      parkReason(db, item.id, handOpened(foreign.number), now);
      acted++;
      continue;
    }
    const resumeSha = sha;
    if (observing) {
      // Recorded here, not in the charge transaction, so no budget moves and the row survives.
      recordObservation(db, zone.id, item.id, 'would_enqueue:resume', `branch at ${sha}`, now);
      unknown.add(item.id);
      continue;
    }
    try {
      db.transaction(() => {
        deleteFailedOutbox(db, item.id, 'create_pr');
        const charge = chargeBudget(db, item.id, 'resume', resumeSha, zone.budgets);
        if (!charge.ok) {
          parkReason(db, item.id, charge.reason, now);
          return;
        }
        const id = enqueueImplement(
          db,
          zone,
          item,
          { headSha: resumeSha, chargedKey: 'resume', promptVersion: versions.implement },
          usageCfg,
          now,
        );
        if (id === null) throw new Rollback();
      })();
      acted++;
    } catch (e) {
      if (!(e instanceof Rollback)) throw e;
    }
  }
  return acted;
}

const CHARGE_KEY = { review: 'review', heal: 'heal', resolve: 'resolve' } as const;

function enqueue(
  db: Db,
  zone: DropZoneConfig,
  s: Snapshot,
  a: Extract<Action, { kind: 'enqueue' }>,
  versions: Record<Role, string>,
  now: Date,
): void {
  const item = s.item;
  try {
    db.transaction(() => {
      const headSha = s.pr?.headSha ?? null;
      // The retry of a malformed run (#659) reuses that drop's charge: it costs no budget.
      // Review keeps its own repeat budget (a failed review never parks), so only heal and resolve.
      const retry =
        a.role === 'review'
          ? undefined
          : malformedRetryCharge(db, item.id, a.role, a.fingerprint, headSha);
      const charge = retry
        ? ({ ok: true, charged: retry.chargedKey ? [retry.chargedKey] : [] } as const)
        : chargeBudget(db, item.id, CHARGE_KEY[a.role], a.fingerprint, zone.budgets);
      if (!charge.ok) {
        parkReason(db, item.id, charge.reason, now);
        return;
      }
      insertDrop(
        db,
        {
          id: randomUUID(),
          dropZoneId: zone.id,
          workItemId: item.id,
          role: a.role,
          state: 'queued',
          fingerprint: a.fingerprint,
          prNumber: s.pr?.number ?? null,
          headSha,
          inputJson: JSON.stringify({
            feedback: a.feedback ?? null,
            // A `ci` heal's code-scanning alerts (#652), raw: the payload builder fences them.
            ...(a.codeScanning ? { codeScanning: a.codeScanning } : {}),
            // Its GitHub Actions failure annotations (#720), raw: fenced by the payload builders.
            ...(a.ciAnnotations ? { ciAnnotations: a.ciAnnotations } : {}),
            // Its failed checks' runners and job pages (#990), raw: fenced by the payload builders.
            ...(a.ciRunners ? { ciRunners: a.ciRunners } : {}),
            // Some failed check had no runner facts (#1035): the heal is never called CI-only.
            ...(a.ciRunnersPartial ? { ciRunnersPartial: true } : {}),
          }),
          promptVersion: versions[a.role],
          image: zone.image,
          chargedKey: charge.charged.join(',') || null,
          createdAt: now.toISOString(),
        },
        now,
      );
    })();
  } catch (e) {
    if (!isUniqueViolation(e)) throw e; // already active: the charge rolled back with the insert
  }
}

const CARRY_PREFIX = 'carry:';

/** The id a carried verdict gets: the same carry applied twice inserts one row. */
export const carriedVerdictId = (fromVerdictId: string, headSha: string): string =>
  `${CARRY_PREFIX}${fromVerdictId}:${headSha}`;

/** Whether a verdict id was made by `carriedVerdictId` (a carry of a carry included). */
export const isCarriedVerdictId = (id: string): boolean => id.startsWith(CARRY_PREFIX);

/**
 * The id of the original, non-carried verdict a carried id's chain started from, found by
 * undoing `carriedVerdictId` (a head SHA holds no colon); a non-carried id is its own original.
 */
export function originalVerdictId(id: string): string {
  let out = id;
  while (isCarriedVerdictId(out)) {
    const inner = out.slice(CARRY_PREFIX.length);
    const cut = inner.lastIndexOf(':');
    if (cut < 0) break;
    out = inner.slice(0, cut);
  }
  return out;
}

/**
 * Copies the source verdict to the new head (decide proved the change the same: the changed lines
 * for a forge-made merge of the base, the diff apart from hunk line numbers for any other head,
 * `carriedBecause`). The resolve that made the head spends `base_sync` instead of `resolve_total`, once.
 */
function carryVerdict(
  db: Db,
  s: Snapshot,
  a: Extract<Action, { kind: 'carry_verdict' }>,
  now: Date,
): void {
  const from = verdictsForItem(db, s.item.id).find((v) => v.id === a.fromVerdictId);
  if (!from) return; // gone (a new PR forgets verdicts): the next pass reviews the head
  db.transaction(() => {
    const inserted = insertVerdict(db, {
      id: carriedVerdictId(from.id, a.headSha),
      workItemId: s.item.id,
      headSha: a.headSha,
      decision: from.decision,
      forced: false,
      summary: `Carried from ${from.headSha.slice(0, 7)}: ${carriedBecause(s.carry?.forgeMade === true)}\n\n${from.summary}`,
      findingsJson: from.findingsJson,
      gatesJson: from.gatesJson,
      createdAt: now.toISOString(),
    });
    // A head the forge brought up to date already spent its base_sync, and no resolve_total.
    if (inserted && !forgeUpdatedFrom(db, s.item.id, from.headSha)) creditBaseSync(db, s.item.id);
  })();
}

/**
 * What a carried verdict's summary says was compared (#1037): for a head the forge made by merging
 * the base in, only the changed lines (`+`/`-`); for any other head, the whole diff, hunks and
 * context lines included, apart from hunk line numbers.
 */
export function carriedBecause(forgeMade: boolean): string {
  return forgeMade
    ? "the forge merged the base branch in, and the pull request's changed lines are the same."
    : "the pull request's diff against the base branch is the same, apart from hunk line numbers.";
}

/** Failed update requests for one head and base before the resolve drop runs instead. */
export const UPDATE_BRANCH_TRIES = 3;

/**
 * Asks the forge to merge the base into the PR head, through the outbox (one request per item,
 * head and base). `updated` spends `base_sync` once and waits for the new head; `head_moved`
 * records nothing; a conflict, no push token, or the third failed request records the
 * `update_conflict` mark. Returns whether the mark was recorded, so the caller enqueues the
 * resolve drop now.
 */
async function updateBranch(
  db: Db,
  forges: ForgePair,
  zone: DropZoneConfig,
  s: Snapshot,
  a: Extract<Action, { kind: 'update_branch' }>,
  now: Date,
): Promise<boolean> {
  const item = s.item;
  if (!s.pr) return false;
  const conflict = () => setBranchUpdateOutcome(db, item.id, a.headSha, a.baseSha, 'conflict', now);
  // No push grant to write with: the agent path, never a wider token.
  if (!forges.pusher) return conflict();
  const opKey = opKeys.updateBranch(item.id, a.headSha, a.baseSha);
  if (!getOutbox(db, opKey) && baseSyncExhausted(db, item.id, zone.budgets)) {
    parkReason(db, item.id, 'budget exhausted: base-sync', now);
    return false;
  }
  const payload: UpdateBranchPayload = { pr: s.pr.number, headSha: a.headSha, baseSha: a.baseSha };
  const r = await runOp(
    db,
    forges,
    { kind: 'update_branch', opKey, zoneId: item.dropZoneId, itemId: item.id, payload },
    now,
  );
  if (r.state === 'done') {
    const result = r.result as UpdateBranchResult | undefined;
    switch (result?.kind) {
      case 'updated':
        db.transaction(() => {
          if (setBranchUpdateOutcome(db, item.id, a.headSha, a.baseSha, 'updated', now))
            chargeBudget(db, item.id, 'forge_update', opKey, zone.budgets);
        })();
        return false;
      case 'conflict':
      case 'no_token':
        return conflict();
      default:
        return false; // head_moved: the next pass reads the new head
    }
  }
  if (r.state === 'failed') {
    // Sent again on a later pass (the outbox reads the head back first); the third failure for
    // this head and base gives up on the forge, so the item never sticks here.
    return db.transaction(() => {
      deleteOutbox(db, opKey);
      const failures = addBranchUpdateFailure(db, item.id, a.headSha, a.baseSha, now);
      return failures >= UPDATE_BRANCH_TRIES && conflict();
    })();
  }
  return false; // pending or unknown: read back on a later pass
}

/**
 * The body posted for a verdict: a kept approval (#1040) is a short note naming the original
 * reviewed head and its findings count, read from the original row, but only while the original
 * review is known to be on the forge (its `post_review` op is `done`, #1050); anything else, or a
 * kept approval whose original row is gone or whose original review was never posted, is the full
 * rendered review.
 */
function reviewBody(db: Db, itemId: number, v: VerdictRow, secrets: string[]): string {
  if (v.decision === 'approve' && isCarriedVerdictId(v.id)) {
    const originalId = originalVerdictId(v.id);
    const original = verdictsForItem(db, itemId).find((x) => x.id === originalId);
    const posted =
      original &&
      getOutbox(db, opKeys.review(itemId, original.headSha, original.id))?.state === 'done';
    if (original && posted) {
      const findings = (JSON.parse(original.findingsJson) as Verdict['findings']).length;
      return renderKeptApprovalBody(original.headSha, findings, secrets);
    }
  }
  const verdict: Verdict = {
    decision: v.decision,
    summary: v.summary,
    findings: JSON.parse(v.findingsJson) as Verdict['findings'],
  };
  return renderReviewBody(verdict, JSON.parse(v.gatesJson) as GateResult[], secrets);
}

export async function postReview(
  db: Db,
  forges: ForgePair,
  s: Snapshot,
  verdictId: string,
  secrets: string[],
  now: Date,
): Promise<void> {
  const v = s.verdictsOnHead.find((x) => x.id === verdictId);
  if (!v || !s.pr?.headSha) return;
  const payload: PostReviewPayload = {
    pr: s.pr.number,
    event: v.decision === 'approve' ? 'APPROVE' : 'REQUEST_CHANGES',
    commitId: v.headSha,
    body: reviewBody(db, s.item.id, v, secrets),
  };
  await runOp(
    db,
    forges,
    {
      kind: 'post_review',
      opKey: opKeys.review(s.item.id, v.headSha, v.id),
      zoneId: s.item.dropZoneId,
      itemId: s.item.id,
      payload,
    },
    now,
  );
}

async function merge(
  db: Db,
  forges: ForgePair,
  s: Snapshot,
  sha: string,
  now: Date,
): Promise<boolean> {
  if (!s.pr) return false;
  const payload: MergePayload = {
    pr: s.pr.number,
    sha,
    title: s.pr.title,
    message: `Closes #${s.item.issueNumber}`,
  };
  // A merge row left `unknown` is sent again only here, on this fresh decision (#932).
  const r = await runDecidedOp(
    db,
    forges,
    {
      kind: 'merge',
      opKey: opKeys.merge(s.item.id, sha),
      zoneId: s.item.dropZoneId,
      itemId: s.item.id,
      payload,
    },
    now,
  );
  if (r.state === 'done') {
    upsertPullRequest(
      db,
      {
        workItemId: s.item.id,
        number: s.pr.number,
        headRef: s.pr.headRef,
        headSha: sha,
        state: 'merged',
      },
      now,
    );
    setWorkItemState(db, s.item.id, 'done', 'merged', now);
  }
  return true;
}

/**
 * The zone's one `ci_backlog` briefing (#997), from the snapshots this pass already built (no
 * forge read of its own): raised or refreshed while enough open PRs wait for a runner, withdrawn
 * once they do not. A pass that could not read every open PR's checks does neither: absence is
 * not proof, and withdrawing on missing data would lift the implement hold. Once Command rules or
 * dismisses it, it is not raised again while the same backlog lasts (#1031): its waiting pull
 * requests are kept current, so the hold still counts them, until a pass that read every open
 * PR's checks finds no backlog (or the check is off) and ends it.
 */
function syncCiBacklogBriefing(
  db: Db,
  zone: DropZoneConfig,
  entries: CiBacklogEntry[],
  complete: boolean,
  now: Date,
): void {
  const cfg = ciBacklogSettings(zone);
  if (!complete && cfg.minutes !== 0) return;
  const subject = ciBacklogSubject(zone.id);
  const backlog = ciBacklog(entries, now, cfg);
  if (!backlog) {
    withdrawBriefing(db, zone.id, subject, now);
    endAnsweredBriefing(db, zone.id, subject, now);
    return;
  }
  const b = ciBacklogBriefing(zone.id, backlog, cfg);
  const answered = answeredBriefingInForce(db, zone.id, subject);
  if (answered) refreshAnsweredBriefing(db, answered.id, b.sourceRef);
  else raiseBriefing(db, b, now);
}

/**
 * The zone's one `zone_stalled` briefing (#1041): raised once the zone has stood still for an
 * hour with every crew slot held by a waiting promotion, kept (not raised again) while it lasts,
 * and withdrawn on the first pass that finds it over. A pass with a failed read does neither:
 * absence is not proof. Once Command notes it, it is not raised again while the same stall lasts;
 * a pass that finds a noted stall over ends it, and a later stall is measured from that pass.
 */
function syncZoneStallBriefing(db: Db, zone: DropZoneConfig, paused: boolean, now: Date): void {
  const facts = readZoneStallFacts(db, zone, paused);
  const complete =
    paused ||
    (facts.activeDropRoles !== null &&
      facts.items !== null &&
      facts.freeSlots !== null &&
      facts.promotions !== null &&
      facts.pendingUpdatedAt !== null);
  if (!complete) return;
  const subject = zoneStallSubject(zone.id);
  const stall = zoneStall(facts, now);
  if (!stall) {
    withdrawBriefing(db, zone.id, subject, now);
    endAnsweredBriefing(db, zone.id, subject, now);
    return;
  }
  const b = zoneStallBriefing(zone.id, stall);
  const answered = answeredBriefingInForce(db, zone.id, subject);
  if (answered) refreshAnsweredBriefing(db, answered.id, b.sourceRef);
  else raiseBriefing(db, b, now);
}

/** Observe mode's record of a decision, in place of performing it. */
function observeDecision(db: Db, zoneId: string, s: Snapshot, a: Action, now: Date): void {
  const head = `head ${s.pr?.headSha ?? 'unknown'}`;
  const note = (action: string, detail: string) =>
    recordObservation(db, zoneId, s.item.id, action, detail, now);
  switch (a.kind) {
    case 'enqueue':
      return note(`would_enqueue:${a.role}`, head);
    case 'post_review':
      return note('would_post_review', head);
    case 'carry_verdict':
      return note('would_carry_verdict', `${head} from verdict ${a.fromVerdictId}`);
    case 'merge':
      return note('would_merge', `sha ${a.sha}`);
    case 'update_branch':
      return note('would_update_branch', `${head} onto base ${a.baseSha}`);
    case 'restart_checks':
      return note('would_restart_checks', head);
    case 'park':
      return note('would_park', a.reason);
    case 'done':
      return note('would_done', a.reason);
    case 'wait':
    case 'none':
      return;
  }
}

/**
 * A snapshot's row for `sharedFailures` (#991): the signature of each failed Actions check whose
 * annotations the snapshot read for the heal, while its current head is CI-failed. None else.
 */
function sharedFailureItem(s: Snapshot): SharedFailureItem[] {
  const head = s.pr?.headSha;
  if (!s.pr || !head || s.checks.state !== 'failure') return [];
  const signatures = s.ciAnnotations.flatMap((c) => {
    const check = s.checks.failed.find((f) => f.name === c.check) ?? {
      name: c.check,
      conclusion: 'failure',
    };
    const sig = failureSignature(check, c.annotations);
    return sig === null ? [] : [sig];
  });
  return signatures.length === 0
    ? []
    : [{ itemId: s.item.id, prNumber: s.pr.number, headSha: head, signatures }];
}

/** The merge reservation as another item sees it: null when it holds it itself. */
const otherHolder = (holder: MergeReservation | null, itemId: number): MergeReservation | null =>
  holder !== null && holder.itemId !== itemId ? holder : null;

/**
 * The snapshot with the first open shared failure its head carries, if any (#991): one found this
 * pass, or, when the pass could not read every open PR (`kept`), one whose briefing stays open. A
 * CI-failed head whose annotations could not be read is held by an open briefing on one of its
 * failed checks: it cannot be shown free of the shared cause.
 */
function withSharedFailure(
  s: Snapshot,
  shared: readonly SharedFailure[],
  kept: ReadonlyMap<string, OpenSharedFailure>,
): Snapshot {
  const mine = sharedFailureItem(s).flatMap((i) => i.signatures);
  const hit = shared.find((f) => mine.includes(f.signature));
  if (hit) return { ...s, sharedFailure: { check: hit.check, prs: hit.prNumbers.length } };
  for (const signature of [...mine].sort()) {
    const check = signature.slice(0, signature.lastIndexOf('|'));
    const open = kept.get(sharedFailureSubject({ check, signature }));
    if (open) return { ...s, sharedFailure: { check, prs: open.prs } };
  }
  if (s.ciAnnotationsUnread && s.checks.state === 'failure') {
    const failed = new Set(s.checks.failed.map((f) => f.name));
    const open = [...kept.values()]
      .filter((o) => failed.has(o.check))
      .sort((a, b) => (a.check < b.check ? -1 : a.check > b.check ? 1 : 0))[0];
    if (open) return { ...s, sharedFailure: { check: open.check, prs: open.prs } };
  }
  return s;
}

/**
 * One reconcile pass for a zone (uses the given `pass`, never reads it itself): resolve unknown
 * outbox ops, adopt lost agent PRs, resume pushed branches, decide every pr_open item, then start
 * new implement work.
 */
export async function reconcileZone(
  db: Db,
  forges: ForgePair,
  zone: DropZoneConfig,
  pass: ZonePass,
  versions: Record<Role, string>,
  usageCfg: UsageConfig,
  secrets: string[],
  now: Date,
  crewImages?: ImageFetchOpts,
  opts: { claude?: ClaudeConfig } = {},
): Promise<ReconcileReport> {
  let actions = 0;
  let merges = 0;
  // A diagnose's CI failures section is redacted with the configured secrets (#720).
  const crewOpts = { ...opts, secrets };
  if (isKilled(db)) return { actions, merges };
  ensureZoneMode(db, zone.id, zone.mode, now);
  const mode = getZoneMode(db, zone.id, zone.mode);
  await resolveUnknown(
    db,
    forges,
    zone.id,
    now,
    zone.outboxDeadlineMinutes ?? zone.ciDeadlineMinutes,
  );
  if (mode === 'active') {
    // Rulings apply only while the zone acts; one made while paused waits for resume. They apply
    // before the flush, so a Reject recorded meanwhile beats a refute hold that has run out (also
    // on the first pass after the crew is enabled again).
    const deps = { forges: () => forges, zone: () => zone };
    actions += await applyPendingRulings(db, deps, zone.id, now);
    // A goal change proposed in the chat (or by a ruling just applied) opens as its PR.
    actions += await openGoalChanges(db, forges, zone, now);
    // A goal change the owner confirmed in the browser is approved and merged at that commit only.
    actions += await advanceGoalChanges(db, forges, zone, now);
    // An arbiter's acting ruling on a review disagreement: the item is retried, as Command's Retry.
    actions += await applyArbitrations(db, deps, zone.id, now);
    // The crew's one action on a parked item on its own diagnosis (#396, #420): a retry as
    // Command's Retry, or a re-run of failed checks then a retry; before the parked briefings, so
    // one it skips is briefed this pass.
    actions += await applyCrewRetries(db, deps, zone.id, now);
    // An item waiting for other issues (#1088): checked, retried once they are all completed, or
    // given back to Command; before the parked briefings, so one given back is briefed this pass.
    actions += await passItemWaits(db, deps, zone.id, now);
    actions += await flushCrewOps(db, forges, zone, secrets, now);
    // In the same pass that confirms crew issue numbers: a split's comment names its children.
    actions += await flushTriageTrail(db, forges, zone, secrets, now);
  }
  // After the rulings: a parked item is briefed on its state as they left it (a Retry has already
  // taken it out of parked), never on the state they were made about.
  syncParkBriefings(db, zone, now);
  // An open objective_done briefing names any issue of its objective unfinished again (#882).
  syncObjectiveDoneBriefings(db, zone.id, now);
  const pulls = await forges.author.listOpenAgentPulls('agent/issue-');
  actions += await adopt(db, forges, zone, pass, pulls, now);
  if (mode === 'paused') {
    syncZoneStallBriefing(db, zone, true, now);
    return { actions, merges };
  }
  const branchUnknown = new Set<number>();
  actions += await resume(
    db,
    forges,
    zone,
    versions,
    usageCfg,
    now,
    branchUnknown,
    pulls,
    pass.authorLogins,
  );

  // Every open PR is read first: a CI failure shared by many of them (#991) is briefed once and
  // holds each one's heal, so it must be known before any of them is decided. Each open PR's CI
  // facts also feed the zone's backlog check (#997); a snapshot that throws ends the pass before
  // the check, and one with a failed read leaves the pass incomplete.
  const snapshots: Snapshot[] = [];
  const backlogEntries: CiBacklogEntry[] = [];
  let backlogComplete = true;
  let sharedComplete = true;
  for (const listed of listWorkItems(db, zone.id, 'pr_open')) {
    const item: WorkItem | undefined = getWorkItem(db, listed.id);
    if (!item) continue;
    // A PR closed to restart its checks and not yet reopened (#1082) is not decided: it would park
    // as `pr closed`. Its checks are unknown this pass, as with a failed read.
    if (closingCheckRestart(db, item.id)) {
      backlogComplete = false;
      sharedComplete = false;
      continue;
    }
    const s = await buildSnapshot(db, forges, zone, item, pass, now);
    snapshots.push(s);
    // The backlog needs only the PR's checks, not their annotations (#1044): a failed
    // annotation read leaves the shared-failure check incomplete, never the backlog check.
    if (s.pr === null || s.forgeUnavailable !== null) {
      backlogComplete = false;
    } else if (s.pr.state === 'open' && !s.pr.merged) {
      backlogEntries.push({
        prNumber: s.pr.number,
        queued: s.checks.queued ?? [],
        requiredChecks: s.requiredChecks,
        headFirstSeenAt: s.headFirstSeenAt,
      });
    }
    if (s.pr === null || s.forgeUnavailable !== null || s.ciAnnotationsUnread) {
      sharedComplete = false;
    }
  }
  const shared = sharedFailures(snapshots.flatMap(sharedFailureItem));
  // A pass with a failed read withdraws no shared-failure briefing and keeps the holds of those
  // still open, as the backlog check does: absence is not proof.
  syncSharedFailureBriefings(db, zone.id, shared, now, sharedComplete);
  const kept = sharedComplete
    ? new Map<string, OpenSharedFailure>()
    : openSharedFailures(db, zone.id);

  const held = snapshots.map((s) => withSharedFailure(s, shared, kept));
  const heldIds = new Set(held.filter((s) => s.sharedFailure).map((s) => s.item.id));
  for (const h of held) {
    // An item held by the shared failure keeps no green PR from merging (a reservation).
    const s =
      h.mergeReservedBy && heldIds.has(h.mergeReservedBy.itemId)
        ? { ...h, mergeReservedBy: otherHolder(mergeHolder(db, zone, now, heldIds), h.item.id) }
        : h;
    const item = s.item;
    const a = decide(s);
    if (mode === 'observe') {
      observeDecision(db, zone.id, s, a, now);
      continue;
    }
    // A reserved-out item says whose merge it waits for (the /work list and the status line read
    // it); the reason goes as soon as the wait does.
    // An item held by a shared CI failure says so the same way (#991).
    const waiting =
      a.kind === 'wait' && a.on === 'merge-reservation' && s.mergeReservedBy
        ? reservationReason(s.mergeReservedBy.issueNumber)
        : a.kind === 'wait' && a.on === 'shared-failure' && s.sharedFailure
          ? sharedFailureReason(s.sharedFailure.check, s.sharedFailure.prs)
          : null;
    // A snapshot with a failed read cannot show the shared failure gone: its reason stays.
    const unread = s.pr === null || s.forgeUnavailable !== null || s.ciAnnotationsUnread === true;
    const ours =
      isReservationReason(item.reason) || (isSharedFailureReason(item.reason) && !unread);
    if (waiting !== item.reason && (waiting !== null || ours)) {
      setWorkItemReason(db, item.id, waiting);
    }
    switch (a.kind) {
      case 'enqueue':
        enqueue(db, zone, s, a, versions, now);
        actions++;
        break;
      case 'carry_verdict':
        carryVerdict(db, s, a, now);
        actions++;
        break;
      case 'update_branch': {
        actions++;
        if (!(await updateBranch(db, forges, zone, s, a, now))) break;
        // The forge could not: the resolve drop runs now, as decide asks with the mark.
        const next = decide({ ...s, updateConflict: true });
        if (next.kind === 'enqueue') enqueue(db, zone, s, next, versions, now);
        break;
      }
      case 'restart_checks':
        if (!s.pr) break;
        await restartChecks(db, forges, item.id, s.pr.number, a.headSha, now);
        actions++;
        break;
      case 'post_review':
        // Starter mode never posts (decide doesn't ask); with no reviewer there is no one to post.
        if (forges.reviewer === null) break;
        await postReview(db, forges, s, a.verdictId, secrets, now);
        actions++;
        break;
      case 'merge':
        if (merges >= 1) break;
        if (await merge(db, forges, s, a.sha, now)) merges++;
        actions++;
        break;
      case 'park':
        parkReason(db, item.id, a.reason, now);
        // syncParked re-decides a gate park only once a newer review appears (or hourly).
        if (GATE_PARK_PREFIXES.some((p) => a.reason.startsWith(p))) {
          setParkMark(db, item.id, s.newestReviewAt ?? '', now);
          recordGateParkOf(db, s, now);
        }
        actions++;
        break;
      case 'done':
        setWorkItemState(db, item.id, 'done', a.reason, now);
        actions++;
        break;
      case 'wait':
      case 'none':
        break;
    }
  }

  syncCiBacklogBriefing(db, zone, backlogEntries, backlogComplete, now);
  syncZoneStallBriefing(db, zone, false, now);

  if (mode === 'observe') {
    const ready = listWorkItems(db, zone.id, 'ready');
    for (const i of ready.filter(isBlocked)) {
      const detail = `blocked by ${i.blockedBy.join(', ')}`;
      recordObservation(db, zone.id, i.id, 'would_wait:blocked', detail, now);
    }
    // Observe runs no drops, so every slot is free except those a resume would take this pass.
    const resumes = listObservations(db, zone.id).filter(
      (o) => o.action === 'would_enqueue:resume' && o.lastAt === now.toISOString(),
    ).length;
    // The same holds as enqueueNext (#291): an open PR changing a file the Placement names, the
    // zone's open PR cap, its merge-stall hold (#989), its CI backlog (#997) and an open shared CI
    // failure (#991).
    const candidates = readyCandidates(db, zone.id, branchUnknown);
    for (const { item: i, overlap } of candidates)
      if (overlap !== null)
        recordObservation(db, zone.id, i.id, 'would_wait:overlap', overlap, now);
    const ciHold = ciBacklogHold(db, zone.id);
    if (ciHold !== null) recordObservation(db, zone.id, null, 'would_wait:ci_backlog', ciHold, now);
    const capped =
      implementHold(db, zone, now) !== null ||
      ciHold !== null ||
      openSharedFailureHold(db, zone.id) !== null;
    const slots = capped ? 0 : Math.max(0, (zone.maxConcurrentImplement ?? 1) - resumes);
    const picks = candidates.filter((c) => c.overlap === null).map((c) => c.item);
    for (const pick of picks.slice(0, slots)) {
      const detail = `issue #${pick.issueNumber}`;
      recordObservation(db, zone.id, pick.id, 'would_enqueue:implement', detail, now);
    }
    await enqueueCrew(db, forges, zone, pass, versions, usageCfg, now, crewImages, crewOpts);
    return { actions, merges };
  }
  if (enqueueNext(db, zone, versions.implement, usageCfg, now, branchUnknown) !== null) actions++;
  // Last, so crew work never takes a place ahead of finishing or implement work.
  if (
    (await enqueueCrew(db, forges, zone, pass, versions, usageCfg, now, crewImages, crewOpts)) !==
    null
  )
    actions++;
  return { actions, merges };
}
