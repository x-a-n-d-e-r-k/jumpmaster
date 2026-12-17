import type { DropZoneConfig } from '../config.js';
import type { CheckRestartState, Drop, VerdictRow, WorkItem } from '../db/repo.js';
import {
  type ChangeDigest,
  type CheckAnnotation,
  type ChecksFacts,
  CODE_SCANNING_APP,
  type CompareFacts,
  type FailedCheck,
  type ForgeReview,
  type PullFacts,
  RUNNER_CONCLUSIONS,
  type RunnerOs,
  sameChange,
} from '../forge/github.js';
import type { OpResult } from '../outbox.js';
import { fingerprint } from './budgets.js';

/** Everything `decide` may look at. Assembled fresh each pass; `decide` reads no other state. */
export const HOLD_REASON = 'held by jm:hold label';

/**
 * The queued checks that hold up a head: only the required ones when branch rules name any,
 * otherwise every queued check. Shared by decide step 26 and the zone's CI backlog check
 * (`ciBacklog`, #997), so the two never disagree.
 */
export const stuckChecks = (
  queued: readonly string[] | undefined,
  requiredChecks: readonly string[],
): string[] => {
  const q = queued ?? [];
  return requiredChecks.length > 0 ? q.filter((n) => requiredChecks.includes(n)) : [...q];
};

export interface Snapshot {
  item: WorkItem;
  zone: DropZoneConfig;
  now: Date;
  /** The drop holding the item: active, or lost and still reclaimable (`holdingDropFor`). */
  activeDrop: Drop | null;
  pr: PullFacts | null;
  /** null = read failed. */
  issueState: 'open' | 'closed' | null;
  /** null = confirmed absent (404) only; a thrown read sets `forgeUnavailable` instead. */
  branchSha: string | null;
  /** null = read failed. */
  compare: CompareFacts | null;
  checks: ChecksFacts;
  /**
   * The failure annotations of each failed code-scanning check run (#652), read only while
   * `checks.state` is `failure`; a check whose read failed has an empty list. [] when none.
   */
  codeScanning: CodeScanning[];
  /**
   * The failure annotations of each failed GitHub Actions check run (#720), read only while
   * `checks.state` is `failure`, less the runner's "Process completed with exit code N." lines;
   * a check whose read failed has an empty list. [] when none. Never part of the loop break.
   */
  ciAnnotations: CodeScanning[];
  /** True when a failed Actions check run's annotation read threw this pass (#991). */
  ciAnnotationsUnread?: boolean;
  /**
   * The code-scanning key (`codeScanningKey`) of the item's latest succeeded `ci` heal whose
   * input carried code-scanning alerts, counting only heals created at or after the item's latest
   * applied `retry_item` ruling (#653). null when there is none.
   */
  lastCiHealKey: string[] | null;
  /** Name of the first fresh read that threw (other than getPull); null when all reads succeeded. */
  forgeUnavailable: string | null;
  /** The first read refused with 403: a token permission problem, not a transient one. */
  forgeDenied: string | null;
  /** From BranchRules; [] when none. */
  requiredChecks: string[];
  /** Verdicts with headSha === pr.headSha, oldest first. */
  verdictsOnHead: VerdictRow[];
  /** post_review row of the latest verdict on head. */
  reviewOp: OpResult | null;
  /** Row merge:<itemId>:<pr.headSha>. */
  mergeOp: OpResult | null;
  /**
   * The `unknown` merge row is due to be sent again (`decidedResendDue`, #932): the item is decided
   * afresh instead of waiting on the outbox, and only a decision still `merge` sends it again.
   */
  mergeResendDue: boolean;
  /** Trusted non-bot authors whose latest review is CHANGES_REQUESTED on pr.headSha. */
  trustedChangeRequests: ForgeReview[];
  /** A trusted non-bot author's latest review is CHANGES_REQUESTED on another commit. */
  humanBlockStanding: boolean;
  /** The owner put the hold label on the PR: no agent work, approval or merge. */
  held: boolean;
  /** Changed paths (and rename sources) matching zone.protectedPaths. */
  protectedHits: string[];
  /** PullFiles.complete. */
  filesComplete: boolean;
  /** Gate-invoked scripts changed vs merge base; '<path> unreadable' for an unreadable package.json. */
  gateScriptChanges: string[];
  gateToolChanges: string[];
  /**
   * A trusted non-bot with maintain/admin (or in zone.overrideApprovers) has, as their latest
   * decisive review, APPROVED pr.headSha: gate script and gate tool changes do not park.
   */
  maintainerApproved: boolean;
  /** Command ruled `allow_gate_change` for exactly pr.headSha (a gate_allowances row). */
  commandAllowed: boolean;
  /**
   * Every gate change in full, for Command's briefing: scripts as `name: "<old>" → "<new>"`
   * (merge base → head), tool changes with old → new where the guard knows them.
   */
  gateDetails: { scripts: string[]; tools: string[] };
  /** The newest review's submittedAt on the PR (any author); null when there is none. */
  newestReviewAt: string | null;
  /** null = rules read unavailable; [] when safe or !zone.requireBranchProtection. */
  protectionProblems: string[] | null;
  headFirstSeenAt: string;
  /** work_items.waiting_since. */
  missingSince: string | null;
  /**
   * Facts for carrying the item's newest verdict to this head (`CarryFacts`). null unless this
   * head has no verdict and the newest is a non-forced approve on an earlier head with no
   * request-changes after it, or when a read failed: the head is then reviewed.
   */
  carry: CarryFacts | null;
  /**
   * The zone's merge reservation (`mergeHolder`) when another item holds it: the oldest approved
   * item, still within `zone.mergeReservationMinutes` of its approval. null when this item holds
   * it, when there is no holder, or when the zone turns the reservation off.
   */
  mergeReservedBy: MergeReservation | null;
  /**
   * An `update_conflict` mark for (pr.headSha, compare.baseSha): the forge could not merge this base
   * into this head (a conflict, repeated failures, or no push token), so a resolve drop runs.
   */
  updateConflict: boolean;
  /**
   * The open shared CI failure (#991) one of this head's failed checks carries: its check and how
   * many open PRs fail it. Set by the reconcile pass from every open PR's snapshot; absent or null
   * when none.
   */
  sharedFailure?: SharedFailureHold | null;
  /**
   * This head's check restart (#1082): its state, and when the reopen succeeded (`reopened` only).
   * Absent or null when the head has none.
   */
  checkRestart?: CheckRestart | null;
  /** The forge can close and reopen the PR (`Forge.closePull` and `reopenPull`); absent: false. */
  canRestartChecks?: boolean;
}

