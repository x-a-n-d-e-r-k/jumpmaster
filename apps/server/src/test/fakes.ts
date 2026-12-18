import type {
  ActionsJobFacts,
  BranchRulesRead,
  ChangeDigest,
  CheckAnnotation,
  ChecksFacts,
  CompareFacts,
  CompareFile,
  Forge,
  ForgeError,
  ForgeIssue,
  ForgeReview,
  IssueStateReason,
  PullFacts,
  PullFiles,
  ReadProbe,
  RepoAccess,
} from '../forge/github.js';
import {
  digestCompareFiles,
  gitBlobSha,
  type HeadCommit,
  isForgeMerge,
  MAX_CHECK_ANNOTATIONS,
} from '../forge/github.js';

/** A fake's issue: `authorType` defaults to `User`. */
export type FakeIssue = Omit<ForgeIssue, 'authorType'> & { authorType?: string };

const asForgeIssue = (i: FakeIssue, labels: string[], linked: string[] = []): ForgeIssue => ({
  ...i,
  authorType: i.authorType ?? 'User',
  labels: [...labels],
  ...(linked.length > 0 ? { blockedBy: [...(i.blockedBy ?? []), ...linked] } : {}),
});

/** A native "blocked by" link; `repo` defaults to the fake's own, `open` to the blocker's state. */
export type FakeBlockerLink = { issue: number; blocker: number; repo?: string; open?: boolean };

/** The blockers `addBlockedBy`/`listBlockedBy` see for `issue`, as GitHub would list them. */
function linksOf(state: FakeForgeState, issue: number) {
  return state.blockedByLinks
    .filter((l) => l.issue === issue)
    .map((l) => {
      const repo = l.repo ?? state.repo;
      const open =
        l.open ?? (repo === state.repo ? state.issues.get(l.blocker)?.state === 'open' : true);
      return { number: l.blocker, repo, open };
    });
}

/** The open links as sync reads them: `#N`, or `owner/name#N` in another repository. */
const openLinkNames = (state: FakeForgeState, issue: number): string[] =>
  linksOf(state, issue)
    .filter((b) => b.open)
    .map((b) => (b.repo === state.repo ? `#${b.number}` : `${b.repo}#${b.number}`));

export type PullRequestInput = Parameters<Forge['findOrCreatePullRequest']>[0];

export type Identity = 'author' | 'reviewer';

export type FailMode = 'throw' | '5xx' | '5xx-after-success' | { status: number; message?: string };

export interface FakeForge extends Forge {
  /** Makes the next call of `method` fail (queued; one entry per call). */
  failNext(method: keyof Forge, mode: FailMode): void;
  calls: { method: string; identity: Identity; args: unknown[] }[];
}

export type StateReview = ForgeReview & { pr: number };

export type FakeComment = {
  id: number;
  issue: number;
  author: string;
  body: string;
  createdAt: string;
  /** When it was last edited; absent: never (`createdAt`). */
  updatedAt?: string;
  /** GitHub's `user.type`; absent: `User`. */
  authorType?: string;
};

