import { randomUUID } from 'node:crypto';
import {
  agentBranch,
  DoctorResultSchema,
  type DropResult,
  type GateResult,
  type Role,
  redact,
  type Verdict,
} from '@jumpmaster/protocol';
import { listArtifacts } from './artifacts.js';
import type { ClaudeConfig, DropZoneConfig, UsageConfig } from './config.js';
import { noteOverage, noteProbeResult } from './credits.js';
import { applyCrewResult, HEAL_NO_CHANGES } from './crew/results.js';
import type { Db } from './db/open.js';
import {
  appendEvents,
  clearRequestChangesOnHead,
  type Drop,
  type DropState,
  getDrop,
  getUsageState,
  getWorkItem,
  getZoneMode,
  insertDrop,
  insertVerdict,
  setWorkItemState,
  updateDrop,
  upsertPullRequest,
  type WorkItem,
} from './db/repo.js';
import { isFableRateLimit, noteFableSignals, servedModel } from './fable.js';
import {
  chargeBudget,
  chargeNoChange,
  chargeRateLimitRequeue,
  chargeResolveConflict,
  noteHealNoChange,
  rechargeSalvaged,
  refundCharge,
} from './flow/budgets.js';
import { protectedPathHits } from './flow/guards.js';
import { isMalformedRun, malformedRetryDue } from './flow/malformed.js';
import { isHeld } from './forge/github.js';
import { serverScrubSet } from './forge/scrub-set.js';
import {
  type CreatePrPayload,
  type ForgePair,
  opKeys,
  type PostReviewPayload,
  runOp,
  sanitizeForgeText,
} from './outbox.js';
import { promptVersions, storedCiRunnerFacts } from './payloads.js';
import { ingestRateLimit, releaseProbe } from './usage.js';

/** `usageCfg` and `rand` are consumed by the usage ingest and probe release (Task 10). */
export type ResultDeps = {
  forges: ForgePair;
  zone: DropZoneConfig;
  secrets: string[];
  usageCfg: UsageConfig;
  rand?: () => number;
  /** The declared plan, for Fable's signals; defaults to `pro`. */
  claude?: ClaudeConfig;
};

const DEFAULT_CLAUDE: ClaudeConfig = { plan: 'pro', fableWeeklyDropCap: 0 };

const TERMINAL: ReadonlySet<DropState> = new Set(['succeeded', 'failed', 'lost', 'cancelled']);

const cell = (s: string): string => s.replace(/\|/g, '\\|').replace(/\s+/g, ' ');

/** A table cell: `\` then `|` escaped, so no text adds or removes a column. Not for code spans. */
const tableCell = (s: string): string =>
  s.replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/\s+/g, ' ');

export function gateTable(gates: GateResult[]): string {
  const rows = gates.map((g) => {
    const exit = g.timedOut ? 'timeout' : g.exitCode === null ? 'n/a' : String(g.exitCode);
    return `| ${tableCell(g.name)} | ${exit} | ${(g.durationMs / 1000).toFixed(1)} |`;
  });
  return ['| Gate | Exit | Duration (s) |', '| --- | --- | --- |', ...rows].join('\n');
}

/** A gate that did not exit 0 (timed out, non-zero, or no exit code) is red. */
const isRed = (g: GateResult): boolean => g.timedOut || g.exitCode !== 0;

