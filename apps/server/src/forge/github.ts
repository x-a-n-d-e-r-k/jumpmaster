import { createHash } from 'node:crypto';
import { isOwnerName, isRepoName } from '@jumpmaster/protocol';
import { Octokit } from '@octokit/rest';
import { credentialKey, noteHeaders, noteLimited } from './github-budget.js';
import {
  type ConditionalCache,
  conditionalRequestHook,
  sharedConditionalCache,
} from './github-cache.js';

export type ForgeIssue = {
  number: number;
  title: string;
  body: string;
  author: string;
  /** GitHub's `user.type` (`User`, `Bot`, …); empty when unknown. */
  authorType: string;
  labels: string[];
  createdAt: string;
  /** Open native "blocked by" links (`#N` or `owner/name#N`); empty or absent means startable. */
  blockedBy?: string[];
};

type BlockerNode = { number: number; state: string; repository: { nameWithOwner: string } } | null;
type BlockerEntry = {
  issueDependenciesSummary: { blockedBy: number };
  blockedBy: { nodes: BlockerNode[] | null };
} | null;
type BlockerData = { repository?: Record<string, BlockerEntry> | null };

const BLOCKER_BATCH = 100;

/** An unreadable blocker node yields a partial GraphQL answer; anything else is a real failure. */
function partialBlockerData(err: unknown): BlockerData | null {
  const e = err as { name?: string; errors?: { path?: (string | number)[] }[]; data?: BlockerData };
  if (e?.name !== 'GraphqlResponseError' || !e.data?.repository || !e.errors?.length) return null;
  return e.errors.every((x) => x.path?.includes('blockedBy')) ? e.data : null;
}

/** A missing entry means its blocker list errored (the issue was just listed): fail closed. */
function blockersOf(entry: BlockerEntry, repo: string): string[] {
  if (!entry) return ['unreadable blockers'];
  const open = (entry.blockedBy.nodes ?? []).filter(
    (n): n is NonNullable<BlockerNode> => n !== null && n.state === 'OPEN',
  );
  const named = open.map((n) =>
    n.repository.nameWithOwner.toLowerCase() === repo.toLowerCase()
      ? `#${n.number}`
      : `${n.repository.nameWithOwner}#${n.number}`,
  );
  const hidden = Math.max(0, entry.issueDependenciesSummary.blockedBy - open.length);
  if (hidden > 0) named.push(`${hidden} unreadable blocker${hidden === 1 ? '' : 's'}`);
  return named;
}

/** Git's blob id of a text file's UTF-8 bytes (`git hash-object`), as `PUT contents` names it. */
export function gitBlobSha(text: string): string {
  const bytes = Buffer.from(text, 'utf8');
  return createHash('sha1')
    .update(Buffer.concat([Buffer.from(`blob ${bytes.length}\0`), bytes]))
    .digest('hex');
}

export type ForgeError = Error & { status?: number };

/** One "blocked by" link of an issue: the blocking issue, its repository and whether it's open. */
export type IssueBlocker = { number: number; repo: string; open: boolean };
/** An issue's "blocked by" links; `unreadable` counts open ones the token can't see. */
export type BlockedByList = { blockers: IssueBlocker[]; unreadable: number };

/** GitHub's answer when the link `addBlockedBy` asks for is already there. */
const LINK_EXISTS = /already (exists|been taken|blocked|added)|duplicate/i;

export type PullFacts = {
  number: number;
  title: string;
  state: 'open' | 'closed';
  merged: boolean;
  headSha: string | null;
  headRef: string;
  headRepo: string | null;
  baseRef: string;
  author: string;
  body: string;
  labels: string[];
};

/** A PR with this label takes no agent action, approval or merge until it is removed. */
const HOLD_LABEL = 'jm:hold';

export const isHeld = (pull: Pick<PullFacts, 'labels'>): boolean =>
  pull.labels.some((label) => label.toLowerCase() === HOLD_LABEL);

export type ForgeReview = {
  id: number;
  author: string;
  state: 'APPROVED' | 'CHANGES_REQUESTED' | 'COMMENTED' | 'DISMISSED';
  commitId: string;
  body: string;
  submittedAt: string;
};

export type ChecksState = 'success' | 'pending' | 'failure' | 'none';
/** The operating system a runner's labels name (`runnerOs`). */
export type RunnerOs = 'Linux' | 'macOS' | 'Windows' | 'unknown';

/** The runner a GitHub Actions job ran on (#990): its OS, derived from its labels. */
export type RunnerFacts = { os: RunnerOs; labels: string[] };

/**
 * A failed check run (its conclusion) or commit status (its state, `failure` or `error`).
 * `checkRunId` and `app` (the run's `app.slug`) are set only for check runs read from the checks
 * API: never for commit statuses or the Actions-jobs fallback a PAT forge takes.
 * `runner` and `url` (#990) are the Actions job's runner and page: set by the fallback from the
 * jobs it reads, and by the snapshot from one job read per failed Actions check run. Absent when
 * the check is not an Actions job or its job could not be read.
 */
export type FailedCheck = {
  name: string;
  conclusion: string;
  checkRunId?: number;
  app?: string;
  runner?: RunnerFacts;
  url?: string;
};

/** An Actions job's runner labels and page, as `actionsJob` returns them (#990). */
export type ActionsJobFacts = { labels: string[]; url?: string };

/**
 * The OS a runner's labels name (#990), case-insensitively and in this order: `macos` or
 * `macos-*` is macOS, `windows` or `windows-*` is Windows, `linux` or `ubuntu-*` is Linux;
 * otherwise unknown. Order matters: a set naming both macOS and Linux is macOS.
 */
export function runnerOs(labels: readonly string[]): RunnerOs {
  const lower = labels.map((l) => l.toLowerCase());
  const has = (exact: string, prefix: string) =>
    lower.some((l) => l === exact || l.startsWith(prefix));
  if (has('macos', 'macos-')) return 'macOS';
  if (has('windows', 'windows-')) return 'Windows';
  if (has('linux', 'ubuntu-')) return 'Linux';
  return 'unknown';
}

/** A job's `labels` and `html_url` as runner facts; non-string labels and a missing URL dropped. */
export function runnerFactsOf(job: {
  labels?: unknown;
  html_url?: unknown;
}): Pick<FailedCheck, 'runner' | 'url'> {
  const labels = Array.isArray(job.labels)
    ? job.labels.filter((l): l is string => typeof l === 'string')
    : null;
  return {
    ...(labels ? { runner: { os: runnerOs(labels), labels } } : {}),
    ...(typeof job.html_url === 'string' && job.html_url !== '' ? { url: job.html_url } : {}),
  };
}

/** A check run's annotation, as `checkAnnotations` returns it. */
export type CheckAnnotation = {
  path: string;
  startLine: number;
  level: string;
  title: string;
  message: string;
};

/** The app whose check runs are code scanning's (CodeQL default setup, #652). */
export const CODE_SCANNING_APP = 'github-advanced-security';

/** The app whose check runs are GitHub Actions jobs (#720). */
export const ACTIONS_APP = 'github-actions';

/** The most annotations `checkAnnotations` returns. */
export const MAX_CHECK_ANNOTATIONS = 20;
/**
 * `queued`: check runs that have not started (no runner has picked them up).
 * `failed`: the failed checks, sorted by name, without duplicates; empty unless `state` is
 * `failure`, and empty when the forge can't say which checks failed.
 */
export type ChecksFacts = {
  state: ChecksState;
  names: string[];
  failed: FailedCheck[];
  queued?: string[];
};

export type CompareFacts = {
  aheadBy: number;
  behindBy: number;
  baseSha: string;
  mergeBaseSha: string;
};

/**
 * What a branch changes against its merge base with the base branch (`changeDigest`), two ways
 * (#1037). Both are computed in memory and never stored.
 * - `digest`, the lenient comparison (#1008): each file's `+`/`-` lines and no-newline markers
 *   only. It does not say where a changed line sits, so a line moved into another function digests
 *   the same. Only a head the forge made itself (`Forge.forgeMadeHead`) carries on it.
 * - `strict`: each file's whole patch, hunk boundaries and context lines included, with only the
 *   line numbers of each `@@` header dropped. Any other head carries only on it.
 * Both are '' when `complete` is false: a cut-short file list or a file without a patch proves
 * nothing.
 */
export type ChangeDigest = { digest: string; strict: string; complete: boolean };

/**
 * Whether two change digests show the same change, read in full: on the lenient comparison when
 * `lenient` (a forge-made head), else on the strict one. Empty digests never match.
 */
export function sameChange(from: ChangeDigest, head: ChangeDigest, lenient: boolean): boolean {
  if (!from.complete || !head.complete) return false;
  const [a, b] = lenient ? [from.digest, head.digest] : [from.strict, head.strict];
  return a !== '' && a === b;
}

/** A commit as `forgeMadeHead` judges it: its parents, committer and signature. */
export type HeadCommit = {
  parents: readonly string[];
  committer: { name?: string | null; email?: string | null } | null | undefined;
  verified: boolean;
};

/** The committer GitHub writes on the merge commits it makes and signs itself (web-flow). */
export const GITHUB_COMMITTER = { name: 'GitHub', email: 'noreply@github.com' } as const;

/**
 * Whether `c` is the merge commit GitHub's update-branch makes from `from` (#1037): its parents are
 * exactly `[from, base]` for one of `bases`, GitHub is its committer, and GitHub verified its
 * signature. Parents alone prove nothing: anyone can push a commit with those parents.
 */
export function isForgeMerge(c: HeadCommit, from: string, bases: readonly string[]): boolean {
  return (
    c.parents.length === 2 &&
    c.parents[0] === from &&
    bases.includes(c.parents[1] as string) &&
    c.committer?.name === GITHUB_COMMITTER.name &&
    c.committer?.email === GITHUB_COMMITTER.email &&
    c.verified === true
  );
}

export type PullFiles = { files: { path: string; previousPath?: string }[]; complete: boolean };

/** GitHub's app id for GitHub Actions, as a ruleset's required check names its source. */
export const GITHUB_ACTIONS_APP_ID = 15368;