export interface FakeForgeState {
  repo: string;
  defaultBranch: string;
  logins: Record<Identity, string>;
  trusted: string[];
  /** Logins with maintain or admin (default none). */
  maintainers: string[];
  pulls: Map<number, PullFacts>;
  addPull(
    p: Partial<PullFacts> & { headRef: string; headSha: string; author: string; number?: number },
  ): PullFacts;
  reopen(number: number): void;
  close(number: number): void;
  /** A human merge: sets the PR merged without recording anything in `merges`. */
  markMerged(number: number): void;
  /** Force-push: moves the PR head and its branch. */
  setHead(number: number, sha: string): void;
  branches: Map<string, string>;
  deleteBranch(name: string): void;
  /** `issue` holds the content; `updatedAt` is what `findIssueByMarker`'s `since` compares. */
  issues: Map<
    number,
    {
      state: 'open' | 'closed';
      labels: string[];
      issue?: FakeIssue;
      updatedAt?: string;
      /** Set by an `updateIssue` close that names a reason, or by `closeIssue` with one. */
      stateReason?: IssueStateReason;
    }
  >;
  /** Adds an open issue (author type `User` unless given). */
  addIssue(i: Partial<FakeIssue> & { number: number }): void;
  /** Closes the issue, naming why when `reason` is given. */
  closeIssue(n: number, reason?: IssueStateReason): void;
  reopenIssue(n: number): void;
  setLabels(n: number, labels: string[]): void;
  /**
   * Native "blocked by" links, read live: sync sees an issue blocked by each link whose blocker
   * is open, beside any static `blockedBy` on the issue.
   */
  blockedByLinks: FakeBlockerLink[];
  /** `failed` may be left out when a test doesn't care which checks failed: it reads as `[]`. */
  checks: Map<string, Omit<ChecksFacts, 'failed'> & { failed?: ChecksFacts['failed'] }>;
  compares: Map<string, CompareFacts>;
  /** Each check run's annotations by check-run id, as GitHub lists them (all levels, uncapped). */
  annotations: Map<number, CheckAnnotation[]>;
  /** Each Actions job's runner labels and page by job id (#990); `actionsJob` 404s on any other. */
  jobs: Map<number, ActionsJobFacts>;
  /** Commits by SHA: their message and parents (first parent first), walked by `firstParentCommits`. */
  commitGraph: Map<string, { message: string; parents: string[] }>;
  /**
   * Adds a commit on `branch` (its parent the branch tip, plus `mergeOf` as a second parent) and
   * moves the branch to it. Returns its SHA.
   */
  commit(branch: string, message: string, opts?: { sha?: string; mergeOf?: string }): string;
  /**
   * `changeDigest` answers, keyed `base...head`. Absent: digested from `compareFiles` with the
   * real digest, else complete and distinct per head (a head changes something of its own).
   */
  digests: Map<string, Omit<ChangeDigest, 'strict'> & { strict?: string }>;
  /**
   * Head commits as GitHub's `GET …/git/commits/{sha}` reads them, judged by `forgeMadeHead` with
   * the real `isForgeMerge`. Absent: the read 404s (rejects).
   */
  headCommits: Map<string, HeadCommit>;
  /** The compare response's file list for `base...head`, digested as GitHub's would be. */
  compareFiles: Map<string, CompareFile[]>;
  reviews: StateReview[];
  /** Issue comments, oldest first (ids from 1). */
  comments: FakeComment[];
  /** Appends a review (defaults: `pr: 1`, a human author, `APPROVED` on the PR head). */
  review(r?: Partial<StateReview>): StateReview;
  /** File contents, keyed `ref:path` (a branch name or a commit SHA); `putFile` writes both. */
  files: Map<string, string>;
  /** Every commit `putFile` made, oldest first: one file each. */
  commits: { branch: string; path: string; message: string; sha: string; parent: string }[];
  pullFiles: Map<number, PullFiles>;
  rules: Record<Identity, BranchRulesRead>;
  merges: { number: number; sha: string; title: string; message: string }[];
  /** Every branch update GitHub accepted or refused (not a thrown one), in order. */
  branchUpdates: { number: number; expectedHeadSha: string; identity: Identity }[];
  /** `rerunFailedChecks` calls, in order (#420). */
  reruns: { number: number; headSha: string; names: string[]; identity: Identity }[];
  /** PRs whose base does not merge cleanly: `updateBranch` answers `conflict`. */
  updateConflicts: Set<number>;
  /** The head a branch update makes from each old head; absent, `<old>+base`. */
  updatedHeads: Map<string, string>;
  /** Each identity's access to the repository (default: push, not admin, public repo). */
  access: Record<Identity, RepoAccess>;
  /** Label names on the repository (default: none). */
  labels: string[];
  /** Directory listings, keyed `ref:path` (path '' is the root); absent is a missing path. */
  dirs: Map<string, string[]>;
  /** Each identity's read probes (default: every read 200). */
  probes: Record<Identity, ReadProbe[]>;
  /** What `probeAdministration` answers; by default refused (no Administration permission). */
  adminProbe: Record<Identity, ReadProbe>;
}

