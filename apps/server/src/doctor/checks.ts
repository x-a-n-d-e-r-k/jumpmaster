import { lookup } from 'node:dns/promises';
import { realpathSync } from 'node:fs';
import { resolve as resolvePath, sep } from 'node:path';
/**
 * The readiness doctor's server-side checks (spec §8.0). Every check is a read: the database, the
 * config, this process, and GET requests to the forge. None writes anywhere, and none prints a
 * secret: tokens are named by their variable, never shown.
 *
 * A check that cannot run says so and why (`warn` when the cause is passing, such as a rate limit;
 * `fail` when the cause is a setting, such as a refused permission). It is never a `pass`.
 */
import {
  DoctorResultSchema,
  type DropResult,
  hostAllowed,
  isPrivateNetworkAddress,
  normalizeHost,
} from '@jumpmaster/protocol';
import { LEGACY_READY_LABEL } from '../config/ready-label.js';
import type { ConfigStatus } from '../config/source.js';
import {
  allowedHostsOf,
  type Config,
  DEFAULT_READY_LABEL,
  type DropZoneConfig,
  STARTER_WARNING,
  triageGateOn,
} from '../config.js';
import { creditsStopInForce } from '../credits.js';
import { crewDropsToday } from '../crew/schedule.js';
import type { Db } from '../db/open.js';
import {
  ACTIVE_DROP_STATES,
  getDropZoneDefaultBranch,
  getUsageState,
  getZoneMode,
  isKilled,
  listSticks,
  type Stick,
} from '../db/repo.js';
import { FABLE_PLANS } from '../fable.js';
import {
  appCodeownersFindings,
  branchProtectionProblems,
  type CodeownersFindings,
  codeownersFindings,
  countedCodeownersLines,
  MERGE_RULESET,
} from '../flow/guards.js';
import {
  type BranchRulesRead,
  type Forge,
  isRateLimited,
  type ReadProbe,
} from '../forge/github.js';
import { type BudgetRow, budgetSnapshot, hhmmUtc } from '../forge/github-budget.js';
import { GitLabForgeError } from '../forge/gitlab.js';
import { gitlabPushHost } from '../forge/gitlab-host.js';
import {
  InstallationCheckError,
  type InstallationVerifier,
} from '../forge/installation-verifier.js';
import { forgeKind } from '../forge/kind.js';
import type { ScrubSet } from '../forge/scrub-set.js';
import { APP_MANIFEST_PERMISSIONS } from '../github/app-manifest.js';
import { FORBIDDEN, type ZoneGuidance } from '../github/guidance.js';
import { getGoals } from '../goals.js';
import type { MirrorStatus } from '../images/mirror.js';
import { doctorMayLease, missingFor, zoneRequirements } from '../leases.js';
import { CEILING_MISSING, ceilingHosts, missingWords } from '../missing-words.js';
import type { ForgePair } from '../outbox.js';
import { egressFor } from '../payloads.js';
import { DETECT_FILES, detectPreset } from '../presets.js';
import { PROJECT_URL } from '../project.js';
import { checkReach, PUBLIC_URL_NEEDED, publicOrigin, type ReachResult } from '../reach.js';
import { STICK_GONE_MS } from '../stick-gone.js';
import {
  ARCHIVE_DIR,
  archiveDirBytes,
  countDueDrops,
  FAILURE_WINDOW_MS,
  lastArchiveFailure,
} from '../transcripts.js';
import { githubSetupHref } from '../ui/links.js';
import { dispatchGate, gateReason, gateReasonText } from '../usage.js';
import {
  APP_ID_MISMATCH,
  APP_KEY_REJECTED,
  APP_SIGN_FAILED,
  APP_SLUG_MISMATCH,
  type Shadowed,
  type ShadowedAppEntry,
  testAppEntry,
} from '../vault/credentials.js';
import type { GitHubAppEntry } from '../vault/github-app-entries.js';
import { GITLAB_TLS_UNTRUSTED, testGitlabReadEntry } from '../vault/gitlab-pat-entries.js';
import { gitlabProjectTokenEntryName } from '../vault/gitlab-project-token-entries.js';
import type { CredentialProblem } from '../vault/problems.js';
import {
  credentialFor,
  isAppAuthorZone,
  isAppReviewerZone,
  type ResolvedApps,
  type ResolvedGitlabPats,
} from '../vault/resolution.js';
import { KEY_CHANGED, VAULT_KEY_IN_DATA_DIR } from '../vault/vault.js';

/** `info` says something worth knowing that is no fault (an optional setting left unset). */
export type DoctorStatus = 'pass' | 'warn' | 'fail' | 'skip' | 'info';

/** `doc` is an anchor in `docs/runbooks/install.md`. */
export type DoctorCheck = {
  id: string;
  zoneId: string | null;
  status: DoctorStatus;
  summary: string;
  fix?: string;
  doc?: string;
  /** The doctor drop a check reports on, if any. */
  dropId?: string;
  /** The control that fixes a fail or a warn (doctor/actions.ts); `fix` stays for `ctl`. */
  action?: DoctorAction;
  /** The credentials a credential check is about, by name (its fix link follows them). */
  credentials?: string[];
};

/**
 * Where a fail is fixed: `app` a path in this UI (a POST, with `method`, for an action button),
 * `forge` a page on the repository, `docs` the install runbook. `artifact` is a generated file the
 * page offers for download (never a secret).
 */
export type DoctorAction = {
  kind: 'app' | 'forge' | 'docs';
  label: string;
  href: string;
  method?: 'POST';
  body?: Record<string, string>;
  artifact?: { filename: string; text: string };
};

/** Every check id the doctor reports (a test keeps it equal to the ids in this file). */
export const CHECK_IDS = [
  'claude.plan',
  'claude.token-age',
  'chat.service',
  'config.file',
  'config.listen',
  'config.restart',
  'config.secret-files',
  'config.uid',
  'control.kill',
  'credential.install',
  'credential.kind',
  'credential.missing',
  'credential.same',
  'credential.shadowed',
  'forge.admin',
  'forge.author',
  'forge.author-reads',
  'forge.branch-rules',
  'forge.ci',
  'forge.codeowners',
  'forge.labels',
  'forge.private-clone',
  'forge.reviewer',
  'forge.reviewer-reads',
  'install.github-rate-limit',
  'server.image-mirror',
  'server.public-url',
  'stick.capabilities',
  'stick.image-policy',
  'stick.seen',
  'stick.volumes',
  'transcripts.retention',
  'usage.gate',
  'vault.key',
  'zone.crew-cap',
  'zone.doctor-drop',
  'zone.egress',
  'zone.goals',
  'zone.identity',
  'zone.mode',
  'zone.preset',
  'zone.ready-label',
  'zone.services',
] as const;

/** What the doctor knows about the process it runs in. */
export type DoctorEnv = {
  /** `process.getuid()`, or null where there is none. */
  uid: number | null;
  /** Set in the server image (`JM_CONTAINER=1`). */
  inContainer: boolean;
  /** `/proc/self/uid_map`, or null off Linux: anything but the identity map is a user namespace. */
  uidMap: string | null;
  /** Each secret read from a file (`JM_*_FILE`), with its mode (null when it can't be read). */
  /** `mode` is the target's (a link is followed); `link` when the path itself is a symlink. */
  secretFiles?: { variable: string; path: string; mode: number | null; link?: boolean }[];
  /** `JM_VAULT_KEY_FILE`, used when the store does not name the effective key path. */
  vaultKeyFile?: string;
};

export type DoctorDeps = {
  db: Db;
  config: Config;
  now(): Date;
  env: DoctorEnv;
  forges(zoneId: string): ForgePair;
  /** How long one check may take before it is reported as not answering (default 60 s). */
  checkTimeoutMs?: number;
  /**
   * The read forge (`makeReadForgeFor`): the reviewer app's token for an app-reviewer zone, else
   * the read token (`JM_GITHUB_READ_TOKEN`) when one is configured.
   */
  readForge?(zoneId: string): Forge | undefined;
  /** The GitHub App entries as they resolved; absent, every zone is judged as a PAT zone. */
  resolvedApps?(): ResolvedApps;
  /**
   * Each GitLab zone's `gitlab-pat` entries as they resolved (`ConfigStore.resolvedGitlabPats`):
   * `forge.private-clone` judges the token the clone container clones with (issue #865).
   */
  resolvedGitlabPats?(): ResolvedGitlabPats;
  /** What the read deploy token's live test uses (default: `fetch` and the server scrub set). */
  gitlabRead?: { fetch?: typeof fetch; scrub?: Pick<ScrubSet, 'add'> };
  /** The GitHub API an app role's key is tested against (`GET /app`; default GitHub's). */
  appApiBase?: string;
  /**
   * The installation check every mint goes through (issue #267): an app zone's recorded ids
   * against its repository. Absent, `forge.author` and `forge.reviewer` don't check them.
   */
  verifiedInstallation?: InstallationVerifier['verifiedInstallation'];
  /**
   * The installation grant of a zone's role app (`AppTokenSource.grant`, issue #457), compared with
   * the app's manifest. Absent, `forge.author` and `forge.reviewer` don't read it.
   */
  installationGrant?(
    zoneId: string,
    role: 'author' | 'reviewer',
  ): Promise<{ permissions: Record<string, string> }>;
  /** The config store's status (mode, file problems, restart-pending settings), when there is one. */
  configStatus?: ConfigStatus;
  /** The image mirror's state, for `server.image-mirror`; absent, the check does not run. */
  imageMirror?(): MirrorStatus;
  /** The Check behind `server.public-url` (default: fetch `<publicUrl>/healthz`, 5 s). */
  reach?(publicUrl: string): Promise<ReachResult>;
  /** Which pages exist, for the fix links (default: this build's, `PAGES_M45A`). */
  pages?: { zones: boolean; settings: boolean; credentials: boolean };
  /**
   * The generated GitHub files for a zone (the ruleset, CODEOWNERS, the token links), read only
   * when one of its checks needs them for a fix link; undefined when GitHub can't be read.
   */
  guidance?(zoneId: string): Promise<ZoneGuidance | undefined>;
  /** The credentials as the store resolved them (Task 4); absent, the credential checks don't run. */
  credentials?: {
    problems: CredentialProblem[];
    /** Install credentials and gate secrets (`Shadowed`), and app entries (`ShadowedAppEntry`). */
    shadowed: (Shadowed | ShadowedAppEntry)[];
    vaultKey: { status: 'ok' | 'empty' | 'disabled' } | { status: 'mismatch'; names: string[] };
    /**
     * The key file the vault opened (`ConfigStore.vaultKeyFile`): the one it read, `JM_VAULT_KEY_FILE` or the
     * `vault.key_file` setting. `vault.key` judges where it lies (issue #258).
     */
    vaultKeyFile?: string;
    /** The Claude token's creation date (`credentialCreatedAt`), for `claude.token-age`. */
    claudeTokenCreatedAt?: string;
    /** Whether each install-wide credential is set, for `credential.install`. */
    install?: { claudeToken: boolean; githubAuthorToken: boolean };
  };
  /**
   * The chat service's health (`ChatServiceClient.health`): null when it doesn't answer. Absent,
   * the install has no chat service (`JM_CHAT_SERVICE_URL` unset: an older compose file).
   */
  chatHealth?: ChatHealth;
  /**
   * The addresses a host name resolves to, from the server's DNS (default: `dns.lookup` with
   * `all`). `zone.egress` asks it for a GitLab zone's host, bound to `LOOKUP_TIMEOUT_MS` (#908).
   */
  lookupHost?(host: string): Promise<string[]>;
  /** Each GitHub credential's rate-limit budget (default: this process's `budgetSnapshot`). */
  githubBudget?(): BudgetRow[];
};

/** The chat service's `GET /healthz`: its own state and whether it reaches Claude and the forge. */
export type ChatHealth = () => Promise<{ ok: boolean; claude: boolean; forge: boolean } | null>;

/**
 * The install runbook as a full URL (on the install host there is no checkout), at the tag of the
 * release this server image was built for, so a doctor line and the section it names are one
 * commit. A development build (no release version, or a dry run's) points at main.
 */
export function installDocUrl(version: string | undefined): string {
  const tag = version && /^\d+\.\d+\.\d+(-rc\.\d+)?$/.test(version) ? `v${version}` : 'main';
  return `${PROJECT_URL}/blob/${tag}/docs/runbooks/install.md`;
}
export const DOC = installDocUrl(process.env.JM_RELEASE_VERSION);
const doc = (anchor: string): string => `${DOC}#${anchor}`;

/** A check that has not finished by then is a warn: one stalled read can't hang the run. */
export const CHECK_TIMEOUT_MS = 60_000;
/** Denied hosts a passing egress check names before it only counts the rest. */
const MAX_LISTED_HOSTS = 10;
/** A stick is live when it asked for work this recently. */
export const STICK_LIVE_MS = 120_000;
/** A stick is gone after STICK_GONE_MS (#1061); between STICK_LIVE_MS and that is a restart. */
export { STICK_GONE_MS };

const TOKEN_WARN_DAYS = 330;
const TOKEN_LIFE_DAYS = 365;
const TOKEN_EXPIRY_WARN_MS = 14 * 86_400_000;
/**
 * A GitLab project access token rotates itself once fewer than 7 days are left (issue #1107): one
 * that reaches 6 days or less has not been replaced, so its rotation has stalled (issue #1112).
 */
const PROJECT_TOKEN_STALL_MS = 6 * 86_400_000;
/** An app key imported longer ago than this is due for rotation. */
const APP_KEY_LIFE_DAYS = 365;
/** How long `zone.egress` waits for a GitLab host's lookup: well inside the check's own deadline. */
const LOOKUP_TIMEOUT_MS = 5_000;
const EGRESS_WINDOW_MS = 14 * 86_400_000;
const DAY_MS = 86_400_000;
const DIGEST_REF = /^[^\s@-][^\s@]*@sha256:[0-9a-f]{64}$/;
const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost']);

/** What a zone's token identities are called where the operator sets them. */
const TOKEN_VAR = {
  author: 'JM_GITHUB_AUTHOR_TOKEN',
  reviewer: 'JM_GITHUB_REVIEWER_TOKEN',
  read: 'JM_GITHUB_READ_TOKEN',
} as const;
type Identity = keyof typeof TOKEN_VAR;

const HONEST_LIMIT =
  "the token's own permissions can't be read — a missing Contents or Issues write shows at the first push or filing";

// ---------------------------------------------------------------------------------------------
// Reads that never throw

type Failed = {
  ok: false;
  status: number | null;
  message: string;
  accepted: string | null;
  rateLimited: boolean;
  /** No answer came because the server does not trust the host's certificate (GitLab only). */
  tls: boolean;
};
type Read<T> = { ok: true; value: T } | Failed;

async function attempt<T>(fn: () => Promise<T>): Promise<Read<T>> {
  try {
    return { ok: true, value: await fn() };
  } catch (err) {
    const e = err as {
      status?: unknown;
      message?: unknown;
      tls?: unknown;
      response?: { headers?: Record<string, unknown> };
    };
    const accepted = e.response?.headers?.['x-accepted-github-permissions'];
    return {
      ok: false,
      status: typeof e.status === 'number' ? e.status : null,
      message: String(e.message ?? err).split('\n')[0] ?? '',
      accepted: typeof accepted === 'string' ? accepted : null,
      rateLimited: isRateLimited(err),
      tls: e.tls === true,
    };
  }
}

const once = <T>(fn: () => Promise<T>): (() => Promise<T>) => {
  let p: Promise<T> | undefined;
  return () => {
    p ??= fn();
    return p;
  };
};

/**
 * The check for a forge read that failed: a 401 is a bad token, a 403 or 404 a missing
 * permission (named), and anything else (rate limit, 5xx, no answer) a check that couldn't run.
 */
function readFailed(
  base: { id: string; zoneId: string | null },
  who: Identity,
  what: string,
  permission: string,
  r: Failed,
  gitlab?: GitLabTarget,
): DoctorCheck {
  if (gitlab) return gitlabReadFailed(base, who, what, r, gitlab);
  const v = TOKEN_VAR[who];
  if (r.status === 401)
    return {
      ...base,
      status: 'fail',
      summary: `GitHub rejected the ${who} token (401) while trying to ${what}: it is expired, revoked or mistyped`,
      fix: `Create a new token, write it to the file ${v}_FILE names (or set ${v}), and restart the server.`,
      doc: doc('tokens'),
    };
  if (r.rateLimited)
    return {
      ...base,
      status: 'warn',
      summary: `could not ${what}: GitHub's rate limit refused the ${who} token's read (HTTP ${r.status}); the check did not run`,
      fix: 'Run the doctor again in a few minutes.',
    };
  if (r.status === 403 || r.status === 404) {
    const wants = r.accepted ? `; GitHub says this read needs ${r.accepted}` : '';
    return {
      ...base,
      status: 'fail',
      summary: `the ${who} token can't ${what} (HTTP ${r.status}): it needs ${permission}${wants}`,
      fix: `Give the ${who} token ${permission.replace(': read', ': Read-only')} on this repository (a fine-grained token: Settings → Developer settings → Fine-grained tokens → the token → Repository permissions), or check that the repository is in its repository access list.`,
      doc: doc('tokens'),
    };
  }
  return {
    ...base,
    status: 'warn',
    summary: `could not ${what} with the ${who} token: ${r.status === null ? 'no HTTP answer' : `HTTP ${r.status}`} (${r.message}); the check did not run`,
    fix: 'Check the server can reach api.github.com, then run the doctor again.',
  };
}

/** A GitLab zone, as `gitlabReadFailed` names it: never the CA's PEM, only whether there is one. */
type GitLabTarget = { zoneId: string; baseUrl: string; hasCaCert: boolean };

function gitlabTarget(zone: DropZoneConfig): GitLabTarget {
  return {
    zoneId: zone.id,
    baseUrl: zone.gitlab?.baseUrl ?? 'the GitLab instance',
    hasCaCert: Boolean(zone.gitlab?.caCert),
  };
}

/**
 * A GitLab read that got no answer because the server does not trust the GitLab host's
 * certificate: a private CA to set in `gitlab.caCert`, or a stored one that does not verify it.
 */
function gitlabTlsUntrusted(
  who: Identity,
  what: string,
  gitlab: GitLabTarget,
): Pick<DoctorCheck, 'status' | 'summary' | 'fix'> {
  return {
    status: 'warn',
    summary: `could not ${what} with the ${who} token: ${gitlabTlsCause(gitlab)}; the check did not run`,
    fix: gitlabTlsFix(gitlab),
  };
}

/** Why a GitLab read got no answer when the host's certificate is not trusted. */
const gitlabTlsCause = (gitlab: GitLabTarget): string =>
  `the server does not trust the certificate of the zone's GitLab host (${gitlab.baseUrl})`;

/** The `gitlab.caCert` fix for an untrusted GitLab host certificate; never the PEM. */
function gitlabTlsFix(gitlab: GitLabTarget): string {
  return gitlab.hasCaCert
    ? `The certificate stored in the zone's gitlab.caCert does not verify ${gitlab.baseUrl}: check it is the certificate of the CA that issued the host's certificate (with any intermediate), then run the doctor again.`
    : `If ${gitlab.baseUrl} has a certificate from a private (company) CA, set that CA's certificate in gitlab.caCert with jumpmaster ctl zones set ${gitlab.zoneId} gitlab.caCert=<json> (the PEM as a JSON string), then run the doctor again.`;
}

/**
 * `readFailed` for a GitLab zone: the token is a `gitlab-pat` vault entry, and a 403 is the token's
 * scope (every read the doctor makes needs `api`). No line holds a token.
 */
function gitlabReadFailed(
  base: { id: string; zoneId: string | null },
  who: Identity,
  what: string,
  r: Failed,
  gitlab: GitLabTarget,
): DoctorCheck {
  if (r.tls) return { ...base, ...gitlabTlsUntrusted(who, what, gitlab) };
  const entry = `gitlab-pat/${gitlab.zoneId}/${who}`;
  const newToken = `Create a GitLab personal access token for the ${who} bot user with the api scope (and neither sudo nor admin_mode), then store it in the vault entry ${entry} (under System, Credentials, or with jumpmaster ctl secrets set ${entry}).`;
  if (r.status === 401)
    return {
      ...base,
      status: 'fail',
      summary: `GitLab rejected the ${who} token (401) while trying to ${what}: it is wrong, expired or revoked`,
      fix: newToken,
      doc: doc('tokens'),
    };
  if (r.rateLimited)
    return {
      ...base,
      status: 'warn',
      summary: `could not ${what}: GitLab's rate limit refused the ${who} token's read (HTTP ${r.status}); the check did not run`,
      fix: 'Run the doctor again in a few minutes.',
    };
  if (r.status === 403)
    return {
      ...base,
      status: 'fail',
      summary: `the ${who} token can't ${what} (HTTP 403): it lacks the api scope`,
      fix: `${newToken} Check that the ${who} bot user is a Developer on the project.`,
      doc: doc('tokens'),
    };
  // GitLab answers a non-member of a private project 404.
  if (r.status === 404)
    return {
      ...base,
      status: 'fail',
      summary: `the ${who} token can't ${what} (HTTP 404): its user is not a member of the project, or the project path is wrong`,
      fix: `Make the ${who} bot user (the owner of the token in ${entry}) a member of the project with the Developer role, and check the zone's project path is the project's full path on GitLab.`,
      doc: doc('tokens'),
    };
  return {
    ...base,
    status: 'warn',
    summary: `could not ${what} with the ${who} token: ${r.status === null || r.status === 0 ? 'no HTTP answer' : `HTTP ${r.status}`}; the check did not run`,
    fix: `Check the server can reach ${gitlab.baseUrl}, then run the doctor again.`,
  };
}

// ---------------------------------------------------------------------------------------------
// Global checks

/** The host name of an allowed `Host` value (`name`, `name:port`, `[v6]:port`). */
const hostOf = (entry: string): string =>
  entry.startsWith('[') ? entry.slice(1, entry.indexOf(']')) : (entry.split(':')[0] ?? entry);
const isLoopback = (host: string): boolean =>
  LOOPBACK.has(host.toLowerCase()) || /^127\.\d+\.\d+\.\d+$/.test(host);

function listenCheck(d: DoctorDeps): DoctorCheck {
  const { host, port, tlsTerminated } = d.config.listen;
  const base = { id: 'config.listen', zoneId: null };
  // A browser that names a non-loopback host reaches the login across a network: without a TLS
  // terminator the operator declared, the passphrase and the session cookie cross it in clear.
  const remote = allowedHostsOf(d.config).filter((h) => !isLoopback(hostOf(h)));
  if (remote.length > 0 && !tlsTerminated)
    return {
      ...base,
      status: 'fail',
      summary: `the UI accepts ${remote.join(', ')}, a host other than loopback, without TLS: the login passphrase and the session cookie would cross the network in clear`,
      fix: `put a TLS terminator in front and set JM_TLS_TERMINATED=1, or remove ${remote.join(', ')} from JM_ALLOWED_HOSTS`,
      doc: doc('listen'),
    };
  if (remote.length > 0)
    return {
      ...base,
      status: 'pass',
      summary: `the UI accepts ${remote.join(', ')} behind the TLS terminator you declared (JM_TLS_TERMINATED); its session cookie is Secure`,
    };
  if (LOOPBACK.has(host))
    return {
      ...base,
      status: 'pass',
      summary: `the UI listens on ${host}:${port} (loopback only)`,
    };
  if (d.env.inContainer)
    return {
      ...base,
      status: 'pass',
      summary: `the UI listens on ${host}:${port} inside the container; what reaches it is the port compose publishes (127.0.0.1 in the generated compose file)`,
    };
  return {
    ...base,
    status: 'warn',
    summary: `the UI listens on ${host}:${port}, reachable from your network, and the login passphrase crosses it in clear`,
    fix: 'Set listen.host to 127.0.0.1 in the config (and reach the UI over an SSH tunnel), unless you mean to expose it.',
    doc: doc('listen'),
  };
}

/** Where the config comes from, and whether the file says something the server is not running. */
function configFileCheck(s: ConfigStatus): DoctorCheck {
  const base = { id: 'config.file', zoneId: null };
  if (s.fileProblem)
    return {
      ...base,
      status: 'fail',
      summary: `the config file at ${s.filePath} is invalid, so its last reload was refused; the server keeps running revision ${s.revision}`,
      fix: [
        ...s.fileProblem.map((i) => `${i.path || '(root)'}: ${i.message}`),
        'Fix the file, then run jumpmaster ctl config reload.',
      ].join('\n'),
    };
  if (s.warnings && s.warnings.length > 0)
    return {
      ...base,
      status: 'warn',
      summary: `the config file at ${s.filePath} runs, but only after an adjustment (revision ${s.revision}); a write with the same value would be refused`,
      fix: [...s.warnings, 'Fix the file, then run jumpmaster ctl config reload.'].join('\n'),
    };
  if (s.mode === 'file')
    return {
      ...base,
      status: 'pass',
      summary: `the config file at ${s.filePath} is the config (file mode, revision ${s.revision}): edit it and run jumpmaster ctl config reload`,
    };
  if (s.fileIgnored && !s.fileMatchesExport)
    return {
      ...base,
      status: 'warn',
      summary: `${s.fileIgnored}; the database holds the config (db mode, revision ${s.revision}) and the file differs from it (only its listen and dataDir are read, at start)`,
      fix: 'Keep the file a current mirror: docker compose exec -T jumpmaster jumpmaster ctl config export > config/jumpmaster.config.json.tmp && mv config/jumpmaster.config.json.tmp config/jumpmaster.config.json',
    };
  if (s.fileIgnored)
    return {
      ...base,
      status: 'pass',
      summary: `${s.fileIgnored}; the database holds the config (db mode, revision ${s.revision}) and the file mirrors it`,
    };
  return {
    ...base,
    status: 'pass',
    summary: `the config is kept in the database (db mode, revision ${s.revision})`,
  };
}