export type BranchRules = {
  requiredApprovals: number;
  dismissStaleOnPush: boolean;
  requiredChecks: string[];
  unpinnedChecks: string[];
  /** Required checks pinned to an app other than GitHub Actions (absent when none). */
  nonActionsChecks?: string[];
  /** True when any active ruleset's `bypass` entry is `yes`. */
  viewerCanBypass: boolean;
  /**
   * One entry per active ruleset: whether this token's identity can bypass it. `restrictUpdatesOnly`
   * is true when every rule of that ruleset on the branch is `update`. Fakes may omit it.
   */
  bypass?: RulesetBypass[];
  /** True when the forge reads as a GitHub App installation (absent for a token's forge). */
  asApp?: boolean;
  viewerIsAdmin: boolean;
  /** Active rule types the server cannot satisfy with its own merge (merge queue, deployments). */
  unsupportedRules?: string[];
  /** An active ruleset has a pull-request rule (absent in fakes and older callers: unknown). */
  requiresPullRequest?: boolean;
  /** An active pull-request rule requires a code owner's review. */
  requireCodeOwnerReview?: boolean;
  /**
   * GitLab only, absent on GitHub: whether the approval rules could be read. `'unavailable'`
   * means the forge refused the approval-rules read (GitLab Free), so `requiredApprovals` is 0
   * because nothing can be required, not because the rules ask for none.
   */
  approvalRules?: 'read' | 'unavailable';
};

/** What the token's account may do on the repository, as `GET /repos/{repo}` reports it. */
export type RepoAccess = {
  private: boolean;
  defaultBranch: string;
  permissions: { admin: boolean; maintain: boolean; push: boolean; triage: boolean; pull: boolean };
  /** A classic token's scopes (`x-oauth-scopes`); null when GitHub sent none (fine-grained). */
  scopes: string[] | null;
  /** When the token expires, if GitHub said (`github-authentication-token-expiration`). */
  tokenExpiresAt: string | null;
  /** The repository owner's account type (`owner.type`): a person's or an organization's. */
  ownerType: 'User' | 'Organization';
  /**
   * An app forge's installation grant as GitHub names it (`administration: 'write'`, ...), copied
   * from the grant `repoAccess()` already reads, so the doctor can name a forbidden permission
   * (issue #447). Permission names and levels only, never a token. Unset on a PAT forge.
   */
  grantedPermissions?: Record<string, string>;
};

/**
 * One read the server relies on, tried with this token: the HTTP status (null when no answer came)
 * and, on a refusal, the permission GitHub says the endpoint accepts.
 */
export type ReadProbe = {
  permission: string;
  status: number | null;
  accepted: string | null;
  rateLimited?: boolean;
};
/** One active ruleset's bypass reading (spec §4.3). */
export type RulesetBypass = {
  rulesetId: number;
  name: string;
  restrictUpdatesOnly: boolean;
  can: 'yes' | 'no' | 'unknown';
};

/**
 * Whether the viewer can bypass one ruleset. The field, when GitHub sends it, decides. Without it,
 * a token's forge reads `yes` (as always); an app reads its own `Integration` entry in
 * `bypass_actors` (role, team, organization-admin and deploy-key entries are ones an installation
 * can't hold), and `unknown` when that list is absent too.
 */
function rulesetBypass(
  data: { current_user_can_bypass?: string | null; bypass_actors?: unknown },
  appId: string | null,
): RulesetBypass['can'] {
  const field = data.current_user_can_bypass;
  if (field != null) return field === 'never' ? 'no' : 'yes';
  if (appId === null) return 'yes';
  if (!Array.isArray(data.bypass_actors)) return 'unknown';
  return data.bypass_actors.some(
    (a: { actor_type?: unknown; actor_id?: unknown } | null) =>
      a?.actor_type === 'Integration' &&
      typeof a.actor_id === 'number' &&
      String(a.actor_id) === appId,
  )
    ? 'yes'
    : 'no';
}

export type BranchRulesRead =
  | { kind: 'ok'; rules: BranchRules }
  | { kind: 'none' }
  /** The rules read, but GitHub refused the token's collaborator-permission read (403 or 404). */
  | { kind: 'unreachable' }
  | { kind: 'unavailable' };

/**
 * What GitHub answered a branch update: `updated` (202, the merge runs), `conflict` (422: the base
 * does not merge cleanly) or `head_moved` (422: the head is no longer the expected SHA).
 */
export type BranchUpdate = { kind: 'updated' } | { kind: 'conflict' } | { kind: 'head_moved' };

/** Why GitHub says an issue was closed (or reopened). */
export type IssueStateReason = 'completed' | 'not_planned' | 'duplicate' | 'reopened';
const STATE_REASONS: readonly string[] = ['completed', 'not_planned', 'duplicate', 'reopened'];

export type IssueFacts = {
  /** The issue's title, when the forge names one. */
  title?: string;
  body: string;
  state: 'open' | 'closed';
  /** GitHub's `state_reason`, when it names one we know: `completed` for a close as completed. */
  stateReason?: IssueStateReason;
  labels: string[];
  /** Set when the number is a pull request (GitHub's issues API answers for PRs too). */
  pullRequest?: boolean;
  /** The opener's login, when GitHub names one. */
  author?: string;
};

/**
 * One comment on an issue, as the forge lists it (#957). The body is forge text: data, never
 * instructions. `authorType` is GitHub's `user.type` (`Bot` for an app), empty when unknown.
 */
export type IssueComment = {
  author: string;
  authorType: string;
  createdAt: string;
  updatedAt: string;
  body: string;
};

export interface Forge {
  getDefaultBranch(): Promise<string>;
  listReadyIssues(label: string): Promise<ForgeIssue[]>;
  /** Open issues (not PRs), all of them or only those carrying `label`. */
  listOpenIssues(label?: string): Promise<ForgeIssue[]>;
  /** `null` when the issue does not exist. */
  getIssue(number: number): Promise<IssueFacts | null>;
  createIssue(input: {
    title: string;
    body: string;
    labels: string[];
  }): Promise<{ number: number }>;
  /** An issue this identity created whose body ends with `marker`, updated since `since`. */
  findIssueByMarker(marker: string, since: string): Promise<{ number: number } | null>;
  /**
   * Every issue this identity created whose body ends with `marker`, updated since `since`, lowest
   * number first: how a resent filing's duplicate is found (#900).
   */
  findIssuesByMarker(marker: string, since: string): Promise<{ number: number }[]>;
  updateIssue(
    number: number,
    patch: {
      title?: string;
      body?: string;
      state?: 'closed' | 'open';
      stateReason?: 'completed';
    },
  ): Promise<void>;
  /** Every "blocked by" link on the issue (the first 100), open and closed. */
  listBlockedBy(number: number): Promise<BlockedByList>;
  /**
   * A write: marks `issue` blocked by `blocker`, both in this repository (GraphQL `addBlockedBy`).
   * A link that already exists is success.
   */
  addBlockedBy(issue: number, blocker: number): Promise<void>;
  setLabels(number: number, change: { add: string[]; remove: string[] }): Promise<void>;
  /** A write: posts a comment on an issue (or PR). */
  createIssueComment(number: number, body: string): Promise<{ id: number }>;
  /**
   * The newest comment on the issue written by this identity whose body ends with `marker`.
   * Compares only the author and the body's ending: comment text is never read as input.
   */
  findIssueCommentByMarker(number: number, marker: string): Promise<{ id: number } | null>;
  /**
   * Every human comment on the issue, oldest first (#957): GitHub's issue comments, GitLab's
   * non-system issue notes. Who may be listened to is the caller's choice (`issue-comments.ts`).
   */
  listIssueComments(number: number): Promise<IssueComment[]>;
  isTrusted(login: string): Promise<boolean>;
  /** maintain or admin on the repository (write is not enough). */
  isMaintainer(login: string): Promise<boolean>;
  findOrCreatePullRequest(input: {
    head: string;
    base: string;
    title: string;
    body: string;
  }): Promise<{ number: number; url: string; created: boolean }>;
  /**
   * A write (`POST git/refs`): makes branch `name` at `fromSha`. A branch that already exists on
   * `fromSha` is success; one on another commit throws.
   */
  createBranch(name: string, fromSha: string): Promise<void>;
  /**
   * A write (`PUT contents`): commits `content` as `path` on `branch` with `message`, replacing the
   * blob `expectBlobSha` (null: the file is new). A file that is no longer that blob is refused.
   */
  putFile(o: {
    branch: string;
    path: string;
    content: string;
    message: string;
    expectBlobSha: string | null;
  }): Promise<{ commitSha: string }>;
  viewerLogin(): Promise<string>;
  getPull(number: number): Promise<PullFacts | null>;
  findOpenPullByHead(branch: string): Promise<PullFacts | null>;
  listOpenAgentPulls(prefix: string): Promise<PullFacts[]>;
  getIssueState(number: number): Promise<'open' | 'closed'>;
  getIssueLabels(number: number): Promise<string[]>;
  branchSha(branch: string): Promise<string | null>;
  compare(base: string, head: string): Promise<CompareFacts>;
  /**
   * The first-parent commits from `base` (exclusive) to `head` (inclusive), both SHAs, oldest
   * first and at most `max` of them. `complete` is false when the walk from `head` along
   * `parents[0]` does not reach `base` within one compare response (history rewritten, `base`
   * gone, or more than 250 commits between them).
   */
  firstParentCommits(
    base: string,
    head: string,
    max: number,
  ): Promise<{ commits: { sha: string; message: string }[]; complete: boolean }>;
  listPullFiles(number: number): Promise<PullFiles>;
  /**
   * Two sha256 digests over the three-dot comparison `base...head` (merge base to `head`): each
   * changed file, sorted by path, as `path NUL status NUL previousPath-or-empty NUL lines`, records
   * joined with NUL. In `digest` (lenient) `lines` are only the patch's `+`/`-` lines and
   * no-newline markers: hunk headers and context lines are dropped, so equal lenient digests do
   * not prove a changed line sits where it did. In `strict` `lines` are the whole patch, hunk
   * boundaries and context lines included, with only the line numbers of each `@@` header
   * dropped. Neither is stored. See `ChangeDigest`.
   */
  changeDigest(base: string, head: string): Promise<ChangeDigest>;
  /**
   * Whether `head` is the merge commit the forge made when it brought `from` up to date with one of
   * `bases` (the bases recorded `updated` for `from`), and not a head anyone else pushed (#1037).
   * GitHub: `isForgeMerge` over the head's commit (parents, committer, verified signature); a
   * failed read rejects, and callers count that as not forge-made. GitLab: always false, with no
   * request (a rebase head is not proved forge-made).
   */
  forgeMadeHead(head: string, from: string, bases: readonly string[]): Promise<boolean>;
  checksFor(sha: string): Promise<ChecksFacts>;
  /**
   * The `failure`-level annotations of check run `checkRunId` (`GET …/check-runs/{id}/annotations`),
   * in GitHub's order, at most MAX_CHECK_ANNOTATIONS of them. Any error rejects.
   */
  checkAnnotations(checkRunId: number): Promise<CheckAnnotation[]>;
  /**
   * GitHub only (#990): the runner labels and page of Actions job `jobId`
   * (`GET …/actions/jobs/{job_id}`); an Actions check run's id is its job's. Rejects on any error.
   */
  actionsJob?(jobId: number): Promise<ActionsJobFacts>;
  /**
   * GitHub only, writes (#1082): close or reopen pull request `number`
   * (`PATCH …/pulls/{pull_number}` with `state`), so GitHub sends `reopened` and starts the
   * checks it never started. Each rejects unless the answer shows the state asked for.
   */
  closePull?(number: number): Promise<void>;
  reopenPull?(number: number): Promise<void>;
  /**
   * A write (#420): re-runs the failed jobs (`POST …/actions/runs/{run_id}/rerun-failed-jobs`) of
   * each GitHub Actions workflow run on `headSha`, PR `prNumber`'s head, that has a failed job
   * named in `names`; once per run. Returns the runs it re-ran. A matching run whose `status` is not
   * `completed` re-runs none of them (GitHub refuses a run still in progress) and returns
   * `running: true`. A POST refused 403 "already running" (#772) stops the POSTs and returns
   * `running: true` with the runs re-run before it in `runIds` (none when it was the first, #925).
   * Any other refusal (403, 404) or error rejects; runs re-run before it stay re-run.
   */
  rerunFailedChecks(
    prNumber: number,
    headSha: string,
    names: string[],
  ): Promise<{ runIds: number[]; running: boolean }>;
  getBranchRules(branch: string): Promise<BranchRulesRead>;
  /**
   * GitLab only: the project's "Pipelines must succeed" (`only_allow_merge_if_pipeline_succeeds`),
   * read from the project itself, so it holds whether or not a branch is protected (#936). Rejects
   * when the project can't be read. GitHub has no such project setting and leaves it undefined.
   */
  pipelinesMustSucceed?(): Promise<boolean>;
  getFileAt(ref: string, path: string): Promise<string | null>;
  listReviews(number: number): Promise<ForgeReview[]>;
  createReview(
    number: number,
    input: { event: 'APPROVE' | 'REQUEST_CHANGES'; body: string; commitId: string },
  ): Promise<{ id: number }>;
  findReviewByMarker(number: number, marker: string): Promise<{ id: number } | null>;
  merge(
    number: number,
    input: { sha: string; method: 'squash'; title: string; message: string },
  ): Promise<{ merged: boolean; sha?: string }>;
  /**
   * A write to the PR's head branch: GitHub merges the base into it (`PUT …/update-branch`), only
   * while the head is still `expectedHeadSha`. The new head is not returned: a later read sees it.
   * Any answer other than 202 or the two 422s below throws.
   */
  updateBranch(prNumber: number, expectedHeadSha: string): Promise<BranchUpdate>;
  /** Doctor reads (never a write): the token account's access to the repository. */
  repoAccess(): Promise<RepoAccess>;
  /** Every label name on the repository. */
  listLabels(): Promise<string[]>;
  /** A write: creates a label; a name that already exists is `{ created: false }`, not an error. */
  createLabel(name: string, color: string, description: string): Promise<{ created: boolean }>;
  /**
   * The repository owner's account type (`GET /users/<owner>`), which needs no token: the setup
   * wizard asks it before any token exists, when the repository itself may not be readable yet.
   */
  ownerType(): Promise<'User' | 'Organization'>;
  /** Entry names in a directory at `ref`; null when the path is missing or is not a directory. */
  listDir(ref: string, path: string): Promise<string[] | null>;
  /** Tries each read the server relies on (one GET each) and reports the status. */
  probeReads(sha: string): Promise<ReadProbe[]>;
  /**
   * Tries one read only Administration permission allows (`GET …/actions/permissions`): a 403 or
   * 404 says the token lacks Administration, so it can't change the repository's rulesets.
   */
  probeAdministration(): Promise<ReadProbe>;
}