/** The forge's methods that write; a doctor run must call none of them. */
export const FORGE_WRITES: readonly (keyof Forge)[] = [
  'createIssue',
  'updateIssue',
  'setLabels',
  'createIssueComment',
  'findOrCreatePullRequest',
  'createReview',
  'merge',
  'updateBranch',
  'rerunFailedChecks',
  'createLabel',
  'addBlockedBy',
  'createBranch',
  'putFile',
];

export const READ_PERMISSIONS = [
  'Contents: read',
  'Issues: read',
  'Pull requests: read',
  'Checks: read',
  'Actions: read',
  'Commit statuses: read',
] as const;

export const okProbes = (): ReadProbe[] =>
  READ_PERMISSIONS.map((permission) => ({ permission, status: 200, accepted: null }));

const okAccess = (): RepoAccess => ({
  private: false,
  defaultBranch: 'main',
  permissions: { admin: false, maintain: false, push: true, triage: true, pull: true },
  scopes: null,
  tokenExpiresAt: null,
  ownerType: 'User',
});

const STATE_EPOCH = Date.parse('2026-01-01T00:00:00.000Z');

function forgeError(status: number | undefined, message: string): ForgeError {
  const err: ForgeError = new Error(message);
  if (status !== undefined) err.status = status;
  return err;
}

function mustPull(state: FakeForgeState, number: number): PullFacts {
  const p = state.pulls.get(number);
  if (!p) throw forgeError(404, `no pull ${number}`);
  return p;
}

function mustIssue(state: FakeForgeState, n: number) {
  const i = state.issues.get(n);
  if (!i) throw forgeError(404, `no issue ${n}`);
  return i;
}