/** A head's restart of its checks, as `decide` reads it (#1082). */
export type CheckRestart = { state: CheckRestartState; reopenedAt: string | null };

/**
 * How long a head may show none of its required checks before its PR is closed and reopened to
 * make GitHub start them (#1082): runs normally appear within seconds of a PR opening.
 */
export const CHECKS_MISSING_MS = 5 * 60_000;

/** Why an item parks once its PR, closed to restart its checks, could not be reopened. */
export const restartGaveUpReason = (error: string): string =>
  `pull request closed to restart its checks, and reopening it failed: ${error}`;

/** A shared CI failure holding an item's CI heal: its check, and the PRs failing it. */
export type SharedFailureHold = { check: string; prs: number };

const RESERVATION_PREFIX = 'waiting to merge after #';
/** A pr_open item's reason while it waits on another item's merge reservation. */
export const reservationReason = (holderIssue: number): string =>
  `${RESERVATION_PREFIX}${holderIssue}`;
export const isReservationReason = (reason: string | null): boolean =>
  reason?.startsWith(RESERVATION_PREFIX) === true;

/** The item holding a zone's merge reservation, and when its current run of approvals began. */
export type MergeReservation = { itemId: number; issueNumber: number; since: string };

/**
 * The item's newest verdict (`latestVerdict`), on head `fromHead`, and what each head changes
 * against its merge base with the base branch (`Forge.changeDigest`).
 */