const TRUSTED_ROLES = new Set(['write', 'maintain', 'admin']);
const TRUSTED_PERMISSIONS = new Set(['write', 'admin']);
const MAINTAINER_ROLES = new Set(['maintain', 'admin']);
const MAINTAINER_PERMISSIONS = new Set(['admin']);

const PULLS_FILES_CAP = 3000;
/** GitHub's compare endpoint lists at most this many files: a full list may be cut short. */
const COMPARE_FILES_CAP = 300;

/** One file of GitHub's compare response, as `changeDigest` reads it. */
export type CompareFile = {
  filename: string;
  status: string;
  previous_filename?: string;
  patch?: string;
};

/**
 * A patch's changed lines: its `+` and `-` lines and `\ No newline at end of file` markers, in
 * order and with their prefix. Hunk headers and context lines are dropped, so a base move that only
 * shifts line numbers or edits nearby lines leaves them as they were (#1008).
 */
function changedLines(patch: string): string {
  return patch
    .split('\n')
    .filter((l) => l.startsWith('+') || l.startsWith('-') || l.startsWith('\\'))
    .join('\n');
}

/** A hunk header's line numbers: `@@ -a,b +c,d @@`, the counts optional. */
const HUNK_NUMBERS = /^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/;

/**
 * A patch for the strict comparison (#1037): every line, hunk headers and context included, with
 * only each `@@` header's line numbers dropped (its section text kept). A final newline (GitLab's
 * diffs end with one, GitHub's patches don't) is dropped, so both forges read alike.
 */
function strictLines(patch: string): string {
  const lines = patch.split('\n');
  if (lines.at(-1) === '') lines.pop();
  return lines.map((l) => (l.startsWith('@@') ? l.replace(HUNK_NUMBERS, '@@ @@') : l)).join('\n');
}

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');

/**
 * The digests of a comparison's file list (see `Forge.changeDigest`): each file's path, status,
 * previous path and its changed lines (lenient) or its whole patch less hunk line numbers
 * (strict). Never stored, so they can change without a migration.
 */
export function digestCompareFiles(files: readonly CompareFile[] | undefined): ChangeDigest {
  const incomplete: ChangeDigest = { digest: '', strict: '', complete: false };
  if (files === undefined || files.length >= COMPARE_FILES_CAP) return incomplete;
  const records: { path: string; lenient: string; strict: string }[] = [];
  for (const f of files) {
    if (typeof f.patch !== 'string') return incomplete; // binary, or too large to show
    const fields = [f.filename, f.status, f.previous_filename ?? '', f.patch];
    // A NUL inside a field could move a record boundary: two different lists, one digest.
    if (fields.some((x) => x.includes('\0'))) return incomplete;
    const head = [f.filename, f.status, f.previous_filename ?? ''];
    records.push({
      path: f.filename,
      lenient: [...head, changedLines(f.patch)].join('\0'),
      strict: [...head, strictLines(f.patch)].join('\0'),
    });
  }
  records.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return {
    digest: sha256(records.map((r) => r.lenient).join('\0')),
    strict: sha256(records.map((r) => r.strict).join('\0')),
    complete: true,
  };
}
const FAILED_CONCLUSIONS = new Set([
  'failure',
  'timed_out',
  'cancelled',
  'action_required',
  'startup_failure',
  'stale',
]);
/** Conclusions that say the runner, not the code, failed. `timed_out` is a code failure. */
export const RUNNER_CONCLUSIONS: ReadonlySet<string> = new Set([
  'cancelled',
  'startup_failure',
  'stale',
]);

/**
 * GitHub answers a primary or secondary rate limit with 403 (or 429). That is the forge being busy,
 * not a fact about the repository, so callers must treat it as unavailable.
 */
export function isRateLimited(err: unknown): boolean {
  const status = statusOf(err);
  if (status !== 403 && status !== 429) return false;
  const e = err as { message?: unknown; response?: { headers?: Record<string, unknown> } };
  const headers = e.response?.headers ?? {};
  return (
    status === 429 ||
    String(headers['x-ratelimit-remaining']) === '0' ||
    headers['retry-after'] !== undefined ||
    /rate limit/i.test(String(e.message ?? ''))
  );
}

/**
 * Sorted by name (then conclusion), with repeats of the same name and conclusion dropped, unless
 * they are different check runs or jobs.
 */
function uniqueFailures(failures: FailedCheck[]): FailedCheck[] {
  const seen = new Set<string>();
  const out: FailedCheck[] = [];
  for (const f of failures) {
    // Two jobs of one name (a matrix on two runners) are two failures: their run or page differs.
    const key = JSON.stringify([f.name, f.conclusion, f.checkRunId ?? null, f.url ?? null]);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(f);
  }
  const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  return out.sort((a, b) => cmp(a.name, b.name) || cmp(a.conclusion, b.conclusion));
}

/** Rules under which an API merge by the server can never succeed. */
const UNSUPPORTED_RULES = new Set(['merge_queue', 'required_deployments']);

/** The most commits one compare response lists (GitHub's page size cap). */
const COMPARE_COMMITS_CAP = 250;

/**
 * Walks `parents[0]` from `head` back to `base` over one compare response's commits, skipping
 * every merge's other parents. Returns the walked commits oldest first, at most `max` of them;
 * `complete` is false when the walk leaves the response before reaching `base`.
 */
export function walkFirstParents(
  listed: readonly { sha: string; commit: { message: string }; parents: { sha: string }[] }[],
  base: string,
  head: string,
  max: number,
): { commits: { sha: string; message: string }[]; complete: boolean } {
  const bySha = new Map(listed.map((c) => [c.sha, c]));
  const walked: { sha: string; message: string }[] = [];
  let cur: string | undefined = head;
  while (cur !== base) {
    const c: (typeof listed)[number] | undefined = cur === undefined ? undefined : bySha.get(cur);
    if (!c || walked.length > bySha.size) return { commits: [], complete: false };
    walked.push({ sha: c.sha, message: c.commit.message });
    cur = c.parents[0]?.sha;
  }
  return { commits: walked.reverse().slice(0, Math.max(0, max)), complete: true };
}