/**
 * The Claude token and the GitHub author token, needed by every zone: before any zone exists, the
 * per-zone `credential.missing` has nothing to judge, so this says it. With zones it defers to them,
 * so a missing token is reported once per zone and not again here.
 */
function installCredentialCheck(d: DoctorDeps): DoctorCheck {
  const base = { id: 'credential.install', zoneId: null, doc: doc('tokens') };
  if (d.config.dropZones.length > 0)
    return {
      ...base,
      status: 'pass',
      summary:
        "judged per project: each project's credential checks (credential.missing) name what it lacks",
    };
  const set = d.credentials?.install ?? { claudeToken: true, githubAuthorToken: true };
  const missing = [
    ...(set.claudeToken
      ? []
      : [
          {
            name: 'claudeToken',
            what: 'the Claude token',
            fix: 'the Claude step (/setup/claude), or jumpmaster ctl secrets set claudeToken (the value on stdin)',
          },
        ]),
    ...(set.githubAuthorToken
      ? []
      : [
          {
            name: 'githubAuthorToken',
            what: 'the GitHub author token',
            fix: 'the GitHub step (/setup/forge), or jumpmaster ctl secrets set githubAuthorToken (the value on stdin)',
          },
        ]),
  ];
  if (missing.length === 0)
    return {
      ...base,
      status: 'pass',
      summary: 'the Claude token and the GitHub author token are set',
    };
  return {
    ...base,
    status: 'fail',
    summary: `not set: ${missing.map((m) => m.what).join(' and ')}; no project can run without ${missing.length === 1 ? 'it' : 'them'}`,
    credentials: missing.map((m) => m.name),
    fix: missing.map((m) => `Set ${m.what}: ${m.fix}.`).join('\n'),
  };
}

/** Settings accepted live that only a restart applies. */
function restartCheck(s: ConfigStatus): DoctorCheck {
  const base = { id: 'config.restart', zoneId: null };
  if (s.restartPending.length === 0)
    return { ...base, status: 'pass', summary: 'every config change is in effect' };
  return {
    ...base,
    status: 'warn',
    summary: `changed since the server started, in effect at the next restart: ${s.restartPending.join(', ')}`,
    fix: 'Restart the server: docker compose restart jumpmaster',
  };
}

/** The identity map: no user namespace (a rootful engine, or no container). */
export const identityMap = (map: string): boolean => {
  const rows = map
    .trim()
    .split('\n')
    .map((l) => l.trim().split(/\s+/));
  return rows.length === 1 && rows[0]?.[0] === '0' && rows[0]?.[1] === '0';
};

function uidCheck(d: DoctorDeps): DoctorCheck {
  const base = { id: 'config.uid', zoneId: null };
  const { uid, uidMap } = d.env;
  if (uidMap !== null && !identityMap(uidMap))
    return {
      ...base,
      status: 'skip',
      summary:
        'rootless unsupported in this release: the server runs in a user namespace (rootless Docker), whose uid mapping the install does not support',
      fix: 'Install under a rootful Docker Engine as described in the install runbook.',
      doc: doc('prerequisites'),
    };
  if (uid === null)
    return {
      ...base,
      status: 'skip',
      summary: 'this platform has no uid, so the check cannot run',
    };
  if (uid === 0)
    return {
      ...base,
      status: 'warn',
      summary:
        'the server runs as root (uid 0): a bug in it would act with root on the data and secret files',
      fix: 'Run it as the host user who owns the 0600 secret files (JM_UID and JM_GID in the compose .env).',
      doc: doc('uid'),
    };
  return { ...base, status: 'pass', summary: `the server runs as uid ${uid}, not root` };
}

function secretFilesCheck(d: DoctorDeps): DoctorCheck {
  const base = { id: 'config.secret-files', zoneId: null, doc: doc('tokens') };
  const files = d.env.secretFiles ?? [];
  if (files.length === 0)
    return { ...base, status: 'skip', summary: 'no secret is read from a file (*_FILE)' };
  const open = files.filter((f) => f.mode !== null && (f.mode & 0o077) !== 0);
  if (open.length === 0)
    return {
      ...base,
      status: 'pass',
      summary: `every secret file is readable by its owner only (${files.length})`,
    };
  return {
    ...base,
    status: 'fail',
    summary: `secret file(s) other users on the host can read: ${open.map((f) => `${f.path} (${f.variable}, mode ${(f.mode as number).toString(8).padStart(3, '0')}${f.link ? '; a link: chmod 600 the file it points to' : ''})`).join(', ')}`,
    fix: `In the install directory: chmod 700 secrets && chmod 600 secrets/*${open.some((f) => f.variable.startsWith('secrets/github-app/')) ? ' && chmod 700 secrets/github-app secrets/github-app/* && chmod 600 secrets/github-app/*/*.json' : ''}, then docker compose restart jumpmaster.`,
  };
}

function tokenAgeCheck(d: DoctorDeps): DoctorCheck {
  const base = { id: 'claude.token-age', zoneId: null, doc: doc('claude-token') };
  // A token entered in the UI is dated by the vault; a file's by claude.tokenCreatedAt.
  const created = d.credentials?.claudeTokenCreatedAt ?? d.config.claude.tokenCreatedAt;
  if (!created)
    return {
      ...base,
      status: 'skip',
      summary: "claude.tokenCreatedAt is not set, so the Claude token's age is unknown",
      fix: "Enter the day you ran claude setup-token in the Claude step's “Made on” field (/setup/claude), or set claude.tokenCreatedAt (YYYY-MM-DD) in the config file: tokens last a year, and the doctor warns a month before.",
    };
  const t = Date.parse(created);
  if (!Number.isFinite(t))
    return {
      ...base,
      status: 'fail',
      summary: `claude.tokenCreatedAt ${JSON.stringify(created)} is not a date`,
      fix: 'Write it as YYYY-MM-DD.',
    };
  const days = Math.floor((d.now().getTime() - t) / DAY_MS);
  const renew =
    'Run claude setup-token, write the new token to the JM_CLAUDE_TOKEN file, set claude.tokenCreatedAt to today, and restart the server.';
  if (days >= TOKEN_LIFE_DAYS)
    return {
      ...base,
      status: 'fail',
      summary: `the Claude token is ${days} days old, past its one-year life: drops will fail to authenticate`,
      fix: renew,
    };
  if (days >= TOKEN_WARN_DAYS)
    return {
      ...base,
      status: 'warn',
      summary: `the Claude token is ${days} days old and expires around day ${TOKEN_LIFE_DAYS}`,
      fix: renew,
    };
  return {
    ...base,
    status: 'pass',
    summary: `the Claude token is ${days} days old (renew from day ${TOKEN_WARN_DAYS})`,
  };
}

function planCheck(d: DoctorDeps): DoctorCheck {
  const { plan, fableModel } = d.config.claude;
  const base = { id: 'claude.plan', zoneId: null };
  const hasFable = FABLE_PLANS.includes(plan);
  if (fableModel && !hasFable)
    return {
      ...base,
      status: 'warn',
      summary: `claude.fableModel is set, but the declared plan ${plan} doesn't include Fable, so Fable never runs`,
      fix: `Set claude.plan to the plan you pay for (${FABLE_PLANS.join(' or ')} include Fable), or remove claude.fableModel.`,
      doc: doc('claude-plan'),
    };
  return {
    ...base,
    status: 'pass',
    summary: `declared plan: ${plan} (declared, not detected)${fableModel ? `; Fable runs as ${fableModel}` : hasFable ? '; Fable is off (no claude.fableModel)' : ''}`,
  };
}

export const liveSticks = (sticks: Stick[], now: Date): Stick[] =>
  sticks.filter(
    (s) => s.lastSeenAt !== null && now.getTime() - Date.parse(s.lastSeenAt) <= STICK_LIVE_MS,
  );

/** When a stick last asked for work, or when it enrolled if it never has. */
const stickSince = (s: Stick): string => s.lastSeenAt ?? s.createdAt;

/** The enrolled sticks that have not asked for work in over STICK_GONE_MS (#1061). */
export const goneSticks = (sticks: Stick[], now: Date): Stick[] =>
  sticks.filter((s) => now.getTime() - Date.parse(stickSince(s)) > STICK_GONE_MS);

/** A gone stick's silence, coarse: `2d 20h`, `3h 5m`, `16m`. */
export function goneFor(s: Stick, now: Date): string {
  const m = Math.max(0, Math.floor((now.getTime() - Date.parse(stickSince(s))) / 60_000));
  const d = Math.floor(m / 1440);
  const h = Math.floor((m % 1440) / 60);
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m % 60}m`;
  return `${m}m`;
}

/** One gone stick, as the doctor and Needs you name it: since when, and for how long. */
export function goneText(s: Stick, now: Date): string {
  const at = s.lastSeenAt
    ? `has not asked for work since ${s.lastSeenAt}`
    : `has never asked for work since it enrolled at ${s.createdAt}`;
  return `${s.name} ${at} (${goneFor(s, now)})`;
}

/**
 * Why a queued doctor drop in `zone` has not started, from what the lease route goes by: the kill
 * switch, the zone's mode, the usage gate (dispatchGate) and the live sticks' capabilities. A doctor
 * drop leases under `open`, `finishing_only` and `override`, never as the usage probe.
 */
export function doctorDropWait(db: Db, config: Config, zone: DropZoneConfig, now: Date): string {
  if (isKilled(db)) return 'held: the kill switch is engaged (jumpmaster ctl unkill)';
  const mode = getZoneMode(db, zone.id, zone.mode);
  if (mode !== 'active') return `held: the project is ${mode} (jumpmaster ctl resume ${zone.id})`;
  const gate = dispatchGate(db, config.usage, now);
  if (!doctorMayLease(gate)) {
    const u = getUsageState(db);
    switch (gate) {
      case 'stopped':
        return `held: credits stop (a drop ran on usage credits); nothing new runs until the credits briefing is ruled on${u.overageUntil ? ` or the window resets at ${u.overageUntil}` : ''}`;
      case 'closed':
        return `held: usage paused until ${u.pausedUntil ?? u.probeNotBefore}`;
      case 'probe':
        return 'held: the usage limit was hit, and a doctor drop is never the probe; it starts once a work drop shows the limit has cleared';
      case 'credits_resume':
        return `held: resuming after a credits stop, only work item ${u.overageResumeWorkItemId} runs until ${u.overageResumeUntil}`;
      default:
        return `held: usage gate ${gate}`;
    }
  }
  const live = liveSticks(listSticks(db), now);
  if (live.length === 0) return 'waiting for a stick: no stick is connected (see stick.seen)';
  const need = zoneRequirements(zone, config);
  if (!live.some((s) => missingFor(s, need).length === 0))
    return `waiting for a stick that can run project ${zone.id} (see stick.capabilities)`;
  return 'waiting for a free stick slot';
}

function stickSeenCheck(d: DoctorDeps, sticks: Stick[]): DoctorCheck {
  const base = { id: 'stick.seen', zoneId: null, doc: doc('stick') };
  const now = d.now();
  if (sticks.length === 0)
    return {
      ...base,
      status: 'fail',
      summary: 'No stick has enrolled, so no drop can run',
      fix: 'Start the stick (docker compose up -d stick) with the same join token as the server, then check docker compose logs stick.',
    };
  const live = liveSticks(sticks, now);
  const stale = sticks.filter((s) => !live.includes(s));
  const seen = (s: Stick) =>
    `${s.name} (last seen ${s.lastSeenAt === null ? 'never' : `${Math.round((now.getTime() - Date.parse(s.lastSeenAt)) / 1000)}s ago, ${s.lastSeenAt}`})`;
  if (live.length === 0)
    return {
      ...base,
      status: 'fail',
      summary: `no stick has asked for work in the last ${STICK_LIVE_MS / 60_000} minutes: ${stale.map(seen).join('; ')}`,
      fix: 'Check that the stick is running and can reach the server: docker compose ps, then docker compose logs stick. If the host restarted and the stick did not come back, make Docker start at boot and start the services with docker compose up -d (install runbook, Start at boot).',
    };
  const gone = goneSticks(stale, now);
  if (gone.length > 0)
    return {
      ...base,
      status: 'warn',
      summary: `${gone.map((s) => goneText(s, now)).join('; ')}; live: ${live.map(seen).join('; ')}`,
      fix: "Check that stick's log (docker compose logs stick on its host). `lease error` means it cannot reach the server, usually a network or DNS problem on its host: restarting the stick container (docker compose restart stick) picks up the host's current resolver. `free space <n> bytes is below the floor: not leasing` means it reaches the server but stopped asking for work: free disk space on its host, and it leases again within about 30 seconds. A stick you retired is removed with jumpmaster ctl sticks remove <name>.",
    };
  return {
    ...base,
    status: 'pass',
    summary: `live: ${live.map(seen).join('; ')}${stale.length > 0 ? `; not seen lately (ignored): ${stale.map((s) => s.name).join(', ')}` : ''}`,
  };
}

const LACK_FIX: Record<string, string> = {
  'egress-v1':
    "run a stick from a release with egress control: it advertises egress-v1 only once its egress self-check passes, and the stick log says why when it doesn't; or set the project's egress.mode to off",
  'clone-v1':
    'run a stick from a release with the clone container: it advertises clone-v1 only once its volume self-check and base image pass, with 10 GiB free, and the stick log says why when it does not',
  'egress-private-v1':
    "run a stick from a release with private egress hosts, or remove the host from the project's egress.private",
  'egress-ports-v1':
    "run a stick from a release whose egress proxy allows other ports, or move the project's GitLab host to port 443",
  'gitlab-ca-v1':
    "run a stick from a release whose trooper image trusts a project's CA certificates, or remove gitlab.caCert if the host's certificate is publicly trusted",
  'image-verify-v1': 'run a stick from a release that verifies image signatures (M4 or later)',
  'image-policy:signed':
    'set JM_IMAGE_POLICY=signed on the stick (the published stick image sets it), or drop requireSignedImages from the config',
};

/**
 * How to give a stick what it lacks. An `egress-ceiling:` item (#780) is matched by its prefix
 * before the exact `LACK_FIX` lookup: its hosts go in the stick's JM_EGRESS_CEILING, or the zone's
 * egress goes to enforce.
 */
function lackFix(lack: string): string {
  if (lack.startsWith(CEILING_MISSING)) {
    const hosts = ceilingHosts(lack);
    return hosts === null
      ? "set the zone's egress to enforce"
      : `add ${hosts} to JM_EGRESS_CEILING on the stick and restart it`;
  }
  return `${lack}: ${LACK_FIX[lack] ?? 'upgrade the stick'}`;
}

function stickCapabilityCheck(d: DoctorDeps, zone: DropZoneConfig, sticks: Stick[]): DoctorCheck {
  const base = { id: 'stick.capabilities', zoneId: zone.id, doc: doc('stick') };
  const live = liveSticks(sticks, d.now());
  const need = zoneRequirements(zone, d.config);
  const needs = [...need.caps, ...(need.signed ? ['image-policy:signed'] : [])];
  if (live.length === 0)
    return {
      ...base,
      status: 'skip',
      summary: 'no live stick to judge (see stick.seen)',
    };
  const judged = live.map((s) => ({ s, missing: missingFor(s, need) }));
  const able = judged.filter((j) => j.missing.length === 0);
  const what = needs.length > 0 ? `needs ${needs.join(', ')}` : 'needs no stick capability';
  if (able.length > 0)
    return {
      ...base,
      status: 'pass',
      summary: `the project ${what}; ${able.map((j) => j.s.name).join(', ')} can run it`,
    };
  const lacks = [...new Set(judged.flatMap((j) => j.missing))];
  return {
    ...base,
    status: 'fail',
    summary: `no live stick can run this project, so its drops stay queued (the project ${what}): ${judged.map((j) => `${j.s.name} lacks ${j.missing.map(missingWords).join(', ')}`).join('; ')}`,
    fix: lacks.map(lackFix).join('. '),
  };
}

function imagePolicyCheck(d: DoctorDeps, sticks: Stick[]): DoctorCheck {
  const base = { id: 'stick.image-policy', zoneId: null, doc: doc('image-trust') };
  const live = liveSticks(sticks, d.now());
  if (live.length === 0)
    return { ...base, status: 'skip', summary: 'no live stick to judge (see stick.seen)' };
  const loose = live.filter((s) => s.imagePolicy !== 'signed');
  if (loose.length === 0)
    return {
      ...base,
      status: 'pass',
      summary: `every live stick runs only signed or digest-pinned images (${live.map((s) => s.name).join(', ')})`,
    };
  const names = loose.map((s) => s.name).join(', ');
  if (d.config.requireSignedImages === true)
    return {
      ...base,
      status: 'fail',
      summary: `requireSignedImages is true, but ${names} runs images by allowlist, without verifying signatures`,
      fix: 'Set JM_IMAGE_POLICY=signed on the stick (the published stick image sets it) and restart it.',
    };
  return {
    ...base,
    status: 'warn',
    summary: `${names} runs images by allowlist: an image is trusted by name, not by a verified signature`,
    fix: 'Use the published stick image (JM_IMAGE_POLICY=signed) and set requireSignedImages: true.',
  };
}

/** Whether the live sticks can hold a drop's repository in a volume (`push-v1`, advertised only
 * once the stick's own volume self-check passes). Without it a stick takes no implement, heal or
 * resolve work. */
export function stickVolumesCheck(d: DoctorDeps, sticks: Stick[]): DoctorCheck {
  const base = { id: 'stick.volumes', zoneId: null, doc: doc('sticks') };
  const live = liveSticks(sticks, d.now());
  if (live.length === 0)
    return { ...base, status: 'skip', summary: 'no live stick to judge (see stick.seen)' };
  const lacking = live.filter((s) => !s.capabilities.includes('push-v1'));
  if (lacking.length === 0)
    return {
      ...base,
      status: 'pass',
      summary: `every live stick can hold a drop's work in a volume (${live.map((s) => s.name).join(', ')})`,
    };
  const fix =
    'Update the stick, and check that it can create Docker volumes and has 10 GiB free: without that it takes no implement, heal or resolve work.';
  if (lacking.length < live.length)
    return {
      ...base,
      status: 'warn',
      summary: `${lacking.map((s) => s.name).join(', ')} does not advertise push-v1, so it takes no implement, heal or resolve work (${live.length - lacking.length} of ${live.length} live sticks do)`,
      fix,
    };
  return {
    ...base,
    status: 'fail',
    summary: `no live stick advertises push-v1, so no implement, heal or resolve drop can run: ${lacking.map((s) => s.name).join(', ')}`,
    fix,
  };
}

function usageCheck(d: DoctorDeps): DoctorCheck {
  const base = { id: 'usage.gate', zoneId: null, doc: doc('usage') };
  const now = d.now();
  const gate = dispatchGate(d.db, d.config.usage, now);
  const u = getUsageState(d.db);
  switch (gate) {
    case 'open':
      return {
        ...base,
        status: 'pass',
        summary: 'dispatch is open: the usage limit allows new work',
      };
    case 'stopped':
      return {
        ...base,
        status: 'fail',
        summary: `dispatch is stopped: a drop ran on usage credits (extra usage) at ${u.overageStoppedAt}; nothing new runs${creditsStopInForce(u, now) && u.overageUntil ? ` until ${u.overageUntil}, when the window resets` : ''}`,
        fix: 'Open Needs you on Home (/#waiting-on-you) and rule on the credits briefing (Resume lets work run on credits), or wait for the reset. To be told without stopping, set usage.stopOnOverage: false.',
      };
    case 'closed':
      return {
        ...base,
        status: 'warn',
        summary: `dispatch is paused by the Claude usage limit until ${u.pausedUntil ?? u.probeNotBefore}`,
        fix: 'Nothing to do: it resumes by itself at that time.',
      };
    case 'probe':
      return {
        ...base,
        status: 'warn',
        summary:
          'the usage limit was hit: one probe drop at a time runs until a report says it cleared',
      };
    case 'finishing_only':
      return {
        ...base,
        status: 'warn',
        summary: `${gateReasonText(gateReason(d.db, d.config.usage, now))}: only finishing work (review, heal, resolve) dispatches`,
        fix: 'Nothing to do: new work resumes when usage falls or the window resets.',
      };
    case 'override':
      return {
        ...base,
        status: 'warn',
        summary: `${gateReasonText(gateReason(d.db, d.config.usage, now))}, until ${u.overrideUntil}`,
        fix: 'Nothing to do: it ends by itself. End it now with jumpmaster ctl usage override --clear.',
      };
    case 'credits_resume':
      return {
        ...base,
        status: 'warn',
        summary: `Command resumed after a credits stop: one work item runs on credits until ${u.overageResumeUntil}`,
      };
    default:
      return { ...base, status: 'warn', summary: `unknown usage gate ${String(gate)}` };
  }
}

/**
 * The address other machines reach this server at (issue #139): unset is information, set and
 * answering `/healthz` a pass, set and not answering a warn with the Check button's words.
 */
/**
 * The one command that adds the chat service to an install whose compose file predates it: the
 * release's compose file, fetched into the install directory, then brought up.
 */
export const ADD_CHAT_SERVICE = `curl -fSLO ${PROJECT_URL}/releases/latest/download/compose.yaml && docker compose up -d`;

/**
 * `chat.service` (#336): the chat service answers, and reaches both the Claude API and the forge.
 * Without one, the chat page holds every message as `queued`.
 */
export async function chatServiceCheck(health: ChatHealth | undefined): Promise<DoctorCheck> {
  const base = { id: 'chat.service', zoneId: null };
  if (!health)
    return {
      ...base,
      status: 'warn',
      summary:
        'no chat service is configured (JM_CHAT_SERVICE_URL is unset): the crew chat holds every message until one is added',
      fix: `In the install directory, run: ${ADD_CHAT_SERVICE}`,
    };
  let h: Awaited<ReturnType<ChatHealth>>;
  try {
    h = await health();
  } catch {
    h = null;
  }
  if (!h)
    return {
      ...base,
      status: 'fail',
      summary: 'the chat service is not answering: the crew chat cannot run a turn',
      fix: 'Run docker compose ps in the install directory; if chat is not running, docker compose up -d chat, and docker compose logs chat says why it stopped.',
    };
  const missing = [
    ...(h.claude ? [] : ['Claude (api.anthropic.com)']),
    ...(h.forge ? [] : ['GitHub']),
  ];
  if (missing.length > 0)
    return {
      ...base,
      status: 'fail',
      summary: `the chat service answers but can't reach ${missing.join(' or ')}: the crew chat cannot run a turn`,
      fix: 'Check that chat-egress is running (docker compose ps) and that this host reaches api.anthropic.com and github.com; docker compose logs chat-egress shows refused connections.',
    };
  if (!h.ok)
    return {
      ...base,
      status: 'fail',
      summary: 'the chat service answers but reports it is not ready',
      fix: 'docker compose logs chat says why; docker compose restart chat starts it again.',
    };
  return {
    ...base,
    status: 'pass',
    summary: 'the chat service answers and reaches Claude and GitHub',
  };
}

/**
 * `chat.service` per zone (R3): the chat reads a zone's code with the read token, or the reviewer
 * app's token in an app-reviewer zone, never the author's. A zone with neither still chats, without
 * its code. Only said when there is a chat service; a zone that can be read gets no line.
 */
function chatReadCheck(d: DoctorDeps, zone: DropZoneConfig): DoctorCheck | null {
  if (!d.chatHealth) return null;
  const apps = d.resolvedApps?.();
  if ((apps && isAppReviewerZone(zone, apps)) || d.config.secrets.githubReadToken) return null;
  return {
    id: 'chat.service',
    zoneId: zone.id,
    status: 'warn',
    summary: `${zone.id}: no read token is configured, so the chat can't read ${zone.repo}'s code (it answers from Jumpmaster's own records only)`,
    fix: `Create a fine-grained token for ${zone.repo} with Contents: Read-only (and Metadata), and store it as JM_GITHUB_READ_TOKEN (or JM_GITHUB_READ_TOKEN_FILE).`,
    doc: doc('read-token'),
  };
}

async function publicUrlCheck(d: DoctorDeps): Promise<DoctorCheck> {
  const base = {
    id: 'server.public-url',
    zoneId: null,
    doc: doc('reaching-the-server-from-other-machines'),
  };
  const url = publicOrigin(d.config);
  if (!url)
    return {
      ...base,
      status: 'info',
      summary: `no address for other machines is set: ${PUBLIC_URL_NEEDED} before adding a stick on another machine`,
      fix: 'System, Server, Other machines (or jumpmaster ctl public-url set https://…); in file mode set JM_PUBLIC_URL.',
    };
  const r = await (d.reach ?? ((u: string) => checkReach(u)))(url);
  if (r.ok) return { ...base, status: 'pass', summary: `${url} is reachable (/healthz answered)` };
  return {
    ...base,
    status: 'warn',
    summary: `${url} is not reachable from this server: ${r.message}`,
    fix: 'Make the address answer over HTTPS (System, Server, Other machines shows how), then Check again.',
  };
}

