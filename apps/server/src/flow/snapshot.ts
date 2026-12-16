import { createHash } from 'node:crypto';
import { basename, dirname, join } from 'node:path';
import { agentBranch } from '@jumpmaster/protocol';
import type { DropZoneConfig } from '../config.js';
import type { Db } from '../db/open.js';
import {
  carryGateAllowance,
  forgeUpdatedFrom,
  type GateAllowance,
  getBranchUpdate,
  getDropZoneDefaultBranch,
  getGateAllowance,
  getOutbox,
  getPullRequest,
  holdingDropFor,
  listWorkItems,
  newestGateAllowance,
  type OutboxRow,
  recordGatePark,
  setWaitingSince,
  setWorkItemPrFiles,
  updatedBasesFrom,
  upsertPullRequest,
  type VerdictRow,
  verdictsForHead,
  verdictsForItem,
  type WorkItem,
} from '../db/repo.js';
import {
  ACTIONS_APP,
  type ChangeDigest,
  type CheckAnnotation,
  type ChecksFacts,
  CODE_SCANNING_APP,
  type FailedCheck,
  type ForgeReview,
  isHeld,
  type PullFacts,
  type PullFiles,
  runnerFactsOf,
  sameChange,
} from '../forge/github.js';
import { log } from '../log.js';
import { decidedResendDue, type ForgePair, type OpResult, opKeys } from '../outbox.js';
import { EXIT_CODE_ONLY } from '../shared-failure.js';
import { checkRestartOf } from './check-restarts.js';
import {
  type CarryFacts,
  type CodeScanning,
  codeScanningKey,
  type Feedback,
  type MergeReservation,
  type Snapshot,
} from './decide.js';
import {
  administrationOf,
  branchProtectionProblems,
  dependenciesChanged,
  gateBins,
  gateScriptChanges,
  gateScriptDetails,
  gateToolChanges,
  LOCKFILES,
  lockfileChanges,
  type PnpmBuildPolicy,
  pnpmBlocksBuilds,
  pnpmBuildPolicy,
  pnpmfileInPlay,
  protectedPathHits,
} from './guards.js';

/** Read once per zone per pass and shared by the parked-item sync and the reconciler. */
export type ZonePass = {
  /**
   * The logins whose agent-branch PRs are the author's (spec §4.3): the author's own login first,
   * then the zone's `authorLoginAliases`, duplicates removed case-insensitively.
   */
  authorLogins: string[];
  /** `[...authorLogins, reviewerLogin]`, the author's first; `authorLogins` alone in starter mode. */
  botLogins: string[];
  requiredChecks: string[];
  protectionProblems: string[] | null;
};

export async function zonePass(
  forges: ForgePair,
  zone: DropZoneConfig,
  baseBranch: string,
): Promise<ZonePass> {
  // Starter mode has no reviewer identity: every read is the author's.
  const reviewer = forges.reviewer;
  const [authorLogin, reviewerLogin, authorRules, reviewerRules] = await Promise.all([
    forges.author.viewerLogin(),
    reviewer ? reviewer.viewerLogin() : null,
    forges.author.getBranchRules(baseBranch),
    reviewer ? reviewer.getBranchRules(baseBranch) : null,
  ]);
  // Starter mode with an admin author (the personal-repository path) rests on its token lacking
  // Administration: one admin-only read per pass checks it. Only an answer parks (see guards).
  const probeAdmin =
    zone.identity === 'starter' &&
    zone.authorMayBeAdmin &&
    authorRules.kind === 'ok' &&
    authorRules.rules.viewerIsAdmin;
  const authorAdministration = probeAdmin
    ? administrationOf(
        await forges.author
          .probeAdministration()
          .catch(() => ({ status: null as number | null, rateLimited: false })),
      )
    : undefined;
  // A required code owner review in two-bot mode: GitHub refuses the merge unless the reviewer
  // bot owns what it approves, so the CODEOWNERS file is read (as GitHub finds it, first of the
  // three places) and judged with the rules. A failed read leaves that judgement out this pass.
  const ownersRequired =
    zone.identity !== 'starter' &&
    reviewerLogin !== null &&
    [authorRules, reviewerRules].some(
      (x) => x?.kind === 'ok' && x.rules.requireCodeOwnerReview === true,
    );
  const codeownersText = ownersRequired ? await readCodeowners(forges, baseBranch) : undefined;
  if (ownersRequired) noteCodeownersRead(zone.id, codeownersText !== undefined);
  const authorLogins = uniqueLogins([authorLogin, ...(zone.authorLoginAliases ?? [])]);
  return {
    authorLogins,
    botLogins: reviewerLogin === null ? authorLogins : [...authorLogins, reviewerLogin],
    requiredChecks: authorRules.kind === 'ok' ? authorRules.rules.requiredChecks : [],
    protectionProblems: branchProtectionProblems(
      { author: authorRules, reviewer: reviewerRules },
      zone,
      {
        ...(authorAdministration ? { authorAdministration } : {}),
        ...(codeownersText !== undefined && reviewerLogin !== null
          ? { codeowners: { text: codeownersText, reviewer: reviewerLogin } }
          : {}),
      },
    ),
  };
}