function statusOf(err: unknown): number | undefined {
  return (err as ForgeError | null)?.status;
}

type RawPull = {
  number: number;
  title: string;
  state: string;
  merged_at: string | null;
  user: { login: string } | null;
  head: { sha: string | null; ref: string; repo: { full_name: string } | null };
  base: { ref: string };
  body?: string | null;
  labels?: { name: string }[];
};

function toPullFacts(p: RawPull): PullFacts {
  return {
    number: p.number,
    title: p.title,
    state: p.state === 'open' ? 'open' : 'closed',
    merged: p.merged_at != null,
    headSha: p.head.sha ?? null,
    headRef: p.head.ref,
    headRepo: p.head.repo?.full_name ?? null,
    baseRef: p.base.ref,
    author: p.user?.login ?? '',
    body: p.body ?? '',
    labels: (p.labels ?? []).map((l) => l.name),
  };
}

/** The last non-empty line, trimmed of trailing whitespace. */
const lastLine = (body: string): string => body.trimEnd().split('\n').pop() ?? '';

/** `id` and `app` only for runs read from the checks API (not Actions jobs). */
type CheckRunFacts = {
  name: string;
  status: string;
  conclusion: string | null;
  id?: number;
  app?: string;
  runner?: RunnerFacts;
  url?: string;
};

/**
 * Check-run and Actions job statuses that mean no runner has picked the work up. `waiting` and
 * `pending` are holds (environment approval, concurrency), not a missing runner.
 */
const NOT_STARTED = new Set(['queued', 'requested']);

/**
 * `res` with its body read into memory (a read that fails or times out rejects here). Status,
 * status text, headers and url are kept; content-encoding and content-length are dropped, since
 * fetch has already decoded the body they describe.
 */
export async function bufferedResponse(res: Response): Promise<Response> {
  const body = res.body === null ? null : await res.arrayBuffer();
  const headers = new Headers(res.headers);
  headers.delete('content-encoding');
  headers.delete('content-length');
  const copy = new Response(body, { status: res.status, statusText: res.statusText, headers });
  Object.defineProperty(copy, 'url', { value: res.url });
  return copy;
}

/**
 * Where a forge gets its token. `token()` runs before every request, so a provider backed by the
 * server-token cache hands out a re-minted token once the old one nears expiry (spec §4.3).
 * `invalidate`, when present, runs once on a 401 so the next request gets a fresh token.
 */
export interface TokenProvider {
  token(): Promise<string>;
  invalidate?(): void;
}

/** A provider that always returns the same token and has nothing to invalidate. */
export function staticTokenProvider(token: string): TokenProvider {
  return { token: () => Promise.resolve(token) };
}

/**
 * A forge that acts as a GitHub App installation (spec §4.3). An installation token gets 403 from
 * `GET /user`, so its login comes from the slug, and an installation is never a repository admin.
 */
export type AppForgeIdentity = {
  kind: 'app';
  slug: string;
  appId: string;
  /**
   * The installation's grant on the repository (`AppTokenSource.grant`): `GET /repos` reports every
   * permission false for an installation token, so `repoAccess()` reads the permissions from here,
   * and the cached server-use token's expiry (ISO string, or null when none is cached).
   */
  grant?: () => Promise<AppForgeGrant>;
};

/** What `AppForgeIdentity.grant` resolves to. */
export type AppForgeGrant = {
  permissions: Record<string, string>;
  tokenExpiresAt: string | null;
};

/** The fixed rejection of an app forge's `repoAccess()` when it was given no grant to read. */
export const NO_APP_GRANT = "repoAccess needs the GitHub App's installation grant";

/**
 * An installation's permissions as `RepoAccess` flags. The spec gives no mapping (§4.3), so this
 * one is ours: `pull` on any `contents` access, `push` on `contents: write`, `triage` on `issues`
 * or `pull_requests: write`, `admin` on `administration: write`, and `maintain` never (an app has
 * no repository role).
 */
function appPermissions(grant: Record<string, string>): RepoAccess['permissions'] {
  const level = (name: string) => (Object.hasOwn(grant, name) ? grant[name] : undefined);
  return {
    admin: level('administration') === 'write',
    maintain: false,
    push: level('contents') === 'write',
    triage: level('issues') === 'write' || level('pull_requests') === 'write',
    pull: level('contents') === 'read' || level('contents') === 'write',
  };
}

/** A copy of a grant's string-valued entries: names and levels, nothing else. */
function grantedPermissions(grant: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, level] of Object.entries(grant))
    if (typeof level === 'string') out[name] = level;
  return out;
}

/** GitHub's app-slug rule: lowercase letters, digits and hyphens, and not empty. */
const APP_SLUG = /^[a-z0-9-]+$/;

/**
 * The stable identity an app installation's rate-limit budget is keyed by (hashed by
 * `credentialKey`): the app and the repository owner, never a token.
 */
export function appBudgetIdentity(owner: string, appId: string, slug: string): string {
  return `github-app:${appId}:${slug}:${owner}`;
}

export class GitHubForge implements Forge {
  private readonly octokit: Octokit;
  private viewer: Promise<string> | undefined;
  private readonly app: Readonly<{ slug: string; appId: string }> | null;
  private readonly grant: (() => Promise<AppForgeGrant>) | null;
  /**
   * The credential's rate-limit budget key (`forge/github-budget.ts`): the SHA-256 of a token, or
   * of an app installation's identity (its tokens rotate, its budget does not). Never the token.
   */
  readonly budgetKey: string;

  /**
   * `requestTimeoutMs` aborts any request that has not answered in time (the doctor's forges set
   * it, so one stalled connection can't hang a run); absent, requests wait as before.
   * `identity` marks an app installation's forge; absent, the forge is a token's (PAT mode).
   * `budgetIdentity` names the rate-limit budget of a forge with no `identity` whose credential
   * is an app installation's all the same (`appBudgetIdentity`): never a token.
   */
  constructor(
    private readonly owner: string,
    private readonly repo: string,
    token: string | TokenProvider,
    opts: {
      requestTimeoutMs?: number;
      identity?: AppForgeIdentity;
      budgetIdentity?: string;
      /** The conditional-GET cache (issue #994); absent, the process's shared one. */
      conditionalCache?: ConditionalCache;
    } = {},
  ) {
    // A value in the wrong slot (a token as `owner`) would end up in every request path, and
    // Octokit logs request paths. Refuse it here, and never echo it in the error.
    if (!isOwnerName(owner)) throw new Error('GitHubForge: owner is not a valid GitHub owner name');
    if (!isRepoName(repo))
      throw new Error('GitHubForge: repository is not a valid GitHub repository name');
    const id = opts.identity;
    if (id && !(typeof id.slug === 'string' && APP_SLUG.test(id.slug)))
      throw new Error('GitHubForge: the app slug is not a valid GitHub App slug');
    this.app = id ? Object.freeze({ slug: id.slug, appId: id.appId }) : null;
    this.grant = id?.grant ?? null;
    const ms = opts.requestTimeoutMs;
    this.octokit = new Octokit({
      // No token: unauthenticated reads (the wizard's owner-type read before any token exists).
      // A provider passes no `auth`: its token is set per request by the hook below.
      ...(typeof token === 'string' && token ? { auth: token } : {}),
      baseUrl: 'https://api.github.com',
      ...(ms === undefined
        ? {}
        : {
            request: {
              fetch: async (url: string | URL | Request, init: RequestInit = {}) => {
                const timeout = AbortSignal.timeout(ms);
                const signal = init.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
                // Read the body here, under the same deadline: Octokit swallows a failed body
                // read and returns "" as the data, so a body that stalls after the headers
                // would come back as an empty answer instead of an error.
                return bufferedResponse(await fetch(url, { ...init, signal }));
              },
            },
          }),
    });
    // The conditional cache wraps before the provider's hook, so it runs inside it and sees the
    // token that hook sets; a string token is set by Octokit's own auth, innermost of all.
    this.cacheConditionally(token, opts.conditionalCache ?? sharedConditionalCache, id);
    if (typeof token !== 'string') this.authorizeEachRequest(token);
    // An app installation's tokens rotate (every push mints one) but its budget does not: key by
    // the identity whenever one is given, so short-lived forges share one row.
    this.budgetKey = credentialKey(
      id
        ? appBudgetIdentity(owner, id.appId, id.slug)
        : (opts.budgetIdentity ??
            (typeof token === 'string' ? token : `provider:${owner}/${repo}`)),
    );
    this.recordBudget();
  }

  /**
   * Installs the conditional-GET hook (issue #994) in both auth modes. Entries are keyed by a
   * SHA-256 of the credential: the string token, or for a provider the forge's identity plus the
   * token the provider set on this request, so a rotated token never reads another's entries.
   */
  private cacheConditionally(
    token: string | TokenProvider,
    cache: ConditionalCache,
    id: AppForgeIdentity | undefined,
  ): void {
    const where = id
      ? appBudgetIdentity(this.owner, id.appId, id.slug)
      : `provider:${this.owner}/${this.repo}`;
    const keyOf =
      typeof token === 'string'
        ? (() => {
            const key = credentialKey(token ? `token\n${token}` : 'anonymous');
            return () => key;
          })()
        : (headers: Record<string, unknown>) => {
            const auth = headers.authorization;
            return credentialKey(
              `provider\n${where}\n${typeof auth === 'string' ? auth : 'anonymous'}`,
            );
          };
    this.octokit.hook.wrap('request', conditionalRequestHook(cache, keyOf));
  }

  /**
   * Records every response's rate-limit headers, and every rate-limited error, under the
   * credential's budget key: REST and GraphQL alike, in both auth modes (issue #995).
   */
  private recordBudget(): void {
    const key = this.budgetKey;
    this.octokit.hook.wrap('request', async (request, options) => {
      try {
        const res = await request(options);
        noteHeaders(key, res.headers as Record<string, unknown>);
        return res;
      } catch (err) {
        const headers = (err as { response?: { headers?: Record<string, unknown> } } | undefined)
          ?.response?.headers;
        if (!noteLimited(key, err, new Date())) noteHeaders(key, headers);
        throw err;
      }
    });
  }