function killCheck(d: DoctorDeps): DoctorCheck {
  const base = { id: 'control.kill', zoneId: null };
  if (isKilled(d.db))
    return {
      ...base,
      status: 'fail',
      summary: 'the kill switch is engaged: no drop runs in any project',
      fix: 'When it is safe: jumpmaster ctl unkill',
    };
  return { ...base, status: 'pass', summary: 'the kill switch is off' };
}

// ---------------------------------------------------------------------------------------------
// Per-zone checks

type ZoneReads = {
  pair: ForgePair;
  logins: Record<'author' | 'reviewer', () => Promise<Read<string>>>;
  access: Record<
    'author' | 'reviewer',
    () => Promise<Read<Awaited<ReturnType<Forge['repoAccess']>>>>
  >;
  branch: () => Promise<string>;
  /**
   * The reviewer's rules read is null in starter mode, which has no reviewer identity. A failed
   * read is `unavailable`; `tls` names the identities whose read failed because the server does
   * not trust the GitLab host's certificate (a GitLab forge's `tls` error; never on GitHub).
   */
  rules: () => Promise<{
    author: BranchRulesRead;
    reviewer: BranchRulesRead | null;
    tls: Identity[];
  }>;
  /**
   * An app role's installation grant (`installationGrant`), read once per run and bound to half
   * the check deadline: `null` with no such dependency, `undefined` when the read failed or was late.
   */
  grant: Record<'author' | 'reviewer', () => Promise<Record<string, string> | null | undefined>>;
};

/** What a skipped reviewer check says in starter mode. */
const NO_REVIEWER = 'starter mode has no reviewer identity, so there is no reviewer token to check';

/** The reviewer forge; only reached by checks that skip in starter mode first. */
const reviewerOf = (pair: ForgePair): Forge => {
  if (!pair.reviewer) throw new Error(NO_REVIEWER);
  return pair.reviewer;
};

const tokenKind = (token: string | undefined): string =>
  token === undefined
    ? 'unset'
    : token.startsWith('github_pat_')
      ? 'fine-grained'
      : /^gh[pousr]_/.test(token)
        ? 'classic'
        : 'unrecognised';

/** The zone's reads, each made once per run. Nothing is called until a check asks. */
function zoneReads(d: DoctorDeps, zone: DropZoneConfig): ZoneReads {
  let made: ForgePair | undefined;
  // A getter, so a forge that can't be built fails the checks that need it, inside their guard.
  const reads = {
    get pair(): ForgePair {
      made ??= d.forges(zone.id);
      return made;
    },
  };
  const pair = () => reads.pair;
  const access = {
    author: once(() => attempt(() => pair().author.repoAccess())),
    reviewer: once(() => attempt(() => reviewerOf(pair()).repoAccess())),
  };
  const branch = once(async () => {
    const a = await access.author();
    return a.ok ? a.value.defaultBranch : (getDropZoneDefaultBranch(d.db, zone.id) ?? 'main');
  });
  const grant = (who: 'author' | 'reviewer') =>
    once(async (): Promise<Record<string, string> | null | undefined> => {
      if (!d.installationGrant) return null;
      const deadlineMs = Math.floor((d.checkTimeoutMs ?? CHECK_TIMEOUT_MS) / 2);
      let timer: NodeJS.Timeout | undefined;
      try {
        const late = new Promise<undefined>((resolve) => {
          timer = setTimeout(() => resolve(undefined), deadlineMs);
        });
        return (await Promise.race([d.installationGrant(zone.id, who), late]))?.permissions;
      } catch {
        return undefined;
      } finally {
        clearTimeout(timer);
      }
    });
  return Object.assign(reads, {
    grant: { author: grant('author'), reviewer: grant('reviewer') },
    logins: {
      author: once(() => attempt(() => pair().author.viewerLogin())),
      reviewer: once(() => attempt(() => reviewerOf(pair()).viewerLogin())),
    },
    access,
    branch,
    rules: once(async () => {
      const b = await branch();
      const rev = pair().reviewer;
      const tls: Identity[] = [];
      const unavailable =
        (who: Identity) =>
        (e: unknown): BranchRulesRead => {
          if (e instanceof GitLabForgeError && e.tls) tls.push(who);
          return { kind: 'unavailable' };
        };
      const [author, reviewer] = await Promise.all([
        pair().author.getBranchRules(b).catch(unavailable('author')),
        rev ? rev.getBranchRules(b).catch(unavailable('reviewer')) : null,
      ]);
      return {
        author,
        reviewer,
        tls: (['author', 'reviewer'] as const).filter((w) => tls.includes(w)),
      };
    }),
  });
}

/** The scope a classic token needs: `repo` for a private repository, else `public_repo` or `repo`. */
function classicScopeProblem(scopes: string[] | null, priv: boolean): string | null {
  if (scopes === null) return null;
  if (scopes.includes('repo')) return null;
  if (!priv && scopes.includes('public_repo')) return null;
  return priv ? 'repo' : 'public_repo';
}

function expiryNote(expiresAt: string | null, now: Date): { note: string; soon: boolean } {
  if (expiresAt === null) return { note: '', soon: false };
  const left = Date.parse(expiresAt) - now.getTime();
  return { note: `; the token expires ${expiresAt}`, soon: left < TOKEN_EXPIRY_WARN_MS };
}

async function identityCheck(
  d: DoctorDeps,
  zone: DropZoneConfig,
  r: ZoneReads,
  who: 'author' | 'reviewer',
): Promise<DoctorCheck> {
  const base = { id: `forge.${who}`, zoneId: zone.id, doc: doc('tokens') };
  if (who === 'reviewer' && zone.identity === 'starter')
    return { ...base, status: 'skip', summary: NO_REVIEWER, doc: doc('starter-mode') };
  if (forgeKind(zone) === 'gitlab') return gitlabIdentityCheck(d, zone, r, who, base);
  const unverified = await appIdsProblem(d, zone, who, base);
  if (unverified) return unverified;
  const app = appEntryFor(d, zone, who);
  if (app) return appIdentityCheck(d, zone, r, who, app, base);
  const login = await r.logins[who]();
  if (!login.ok)
    return readFailed(base, who, 'read its own account (GET /user)', 'any valid token', login);
  const access = await r.access[who]();
  if (!access.ok)
    return readFailed(base, who, `read the repository ${zone.repo}`, 'Metadata: read', access);
  const a = access.value;
  const token =
    who === 'author' ? d.config.secrets.githubAuthorToken : d.config.secrets.githubReviewerToken;
  const kind = tokenKind(token);
  const role = roleOf(a);
  const v = TOKEN_VAR[who];
  if (who === 'reviewer') {
    const author = await r.logins.author();
    if (author.ok && author.value === login.value)
      return {
        ...base,
        status: 'fail',
        summary: `the reviewer token is the same account as the author (${login.value}): GitHub never lets an account approve its own pull request`,
        fix: `Put a token for a second account (the reviewer bot) in ${v}, give that account Write on ${zone.repo}, and restart.`,
      };
  }
  if (!a.permissions.push)
    return {
      ...base,
      status: 'fail',
      summary: `GitHub reports ${role} access to ${zone.repo} for the ${who} token (account ${login.value}), not write: either the account lacks the role, or the token does`,
      fix: `Give ${login.value} the Write role on ${zone.repo} (Settings → Collaborators, then accept the invitation as that account), and check the token's repository access includes ${zone.repo} with Contents: Read and write.`,
    };
  if (who === 'reviewer' && a.permissions.admin)
    return {
      ...base,
      status: 'fail',
      summary: `the reviewer account ${login.value} is a repository admin: an admin can change the rules its own approval is checked against`,
      fix: `Give ${login.value} the Write role instead of Admin on ${zone.repo}.`,
    };
  const scopeMissing = kind === 'classic' ? classicScopeProblem(a.scopes, a.private) : null;
  if (scopeMissing)
    return {
      ...base,
      status: 'fail',
      summary: `the ${who} token is a classic token without the ${scopeMissing} scope (it has: ${a.scopes?.join(', ') || 'none'})`,
      fix: `Create a fine-grained token for ${zone.repo} instead (preferred), or add the ${scopeMissing} scope.`,
    };
  const exp = expiryNote(a.tokenExpiresAt, d.now());
  const scopes = kind === 'classic' && a.scopes ? ` with scopes ${a.scopes.join(', ')}` : '';
  const summary = `${who} account ${login.value} has ${role} on ${zone.repo} (${kind} token${scopes})${exp.note}; account has push; ${HONEST_LIMIT}`;
  if (exp.soon)
    return {
      ...base,
      status: 'warn',
      summary,
      fix: `Create a replacement token before then, write it to the file ${v}_FILE names, and restart the server.`,
    };
  return { ...base, status: 'pass', summary };
}

/** GitLab's word for the access level `repoAccess` reports. */
function gitlabLevelOf(a: Awaited<ReturnType<Forge['repoAccess']>>): string {
  const p = a.permissions;
  return p.admin
    ? 'Owner'
    : p.maintain
      ? 'Maintainer'
      : p.push
        ? 'Developer'
        : p.pull
          ? 'Reporter'
          : 'Guest (or no membership)';
}

/**
 * `forge.author` / `forge.reviewer` for a GitLab zone (issue #778): the token against `GET /user`,
 * the project and the user's member level (Developer or above; the reviewer below Maintainer, the
 * author below Owner), distinct users, then the token's own scopes (`api`, never `sudo` or
 * `admin_mode`) and expiry. No line holds a token; the base URL and project path are not secret.
 */
async function gitlabIdentityCheck(
  d: DoctorDeps,
  zone: DropZoneConfig,
  r: ZoneReads,
  who: 'author' | 'reviewer',
  base: { id: string; zoneId: string; doc: string },
): Promise<DoctorCheck> {
  // Which kind won the role (issue #1112): a project access token is minted again, not created.
  // Resolution gives that kind to the author alone (issue #1123), and minting makes the author's
  // token only, so every mint-again fix names the author token.
  const projectToken =
    d.resolvedGitlabPats?.().get(zone.id)?.credentials?.[who]?.kind === 'gitlab-project-token';
  const entry = projectToken
    ? gitlabProjectTokenEntryName(zone.id, who)
    : `gitlab-pat/${zone.id}/${who}`;
  const project = `GitLab project ${zone.repo}`;
  const store = `store it in the vault entry ${entry} (under System, Credentials, or with jumpmaster ctl secrets set ${entry})`;
  const mint = `jumpmaster ctl secrets mint gitlab-project-token/${zone.id}`;
  const newToken = projectToken
    ? `Mint the zone's author project access token again with a short-lived bootstrap personal access token (${mint}, the bootstrap token on stdin); the new author token replaces the one in ${entry}.`
    : `Create a GitLab personal access token for the ${who} bot user with the api scope (and neither sudo nor admin_mode), then ${store}.`;
  /** A member-level fix: a project token's bot user is a member only at the level it was minted at. */
  const remint = (role: string): string =>
    `Check the zone's project path (${zone.repo}) is the project's full path on GitLab, then mint the zone's author token in ${entry} again at the ${role} role (${mint}, with a short-lived bootstrap personal access token on stdin).`;
  const unreachable = (what: string, f: Failed): DoctorCheck =>
    f.tls
      ? { ...base, ...gitlabTlsUntrusted(who, what, gitlabTarget(zone)) }
      : {
          ...base,
          status: 'warn',
          summary: `could not ${what} with the ${who} token: ${f.rateLimited ? "GitLab's rate limit refused the read" : f.status === null || f.status === 0 ? 'no HTTP answer' : `HTTP ${f.status}`}; the check did not run`,
          fix: `Check the server can reach ${zone.gitlab?.baseUrl ?? 'the GitLab instance'}, then run the doctor again.`,
        };
  const rejected = (what: string): DoctorCheck => ({
    ...base,
    status: 'fail',
    summary: `GitLab rejected the ${who} token (401) while trying to ${what}: it is wrong, expired or revoked`,
    fix: newToken,
  });

  const login = await r.logins[who]();
  if (!login.ok) {
    const what = 'read its own user (GET /user)';
    if (login.status === 401) return rejected(what);
    if (login.status === 403 && !login.rateLimited)
      return {
        ...base,
        status: 'fail',
        summary: `the ${who} token can't ${what} on GitLab (HTTP 403): it lacks the api scope`,
        fix: newToken,
      };
    return unreachable(what, login);
  }
  const user = login.value;
  const access = await r.access[who]();
  if (!access.ok) {
    const what = `read the ${project}`;
    if (access.status === 401) return rejected(what);
    // GitLab answers a non-member of a private project 404; a 403 here is the token's scope
    // (it can read /user through read_user, but the project read needs api or read_api).
    if (access.status === 403 && !access.rateLimited)
      return {
        ...base,
        status: 'fail',
        summary: `the ${who} token (user ${user}) can't ${what} (HTTP 403): it lacks the api scope`,
        fix: newToken,
      };
    if (access.status === 404)
      return {
        ...base,
        status: 'fail',
        summary: `the ${who} token (user ${user}) can't read the ${project} (HTTP ${access.status}): GitLab answers so when the user is not a member of a private project, or the project path is wrong`,
        fix: projectToken
          ? remint('Developer')
          : `Make ${user} a member of the ${project} with the Developer role, and check the zone's project path (${zone.repo}) is the project's full path on GitLab.`,
      };
    return unreachable(what, access);
  }
  const a = access.value;
  const level = gitlabLevelOf(a);
  const forbidden = (a.scopes ?? []).filter((s) => s === 'sudo' || s === 'admin_mode');
  if (forbidden.length > 0)
    return {
      ...base,
      status: 'fail',
      summary: `the ${who} token (user ${user}) has the ${forbidden.join(' and ')} scope${forbidden.length > 1 ? 's' : ''}: no GitLab token Jumpmaster uses may carry sudo or admin_mode`,
      fix: `Revoke that token. ${newToken}`,
    };
  if (who === 'reviewer') {
    const author = await r.logins.author();
    if (author.ok && author.value === user)
      return {
        ...base,
        status: 'fail',
        summary: `the reviewer token is the same GitLab user as the author (${user}): GitLab never counts an author's approval of its own merge request`,
        // The reviewer is always its gitlab-pat (issue #1123): minting never makes its token.
        fix: `Create a second GitLab user (the reviewer bot), make it a Developer on the ${project}, and store its token in gitlab-pat/${zone.id}/reviewer.`,
      };
  }
  if (!a.permissions.push)
    return {
      ...base,
      status: 'fail',
      summary: `the ${who} user ${user} has ${level} access to the ${project}, below Developer`,
      fix: projectToken
        ? remint('Developer')
        : `Give ${user} the Developer role on the ${project} (Manage → Members).`,
    };
  if (who === 'reviewer' && a.permissions.maintain)
    return {
      ...base,
      status: 'fail',
      summary: `the reviewer user ${user} is ${level} on the ${project}: a Maintainer can edit the approval rules its own approval is checked against`,
      fix: projectToken
        ? remint('Developer')
        : `Give ${user} the Developer role instead of ${level} on the ${project}.`,
    };
  if (who === 'author' && a.permissions.admin)
    return {
      ...base,
      status: 'fail',
      summary: `the author user ${user} is Owner of the ${project}: no GitLab token Jumpmaster uses may be above Maintainer`,
      fix: projectToken
        ? remint('Developer')
        : `Give ${user} the Developer or Maintainer role instead of Owner on the ${project}.`,
    };
  if (a.scopes !== null && !a.scopes.includes('api'))
    return {
      ...base,
      status: 'fail',
      summary: `the ${who} token (user ${user}) lacks the api scope (it has: ${a.scopes.join(', ') || 'none'}): opening, commenting on, labelling and approving merge requests need api`,
      fix: newToken,
    };
  if (a.scopes === null)
    return {
      ...base,
      status: 'warn',
      summary: `${who} user ${user} has ${level} on the ${project}, but the token can't read its own scopes (GET /personal_access_tokens/self), so the scope check did not run`,
      fix: projectToken
        ? `Check by hand that the project access token in ${entry} has the api scope and neither sudo nor admin_mode (the project's Settings → Access tokens), or mint the zone's author token again (${mint}).`
        : `Check by hand that the token in ${entry} has the api scope and neither sudo nor admin_mode; a personal access token can read itself.`,
    };
  if (projectToken)
    return gitlabProjectTokenExpiry(d, base, a.tokenExpiresAt, {
      head: `${who} user ${user} has ${level} on the ${project} (token scopes: ${a.scopes.join(', ')})`,
      entry,
      mint,
    });
  const exp = expiryNote(a.tokenExpiresAt, d.now());
  const summary = `${who} user ${user} has ${level} on the ${project} (token scopes: ${a.scopes.join(', ')})${exp.note}`;
  if (exp.soon)
    return {
      ...base,
      status: 'warn',
      summary,
      fix: `Before then, create a replacement GitLab personal access token with the api scope (and neither sudo nor admin_mode), and ${store}.`,
    };
  return { ...base, status: 'pass', summary };
}

/**
 * A project access token's expiry (issue #1112): it rotates itself, so a far expiry passes and one
 * 6 days away or less means self-rotation has stalled. The expiry is the one the token reports.
 */
function gitlabProjectTokenExpiry(
  d: DoctorDeps,
  base: { id: string; zoneId: string; doc: string },
  expiresAt: string | null,
  o: { head: string; entry: string; mint: string },
): DoctorCheck {
  const note = expiresAt === null ? '' : `; the token expires ${expiresAt}`;
  const stalled =
    expiresAt !== null && Date.parse(expiresAt) - d.now().getTime() <= PROJECT_TOKEN_STALL_MS;
  if (stalled)
    return {
      ...base,
      status: 'warn',
      summary: `${o.head}${note}; it is the project access token in ${o.entry}, and self-rotation has not replaced it though it is 6 days or less from expiry`,
      fix: `Look in the server log for the rotation failure of ${o.entry}; if it persists, mint the zone's author token again with a short-lived bootstrap personal access token (${o.mint}, the bootstrap token on stdin).`,
    };
  return {
    ...base,
    status: 'pass',
    summary: `${o.head}${note}; it is the project access token in ${o.entry}, which rotates itself before it expires`,
  };
}

/** The repository role GitHub reports for an identity. */
function roleOf(a: Awaited<ReturnType<Forge['repoAccess']>>): string {
  const p = a.permissions;
  return p.admin ? 'admin' : p.maintain ? 'maintain' : p.push ? 'write' : p.pull ? 'read' : 'none';
}

/**
 * The app entry a zone's `who` role uses, when the role is an app role: its owner's GitHub App,
 * decryptable. Undefined for a PAT role, an undecryptable entry, or when no apps resolved.
 */
function appEntryFor(
  d: DoctorDeps,
  zone: DropZoneConfig,
  who: 'author' | 'reviewer',
): GitHubAppEntry | undefined {
  const apps = d.resolvedApps?.();
  if (!apps) return undefined;
  const r = credentialFor(zone, who, apps);
  if (r.ref.kind !== 'github-app' || r.problem) return undefined;
  const read = apps.get(r.ref.owner)?.[who];
  return read && read.source !== 'missing' ? read.entry : undefined;
}

/**
 * `forge.author` / `forge.reviewer` for an app role (spec §6, app column): the key against
 * `GET /app`, distinct apps, the app's grant on the repository, then the key's age. The
 * installation token's expiry is not the operator's to renew, so it is never reported. No line
 * holds the app id, the key, the JWT or a token.
 */
async function appIdentityCheck(
  d: DoctorDeps,
  zone: DropZoneConfig,
  r: ZoneReads,
  who: 'author' | 'reviewer',
  entry: GitHubAppEntry,
  base: { id: string; zoneId: string; doc: string },
): Promise<DoctorCheck> {
  const bot = `${entry.slug}[bot]`;
  const named = `the ${who} GitHub App ${entry.slug}`;
  const page = `${named}'s page on GitHub (Settings → Developer settings → GitHub Apps)`;
  const test = await testAppEntry(entry, {
    now: () => d.now().getTime(),
    ...(d.appApiBase ? { apiBase: d.appApiBase } : {}),
  });
  if (!test.ok) {
    const problem = test.problem;
    if (problem === APP_KEY_REJECTED || problem === APP_SIGN_FAILED)
      return {
        ...base,
        status: 'fail',
        summary:
          problem === APP_KEY_REJECTED
            ? `GitHub rejected the private key of ${named} (401): it is the wrong key or it was revoked`
            : `the private key of ${named} could not be used to sign`,
        fix: `Generate a new private key on ${page}, then import the app again with it.`,
      };
    if (problem === APP_ID_MISMATCH)
      return {
        ...base,
        status: 'fail',
        summary: `GitHub says the key of ${named} belongs to a different app than its entry's app id`,
        fix: `Re-import ${named} (System, Credentials) so its entry matches the app its key belongs to.`,
      };
    if (problem === APP_SLUG_MISMATCH)
      return {
        ...base,
        status: 'fail',
        summary: `GitHub names ${named} differently now: the app was renamed, so it no longer acts as ${bot}`,
        fix:
          who === 'author'
            ? `Re-import the app (System, Credentials) so its entry carries the new name, and add the old login ${bot} to project ${zone.id}'s authorLoginAliases so its open pull requests stay adopted.`
            : `Re-import the app (System, Credentials) so its entry carries the new name.`,
      };
    return {
      ...base,
      status: 'warn',
      summary: `could not test the key of ${named}: ${test.status === null ? 'GitHub did not answer' : `GitHub answered HTTP ${test.status}`}; the check did not run`,
      fix: 'Check the server can reach api.github.com, then run the doctor again.',
    };
  }
  if (who === 'reviewer') {
    const author = appEntryFor(d, zone, 'author');
    if (author && author.appId === entry.appId)
      return {
        ...base,
        status: 'fail',
        summary: `the reviewer and the author are the same GitHub App (${entry.slug}): GitHub never lets an app approve its own pull request`,
        fix: `Create a second GitHub App for the reviewer, install it on ${zone.repo}, and import it as ${zone.repo.split('/')[0]}'s reviewer app.`,
      };
  }
  const login = await r.logins[who]();
  if (!login.ok)
    return readFailed(base, who, 'read its own account (GET /user)', 'any valid token', login);
  const access = await r.access[who]();
  if (!access.ok)
    return readFailed(base, who, `read the repository ${zone.repo}`, 'Metadata: read', access);
  const a = access.value;
  const role = roleOf(a);
  const installation = `${named}'s installation (its page on GitHub → Install App → the account → Configure)`;
  if (who === 'reviewer') {
    const author = await r.logins.author();
    if (author.ok && author.value === login.value)
      return {
        ...base,
        status: 'fail',
        summary: `the reviewer is the same account as the author (${login.value}): GitHub never lets an account approve its own pull request`,
        fix: `Import a second GitHub App for the reviewer, and install it on ${zone.repo}.`,
      };
  }
  if (!a.permissions.push)
    return {
      ...base,
      status: 'fail',
      summary: `GitHub reports ${role} access to ${zone.repo} for ${named} (${bot}), not write`,
      fix: `Check ${installation} includes ${zone.repo}, and that the app grants Contents: Read and write (accept the new permissions on the installation if GitHub asks).`,
    };
  if (who === 'reviewer' && a.permissions.admin)
    return {
      ...base,
      status: 'fail',
      summary: `${named} (${bot}) has admin on ${zone.repo}: an admin can change the rules its own approval is checked against`,
      fix: `Remove the Administration permission from ${named} on its page, and accept the change on ${installation}.`,
    };
  const summary = `${who} app ${bot} has ${role} on ${zone.repo} (a GitHub App: tokens are minted per use, so there is no token expiry); app has push`;
  const warns: { summary: string; fix: string }[] = [];
  const imported = Date.parse(entry.importedAt);
  if (!Number.isNaN(imported) && d.now().getTime() - imported > APP_KEY_LIFE_DAYS * DAY_MS)
    warns.push({
      summary: `its private key was imported more than ${APP_KEY_LIFE_DAYS} days ago`,
      fix: `Generate a new private key on ${page}, import it, then delete the old key on the app's page.`,
    });
  warns.push(...(await grantWarns(r, zone, who, named, page)));
  if (warns.length === 0) return { ...base, status: 'pass', summary };
  return {
    ...base,
    status: 'warn',
    summary: [summary, ...warns.map((w) => w.summary)].join('; '),
    fix: warns.map((w) => w.fix).join(' '),
  };
}

/** How much a permission level allows, for comparing a grant with a manifest. */
const LEVEL_RANK: Record<string, number> = { read: 1, write: 2, admin: 3 };
const rankOf = (level: string | undefined): number =>
  level === undefined ? 0 : (LEVEL_RANK[level] ?? 0);

/**
 * An app role's installation grant against `APP_MANIFEST_PERMISSIONS` (spec §6, F9): what the
 * grant lacks or holds at a lower level, and what it holds beyond the manifest, each a warn.
 * `administration` and `workflows` are `forge.admin`'s. A read that fails or doesn't answer is a
 * warn; with no `installationGrant` dependency there is nothing to compare.
 */