/** A code span that survives backticks inside `s`. */
function codeSpan(s: string): string {
  const longest = Math.max(0, ...[...s.matchAll(/`+/g)].map((m) => m[0].length));
  const fence = '`'.repeat(longest + 1);
  return longest > 0 ? `${fence} ${s} ${fence}` : `${fence}${s}${fence}`;
}

/**
 * The body of a kept (carried) approval (#1040): a short note naming the reviewed head it keeps,
 * instead of a second copy of that review. `fromHead` is the original reviewed head; `findings`
 * that review's findings count. Sanitised like every review body.
 */
export function renderKeptApprovalBody(
  fromHead: string,
  findings: number,
  secrets: string[],
): string {
  const from7 = fromHead.slice(0, 7);
  const lines = [
    `Approval kept: this head only merged the base branch into ${from7}, and the pull request's own changes are unchanged, so the review of ${from7} stands.`,
  ];
  if (findings > 0) lines.push(`That review's findings (${findings}) still apply; see it above.`);
  return sanitizeForgeText(lines.join('\n'), secrets);
}

/** Review body: summary, findings as a list (files in code spans), red gates; all sanitised. */
export function renderReviewBody(v: Verdict, gates: GateResult[], secrets: string[]): string {
  const lines = [v.summary.trim()];
  if (v.findings.length > 0) {
    lines.push('', '### Findings', '');
    for (const f of v.findings) {
      const where = f.file ? ` ${codeSpan(cell(f.file))}` : '';
      lines.push(`- **${f.severity}**${where}: ${cell(f.detail)}`);
    }
  }
  const red = gates.filter(isRed);
  if (red.length > 0) {
    const names = red.map(
      (g) =>
        `${codeSpan(cell(g.name))} (${g.timedOut ? 'timeout' : `exit ${g.exitCode ?? 'n/a'}`})`,
    );
    lines.push('', `Gates failed: ${names.join(', ')}`);
  }
  return sanitizeForgeText(lines.join('\n'), secrets);
}

type Ctx = { db: Db; deps: ResultDeps; drop: Drop; item: WorkItem; now: Date };

const finish = (c: Ctx, state: DropState) => updateDrop(c.db, c.drop.id, { state });

/**
 * A malformed agent run (#659) that gets its one retry: no other drop of this item, role and head
 * ended malformed. The next pass enqueues the same drop again; no comment, no briefing.
 */
const malformedRetry = (c: Ctx, result: DropResult): boolean =>
  isMalformedRun(result) &&
  malformedRetryDue(c.db, c.drop.id, c.item.id, c.drop.role, c.drop.headSha);

const park = (c: Ctx, reason: string, dropState: DropState) => {
  setWorkItemState(c.db, c.item.id, 'parked', reason, c.now);
  finish(c, dropState);
};

/**
 * Whether the item still takes new drops: in flight or with its PR open. A result that arrives
 * after the item moved on (a late salvage, say) must not reopen it.
 */
function itemOpen(c: Ctx): boolean {
  const state = getWorkItem(c.db, c.item.id)?.state;
  return state === 'in_flight' || state === 'pr_open';
}

/**
 * Inserts the replacement for `c.drop`, which must already be terminal; none for an item that is
 * no longer open (`itemOpen`).
 */
function insertReplacement(c: Ctx, headSha: string | null, chargedKey: string | null): void {
  if (!itemOpen(c)) return;
  const role = c.drop.role as Role;
  insertDrop(
    c.db,
    {
      id: randomUUID(),
      dropZoneId: c.drop.dropZoneId,
      workItemId: c.item.id,
      role,
      state: 'queued',
      promptVersion: promptVersions()[role],
      image: c.deps.zone.image,
      fingerprint: c.drop.fingerprint,
      prNumber: c.drop.prNumber,
      inputJson: c.drop.inputJson,
      headSha,
      chargedKey,
    },
    c.now,
  );
}

/** Continuation of an interrupted drop: charged to `resume`, parked when that is exhausted. */
function continueInterrupted(c: Ctx, headSha: string | null): void {
  c.db.transaction(() => {
    // The item moved on while this drop's work was saved: nothing continues, nothing is charged.
    if (!itemOpen(c)) return finish(c, 'succeeded');
    const charge = chargeBudget(
      c.db,
      c.item.id,
      'resume',
      c.drop.fingerprint ?? '',
      c.deps.zone.budgets,
    );
    if (!charge.ok) return park(c, charge.reason, 'succeeded');
    finish(c, 'succeeded');
    insertReplacement(c, headSha, charge.charged.join(','));
  })();
}

/**
 * Whether a rate-limited drop's requeue is due at `now`: usage paused (rejected, or a pause not
 * yet over), or a Fable-only limit, which pauses Fable, not dispatch (the replacement runs on
 * another model).
 */
function requeueDue(db: Db, result: DropResult, now: Date): boolean {
  const usage = getUsageState(db);
  return (
    isFableRateLimit(result.rateLimit) ||
    usage.status === 'rejected' ||
    (usage.pausedUntil !== null && Date.parse(usage.pausedUntil) > now.getTime())
  );
}

function rateLimited(c: Ctx, wasProbe: boolean, result: DropResult): void {
  c.db.transaction(() => {
    if (!itemOpen(c)) return finish(c, 'cancelled');
    // Decided when the usage was applied (`rate_limit_requeue`), so a push that outlasts the
    // pause doesn't turn a due requeue into a park; older rows decide now.
    const decided = c.drop.rateLimitRequeue;
    const paused = decided === null ? requeueDue(c.db, result, c.now) : decided === 1;
    if (!paused || !(wasProbe || chargeRateLimitRequeue(c.db, c.item.id))) {
      return park(c, 'rate limit: requeue refused', 'cancelled');
    }
    finish(c, 'cancelled');
    refundCharge(c.db, c.item.id, c.drop.chargedKey);
    insertReplacement(c, result.headSha ?? c.drop.headSha, null);
  })();
}

async function implementResult(c: Ctx, result: DropResult): Promise<void> {
  const { db, item } = c;
  switch (result.status) {
    case 'completed': {
      const headSha = result.headSha;
      if (!headSha) return park(c, 'completed without headSha', 'failed');
      const base = db
        .prepare('SELECT default_branch AS defaultBranch FROM drop_zones WHERE id = ?')
        .get(c.drop.dropZoneId) as { defaultBranch: string };
      const head = agentBranch(item.issueNumber);
      const body = [
        `Implements #${item.issueNumber}.`,
        '',
        '### Gates',
        '',
        gateTable(result.gates),
        '',
        `Closes #${item.issueNumber}`,
      ].join('\n');
      const payload: CreatePrPayload = {
        ...(c.deps.zone.adoptPulls?.length ? { adoptPulls: c.deps.zone.adoptPulls } : {}),
        ...(c.deps.zone.authorLoginAliases?.length
          ? { authorLoginAliases: c.deps.zone.authorLoginAliases }
          : {}),
        head,
        base: base.defaultBranch,
        title: item.title,
        body: sanitizeForgeText(body, c.deps.secrets),
      };
      const op = await runOp(
        db,
        c.deps.forges,
        {
          kind: 'create_pr',
          opKey: opKeys.pr(item.id, headSha),
          zoneId: item.dropZoneId,
          itemId: item.id,
          payload,
        },
        c.now,
      );
      db.transaction(() => {
        if (op.state === 'done') {
          const number = (op.result as { number: number }).number;
          upsertPullRequest(
            db,
            { workItemId: item.id, number, headRef: head, headSha, state: 'open' },
            c.now,
          );
          setWorkItemState(db, item.id, 'pr_open', undefined, c.now);
        } else if (op.state === 'failed') {
          return park(c, `create pr failed: ${op.error ?? 'unknown error'}`, 'succeeded');
        }
        // `unknown`: the item stays in_flight until adoption or reconcile settles the op.
        finish(c, 'succeeded');
      })();
      return;
    }
    case 'interrupted':
      return continueInterrupted(c, result.headSha ?? c.drop.headSha);
    case 'no_changes':
      return db.transaction(() => {
        if (!chargeNoChange(db, item.id, c.deps.zone.budgets)) {
          return park(c, 'no_changes', 'succeeded');
        }
        setWorkItemState(db, item.id, 'ready', undefined, c.now);
        finish(c, 'succeeded');
      })();
    default:
      if (result.status === 'failed' && IMPLEMENT_FENCED.test(result.reason ?? '')) {
        // Another trooper (or a human) owns the branch now: resume() continues from it.
        return db.transaction(() => {
          setWorkItemState(db, item.id, 'ready', undefined, c.now);
          finish(c, 'failed');
        })();
      }
      if (c.drop.headSha === null && malformedRetry(c, result)) {
        // A glitch of the run, not of the code: the item starts fresh once more.
        return db.transaction(() => {
          setWorkItemState(db, item.id, 'ready', undefined, c.now);
          finish(c, 'failed');
        })();
      }
      return park(
        c,
        result.reason ?? result.status,
        result.status === 'failed' ? 'failed' : 'succeeded',
      );
  }
}

const IMPLEMENT_FENCED = /^(stale info|branch \S+ already exists on remote)/;

/**
 * Rules this PR must satisfy that have no stored artifact. Decided here from the forge's file
 * list, since a stick's report is not trusted for a merge decision. An unreadable list fails
 * closed: every rule counts.
 */
async function unverifiedRules(c: Ctx): Promise<string[]> {
  const rules = c.deps.zone.verification;
  if (rules.length === 0 || c.drop.prNumber === null) return [];
  const pull = await c.deps.forges.author.listPullFiles(c.drop.prNumber).catch(() => null);
  const needed =
    pull?.complete === true
      ? rules.filter((r) => protectedPathHits(pull.files, r.paths).length > 0)
      : rules;
  const stored = new Set(listArtifacts(c.db, c.drop.id).map((a) => a.rule));
  return needed.filter((r) => !stored.has(r.name)).map((r) => r.name);
}

async function reviewResult(c: Ctx, result: DropResult): Promise<void> {
  const { db, drop, item } = c;
  const verdict = result.status === 'completed' ? result.verdict : undefined;
  if (!verdict || drop.prNumber === null || drop.headSha === null) {
    // A failed review leaves the item pr_open; the next same-head review is charged as a repeat.
    return finish(c, 'failed');
  }
  const unverified = verdict.decision === 'approve' ? await unverifiedRules(c) : [];
  const forced =
    verdict.decision === 'approve' && (result.gates.some(isRed) || unverified.length > 0);
  const decision = forced ? 'request_changes' : verdict.decision;
  const findings = [
    ...verdict.findings,
    ...unverified.map((rule) => ({
      severity: 'blocker' as const,
      detail: `verification ${rule} has no stored artifact`,
    })),
  ];
  insertVerdict(db, {
    id: drop.id,
    workItemId: item.id,
    headSha: drop.headSha,
    decision,
    forced,
    summary: verdict.summary,
    findingsJson: JSON.stringify(findings),
    gatesJson: JSON.stringify(result.gates),
    createdAt: c.now.toISOString(),
  });
  const payload: PostReviewPayload = {
    pr: drop.prNumber,
    event: decision === 'approve' ? 'APPROVE' : 'REQUEST_CHANGES',
    commitId: drop.headSha,
    body: renderReviewBody({ ...verdict, findings, decision }, result.gates, c.deps.secrets),
  };
  // Starter mode has no reviewer identity: the stored verdict is all there is (shown in the UI).
  // Fails closed: an unposted verdict is posted later by decide, which honours the hold and mode.
  if (c.deps.forges.reviewer === null || getZoneMode(db, drop.dropZoneId, 'active') !== 'active') {
    finish(c, 'succeeded');
    return;
  }
  const pull = await c.deps.forges.author.getPull(drop.prNumber).catch(() => null);
  if (pull === null || isHeld(pull)) {
    finish(c, 'succeeded');
    return;
  }
  await runOp(
    db,
    c.deps.forges,
    {
      kind: 'post_review',
      opKey: opKeys.review(item.id, drop.headSha, drop.id),
      zoneId: item.dropZoneId,
      itemId: item.id,
      payload,
    },
    c.now,
  );
  finish(c, 'succeeded');
}

/** A drop's failure reason when it failed only because its basis (the head, the PR) moved. */
export const STALE_REASON = /^(head moved|stale info)/;

/** A heal on bot review findings that changed nothing but reported its evidence. */
function answersReviewWithEvidence(drop: Drop, result: DropResult): boolean {
  if ((result.summary ?? '').trim() === '') return false;
  try {
    const input = JSON.parse(drop.inputJson ?? '{}') as { feedback?: { source?: unknown } };
    return input.feedback?.source === 'review';
  } catch {
    return false;
  }
}

/**
 * The park of such a heal on CI findings whose failed checks ran only on non-Linux runners (#990):
 * the heal's Linux drop could not reproduce them. `<check> on <os>` follows, comma-separated.
 */
export const HEAL_CI_ONLY_PREFIX = "heal can't reproduce a CI-only failure: ";

/**
 * Why a heal that made no changes for the same findings parks: `HEAL_CI_ONLY_PREFIX` naming each
 * failed check and its OS when its brief carried `CI_ONLY_RUNNER_INSTRUCTION` (a `ci` heal whose
 * stored runners `ciOnlyOses` names and no failed check lacked runner facts, #1035), else `HEAL_NO_CHANGES`.
 */
function healNoChangesReason(drop: Drop): string {
  type Stored = {
    feedback?: { source?: unknown } | null;
    ciRunners?: unknown;
    ciRunnersPartial?: unknown;
  } | null;
  let input: Stored;
  try {
    input = JSON.parse(drop.inputJson ?? 'null') as Stored;
  } catch {
    return HEAL_NO_CHANGES;
  }
  if (input?.feedback?.source !== 'ci') return HEAL_NO_CHANGES;
  const { runners, oses } = storedCiRunnerFacts(input);
  if (oses.length === 0) return HEAL_NO_CHANGES;
  const named = [
    ...new Set(runners.filter((r) => r.os !== 'unknown').map((r) => `${r.check} on ${r.os}`)),
  ];
  return `${HEAL_CI_ONLY_PREFIX}${named.join(', ')}`;
}

function pushResult(c: Ctx, result: DropResult): void {
  const { db, drop, item } = c;
  const role = drop.role as 'heal' | 'resolve';
  db.transaction(() => {
    switch (result.status) {
      case 'completed': {
        if (!result.headSha || drop.prNumber === null) {
          return park(c, 'completed without headSha', 'failed');
        }
        if (
          role === 'resolve' &&
          result.mergeOutcome === 'conflicts' &&
          !chargeResolveConflict(db, item.id, c.deps.zone.budgets)
        ) {
          return park(c, 'budget exhausted: resolve', 'succeeded');
        }
        upsertPullRequest(
          db,
          {
            workItemId: item.id,
            number: drop.prNumber,
            headRef: agentBranch(item.issueNumber),
            headSha: result.headSha,
            state: 'open',
          },
          c.now,
        );
        return finish(c, 'succeeded');
      }
      case 'interrupted':
        if (role === 'heal' && result.headSha) return continueInterrupted(c, result.headSha);
        return finish(c, 'succeeded');
      case 'no_changes':
        if (role === 'heal' && answersReviewWithEvidence(drop, result) && drop.headSha) {
          // Nothing to change, but the report may show the review's findings are met: review the
          // head again with it visible. The review-repeat budget on the head bounds this loop.
          clearRequestChangesOnHead(db, item.id, drop.headSha);
          return finish(c, 'succeeded');
        }
        if (role === 'heal' && !noteHealNoChange(db, item.id, drop.fingerprint)) {
          return park(c, healNoChangesReason(drop), 'succeeded');
        }
        return finish(c, 'succeeded');
      default:
        if (result.status === 'failed' && STALE_REASON.test(result.reason ?? '')) {
          return finish(c, 'failed');
        }
        // Re-decided as a stale head is; the re-enqueue reuses this drop's charge.
        if (malformedRetry(c, result)) return finish(c, 'failed');
        return park(
          c,
          result.reason ?? result.status,
          result.status === 'failed' ? 'failed' : 'succeeded',
        );
    }
  })();
}

/** Every string in a value, redacted; numbers, booleans and structure kept. */
function redactDeep(v: unknown, secrets: string[]): unknown {
  if (typeof v === 'string') return redact(v, secrets);
  if (Array.isArray(v)) return v.map((x) => redactDeep(x, secrets));
  if (typeof v === 'object' && v !== null)
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, redactDeep(x, secrets)]));
  return v;
}