  /**
   * Reads the provider's token at request time for every request (REST, GraphQL and each page of
   * a paginated list). A 401 invalidates the provider once and rethrows, with no retry.
   */
  private authorizeEachRequest(provider: TokenProvider): void {
    const where = `${this.owner}/${this.repo}`;
    this.octokit.hook.wrap('request', async (request, options) => {
      let value: string;
      try {
        value = await provider.token();
      } catch {
        // The provider's error may quote a token or a PEM: drop it, and keep no `cause`.
        throw new Error(`GitHubForge: could not get a token for ${where}`);
      }
      options.headers = { ...options.headers, authorization: `token ${value}` };
      try {
        return await request(options);
      } catch (err) {
        if ((err as ForgeError | undefined)?.status === 401) provider.invalidate?.();
        throw err;
      }
    });
  }

  async getDefaultBranch(): Promise<string> {
    const { data } = await this.octokit.rest.repos.get({ owner: this.owner, repo: this.repo });
    return data.default_branch;
  }

  async listReadyIssues(label: string): Promise<ForgeIssue[]> {
    return this.listOpenIssues(label);
  }

  async listOpenIssues(label?: string): Promise<ForgeIssue[]> {
    const items = await this.octokit.paginate(this.octokit.rest.issues.listForRepo, {
      owner: this.owner,
      repo: this.repo,
      ...(label !== undefined ? { labels: label } : {}),
      state: 'open',
      per_page: 100,
    });
    const issues: ForgeIssue[] = items
      .filter((i) => !i.pull_request)
      .map((i) => ({
        number: i.number,
        title: i.title,
        body: i.body ?? '',
        author: i.user?.login ?? '',
        authorType: i.user?.type ?? '',
        labels: i.labels.map((l) => (typeof l === 'string' ? l : (l.name ?? ''))),
        createdAt: i.created_at,
      }));
    for (let at = 0; at < issues.length; at += BLOCKER_BATCH) {
      const batch = issues.slice(at, at + BLOCKER_BATCH);
      const data = await this.readBlockers(batch.map((i) => i.number));
      for (const i of batch)
        i.blockedBy = blockersOf(
          data.repository?.[`i${i.number}`] ?? null,
          `${this.owner}/${this.repo}`,
        );
    }
    return issues;
  }

  /** One GraphQL call for up to 100 issues' open "blocked by" links, aliased `i<number>`. */
  private async readBlockers(numbers: number[]): Promise<BlockerData> {
    const fields = numbers
      .map(
        (n) =>
          `i${n}: issue(number: ${n}) { issueDependenciesSummary { blockedBy } blockedBy(first: 100) { nodes { number state repository { nameWithOwner } } } }`,
      )
      .join(' ');
    const query = `query($owner: String!, $repo: String!) { repository(owner: $owner, name: $repo) { ${fields} } }`;
    try {
      return await this.octokit.graphql<BlockerData>(query, { owner: this.owner, repo: this.repo });
    } catch (err) {
      const partial = partialBlockerData(err);
      if (partial) return partial;
      throw err;
    }
  }

  async listBlockedBy(number: number): Promise<BlockedByList> {
    const entry = (await this.readBlockers([number])).repository?.[`i${number}`] ?? null;
    if (!entry) throw new Error(`blockers of #${number} are unreadable`);
    const blockers = (entry.blockedBy.nodes ?? []).flatMap((n) =>
      n === null
        ? []
        : [{ number: n.number, repo: n.repository.nameWithOwner, open: n.state === 'OPEN' }],
    );
    const open = blockers.filter((b) => b.open).length;
    return { blockers, unreadable: Math.max(0, entry.issueDependenciesSummary.blockedBy - open) };
  }

  async addBlockedBy(issue: number, blocker: number): Promise<void> {
    type Ids = { repository?: { issue?: { id: string } | null; blocker?: { id: string } | null } };
    const ids = await this.octokit.graphql<Ids>(
      `query($owner: String!, $repo: String!) { repository(owner: $owner, name: $repo) { issue: issue(number: ${issue}) { id } blocker: issue(number: ${blocker}) { id } } }`,
      { owner: this.owner, repo: this.repo },
    );
    const issueId = ids.repository?.issue?.id;
    const blockingIssueId = ids.repository?.blocker?.id;
    if (!issueId || !blockingIssueId) throw new Error(`no node id for #${issue} or #${blocker}`);
    try {
      await this.octokit.graphql(
        `mutation($issueId: ID!, $blockingIssueId: ID!) { addBlockedBy(input: { issueId: $issueId, blockingIssueId: $blockingIssueId }) { issue { id } } }`,
        { issueId, blockingIssueId },
      );
    } catch (err) {
      const e = err as { errors?: { message?: string }[]; message?: string };
      const messages = e.errors?.map((x) => x.message ?? '') ?? [e.message ?? ''];
      if (messages.length > 0 && messages.every((m) => LINK_EXISTS.test(m))) return;
      throw err;
    }
  }

  async isTrusted(login: string): Promise<boolean> {
    return this.hasRole(login, TRUSTED_ROLES, TRUSTED_PERMISSIONS);
  }

  async isMaintainer(login: string): Promise<boolean> {
    // The legacy `permission` field folds maintain into write, so only admin answers there.
    return this.hasRole(login, MAINTAINER_ROLES, MAINTAINER_PERMISSIONS);
  }

  private async hasRole(
    login: string,
    roles: Set<string>,
    permissions: Set<string>,
  ): Promise<boolean> {
    try {
      const { data } = await this.octokit.rest.repos.getCollaboratorPermissionLevel({
        owner: this.owner,
        repo: this.repo,
        username: login,
      });
      if (data.role_name) return roles.has(data.role_name);
      return permissions.has(data.permission);
    } catch (err) {
      // Only "not a collaborator" is an answer. Anything else (5xx, a 403 secondary rate limit,
      // the network) is unknown and must not quietly drop a maintainer's review: rethrow.
      if ((err as ForgeError).status === 404) return false;
      throw err;
    }
  }

  async findOrCreatePullRequest(input: {
    head: string;
    base: string;
    title: string;
    body: string;
  }): Promise<{ number: number; url: string; created: boolean }> {
    const { data: open } = await this.octokit.rest.pulls.list({
      owner: this.owner,
      repo: this.repo,
      head: `${this.owner}:${input.head}`,
      state: 'open',
    });
    const existing = open[0];
    if (existing) return { number: existing.number, url: existing.html_url, created: false };
    const { data } = await this.octokit.rest.pulls.create({
      owner: this.owner,
      repo: this.repo,
      head: input.head,
      base: input.base,
      title: input.title,
      body: input.body,
    });
    return { number: data.number, url: data.html_url, created: true };
  }

  async createBranch(name: string, fromSha: string): Promise<void> {
    try {
      await this.octokit.rest.git.createRef({
        owner: this.owner,
        repo: this.repo,
        ref: `refs/heads/${name}`,
        sha: fromSha,
      });
    } catch (err) {
      // 422 "Reference already exists": success only when the branch is on the same commit.
      if (statusOf(err) !== 422) throw err;
      const sha = await this.branchSha(name);
      if (sha === fromSha) return;
      throw new Error(`branch ${name} already exists on another commit`);
    }
  }

  async putFile(o: {
    branch: string;
    path: string;
    content: string;
    message: string;
    expectBlobSha: string | null;
  }): Promise<{ commitSha: string }> {
    const { data } = (await this.octokit.request('PUT /repos/{owner}/{repo}/contents/{+path}', {
      owner: this.owner,
      repo: this.repo,
      path: o.path.split('/').map(encodeURIComponent).join('/'),
      message: o.message,
      content: Buffer.from(o.content, 'utf8').toString('base64'),
      branch: o.branch,
      ...(o.expectBlobSha === null ? {} : { sha: o.expectBlobSha }),
    })) as { data: { commit?: { sha?: string } } };
    const commitSha = data.commit?.sha;
    if (!commitSha) throw new Error('the contents write answered without a commit');
    return { commitSha };
  }

  private get slug(): string {
    return `${this.owner}/${this.repo}`;
  }

  /** The app this forge acts as, or null for a token's forge. */
  appIdentity(): { slug: string; appId: string } | null {
    return this.app ? { ...this.app } : null;
  }

  /** An app's login is `<slug>[bot]`, with no request: `GET /user` refuses an installation. */
  viewerLogin(): Promise<string> {
    if (this.app) return Promise.resolve(`${this.app.slug}[bot]`);
    if (!this.viewer) {
      const p = this.octokit.rest.users.getAuthenticated().then(({ data }) => data.login);
      p.catch(() => {
        if (this.viewer === p) this.viewer = undefined;
      });
      this.viewer = p;
    }
    return this.viewer;
  }

  async getPull(number: number): Promise<PullFacts | null> {
    try {
      const { data } = await this.octokit.rest.pulls.get({
        owner: this.owner,
        repo: this.repo,
        pull_number: number,
      });
      return toPullFacts(data);
    } catch (err) {
      if (statusOf(err) === 404) return null;
      throw err;
    }
  }

  async findOpenPullByHead(branch: string): Promise<PullFacts | null> {
    const { data } = await this.octokit.rest.pulls.list({
      owner: this.owner,
      repo: this.repo,
      head: `${this.owner}:${branch}`,
      state: 'open',
    });
    const match = data.find((p) => p.head.repo?.full_name === this.slug);
    return match ? toPullFacts(match) : null;
  }

  async listOpenAgentPulls(prefix: string): Promise<PullFacts[]> {
    const pulls = await this.octokit.paginate(this.octokit.rest.pulls.list, {
      owner: this.owner,
      repo: this.repo,
      state: 'open',
      per_page: 100,
    });
    return pulls
      .filter((p) => p.head.ref.startsWith(prefix) && p.head.repo?.full_name === this.slug)
      .map(toPullFacts);
  }

  async getIssueState(number: number): Promise<'open' | 'closed'> {
    const { data } = await this.octokit.rest.issues.get({
      owner: this.owner,
      repo: this.repo,
      issue_number: number,
    });
    return data.state === 'open' ? 'open' : 'closed';
  }