function createState(opts: {
  issues: FakeIssue[];
  trusted: string[];
  defaultBranch?: string;
  authorLogin?: string;
  reviewerLogin?: string;
  firstPullNumber?: number;
}): FakeForgeState {
  let nextPull = opts.firstPullNumber ?? 1;
  let nextReview = 1;
  const defaultBranch = opts.defaultBranch ?? 'main';
  const okRules = (): BranchRulesRead => ({
    kind: 'ok',
    rules: {
      requiredApprovals: 1,
      dismissStaleOnPush: true,
      requiredChecks: [],
      unpinnedChecks: [],
      viewerCanBypass: false,
      viewerIsAdmin: false,
    },
  });
  const state: FakeForgeState = {
    repo: 'octo/demo',
    defaultBranch,
    logins: {
      author: opts.authorLogin ?? 'author-bot',
      reviewer: opts.reviewerLogin ?? 'reviewer-bot',
    },
    trusted: [...opts.trusted],
    maintainers: [],
    pulls: new Map(),
    addPull(p) {
      const number = p.number ?? nextPull;
      nextPull = Math.max(nextPull, number + 1);
      const issue = /^agent\/issue-(\d+)$/.exec(p.headRef)?.[1];
      const pull: PullFacts = {
        title: issue ? `Issue ${issue}` : p.headRef,
        state: 'open',
        merged: false,
        headRepo: state.repo,
        baseRef: state.defaultBranch,
        body: '',
        labels: [],
        ...p,
        number,
      };
      state.pulls.set(number, pull);
      state.branches.set(p.headRef, p.headSha);
      return pull;
    },
    reopen(number) {
      mustPull(state, number).state = 'open';
    },
    close(number) {
      mustPull(state, number).state = 'closed';
    },
    markMerged(number) {
      const p = mustPull(state, number);
      p.merged = true;
      p.state = 'closed';
    },
    setHead(number, sha) {
      const p = mustPull(state, number);
      p.headSha = sha;
      state.branches.set(p.headRef, sha);
    },
    branches: new Map(),
    deleteBranch(name) {
      state.branches.delete(name);
      for (const p of state.pulls.values()) {
        if (p.headRef === name && p.state === 'open') p.state = 'closed';
      }
    },
    issues: new Map(
      opts.issues.map((i) => [
        i.number,
        {
          state: 'open',
          labels: [...i.labels],
          // The caller's object, so a test that edits it edits the forge's copy.
          issue: i,
          updatedAt: i.createdAt,
        },
      ]),
    ),
    addIssue(i) {
      const issue: FakeIssue = {
        title: `Issue ${i.number}`,
        body: '',
        author: 'human',
        authorType: 'User',
        labels: [],
        createdAt: new Date(STATE_EPOCH).toISOString(),
        ...i,
      };
      state.issues.set(i.number, {
        state: 'open',
        labels: [...issue.labels],
        issue,
        updatedAt: issue.createdAt,
      });
    },
    closeIssue(n, reason) {
      const e = mustIssue(state, n);
      e.state = 'closed';
      if (reason) e.stateReason = reason;
    },
    reopenIssue(n) {
      const e = mustIssue(state, n);
      e.state = 'open';
      delete e.stateReason;
    },
    setLabels(n, labels) {
      mustIssue(state, n).labels = [...labels];
    },
    blockedByLinks: [],
    checks: new Map(),
    compares: new Map(),
    annotations: new Map(),
    jobs: new Map(),
    commitGraph: new Map(),
    commit(branch, message, o = {}) {
      const sha = o.sha ?? `c${state.commitGraph.size + 1}`.padEnd(40, '0');
      const tip = state.branches.get(branch);
      const parents = [...(tip ? [tip] : []), ...(o.mergeOf ? [o.mergeOf] : [])];
      state.commitGraph.set(sha, { message, parents });
      state.branches.set(branch, sha);
      return sha;
    },
    digests: new Map(),
    headCommits: new Map(),
    compareFiles: new Map(),
    reviews: [],
    comments: [],
    review(r = {}) {
      const pr = r.pr ?? 1;
      const id = r.id ?? nextReview;
      nextReview = Math.max(nextReview, id + 1);
      const rv: StateReview = {
        author: 'human',
        state: 'APPROVED',
        commitId: state.pulls.get(pr)?.headSha ?? '',
        body: '',
        submittedAt: new Date(STATE_EPOCH + id * 1000).toISOString(),
        ...r,
        pr,
        id,
      };
      state.reviews.push(rv);
      return rv;
    },
    files: new Map(),
    commits: [],
    pullFiles: new Map(),
    rules: { author: okRules(), reviewer: okRules() },
    merges: [],
    branchUpdates: [],
    reruns: [],
    updateConflicts: new Set(),
    updatedHeads: new Map(),
    access: { author: okAccess(), reviewer: okAccess() },
    labels: [],
    dirs: new Map(),
    probes: { author: okProbes(), reviewer: okProbes() },
    adminProbe: {
      author: { permission: 'Administration: read', status: 403, accepted: null },
      reviewer: { permission: 'Administration: read', status: 403, accepted: null },
    },
  };
  return state;
}