/**
 * A doctor drop's result: stored redacted for the doctor's `zone.doctor-drop` check, and nothing
 * else. No work item, no budget, no forge write. Its rate-limit report reaches the usage gate
 * through `applyUsage`.
 */
function applyDoctorResult(
  db: Db,
  deps: ResultDeps,
  drop: Drop,
  result: DropResult,
  now: Date,
): void {
  const findings = DoctorResultSchema.safeParse(result.doctor);
  // The drop's state says whether the doctor found the zone ready, as its check does.
  const f = findings.success ? findings.data : null;
  const ok =
    result.status === 'completed' &&
    f !== null &&
    f.claude.ok &&
    f.clone.ok &&
    f.services.every((s) => s.ok) &&
    f.gates.every((g) => !g.timedOut && g.exitCode === 0);
  updateDrop(db, drop.id, {
    state: ok ? 'succeeded' : 'failed',
    resultJson: JSON.stringify(redactDeep(result, [...deps.secrets, ...serverScrubSet.values()])),
  });
  if (!findings.success && result.status === 'completed') {
    appendEvents(db, drop.id, [
      { ts: now.toISOString(), kind: 'log', data: { message: 'doctor result without findings' } },
    ]);
  }
}

/**
 * The usage half of a result: the overage backstop, the probe's verdict, Fable's signals, the served
 * model, the rate-limit report, and the probe's release. Whether the drop held the probe is read
 * before the release and kept on the drop (`was_probe`), so the outcome, applied now or after a
 * push, judges the drop as the probe it was.
 */