export type CarryFacts = {
  fromVerdictId: string;
  fromHead: string;
  fromDecision: VerdictRow['decision'];
  fromForced: boolean;
  /** A request-changes verdict was recorded for the item after the source verdict, or on its head. */
  requestChangesAfter: boolean;
  digestFrom: ChangeDigest;
  digestHead: ChangeDigest;
  /**
   * The new head is the merge the forge made from `fromHead` (`Forge.forgeMadeHead`, #1037): only
   * then may it carry on the lenient comparison. Any other head carries only on the strict one.
   */
  forgeMade: boolean;
};

/**
 * A heal's feedback and where it came from. `crew`: the server's own words for a heal the crew
 * asked for (#420, a gate change to take out).
 */
export type Feedback = { source: 'human' | 'review' | 'ci' | 'crew'; text: string };

/** One failed code-scanning check and its alerts' annotations (#652). */
export type CodeScanning = { check: string; annotations: CheckAnnotation[] };

/** The runner and job page of one failed check (#990), as a `ci` heal's input stores it. */
export type CiRunner = { check: string; os: RunnerOs; labels: string[]; url?: string };

/** One entry per failed check that has a runner or a page (#990), in `checks.failed` order. */
export function ciRunnersOf(failed: readonly FailedCheck[]): CiRunner[] {
  return failed.flatMap((f) =>
    !lacksRunnerFacts(f)
      ? [
          {
            check: f.name,
            os: f.runner?.os ?? 'unknown',
            labels: f.runner?.labels ?? [],
            ...(f.url ? { url: f.url } : {}),
          },
        ]
      : [],
  );
}

/** A failed check with neither a runner nor a job page (#1035): its OS is not known. */
const lacksRunnerFacts = (f: FailedCheck): boolean => !f.runner && !f.url;

/**
 * What a `ci` heal's input stores of its failed checks' runners: `ciRunners` (see `ciRunnersOf`)
 * when any had runner facts, and beside them `ciRunnersPartial: true` when any failed check had none (a commit
 * status, a code-scanning run, another app's check, an Actions check whose job read failed), so
 * the heal is never called CI-only on the runners it happens to know (#1035).
 */
export function ciHealInput(failed: readonly FailedCheck[]): {
  ciRunners?: CiRunner[];
  ciRunnersPartial?: true;
} {
  const ciRunners = ciRunnersOf(failed);
  if (ciRunners.length === 0) return {};
  return failed.some(lacksRunnerFacts) ? { ciRunners, ciRunnersPartial: true } : { ciRunners };
}

/** `title|path` of an alert: what a code-scanning key is made of. */
const alertKey = (a: CheckAnnotation): string => `${a.title}|${a.path}`;

/** A set of code-scanning annotations as a key: their `title|path`, de-duplicated and sorted. */
export function codeScanningKey(annotations: readonly CheckAnnotation[]): string[] {
  return [...new Set(annotations.map(alertKey))].sort();
}

/**
 * A park when a `ci` heal already saw exactly these code-scanning alerts (#653): every failed
 * check is code scanning, each with alerts, and their key is the last counted `ci` heal's. Another
 * heal would chase an alert the design may accept; Command decides instead. null otherwise.
 */
function codeScanningLoop(s: Snapshot): Action | null {
  const failed = s.checks.failed;
  if (s.lastCiHealKey === null || failed.length === 0) return null;
  const annotations: CheckAnnotation[] = [];
  for (const f of failed) {
    if (f.app !== CODE_SCANNING_APP) return null;
    const found = s.codeScanning.find((c) => c.check === f.name);
    if (!found || found.annotations.length === 0) return null;
    annotations.push(...found.annotations);
  }
  const key = codeScanningKey(annotations);
  const last = s.lastCiHealKey;
  if (key.length !== last.length || key.some((k, i) => k !== last[i])) return null;
  const first = annotations.toSorted(
    (a, b) =>
      (alertKey(a) < alertKey(b) ? -1 : alertKey(a) > alertKey(b) ? 1 : 0) ||
      a.startLine - b.startLine,
  )[0];
  if (!first) return null;
  return {
    kind: 'park',
    reason: `code scanning still flags ${first.title} at ${first.path}:${first.startLine} after a heal: fix it with a Retry note, or dismiss the alert in GitHub and re-run the CodeQL check`,
  };
}