async function grantWarns(
  r: ZoneReads,
  zone: DropZoneConfig,
  who: 'author' | 'reviewer',
  named: string,
  page: string,
): Promise<{ summary: string; fix: string }[]> {
  const granted = await r.grant[who]();
  if (granted === null) return [];
  if (!granted)
    return [
      {
        summary: `the installation grant of ${named} on ${zone.repo} could not be read, so it was not compared with the app's manifest`,
        fix: 'Check the server can reach api.github.com, then run the doctor again.',
      },
    ];
  const wanted = APP_MANIFEST_PERMISSIONS[who];
  const short: string[] = [];
  const extra: string[] = [];
  for (const [permission, level] of Object.entries(wanted)) {
    if (FORBIDDEN.has(permission)) continue;
    const has = Object.hasOwn(granted, permission) ? granted[permission] : undefined;
    if (rankOf(has) < rankOf(level))
      short.push(
        has === undefined
          ? `${permission} (missing; the manifest asks ${level})`
          : `${permission} (${has}; the manifest asks ${level})`,
      );
  }
  for (const [permission, level] of Object.entries(granted)) {
    if (FORBIDDEN.has(permission)) continue;
    const asked = Object.hasOwn(wanted, permission) ? wanted[permission] : undefined;
    if (rankOf(level) > rankOf(asked))
      extra.push(
        asked === undefined
          ? `${permission} (${level})`
          : `${permission} (${level}; the manifest asks ${asked})`,
      );
  }
  const owner = zone.repo.split('/')[0] ?? zone.repo;
  const out: { summary: string; fix: string }[] = [];
  if (short.length > 0)
    out.push({
      summary: `its installation grant on ${zone.repo} lacks what its manifest asks: ${short.join(', ')}`,
      fix: `The account owner ${owner} must accept the new permissions on ${named}'s installation (its page on GitHub → Install App → ${owner} → Configure → Review request); the app keeps the old grant until then.`,
    });
  if (extra.length > 0)
    out.push({
      summary: `its installation grant on ${zone.repo} holds more than its manifest asks: ${extra.join(', ')}`,
      fix: `Remove ${extra.map((e) => e.split(' ')[0]).join(', ')} from ${named} on ${page}, and accept the change on its installation.`,
    });
  return out;
}

/**
 * For a zone whose `who` credential is its owner's GitHub App: the recorded installation and
 * repository ids checked against the zone's repository (issue #267), as every mint checks them.
 * A refusal fails; a check that could not run warns. Undefined when the ids verify, or the zone
 * does not use the app for the role.
 */
async function appIdsProblem(
  d: DoctorDeps,
  zone: DropZoneConfig,
  who: 'author' | 'reviewer',
  base: { id: string; zoneId: string; doc: string },
): Promise<DoctorCheck | undefined> {
  const apps = d.resolvedApps?.();
  if (!apps || !d.verifiedInstallation) return undefined;
  const r = credentialFor(zone, who, apps);
  // An undecryptable entry is `credential.*`'s to report.
  if (r.ref.kind !== 'github-app' || r.problem) return undefined;
  try {
    await d.verifiedInstallation(zone, who);
    return undefined;
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    if (e instanceof InstallationCheckError && e.refused)
      return {
        ...base,
        status: 'fail',
        summary: message,
        fix: `Nothing mints for ${zone.repo} as the ${who} app until this is fixed. Install the ${who} GitHub App on ${zone.repo}, and set the project's githubApp installation id for the ${who} and its repository id to the ones GitHub gives ${zone.repo}.`,
      };
    return {
      ...base,
      status: 'warn',
      summary:
        e instanceof InstallationCheckError
          ? message
          : `${zone.id}: could not verify the ${who} app installation on ${zone.repo}`,
      fix: 'Run the doctor again; nothing mints for the project until the check passes.',
    };
  }
}

/** One finding of `forge.admin`: a status, the sentence for the summary, and its fix. */
type AdminFinding = { status: 'pass' | 'warn' | 'fail'; summary: string; fix?: string };

/**
 * How a role takes part in `forge.admin`: an app role (its usable entry), a PAT role, or an app
 * role whose entry can't be used, which `credential.*` reports and this check leaves alone.
 */
function adminRoleOf(
  d: DoctorDeps,
  zone: DropZoneConfig,
  who: 'author' | 'reviewer',
): { kind: 'app'; entry: GitHubAppEntry } | { kind: 'pat' } | { kind: 'unusable' } {
  const entry = appEntryFor(d, zone, who);
  if (entry) return { kind: 'app', entry };
  const apps = d.resolvedApps?.();
  if (apps && credentialFor(zone, who, apps).ref.kind === 'github-app') return { kind: 'unusable' };
  return { kind: 'pat' };
}

/** What `forge.admin` says on a GitLab zone, where the identity checks judge what it stands for. */
const GITLAB_ADMIN =
  'on GitLab the access-level ceiling (nothing above Maintainer) and the sudo and admin_mode scopes are checked by forge.author and forge.reviewer, and what Maintainer can reach is judged by forge.branch-rules (bot is admin)';

/**
 * `forge.admin` (spec §6, §4.3): a PAT author's admin role as before, and for each app role its
 * installation grant (no `administration` or `workflows`, at any level) and its bypass on each
 * ruleset, read with that app's token: `no` everywhere, except the author app on
 * `MERGE_RULESET`, which `forge.branch-rules` checks. A PAT reviewer adds nothing (its admin role
 * is `forge.reviewer`'s), and an unusable app entry adds nothing (`credential.*` reports it).
 */
async function adminCheck(d: DoctorDeps, zone: DropZoneConfig, r: ZoneReads): Promise<DoctorCheck> {
  const base = { id: 'forge.admin', zoneId: zone.id, doc: doc('tokens') };
  if (forgeKind(zone) === 'gitlab') return { ...base, status: 'skip', summary: GITLAB_ADMIN };
  const author = adminRoleOf(d, zone, 'author');
  const reviewer =
    zone.identity === 'starter' ? { kind: 'pat' as const } : adminRoleOf(d, zone, 'reviewer');
  // No app role: today's result, byte for byte.
  if (author.kind === 'pat' && reviewer.kind !== 'app') return patAdminCheck(zone, r);
  const findings: AdminFinding[] = [];
  if (author.kind === 'pat') {
    const { status, summary, fix } = await patAdminCheck(zone, r);
    findings.push({
      status: status === 'fail' || status === 'warn' ? status : 'pass',
      summary,
      ...(fix ? { fix } : {}),
    });
  }
  const passes: string[] = [];
  for (const [who, role] of [
    ['author', author],
    ['reviewer', reviewer],
  ] as const) {
    if (role.kind !== 'app') continue;
    const found = await appAdminFindings(zone, r, who, role.entry.slug);
    findings.push(...found);
    if (found.length === 0) passes.push(role.entry.slug);
  }
  if (findings.length === 0 && passes.length === 0)
    return {
      ...base,
      status: 'skip',
      summary: `the project's GitHub App entries can't be used, so their permissions were not checked; credential checks report why`,
    };
  const bad = findings.filter((f) => f.status !== 'pass');
  if (bad.length === 0)
    return { ...base, status: 'pass', summary: adminPassSummary(author, reviewer, findings) };
  const status = bad.some((f) => f.status === 'fail') ? 'fail' : 'warn';
  const fixes = [...new Set(bad.flatMap((f) => (f.fix ? [f.fix] : [])))];
  return {
    ...base,
    status,
    summary: bad.map((f) => f.summary).join('; '),
    ...(fixes.length > 0 ? { fix: fixes.join(' ') } : {}),
  };
}

/** The pass sentence: never a claim that the author app can bypass anything. */
function adminPassSummary(
  author: ReturnType<typeof adminRoleOf>,
  reviewer: ReturnType<typeof adminRoleOf>,
  findings: AdminFinding[],
): string {
  const merge = `${MERGE_RULESET}, which forge.branch-rules checks`;
  if (author.kind === 'app' && reviewer.kind === 'app')
    return `neither installation (${author.entry.slug}, ${reviewer.entry.slug}) has administration or workflows, and no app bypasses any ruleset except the author app on ${merge}`;
  const parts = findings.map((f) => f.summary);
  if (author.kind === 'app')
    parts.push(
      `the author installation (${author.entry.slug}) has neither administration nor workflows, and bypasses no ruleset other than ${merge}`,
    );
  if (reviewer.kind === 'app')
    parts.push(
      `the reviewer installation (${reviewer.entry.slug}) has neither administration nor workflows, and bypasses no ruleset`,
    );
  return parts.join('; ');
}

/**
 * One app role's `forge.admin` findings, none when it passes: its grant, then its bypass on each
 * ruleset. A read that fails is a warn that the check did not run, claiming nothing. No line
 * holds the app id, the key or a token: only the slug, permission names and ruleset names.
 */
async function appAdminFindings(
  zone: DropZoneConfig,
  r: ZoneReads,
  who: 'author' | 'reviewer',
  slug: string,
): Promise<AdminFinding[]> {
  const out: AdminFinding[] = [];
  const named = `the ${who} GitHub App ${slug}`;
  const access = await r.access[who]();
  const granted = access.ok ? access.value.grantedPermissions : undefined;
  if (!granted)
    out.push({
      status: 'warn',
      summary: `could not read the installation grant of ${named} on ${zone.repo}: the permission check did not run for that app`,
      fix: 'Run the doctor again in a few minutes.',
    });
  else
    for (const permission of FORBIDDEN) {
      if (!Object.hasOwn(granted, permission)) continue;
      out.push({
        status: 'fail',
        summary: `${named} is granted ${permission} (${granted[permission]}): no Jumpmaster app may hold administration or workflows`,
        fix: `Remove the ${permission} permission on ${slug}'s page (Settings → Developer settings → GitHub Apps → ${slug} → Permissions & events), then accept the change on its installation on ${zone.repo}.`,
      });
    }
  const read = (await r.rules())[who];
  const bypass = read?.kind === 'ok' ? read.rules.bypass : undefined;
  if (!bypass) {
    out.push({
      status: 'warn',
      summary: `could not read the rulesets' bypass lists as ${named}: the bypass check did not run for that app`,
      fix: `Check by hand: Settings → Rules → Rulesets → each ruleset → Bypass list; only the author app may be listed, and only on ${MERGE_RULESET}. Then run the doctor again.`,
    });
    return out;
  }
  for (const b of bypass) {
    // The author app's own reading on the merge ruleset is forge.branch-rules' to report.
    if (who === 'author' && b.name === MERGE_RULESET) continue;
    if (b.can === 'yes')
      out.push({
        status: 'fail',
        summary:
          b.name === MERGE_RULESET
            ? `${named} can bypass the ruleset ${b.name}: only the author app may`
            : `${named} can bypass the ruleset ${b.name} that guards ${zone.repo}`,
        fix: `Remove ${slug} from the bypass list of ${b.name} (Settings → Rules → Rulesets → ${b.name} → Bypass list).`,
      });
    else if (b.can === 'unknown')
      out.push({
        status: 'warn',
        summary: `could not tell whether ${named} can bypass the ruleset ${b.name}`,
        fix: `Check by hand: Settings → Rules → Rulesets → ${b.name} → Bypass list; ${slug} must not be on it.`,
      });
  }
  return out;
}

/** `forge.admin` for a PAT author: its repository role, as before app roles existed. */
async function patAdminCheck(zone: DropZoneConfig, r: ZoneReads): Promise<DoctorCheck> {
  const base = { id: 'forge.admin', zoneId: zone.id, doc: doc('tokens') };
  const [login, access] = await Promise.all([r.logins.author(), r.access.author()]);
  if (!access.ok)
    return readFailed(base, 'author', `read the repository ${zone.repo}`, 'Metadata: read', access);
  const who = login.ok ? login.value : 'the author account';
  const admin = access.value.permissions.admin;
  const starter = zone.identity === 'starter';
  if (admin && !zone.authorMayBeAdmin)
    return {
      ...base,
      status: 'fail',
      summary: `${who} (the author) is a repository admin: an admin's token could edit the ruleset that guards merges`,
      fix: starter
        ? `${PERSONAL_REPO_FIX(zone)} Otherwise give ${who} the Write role.`
        : `Give ${who} the Write role, or (when the owner's own account authors) set authorMayBeAdmin: true with a fine-grained author token limited to ${zone.repo}; merges then go through the reviewer.`,
    };
  if (admin) {
    // Admin-ness adds ruleset editing; a fine-grained token without Administration can't use it.
    const probe = await attempt(() => r.pair.author.probeAdministration());
    const status = probe.ok ? probe.value.status : probe.status;
    const limited = probe.ok && probe.value.rateLimited === true;
    const allowed = `${who} (the author) is a repository admin, allowed by authorMayBeAdmin: true (the path for a personal repository, whose owner is always an admin)${starter ? '' : '; merges go through the reviewer'}`;
    if (status === 403 || status === 404) {
      if (!limited)
        return {
          ...base,
          status: 'pass',
          summary: `${allowed}; its token has no Administration permission (an admin-only read was refused with HTTP ${status}), so it can't change the ruleset`,
        };
    }
    if (status !== null && status >= 200 && status < 300)
      return {
        ...base,
        status: 'warn',
        summary: `${allowed}, but its token has Administration permission (an admin-only read succeeded): it could change the ruleset that guards its own merges`,
        fix: `Edit the fine-grained author token (Settings → Developer settings → Fine-grained tokens): set Administration to No access, keep it limited to ${zone.repo}, and restart.`,
      };
    return {
      ...base,
      status: 'warn',
      summary: `${allowed}; could not check whether its token has Administration permission (${limited ? 'rate limit' : status === null ? 'no answer' : `HTTP ${status}`})`,
      fix: 'Run the doctor again in a few minutes; the author token must have no Administration permission.',
    };
  }
  if (zone.authorMayBeAdmin)
    return {
      ...base,
      status: 'warn',
      summary: `authorMayBeAdmin is true, but ${who} is not an admin: the setting relaxes a guard for nothing`,
      fix: 'Set authorMayBeAdmin: false in the project.',
    };
  return {
    ...base,
    status: 'pass',
    summary:
      zone.identity === 'starter'
        ? 'the author account is not a repository admin'
        : 'neither bot account is a repository admin',
  };
}

const PERMISSION_USE: Record<string, string> = {
  'Contents: read': 'compare branches and read files',
  'Issues: read': 'read ready issues and their labels',
  'Pull requests: read': 'read pull requests and reviews',
  'Commit statuses: read': 'read commit statuses (CI that reports statuses)',
};

/**
 * `forge.author-reads` / `forge.reviewer-reads`: the read probes, through the zone's forge pair.
 * `app` is the role's GitHub App entry when the role uses it (spec §6, app column): the same
 * probes on a minted token, plus check runs for the author, which an app forge reads directly with
 * no Actions-jobs fallback. Without `app`, the PAT texts, unchanged.
 */
async function readsCheck(
  zone: DropZoneConfig,
  r: ZoneReads,
  who: 'author' | 'reviewer',
  app?: GitHubAppEntry,
): Promise<DoctorCheck> {
  const base = { id: `forge.${who}-reads`, zoneId: zone.id, doc: doc('tokens') };
  if (who === 'reviewer' && zone.identity === 'starter')
    return { ...base, status: 'skip', summary: NO_REVIEWER, doc: doc('starter-mode') };
  if (forgeKind(zone) === 'gitlab')
    return {
      ...base,
      status: 'skip',
      summary: `on GitLab the api scope covers the reads, and forge.${who} checks it`,
    };
  if (app) return appReadsCheck(zone, r, who, app, base);
  const branch = await r.branch();
  const probed = await attempt(() =>
    (who === 'author' ? r.pair.author : reviewerOf(r.pair)).probeReads(branch),
  );
  if (!probed.ok) return readFailed(base, who, 'try its reads', 'Metadata: read', probed);
  const probes = new Map(probed.value.map((p) => [p.permission, p]));
  // The reviewer only reads pull requests and the repository; the author reads everything.
  const wanted =
    who === 'reviewer'
      ? ['Contents: read', 'Pull requests: read']
      : ['Contents: read', 'Issues: read', 'Pull requests: read', 'Commit statuses: read'];
  // A rate-limited 403 says nothing about permissions: it is a read that could not be tried.
  const refused = (p: ReadProbe | undefined) =>
    p !== undefined && !p.rateLimited && (p.status === 403 || p.status === 404);
  const wants = (p: ReadProbe) => (p.accepted ? ` (GitHub says it needs ${p.accepted})` : '');
  const unknown = probed.value.filter(
    (p) =>
      p.status === 401 ||
      p.rateLimited ||
      p.status === null ||
      (p.status !== null && p.status >= 500),
  );
  const v = TOKEN_VAR[who];
  if (unknown.some((p) => p.status === 401))
    return {
      ...base,
      status: 'fail',
      summary: `GitHub rejected the ${who} token (401): it is expired, revoked or mistyped`,
      fix: `Create a new token, write it to the file ${v}_FILE names, and restart the server.`,
    };
  const problems: string[] = [];
  const fixes: string[] = [];
  for (const name of wanted) {
    const p = probes.get(name);
    if (!refused(p)) continue;
    problems.push(
      `${name} refused (HTTP ${p?.status})${p ? wants(p) : ''}: the server uses it to ${PERMISSION_USE[name]}`,
    );
    fixes.push(name.replace(': read', ': Read-only'));
  }
  let ci = '';
  if (who === 'author') {
    const checks = probes.get('Checks: read');
    const actions = probes.get('Actions: read');
    if (refused(checks) && refused(actions)) {
      problems.push(
        `the server can't read CI results: check runs refused (HTTP ${checks?.status})${checks ? wants(checks) : ''} and Actions: read refused (HTTP ${actions?.status})${actions ? wants(actions) : ''}, the fallback it reads CI jobs through`,
      );
      fixes.push(
        'Checks: Read-only (or Actions: Read-only, which the server then reads CI jobs through)',
      );
    } else if (refused(checks)) {
      ci =
        '; CI is read through Actions jobs, since check runs are refused (checks from apps other than GitHub Actions are then not visible; Checks: Read-only on the token would show them)';
    }
  }
  if (problems.length > 0)
    return {
      ...base,
      status: 'fail',
      summary: problems.join('; '),
      fix: `Give the ${who} token ${[...new Set(fixes)].join(', ')} on ${zone.repo} (Settings → Developer settings → Fine-grained tokens → the token → Repository permissions).`,
    };
  if (unknown.length > 0)
    return {
      ...base,
      status: 'warn',
      summary: `could not try ${unknown.map((p) => p.permission).join(', ')} (${unknown.map((p) => (p.rateLimited ? 'rate limit' : p.status === null ? 'no answer' : `HTTP ${p.status}`)).join(', ')}); the check did not finish`,
      fix: 'Run the doctor again in a few minutes.',
    };
  // GitHub lets any token read a public repository, so there a 200 proves only that the token works.
  const access = await r.access[who]();
  if (access.ok && !access.value.private)
    return {
      ...base,
      status: 'pass',
      summary: `the ${who} token works, and ${zone.repo} is public, so every read succeeds with any token: this proves the token works, not its permissions; a missing Contents, Issues or Pull requests permission shows at the first push or filing${ci}`,
    };
  return {
    ...base,
    status: 'pass',
    summary: `the ${who} token can make every read the server relies on (${wanted.join(', ')})${ci}`,
  };
}

const READ_PERMISSION_USE: Record<string, string> = {
  ...PERMISSION_USE,
  'Checks: read': 'read check runs (CI results)',
};

/** A rate-limited 403 says nothing about permissions: it is a read that could not be tried. */
const refusedRead = (p: ReadProbe | undefined): p is ReadProbe =>
  p !== undefined && !p.rateLimited && (p.status === 403 || p.status === 404);

/**
 * The reads check for an app role: the PAT check's probes and wanted lists, plus `Checks: read`
 * for the author, since an app forge reads check runs directly. The `Actions: read` probe is
 * ignored. The reviewer's probes run on the server's reviewer token, which spec §4.2 narrows to
 * `pull_requests: write` (issue #522): only `Pull requests: read` is judged from them, and the
 * app's `contents: read` (what drops use) is judged from its installation grant when it can be
 * read. No line holds the app id, the key or a token: only the slug and permission names.
 */
async function appReadsCheck(
  zone: DropZoneConfig,
  r: ZoneReads,
  who: 'author' | 'reviewer',
  app: GitHubAppEntry,
  base: { id: string; zoneId: string; doc: string },
): Promise<DoctorCheck> {
  const named = `the ${who} GitHub App ${app.slug}`;
  const branch = await r.branch();
  const probed = await attempt(() =>
    (who === 'author' ? r.pair.author : reviewerOf(r.pair)).probeReads(branch),
  );
  if (!probed.ok) return readFailed(base, who, 'try its reads', 'Metadata: read', probed);
  // The reviewer's minted server token carries pull_requests alone (spec §4.2), so its other
  // probes are refused on a private repository whatever the app is granted: they prove nothing.
  const required =
    who === 'reviewer'
      ? ['Pull requests: read']
      : [
          'Contents: read',
          'Issues: read',
          'Pull requests: read',
          'Commit statuses: read',
          'Checks: read',
        ];
  // Only the reads the app needs count: Actions: read is no fallback on an app forge.
  const relevant = probed.value.filter((p) => required.includes(p.permission));
  const probes = new Map(relevant.map((p) => [p.permission, p]));
  const wants = (p: ReadProbe) => (p.accepted ? ` (GitHub says it needs ${p.accepted})` : '');
  const unknown = relevant.filter(
    (p) => p.status === 401 || p.rateLimited || p.status === null || p.status >= 500,
  );
  // A 401 refuses the token itself, whatever it is narrowed to.
  const tokenRefused = probed.value.some(
    (p) =>
      p.status === 401 && (required.includes(p.permission) || p.permission === 'Contents: read'),
  );
  if (tokenRefused)
    return {
      ...base,
      status: 'fail',
      summary: `GitHub refused the minted token of ${named} (401)`,
      fix: `Tokens for the app are minted per use, so there is none to replace: run the doctor again, and check forge.${who} (the app's private key and its installation on ${zone.repo}).`,
    };
  const problems: string[] = [];
  const fixes: string[] = [];
  for (const name of required) {
    const p = probes.get(name);
    if (!refusedRead(p)) continue;
    problems.push(
      name === 'Checks: read'
        ? `the server can't read CI results: check runs refused (HTTP ${p.status})${wants(p)}, and on an app forge the server reads CI through check runs alone`
        : `${name} refused (HTTP ${p.status})${wants(p)}: the server uses it to ${READ_PERMISSION_USE[name]}`,
    );
    fixes.push(name.replace(': read', ': Read-only'));
  }
  // The reviewer app's contents read, from its installation grant: no token wider than §4.2's.
  const proven = [...required];
  let grantNote = '';
  if (who === 'reviewer') {
    const granted = await r.grant.reviewer();
    if (granted === null || granted === undefined)
      grantNote = `; Contents: read, which drops use, is not proven here: the server's reviewer token is narrowed to pull requests, and the app's installation grant ${granted === null ? 'is not read by this server' : 'could not be read (forge.reviewer says more)'}`;
    else if (rankOf(Object.hasOwn(granted, 'contents') ? granted.contents : undefined) < 1) {
      problems.push(
        `Contents: read is missing from its installation grant on ${zone.repo}: drops use it to ${READ_PERMISSION_USE['Contents: read']}`,
      );
      fixes.push('Contents: Read-only');
    } else {
      proven.unshift('Contents: read');
      grantNote = ' (Contents: read from its installation grant)';
    }
  }
  if (problems.length > 0)
    return {
      ...base,
      status: 'fail',
      summary: `${named}: ${problems.join('; ')}`,
      fix: `Add ${fixes.join(', ')} to ${named} on its page (Settings → Developer settings → GitHub Apps → ${app.slug} → Permissions & events), then have the account owner accept the new permissions on the installation on ${zone.repo}.`,
    };
  if (unknown.length > 0)
    return {
      ...base,
      status: 'warn',
      summary: `could not try ${unknown.map((p) => p.permission).join(', ')} (${unknown.map((p) => (p.rateLimited ? 'rate limit' : p.status === null ? 'no answer' : `HTTP ${p.status}`)).join(', ')}); the check did not finish`,
      fix: 'Run the doctor again in a few minutes.',
    };
  const access = await r.access[who]();
  if (access.ok && !access.value.private)
    return {
      ...base,
      status: 'pass',
      summary: `${named} works, and ${zone.repo} is public, so every read succeeds with any token: this proves the app's token works, not its permissions; a missing Contents, Issues or Pull requests permission shows at the first push or filing`,
    };
  return {
    ...base,
    status: 'pass',
    summary:
      who === 'reviewer'
        ? `${named} can make the reads it relies on: ${proven.join(', ')}${grantNote}`
        : `${named} can make every read the server relies on (${required.join(', ')})`,
  };
}

/** The starter-mode fix for an admin author: the path for a personal repository, in plain words. */
const PERSONAL_REPO_FIX = (zone: DropZoneConfig): string =>
  `On a personal repository the owner is always an admin, and only the owner's account can make a fine-grained token for it, so starter mode runs with your own account: set authorMayBeAdmin: true on the project, and keep the author token fine-grained, limited to ${zone.repo}, with no Administration or Workflows permission (the doctor's forge.admin check tries an admin-only read to confirm it).`;