export function applyUsage(
  db: Db,
  deps: ResultDeps,
  drop: Drop,
  result: DropResult,
  now: Date,
): void {
  const rand = deps.rand ?? Math.random;
  // First and whatever the outcome: the backstop for live credits events that never arrived.
  if (result.rateLimit) noteOverage(db, deps.usageCfg, drop, result.rateLimit, result.status, now);
  noteProbeResult(db, drop, result, now);
  noteFableSignals(
    db,
    { claude: deps.claude ?? DEFAULT_CLAUDE, usage: deps.usageCfg },
    drop,
    result,
    now,
  );
  const served = result.servedModel ?? servedModel(result.modelUsage);
  if (served !== null) updateDrop(db, drop.id, { servedModel: served });
  const wasProbe = drop.id === getUsageState(db).probeDropId;
  updateDrop(db, drop.id, { wasProbe: wasProbe ? 1 : 0 });
  try {
    if (result.rateLimit) {
      ingestRateLimit(
        db,
        result.rateLimit,
        {
          dropId: drop.id,
          workItemId: drop.workItemId,
          startedAt: drop.startedAt,
          outcome: result.status,
        },
        deps.usageCfg,
        now,
        rand,
      );
    }
  } finally {
    releaseProbe(db, drop.id, deps.usageCfg, now, rand);
  }
  // After the report is ingested and the probe released, as the outcome would have seen it.
  if (result.status === 'rate_limited') {
    updateDrop(db, drop.id, { rateLimitRequeue: requeueDue(db, result, now) ? 1 : 0 });
  }
}