function forgeFor(
  state: FakeForgeState,
  identity: Identity,
  readyIssues: (label: string) => ForgeIssue[],
): FakeForge {
  const me = () => state.logins[identity];
  const lastLine = (body: string) => body.trimEnd().split('\n').pop() ?? '';
  const impl: Forge = {
    getDefaultBranch: async () => state.defaultBranch,
    listReadyIssues: async (label) => readyIssues(label),
    listOpenIssues: async (label) =>
      [...state.issues.values()].flatMap((e) =>
        e.issue && e.state === 'open' && (label === undefined || e.labels.includes(label))
          ? [asForgeIssue(e.issue, e.labels, openLinkNames(state, e.issue.number))]
          : [],
      ),
    listBlockedBy: async (n) => {
      mustIssue(state, n);
      return { blockers: linksOf(state, n), unreadable: 0 };
    },
    addBlockedBy: async (issue, blocker) => {
      mustIssue(state, issue);
      mustIssue(state, blocker);
      const exists = state.blockedByLinks.some(
        (l) => l.issue === issue && l.blocker === blocker && (l.repo ?? state.repo) === state.repo,
      );
      // GitHub's "already exists" answer is success, as the real forge maps it.
      if (!exists) state.blockedByLinks.push({ issue, blocker });
    },
    getIssue: async (n) => {
      const e = state.issues.get(n);
      if (e)
        return {
          ...(e.issue ? { title: e.issue.title } : {}),
          body: e.issue?.body ?? '',
          state: e.state,
          ...(e.stateReason ? { stateReason: e.stateReason } : {}),
          labels: [...e.labels],
          ...(e.issue ? { author: e.issue.author } : {}),
        };
      // GitHub's issues API answers for a pull request number too, marked as one.
      const p = state.pulls.get(n);
      return p
        ? {
            title: p.title,
            body: p.body,
            state: p.state,
            labels: [...p.labels],
            pullRequest: true,
            author: p.author,
          }
        : null;
    },
    createIssue: async (input) => {
      const number = Math.max(0, ...state.issues.keys(), ...state.pulls.keys()) + 1;
      const at = new Date().toISOString();
      state.issues.set(number, {
        state: 'open',
        labels: [...input.labels],
        issue: {
          number,
          title: input.title,
          body: input.body,
          author: me(),
          authorType: 'User',
          labels: [...input.labels],
          createdAt: at,
        },
        updatedAt: at,
      });
      return { number };
    },
    findIssueByMarker: async (marker, since) => {
      for (const [number, e] of state.issues) {
        if (!e.issue || e.issue.author !== me()) continue;
        if ((e.updatedAt ?? '') < since) continue;
        if (lastLine(e.issue.body) === marker) return { number };
      }
      return null;
    },
    findIssuesByMarker: async (marker, since) =>
      [...state.issues]
        .filter(
          ([, e]) =>
            e.issue?.author === me() &&
            (e.updatedAt ?? '') >= since &&
            lastLine(e.issue.body) === marker,
        )
        .map(([number]) => number)
        .sort((a, b) => a - b)
        .map((number) => ({ number })),
    updateIssue: async (n, patch) => {
      const e = mustIssue(state, n);
      if (e.issue) {
        if (patch.title !== undefined) e.issue.title = patch.title;
        if (patch.body !== undefined) e.issue.body = patch.body;
      }
      if (patch.state) e.state = patch.state;
      // A reopen drops the reason the issue closed for, as GitHub does.
      if (patch.state === 'open') delete e.stateReason;
      if (patch.stateReason) e.stateReason = patch.stateReason;
      e.updatedAt = new Date().toISOString();
    },
    setLabels: async (n, change) => {
      const e = mustIssue(state, n);
      e.labels = [...e.labels.filter((l) => !change.remove.includes(l)), ...change.add].filter(
        (l, i, all) => all.indexOf(l) === i,
      );
    },
    isTrusted: async (login) => state.trusted.includes(login),
    isMaintainer: async (login) => state.maintainers.includes(login),
    viewerLogin: async () => me(),
    findOrCreatePullRequest: async (input) => {
      const open = [...state.pulls.values()].find(
        (p) => p.state === 'open' && p.headRef === input.head && p.headRepo === state.repo,
      );
      if (open) {
        return {
          number: open.number,
          url: `https://example.test/pull/${open.number}`,
          created: false,
        };
      }
      const sha = state.branches.get(input.head);
      const p = state.addPull({
        headRef: input.head,
        headSha: sha ?? '',
        author: me(),
        title: input.title,
        baseRef: input.base,
        body: input.body,
      });
      // M0 callers open PRs for branches the fake never saw pushed: no head, no branch.
      if (sha === undefined) {
        p.headSha = null;
        state.branches.delete(input.head);
      }
      return { number: p.number, url: `https://example.test/pull/${p.number}`, created: true };
    },
    createBranch: async (name, fromSha) => {
      const at = state.branches.get(name);
      // GitHub's "Reference already exists": the real forge reads it back, and only the same SHA
      // is success.
      if (at === fromSha) return;
      if (at !== undefined) throw forgeError(422, `branch ${name} exists on another commit`);
      state.branches.set(name, fromSha);
    },
    putFile: async (o) => {
      const parent = state.branches.get(o.branch);
      if (parent === undefined) throw forgeError(404, `no branch ${o.branch}`);
      const current = state.files.get(`${parent}:${o.path}`);
      const blob = current === undefined ? null : gitBlobSha(current);
      if (blob !== o.expectBlobSha) throw forgeError(409, `${o.path} does not match`);
      const sha = `commit-${state.commits.length + 1}`;
      // The new commit's tree is its parent's with the one file replaced.
      for (const [key, text] of [...state.files]) {
        const at = key.indexOf(':');
        if (key.slice(0, at) === parent) state.files.set(`${sha}${key.slice(at)}`, text);
      }
      state.files.set(`${sha}:${o.path}`, o.content);
      state.files.set(`${o.branch}:${o.path}`, o.content);
      state.branches.set(o.branch, sha);
      for (const p of state.pulls.values())
        if (p.state === 'open' && p.headRef === o.branch) p.headSha = sha;
      state.commits.push({ branch: o.branch, path: o.path, message: o.message, sha, parent });
      return { commitSha: sha };
    },
    getPull: async (n) => {
      const p = state.pulls.get(n);
      return p ? { ...p } : null;
    },
    findOpenPullByHead: async (branch) => {
      const p = [...state.pulls.values()].find(
        (x) => x.state === 'open' && x.headRef === branch && x.headRepo === state.repo,
      );
      return p ? { ...p } : null;
    },
    listOpenAgentPulls: async (prefix) =>
      [...state.pulls.values()]
        .filter(
          (p) => p.state === 'open' && p.headRef.startsWith(prefix) && p.headRepo === state.repo,
        )
        .map((p) => ({ ...p })),
    getIssueState: async (n) => mustIssue(state, n).state,
    getIssueLabels: async (n) => [...mustIssue(state, n).labels],
    branchSha: async (b) => state.branches.get(b) ?? null,
    compare: async (base, head) => ({
      ...(state.compares.get(`${base}...${head}`) ?? {
        aheadBy: 1,
        behindBy: 0,
        baseSha: 'base0',
        mergeBaseSha: 'base0',
      }),
    }),
    firstParentCommits: async (base, head, max) => {
      const walked: { sha: string; message: string }[] = [];
      let cur: string | undefined = head;
      while (cur !== base) {
        const c: { message: string; parents: string[] } | undefined =
          cur === undefined ? undefined : state.commitGraph.get(cur);
        if (!c || cur === undefined || walked.length > state.commitGraph.size)
          return { commits: [], complete: false };
        walked.push({ sha: cur, message: c.message });
        cur = c.parents[0];
      }
      return { commits: walked.reverse().slice(0, Math.max(0, max)), complete: true };
    },
    changeDigest: async (base, head) => {
      const key = `${base}...${head}`;
      const seeded = state.digests.get(key);
      // A seeded digest without a strict one stands for the same diff read both ways.
      if (seeded) return { ...seeded, strict: seeded.strict ?? seeded.digest };
      const files = state.compareFiles.get(key);
      return files
        ? digestCompareFiles(structuredClone(files))
        : { digest: `change of ${head}`, strict: `change of ${head}`, complete: true };
    },
    forgeMadeHead: async (head, from, bases) => {
      const c = state.headCommits.get(head);
      if (!c) throw forgeError(404, `no commit ${head}`);
      return isForgeMerge(structuredClone(c), from, bases);
    },
    listPullFiles: async (n) => {
      const seeded = state.pullFiles.get(n);
      if (seeded) return structuredClone(seeded);
      // A branch `putFile` committed on changes the files it committed.
      const head = state.pulls.get(n)?.headRef;
      const paths = [...new Set(state.commits.filter((c) => c.branch === head).map((c) => c.path))];
      return paths.length > 0
        ? { files: paths.map((path) => ({ path })), complete: true }
        : { files: [{ path: 'src/a.ts' }], complete: true };
    },
    checksFor: async (sha): Promise<ChecksFacts> => {
      const seeded = state.checks.get(sha);
      return seeded
        ? structuredClone({ failed: [], ...seeded })
        : { state: 'none', names: [], failed: [] };
    },
    checkAnnotations: async (id) =>
      structuredClone(
        (state.annotations.get(id) ?? [])
          .filter((a) => a.level === 'failure')
          .slice(0, MAX_CHECK_ANNOTATIONS),
      ),
    actionsJob: async (id) => {
      const job = state.jobs.get(id);
      if (!job) throw forgeError(404, `no job ${id}`);
      return structuredClone(job);
    },
    closePull: async (n) => {
      const p = mustPull(state, n);
      if (p.merged) throw forgeError(422, 'Pull request is merged');
      p.state = 'closed';
    },
    reopenPull: async (n) => {
      const p = mustPull(state, n);
      if (p.merged) throw forgeError(422, 'Pull request is merged');
      p.state = 'open';
    },
    rerunFailedChecks: async (n, headSha, names) => {
      state.reruns.push({ number: n, headSha, names: [...names], identity });
      return { runIds: names.map((_, i) => i + 1), running: false };
    },
    getBranchRules: async () => structuredClone(state.rules[identity]),
    getFileAt: async (ref, path) => state.files.get(`${ref}:${path}`) ?? null,
    listReviews: async (n) => state.reviews.filter((r) => r.pr === n).map(({ pr: _pr, ...r }) => r),
    createReview: async (n, input) => {
      const p = mustPull(state, n);
      if (p.state !== 'open' || p.merged) throw forgeError(422, 'Pull request is closed');
      if (p.headSha !== input.commitId) {
        throw forgeError(422, 'commit_id is not part of the pull request');
      }
      const rv = state.review({
        pr: n,
        author: me(),
        state: input.event === 'APPROVE' ? 'APPROVED' : 'CHANGES_REQUESTED',
        commitId: input.commitId,
        body: input.body,
      });
      return { id: rv.id };
    },
    createIssueComment: async (n, body) => {
      if (!state.issues.has(n) && !state.pulls.has(n)) throw forgeError(404, `no issue ${n}`);
      const id = Math.max(0, ...state.comments.map((c) => c.id)) + 1;
      state.comments.push({
        id,
        issue: n,
        author: me(),
        body,
        createdAt: new Date().toISOString(),
      });
      return { id };
    },
    findIssueCommentByMarker: async (n, marker) => {
      const hit = state.comments.findLast(
        (c) => c.issue === n && c.author === me() && c.body.trimEnd().endsWith(marker),
      );
      return hit ? { id: hit.id } : null;
    },
    listIssueComments: async (n) => {
      if (!state.issues.has(n) && !state.pulls.has(n)) throw forgeError(404, `no issue ${n}`);
      // GitHub lists them oldest first, by creation.
      return state.comments
        .filter((c) => c.issue === n)
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id - b.id)
        .map((c) => ({
          author: c.author,
          authorType: c.authorType ?? 'User',
          createdAt: c.createdAt,
          updatedAt: c.updatedAt ?? c.createdAt,
          body: c.body,
        }));
    },
    findReviewByMarker: async (n, marker) => {
      const hit = state.reviews.find(
        (r) => r.pr === n && r.author === me() && r.body.trimEnd().split('\n').pop() === marker,
      );
      return hit ? { id: hit.id } : null;
    },
    merge: async (n, input) => {
      const p = mustPull(state, n);
      if (p.state !== 'open' || p.merged) throw forgeError(405, 'Pull Request is not mergeable');
      if (p.headSha !== input.sha) {
        throw forgeError(409, 'Head branch was modified. Review and try the merge again.');
      }
      p.merged = true;
      p.state = 'closed';
      state.merges.push({ number: n, sha: input.sha, title: input.title, message: input.message });
      return { merged: true, sha: `merge-${n}` };
    },
    updateBranch: async (n, expectedHeadSha) => {
      const p = mustPull(state, n);
      if (p.state !== 'open' || p.merged) throw forgeError(422, 'Pull request is closed');
      state.branchUpdates.push({ number: n, expectedHeadSha, identity });
      if (p.headSha !== expectedHeadSha) return { kind: 'head_moved' };
      if (state.updateConflicts.has(n)) return { kind: 'conflict' };
      state.setHead(n, state.updatedHeads.get(expectedHeadSha) ?? `${expectedHeadSha}+base`);
      return { kind: 'updated' };
    },
    repoAccess: async () => structuredClone(state.access[identity]),
    listLabels: async () => [...state.labels],
    createLabel: async (name: string) => {
      if (state.labels.some((l) => l.toLowerCase() === name.toLowerCase()))
        return { created: false };
      state.labels.push(name);
      return { created: true };
    },
    ownerType: async () => state.access[identity].ownerType,
    listDir: async (ref, path) => {
      const d = state.dirs.get(`${ref}:${path}`);
      return d ? [...d] : null;
    },
    probeReads: async () => structuredClone(state.probes[identity]),
    probeAdministration: async () => structuredClone(state.adminProbe[identity]),
  };

  const failures = new Map<string, FailMode[]>();
  const calls: FakeForge['calls'] = [];
  const forge = { calls } as FakeForge;
  forge.failNext = (method, mode) => {
    failures.set(method, [...(failures.get(method) ?? []), mode]);
  };
  for (const name of Object.keys(impl) as (keyof Forge)[]) {
    const fn = impl[name] as (...args: unknown[]) => Promise<unknown>;
    (forge as unknown as Record<string, unknown>)[name] = async (...args: unknown[]) => {
      calls.push({ method: name, identity, args });
      const mode = failures.get(name)?.shift();
      if (mode === undefined) return fn(...args);
      if (mode === 'throw') throw forgeError(undefined, `fake network error in ${name}`);
      if (mode === '5xx') throw forgeError(502, `fake 502 in ${name}`);
      if (mode === '5xx-after-success') {
        await fn(...args);
        throw forgeError(502, `fake 502 after ${name} succeeded`);
      }
      throw forgeError(mode.status, mode.message ?? `fake ${mode.status} in ${name}`);
    };
  }
  return forge;
}