  async getIssue(number: number): Promise<IssueFacts | null> {
    try {
      const { data } = await this.octokit.rest.issues.get({
        owner: this.owner,
        repo: this.repo,
        issue_number: number,
      });
      return {
        ...(typeof data.title === 'string' ? { title: data.title } : {}),
        body: data.body ?? '',
        state: data.state === 'open' ? 'open' : 'closed',
        ...(typeof data.state_reason === 'string' && STATE_REASONS.includes(data.state_reason)
          ? { stateReason: data.state_reason as IssueStateReason }
          : {}),
        labels: data.labels.map((l) => (typeof l === 'string' ? l : (l.name ?? ''))),
        ...(data.pull_request ? { pullRequest: true } : {}),
        ...(data.user?.login ? { author: data.user.login } : {}),
      };
    } catch (err) {
      if (statusOf(err) === 404) return null;
      throw err;
    }
  }

  async createIssue(input: {
    title: string;
    body: string;
    labels: string[];
  }): Promise<{ number: number }> {
    const { data } = await this.octokit.rest.issues.create({
      owner: this.owner,
      repo: this.repo,
      title: input.title,
      body: input.body,
      labels: input.labels,
    });
    return { number: data.number };
  }

  async createIssueComment(number: number, body: string): Promise<{ id: number }> {
    const { data } = await this.octokit.rest.issues.createComment({
      owner: this.owner,
      repo: this.repo,
      issue_number: number,
      body,
    });
    return { id: data.id };
  }

  async findIssueCommentByMarker(number: number, marker: string): Promise<{ id: number } | null> {
    const me = await this.viewerLogin();
    const comments = await this.octokit.paginate(this.octokit.rest.issues.listComments, {
      owner: this.owner,
      repo: this.repo,
      issue_number: number,
      per_page: 100,
    });
    // GitHub lists issue comments oldest first: the newest match is the last one.
    const hit = comments.findLast(
      (c) => c.user?.login === me && (c.body ?? '').trimEnd().endsWith(marker),
    );
    return hit ? { id: hit.id } : null;
  }

  async listIssueComments(number: number): Promise<IssueComment[]> {
    const comments = await this.octokit.paginate(this.octokit.rest.issues.listComments, {
      owner: this.owner,
      repo: this.repo,
      issue_number: number,
      per_page: 100,
    });
    // GitHub lists issue comments oldest first.
    return comments.map((c) => ({
      author: c.user?.login ?? '',
      authorType: c.user?.type ?? '',
      createdAt: c.created_at,
      updatedAt: c.updated_at,
      body: c.body ?? '',
    }));
  }

  async findIssuesByMarker(marker: string, since: string): Promise<{ number: number }[]> {
    const me = await this.viewerLogin();
    const items = await this.octokit.paginate(this.octokit.rest.issues.listForRepo, {
      owner: this.owner,
      repo: this.repo,
      creator: me,
      state: 'all',
      since,
      per_page: 100,
    });
    return items
      .filter((i) => !i.pull_request && lastLine(i.body ?? '') === marker && i.user?.login === me)
      .map((i) => i.number)
      .sort((a, b) => a - b)
      .map((number) => ({ number }));
  }

  async findIssueByMarker(marker: string, since: string): Promise<{ number: number } | null> {
    const me = await this.viewerLogin();
    const items = await this.octokit.paginate(this.octokit.rest.issues.listForRepo, {
      owner: this.owner,
      repo: this.repo,
      creator: me,
      state: 'all',
      since,
      per_page: 100,
    });
    const hit = items.find(
      (i) => !i.pull_request && lastLine(i.body ?? '') === marker && i.user?.login === me,
    );
    return hit ? { number: hit.number } : null;
  }

  async updateIssue(
    number: number,
    patch: {
      title?: string;
      body?: string;
      state?: 'closed' | 'open';
      stateReason?: 'completed';
    },
  ): Promise<void> {
    const { stateReason, ...rest } = patch;
    await this.octokit.rest.issues.update({
      owner: this.owner,
      repo: this.repo,
      issue_number: number,
      ...rest,
      ...(stateReason ? { state_reason: stateReason } : {}),
    });
  }

  async setLabels(number: number, change: { add: string[]; remove: string[] }): Promise<void> {
    if (change.add.length > 0) {
      await this.octokit.rest.issues.addLabels({
        owner: this.owner,
        repo: this.repo,
        issue_number: number,
        labels: change.add,
      });
    }
    for (const name of change.remove) {
      try {
        await this.octokit.rest.issues.removeLabel({
          owner: this.owner,
          repo: this.repo,
          issue_number: number,
          name,
        });
      } catch (err) {
        if (statusOf(err) !== 404) throw err; // already gone
      }
    }
  }

  async getIssueLabels(number: number): Promise<string[]> {
    const labels = await this.octokit.paginate(this.octokit.rest.issues.listLabelsOnIssue, {
      owner: this.owner,
      repo: this.repo,
      issue_number: number,
      per_page: 100,
    });
    return labels.map((l) => l.name);
  }

  async branchSha(branch: string): Promise<string | null> {
    try {
      const { data } = await this.octokit.rest.repos.getBranch({
        owner: this.owner,
        repo: this.repo,
        branch,
      });
      return data.commit.sha;
    } catch (err) {
      if (statusOf(err) === 404) return null;
      throw err;
    }
  }

  async compare(base: string, head: string): Promise<CompareFacts> {
    const { data } = await this.octokit.rest.repos.compareCommitsWithBasehead({
      owner: this.owner,
      repo: this.repo,
      basehead: `${base}...${head}`,
      per_page: 1,
    });
    return {
      aheadBy: data.ahead_by,
      behindBy: data.behind_by,
      baseSha: data.base_commit.sha,
      mergeBaseSha: data.merge_base_commit.sha,
    };
  }

  async firstParentCommits(
    base: string,
    head: string,
    max: number,
  ): Promise<{ commits: { sha: string; message: string }[]; complete: boolean }> {
    if (base === head) return { commits: [], complete: true };
    let data: {
      commits: { sha: string; commit: { message: string }; parents: { sha: string }[] }[];
    };
    try {
      ({ data } = await this.octokit.rest.repos.compareCommitsWithBasehead({
        owner: this.owner,
        repo: this.repo,
        basehead: `${base}...${head}`,
        per_page: COMPARE_COMMITS_CAP,
      }));
    } catch (err) {
      // The base commit no longer exists (history rewritten and collected): nothing to walk.
      if (statusOf(err) === 404) return { commits: [], complete: false };
      throw err;
    }
    return walkFirstParents(data.commits, base, head, max);
  }

  async changeDigest(base: string, head: string): Promise<ChangeDigest> {
    // Paging asks for one commit; the file list comes whole with page 1 (up to GitHub's cap).
    const { data } = await this.octokit.rest.repos.compareCommitsWithBasehead({
      owner: this.owner,
      repo: this.repo,
      basehead: `${base}...${head}`,
      per_page: 1,
    });
    return digestCompareFiles(data.files);
  }

  async forgeMadeHead(head: string, from: string, bases: readonly string[]): Promise<boolean> {
    if (bases.length === 0) return false;
    const { data } = await this.octokit.rest.git.getCommit({
      owner: this.owner,
      repo: this.repo,
      commit_sha: head,
    });
    return isForgeMerge(
      {
        parents: (data.parents ?? []).map((p) => p.sha),
        committer: data.committer,
        verified: data.verification?.verified === true,
      },
      from,
      bases,
    );
  }

  async listPullFiles(number: number): Promise<PullFiles> {
    const raw = await this.octokit.paginate(this.octokit.rest.pulls.listFiles, {
      owner: this.owner,
      repo: this.repo,
      pull_number: number,
      per_page: 100,
    });
    const files = raw.map((f) =>
      f.previous_filename
        ? { path: f.filename, previousPath: f.previous_filename }
        : { path: f.filename },
    );
    return { files, complete: files.length < PULLS_FILES_CAP };
  }

  async checksFor(sha: string): Promise<ChecksFacts> {
    const runs = await this.checkRunsFor(sha);
    // The combined-status payload is not a plain list, so page it by hand.
    const statuses: { context: string; state: string }[] = [];
    for (let page = 1; ; page++) {
      const { data } = await this.octokit.rest.repos.getCombinedStatusForRef({
        owner: this.owner,
        repo: this.repo,
        ref: sha,
        per_page: 100,
        page,
      });
      statuses.push(...data.statuses);
      if (data.statuses.length < 100) break;
    }
    const names = [...runs.map((r) => r.name), ...statuses.map((s) => s.context)];
    const failures: FailedCheck[] = [];
    let pending = false;
    for (const r of runs) {
      if (r.status !== 'completed') pending = true;
      else if (r.conclusion && FAILED_CONCLUSIONS.has(r.conclusion)) {
        failures.push({
          name: r.name,
          conclusion: r.conclusion,
          ...(r.id !== undefined ? { checkRunId: r.id } : {}),
          ...(r.app !== undefined ? { app: r.app } : {}),
          ...(r.runner !== undefined ? { runner: r.runner } : {}),
          ...(r.url !== undefined ? { url: r.url } : {}),
        });
      }
    }
    for (const s of statuses) {
      if (s.state === 'failure' || s.state === 'error') {
        failures.push({ name: s.context, conclusion: s.state });
      } else if (s.state === 'pending') pending = true;
    }
    const state: ChecksState =
      failures.length > 0
        ? 'failure'
        : pending
          ? 'pending'
          : names.length === 0
            ? 'none'
            : 'success';
    const queued = [
      ...new Set(runs.filter((r) => NOT_STARTED.has(r.status)).map((r) => r.name)),
    ].sort();
    const failed = uniqueFailures(failures);
    return queued.length > 0 ? { state, names, failed, queued } : { state, names, failed };
  }