const RULE_FIX: [RegExp, (zone: DropZoneConfig, branch: string) => string][] = [
  [
    /^no ruleset$/,
    (z, b) =>
      z.identity === 'starter'
        ? `Create a branch ruleset targeting ${b} (Settings → Rules → Rulesets → New branch ruleset), enforcement Active, with Require a pull request before merging (0 approvals) and Require status checks to pass (each check with GitHub Actions as the source); leave the bypass list without the author account.`
        : `Create a branch ruleset targeting ${b} (Settings → Rules → Rulesets → New branch ruleset), enforcement Active, with Require a pull request before merging (1 approval, dismiss stale approvals) and Require status checks to pass; leave the bypass list without the bot accounts.`,
  ],
  [
    /^approvals required in starter mode$/,
    () =>
      'In the pull request rule, set Required approvals to 0: in starter mode no second account can approve, so GitHub would refuse every merge (or add a reviewer identity and switch the project to two-bot).',
  ],
  [
    /^required check not from GitHub Actions: /,
    () =>
      'Edit each such required check in the ruleset and select GitHub Actions as its source: in starter mode a required Actions check is what stands between the author token and a merge.',
  ],
  [/^approvals < 1$/, () => 'In the pull request rule, set Required approvals to 1 or more.'],
  [
    /^stale approvals not dismissed$/,
    () =>
      'In the pull request rule, turn on Dismiss stale pull request approvals when new commits are pushed.',
  ],
  [
    /^bot can bypass$/,
    () =>
      "Remove the bot accounts, and any role, team or app they hold, from the ruleset's bypass list.",
  ],
  [
    /^bot is admin$/,
    (z) =>
      z.identity === 'starter'
        ? PERSONAL_REPO_FIX(z)
        : 'Give the bot accounts the Write role instead of Admin (see forge.admin).',
  ],
  [
    /^required check not pinned: /,
    () =>
      'Edit each unpinned required check in the ruleset and select GitHub Actions as the source, so no other app or status can satisfy it.',
  ],
  [
    /^no required checks$/,
    () =>
      'Add your CI job as a required status check in the ruleset (select GitHub Actions as the source), or set ciRequired: false in the project until CI exists.',
  ],
  [
    /^unsupported rule: /,
    (_z, b) =>
      `Jumpmaster merges through the API, which a merge queue or required deployment blocks: remove those rules from the rulesets covering ${b}.`,
  ],
  [
    /^no pull request rule$/,
    () => 'Add the Require a pull request before merging rule to the ruleset.',
  ],
];

/**
 * The author app's slug when both roles are GitHub Apps (a two-app zone, issue #436), whose
 * merges are fenced by the `jumpmaster-merge` ruleset; undefined for hybrid, PAT and starter zones.
 */
function twoAppAuthorOf(d: DoctorDeps, zone: DropZoneConfig): string | undefined {
  const apps = d.resolvedApps?.();
  if (!apps || !isAppAuthorZone(zone, apps) || !isAppReviewerZone(zone, apps)) return undefined;
  const read = apps.get(zone.repo.split('/')[0]?.toLowerCase() ?? '')?.author;
  return read && read.source !== 'missing' ? read.entry.slug : 'the author app';
}

const mergeRulesetFix = (author: string, branch: string): string =>
  `Open Settings → Rules → Rulesets → New branch ruleset (or edit the existing one): name it ${MERGE_RULESET}, set Enforcement status to Active, target the default branch (${branch}), tick only Restrict updates, then add the author app (${author}) and Repository admin to its Bypass list.`;

/**
 * A two-app zone's `jumpmaster-merge` problems, read from the author's per-ruleset bypass list:
 * no CODEOWNERS line can name the reviewer app, so only this ruleset stops a foreign approval
 * from leading to a merge. Null when the author read has no bypass list.
 */
function mergeRulesetFails(read: BranchRulesRead): string[] | null {
  const bypass = read.kind === 'ok' ? read.rules.bypass : undefined;
  if (!bypass) return null;
  // Every active ruleset named jumpmaster-merge counts (one may come from the organization), the
  // same entries onlyMergeBypass reads (issue #555).
  const entries = bypass.filter((b) => b.name === MERGE_RULESET);
  if (entries.length === 0)
    return [
      `no ${MERGE_RULESET} ruleset: anyone with write access can merge an approved pull request`,
    ];
  const out: string[] = [];
  if (entries.some((b) => !b.restrictUpdatesOnly))
    out.push(`${MERGE_RULESET} must hold only the Restrict updates rule`);
  if (entries.some((b) => b.can === 'no'))
    out.push(
      `the author app can't bypass ${MERGE_RULESET}: the author app must be on its bypass list or nothing merges`,
    );
  return out;
}

/**
 * Whether a two-app zone's `bot can bypass` comes only from the author app's bypass of a
 * `jumpmaster-merge` that holds more than Restrict updates (issue #478): the fix there is to
 * untick the extra rules, never to take the author app off the bypass list.
 */
function onlyMergeBypass(rules: {
  author: BranchRulesRead;
  reviewer: BranchRulesRead | null;
}): boolean {
  const a = rules.author.kind === 'ok' ? rules.author.rules : null;
  const rv = rules.reviewer?.kind === 'ok' ? rules.reviewer.rules : null;
  if (!a || a.asApp !== true || !a.bypass || !rv || rv.viewerCanBypass) return false;
  const offending = a.bypass.filter(
    (b) => b.can === 'yes' && !(b.name === MERGE_RULESET && b.restrictUpdatesOnly),
  );
  return offending.length > 0 && offending.every((b) => b.name === MERGE_RULESET);
}

const GL_PROTECTED = 'Settings → Repository → Protected branches';
const GL_APPROVALS = 'Settings → Merge requests → Merge request approvals';

/**
 * The guard's problem labels in GitLab words, for a GitLab zone's fail summary (issue #816). The
 * labels themselves stay the guard's; only what the operator reads changes.
 */
const GITLAB_PROBLEM: Record<string, string> = {
  'no ruleset': 'the branch is not protected',
  'no pull request rule': 'the bot can push to the branch without a merge request',
  'bot can bypass': 'a bot is allowed to push to the branch',
  'bot is admin': 'a bot is a Maintainer or Owner',
  'approvals < 1': 'no approval rule requires an approval',
  'stale approvals not dismissed': 'approvals are not removed when a commit is added',
  'approvals required in starter mode': 'an approval rule requires approvals in starter mode',
  'no required checks': 'pipelines are not required to succeed',
};
const GITHUB_WORDS = /ruleset|GitHub|pull request|fine-grained|JM_GITHUB_/i;
const gitlabProblem = (p: string): string =>
  GITLAB_PROBLEM[p] ?? (GITHUB_WORDS.test(p) ? 'another rule problem' : p);

/** The GitLab fix for one of the guard's problem labels; undefined for a label with none. */
function gitlabRuleFix(p: string, zone: DropZoneConfig, b: string): string | undefined {
  const starter = zone.identity === 'starter';
  const pushNoOne = `On the protected branch ${b} (${GL_PROTECTED}), set Allowed to push and merge to No one, so every change reaches ${b} through a merge request.`;
  switch (p) {
    case 'no ruleset': {
      const approvals = starter
        ? ''
        : ` Then add an approval rule requiring 1 approval on ${b} and turn on Remove all approvals when a commit is added (${GL_APPROVALS}).`;
      const pipeline =
        starter || zone.ciRequired
          ? ' Turn on Pipelines must succeed (Settings → Merge requests).'
          : '';
      return `Protect ${b} (${GL_PROTECTED}): Allowed to merge Developers + Maintainers, Allowed to push and merge No one.${approvals}${pipeline}`;
    }
    case 'approvals < 1':
      return `Add an approval rule on ${b} requiring 1 approval or more, or raise the existing one's required approvals (${GL_APPROVALS}).`;
    case 'stale approvals not dismissed':
      return `Turn on Remove all approvals when a commit is added (${GL_APPROVALS}).`;
    case 'approvals required in starter mode':
      return `Set each approval rule covering ${b} to 0 required approvals (${GL_APPROVALS}): in starter mode no second user can approve, so GitLab would refuse every merge (or add a reviewer identity and switch the project to two-bot).`;
    case 'bot can bypass':
    case 'no pull request rule':
      return pushNoOne;
    case 'bot is admin':
      return `Give the ${starter ? 'author bot user' : 'bot users'} the Developer role, not Maintainer or Owner (Project → Manage → Members).`;
    case 'no required checks':
      return starter
        ? 'Turn on Pipelines must succeed (Settings → Merge requests): in starter mode a required pipeline is what stands between the author token and a merge.'
        : 'Turn on Pipelines must succeed (Settings → Merge requests), or set ciRequired: false in the project until CI exists.';
    default:
      return undefined;
  }
}

/**
 * `forge.branch-rules` on a GitLab zone (issue #816): the guard's judgment, as on GitHub, worded for
 * GitLab — protected branches, approval rules and "Pipelines must succeed" — with no GitHub plan,
 * ruleset or variable in any line.
 */
async function gitlabBranchRulesCheck(
  zone: DropZoneConfig,
  r: ZoneReads,
  base: { id: string; zoneId: string; doc: string },
  branch: string,
): Promise<DoctorCheck> {
  if (!zone.requireBranchProtection)
    return {
      ...base,
      status: 'warn',
      summary: `branch-protection checks are off for ${branch} (requireBranchProtection: false): Jumpmaster merges whatever passes its own guards, and nothing on GitLab stops a direct push`,
      fix: `Protect ${branch} (${GL_PROTECTED}) with Allowed to push and merge set to No one, and set requireBranchProtection: true.`,
    };
  const rules = await r.rules();
  const unreachable = (['author', 'reviewer'] as const).filter(
    (who) => rules[who]?.kind === 'unreachable',
  );
  if (unreachable.length > 0) {
    const tokens = unreachable.map((who) => `the ${who} token`).join(' and ');
    const entries = unreachable.map((who) => `gitlab-pat/${zone.id}/${who}`).join(' and ');
    return {
      ...base,
      status: 'fail',
      summary: `${tokens} can't read the protection of ${branch} on ${zone.repo}: GitLab refused its read of the protected branches or of its bot user's member level on the project, so the rules can't be checked`,
      fix: `Check that the token in ${entries} has the api scope and that its bot user has at least the Developer role on ${zone.repo} (Project → Manage → Members); store a new token in the entry if needed, then run the doctor again.`,
    };
  }
  const problems = branchProtectionProblems(rules, zone);
  const tlsWho = rules.tls[0];
  if (problems === null && tlsWho !== undefined)
    return {
      ...base,
      ...gitlabTlsUntrusted(tlsWho, `read the branch rules for ${branch}`, gitlabTarget(zone)),
    };
  if (problems === null)
    return {
      ...base,
      status: 'warn',
      summary: `could not read the branch rules for ${branch} (GitLab was rate-limited or unavailable); the check did not run`,
      fix: `Check the server can reach ${zone.gitlab?.baseUrl ?? 'the GitLab instance'}, then run the doctor again in a few minutes.`,
    };
  for (const read of [rules.author, rules.reviewer])
    if (read?.kind === 'ok' && read.rules.requiresPullRequest === false)
      if (!problems.includes('no pull request rule')) problems.push('no pull request rule');
  if (problems.length > 0) {
    const fixes = [...new Set(problems.flatMap((p) => gitlabRuleFix(p, zone, branch) ?? []))];
    return {
      ...base,
      status: 'fail',
      summary: `the rules on ${branch} are unsafe for unattended merges: ${[...new Set(problems.map(gitlabProblem))].join('; ')}`,
      ...(fixes.length > 0 ? { fix: fixes.join(' ') } : {}),
    };
  }
  const ok = rules.author.kind === 'ok' ? rules.author.rules : null;
  const pipeline = ok?.requiredChecks.includes('pipeline')
    ? 'the pipeline must succeed'
    : 'no pipeline is required';
  if (zone.identity === 'starter')
    return {
      ...base,
      status: 'pass',
      summary: `${branch} is protected and requires a merge request, with no approval (starter mode), and ${pipeline}; the author can't push to the branch`,
    };
  // GitLab Free refuses approval rules: the guard waives the approval checks (ruling 120), so
  // the merge rests on the reviewer bot's verdict alone. Safe enough to run, worth a warning.
  if (
    [rules.author, rules.reviewer].some(
      (read) => read?.kind === 'ok' && read.rules.approvalRules === 'unavailable',
    )
  )
    return {
      ...base,
      status: 'warn',
      summary: `${branch} is otherwise safe, but GitLab enforces no approval on this project (approval rules need a paid GitLab tier), so Jumpmaster merges on its reviewer bot's verdict alone`,
      fix: `On a GitLab tier that offers approval rules, add an approval rule requiring 1 approval on ${branch} and turn on resetting approvals on push (Settings → Merge requests → Merge request approvals); or accept this warning.`,
    };
  const n = ok?.requiredApprovals ?? 1;
  return {
    ...base,
    status: 'pass',
    summary: `${branch} is protected and requires a merge request with ${n} approval${n === 1 ? '' : 's'} counted from its approval rules, removes approvals when a commit is added, ${pipeline}, and neither bot can push to the branch`,
  };
}

async function branchRulesCheck(
  d: DoctorDeps,
  zone: DropZoneConfig,
  r: ZoneReads,
): Promise<DoctorCheck> {
  const base = { id: 'forge.branch-rules', zoneId: zone.id, doc: doc('branch-rules') };
  const branch = await r.branch();
  if (forgeKind(zone) === 'gitlab') return gitlabBranchRulesCheck(zone, r, base, branch);
  if (!zone.requireBranchProtection)
    return {
      ...base,
      status: 'warn',
      summary: `branch-protection checks are off for ${branch} (requireBranchProtection: false): Jumpmaster merges whatever passes its own guards, and nothing on GitHub stops a direct push`,
      fix: 'Add a branch ruleset and set requireBranchProtection: true.',
    };
  const rules = await r.rules();
  // The rules read, but the token was refused the repository's permission read: say so, not "no
  // ruleset" (whose fix would have the operator create a ruleset they already have).
  const unreachable = (['author', 'reviewer'] as const).filter(
    (who) => rules[who]?.kind === 'unreachable',
  );
  if (unreachable.length > 0) {
    const tokens = unreachable.map((who) => `the ${who} token`).join(' and ');
    const vars = unreachable.map((who) => TOKEN_VAR[who]).join(' and ');
    return {
      ...base,
      status: 'fail',
      summary: `${tokens} can't reach the repository ${zone.repo}: it reads the rules on ${branch}, but GitHub refuses its read of the account's permission on the repository, so the rules can't be checked`,
      fix: `Add ${zone.repo} to the repository access of ${tokens} (${vars}): for a fine-grained token, edit it on GitHub (Settings → Developer settings → Fine-grained tokens) and choose Only select repositories with ${zone.repo} included, or All repositories.`,
    };
  }
  const problems = branchProtectionProblems(rules, zone);
  // GitHub offers rulesets on a private repository only on a paid plan.
  const access = await r.access.author();
  const paid =
    access.ok && access.value.private
      ? ' Rulesets on a private repository need a paid plan: GitHub Pro for a personal account, GitHub Team for an organization. Without one, make the repository public or move it to an organization on a paid plan.'
      : '';
  if (problems === null)
    return {
      ...base,
      status: 'warn',
      summary: `could not read the branch rules for ${branch} (GitHub was rate-limited or unavailable); the check did not run`,
      fix: `Run the doctor again in a few minutes.${paid}`,
    };
  for (const read of [rules.author, rules.reviewer])
    if (read?.kind === 'ok' && read.rules.requiresPullRequest === false)
      if (!problems.includes('no pull request rule')) problems.push('no pull request rule');
  const twoApp = zone.identity === 'starter' ? undefined : twoAppAuthorOf(d, zone);
  // The author app bypassing a jumpmaster-merge that holds extra rules is a merge-ruleset problem,
  // not a "bot can bypass" one (issue #478): its fix keeps the author app on the bypass list.
  // "bot can bypass" goes only when the merge-ruleset problems that replace it are non-empty, so
  // the check never passes while the merge guard would park for it (issue #555).
  const mergeBypassFails =
    twoApp !== undefined && problems.includes('bot can bypass') && onlyMergeBypass(rules)
      ? (mergeRulesetFails(rules.author) ?? [])
      : [];
  const mergeBypass = mergeBypassFails.length > 0;
  if (mergeBypass) problems.splice(problems.indexOf('bot can bypass'), 1);
  if (problems.length === 0) {
    const ok = rules.author.kind === 'ok' ? rules.author.rules : null;
    const mergeFails = twoApp === undefined ? [] : mergeRulesetFails(rules.author);
    if (mergeFails && mergeFails.length > 0)
      return {
        ...base,
        status: 'fail',
        summary: `${branch}: ${mergeFails.join('; ')}`,
        fix: mergeRulesetFix(twoApp ?? 'the author app', branch),
      };
    // An unreadable bypass is never read as "cannot bypass": it is a warn naming how to check.
    const unknown = [
      ...new Set(
        [rules.author, rules.reviewer].flatMap((read) =>
          read?.kind === 'ok'
            ? (read.rules.bypass ?? []).filter((b) => b.can === 'unknown').map((b) => b.name)
            : [],
        ),
      ),
    ];
    if (unknown.length > 0)
      return {
        ...base,
        status: 'warn',
        summary: `${branch} is otherwise safe, but GitHub did not say whether the bots can bypass ${unknown.length === 1 ? 'the ruleset' : 'the rulesets'} ${unknown.join(', ')} (no current_user_can_bypass and no bypass list in its answer)`,
        fix: `${unknown.map((n) => `Open Settings → Rules → Rulesets → ${n} → Bypass list`).join('; ')}, and check that the app is listed only on ${MERGE_RULESET}, and only for the author app.`,
      };
    // GitLab Free refuses approval rules: the guard waives the approval checks (ruling 120), so
    // the merge rests on the reviewer bot's verdict alone. Safe enough to run, worth a warning.
    if (
      zone.identity !== 'starter' &&
      [rules.author, rules.reviewer].some(
        (read) => read?.kind === 'ok' && read.rules.approvalRules === 'unavailable',
      )
    )
      return {
        ...base,
        status: 'warn',
        summary: `${branch} is otherwise safe, but GitLab enforces no approval on this project (approval rules need a paid GitLab tier), so Jumpmaster merges on its reviewer bot's verdict alone`,
        fix: `On a GitLab tier that offers approval rules, add an approval rule requiring 1 approval on ${branch} and turn on resetting approvals on push (Settings → Merge requests → Merge request approvals); or accept this warning.`,
      };
    if (twoApp !== undefined && mergeFails === null)
      return {
        ...base,
        status: 'warn',
        summary: `${branch} is otherwise safe, but GitHub gave no per-ruleset bypass list for the author app, so the ${MERGE_RULESET} ruleset can't be checked`,
        fix: `Open Settings → Rules → Rulesets → ${MERGE_RULESET} and check that it is Active on ${branch}, holds only Restrict updates, and lists only the author app (${twoApp}) and Repository admin on its Bypass list. If it is missing: ${mergeRulesetFix(twoApp, branch)}`,
      };
    if (twoApp !== undefined)
      return {
        ...base,
        status: 'pass',
        summary: `${branch} requires a pull request with ${ok?.requiredApprovals ?? 1}+ approval(s), dismisses stale approvals, pins its required checks (${ok?.requiredChecks.join(', ') || 'none'}); the reviewer can't bypass, and only the author app and admins can merge, through ${MERGE_RULESET}`,
      };
    if (zone.identity === 'starter')
      return {
        ...base,
        status: 'pass',
        summary: `${branch} requires a pull request and required checks pinned to GitHub Actions (${ok?.requiredChecks.join(', ') || 'none'}), with no approval (starter mode), and the author can't bypass`,
      };
    return {
      ...base,
      status: 'pass',
      summary: `${branch} requires a pull request with ${ok?.requiredApprovals ?? 1}+ approval(s), dismisses stale approvals, pins its required checks (${ok?.requiredChecks.join(', ') || 'none'}), and neither bot can bypass`,
    };
  }
  const fixes = [
    ...new Set(
      problems.flatMap((p) =>
        RULE_FIX.filter(([re]) => re.test(p)).map(([, f]) => f(zone, branch)),
      ),
    ),
  ];
  if (mergeBypass && twoApp !== undefined) {
    problems.push(...mergeBypassFails);
    fixes.push(mergeRulesetFix(twoApp, branch));
  }
  return {
    ...base,
    status: 'fail',
    summary: `the rules on ${branch} are unsafe for unattended merges: ${problems.join('; ')}`,
    fix: `${fixes.join(' ')}${problems.includes('no ruleset') ? paid : ''}`,
  };
}

const CODEOWNERS_PATHS = ['.github/CODEOWNERS', 'CODEOWNERS', 'docs/CODEOWNERS'];

/**
 * `forge.codeowners`. `app` is the reviewer app's slug in an app-reviewer zone (§5.2, §6): an app
 * can't be a code owner (F14), so there nothing but the protected paths may have an owner.
 */
async function codeownersCheck(
  zone: DropZoneConfig,
  r: ZoneReads,
  app?: string,
  twoApp = false,
): Promise<DoctorCheck> {
  if (forgeKind(zone) === 'gitlab') return gitlabCodeownersCheck(zone, r);
  const base = { id: 'forge.codeowners', zoneId: zone.id, doc: doc('branch-rules') };
  const rules = await r.rules();
  const required = [rules.author, rules.reviewer].some(
    (x) => x?.kind === 'ok' && x.rules.requireCodeOwnerReview === true,
  );
  const parks =
    'Jumpmaster parks every pull request that touches a protected path for you to review and merge by hand';
  if (zone.identity === 'starter')
    return required
      ? {
          ...base,
          status: 'warn',
          summary: `the rules require a code owner's review, which starter mode can never give: you are the author and the only code owner, and GitHub never lets an author approve their own pull request, so a pull request touching owned paths waits for good. ${parks}, which is the human review in starter mode`,
          fix: 'Turn off Require review from Code Owners in the ruleset (the generated starter ruleset has it off), or add a reviewer identity.',
        }
      : {
          ...base,
          status: 'pass',
          summary: `the rules do not require a code owner review, as starter mode needs: ${parks}`,
        };
  if (!required)
    return { ...base, status: 'pass', summary: 'the rules do not require a code owner review' };
  const branch = await r.branch();
  if (app !== undefined) {
    const read = await readCodeowners(r, branch);
    if (!read.ok) return readFailed(base, 'author', `read ${read.path}`, 'Contents: read', read);
    return appCodeownersCheck(base, zone, app, read.text, twoApp);
  }
  const reviewer = await r.logins.reviewer();
  if (!reviewer.ok)
    return readFailed(base, 'reviewer', 'read its own account', 'any valid token', reviewer);
  const read = await readCodeowners(r, branch);
  if (!read.ok) return readFailed(base, 'author', `read ${read.path}`, 'Contents: read', read);
  const text = read.text;
  const github = githubSetupHref(zone.id);
  if (text === null)
    return {
      ...base,
      status: 'warn',
      summary:
        "the rules require a code owner's review, and there is no CODEOWNERS file: nobody owns the protected paths on GitHub, so GitHub asks no person to review them",
      fix: `Create .github/CODEOWNERS naming people (you, and anyone else who may approve) for the protected paths, and the reviewer bot for everything else: the text is on ${github}.`,
    };
  // By path (§7.4): a protected path's owners are the human review, so people only; every other
  // owned path needs the reviewer bot, or GitHub refuses the merge of any pull request touching it.
  const found = codeownersFindings(text, zone, reviewer.value);
  const at = (f: { line: number; pattern: string }) => `line ${f.line} (${f.pattern})`;
  if (found.fail.length > 0)
    return {
      ...base,
      status: 'fail',
      summary: `the rules require a code owner's review, and CODEOWNERS ${found.fail.map(at).join(', ')} names only people: every pull request touching those paths waits for a person, so nothing Jumpmaster approves can merge`,
      fix: `In CODEOWNERS, name @${reviewer.value} on ${found.fail.length === 1 ? 'that line' : 'those lines'} (the protected lines after it stay people-only; the last match wins), or turn code-owner review off. The generated text is on ${github}.`,
    };
  const notes = [
    ...found.unknown.map(
      (u) =>
        `${at(u)} names a team or an e-mail: if @${reviewer.value} is not a member, nothing merges; name @${reviewer.value} on the line to be sure`,
    ),
    ...found.warn
      .filter((w) => w.why === 'bot-owns-protected')
      .map(
        (w) =>
          `the reviewer account ${reviewer.value} owns ${w.glob} through line ${w.line} (${w.pattern}): its approval would satisfy the review GitHub requires from a person there`,
      ),
    ...(found.warn.some((w) => w.why === 'unowned')
      ? [
          `no line owns ${found.warn
            .filter((w) => w.why === 'unowned')
            .map((w) => w.glob)
            .join(
              ', ',
            )} (or the last line that matches names no owner): GitHub asks no person for those protected paths`,
        ]
      : []),
  ];
  if (notes.length > 0)
    return {
      ...base,
      status: 'warn',
      summary: notes.join('; '),
      fix: `Keep each protected path's last matching line people-only, after the line that names @${reviewer.value} (the last match wins), and name @${reviewer.value} on lines owned by a team. The generated text is on ${github}.`,
    };
  return {
    ...base,
    status: 'pass',
    summary: `code owner review is required: the protected paths are owned by people, and the reviewer ${reviewer.value} owns the rest, so GitHub holds a protected-path pull request for a person and merges the others`,
  };
}

/** The first CODEOWNERS file GitHub would read on `branch`, or null when there is none. */
async function readCodeowners(
  r: ZoneReads,
  branch: string,
): Promise<{ ok: true; text: string | null } | (Failed & { path: string })> {
  for (const p of CODEOWNERS_PATHS) {
    const got = await attempt(() => r.pair.author.getFileAt(branch, p));
    if (!got.ok) return { ...got, path: p };
    if (got.value !== null) return { ok: true, text: got.value };
  }
  return { ok: true, text: null };
}