export type Action =
  | {
      kind: 'wait';
      on: 'drop' | 'ci' | 'forge' | 'outbox' | 'merge-reservation' | 'shared-failure';
    }
  | {
      kind: 'enqueue';
      role: 'review' | 'heal' | 'resolve';
      fingerprint: string;
      feedback?: Feedback;
      /** A `ci` heal's code-scanning alerts, when any failed check had them (#652). */
      codeScanning?: CodeScanning[];
      /** A `ci` heal's GitHub Actions failure annotations, when any failed check had some (#720). */
      ciAnnotations?: CodeScanning[];
      /** A `ci` heal's failed checks' runners and job pages, when any had them (#990). */
      ciRunners?: CiRunner[];
      /** Some failed check of a `ci` heal had no runner facts (#1035): never CI-only. */
      ciRunnersPartial?: true;
    }
  | { kind: 'post_review'; verdictId: string }
  /** Copy verdict `fromVerdictId` to `headSha` (see `carriable`). */
  | { kind: 'carry_verdict'; fromVerdictId: string; headSha: string }
  | { kind: 'merge'; sha: string }
  /** Ask the forge to merge base `baseSha` into head `headSha` (no drop, no model). */
  | { kind: 'update_branch'; headSha: string; baseSha: string }
  /** Close and reopen the PR so GitHub starts the checks it never started on `headSha` (#1082). */
  | { kind: 'restart_checks'; headSha: string }
  | { kind: 'done'; reason: string }
  | { kind: 'park'; reason: string }
  | { kind: 'none' };

/** `now − anchor > zone.ciDeadlineMinutes`. A null anchor has no deadline yet. */
function pastDeadline(s: Snapshot, anchor: string | null): boolean {
  if (anchor === null) return false;
  return s.now.getTime() - Date.parse(anchor) > s.zone.ciDeadlineMinutes * 60_000;
}

/** The token permission each read needs, named in a denied-read park reason. */
const READ_PERMISSION: Record<string, string> = {
  checksFor: 'Commit statuses: read and Actions: read',
  listReviews: 'Pull requests: read',
  listPullFiles: 'Pull requests: read',
  branchSha: 'Contents: read',
  getFileAt: 'Contents: read',
  listDir: 'Contents: read',
};

export const DENIED_PREFIX = 'forge read denied: ';

/**
 * The park reason's start when a PR changes a protected path. The trooper's push guard refuses
 * the same with `PROTECTED_PATH_REFUSAL_PREFIX` (no colon); both stay Command's (#1096).
 */
export const PROTECTED_PATH_PARK_PREFIX = 'protected path: ';

export const OVERRIDE_HINT = ' (a maintainer can approve this head to allow it)';
export const GATE_PARK_PREFIXES = ['gate script changed: ', 'gate tool changed: '];
const MAX_CHANGE_LIST = 500;

const TRUNCATED = /; … \(\+\d+ more\)/;

/**
 * Whether a park reason is a gate park Command may allow: decide ends such a reason with
 * OVERRIDE_HINT only when the guard read every change it judged, and the list is not cut short
 * (Command must see every change it allows).
 */
export const gateParkAllowable = (reason: string): boolean =>
  GATE_PARK_PREFIXES.some((p) => reason.startsWith(p)) &&
  reason.endsWith(OVERRIDE_HINT) &&
  !TRUNCATED.test(reason);

/** The change list as a park reason shows it: capped, with a count of the rest. */
function changeList(changes: string[]): { list: string; truncated: boolean } {
  let list = '';
  let shown = 0;
  for (const c of changes) {
    const next = shown === 0 ? c : `${list}; ${c}`;
    if (shown > 0 && next.length > MAX_CHANGE_LIST) break;
    list = next;
    shown++;
  }
  if (shown < changes.length) list += `; … (+${changes.length - shown} more)`;
  return { list, truncated: shown < changes.length };
}

/**
 * Every change, so the approver sees them all, capped with a count of the rest. `allRead` is false
 * when any gate change on the head (listed here or not) was not fully read.
 */
function gateParkReason(what: string, changes: string[], allRead: boolean): string {
  const { list } = changeList(changes);
  // The hint is only offered when the guard read everything it judged.
  return `${what}: ${list}${allRead ? OVERRIDE_HINT : UNVERIFIED_NOTE}`;
}