/** The outcome half of a result: routed by role. Whether the drop was the probe comes from the drop. */
export async function applyOutcome(
  db: Db,
  deps: ResultDeps,
  drop: Drop,
  result: DropResult,
  now: Date,
): Promise<void> {
  // By role first: a doctor drop has no work item either, and is not crew.
  if (drop.role === 'doctor') return applyDoctorResult(db, deps, drop, result, now);
  if (drop.workItemId === null) return applyCrewResult(db, deps, drop, result, now);
  const item = getWorkItem(db, drop.workItemId);
  if (!item) throw new Error(`unknown work item ${drop.workItemId}`);
  const c: Ctx = { db, deps, drop, item, now };
  if (result.status === 'rate_limited') return rateLimited(c, drop.wasProbe === 1, result);
  switch (drop.role) {
    case 'implement':
      return await implementResult(c, result);
    case 'review':
      return await reviewResult(c, result);
    case 'heal':
    case 'resolve':
      return await pushResult(c, result);
    default:
      throw new Error(`unknown drop role ${drop.role}`);
  }
}

/**
 * Applies a finished drop's result per role (see the Task 9 table): its usage, unless a
 * push-requested result applied it already, then its outcome. A drop already terminal is a no-op,
 * so stick retries are safe. Forge writes go through the outbox.
 */
export async function applyResult(
  db: Db,
  deps: ResultDeps,
  dropId: string,
  result: DropResult,
  now: Date,
): Promise<void> {
  const drop = getDrop(db, dropId);
  if (!drop) throw new Error(`unknown drop ${dropId}`);
  if (TERMINAL.has(drop.state)) return;
  // A lost drop salvaged after its charge was given back: its result counts, so does its charge.
  rechargeSalvaged(db, dropId);
  if (drop.usageApplied !== 1) applyUsage(db, deps, drop, result, now);
  await applyOutcome(db, deps, getDrop(db, dropId) as Drop, result, now);
}