  /**
   * Check runs on `sha`.
   *
   * PAT forge: GitHub never lets a fine-grained token read check runs (403), but with
   * Actions: read it can list the commit's workflow jobs, which are the same checks under the
   * same names. Checks from other apps are not visible that way.
   *
   * App forge: the installation token is minted with Checks: read, so check runs are read
   * directly and there is no Actions-jobs fallback, which would silently drop other apps'
   * checks. A 403 means the installation's grant is wrong: it rejects with an error naming the
   * repository and the missing permission, carrying no `cause` and nothing of GitHub's answer
   * beyond the status. Any other error rejects as it is.
   */
  private async checkRunsFor(sha: string): Promise<CheckRunFacts[]> {
    try {
      const runs = await this.octokit.paginate(this.octokit.rest.checks.listForRef, {
        owner: this.owner,
        repo: this.repo,
        ref: sha,
        per_page: 100,
      });
      return runs.map((r) => ({
        name: r.name,
        status: r.status,
        conclusion: r.conclusion,
        ...(typeof r.id === 'number' ? { id: r.id } : {}),
        ...(typeof r.app?.slug === 'string' ? { app: r.app.slug } : {}),
      }));
    } catch (e) {
      if ((e as { status?: number }).status !== 403) throw e;
      if (this.app) {
        throw new Error(
          `the GitHub App could not read check runs on ${this.slug} (HTTP 403): its installation needs Checks: read`,
        );
      }
    }
    const workflowRuns = await this.octokit.paginate(
      this.octokit.rest.actions.listWorkflowRunsForRepo,
      { owner: this.owner, repo: this.repo, head_sha: sha, per_page: 100 },
    );
    const jobs: CheckRunFacts[] = [];
    for (const run of workflowRuns) {
      const page = await this.octokit.paginate(this.octokit.rest.actions.listJobsForWorkflowRun, {
        owner: this.owner,
        repo: this.repo,
        run_id: run.id,
        per_page: 100,
      });
      // The fallback's checks carry neither id nor app, but the job's runner and page (#990).
      jobs.push(
        ...page.map((j) => ({
          name: j.name,
          status: j.status,
          conclusion: j.conclusion,
          ...runnerFactsOf(j),
        })),
      );
    }
    return jobs;
  }

  async closePull(number: number): Promise<void> {
    await this.setPullState(number, 'closed');
  }

  async reopenPull(number: number): Promise<void> {
    await this.setPullState(number, 'open');
  }

  private async setPullState(number: number, state: 'open' | 'closed'): Promise<void> {
    const { data } = await this.octokit.rest.pulls.update({
      owner: this.owner,
      repo: this.repo,
      pull_number: number,
      state,
    });
    if (data.state !== state) {
      throw new Error(`pull request #${number} is ${String(data.state)}, not ${state}`);
    }
  }

  async actionsJob(jobId: number): Promise<ActionsJobFacts> {
    const { data } = await this.octokit.rest.actions.getJobForWorkflowRun({
      owner: this.owner,
      repo: this.repo,
      job_id: jobId,
    });
    const facts = runnerFactsOf(data);
    return { labels: facts.runner?.labels ?? [], ...(facts.url ? { url: facts.url } : {}) };
  }

  async checkAnnotations(checkRunId: number): Promise<CheckAnnotation[]> {
    const out: CheckAnnotation[] = [];
    for (let page = 1; out.length < MAX_CHECK_ANNOTATIONS; page++) {
      const { data } = await this.octokit.rest.checks.listAnnotations({
        owner: this.owner,
        repo: this.repo,
        check_run_id: checkRunId,
        per_page: 100,
        page,
      });
      for (const a of data) {
        if (a.annotation_level !== 'failure') continue;
        out.push({
          path: a.path,
          startLine: a.start_line,
          level: a.annotation_level,
          title: a.title ?? '',
          message: a.message ?? '',
        });
        if (out.length >= MAX_CHECK_ANNOTATIONS) break;
      }
      if (data.length < 100) break;
    }
    return out;
  }

  async rerunFailedChecks(
    _prNumber: number,
    headSha: string,
    names: string[],
  ): Promise<{ runIds: number[]; running: boolean }> {
    const wanted = new Set(names);
    const workflowRuns = await this.octokit.paginate(
      this.octokit.rest.actions.listWorkflowRunsForRepo,
      { owner: this.owner, repo: this.repo, head_sha: headSha, per_page: 100 },
    );
    const runIds: number[] = [];
    for (const run of workflowRuns) {
      const jobs = await this.octokit.paginate(this.octokit.rest.actions.listJobsForWorkflowRun, {
        owner: this.owner,
        repo: this.repo,
        run_id: run.id,
        filter: 'latest',
        per_page: 100,
      });
      const failed = jobs.some(
        (j) =>
          wanted.has(j.name) &&
          j.status === 'completed' &&
          j.conclusion !== null &&
          FAILED_CONCLUSIONS.has(j.conclusion),
      );
      if (!failed) continue;
      // Every matching run is checked before the first POST: one still in progress re-runs none.
      if (run.status !== 'completed') return { runIds: [], running: true };
      if (!runIds.includes(run.id)) runIds.push(run.id);
    }
    const rerun: number[] = [];
    for (const id of runIds) {
      try {
        await this.octokit.request(
          'POST /repos/{owner}/{repo}/actions/runs/{run_id}/rerun-failed-jobs',
          {
            owner: this.owner,
            repo: this.repo,
            run_id: id,
          },
        );
      } catch (e) {
        // The run started again between the read and the POST. The runs re-run before it are
        // reported, so the caller records them and never posts them again (#925).
        if (isAlreadyRunning(e)) return { runIds: rerun, running: true };
        throw e;
      }
      rerun.push(id);
    }
    return { runIds: rerun, running: false };
  }

  async getBranchRules(branch: string): Promise<BranchRulesRead> {
    try {
      const rules = await this.octokit.paginate(
        'GET /repos/{owner}/{repo}/rules/branches/{branch}',
        {
          owner: this.owner,
          repo: this.repo,
          branch,
          per_page: 100,
        },
      );
      const ids = [...new Set(rules.map((r) => r.ruleset_id).filter((id) => id != null))];
      const active = new Set<number>();
      const bypass: RulesetBypass[] = [];
      for (const id of ids) {
        const { data } = await this.octokit.request(
          'GET /repos/{owner}/{repo}/rulesets/{ruleset_id}',
          {
            owner: this.owner,
            repo: this.repo,
            ruleset_id: id as number,
            includes_parents: true,
          },
        );
        if (data.enforcement !== 'active') continue;
        active.add(id as number);
        const own = rules.filter((r) => r.ruleset_id === id);
        bypass.push({
          rulesetId: id as number,
          name: String(data.name ?? ''),
          restrictUpdatesOnly: own.length > 0 && own.every((r) => r.type === 'update'),
          can: rulesetBypass(data, this.app?.appId ?? null),
        });
      }
      const viewerCanBypass = bypass.some((b) => b.can === 'yes');
      if (active.size === 0) return { kind: 'none' };

      let requiredApprovals = 0;
      let dismissStaleOnPush = false;
      let requiresPullRequest = false;
      let requireCodeOwnerReview = false;
      const requiredChecks: string[] = [];
      const unpinnedChecks: string[] = [];
      const nonActionsChecks: string[] = [];
      const unsupportedRules: string[] = [];
      for (const rule of rules) {
        if (rule.ruleset_id == null || !active.has(rule.ruleset_id)) continue;
        if (UNSUPPORTED_RULES.has(rule.type) && !unsupportedRules.includes(rule.type)) {
          unsupportedRules.push(rule.type);
        }
        if (rule.type === 'pull_request') {
          const p = rule.parameters as
            | {
                required_approving_review_count?: number;
                dismiss_stale_reviews_on_push?: boolean;
                require_code_owner_review?: boolean;
              }
            | undefined;
          requiresPullRequest = true;
          requiredApprovals = Math.max(requiredApprovals, p?.required_approving_review_count ?? 0);
          if (p?.dismiss_stale_reviews_on_push) dismissStaleOnPush = true;
          if (p?.require_code_owner_review) requireCodeOwnerReview = true;
        } else if (rule.type === 'required_status_checks') {
          const p = rule.parameters as
            | { required_status_checks?: { context: string; integration_id?: number | null }[] }
            | undefined;
          for (const c of p?.required_status_checks ?? []) {
            if (!requiredChecks.includes(c.context)) requiredChecks.push(c.context);
            if (c.integration_id == null && !unpinnedChecks.includes(c.context)) {
              unpinnedChecks.push(c.context);
            } else if (
              c.integration_id != null &&
              c.integration_id !== GITHUB_ACTIONS_APP_ID &&
              !nonActionsChecks.includes(c.context)
            ) {
              nonActionsChecks.push(c.context);
            }
          }
        }
      }
      // A fine-grained token not granted on a public repository reads its rules but is refused
      // here: that is a token without access to the repository, not a branch without a ruleset.
      let viewerIsAdmin: boolean;
      try {
        viewerIsAdmin = await this.viewerIsAdmin();
      } catch (err) {
        const status = statusOf(err);
        if (!isRateLimited(err) && (status === 403 || status === 404))
          return { kind: 'unreachable' };
        throw err;
      }
      return {
        kind: 'ok',
        rules: {
          requiredApprovals,
          dismissStaleOnPush,
          requiredChecks,
          unpinnedChecks,
          viewerCanBypass,
          bypass,
          ...(this.app ? { asApp: true } : {}),
          viewerIsAdmin,
          ...(unsupportedRules.length > 0 ? { unsupportedRules } : {}),
          ...(nonActionsChecks.length > 0 ? { nonActionsChecks } : {}),
          requiresPullRequest,
          requireCodeOwnerReview,
        },
      };
    } catch (err) {
      const status = statusOf(err);
      if (isRateLimited(err)) return { kind: 'unavailable' };
      if (status === 403 || status === 404) return { kind: 'none' };
      if (status !== undefined && status >= 500) return { kind: 'unavailable' };
      throw err;
    }
  }

  private async viewerIsAdmin(): Promise<boolean> {
    // An installation is never a repository admin, and has no collaborator permission to read.
    if (this.app) return false;
    const { data } = await this.octokit.rest.repos.getCollaboratorPermissionLevel({
      owner: this.owner,
      repo: this.repo,
      username: await this.viewerLogin(),
    });
    return (data.role_name ?? data.permission) === 'admin';
  }

  /** The raw media type: the JSON form leaves `content` empty for files over 1 MB. */
  async getFileAt(ref: string, path: string): Promise<string | null> {
    try {
      const { data } = (await this.octokit.request('GET /repos/{owner}/{repo}/contents/{+path}', {
        owner: this.owner,
        repo: this.repo,
        path: path.split('/').map(encodeURIComponent).join('/'),
        ref,
        headers: { accept: 'application/vnd.github.raw' },
      })) as { data: unknown };
      if (typeof data === 'string') return data;
      if (data instanceof ArrayBuffer) return Buffer.from(data).toString('utf8');
      return null; // a directory listing (or anything else that is not one file's bytes)
    } catch (err) {
      if (statusOf(err) === 404) return null;
      throw err;
    }
  }