/** Author and reviewer identities over one shared in-memory forge. */
export function fakeForgePair(opts: {
  issues: FakeIssue[];
  trusted: string[];
  defaultBranch?: string;
  authorLogin?: string;
  reviewerLogin?: string;
}): { author: FakeForge; reviewer: FakeForge; state: FakeForgeState } {
  const state = createState(opts);
  const ready = (label: string): ForgeIssue[] =>
    [...state.issues.values()].flatMap((s) =>
      s.issue && s.state === 'open' && s.labels.includes(label)
        ? [asForgeIssue(s.issue, s.labels, openLinkNames(state, s.issue.number))]
        : [],
    );
  const author = forgeFor(state, 'author', ready);
  const reviewer = forgeFor(state, 'reviewer', ready);
  return { author, reviewer, state };
}

/**
 * The M0 single-identity fake: `listReadyIssues` returns `opts.issues` as given, PR numbers start
 * at 101, and every `findOrCreatePullRequest` input is recorded in `created`.
 */
export function fakeForge(opts: {
  issues: FakeIssue[];
  trusted: string[];
  defaultBranch?: string;
}): FakeForge & { created: PullRequestInput[]; state: FakeForgeState } {
  const state = createState({ ...opts, firstPullNumber: 101 });
  const created: PullRequestInput[] = [];
  const forge = forgeFor(state, 'author', () => opts.issues.map((i) => asForgeIssue(i, i.labels)));
  const findOrCreate = forge.findOrCreatePullRequest;
  forge.findOrCreatePullRequest = async (input) => {
    created.push(input);
    return findOrCreate(input);
  };
  return Object.assign(forge, { created, state });
}