const GITLAB_CODEOWNERS_PATHS = ['CODEOWNERS', 'docs/CODEOWNERS', '.gitlab/CODEOWNERS'];
const CODE_OWNER_SETTING =
  "the protected branch's Code owner approval setting (Settings → Repository → Protected branches)";

/**
 * A GitLab CODEOWNERS file split into its sections, each as CODEOWNERS text GitHub's reader takes
 * (`codeownersFindings`): every other line blank, so line numbers hold. Header lines (`[Name]`,
 * `^[Name]`, `[Name][n]`, with default owners after) are not path lines; a path line with no
 * owners takes its section's defaults. An optional (`^`) section requires no approval, so it is
 * left out: its owners count as no owner. Sections of the same name are one section. `approvals`
 * is the section's required approval count (`[Name][n]`; missing or below 1 is 1, as on GitLab;
 * the highest a same-named header gives).
 */
function gitlabCodeownersSections(text: string): { text: string; approvals: number }[] {
  const lines = text.split('\n');
  const sections = new Map<
    string,
    { optional: boolean; approvals: number; lines: Map<number, string> }
  >();
  const section = (key: string, optional: boolean, approvals: number) => {
    let s = sections.get(key);
    if (!s) sections.set(key, (s = { optional, approvals, lines: new Map() }));
    else s.approvals = Math.max(s.approvals, approvals);
    return s;
  };
  let current = section('', false, 1);
  let defaults: string[] = [];
  lines.forEach((raw, i) => {
    const line = raw
      .replace(/\r$/, '')
      .replace(/(^|\s)#.*$/, '')
      .trim();
    if (line === '') return;
    const header = /^(\^?)\[([^\]]+)\](?:\[(\d+)\])?(?:\s+(.*))?$/.exec(line);
    if (header) {
      current = section(
        `[${(header[2] ?? '').trim().toLowerCase()}]`,
        header[1] === '^',
        Math.max(1, Number(header[3] ?? '1')),
      );
      defaults = (header[4] ?? '').split(/\s+/).filter((o) => o !== '');
      return;
    }
    const [pattern = '', ...owners] = line.split(/(?<!\\)\s+/);
    current.lines.set(i, [pattern, ...(owners.length > 0 ? owners : defaults)].join(' '));
  });
  return [...sections.values()]
    .filter((s) => !s.optional)
    .map((s) => ({
      text: lines.map((_, i) => s.lines.get(i) ?? '').join('\n'),
      approvals: s.approvals,
    }));
}

/**
 * `codeownersFindings` for GitLab, section by section: GitLab applies every required section (the
 * last match wins within one), so a line fails or warns in its own section, and a protected glob
 * needs a person when any section's last covering line is people-only.
 */
function gitlabCodeownersFindings(
  text: string,
  zone: DropZoneConfig,
  reviewer: string,
): CodeownersFindings & { counted: { line: number; pattern: string; approvals: number }[] } {
  const sections = gitlabCodeownersSections(text);
  const per = sections.map((s) => codeownersFindings(s.text, zone, reviewer));
  const byLine = (a: { line: number }, b: { line: number }) => a.line - b.line;
  const warn: CodeownersFindings['warn'] = [];
  for (const glob of zone.protectedPaths) {
    const seen = per.map((f) => f.warn.find((w) => w.glob === glob));
    if (seen.some((w) => w === undefined)) continue;
    const ws = seen.filter((w) => w !== undefined);
    const pick =
      ws.find((w) => w.why === 'bot-owns-protected') ??
      ws.find((w) => w.line !== undefined) ??
      ws[0];
    if (pick) warn.push(pick);
  }
  return {
    fail: per.flatMap((f) => f.fail).sort(byLine),
    counted: sections
      .flatMap((s) => countedCodeownersLines(s.text, s.approvals, zone, reviewer))
      .sort(byLine),
    unknown: per.flatMap((f) => f.unknown).sort(byLine),
    warn,
  };
}

/**
 * `forge.codeowners` for a GitLab zone (issue #815): GitLab reads the first of CODEOWNERS,
 * docs/CODEOWNERS and .gitlab/CODEOWNERS, with sections, and requires the code owners' approval
 * when the protected branch's `code_owner_approval_required` is on (a paid feature; off on Free).
 * The rules by path are §7.4's, as on GitHub.
 */
async function gitlabCodeownersCheck(zone: DropZoneConfig, r: ZoneReads): Promise<DoctorCheck> {
  const base = { id: 'forge.codeowners', zoneId: zone.id, doc: doc('branch-rules') };
  const gitlab = gitlabTarget(zone);
  const rules = await r.rules();
  const required = [rules.author, rules.reviewer].some(
    (x) => x?.kind === 'ok' && x.rules.requireCodeOwnerReview === true,
  );
  const parks =
    'Jumpmaster parks every merge request that touches a protected path for you to review and merge by hand';
  if (zone.identity === 'starter')
    return required
      ? {
          ...base,
          status: 'warn',
          summary: `the protected branch requires code owner approval, which starter mode can never give: you are the author and the only code owner, and by default GitLab does not let an author approve their own merge request, so a merge request touching owned paths waits for good. ${parks}, which is the human review in starter mode`,
          fix: `Turn off ${CODE_OWNER_SETTING}, or add a reviewer identity.`,
        }
      : {
          ...base,
          status: 'pass',
          summary: `the protected branch does not require code owner approval, as starter mode needs: ${parks}`,
        };
  if (!required)
    return {
      ...base,
      status: 'pass',
      summary: 'the protected branch does not require code owner approval',
    };
  const branch = await r.branch();
  const reviewer = await r.logins.reviewer();
  if (!reviewer.ok)
    return readFailed(base, 'reviewer', 'read its own account', 'the api scope', reviewer, gitlab);
  let text: string | null = null;
  for (const p of GITLAB_CODEOWNERS_PATHS) {
    const got = await attempt(() => r.pair.author.getFileAt(branch, p));
    if (!got.ok) return readFailed(base, 'author', `read ${p}`, 'the api scope', got, gitlab);
    if (got.value !== null) {
      text = got.value;
      break;
    }
  }
  const create = `Create .gitlab/CODEOWNERS naming people (you, and anyone else who may approve) for the protected paths (${zone.protectedPaths.join(', ')}), and @${reviewer.value} for everything else; or turn off ${CODE_OWNER_SETTING}.`;
  if (text === null)
    return {
      ...base,
      status: 'warn',
      summary:
        'the protected branch requires code owner approval, and there is no CODEOWNERS file: nobody owns the protected paths on GitLab, so GitLab asks no person to approve them',
      fix: create,
    };
  const found = gitlabCodeownersFindings(text, zone, reviewer.value);
  const at = (f: { line: number; pattern: string }) => `line ${f.line} (${f.pattern})`;
  if (found.fail.length > 0 || found.counted.length > 0) {
    const where = '.gitlab/CODEOWNERS (or the CODEOWNERS file the project uses)';
    const summary: string[] = [];
    const fix: string[] = [];
    if (found.fail.length > 0) {
      summary.push(
        `CODEOWNERS ${found.fail.map(at).join(', ')} names only people: every merge request touching those paths waits for a person, so nothing Jumpmaster approves can merge`,
      );
      fix.push(
        `In ${where}, name @${reviewer.value} on ${found.fail.length === 1 ? 'that line' : 'those lines'}, or in its section's default owners (the protected lines after it stay people-only; the last match in a section wins)`,
      );
    }
    if (found.counted.length > 0) {
      summary.push(
        `CODEOWNERS ${found.counted.map((f) => `${at(f)} is in a section requiring ${f.approvals} approvals`).join(', ')}: the reviewer ${reviewer.value} can give only one approval, so a person must approve every merge request touching those paths, and nothing Jumpmaster approves can merge`,
      );
      fix.push(
        `In ${where}, lower the approval count of ${found.counted.length === 1 ? "that line's section" : "those lines' sections"} to 1 (or remove the [n] from its header) for the paths @${reviewer.value} must own`,
      );
    }
    return {
      ...base,
      status: 'fail',
      summary: `the protected branch requires code owner approval, and ${summary.join('; and ')}`,
      fix: `${fix.join('; ')}; or turn off ${CODE_OWNER_SETTING}.`,
    };
  }
  const notes = [
    ...found.unknown.map(
      (u) =>
        `${at(u)} names a group or an e-mail: if ${reviewer.value} is not among them, nothing merges; name @${reviewer.value} on the line to be sure`,
    ),
    ...found.warn
      .filter((w) => w.why === 'bot-owns-protected')
      .map(
        (w) =>
          `the reviewer account ${reviewer.value} owns ${w.glob} through line ${w.line} (${w.pattern}): its approval would satisfy the approval GitLab requires from a person there`,
      ),
    ...(found.warn.some((w) => w.why === 'unowned')
      ? [
          `no line owns ${found.warn
            .filter((w) => w.why === 'unowned')
            .map((w) => w.glob)
            .join(
              ', ',
            )} (or the last line that matches names no owner, or only in an optional section): GitLab asks no person for those protected paths`,
        ]
      : []),
  ];
  if (notes.length > 0)
    return {
      ...base,
      status: 'warn',
      summary: notes.join('; '),
      fix: `In .gitlab/CODEOWNERS (or the CODEOWNERS file the project uses), keep each protected path's last matching line people-only, after the line that names @${reviewer.value} (the last match in a section wins), outside any optional ^[...] section, and name @${reviewer.value} on lines owned by a group.`,
    };
  return {
    ...base,
    status: 'pass',
    summary: `code owner approval is required: the protected paths are owned by people, and the reviewer ${reviewer.value} owns the rest, so GitLab holds a protected-path merge request for a person and merges the others`,
  };
}

/**
 * `forge.codeowners` with a required code owner review in an app-reviewer zone (§5.2, §6): only
 * the protected paths may have owners, and they must be people; the jumpmaster-merge ruleset, not
 * CODEOWNERS, fences who may merge the rest. `slug` is the reviewer app's (`reviewerAppOf`).
 * `twoApp` is true only when the author is an app too (`twoAppAuthorOf`): with a PAT author no
 * `jumpmaster-merge` ruleset is required (issue #506), so an unowned rest has no merge fence.
 */
function appCodeownersCheck(
  base: Pick<DoctorCheck, 'id' | 'zoneId' | 'doc'>,
  zone: DropZoneConfig,
  slug: string,
  text: string | null,
  twoApp: boolean,
): DoctorCheck {
  const protectedList = zone.protectedPaths.join(', ');
  if (text === null)
    return {
      ...base,
      status: 'warn',
      summary:
        "the rules require a code owner's review, and there is no CODEOWNERS file: nobody owns the protected paths on GitHub, so GitHub asks no person to review them",
      fix: `Create .github/CODEOWNERS naming people (you, and anyone else who may approve) for the protected paths only (${protectedList}), and no owner for any other path.`,
    };
  const known = slug !== 'the reviewer app';
  const login = known ? `${slug}[bot]` : undefined;
  const found = appCodeownersFindings(text, zone, login);
  const at = (f: { line: number; pattern: string }) => `line ${f.line} (${f.pattern})`;
  const unowned =
    found.warn.length > 0
      ? `no line names a person for ${found.warn.map((w) => w.glob).join(', ')} (no line covers it, or the last line that does names no owner or only the reviewer app): GitHub asks no person for those protected paths`
      : undefined;
  if (found.fail.length > 0) {
    const others = found.fail.filter((f) => f.others);
    const apps = found.fail.filter((f) => f.app);
    const fixes = [
      ...(apps.length > 0
        ? [
            `The reviewer is a GitHub App, and an app can't be a code owner: remove @${login} from ${apps.map(at).join(', ')}.`,
          ]
        : []),
      ...(others.length > 0
        ? [
            twoApp
              ? `To keep the owners on ${others.map(at).join(', ')}, use the hybrid reviewer: keep the author app and make the reviewer a machine user with a personal access token, which can be a code owner, and name it on ${others.length === 1 ? 'that line' : 'those lines'}. Otherwise remove the owners from ${others.length === 1 ? 'that line' : 'those lines'} (the protected lines stay people-only), or turn code-owner review off.`
              : `To keep the owners on ${others.map(at).join(', ')}, make the reviewer a machine user with a personal access token, which can be a code owner, and name it on ${others.length === 1 ? 'that line' : 'those lines'}. Otherwise make the author a GitHub App too, so a ${MERGE_RULESET} ruleset can fence who may merge, and remove the owners from ${others.length === 1 ? 'that line' : 'those lines'} (the protected lines stay people-only); or turn code-owner review off.`,
          ]
        : []),
    ];
    return {
      ...base,
      status: 'fail',
      summary: `the rules require a code owner's review, and CODEOWNERS ${found.fail.map(at).join(', ')} gives an owner to paths that are not protected: the reviewer is a GitHub App (${slug}), which can't be a code owner, so no app approval satisfies those owners and nothing touching those paths can merge${unowned ? `; ${unowned}` : ''}`,
      fix: fixes.join(' '),
    };
  }
  if (unowned)
    return {
      ...base,
      status: 'warn',
      summary: unowned,
      fix: 'In CODEOWNERS, make the last line covering each protected path name people (you, and anyone else who may approve), not the reviewer app (the last match wins).',
    };
  if (!twoApp)
    return {
      ...base,
      status: 'warn',
      summary: `code owner review is required: the protected paths are owned by people and nothing else has an owner, but the author is not a GitHub App, so nothing fences who may merge (no ${MERGE_RULESET} ruleset is required for a token author): any account with write access can then approve and merge a pull request that touches only the other paths`,
      fix: `Either make the author a GitHub App too, then add the ${MERGE_RULESET} ruleset that forge.branch-rules describes, or make the reviewer a machine user with a personal access token, which can be a code owner, and name it on a * line ahead of the protected lines.`,
    };
  return {
    ...base,
    status: 'pass',
    summary: `code owner review is required: the protected paths are owned by people and nothing else has an owner, so GitHub holds a protected-path pull request for a person, the reviewer app's (${slug}) approval merges the rest, and the ${MERGE_RULESET} ruleset limits who may merge`,
  };
}

const GITLAB_CI = '.gitlab-ci.yml';
const PIPELINES_SETTING = 'Settings → Merge requests → Pipelines must succeed';

/**
 * `forge.ci` for a GitLab zone (issue #809): CI is `.gitlab-ci.yml` at the branch's root, and the
 * project's "Pipelines must succeed" is what holds a merge for it. That setting is the project's,
 * so it is read from the project (#936), not from the branch rules: those stop short of it for an
 * unprotected branch or a refused protected-branch read, and the setting applies regardless.
 */
async function gitlabCiCheck(zone: DropZoneConfig, r: ZoneReads): Promise<DoctorCheck> {
  const base = { id: 'forge.ci', zoneId: zone.id, doc: doc('ci') };
  const gitlab = gitlabTarget(zone);
  const branch = await r.branch();
  const root = await attempt(() => r.pair.author.listDir(branch, ''));
  if (!root.ok)
    return readFailed(base, 'author', `list the root of ${branch}`, 'the api scope', root, gitlab);
  const hasCi = (root.value ?? []).includes(GITLAB_CI);
  const author = r.pair.author;
  const setting = await attempt(() => {
    if (!author.pipelinesMustSucceed) throw new Error('the forge cannot read the project setting');
    return author.pipelinesMustSucceed();
  });
  if (!setting.ok)
    return readFailed(
      base,
      'author',
      "read the project's Pipelines must succeed setting (GET the project)",
      'the api scope',
      setting,
      gitlab,
    );
  const pipelines = setting.value;
  const seen = `${hasCi ? GITLAB_CI : `no ${GITLAB_CI}`} on ${branch}; Pipelines must succeed is ${pipelines ? 'on' : 'off'}`;
  if (!zone.ciRequired)
    return {
      ...base,
      status: 'warn',
      summary: `the no-CI-yet path (ciRequired: false): the project's gates are the only check before a merge; ${seen}`,
      fix: `Once CI exists (a ${GITLAB_CI} at the repository root), turn on Pipelines must succeed (Settings → Merge requests) and set ciRequired: true.`,
    };
  if (pipelines && !hasCi)
    return {
      ...base,
      status: 'warn',
      summary: `Pipelines must succeed is on, but there is no ${GITLAB_CI} on ${branch}: unless an external CI reports a pipeline for each merge request, every merge request would wait for a pipeline that never runs`,
      fix: `Add ${GITLAB_CI} at the repository root, or set ciRequired: false and turn off ${PIPELINES_SETTING} until CI exists.`,
    };
  if (pipelines)
    return {
      ...base,
      status: 'pass',
      summary: `CI is required: ${GITLAB_CI} is on ${branch} and Pipelines must succeed is on, so GitLab holds each merge request for its pipeline`,
    };
  return {
    ...base,
    status: 'fail',
    summary: `ciRequired is true, but Pipelines must succeed is off${hasCi ? '' : ` and there is no ${GITLAB_CI} on ${branch}`}: GitLab would merge without waiting for CI`,
    fix: `${hasCi ? 'Turn' : `Add ${GITLAB_CI} at the repository root, then turn`} on ${PIPELINES_SETTING}; or, until CI exists, set ciRequired: false in the project (the no-CI-yet path: the gates are the only check).`,
  };
}

async function ciCheck(zone: DropZoneConfig, r: ZoneReads): Promise<DoctorCheck> {
  if (forgeKind(zone) === 'gitlab') return gitlabCiCheck(zone, r);
  const base = { id: 'forge.ci', zoneId: zone.id, doc: doc('ci') };
  const branch = await r.branch();
  const dir = await attempt(() => r.pair.author.listDir(branch, '.github/workflows'));
  if (!dir.ok) return readFailed(base, 'author', 'list .github/workflows', 'Contents: read', dir);
  const workflows = (dir.value ?? []).filter((n) => /\.ya?ml$/.test(n));
  const rules = await r.rules();
  const required = [
    ...new Set(
      [rules.author, rules.reviewer].flatMap((x) =>
        x?.kind === 'ok' ? x.rules.requiredChecks : [],
      ),
    ),
  ];
  const seen = `${workflows.length} workflow(s) on ${branch}${workflows.length ? ` (${workflows.join(', ')})` : ''}; required checks: ${required.join(', ') || 'none'}`;
  if (!zone.ciRequired)
    return {
      ...base,
      status: 'warn',
      summary: `the no-CI-yet path (ciRequired: false): the project's gates are the only check before a merge; ${seen}`,
      fix: 'Once CI exists, require its check in the ruleset (select GitHub Actions as the source) and set ciRequired: true.',
    };
  if (required.length > 0 && workflows.length === 0)
    return {
      ...base,
      status: 'warn',
      summary: `required check(s) ${required.join(', ')}, but no GitHub Actions workflow on ${branch}: if another CI reports ${required.join(', ')} as a commit status, nothing to do; otherwise every pull request would wait forever for a check that never runs`,
      fix: `Add the workflow that produces ${required.join(', ')} under .github/workflows, or set ciRequired: false and drop the required check until CI exists.`,
    };
  if (required.length > 0)
    return {
      ...base,
      status: 'pass',
      summary: `CI is required: ${seen} (each required check must be the name of a job those workflows run)`,
    };
  return {
    ...base,
    status: 'fail',
    summary: `ciRequired is true, but ${workflows.length === 0 ? 'there is no CI workflow and no required check' : 'no check is required'}: ${seen}; every pull request would wait for a CI result that never comes`,
    fix: `${workflows.length === 0 ? 'Add a CI workflow under .github/workflows, then require' : 'Require'} its check in the branch ruleset (select GitHub Actions as the source); or, until CI exists, set ciRequired: false in the project (the no-CI-yet path: the gates are the only check).`,
  };
}

const LABEL_SPEC: Record<string, { color: string; description: string }> = {
  ready: { color: '0E8A16', description: 'Ready for a Jumpmaster agent' },
  retry: { color: 'FBCA04', description: 'Ask Jumpmaster to retry a parked issue' },
  staged: { color: 'C5DEF5', description: 'Filed by the crew, waiting for Command' },
  triage: { color: 'D876E3', description: 'Not in the drop-ready format: waiting for triage' },
  triaged: { color: 'BFD4F2', description: 'Triaged by Jumpmaster: see its comment' },
};

/** The labels a zone's config names, each with its colour and description. */
export function wantedLabels(
  zone: Pick<
    DropZoneConfig,
    'readyLabel' | 'retryLabel' | 'crew' | 'triageLabel' | 'triagedLabel' | 'triage'
  >,
): { name: string; color: string; description: string }[] {
  const want: [string, keyof typeof LABEL_SPEC][] = [
    [zone.readyLabel, 'ready'],
    [zone.retryLabel, 'retry'],
    ...(zone.crew.enabled ? ([[zone.crew.stagedLabel, 'staged']] as [string, 'staged'][]) : []),
    // Sync writes the triage label only while the gate is live (`triageGateOn`).
    ...(triageGateOn(zone)
      ? ([
          [zone.triageLabel, 'triage'],
          [zone.triagedLabel, 'triaged'],
        ] as [string, 'triage' | 'triaged'][])
      : []),
  ];
  return want.map(([name, kind]) => ({
    name,
    color: LABEL_SPEC[kind]?.color ?? 'EDEDED',
    description: LABEL_SPEC[kind]?.description ?? '',
  }));
}

/** `forge.labels` on the author's forge (the doctor run, and again after the label action). */
export async function labelsCheckOn(zone: DropZoneConfig, author: Forge): Promise<DoctorCheck> {
  const base = { id: 'forge.labels', zoneId: zone.id, doc: doc('labels') };
  const gitlab = forgeKind(zone) === 'gitlab';
  const got = await attempt(() => author.listLabels());
  if (!got.ok)
    return readFailed(
      base,
      'author',
      'list the labels',
      'Issues: read',
      got,
      gitlab ? gitlabTarget(zone) : undefined,
    );
  const want = wantedLabels(zone);
  const have = new Set(got.value.map((l) => l.toLowerCase()));
  const missing = want.filter((l) => !have.has(l.name.toLowerCase()));
  if (missing.length === 0)
    return {
      ...base,
      status: 'pass',
      summary: `the labels exist: ${want.map((l) => l.name).join(', ')}`,
    };
  const action = `Use the doctor page's Create the missing labels (or POST /api/control/zones/${zone.id}/labels)`;
  // GitLab (issue #812): no gh command; each label as the project's Manage → Labels form asks.
  if (gitlab)
    return {
      ...base,
      status: 'fail',
      summary: `missing label(s) on the GitLab project ${zone.repo}: ${missing.map((l) => l.name).join(', ')}`,
      fix: `${action}, or create them in the project's Manage → Labels, as a user with at least the Reporter role:\n${missing
        .map((l) => `${l.name} (colour #${l.color})${l.description ? `: ${l.description}` : ''}`)
        .join('\n')}`,
    };
  const q = (s: string) => (/^[\w.:-]+$/.test(s) ? s : JSON.stringify(s));
  return {
    ...base,
    status: 'fail',
    summary: `missing label(s) on ${zone.repo}: ${missing.map((l) => l.name).join(', ')}`,
    fix: `${action}, or create them with the GitHub CLI, as an account with write access:\n${missing
      .map(
        (l) =>
          `gh label create ${q(l.name)} --repo ${zone.repo} --color ${l.color} --description ${JSON.stringify(l.description)}`,
      )
      .join('\n')}`,
  };
}

const labelsCheck = (zone: DropZoneConfig, r: ZoneReads): Promise<DoctorCheck> =>
  labelsCheckOn(zone, r.pair.author);

/**
 * The reviewer app's name (its slug) when the zone is an app-reviewer zone (issue #237): its review,
 * crew and doctor drops clone with that app's token minted per drop. Undefined for a PAT zone.
 */
function reviewerAppOf(d: DoctorDeps, zone: DropZoneConfig): string | undefined {
  const apps = d.resolvedApps?.();
  if (!apps || !isAppReviewerZone(zone, apps)) return undefined;
  const owner = zone.repo.split('/')[0]?.toLowerCase() ?? '';
  const read = apps.get(owner)?.reviewer;
  return read && read.source !== 'missing' ? read.entry.slug : 'the reviewer app';
}

/** `forge.private-clone` for an app-reviewer zone: the read goes through the reviewer app's token. */
async function privateCloneByApp(
  d: DoctorDeps,
  zone: DropZoneConfig,
  r: ZoneReads,
  base: { id: string; zoneId: string; doc: string },
  app: string,
  isPrivate: boolean,
): Promise<DoctorCheck> {
  const named = `the reviewer GitHub App (${app})`;
  if (!isPrivate)
    return {
      ...base,
      status: 'pass',
      summary: `${zone.repo} is public: review, crew and doctor drops clone it with ${named}'s token`,
    };
  const branch = await r.branch();
  const read = d.readForge?.(zone.id);
  if (!read)
    return {
      ...base,
      status: 'skip',
      summary: `drops clone with ${named}'s token, but the doctor has no forge for it; the check did not run`,
    };
  const root = await attempt(() => read.listDir(branch, ''));
  if (!root.ok && root.rateLimited)
    return {
      ...base,
      status: 'warn',
      summary: `could not read ${zone.repo}'s files: GitHub's rate limit refused ${named}'s read (HTTP ${root.status}); the check did not run`,
      fix: 'Run the doctor again in a few minutes.',
    };
  if (!root.ok || root.value === null) {
    const why = root.ok
      ? `sees no files at the root of ${branch}`
      : `can't read its files (${root.status === null ? root.message : `HTTP ${root.status}`})`;
    return {
      ...base,
      status: 'fail',
      summary: `${zone.repo} is private, and ${named} ${why}: review, crew and doctor drops can't clone it`,
      fix: `Install ${named} on ${zone.repo} (Repository access: include ${zone.repo}, with Contents: Read-only), then run the doctor again.`,
    };
  }
  return {
    ...base,
    status: 'pass',
    summary: `${zone.repo} is private; ${named} can read its files (review, crew and doctor drops clone with its token)`,
  };
}