const UNVERIFIED_NOTE = ' (not fully read: merge it by hand)';

/** A change the guard could not read: an unreadable, missing or unsupported file. */
const unverified = (c: string): boolean =>
  c.endsWith(' unreadable') ||
  c === 'lockfile not found' ||
  c.startsWith('lockfile format not supported: ');

/** Waits on missing forge data; past the deadline from `missingSince`, parks naming it. */
function waitForge(s: Snapshot, what: string): Action {
  return pastDeadline(s, s.missingSince)
    ? { kind: 'park', reason: `forge data missing: ${what}` }
    : { kind: 'wait', on: 'forge' };
}

type Finding = { severity?: unknown; file?: unknown; detail?: unknown };

function verdictFeedback(v: VerdictRow): string {
  let findings: Finding[] = [];
  try {
    const parsed: unknown = JSON.parse(v.findingsJson);
    if (Array.isArray(parsed)) findings = parsed as Finding[];
  } catch {
    // Unparseable findings: the summary alone is still useful feedback.
  }
  const lines = findings.map((f) => {
    const sev = typeof f.severity === 'string' ? `[${f.severity}] ` : '';
    const file = typeof f.file === 'string' ? `${f.file}: ` : '';
    return `- ${sev}${file}${String(f.detail ?? '')}`;
  });
  return [v.summary, ...lines].join('\n');
}

function humanFeedback(reviews: ForgeReview[]): string {
  return reviews
    .map((r) => r.body.trim())
    .filter((b) => b !== '')
    .join('\n\n');
}

function ciSatisfied(s: Snapshot): boolean {
  // With CI required, only named required checks count: an unrelated green check (a CLA bot)
  // must not stand in for CI that has not reported yet.
  if (s.zone.ciRequired && s.requiredChecks.length === 0) return false;
  if (s.checks.state === 'success')
    return s.requiredChecks.every((n) => s.checks.names.includes(n));
  return s.checks.state === 'none' && !s.zone.ciRequired && s.requiredChecks.length === 0;
}

/**
 * Whether the newest verdict may stand for `head`, which no reviewer saw: a non-forced approve on
 * an earlier head, nothing asking for changes since, and both heads changing the same against
 * their merge base, read in full (`sameChange`): the same changed lines for a head the forge made
 * by merging the base in, the same diff apart from hunk line numbers for any other head (#1037).
 * Anything less is reviewed.
 */
function carriable(c: CarryFacts | null, head: string): c is CarryFacts {
  return (
    c !== null &&
    c.fromHead !== head &&
    c.fromDecision === 'approve' &&
    !c.fromForced &&
    !c.requestChangesAfter &&
    sameChange(c.digestFrom, c.digestHead, c.forgeMade)
  );
}

/** The zone brings a PR up to date only on its turn to merge (#1007); `always` is the old way. */
const onTurn = (s: Snapshot): boolean => s.zone.baseSync !== 'always';

/** Step 18's base sync: the forge merges the base in, or a resolve drop once it could not. */
function syncBase(s: Snapshot, head: string, compare: CompareFacts): Action {
  if (!s.updateConflict) return { kind: 'update_branch', headSha: head, baseSha: compare.baseSha };
  return { kind: 'enqueue', role: 'resolve', fingerprint: fingerprint([head, compare.baseSha]) };
}

/**
 * Ready to merge apart from being behind its base (#1007): the newest verdict on the head is an
 * approve, the review is posted (or the zone is starter), no human block stands and CI is
 * satisfied. Whether another item holds the merge reservation is the caller's question.
 */
function readyButBehind(s: Snapshot): boolean {
  return (
    s.verdictsOnHead.at(-1)?.decision === 'approve' &&
    (s.zone.identity === 'starter' || s.reviewOp?.state === 'done') &&
    !s.humanBlockStanding &&
    ciSatisfied(s)
  );
}

/**
 * The CI deadline's start (#1082): the later of when the head was first seen and when its PR was
 * reopened to restart its checks.
 */