/** `logins` in order, keeping the first of any that differ only in case. */
function uniqueLogins(logins: string[]): string[] {
  const seen = new Set<string>();
  return logins.filter((l) => {
    const key = l.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** Whether `login` is one of `logins`, compared case-insensitively as GitHub compares logins. */
export function loginIn(login: string, logins: readonly string[]): boolean {
  const key = login.toLowerCase();
  return logins.some((l) => l.toLowerCase() === key);
}

/** Zones whose last CODEOWNERS read failed and was said: said once until a read succeeds. */
const codeownersUnread = new Set<string>();

function noteCodeownersRead(zoneId: string, ok: boolean): void {
  if (ok) {
    codeownersUnread.delete(zoneId);
    return;
  }
  if (codeownersUnread.has(zoneId)) return;
  codeownersUnread.add(zoneId);
  log(
    `zone ${zoneId}: the CODEOWNERS read failed, so this pass did not check that the reviewer bot can satisfy the required code owner review`,
  );
}

/** Where GitHub looks for CODEOWNERS, in its order. */
export const CODEOWNERS_PATHS = ['.github/CODEOWNERS', 'CODEOWNERS', 'docs/CODEOWNERS'];

/** The CODEOWNERS file GitHub uses on `branch`: its text, null when none, undefined when unread. */
async function readCodeowners(
  forges: ForgePair,
  branch: string,
): Promise<string | null | undefined> {
  try {
    for (const p of CODEOWNERS_PATHS) {
      const text = await forges.author.getFileAt(branch, p);
      if (text !== null) return text;
    }
    return null;
  } catch {
    return undefined;
  }
}

export function toOpResult(row: OutboxRow | undefined): OpResult | null {
  if (!row) return null;
  let result: unknown;
  if (row.resultJson) {
    try {
      result = JSON.parse(row.resultJson);
    } catch {
      result = undefined;
    }
  }
  return {
    state: row.state,
    ...(result !== undefined ? { result } : {}),
    ...(row.error ? { error: row.error } : {}),
  };
}

/** Reviews that count: non-bot authors, no op markers, trusted (lookup failures are untrusted). */
async function trustedReviews(
  forges: ForgePair,
  reviews: ForgeReview[],
  bots: string[],
  markUnavailable: (method: string) => void,
): Promise<ForgeReview[]> {
  const candidates = reviews.filter((r) => !loginIn(r.author, bots) && !r.body.includes('jm:op:'));
  const trust = new Map<string, boolean>();
  for (const author of new Set(candidates.map((r) => r.author))) {
    try {
      trust.set(author, await forges.author.isTrusted(author));
    } catch {
      trust.set(author, false);
      markUnavailable('isTrusted');
    }
  }
  return candidates.filter((r) => trust.get(r.author) === true);
}

/** Each author's latest decisive review (COMMENTED reviews neither set nor clear a block). */
function latestDecisive(reviews: ForgeReview[]): ForgeReview[] {
  const latest = new Map<string, ForgeReview>();
  for (const r of reviews) {
    if (r.state === 'COMMENTED') continue;
    const prev = latest.get(r.author);
    if (!prev || Date.parse(r.submittedAt) >= Date.parse(prev.submittedAt)) latest.set(r.author, r);
  }
  return [...latest.values()];
}

/** The newest review's submittedAt (ISO strings sort by time); null when there is none. */
export const newestReviewAt = (reviews: ForgeReview[]): string | null =>
  reviews.reduce<string | null>(
    (max, r) => (max === null || r.submittedAt > max ? r.submittedAt : max),
    null,
  );

/**
 * Whether someone may let this head's gate changes through: among trusted reviewers' latest
 * decisive reviews (a later change request or a dismissal cancels an approval), an APPROVED on
 * exactly `headSha` by a non-bot with maintain/admin, or listed in `zone.overrideApprovers`.
 */
async function maintainerApprovedHead(
  forges: ForgePair,
  zone: DropZoneConfig,
  latest: ForgeReview[],
  headSha: string,
  bots: string[],
  unavailable: (method: string) => void,
): Promise<boolean> {
  const listed = new Set(zone.overrideApprovers.map((l) => l.toLowerCase()));
  const botSet = new Set(bots.map((b) => b.toLowerCase()));
  for (const r of latest) {
    const login = r.author.toLowerCase();
    if (r.state !== 'APPROVED' || r.commitId !== headSha) continue;
    if (botSet.has(login) || login.endsWith('[bot]')) continue;
    if (listed.has(login)) return true;
    try {
      if (await forges.author.isMaintainer(r.author)) return true;
    } catch {
      unavailable('isMaintainer');
    }
  }
  return false;
}

/** Every path a PR's file list touches: each file's path, and a rename's previous path. */
const prTouches = (files: PullFiles['files']): string[] =>
  files.flatMap((f) => (f.previousPath ? [f.path, f.previousPath] : [f.path]));

const isPackageJson = (p: string): boolean => p === 'package.json' || p.endsWith('/package.json');

/**
 * Answered reads (404s included) by `sha:path`, per forge. Callers pass commit SHAs only, whose
 * contents never change. Least recently used entries go first past either bound.
 */
const FILE_CACHE_ENTRIES = 256;
const FILE_CACHE_BYTES = 64 * 1024 * 1024;
const fileCaches = new WeakMap<object, { files: Map<string, string | null>; bytes: number }>();

function cached(forge: object, key: string): { hit: boolean; text: string | null } {
  const c = fileCaches.get(forge);
  if (!c?.files.has(key)) return { hit: false, text: null };
  const text = c.files.get(key) ?? null;
  c.files.delete(key);
  c.files.set(key, text);
  return { hit: true, text };
}

function remember(forge: object, key: string, text: string | null): void {
  let c = fileCaches.get(forge);
  if (!c) {
    c = { files: new Map(), bytes: 0 };
    fileCaches.set(forge, c);
  }
  const size = (t: string | null | undefined) => t?.length ?? 0;
  if (size(text) > FILE_CACHE_BYTES) return;
  c.files.set(key, text);
  c.bytes += size(text);
  for (const [k, v] of c.files) {
    if (c.files.size <= FILE_CACHE_ENTRIES && c.bytes <= FILE_CACHE_BYTES) break;
    c.files.delete(k);
    c.bytes -= size(v);
  }
}

/** Entry names of a directory at `sha` (null when missing); undefined when the read failed. */
async function listDir(
  forges: ForgePair,
  sha: string,
  path: string,
  unavailable: (method: string, err?: unknown) => void,
): Promise<string[] | null | undefined> {
  try {
    return await forges.author.listDir(sha, path);
  } catch (err) {
    unavailable('listDir', err);
    return undefined;
  }
}

/** A 404 is `text: null`; a thrown read is the forge being unavailable (the pass waits). */
async function readFile(
  forges: ForgePair,
  sha: string,
  path: string,
  unavailable: (method: string, err?: unknown) => void,
): Promise<{ ok: true; text: string | null } | { ok: false }> {
  const key = `${sha}:${path}`;
  const hit = cached(forges.author, key);
  if (hit.hit) return { ok: true, text: hit.text };
  try {
    const text = await forges.author.getFileAt(sha, path);
    remember(forges.author, key, text);
    return { ok: true, text };
  } catch (err) {
    unavailable('getFileAt', err);
    return { ok: false };
  }
}

async function gateChanges(
  forges: ForgePair,
  zone: DropZoneConfig,
  files: PullFiles['files'],
  mergeBaseSha: string,
  headSha: string,
  unavailable: (method: string) => void,
): Promise<GateChanges> {
  const scripts = new Set<string>();
  const tools = new Set<string>();
  const scriptDetails = new Set<string>();
  const toolDetails = new Map<string, string>();
  const detail = (change: string, text: string) => toolDetails.set(change, text);
  const pkgPaths = new Set<string>();
  // Every lockfile in the PR is checked, and each changed package.json's lockfile when its
  // dependencies change; a workspace's packages share one lockfile, checked once.
  const lockPaths = new Set<string>();
  for (const f of files) {
    for (const p of [f.path, f.previousPath]) {
      if (p && isPackageJson(p)) pkgPaths.add(p);
      else if (p && LOCKFILES.includes(basename(p))) lockPaths.add(p);
    }
  }
  for (const path of pkgPaths) {
    const [basePkg, headPkg] = await Promise.all([
      readFile(forges, mergeBaseSha, path, unavailable),
      readFile(forges, headSha, path, unavailable),
    ]);
    if (!basePkg.ok || !headPkg.ok) continue; // marked unavailable: decide waits
    for (const s of gateScriptChanges(zone.gates, basePkg.text, headPkg.text)) scripts.add(s);
    const prefix = path === 'package.json' ? '' : `${path} `;
    for (const d of gateScriptDetails(zone.gates, basePkg.text, headPkg.text, prefix)) {
      scriptDetails.add(d);
    }
    for (const t of gateToolChanges(zone.gates, basePkg.text, headPkg.text, detail)) tools.add(t);
    if (!dependenciesChanged(basePkg.text, headPkg.text)) continue;
    const lock = await findLockfile(forges, headSha, dirname(path), unavailable);
    if (lock === undefined) continue;
    if (lock === null) tools.add('lockfile not found');
    else lockPaths.add(lock);
  }
  for (const path of lockPaths) {
    const pkgPath = join(dirname(path), 'package.json');
    const [baseLock, headLock, basePkg, headPkg] = await Promise.all([
      readFile(forges, mergeBaseSha, path, unavailable),
      readFile(forges, headSha, path, unavailable),
      readFile(forges, mergeBaseSha, pkgPath, unavailable),
      readFile(forges, headSha, pkgPath, unavailable),
    ]);
    if (!baseLock.ok || !headLock.ok || !basePkg.ok || !headPkg.ok) continue;
    // pnpm 10's build blocking is trusted only when the zone opts in (the server can't see which
    // pnpm the image runs); allow-listed builds, base or head, are still reported.
    const blocks =
      zone.trustPnpmBuildBlocking &&
      basename(path) === 'pnpm-lock.yaml' &&
      pnpmBlocksBuilds(headPkg.text);
    let policy: PnpmBuildPolicy = { allowAll: false, allowed: [] };
    if (blocks) {
      const wsPath = join(dirname(path), 'pnpm-workspace.yaml');
      const rcPaths = [...new Set([join(dirname(path), '.npmrc'), '.npmrc'])];
      const reads = await Promise.all(
        [wsPath, ...rcPaths].flatMap((p) => [
          readFile(forges, mergeBaseSha, p, unavailable),
          readFile(forges, headSha, p, unavailable),
        ]),
      );
      if (reads.some((r) => !r.ok)) continue;
      const texts = reads.map((r) => (r.ok ? r.text : null));
      policy = pnpmBuildPolicy([basePkg.text, headPkg.text], texts.slice(0, 2), texts.slice(2));
      // A pnpmfile pnpm may load at the head can allow every build (hooks.updateConfig).
      const roots = [...new Set([dirname(path) === '.' ? '' : dirname(path), ''])];
      const listings = await Promise.all(
        roots.map((r) => listDir(forges, headSha, r, unavailable)),
      );
      if (listings.some((l) => l === undefined)) continue; // marked unavailable: decide waits
      const entries = listings.map((l) => l ?? []);
      if (pnpmfileInPlay(entries, headLock.text)) policy = { ...policy, pnpmfile: true };
    }
    const opts = {
      pnpmBlocksBuilds: blocks,
      allowAllBuilds: policy.allowAll,
      allowedBuilds: policy.allowed,
      pnpmfile: policy.pnpmfile === true,
      gateBins: gateBins(zone.gates, basePkg.text, headPkg.text),
      detail,
    };
    for (const t of lockfileChanges(path, baseLock.text, headLock.text, opts)) tools.add(t);
  }
  return {
    scripts: [...scripts],
    tools: [...tools],
    details: {
      scripts: [...scriptDetails].sort(),
      tools: [...tools].map((t) => toolDetails.get(t) ?? t).sort(),
    },
  };
}

/** sha256 of the sorted full gate change list: what Command's allowance is bound to. */
export function gateDigest(details: { scripts: string[]; tools: string[] }): string {
  const lines = [
    ...details.scripts.map((d) => `script ${d}`),
    ...details.tools.map((d) => `tool ${d}`),
  ].sort();
  return createHash('sha256').update(JSON.stringify(lines)).digest('hex');
}

/** After a gate park: records what it judged (PR, head, merge base, every change in full). */
export function recordGateParkOf(db: Db, s: Snapshot, now: Date): void {
  if (!s.pr?.headSha || !s.compare) return;
  recordGatePark(
    db,
    {
      itemId: s.item.id,
      prNumber: s.pr.number,
      headSha: s.pr.headSha,
      mergeBaseSha: s.compare.mergeBaseSha,
      details: s.gateDetails,
    },
    now,
  );
}

type GateChanges = {
  scripts: string[];
  tools: string[];
  details: { scripts: string[]; tools: string[] };
};

/**
 * The lockfile governing a directory at `ref`: the first lockfile found walking up to the repo
 * root. null when there is none; undefined when a read failed (marked unavailable).
 */
async function findLockfile(
  forges: ForgePair,
  ref: string,
  dir: string,
  unavailable: (method: string, err?: unknown) => void,
): Promise<string | null | undefined> {
  for (let d = dir; ; d = dirname(d)) {
    const here = d === '.' ? '' : d;
    for (const name of LOCKFILES) {
      const path = here ? `${here}/${name}` : name;
      const read = await readFile(forges, ref, path, unavailable);
      if (!read.ok) return undefined;
      if (read.text !== null) return path;
    }
    if (here === '') return null;
  }
}

/**
 * Whether `head` must be judged as made by the forge from `from` (#1037), read only when that
 * decides a carry: the two digests agree on the lenient comparison but not on the strict one. It
 * is forge-made only when the forge reads it as its own merge of `from` with a base recorded
 * `updated` for `from` (`Forge.forgeMadeHead`). No recorded base, or a read that throws, is not.
 */
async function forgeMadeFor(
  db: Db,
  forges: ForgePair,
  itemId: number,
  from: string,
  head: string,
  digests: [ChangeDigest, ChangeDigest],
): Promise<boolean> {
  const [a, b] = digests;
  if (!sameChange(a, b, true) || sameChange(a, b, false)) return false;
  const bases = updatedBasesFrom(db, itemId, from);
  if (bases.length === 0) return false;
  try {
    return await forges.author.forgeMadeHead(head, from, bases);
  } catch {
    return false;
  }
}

/**
 * The facts for carrying the item's newest verdict to `headSha`, read only when it could be
 * carried: no verdict on this head, the newest verdict a non-forced approve on another head, and
 * no request-changes after it or on its head. null otherwise, and when either digest read throws
 * (the head is then reviewed; a failed read never carries and never parks).
 */
async function carryFacts(
  db: Db,
  forges: ForgePair,
  itemId: number,
  base: string,
  headSha: string,
): Promise<CarryFacts | null> {
  const all = verdictsForItem(db, itemId);
  const source = all.at(-1);
  if (!source || source.decision !== 'approve' || source.forced) return null;
  if (source.headSha === headSha || all.some((v) => v.headSha === headSha)) return null;
  const at = all.indexOf(source);
  const requestChangesAfter = all.some(
    (v, i) => v.decision === 'request_changes' && (i > at || v.headSha === source.headSha),
  );
  if (requestChangesAfter) return null;
  try {
    const [digestFrom, digestHead] = await Promise.all([
      forges.author.changeDigest(base, source.headSha),
      forges.author.changeDigest(base, headSha),
    ]);
    const forgeMade = await forgeMadeFor(db, forges, itemId, source.headSha, headSha, [
      digestFrom,
      digestHead,
    ]);
    return {
      fromVerdictId: source.id,
      fromHead: source.headSha,
      fromDecision: source.decision,
      fromForced: source.forced,
      requestChangesAfter,
      digestFrom,
      digestHead,
      forgeMade,
    };
  } catch {
    return null;
  }
}

/**
 * Carries the item's newest gate allowance on another head of the same PR to `to.headSha` when
 * only main was merged in: the same gate changes against the new merge base (gateDigest), and the
 * branch's own change unchanged (`sameChange` against the base, as `carriable`: lenient for a
 * head the forge made, strict for any other, #1037). Records the carried row and returns the
 * head's allowance; undefined, recording nothing, when any condition fails or a digest read throws.
 */
async function carryAllowance(
  db: Db,
  forges: ForgePair,
  itemId: number,
  base: string,
  to: { prNumber: number; headSha: string; mergeBaseSha: string },
  details: { scripts: string[]; tools: string[] },
  now: Date,
): Promise<GateAllowance | undefined> {
  const source = newestGateAllowance(db, itemId, to.prNumber);
  if (!source || source.prNumber !== to.prNumber || source.headSha === to.headSha) return undefined;
  if (source.digest !== gateDigest(details)) return undefined;
  let from: ChangeDigest;
  let head: ChangeDigest;
  try {
    [from, head] = await Promise.all([
      forges.author.changeDigest(base, source.headSha),
      forges.author.changeDigest(base, to.headSha),
    ]);
  } catch {
    return undefined;
  }
  const forgeMade = await forgeMadeFor(db, forges, itemId, source.headSha, to.headSha, [
    from,
    head,
  ]);
  if (!sameChange(from, head, forgeMade)) return undefined;
  carryGateAllowance(db, source, to, now);
  return getGateAllowance(db, itemId, to.prNumber, to.headSha);
}

/**
 * When the item's current run of approvals began (#1007): the earliest approve after its newest
 * request-changes, across all its heads, carried verdicts included. `verdicts` is oldest first.
 * undefined when the newest verdict is no approve.
 */
function approvalRunStart(verdicts: readonly VerdictRow[]): string | undefined {
  let start: string | undefined;
  for (const v of verdicts) {
    if (v.decision !== 'approve') start = undefined;
    else start ??= v.createdAt;
  }
  return start;
}

/**
 * For a head with no verdict yet: the item's newest verdict when it is a non-forced approve on a
 * head the forge brought up to date (`forgeUpdatedFrom`), so the holder keeps the reservation in
 * the pass between its branch update and the carry (or review) of its approval (#1007), and the
 * next item is not updated in that gap. Otherwise undefined.
 */
function updatedFromApproval(db: Db, all: readonly VerdictRow[]): VerdictRow | undefined {
  const newest = all.at(-1);
  if (newest?.decision !== 'approve' || newest.forced) return undefined;
  return forgeUpdatedFrom(db, newest.workItemId, newest.headSha) ? newest : undefined;
}

/**
 * The zone's merge reservation holder, from the database alone: among pr_open items whose newest
 * verdict on their recorded PR head is an approve made no more than `zone.mergeReservationMinutes`
 * ago (carried verdicts included; for a head the forge just brought up to date and with no verdict
 * yet, under `baseSync: on_turn`, the approve on the head it came from, `updatedFromApproval`), the one whose current run of approvals began first
 * (`approvalRunStart`, #1007), ties to the lower item id. A branch update whose approval is carried
 * to the new head so keeps its place. `since` is that run's start. null when
 * there is none, or the zone sets 0. Items in `skip` hold none: a head held by a shared CI failure
 * (#991) cannot merge until it clears, so it keeps no green PR waiting.
 */
export function mergeHolder(
  db: Db,
  zone: DropZoneConfig,
  now: Date,
  skip: ReadonlySet<number> = new Set(),
): MergeReservation | null {
  const minutes = zone.mergeReservationMinutes ?? 0;
  if (minutes <= 0) return null;
  const limit = minutes * 60_000;
  let holder: MergeReservation | null = null;
  for (const item of listWorkItems(db, zone.id, 'pr_open')) {
    if (skip.has(item.id)) continue;
    const pr = getPullRequest(db, item.id);
    if (!pr || pr.state !== 'open') continue;
    const all = verdictsForItem(db, item.id);
    const latest =
      verdictsForHead(db, item.id, pr.headSha).at(-1) ??
      (zone.baseSync === 'always' ? undefined : updatedFromApproval(db, all));
    if (latest?.decision !== 'approve') continue;
    const age = now.getTime() - Date.parse(latest.createdAt);
    if (!(age <= limit)) continue;
    const since = approvalRunStart(all) ?? latest.createdAt;
    // Items come in id order, so a strict comparison leaves a tie with the lower id.
    if (holder === null || Date.parse(since) < Date.parse(holder.since)) {
      holder = { itemId: item.id, issueNumber: item.issueNumber, since };
    }
  }
  return holder;
}

/**
 * The failure annotations of each failed check run of `app`: read only while the checks are in
 * `failure`, and only for check runs read from the checks API (with a `checkRunId`). A failed read
 * gives that check an empty list and never marks the forge unavailable: the heal runs as it would
 * without them. One read per such check run.
 */
async function failedCheckAnnotations(
  forges: ForgePair,
  checks: ChecksFacts,
  app: string,
  onUnread: () => void = () => {},
): Promise<CodeScanning[]> {
  if (checks.state !== 'failure') return [];
  const out: CodeScanning[] = [];
  for (const f of checks.failed) {
    if (f.app !== app || f.checkRunId === undefined) continue;
    let annotations: CheckAnnotation[] = [];
    try {
      annotations = await forges.author.checkAnnotations(f.checkRunId);
    } catch (err) {
      onUnread();
      log(
        `check run ${f.checkRunId} (${f.name}): its annotations could not be read (${(err as { status?: number }).status ?? 'error'}); the heal goes without them`,
      );
    }
    out.push({ check: f.name, annotations });
  }
  return out;
}

/**
 * The failed checks, each failed GitHub Actions check run given its job's runner and page (#990):
 * read only while the checks are in `failure`, one job read per such check run (its job id is its
 * check run id), none for a check that already has them (the PAT fallback's). A failed read
 * leaves that check without them and never marks the forge unavailable: the heal still runs.
 */
async function withRunnerFacts(forges: ForgePair, checks: ChecksFacts): Promise<ChecksFacts> {
  const read = forges.author.actionsJob?.bind(forges.author);
  if (checks.state !== 'failure' || !read) return checks;
  const failed: FailedCheck[] = [];
  for (const f of checks.failed) {
    if (f.app !== ACTIONS_APP || f.checkRunId === undefined || f.runner || f.url) {
      failed.push(f);
      continue;
    }
    try {
      const job = await read(f.checkRunId);
      failed.push({ ...f, ...runnerFactsOf({ labels: job.labels, html_url: job.url }) });
    } catch (err) {
      log(
        `check run ${f.checkRunId} (${f.name}): its job could not be read (${(err as { status?: number }).status ?? 'error'}); the heal goes without its runner`,
      );
      failed.push(f);
    }
  }
  return { ...checks, failed };
}

/**
 * The failure annotations of each failed GitHub Actions check run (#720), less the runner's
 * "Process completed with exit code N." line.
 */
async function ciFailureAnnotations(
  forges: ForgePair,
  checks: ChecksFacts,
  onUnread?: () => void,
): Promise<CodeScanning[]> {
  const read = await failedCheckAnnotations(forges, checks, ACTIONS_APP, onUnread);
  return read.map((c) => ({
    check: c.check,
    annotations: c.annotations.filter((a) => !EXIT_CODE_ONLY.test(a.message)),
  }));
}

/**
 * The code-scanning key of the item's latest succeeded heal whose stored feedback came from `ci`
 * and whose input carries `codeScanning` (#653), read as `lastHealFeedback` reads heal drops. Only
 * heals created at or after the item's latest applied `retry_item` ruling count, so Command's
 * Retry gets one more heal. null when there is none.
 */
export function lastCiHealKey(db: Db, item: Pick<WorkItem, 'id' | 'dropZoneId'>): string[] | null {
  const retry = db
    .prepare(
      `SELECT MAX(r.applied_at) AS appliedAt FROM rulings r JOIN briefings b ON b.id = r.briefing_id
       WHERE r.zone_id = ? AND b.subject = ? AND r.choice_effect = 'retry_item'
         AND r.applied_at IS NOT NULL`,
    )
    .get(item.dropZoneId, `item:${item.id}`) as { appliedAt: string | null } | undefined;
  const rows = db
    .prepare(
      `SELECT input_json AS inputJson FROM drops
       WHERE work_item_id = ? AND role = 'heal' AND state = 'succeeded' AND created_at >= ?
       ORDER BY created_at DESC, rowid DESC`,
    )
    .all(item.id, retry?.appliedAt ?? '') as { inputJson: string | null }[];
  for (const row of rows) {
    let input: { feedback?: Feedback | null; codeScanning?: unknown } | null;
    try {
      input = JSON.parse(row.inputJson ?? 'null') as typeof input;
    } catch {
      continue;
    }
    if (input?.feedback?.source !== 'ci' || !Array.isArray(input.codeScanning)) continue;
    const annotations = (input.codeScanning as { annotations?: unknown }[]).flatMap((c) =>
      Array.isArray(c?.annotations) ? (c.annotations as CheckAnnotation[]) : [],
    );
    return codeScanningKey(
      annotations.filter((a) => typeof a?.title === 'string' && typeof a.path === 'string'),
    );
  }
  return null;
}

/**
 * Assembles everything `decide` reads for one pr_open item. Forge facts are read fresh; failed
 * reads fail closed (see `Snapshot` field docs). Upserts `pull_requests` and maintains
 * `work_items.waiting_since`.
 */
export async function buildSnapshot(
  db: Db,
  forges: ForgePair,
  zone: DropZoneConfig,
  item: WorkItem,
  pass: ZonePass,
  now: Date,
): Promise<Snapshot> {
  let forgeUnavailable: string | null = null;
  let forgeDenied: string | null = null;
  const unavailable = (method: string, err?: unknown) => {
    forgeUnavailable ??= method;
    if ((err as { status?: number } | undefined)?.status === 403) forgeDenied ??= method;
  };
  const base = getDropZoneDefaultBranch(db, zone.id) ?? 'main';
  const prRow = getPullRequest(db, item.id);
  const number = prRow?.number ?? item.prNumber;

  let pr: PullFacts | null = null;
  if (number !== null) {
    try {
      pr = await forges.author.getPull(number);
    } catch {
      pr = null;
    }
  }
  let issueState: Snapshot['issueState'] = null;
  try {
    issueState = await forges.author.getIssueState(item.issueNumber);
  } catch {
    issueState = null;
  }

  const headSha = pr?.headSha ?? null;
  let branchSha: string | null = null;
  try {
    branchSha = await forges.author.branchSha(pr?.headRef ?? agentBranch(item.issueNumber));
  } catch (err) {
    unavailable('branchSha', err);
  }

  let compare: Snapshot['compare'] = null;
  let checks: ChecksFacts = { state: 'none', names: [], failed: [] };
  let reviews: ForgeReview[] = [];
  let files: PullFiles = { files: [], complete: false };
  let codeScanning: Snapshot['codeScanning'] = [];
  let ciAnnotations: Snapshot['ciAnnotations'] = [];
  let ciAnnotationsUnread = false;
  if (pr && headSha) {
    try {
      compare = await forges.author.compare(base, headSha);
    } catch {
      compare = null;
    }
    // Checks matter only when CI is required or branch protection requires named checks; a
    // private repo's checks need a token permission a zone without CI shouldn't have to grant.
    if (zone.ciRequired || pass.requiredChecks.length > 0) {
      try {
        checks = await forges.author.checksFor(headSha);
      } catch (err) {
        unavailable('checksFor', err);
      }
    }
    // The runner of each failed Actions check run (#990), then the annotations of each failed
    // code-scanning check run (#652) and Actions check run (#720).
    checks = await withRunnerFacts(forges, checks);
    codeScanning = await failedCheckAnnotations(forges, checks, CODE_SCANNING_APP);
    ciAnnotations = await ciFailureAnnotations(forges, checks, () => {
      ciAnnotationsUnread = true;
    });
    try {
      reviews = await forges.author.listReviews(pr.number);
    } catch (err) {
      unavailable('listReviews', err);
    }
    try {
      files = await forges.author.listPullFiles(pr.number);
      // What the PR changes, for the scheduler's overlap hold (#291): a list cut short is unknown.
      setWorkItemPrFiles(db, item.id, files.complete ? prTouches(files.files) : null);
    } catch (err) {
      // A failed read leaves the stored list as it was.
      unavailable('listPullFiles', err);
    }
  }

  const trusted = latestDecisive(
    await trustedReviews(forges, reviews, pass.botLogins, unavailable),
  );
  const blocks = trusted.filter((r) => r.state === 'CHANGES_REQUESTED');
  const trustedChangeRequests = blocks
    .filter((r) => r.commitId === headSha)
    .sort((a, b) => a.id - b.id);
  const humanBlockStanding = blocks.some((r) => r.commitId !== headSha);

  const gate =
    compare && headSha
      ? await gateChanges(forges, zone, files.files, compare.mergeBaseSha, headSha, unavailable)
      : { scripts: [], tools: [], details: { scripts: [], tools: [] } };
  const maintainerApproved =
    headSha !== null && (gate.scripts.length > 0 || gate.tools.length > 0)
      ? await maintainerApprovedHead(forges, zone, trusted, headSha, pass.botLogins, unavailable)
      : false;
  // Command's ruling allows one judged diff only: the head read just now, against the same merge
  // base, with exactly the changes its briefing listed. A ruling on an earlier head is carried
  // here first when only main was merged in (carryAllowance).
  let allowance: GateAllowance | undefined;
  if (pr && headSha !== null && compare && (gate.scripts.length > 0 || gate.tools.length > 0)) {
    allowance = getGateAllowance(db, item.id, pr.number, headSha);
    if (allowance === undefined && forgeUnavailable === null) {
      const to = { prNumber: pr.number, headSha, mergeBaseSha: compare.mergeBaseSha };
      allowance = await carryAllowance(db, forges, item.id, base, to, gate.details, now);
    }
  }
  const commandAllowed =
    allowance !== undefined &&
    allowance.mergeBaseSha === compare?.mergeBaseSha &&
    allowance.digest === gateDigest(gate.details);

  if (pr && headSha) {
    upsertPullRequest(
      db,
      {
        workItemId: item.id,
        number: pr.number,
        headRef: pr.headRef,
        headSha,
        state: pr.merged ? 'merged' : pr.state,
      },
      now,
    );
  }
  const headFirstSeenAt = getPullRequest(db, item.id)?.headFirstSeenAt ?? now.toISOString();

  const missing =
    pr === null ||
    issueState === null ||
    compare === null ||
    forgeUnavailable !== null ||
    pass.protectionProblems === null;
  const missingSince = missing ? (item.waitingSince ?? now.toISOString()) : null;
  if (missingSince !== item.waitingSince) setWaitingSince(db, item.id, missingSince);

  const verdictsOnHead = headSha ? verdictsForHead(db, item.id, headSha) : [];
  const latest = verdictsOnHead.at(-1);
  const reviewOp =
    latest && headSha
      ? toOpResult(getOutbox(db, opKeys.review(item.id, headSha, latest.id)))
      : null;
  const mergeRow = headSha ? getOutbox(db, opKeys.merge(item.id, headSha)) : undefined;
  const mergeOp = toOpResult(mergeRow);
  const mergeResendDue = decidedResendDue(db, mergeRow, now);
  // A lost drop its stick may still salvage holds the item like an active one (Ruling 10).
  const activeDrop = holdingDropFor(db, item.id, now) ?? null;
  // Read only where rule 19 could use it: nothing else holds the item and the head has no
  // verdict. Under `baseSync: always` rule 18 brings every behind head up to date first, so only a
  // head that is not behind is read. Under `on_turn` (#1007, #1046) a behind head not yet ready to
  // merge goes on to rule 19, so it is read whether or not it is behind: the digests compare the
  // head's own change against the base (three-dot), which holds for a behind head too.
  const syncedOrOnTurn = zone.baseSync !== 'always' || compare?.behindBy === 0;
  const carry =
    headSha && !activeDrop && !missing && syncedOrOnTurn && verdictsOnHead.length === 0
      ? await carryFacts(db, forges, item.id, base, headSha)
      : null;
  // After the upsert above, so this item's own holding reads the head just seen.
  const holder = mergeHolder(db, zone, now);
  const mergeReservedBy = holder !== null && holder.itemId !== item.id ? holder : null;

  const updateConflict =
    headSha !== null && compare !== null
      ? getBranchUpdate(db, item.id, headSha, compare.baseSha)?.outcome === 'conflict'
      : false;

  return {
    item,
    zone,
    now,
    activeDrop,
    pr,
    issueState,
    branchSha,
    compare,
    checks,
    codeScanning,
    ciAnnotations,
    ...(ciAnnotationsUnread ? { ciAnnotationsUnread } : {}),
    lastCiHealKey: lastCiHealKey(db, item),
    forgeUnavailable,
    forgeDenied,
    requiredChecks: pass.requiredChecks,
    verdictsOnHead,
    reviewOp,
    mergeOp,
    mergeResendDue,
    trustedChangeRequests,
    humanBlockStanding,
    held: pr !== null && isHeld(pr),
    protectedHits: protectedPathHits(files.files, zone.protectedPaths),
    filesComplete: files.complete,
    gateScriptChanges: gate.scripts,
    gateToolChanges: gate.tools,
    maintainerApproved,
    commandAllowed,
    gateDetails: gate.details,
    newestReviewAt: newestReviewAt(reviews),
    protectionProblems: pass.protectionProblems,
    headFirstSeenAt,
    missingSince,
    carry,
    mergeReservedBy,
    updateConflict,
    checkRestart: checkRestartOf(db, item.id, headSha),
    canRestartChecks: canRestartChecks(forges),
  };
}

/** Whether the zone's forge can close and reopen a PR to restart its checks (#1082). */
export const canRestartChecks = (forges: ForgePair): boolean =>
  typeof forges.author.closePull === 'function' && typeof forges.author.reopenPull === 'function';