async function privateCloneCheck(
  d: DoctorDeps,
  zone: DropZoneConfig,
  r: ZoneReads,
): Promise<DoctorCheck> {
  if (forgeKind(zone) === 'gitlab') return gitlabPrivateCloneCheck(d, zone, r);
  const base = { id: 'forge.private-clone', zoneId: zone.id, doc: doc('read-token') };
  const access = await r.access.author();
  if (!access.ok)
    return readFailed(base, 'author', `read the repository ${zone.repo}`, 'Metadata: read', access);
  const app = reviewerAppOf(d, zone);
  if (app !== undefined) return privateCloneByApp(d, zone, r, base, app, access.value.private);
  const hasToken = d.config.secrets.githubReadToken !== undefined;
  const branch = await r.branch();
  if (!access.value.private) {
    return {
      ...base,
      status: 'pass',
      summary: `${zone.repo} is public: review, crew and doctor drops clone it ${zone.reviewReadToken && hasToken ? 'with the read token' : 'anonymously'}`,
    };
  }
  if (!zone.reviewReadToken || !hasToken)
    return {
      ...base,
      status: 'fail',
      summary: `${zone.repo} is private, and ${!hasToken ? 'no read token is configured' : 'the project does not set reviewReadToken'}: review, crew and doctor drops can't clone it`,
      fix: `Create a fine-grained token for ${zone.repo} with Contents: Read-only (and Metadata), store it as JM_GITHUB_READ_TOKEN (or JM_GITHUB_READ_TOKEN_FILE), and set reviewReadToken: true in the project.`,
    };
  const read = d.readForge?.(zone.id);
  if (!read)
    return {
      ...base,
      status: 'skip',
      summary:
        'the read token is configured, but the doctor has no forge for it; the check did not run',
    };
  const root = await attempt(() => read.listDir(branch, ''));
  if (!root.ok)
    return readFailed(base, 'read', `read ${zone.repo}'s files`, 'Contents: read', root);
  if (root.value === null)
    return {
      ...base,
      status: 'fail',
      summary: `the read token sees no files at the root of ${branch} in ${zone.repo}`,
      fix: `Check the token's repository access includes ${zone.repo}, with Contents: Read-only.`,
    };
  return {
    ...base,
    status: 'pass',
    summary: `${zone.repo} is private; the read token can read its files (review, crew and doctor drops clone with it)`,
  };
}

/**
 * `forge.private-clone` on a GitLab zone (issue #865, ruling 121): the clone container, where no
 * agent runs, clones with the read deploy token `gitlab-pat/<zone>/read` when it resolves, else with
 * the author token, whatever the project's visibility (the rule `clone-token` follows). A read entry
 * that does not parse resolves to nothing, so it reads as missing here, as it does for the drop.
 * No line holds a token in any form.
 */
async function gitlabPrivateCloneCheck(
  d: DoctorDeps,
  zone: DropZoneConfig,
  r: ZoneReads,
): Promise<DoctorCheck> {
  const base = { id: 'forge.private-clone', zoneId: zone.id, doc: doc('forgeprivate-clone') };
  const baseUrl = zone.gitlab?.baseUrl ?? 'the GitLab instance';
  const entry = `gitlab-pat/${zone.id}/read`;
  const deployToken = `a project deploy token with only the read_repository scope, stored as <username>:<token> in the vault entry ${entry}`;
  const pats = d.resolvedGitlabPats?.().get(zone.id);
  const read = pats?.read;
  if (read) {
    const t = await testGitlabReadEntry(`${read.username}:${read.token}`, zone, {
      ...(d.gitlabRead?.fetch ? { fetch: d.gitlabRead.fetch } : {}),
      ...(d.gitlabRead?.scrub ? { scrub: d.gitlabRead.scrub } : {}),
    });
    if (t.ok)
      return {
        ...base,
        status: 'pass',
        summary: `the clone container clones ${zone.repo} with the read deploy token (${entry}), which can read the project`,
      };
    if (t.status === 401 || t.status === 403)
      return {
        ...base,
        status: 'fail',
        summary: `GitLab rejected the read deploy token (${entry}) with HTTP ${t.status}: the clone container can't clone ${zone.repo}`,
        fix: `Create ${deployToken} (replacing the value there), or remove that entry so the clone falls back to the author token.`,
      };
    if (t.problem === GITLAB_TLS_UNTRUSTED) {
      const gitlab = gitlabTarget(zone);
      return {
        ...base,
        status: 'warn',
        summary: `could not test the read deploy token (${entry}) against ${zone.repo}: ${gitlabTlsCause(gitlab)}; the check did not run`,
        fix: gitlabTlsFix(gitlab),
      };
    }
    return {
      ...base,
      status: 'warn',
      summary: `could not test the read deploy token (${entry}) against ${zone.repo}: ${t.problem ?? 'GitLab gave no usable answer'}; the check did not run`,
      fix: `check the server can reach ${baseUrl}, then run the doctor again`,
    };
  }
  if (pats?.author === undefined)
    return {
      ...base,
      status: 'skip',
      summary:
        'neither the read deploy token nor the author token is set, so nothing can clone the project; credential.missing reports the author token',
    };
  const access = await r.access.author();
  if (!access.ok)
    return readFailed(
      base,
      'author',
      `read the project ${zone.repo}`,
      'the api scope',
      access,
      gitlabTarget(zone),
    );
  return {
    ...base,
    status: 'pass',
    summary: `the clone container clones ${zone.repo} with the author token (which can also push), as no read deploy token is set; ${deployToken} keeps the author token to pushes`,
  };
}

/**
 * How to turn a tag into a digest reference. `imagetools inspect` asks the registry, so it works
 * only for an image that is in one; a locally built image has no registry digest until it is
 * pushed. A name with no registry host is a Docker Hub image: already in a registry, never pushed.
 */
function pinHow(ref: string): string {
  const name = ref.replace(/:[^/:@]+$/, '');
  const first = ref.split('/')[0] ?? '';
  const hub =
    !ref.includes('/') || !(first.includes('.') || first.includes(':') || first === 'localhost');
  const inspect = `docker buildx imagetools inspect ${ref} prints its digest (the Digest: line)`;
  const pin = `The pin is ${name}@sha256:<digest>; under the signed image policy also add it to the stick's JM_ALLOWED_IMAGES (comma-separated, in .env) and run docker compose up -d.`;
  if (hub) return `${inspect}. ${pin}`;
  return `for an image in a registry, ${inspect}; for an image you built locally, push it to a registry the stick can pull from (docker push ${ref}) and read the pushed digest with docker image inspect --format '{{index .RepoDigests 0}}' ${ref}. ${pin}`;
}

async function presetCheck(zone: DropZoneConfig, r: ZoneReads): Promise<DoctorCheck> {
  const base = { id: 'zone.preset', zoneId: zone.id, doc: doc('presets') };
  const notes: string[] = [];
  let status: DoctorStatus = 'pass';
  const fixes: string[] = [];
  if (zone.image.endsWith(':dev')) {
    status = 'warn';
    notes.push(
      `the project runs ${zone.image}, a locally built image (JM_DEV_IMAGES=1 or an explicit :dev tag): a mutable tag, unsigned, that the stick refuses under the signed policy`,
    );
    fixes.push(
      'For a real install run the published server image, which carries the release image lock, or set image to a digest reference (name@sha256:…).',
    );
  } else if (!DIGEST_REF.test(zone.image)) {
    status = 'warn';
    notes.push(`the image ${zone.image} is a tag: whoever moves the tag changes what drops run`);
    fixes.push(`Pin it by digest: ${pinHow(zone.image)} Then set image to that reference.`);
  }
  if (zone.gates.length === 0) {
    status = 'warn';
    notes.push(
      'the project has no gates: drops run no checks of their own, so a change merges on CI alone',
    );
    fixes.push(
      "Add the repository's install and test commands to the project's gates in the config (init writes none with --offline, or when it finds no build file), then restart.",
    );
  }
  if (!zone.preset) {
    notes.unshift(`explicit image ${zone.image} (no preset)`);
    return {
      ...base,
      status,
      summary: notes.join('; '),
      ...(fixes.length ? { fix: fixes.join(' ') } : {}),
    };
  }
  const branch = await r.branch();
  const root = await attempt(() => r.pair.author.listDir(branch, ''));
  if (!root.ok)
    return readFailed(base, 'author', 'list the repository root', 'Contents: read', root);
  const names = new Set(root.value ?? []);
  const wanted = [
    ...DETECT_FILES.filter((f) => names.has(f)),
    ...[...names].filter(
      (n) => /^requirements[\w.-]*\.txt$/.test(n) && !DETECT_FILES.includes(n as never),
    ),
  ];
  const files: Record<string, string | null> = {};
  for (const f of wanted) {
    const got = await attempt(() => r.pair.author.getFileAt(branch, f));
    if (!got.ok) return readFailed(base, 'author', `read ${f}`, 'Contents: read', got);
    files[f] = got.value;
  }
  const found = detectPreset(files);
  if (found.preset === null || found.preset !== zone.preset) {
    status = 'warn';
    notes.unshift(
      found.preset === null
        ? `preset ${zone.preset}; detection on ${branch} found no single stack (${found.problems.join('; ')})`
        : `preset ${zone.preset}, but ${branch} looks like ${found.preset} (${found.evidence.join(', ')})`,
    );
    fixes.unshift(
      "Check the project uses the preset for the repository's stack, and that its gates run that stack's tests (an operator image FROM a preset is fine when the repository mixes stacks).",
    );
  } else {
    notes.unshift(
      `preset ${zone.preset} matches ${branch} (${found.evidence.join(', ')})${found.problems.length ? `; detection notes: ${found.problems.join('; ')}` : ''}`,
    );
  }
  return {
    ...base,
    status,
    summary: notes.join('; '),
    ...(fixes.length ? { fix: fixes.join(' ') } : {}),
  };
}

function servicesCheck(d: DoctorDeps, zone: DropZoneConfig, sticks: Stick[]): DoctorCheck {
  const base = { id: 'zone.services', zoneId: zone.id, doc: doc('services') };
  if (zone.services.length === 0)
    return { ...base, status: 'pass', summary: 'the project declares no services' };
  const tagged = zone.services.filter((s) => !DIGEST_REF.test(s.image));
  if (tagged.length > 0)
    return {
      ...base,
      status: 'fail',
      summary: `service image(s) by tag, not digest: ${tagged.map((s) => `${s.name} (${s.image})`).join(', ')}`,
      fix: tagged.map((s) => `${s.name}: ${pinHow(s.image)} Set its image to that.`).join(' '),
    };
  const need = zoneRequirements(zone, d.config);
  if (!need.signed)
    return {
      ...base,
      status: 'pass',
      summary: `every service image is pinned by digest: ${zone.services.map((s) => s.name).join(', ')}`,
    };
  const capable = liveSticks(sticks, d.now()).filter((s) => missingFor(s, need).length === 0);
  if (capable.length === 0)
    return {
      ...base,
      status: 'skip',
      summary:
        'signed images are required, and no live stick can run this project to check its pins against (see stick.capabilities)',
    };
  const unpinned = zone.services.filter(
    (s) => !capable.some((st) => st.pinnedImages.includes(s.image)),
  );
  if (unpinned.length === 0)
    return {
      ...base,
      status: 'pass',
      summary: `every service image is pinned by digest on ${capable.map((s) => s.name).join(', ')}`,
    };
  return {
    ...base,
    status: 'fail',
    summary: `under the signed policy a stick runs a service image only when it pins that exact digest, and no capable stick pins: ${unpinned.map((s) => `${s.name} (${s.image})`).join(', ')}`,
    fix: `Add ${unpinned.map((s) => s.image).join(',')} to the stick's JM_ALLOWED_IMAGES (comma-separated) and restart it.`,
  };
}

/** One host a zone's drops reached (or were refused), the times, and the drops that did. */
export type HostSeen = { host: string; decision: string; count: number; drops: string[] };

export function egressSeen(
  db: Db,
  zoneId: string,
  since: Date,
): { drops: number; hosts: HostSeen[] } {
  const rows = db
    .prepare(
      `SELECT e.drop_id AS dropId, e.data_json AS data FROM drop_events e
         JOIN drops d ON d.id = e.drop_id
       WHERE d.drop_zone_id = ? AND e.kind = 'egress' AND d.created_at > ?
       ORDER BY d.created_at, e.drop_id, e.seq`,
    )
    .all(zoneId, since.toISOString()) as { dropId: string; data: string }[];
  const totals = new Map<string, HostSeen>();
  for (const row of rows) {
    let data: { host?: unknown; decision?: unknown; count?: unknown };
    try {
      data = JSON.parse(row.data);
    } catch {
      continue;
    }
    if (typeof data.host !== 'string' || typeof data.decision !== 'string') continue;
    const key = `${data.decision}\u0000${data.host}`;
    const t = totals.get(key) ?? { host: data.host, decision: data.decision, count: 0, drops: [] };
    t.count += typeof data.count === 'number' ? data.count : 0;
    if (!t.drops.includes(row.dropId)) t.drops.push(row.dropId);
    totals.set(key, t);
  }
  return {
    drops: new Set(rows.map((r) => r.dropId)).size,
    hosts: [...totals.values()].sort((a, b) => b.count - a.count || a.host.localeCompare(b.host)),
  };
}

/**
 * Why a GitLab zone's pushes and clones are held under egress, with the same inputs the push plan
 * uses (issue #820), or null when its GitLab host is reachable. Only the reason and the host are
 * named: never the baseUrl itself, which could carry a token, nor the project path.
 */
function gitlabEgressHeld(
  baseUrl: string,
  allow: string[],
): { summary: string; fix: string } | null {
  const target = gitlabPushHost(baseUrl, allow);
  if (!('why' in target)) return null;
  const summary = `pushes and clones of the project are held: ${target.why}`;
  let hostname = '';
  try {
    hostname = new URL(baseUrl).hostname;
  } catch {}
  // Allowed once listed: the only reason was the zone's list, and the host is the one to add.
  const listed = hostname ? gitlabPushHost(baseUrl, [hostname]) : null;
  if (listed && 'host' in listed)
    return {
      summary,
      fix: `Add ${listed.host} to the zone's egress.allow, then run the doctor again.`,
    };
  return {
    summary,
    fix: 'Egress allows only a DNS name: change gitlab.baseUrl to the GitLab host\'s https://<name> URL, or set egress.mode to "off".',
  };
}

const defaultLookupHost = async (host: string): Promise<string[]> =>
  (await lookup(host, { all: true })).map((a) => a.address);

/**
 * Whether a host resolves, from the server, to a private-network address: `unresolved` when the
 * lookup fails or passes `LOOKUP_TIMEOUT_MS`. The stick's proxy may see other DNS, so the doctor
 * only warns on it (issue #908).
 */
async function resolvesPrivate(
  d: DoctorDeps,
  host: string,
): Promise<'private' | 'public' | 'unresolved'> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), LOOKUP_TIMEOUT_MS);
  });
  try {
    const addrs = await Promise.race([
      Promise.resolve().then(() => (d.lookupHost ?? defaultLookupHost)(host)),
      late,
    ]);
    if (addrs === null) return 'unresolved';
    return addrs.some((a) => isPrivateNetworkAddress(a)) ? 'private' : 'public';
  } catch {
    return 'unresolved';
  } finally {
    clearTimeout(timer);
  }
}

/**
 * A GitLab zone's egress check, with what its host resolves to put ahead of today's result: a
 * private address that `egress.private` does not list is a warn, as the proxy will refuse it.
 */
async function egressCheck(d: DoctorDeps, zone: DropZoneConfig): Promise<DoctorCheck> {
  const today = egressToday(d, zone);
  if ((zone.egress?.mode ?? 'off') === 'off' || forgeKind(zone) !== 'gitlab') return today;
  if (today.status === 'fail') return today;
  const target = gitlabPushHost(zone.gitlab?.baseUrl ?? '', egressFor(zone)?.allow ?? []);
  if (!('host' in target)) return today;
  const host = target.host;
  const listed = (egressFor(zone)?.private ?? []).map((h) => normalizeHost(h) ?? h);
  if (listed.includes(host)) return today;
  const seen = await resolvesPrivate(d, host);
  if (seen === 'public') return today;
  if (seen === 'unresolved')
    return {
      ...today,
      summary: `${today.summary} (${host} could not be resolved from the server, so whether it is a private address was not checked)`,
    };
  const summary = `${host} resolves to a private address the egress proxy will refuse, so the zone's clones and pushes will fail`;
  const fix = `Add ${host} to the zone's egress.private (a guarded setting) and run the zone's drops on a stick with egress-private-v1. This is the server's DNS view; the stick's may differ.`;
  return {
    ...today,
    status: 'warn',
    summary: `${summary}; ${today.summary}`,
    fix: today.fix ? `${fix} ${today.fix}` : fix,
  };
}

function egressToday(d: DoctorDeps, zone: DropZoneConfig): DoctorCheck {
  const base = { id: 'zone.egress', zoneId: zone.id, doc: doc('egress') };
  const mode = zone.egress?.mode ?? 'off';
  if (mode === 'off')
    return {
      ...base,
      status: 'warn',
      summary: 'egress is off: a drop can reach any host on the internet',
      fix: `Set egress.mode to "monitor", run a doctor drop (jumpmaster ctl doctor ${zone.id} --drop) to see the hosts it uses, add any it needs to egress.allow, then set "enforce".`,
    };
  const allow = egressFor(zone)?.allow ?? [];
  if (forgeKind(zone) === 'gitlab') {
    const held = gitlabEgressHeld(zone.gitlab?.baseUrl ?? '', allow);
    if (held) return { ...base, status: 'fail', ...held };
  }
  const seen = egressSeen(d.db, zone.id, new Date(d.now().getTime() - EGRESS_WINDOW_MS));
  const window = `${seen.drops} drop(s) in the last ${EGRESS_WINDOW_MS / DAY_MS} days`;
  if (mode === 'monitor') {
    const unlisted = seen.hosts.filter(
      (h) => h.decision !== 'allow' && !hostAllowed(h.host, allow),
    );
    const names = [...new Set(unlisted.map((h) => h.host))];
    return {
      ...base,
      status: 'warn',
      summary:
        seen.drops === 0
          ? 'egress is in monitor mode, and no drop has run under it yet, so no host has been observed'
          : names.length > 0
            ? `egress is in monitor mode; observed hosts not in the allow list (${window}): ${names.join(', ')}`
            : `egress is in monitor mode, and every host observed in ${window} is in the allow list`,
      fix:
        names.length > 0
          ? `Add the hosts the drops need to egress.allow (leave out any you don't expect), run another doctor drop, and flip to enforce when this is empty.`
          : seen.drops === 0
            ? `Run a doctor drop (jumpmaster ctl doctor ${zone.id} --drop), then run the doctor again; flip to enforce when this is empty.`
            : 'Set egress.mode to "enforce": flip to enforce when this is empty, and it is.',
    };
  }
  const denied = [...new Set(seen.hosts.filter((h) => h.decision === 'deny').map((h) => h.host))];
  // Under enforce a denial is the control working: listed for the operator, not a warning. A host
  // the doctor drop itself needed and was denied shows as zone.doctor-drop's warn.
  if (denied.length > 0)
    return {
      ...base,
      status: 'pass',
      summary: `egress is enforced (${allow.length} allowed host entries); hosts drops tried and were refused, as enforce means, in ${window}: ${denied.slice(0, MAX_LISTED_HOSTS).join(', ')}${denied.length > MAX_LISTED_HOSTS ? ` and ${denied.length - MAX_LISTED_HOSTS} more` : ''} (add one to egress.allow only if a gate or tool needs it)`,
    };
  return {
    ...base,
    status: 'pass',
    summary: `egress is enforced (${allow.length} allowed host entries); no host was denied in ${window}`,
  };
}

function goalsCheck(zone: DropZoneConfig, d: DoctorDeps): DoctorCheck {
  const base = { id: 'zone.goals', zoneId: zone.id, doc: doc('crew') };
  const g = getGoals(d.db, zone.id);
  if (!g)
    return {
      ...base,
      status: 'warn',
      summary: `${zone.crew.goalPath} has not been read yet: the crew reads it on its next pass`,
      fix: `Check ${zone.crew.goalPath} exists on the default branch, and the project is active.`,
    };
  if (!g.parse.ok)
    return {
      ...base,
      status: 'fail',
      summary: `${zone.crew.goalPath} does not parse (read ${g.readAt}): ${g.parse.error}; the crew lead waits until it does`,
      fix: `Fix ${zone.crew.goalPath} on the default branch through a pull request (it is a protected path).`,
    };
  return {
    ...base,
    status: 'pass',
    summary: `${zone.crew.goalPath} parses: ${g.parse.objectives.length} objective(s) (read ${g.readAt})`,
  };
}

function crewCapCheck(zone: DropZoneConfig, d: DoctorDeps): DoctorCheck {
  const base = { id: 'zone.crew-cap', zoneId: zone.id, doc: doc('crew') };
  const now = d.now();
  const used = crewDropsToday(d.db, zone.id, now);
  const cap = zone.crew.maxDropsPerDay;
  if (cap === 0)
    return {
      ...base,
      status: 'pass',
      summary: `crew drops in the last 24 hours: ${used} (no daily limit; Claude usage paces the crew)`,
    };
  if (used < cap)
    return {
      ...base,
      status: 'pass',
      summary: `crew drops in the last 24 hours: ${used}/${cap}`,
    };
  // The cap frees a slot when the oldest counted drop (as crewDropsToday counts) leaves the day.
  const oldest = d.db
    .prepare(
      `SELECT created_at AS at FROM drops WHERE drop_zone_id = ? AND work_item_id IS NULL
         AND role NOT IN ('doctor', 'diagnose') AND created_at > ? AND state <> 'lost'
         AND COALESCE(json_extract(result_json, '$.status'), '') <> 'rate_limited'
       ORDER BY created_at LIMIT 1`,
    )
    .get(zone.id, new Date(now.getTime() - DAY_MS).toISOString()) as { at: string } | undefined;
  const until = oldest ? new Date(Date.parse(oldest.at) + DAY_MS).toISOString() : 'unknown';
  return {
    ...base,
    status: 'warn',
    summary: `crew paused: daily cap ${used}/${cap} until ${until}; only parked briefings are still diagnosed until then`,
    fix: `Nothing breaks: the crew resumes by itself. To allow more, raise crew.maxDropsPerDay (each crew drop spends usage).`,
  };
}

function modeCheck(zone: DropZoneConfig, d: DoctorDeps): DoctorCheck {
  const base = { id: 'zone.mode', zoneId: zone.id };
  const mode = getZoneMode(d.db, zone.id, zone.mode);
  if (mode === 'active') return { ...base, status: 'pass', summary: 'the project is active' };
  return {
    ...base,
    status: 'warn',
    summary:
      mode === 'paused'
        ? 'the project is paused: no new drop starts in it'
        : 'the project is in observe mode: it records what it would do and changes nothing',
    fix: `When ready: jumpmaster ctl resume ${zone.id}`,
  };
}

/**
 * A zone still on the ready label from before #198 (pinned at the upgrade): information, with the
 * way to `drop-ready` in the order that misses no ready issue (rename on GitHub, then the config).
 */
function readyLabelCheck(zone: DropZoneConfig): DoctorCheck {
  return {
    id: 'zone.ready-label',
    zoneId: zone.id,
    doc: doc('labels'),
    status: 'info',
    summary: `the project's ready label is ${zone.readyLabel}; the default is now ${DEFAULT_READY_LABEL}`,
    fix: `To switch: 1. rename the label on GitHub (Issues → Labels → \`${zone.readyLabel}\` → Edit, name it ${DEFAULT_READY_LABEL}), which keeps it on every issue; 2. then run jumpmaster ctl zones set ${zone.id} readyLabel=${DEFAULT_READY_LABEL}. In this order no ready issue is missed in between. Nothing breaks if you keep ${zone.readyLabel}.`,
  };
}

/** The zone's identity mode: two bots pass; starter mode warns with what it costs. */
function identityModeCheck(zone: DropZoneConfig): DoctorCheck {
  const base = { id: 'zone.identity', zoneId: zone.id, doc: doc('starter-mode') };
  if (zone.identity === 'starter')
    return {
      ...base,
      status: 'warn',
      summary: STARTER_WARNING,
      fix: `To add a reviewer identity: give a second account Write on ${zone.repo}, put its token in the file JM_GITHUB_REVIEWER_TOKEN_FILE names, set identity: "two-bot" in the project, require 1 approval with stale approvals dismissed in the ruleset, and restart. On a personal repository you can stay in starter mode with your own account (the owner, always an admin) by setting authorMayBeAdmin: true with a fine-grained token that has no Administration or Workflows permission.`,
    };
  return {
    ...base,
    status: 'pass',
    summary:
      'two-bot: separate author and reviewer identities; the reviewer approves each head on GitHub before the author merges',
  };
}

const DOCTOR_DROP_STALE_MS = 7 * DAY_MS;