export function ciClockStart(
  headFirstSeenAt: string,
  restart: CheckRestart | null | undefined,
): string {
  const reopened = restart?.state === 'reopened' ? restart.reopenedAt : null;
  return reopened !== null && Date.parse(reopened) > Date.parse(headFirstSeenAt)
    ? reopened
    : headFirstSeenAt;
}

/**
 * Step 25½ (#1082): every required check is absent from the head (none started, in any state),
 * `CHECKS_MISSING_MS` after the head was first seen, the head has no restart yet, and the forge
 * can close and reopen the PR.
 */
function restartDue(s: Snapshot): boolean {
  return (
    s.canRestartChecks === true &&
    !s.checkRestart &&
    allRequiredMissing(s) &&
    s.now.getTime() - Date.parse(s.headFirstSeenAt) > CHECKS_MISSING_MS
  );
}

/**
 * Step 25¾ (#1086): every required check is still absent, and the head is behind its base. GitHub
 * runs no `pull_request` workflow on a PR that conflicts with its base, so a restart starts
 * nothing; merging the base in starts the checks on the new head, or records the conflict that a
 * resolve drop then fixes. Due `CHECKS_MISSING_MS` after this head's reopen, or, on a forge with
 * no restart or once the restart gave up, twice that after the head was first seen.
 */
function missingChecksSyncDue(s: Snapshot, compare: CompareFacts): boolean {
  if (compare.behindBy <= 0 || !allRequiredMissing(s)) return false;
  const now = s.now.getTime();
  const restart = s.checkRestart;
  if (restart?.state === 'reopened' && restart.reopenedAt !== null) {
    return now - Date.parse(restart.reopenedAt) > CHECKS_MISSING_MS;
  }
  if (s.canRestartChecks !== true || restart?.state === 'gave_up') {
    return now - Date.parse(s.headFirstSeenAt) > 2 * CHECKS_MISSING_MS;
  }
  return false;
}

/** The zone requires checks, and none of them is on the head in any state. */
const allRequiredMissing = (s: Snapshot): boolean =>
  s.requiredChecks.length > 0 && s.requiredChecks.every((n) => !s.checks.names.includes(n));