  async listReviews(number: number): Promise<ForgeReview[]> {
    const reviews = await this.octokit.paginate(this.octokit.rest.pulls.listReviews, {
      owner: this.owner,
      repo: this.repo,
      pull_number: number,
      per_page: 100,
    });
    return reviews
      .filter((r) => r.state !== 'PENDING')
      .map((r) => ({
        id: r.id,
        author: r.user?.login ?? '',
        state: r.state as ForgeReview['state'],
        commitId: r.commit_id ?? '',
        body: r.body ?? '',
        submittedAt: r.submitted_at ?? '',
      }));
  }

  async createReview(
    number: number,
    input: { event: 'APPROVE' | 'REQUEST_CHANGES'; body: string; commitId: string },
  ): Promise<{ id: number }> {
    const { data } = await this.octokit.rest.pulls.createReview({
      owner: this.owner,
      repo: this.repo,
      pull_number: number,
      event: input.event,
      body: input.body,
      commit_id: input.commitId,
    });
    return { id: data.id };
  }

  async findReviewByMarker(number: number, marker: string): Promise<{ id: number } | null> {
    const me = await this.viewerLogin();
    const reviews = await this.listReviews(number);
    const hit = reviews.find(
      (r) => r.author === me && r.body.trimEnd().split('\n').pop() === marker,
    );
    return hit ? { id: hit.id } : null;
  }

  async merge(
    number: number,
    input: { sha: string; method: 'squash'; title: string; message: string },
  ): Promise<{ merged: boolean; sha?: string }> {
    const { data } = await this.octokit.rest.pulls.merge({
      owner: this.owner,
      repo: this.repo,
      pull_number: number,
      sha: input.sha,
      merge_method: input.method,
      commit_title: input.title,
      commit_message: input.message,
    });
    return data.sha ? { merged: data.merged, sha: data.sha } : { merged: data.merged };
  }

  async updateBranch(prNumber: number, expectedHeadSha: string): Promise<BranchUpdate> {
    let status: number;
    try {
      ({ status } = await this.octokit.request(
        'PUT /repos/{owner}/{repo}/pulls/{pull_number}/update-branch',
        {
          owner: this.owner,
          repo: this.repo,
          pull_number: prNumber,
          expected_head_sha: expectedHeadSha,
        },
      ));
    } catch (err) {
      if (statusOf(err) === 422) {
        const message = String(
          (err as { response?: { data?: { message?: unknown } } }).response?.data?.message ?? '',
        );
        if (/merge conflict/i.test(message)) return { kind: 'conflict' };
        if (/expected head sha/i.test(message)) return { kind: 'head_moved' };
      }
      throw err;
    }
    if (status !== 202) {
      throw Object.assign(new Error(`update-branch answered ${status}, not 202`), { status });
    }
    return { kind: 'updated' };
  }

  async repoAccess(): Promise<RepoAccess> {
    if (this.app) return this.appRepoAccess(this.app.slug);
    const { data, headers } = await this.octokit.rest.repos.get({
      owner: this.owner,
      repo: this.repo,
    });
    const p = (data.permissions ?? {}) as Partial<RepoAccess['permissions']>;
    const scopes = headers['x-oauth-scopes'];
    const expiry = headers['github-authentication-token-expiration'];
    const expiresAt = typeof expiry === 'string' ? Date.parse(expiry.replace(' UTC', 'Z')) : NaN;
    return {
      private: data.private === true,
      defaultBranch: data.default_branch,
      permissions: {
        admin: p.admin === true,
        maintain: p.maintain === true,
        push: p.push === true,
        triage: p.triage === true,
        pull: p.pull === true,
      },
      scopes:
        typeof scopes === 'string'
          ? scopes
              .split(',')
              .map((s) => s.trim())
              .filter(Boolean)
          : null,
      tokenExpiresAt: Number.isFinite(expiresAt) ? new Date(expiresAt).toISOString() : null,
      ownerType:
        (data.owner as { type?: string } | undefined)?.type === 'Organization'
          ? 'Organization'
          : 'User',
    };
  }

  /**
   * An app forge's access (spec §4.3): `GET /repos` (under the installation token, so that token is
   * cached before its expiry is read) for the repository's own fields, then the installation's
   * grant for the permissions and expiry. An installation token has no scopes. Without a grant, or
   * when it fails, this rejects: it never reports permissions it did not read. A grant's error may
   * quote a token or GitHub's answer, so it is not passed on, and no `cause` is kept.
   */
  private async appRepoAccess(slug: string): Promise<RepoAccess> {
    const read = this.grant;
    if (!read) throw new Error(NO_APP_GRANT);
    const { data } = await this.octokit.rest.repos.get({ owner: this.owner, repo: this.repo });
    let grant: AppForgeGrant;
    try {
      grant = await read();
    } catch {
      throw new Error(
        `could not read the installation grant of the GitHub App ${slug} on ${this.owner}/${this.repo}`,
      );
    }
    const expiresAt = grant.tokenExpiresAt === null ? NaN : Date.parse(grant.tokenExpiresAt);
    return {
      private: data.private === true,
      defaultBranch: data.default_branch,
      permissions: appPermissions(grant.permissions),
      scopes: null,
      tokenExpiresAt: Number.isFinite(expiresAt) ? new Date(expiresAt).toISOString() : null,
      ownerType:
        (data.owner as { type?: string } | undefined)?.type === 'Organization'
          ? 'Organization'
          : 'User',
      grantedPermissions: grantedPermissions(grant.permissions),
    };
  }

  async ownerType(): Promise<'User' | 'Organization'> {
    const { data } = await this.octokit.rest.users.getByUsername({ username: this.owner });
    return data.type === 'Organization' ? 'Organization' : 'User';
  }

  async createLabel(
    name: string,
    color: string,
    description: string,
  ): Promise<{ created: boolean }> {
    try {
      await this.octokit.rest.issues.createLabel({
        owner: this.owner,
        repo: this.repo,
        name,
        color,
        description,
      });
      return { created: true };
    } catch (e) {
      // GitHub answers 422 already_exists for a name taken (case-insensitively): idempotent.
      const errors = (e as { response?: { data?: { errors?: { code?: string }[] } } }).response
        ?.data?.errors;
      if (
        (e as { status?: number }).status === 422 &&
        errors?.some((x) => x.code === 'already_exists')
      )
        return { created: false };
      throw e;
    }
  }

  async listLabels(): Promise<string[]> {
    const labels = await this.octokit.paginate(this.octokit.rest.issues.listLabelsForRepo, {
      owner: this.owner,
      repo: this.repo,
      per_page: 100,
    });
    return labels.map((l) => l.name);
  }

  async listDir(ref: string, path: string): Promise<string[] | null> {
    try {
      const { data } = (await this.octokit.request('GET /repos/{owner}/{repo}/contents/{+path}', {
        owner: this.owner,
        repo: this.repo,
        path: path.split('/').map(encodeURIComponent).join('/'),
        ref,
      })) as { data: unknown };
      if (!Array.isArray(data)) return null; // a file, symlink or submodule
      return data.map((e) => String((e as { name?: unknown }).name ?? ''));
    } catch (err) {
      if (statusOf(err) === 404) return null;
      throw err;
    }
  }

  async probeAdministration(): Promise<ReadProbe> {
    const permission = 'Administration: read';
    try {
      const res = await this.octokit.request('GET /repos/{owner}/{repo}/actions/permissions', {
        owner: this.owner,
        repo: this.repo,
      });
      return { permission, status: res.status, accepted: null };
    } catch (err) {
      const response = (err as { response?: { headers?: Record<string, unknown> } }).response;
      const status = response ? (statusOf(err) ?? null) : null;
      const accepted = response?.headers?.['x-accepted-github-permissions'];
      return {
        permission,
        status,
        accepted: typeof accepted === 'string' ? accepted : null,
        ...(status !== null && isRateLimited(err) ? { rateLimited: true } : {}),
      };
    }
  }

  async probeReads(sha: string): Promise<ReadProbe[]> {
    const { owner, repo } = this;
    const sha_ = encodeURIComponent(sha);
    const reads: [string, string, Record<string, string>][] = [
      ['Contents: read', `/repos/${owner}/${repo}/commits`, { per_page: '1' }],
      ['Issues: read', `/repos/${owner}/${repo}/issues`, { per_page: '1', state: 'all' }],
      ['Pull requests: read', `/repos/${owner}/${repo}/pulls`, { per_page: '1', state: 'all' }],
      ['Checks: read', `/repos/${owner}/${repo}/commits/${sha_}/check-runs`, { per_page: '1' }],
      ['Actions: read', `/repos/${owner}/${repo}/actions/runs`, { per_page: '1' }],
      ['Commit statuses: read', `/repos/${owner}/${repo}/commits/${sha_}/status`, {}],
    ];
    const out: ReadProbe[] = [];
    for (const [permission, url, query] of reads) {
      try {
        const res = await this.octokit.request(`GET ${url}`, query);
        out.push({ permission, status: res.status, accepted: null });
      } catch (err) {
        // Octokit reports a request that got no answer as status 500 with no response.
        const response = (err as { response?: { headers?: Record<string, unknown> } }).response;
        const status = response ? (statusOf(err) ?? null) : null;
        const headers = response?.headers;
        const accepted = headers?.['x-accepted-github-permissions'];
        out.push({
          permission,
          status,
          accepted: typeof accepted === 'string' ? accepted : null,
          ...(status !== null && isRateLimited(err) ? { rateLimited: true } : {}),
        });
      }
    }
    return out;
  }
}

/** GitHub's 403 refusing to re-run a workflow run that is still running (#772). */
function isAlreadyRunning(e: unknown): boolean {
  const err = e as { status?: unknown; message?: unknown; response?: { data?: unknown } } | null;
  if (err?.status !== 403) return false;
  const data = err.response?.data as { message?: unknown } | undefined;
  const text = [err.message, data?.message].filter((m) => typeof m === 'string').join(' ');
  return /already running/i.test(text);
}