/** The last non-empty line of a gate's output, cut short: what a person reads first. */
const lastLine = (text: string): string =>
  (
    text
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
      .at(-1) ?? ''
  ).slice(0, 200);

/**
 * The zone's latest doctor drop, as the live proof of what the server can't check from outside: the
 * Claude token answers, the default branch clones, services start, and the gates pass.
 */
function doctorDropCheck(d: DoctorDeps, zone: DropZoneConfig): DoctorCheck {
  const base = { id: 'zone.doctor-drop', zoneId: zone.id, doc: doc('doctor-drop') };
  const ask = `jumpmaster ctl doctor ${zone.id} --drop`;
  const row = d.db
    .prepare(
      `SELECT id, state, created_at AS createdAt, finished_at AS finishedAt,
         result_json AS resultJson
       FROM drops WHERE drop_zone_id = ? AND role = 'doctor'
       ORDER BY created_at DESC, rowid DESC LIMIT 1`,
    )
    .get(zone.id) as
    | {
        id: string;
        state: string;
        createdAt: string;
        finishedAt: string | null;
        resultJson: string | null;
      }
    | undefined;
  if (!row)
    return {
      ...base,
      status: 'skip',
      summary:
        'no doctor drop has run in this project yet, so the Claude token, the clone, services and gates are unproven',
      fix: `Run one: ${ask} (it spends one turn of usage), then run the doctor again once it has finished.`,
    };
  const at = { ...base, dropId: row.id };
  if ((ACTIVE_DROP_STATES as readonly string[]).includes(row.state))
    return {
      ...at,
      status: 'skip',
      summary: `doctor drop ${row.id} is ${row.state === 'queued' ? `queued for ${Math.round((d.now().getTime() - Date.parse(row.createdAt)) / 60_000)} minutes, ${doctorDropWait(d.db, d.config, zone, d.now())}` : row.state} (asked for at ${row.createdAt})`,
      fix: `Run the doctor again when it finishes. To give up on a queued drop: jumpmaster ctl doctor ${zone.id} --cancel`,
    };
  let result: DropResult | null = null;
  try {
    result = row.resultJson ? (JSON.parse(row.resultJson) as DropResult) : null;
  } catch {
    result = null;
  }
  const findings = DoctorResultSchema.safeParse(result?.doctor);
  // Cancelled (by --cancel, or by the kill switch) is a choice, not a finding: nothing ran.
  if (!findings.success && row.state === 'cancelled')
    return {
      ...at,
      status: 'skip',
      summary: `doctor drop ${row.id} was cancelled before it ran, so the Claude token, the clone, services and gates are unproven`,
      fix: `Run another when a stick can take it: ${ask}`,
    };
  if (!findings.success)
    return {
      ...at,
      status: 'fail',
      summary: `doctor drop ${row.id} ${row.state === 'lost' ? 'was lost (its stick stopped answering)' : row.state === 'cancelled' ? 'was cancelled' : `failed: ${result?.reason ?? 'it sent no findings'}`}`,
      fix: `Fix what it names (the stick's log has more: docker compose logs stick), then run another: ${ask}`,
    };
  const f = findings.data;
  const problems: string[] = [];
  const fixes: string[] = [];
  if (!f.claude.ok) {
    problems.push(`the Claude probe failed: ${f.claude.error ?? 'no reason given'}`);
    fixes.push(
      /auth|401|invalid api key|login/i.test(f.claude.error ?? '')
        ? 'The Claude token was rejected: run claude setup-token, write the new token to the JM_CLAUDE_TOKEN file, set claude.tokenCreatedAt, and restart the server.'
        : /usage limit|rate/i.test(f.claude.error ?? '')
          ? 'The Claude usage limit was reached: run the doctor drop again after it resets (usage.gate shows when).'
          : `Check the model the project asks for (${zone.model}) is available on your plan, and that the Claude token works.`,
    );
  }
  const branch = getDropZoneDefaultBranch(d.db, zone.id) ?? 'the default branch';
  if (!f.clone.ok) {
    problems.push(`cloning ${branch} failed: ${f.clone.error ?? 'no reason given'}`);
    fixes.push(
      'A private repository needs the read token (see forge.private-clone); otherwise check the stick host can reach github.com.',
    );
  }
  const down = f.services.filter((s) => !s.ok);
  if (down.length > 0) {
    problems.push(`service(s) never accepted a connection: ${down.map((s) => s.name).join(', ')}`);
    fixes.push(
      'Check the service image, its env and readyTimeoutSeconds in the project; on the stick host, docker logs shows why a sidecar did not start.',
    );
  }
  const red = f.gates.filter((g) => g.timedOut || g.exitCode !== 0);
  for (const g of red)
    problems.push(
      `gate ${g.name} ${g.timedOut ? 'timed out' : `exited ${g.exitCode ?? 'without a code'}`}${lastLine(g.outputTail) ? ` (last output: ${lastLine(g.outputTail)})` : ''}`,
    );
  if (red.length > 0)
    fixes.push(
      `Make the gates pass on ${branch} first: every agent pull request is judged by them, so a gate red on ${branch} parks every item. Run them locally, or fix the gate commands in the project.`,
    );
  if (f.clone.ok && f.gates.length === 0 && zone.gates.length > 0)
    problems.push('no gate ran, though the project declares gates');
  // What the drop reached, from its own egress events.
  const allow = egressFor(zone)?.allow ?? [];
  const events = d.db
    .prepare("SELECT data_json AS data FROM drop_events WHERE drop_id = ? AND kind = 'egress'")
    .all(row.id) as { data: string }[];
  const hosts = events.flatMap((e) => {
    try {
      const v = JSON.parse(e.data) as { host?: unknown; decision?: unknown };
      return typeof v.host === 'string' && typeof v.decision === 'string'
        ? [{ host: v.host, decision: v.decision }]
        : [];
    } catch {
      return [];
    }
  });
  const unlisted = [
    ...new Set(
      hosts
        .filter((h) => h.decision === 'unlisted' && !hostAllowed(h.host, allow))
        .map((h) => h.host),
    ),
  ];
  const denied = [...new Set(hosts.filter((h) => h.decision === 'deny').map((h) => h.host))];
  const egressNotes = [
    ...(unlisted.length ? [`observed outside the allow list: ${unlisted.join(', ')}`] : []),
    ...(denied.length ? [`denied: ${denied.join(', ')}`] : []),
  ];
  const when = row.finishedAt ?? row.createdAt;
  const head = `doctor drop ${row.id} (${when})`;
  if (problems.length > 0)
    return {
      ...at,
      status: 'fail',
      summary: `${head}: ${problems.join('; ')}${egressNotes.length ? `; egress ${egressNotes.join('; ')}` : ''}`,
      fix: `${fixes.join(' ')} Then run another: ${ask}`,
    };
  const proven = [
    `Claude answered${f.claude.servedModel ? ` (${f.claude.servedModel})` : ''}`,
    `cloned ${branch} at ${(f.clone.sha ?? '').slice(0, 7)}`,
    ...(f.services.length ? [`services up: ${f.services.map((s) => s.name).join(', ')}`] : []),
    f.gates.length
      ? `gates passed: ${f.gates.map((g) => `${g.name} (${(g.durationMs / 1000).toFixed(1)}s)`).join(', ')}`
      : 'the project has no gates',
  ].join(', ');
  if (egressNotes.length > 0)
    return {
      ...at,
      status: 'warn',
      summary: `${head}: ${proven}; egress ${egressNotes.join('; ')}`,
      fix: 'Add the hosts the drop needs to egress.allow (leave out any you do not expect), and run another doctor drop.',
    };
  if (d.now().getTime() - Date.parse(when) > DOCTOR_DROP_STALE_MS)
    return {
      ...at,
      status: 'warn',
      summary: `${head} passed, but is over a week old: ${proven}`,
      fix: `Run a fresh one after changing the image, the gates or the token: ${ask}`,
    };
  return { ...at, status: 'pass', summary: `${head}: ${proven}` };
}

/** A thrown check becomes a `fail` naming what threw (the run redacts it before anyone sees it). */
async function guard(
  id: string,
  zoneId: string | null,
  fn: () => Promise<DoctorCheck> | DoctorCheck,
  deadlineMs: number,
): Promise<DoctorCheck> {
  let timer: NodeJS.Timeout | undefined;
  // A read that never answers must not hang the run: past the deadline the check is a warn.
  const late = new Promise<DoctorCheck>((resolve) => {
    timer = setTimeout(
      () =>
        resolve({
          id,
          zoneId,
          status: 'warn',
          summary: `${id} did not answer within ${Math.round(deadlineMs / 1000)}s; the check did not run`,
          fix: 'Check the server can reach api.github.com, then run the doctor again.',
        }),
      deadlineMs,
    );
  });
  try {
    return await Promise.race([Promise.resolve().then(fn), late]);
  } catch (err) {
    const status = (err as { status?: unknown }).status;
    return {
      id,
      zoneId,
      status: 'fail',
      summary: `the check could not run: ${String((err as Error)?.message ?? err).split('\n')[0]}${typeof status === 'number' ? ` (HTTP ${status})` : ''}`,
      fix: 'Run the doctor again; if this repeats, the server log says more.',
    };
  } finally {
    clearTimeout(timer);
  }
}

/** The deadline-bound guard for this run. */
const guardFor =
  (d: DoctorDeps) =>
  (id: string, zoneId: string | null, fn: () => Promise<DoctorCheck> | DoctorCheck) =>
    guard(id, zoneId, fn, d.checkTimeoutMs ?? CHECK_TIMEOUT_MS);

export async function zoneChecks(
  d: DoctorDeps,
  zone: DropZoneConfig,
  sticks: Stick[],
): Promise<DoctorCheck[]> {
  const r = zoneReads(d, zone);
  const z = zone.id;
  const g = guardFor(d);
  const checks: Promise<DoctorCheck>[] = [
    g('zone.mode', z, () => modeCheck(zone, d)),
    g('stick.capabilities', z, () => stickCapabilityCheck(d, zone, sticks)),
    g('forge.author', z, () => identityCheck(d, zone, r, 'author')),
    g('forge.reviewer', z, () => identityCheck(d, zone, r, 'reviewer')),
    g('forge.admin', z, () => adminCheck(d, zone, r)),
    g('forge.author-reads', z, () => readsCheck(zone, r, 'author', appEntryFor(d, zone, 'author'))),
    g('forge.reviewer-reads', z, () =>
      readsCheck(zone, r, 'reviewer', appEntryFor(d, zone, 'reviewer')),
    ),
    g('forge.branch-rules', z, () => branchRulesCheck(d, zone, r)),
    g('forge.codeowners', z, () =>
      codeownersCheck(zone, r, reviewerAppOf(d, zone), twoAppAuthorOf(d, zone) !== undefined),
    ),
    g('forge.ci', z, () => ciCheck(zone, r)),
    g('forge.labels', z, () => labelsCheck(zone, r)),
    g('forge.private-clone', z, () => privateCloneCheck(d, zone, r)),
    g('zone.preset', z, () => presetCheck(zone, r)),
    g('zone.services', z, () => servicesCheck(d, zone, sticks)),
    g('zone.egress', z, () => egressCheck(d, zone)),
    g('zone.identity', z, () => identityModeCheck(zone)),
    ...(zone.readyLabel === LEGACY_READY_LABEL
      ? [g('zone.ready-label', z, () => readyLabelCheck(zone))]
      : []),
    ...(zone.crew.enabled
      ? [
          g('zone.goals', z, () => goalsCheck(zone, d)),
          g('zone.crew-cap', z, () => crewCapCheck(zone, d)),
        ]
      : []),
  ];
  return [
    ...(await Promise.all(checks)),
    await g('zone.doctor-drop', z, () => doctorDropCheck(d, zone)),
  ];
}

const CREDENTIAL_KINDS = {
  missing: {
    id: 'credential.missing',
    fix: 'Enter it under System, Credentials (or write its file under secrets/ and run jumpmaster ctl secrets reload); the project stays parked until then.',
  },
  kind: {
    id: 'credential.kind',
    fix: 'Replace the token with a fine-grained one (github_pat_) limited to the repository, under System, Credentials.',
  },
  same: {
    id: 'credential.same',
    fix: 'The reviewer token must belong to a second account: replace it under System, Credentials.',
  },
} as const;

/** One check per problem kind and zone: what parks the zone's dispatch, and its fix. */
function credentialChecks(d: DoctorDeps, zone: DropZoneConfig): DoctorCheck[] {
  const problems = (d.credentials?.problems ?? []).filter((p) => p.zoneId === zone.id);
  return (Object.keys(CREDENTIAL_KINDS) as (keyof typeof CREDENTIAL_KINDS)[]).map((kind) => {
    const { id, fix } = CREDENTIAL_KINDS[kind];
    const hits = problems.filter((p) => p.kind === kind);
    if (hits.length === 0)
      return {
        id,
        zoneId: zone.id,
        status: 'pass',
        summary: `no ${kind === 'missing' ? 'missing credential' : kind === 'kind' ? 'credential of the wrong kind' : 'shared account'} for ${zone.id}`,
      };
    return {
      id,
      zoneId: zone.id,
      status: 'fail',
      summary: hits.map((p) => `${p.credential}: ${p.message}`).join('; '),
      credentials: hits.map((p) => p.credential),
      fix,
      doc: doc('tokens'),
    };
  });
}

export const SHADOWED_TOKEN_FIX =
  'Remove the one you do not mean: delete the file (then jumpmaster ctl secrets reload), or remove the vault entry with jumpmaster ctl secrets remove <name>.';
export const SHADOWED_APP_FIX =
  'For a GitHub App entry (github-app/<owner>/<role>), keep the one you mean: delete the file secrets/github-app/<owner>/<role>.json (then jumpmaster ctl secrets reload), or remove the vault copy with jumpmaster ctl secrets remove github-app/<owner>/<role>.';

const isAppShadow = (s: Shadowed | ShadowedAppEntry): s is ShadowedAppEntry => 'inUse' in s;

function shadowedCheck(d: DoctorDeps): DoctorCheck {
  const base = { id: 'credential.shadowed', zoneId: null, doc: doc('tokens') };
  const list = d.credentials?.shadowed ?? [];
  if (list.length === 0)
    return {
      ...base,
      status: 'pass',
      summary: 'no credential is set both in a file and in the vault',
    };
  // Names, paths and fingerprints only: never an entry's value.
  const fix = [
    ...(list.some((s) => !isAppShadow(s)) ? [SHADOWED_TOKEN_FIX] : []),
    ...(list.some(isAppShadow) ? [SHADOWED_APP_FIX] : []),
  ].join(' ');
  return {
    ...base,
    status: 'warn',
    credentials: list.map((x) => x.name),
    summary: list
      .map(
        (s) =>
          `${s.name} is set by ${s.path} (${s.fileFingerprint}) and in the vault (${s.vaultFingerprint}): ${isAppShadow(s) && s.inUse === 'vault' ? 'the vault entry' : 'the file'} is in use`,
      )
      .join('; '),
    fix,
  };
}

function vaultKeyCheck(d: DoctorDeps): DoctorCheck {
  const base = { id: 'vault.key', zoneId: null, doc: doc('tokens') };
  const k = d.credentials?.vaultKey ?? { status: 'disabled' as const };
  if (k.status === 'mismatch')
    return {
      ...base,
      status: 'fail',
      summary: `${KEY_CHANGED} (${k.names.join(', ')})`,
      fix: 'Put back the key file JM_VAULT_KEY_FILE names (secrets/vault_key) from the backup taken with the data, or re-enter each credential under System, Credentials.',
    };
  if (k.status === 'disabled')
    return {
      ...base,
      status: 'skip',
      summary:
        'no vault key (the vault is off: turn it on under System, Credentials, or set JM_VAULT_KEY_FILE): credentials come from files and the environment only',
    };
  const keyFile = d.credentials?.vaultKeyFile ?? d.env.vaultKeyFile;
  // CLAIM = PROOF: no examined key path, no pass.
  if (!keyFile)
    return {
      ...base,
      status: 'info',
      summary:
        'the vault is on, but its key file is not known here, so where it is stored was not examined',
    };
  // Real paths on both sides: a symlinked data directory or key path can't hide the overlap.
  const real = (p: string): string => {
    try {
      return realpathSync(p);
    } catch {
      return resolvePath(p);
    }
  };
  const data = real(d.config.dataDir);
  if (real(keyFile).startsWith(data + sep))
    return {
      ...base,
      status: 'warn',
      summary: VAULT_KEY_IN_DATA_DIR,
      fix: `The key file is ${keyFile}, under the data directory ${d.config.dataDir}. Keep it out of any copy or backup of the data directory until it is replaced.`,
    };
  return {
    ...base,
    status: 'pass',
    summary:
      k.status === 'empty'
        ? `the vault key ${keyFile} is set; the vault is empty`
        : `every vault entry decrypts with the key ${keyFile}`,
  };
}

/**
 * The release images the server mirrors for sticks (issue #140): no lock is information (a
 * checkout has nothing to mirror), every image complete a pass, any failed a warn naming each
 * image and its reason, and a mirror still at work information. The pass names the store's size
 * on disk (issue #426).
 */
function imageMirrorCheck(status: MirrorStatus): DoctorCheck {
  const base = { id: 'server.image-mirror', zoneId: null };
  if (!status.lock)
    return {
      ...base,
      status: 'info',
      summary: 'no image lock: the server runs from a checkout; nothing to mirror',
    };
  const current = status.images.filter((i) => i.current);
  const failed = current.filter((i) => i.state === 'failed');
  if (failed.length > 0)
    return {
      ...base,
      status: 'warn',
      summary: `${failed.length} of ${current.length} release images could not be mirrored: ${failed
        .map((i) => `${i.name}: ${i.error ?? 'unknown'}`)
        .join('; ')}`,
      fix: 'The mirror retries with backoff. A refusal from the registry needs the registryReadToken credential (System, Credentials, or JM_REGISTRY_READ_TOKEN) with read access to the packages.',
    };
  const busy = current.filter((i) => i.state !== 'complete');
  if (busy.length > 0)
    return {
      ...base,
      status: 'info',
      summary: `${busy.length} of ${current.length} release images are still being mirrored`,
    };
  const platforms = [...new Set(current.flatMap((i) => i.platforms))].sort();
  return {
    ...base,
    status: 'pass',
    summary: `${current.length} release images mirrored for sticks (${platforms.join(', ')})${
      status.storeBytes !== undefined ? `; store ${kib(status.storeBytes)}` : ''
    }`,
  };
}

const kib = (bytes: number): string =>
  bytes < 1024
    ? `${bytes} B`
    : bytes < 1024 ** 2
      ? `${(bytes / 1024).toFixed(1)} KiB`
      : bytes < 1024 ** 3
        ? `${(bytes / 1024 ** 2).toFixed(1)} MiB`
        : `${(bytes / 1024 ** 3).toFixed(1)} GiB`;

/**
 * Transcript retention (issue #197): each zone's setting with its drops due, and the archive
 * directory's size, as information; a warn while an archive write failed in the last 24 hours
 * (the drop kept its events, and the next hourly pass tries again).
 */
function transcriptsCheck(d: DoctorDeps): DoctorCheck {
  const now = d.now();
  const zones = d.config.dropZones.map((z) => {
    const t = z.transcripts ?? { retainDays: 90, archive: true };
    if (t.retainDays === 0) return `${z.id} keeps forever`;
    const due = countDueDrops(d.db, z, now);
    return `${z.id} keeps ${t.retainDays} days, ${t.archive ? 'archived' : 'not archived'} (${due} drop${due === 1 ? '' : 's'} due)`;
  });
  const setting = `transcript retention: ${zones.length > 0 ? zones.join('; ') : 'no projects'}; archive directory ${kib(archiveDirBytes(d.config.dataDir))}`;
  const base = { id: 'transcripts.retention', zoneId: null };
  const f = lastArchiveFailure(d.db);
  if (f && now.getTime() - Date.parse(f.at) < FAILURE_WINDOW_MS)
    return {
      ...base,
      status: 'warn',
      summary: `an archive write failed at ${f.at} (drop ${f.dropId} in project ${f.zone}: ${f.error}); its events were kept. ${setting}`,
      fix: `Make ${d.config.dataDir}/${ARCHIVE_DIR} writable by the server's user (and the disk not full); the next hourly pass archives the drop and prunes it.`,
    };
  return { ...base, status: 'info', summary: setting };
}

/** A credential whose last-seen remaining calls are under this share of its limit is warned. */
const LOW_BUDGET_SHARE = 0.1;
/** A rate limit hit this recently is warned. */
const LIMITED_WINDOW_MS = 60 * 60_000;

/**
 * GitHub's rate limit per credential (issue #995): `warn` when one was rate-limited in the last
 * hour or its remaining calls are under 10% of its limit; `pass` when every credential has data
 * and none is; `skip` when nothing is recorded yet (absence is not health). Keys are shortened
 * hashes, never a credential.
 */
export function githubRateLimitCheck(rows: BudgetRow[], now: Date): DoctorCheck {
  const base = { id: 'install.github-rate-limit', zoneId: null };
  if (rows.length === 0)
    return { ...base, status: 'skip', summary: 'no GitHub reads yet since the server started' };
  const said = (r: BudgetRow) =>
    `credential ${r.key}: ${r.remaining ?? '?'}/${r.limit ?? '?'}${r.resetAt ? `, resets ${hhmmUtc(r.resetAt)}` : ''}`;
  const problems = rows.flatMap((r) => {
    const limited =
      r.lastLimitedAt !== null && now.getTime() - Date.parse(r.lastLimitedAt) < LIMITED_WINDOW_MS;
    const low =
      r.limit !== null && r.remaining !== null && r.remaining < r.limit * LOW_BUDGET_SHARE;
    if (!limited && !low) return [];
    const why = [
      ...(limited ? [`rate-limited at ${hhmmUtc(r.lastLimitedAt as string)}`] : []),
      ...(low ? ['under 10% of its limit left'] : []),
      ...(r.blockedUntil && Date.parse(r.blockedUntil) > now.getTime()
        ? [`its projects wait until ${hhmmUtc(r.blockedUntil)}`]
        : []),
      ...(r.skippedPasses > 0 ? [`${r.skippedPasses} passes skipped since start`] : []),
    ];
    return [`${said(r)} (${why.join('; ')})`];
  });
  if (problems.length > 0)
    return {
      ...base,
      status: 'warn',
      summary: `GitHub's API rate limit runs short: ${problems.join('; ')}`,
      fix: 'Passes for the limited credential wait for its reset on their own. If it keeps happening, give each project its own credential or move it to the GitHub App, or raise pollSeconds.',
    };
  const known = rows.filter((r) => r.limit !== null && r.remaining !== null);
  if (known.length < rows.length)
    return {
      ...base,
      status: 'skip',
      summary: 'no GitHub rate-limit headers seen yet for every credential',
    };
  return {
    ...base,
    status: 'pass',
    summary: `GitHub's API rate limit has room: ${known.map(said).join('; ')}`,
  };
}

/** Every check, global ones first, then each zone's (zones in parallel). */
export async function runChecks(
  d: DoctorDeps,
  opts: { zoneId?: string } = {},
): Promise<DoctorCheck[]> {
  const sticks = listSticks(d.db);
  const g = guardFor(d);
  const global = await Promise.all([
    g('config.listen', null, () => listenCheck(d)),
    g('config.uid', null, () => uidCheck(d)),
    g('config.secret-files', null, () => secretFilesCheck(d)),
    g('claude.token-age', null, () => tokenAgeCheck(d)),
    g('claude.plan', null, () => planCheck(d)),
    g('control.kill', null, () => killCheck(d)),
    g('chat.service', null, () => chatServiceCheck(d.chatHealth)),
    g('server.public-url', null, () => publicUrlCheck(d)),
    ...(d.imageMirror
      ? [
          g('server.image-mirror', null, () =>
            imageMirrorCheck((d.imageMirror as () => MirrorStatus)()),
          ),
        ]
      : []),
    g('usage.gate', null, () => usageCheck(d)),
    g('transcripts.retention', null, () => transcriptsCheck(d)),
    g('install.github-rate-limit', null, () =>
      githubRateLimitCheck(d.githubBudget ? d.githubBudget() : budgetSnapshot(d.now()), d.now()),
    ),
    g('stick.seen', null, () => stickSeenCheck(d, sticks)),
    g('stick.image-policy', null, () => imagePolicyCheck(d, sticks)),
    g('stick.volumes', null, () => stickVolumesCheck(d, sticks)),
    ...(d.configStatus
      ? [
          g('config.file', null, () => configFileCheck(d.configStatus as ConfigStatus)),
          g('config.restart', null, () => restartCheck(d.configStatus as ConfigStatus)),
        ]
      : []),
    ...(d.credentials
      ? [
          ...(d.credentials.install
            ? [g('credential.install', null, () => installCredentialCheck(d))]
            : []),
          g('credential.shadowed', null, () => shadowedCheck(d)),
          g('vault.key', null, () => vaultKeyCheck(d)),
        ]
      : []),
  ]);
  const zones = d.config.dropZones.filter((z) => opts.zoneId === undefined || z.id === opts.zoneId);
  const perZone = await Promise.all(zones.map((z) => zoneChecks(d, z, sticks)));
  const creds = d.credentials ? zones.flatMap((z) => credentialChecks(d, z)) : [];
  const chatReads = zones.flatMap((z) => chatReadCheck(d, z) ?? []);
  return [...global, ...perZone.flat(), ...chatReads, ...creds];
}