/** The PR lifecycle state machine: first matching rule wins. Pure; reads no clock but `s.now`. */
export function decide(s: Snapshot): Action {
  // 1: an active drop, or a lost one its stick may still salvage (`holdingDropFor`, Ruling 10).
  if (s.activeDrop) return { kind: 'wait', on: 'drop' };
  // 2: a failed read never becomes an empty list or a deleted branch.
  if (s.pr === null) return waitForge(s, 'pr');
  if (s.forgeDenied !== null) {
    const need = READ_PERMISSION[s.forgeDenied];
    const hint = need ? ` (grant the author token ${need})` : '';
    return { kind: 'park', reason: `${DENIED_PREFIX}${s.forgeDenied}${hint}` };
  }
  if (s.forgeUnavailable !== null) return waitForge(s, s.forgeUnavailable);
  const pr = s.pr;
  // 3
  if (pr.merged || s.mergeOp?.state === 'done') return { kind: 'done', reason: 'merged' };
  // A PR Jumpmaster closed to restart its checks is not decided until it is reopened (#1082).
  if (s.checkRestart?.state === 'closing') return { kind: 'wait', on: 'forge' };
  // 4
  if (pr.state === 'closed') return { kind: 'park', reason: 'pr closed' };
  // 5: GitHub lag, not an orphan.
  if (pr.headSha === null) return waitForge(s, 'head');
  const head = pr.headSha;
  // 6, 7. An `unknown` merge due to be sent again goes on through every rule below (#932).
  if (s.mergeOp?.state === 'pending' || (s.mergeOp?.state === 'unknown' && !s.mergeResendDue)) {
    return { kind: 'wait', on: 'outbox' };
  }
  if (s.mergeOp?.state === 'failed') {
    return { kind: 'park', reason: `merge rejected: ${s.mergeOp.error ?? 'unknown error'}` };
  }
  // 8
  if (s.issueState === null) return waitForge(s, 'issue');
  if (s.compare === null) return waitForge(s, 'compare');
  const compare = s.compare;
  // 9
  if (s.issueState === 'closed') {
    return compare.aheadBy === 0
      ? { kind: 'done', reason: 'already on base' }
      : { kind: 'park', reason: 'issue closed' };
  }
  // 10
  if (s.branchSha === null) return { kind: 'park', reason: 'agent branch deleted' };
  // 11
  if (compare.aheadBy === 0) return { kind: 'done', reason: 'already on base' };
  // 12–15 park before any review or heal spend.
  if (s.protectedHits.length > 0) {
    return { kind: 'park', reason: `${PROTECTED_PATH_PARK_PREFIX}${s.protectedHits[0]}` };
  }
  if (!s.filesComplete)
    return { kind: 'park', reason: `${PROTECTED_PATH_PARK_PREFIX}file list truncated` };
  // A maintainer's approval of this exact head, or Command's ruling for it, lets gate changes
  // through; a push changes the head. A change the guard could not fully read is never
  // overridden: a person merges it by hand.
  const allRead = ![...s.gateScriptChanges, ...s.gateToolChanges].some(unverified);
  // Command's allowance counts only when its briefing listed every change (not cut short).
  const listed =
    !changeList(s.gateScriptChanges).truncated && !changeList(s.gateToolChanges).truncated;
  const overridable = (s.maintainerApproved || (s.commandAllowed && listed)) && allRead;
  if (s.gateScriptChanges.length > 0 && !overridable) {
    return {
      kind: 'park',
      reason: gateParkReason('gate script changed', s.gateScriptChanges, allRead),
    };
  }
  if (s.gateToolChanges.length > 0 && !overridable) {
    return {
      kind: 'park',
      reason: gateParkReason('gate tool changed', s.gateToolChanges, allRead),
    };
  }
  if (s.protectionProblems === null) return waitForge(s, 'branch rules');
  if (s.protectionProblems.length > 0) {
    return { kind: 'park', reason: `unsafe branch protection: ${s.protectionProblems.join('; ')}` };
  }
  // Above every enqueue, so a hold also stops agent pushes and spends no budget.
  if (s.held) return { kind: 'park', reason: HOLD_REASON };
  // 16
  if (s.trustedChangeRequests.length > 0) {
    return {
      kind: 'enqueue',
      role: 'heal',
      fingerprint: fingerprint([head, 'human', ...s.trustedChangeRequests.map((r) => r.id)]),
      feedback: { source: 'human', text: humanFeedback(s.trustedChangeRequests) },
    };
  }
  // 17: an RC on this head blocks even a later approve on the same head.
  const latestRc = s.verdictsOnHead.findLast((v) => v.decision === 'request_changes');
  if (latestRc) {
    return {
      kind: 'enqueue',
      role: 'heal',
      fingerprint: fingerprint([head, latestRc.id]),
      feedback: { source: 'review', text: verdictFeedback(latestRc) },
    };
  }
  // 18: forge `mergeable` is never read (§5.1). The forge merges the base in first; a resolve
  // drop runs only once it could not for this head and base. Under `baseSync: on_turn` (#1007)
  // only the item next to merge is brought up to date, so one merge reruns one CI, not every
  // open PR's: one still waiting on its review or CI goes on through the rules below on its
  // current head, and one approved and green behind the reservation holder waits for it.
  if (compare.behindBy > 0) {
    if (!onTurn(s)) return syncBase(s, head, compare);
    if (readyButBehind(s)) {
      return s.mergeReservedBy !== null
        ? { kind: 'wait', on: 'merge-reservation' }
        : syncBase(s, head, compare);
    }
  }
  // 19: a head that only merged the base in cleanly keeps its approval; any other is reviewed.
  const latest = s.verdictsOnHead.at(-1);
  if (latest === undefined) {
    if (carriable(s.carry, head)) {
      return { kind: 'carry_verdict', fromVerdictId: s.carry.fromVerdictId, headSha: head };
    }
    return { kind: 'enqueue', role: 'review', fingerprint: fingerprint([head]) };
  }
  // 20
  if (s.humanBlockStanding) return { kind: 'park', reason: 'human block stands' };
  // 21–23. Starter mode has no reviewer identity: the verdict on this head stays in Jumpmaster
  // (shown in the UI), and the merge below rests on it and CI alone.
  if (s.zone.identity !== 'starter') {
    if (s.reviewOp === null) return { kind: 'post_review', verdictId: latest.id };
    if (s.reviewOp.state === 'pending' || s.reviewOp.state === 'unknown') {
      return { kind: 'wait', on: 'outbox' };
    }
    if (s.reviewOp.state === 'failed') {
      return { kind: 'park', reason: `review post failed: ${s.reviewOp.error ?? 'unknown error'}` };
    }
  }
  // 24
  if (s.checks.state === 'failure') {
    // One failure shared by many open PRs (#991): its cause is elsewhere, so no heal runs and no
    // budget is spent; the item is decided afresh each pass until it clears.
    if (s.sharedFailure) return { kind: 'wait', on: 'shared-failure' };
    const failed = s.checks.failed;
    // A runner that dropped or never started the jobs: a heal drop has nothing to reproduce.
    if (failed.length > 0 && failed.every((f) => RUNNER_CONCLUSIONS.has(f.conclusion))) {
      const list = [...new Set(failed.map((f) => `${f.name} (${f.conclusion})`))].join(', ');
      return {
        kind: 'park',
        reason: `CI did not run to completion on ${head.slice(0, 7)}: ${list}; rerun the jobs, then Retry`,
      };
    }
    const loop = codeScanningLoop(s);
    if (loop) return loop;
    // One line per name and conclusion: a matrix's two failed jobs of one name are one line.
    const lines = [...new Set(failed.map((f) => `\n- ${f.name}: ${f.conclusion}`))].join('');
    const ciAnnotations = s.ciAnnotations.filter((c) => c.annotations.length > 0);
    return {
      kind: 'enqueue',
      role: 'heal',
      fingerprint: fingerprint([head, 'ci']),
      feedback: {
        source: 'ci',
        text: `CI failed on ${head}; reproduce with the gates and fix.${lines}`,
      },
      ...(s.codeScanning.length > 0 ? { codeScanning: s.codeScanning } : {}),
      ...(ciAnnotations.length > 0 ? { ciAnnotations } : {}),
      ...ciHealInput(failed),
    };
  }
  // 25: an older approved item waiting on CI reserves the next merge, so main stops moving under
  // it. Only the merge waits: it spends no budget and counts toward no deadline.
  if (ciSatisfied(s)) {
    if (s.mergeReservedBy !== null) return { kind: 'wait', on: 'merge-reservation' };
    // A head behind its base never merges, in either mode (#1007): step 18 returns first under
    // `always`, and under `on_turn` for every item ready to merge, so this is only a backstop.
    if (compare.behindBy > 0)
      return { kind: 'update_branch', headSha: head, baseSha: compare.baseSha };
    return { kind: 'merge', sha: head };
  }
  // 25½ (#1082): GitHub started none of the required checks on this head. Closing and reopening
  // the PR sends `reopened`, which starts them; once per head, and only on a forge that can.
  if (restartDue(s)) return { kind: 'restart_checks', headSha: head };
  // 25¾ (#1086): still none after the restart on a behind head, most often a conflict with the
  // base. Charged to the base-sync limit, in either `baseSync` mode; nothing merges, so another
  // item's merge reservation does not hold it.
  if (missingChecksSyncDue(s, compare)) return syncBase(s, head, compare);
  // 26: counted from the reopen when this head's checks were restarted.
  if (pastDeadline(s, ciClockStart(s.headFirstSeenAt, s.checkRestart))) {
    if (s.checks.state === 'none' && s.requiredChecks.length === 0) {
      return { kind: 'park', reason: 'no pipeline' };
    }
    const missing = s.requiredChecks.filter((n) => !s.checks.names.includes(n));
    if (missing.length > 0) {
      return { kind: 'park', reason: `no CI result: missing ${missing.join(', ')}` };
    }
    // A check that never left the queue usually means no runner matches its labels.
    const stuck = stuckChecks(s.checks.queued, s.requiredChecks);
    if (stuck.length > 0) {
      return {
        kind: 'park',
        reason: `no CI result: ${stuck.join(', ')} queued and never started (is a runner available for its labels?)`,
      };
    }
    return { kind: 'park', reason: 'no CI result' };
  }
  // 27
  return { kind: 'wait', on: 'ci' };
}
