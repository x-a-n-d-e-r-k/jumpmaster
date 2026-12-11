import { X509Certificate } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import {
  ContainerLimitsSchema,
  GateSpecSchema,
  hostAllowed,
  isGitLabProjectPath,
  isRepoFullName,
  normalizeHost,
  PresetSchema,
  protectedPathMatches,
  type Role,
  RoleSchema,
  ServiceSpecSchema,
  VerificationSpecSchema,
  validAllowEntry,
} from '@jumpmaster/protocol';
import { z } from 'zod';
import { ZONE_MODES } from './db/repo.js';
import { FORGE_KINDS, forgeKind, isHttpsOrigin } from './forge/kind.js';
import { IMAGE_LOCK_PATH, loadImageLock, resolveImage } from './presets.js';
import { publicUrlProblem } from './reach.js';
import { readSecret } from './secrets.js';
import {
  gateSecretName,
  MIN_GATE_SECRET,
  type Resolved,
  type ResolvedCredential,
  resolveCredentials,
} from './vault/credentials.js';

/**
 * The Claude plans, as declared. `ultra` is the $200/mo plan (#144); it has no 5-hour window.
 * A stored `max` still loads.
 */
export const CLAUDE_PLANS = [
  'pro',
  'max',
  'ultra',
  'team_standard',
  'team_premium',
  'enterprise',
] as const;

const PLAN_LABELS: Record<(typeof CLAUDE_PLANS)[number], string> = {
  pro: 'Pro',
  max: 'Max ($100/mo)',
  ultra: 'Ultra ($200/mo)',
  team_standard: 'Team (standard seat)',
  team_premium: 'Team (premium seat)',
  enterprise: 'Enterprise',
};

/** A plan as the UI names it, in prose; the stored value stays the plan key. */
export const planLabel = (plan: string): string =>
  (PLAN_LABELS as Record<string, string>)[plan] ?? plan;

/** An image by digest (`name@sha256:<64 hex>`), the only form a signed zone runs. */
const DIGEST_REF = /^[^\s@-][^\s@]*@sha256:[0-9a-f]{64}$/;
/** A GitHub user login, or an app's `slug[bot]` login. */
const LOGIN_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})(\[bot\])?$/;

export const DEFAULT_PROTECTED_PATHS = [
  '.github/**',
  '.claude/**',
  'CODEOWNERS',
  'GOAL.md',
  '.npmrc',
  // Package-manager config, hooks and patches can swap the tools the gates run.
  'npm-shrinkwrap.json',
  'pnpm-workspace.yaml',
  // Any pnpmfile pnpm could load (.cjs, .mjs, .js, with or without the dot).
  '.pnpmfile.*',
  'pnpmfile.*',
  'patches/**',
  '.yarnrc',
  '.yarnrc.yml',
  // Installed code and package-manager state committed into the tree.
  'node_modules/**',
  '**/node_modules/**',
  '.pnp.*',
  '.yarn/**',
  '.pnpm-store/**',
  '.gitattributes',
  '.gitmodules',
  'jumpmaster*.json',
  'CLAUDE.md',
  'AGENTS.md',
  '.mcp.json',
  'vitest.config.*',
  'vite.config.*',
  'jest.config.*',
  '.mocharc*',
  'playwright.config.*',
  'babel.config.*',
];

export const DEFAULT_PIDS_LIMIT = 512;
/** The label that hands an issue to Jumpmaster when a zone sets none (#198). */
export const DEFAULT_READY_LABEL = 'drop-ready';
export const MIN_POLL_SECONDS = 5;
export const MAX_POLL_SECONDS = 86_400;
export const EGRESS_MODES = ['off', 'monitor', 'enforce'] as const;
/**
 * `two-bot`: an author and a reviewer account. `starter`: the author account alone; the reviewer
 * drop's verdict is kept in Jumpmaster, not posted, and the author merges on it and green CI.
 */
export const IDENTITIES = ['two-bot', 'starter'] as const;
export type Identity = (typeof IDENTITIES)[number];

/** What starter mode costs, as the doctor, README and install runbook state it. */
export const STARTER_WARNING =
  "starter mode: the author token can merge any green PR, including an unreviewed one; it is held by the server and by the trooper's root process in implement, heal and resolve drops. Use a fine-grained token for this repository only, with no Workflows permission, or add a reviewer identity.";
/** Services a zone may declare with egress on: each drop's /28 gives them .8 to .14. */
export const MAX_EGRESS_SERVICES = 6;

const CREW_DEFAULTS = {
  enabled: false,
  goalPath: 'GOAL.md',
  cycleMinutes: 60,
  maxDropsPerDay: 0,
  stagedLabel: 'agent-staged',
  maxStaged: 3,
  refutePromotes: true,
  maxRefute: 3,
  maxTriage: 2,
  arbiter: true,
  auditPerCycle: 1,
  autoRetry: true,
  closeDone: true,
  triageBacklog: true,
  backlogSkipLabels: ['epic', 'idea', 'needs-design', 'needs-feedback', 'wontfix'],
};

export type McpConfig = {
  enabled: boolean;
  maxBodyBytes: number;
  writesPerHour: number;
  /** Tool calls of any kind one token may make in a trailing hour. */
  callsPerHour: number;
  maxOpenBriefings: number;
};

export const MCP_DEFAULTS: McpConfig = {
  enabled: false,
  maxBodyBytes: 262_144,
  writesPerHour: 20,
  callsPerHour: 600,
  maxOpenBriefings: 5,
};

/** The MCP settings with defaults filled in; absent means off. */
export function mcpConfigOf(config: Pick<Config, 'mcp'>): McpConfig {
  return { ...MCP_DEFAULTS, ...config.mcp };
}

/** The crew chat's settings (#336): the model a turn runs, how many turns run at once, and how long one may take. */
export type ChatConfig = {
  model: string;
  maxConcurrentTurns: number;
  turnMinutes: number;
};

export const CHAT_DEFAULTS: ChatConfig = {
  model: 'claude-opus-5-5',
  maxConcurrentTurns: 2,
  turnMinutes: 10,
};

/** The chat settings with defaults filled in. */
export function chatConfigOf(config: Pick<Config, 'chat'>): ChatConfig {
  return { ...CHAT_DEFAULTS, ...config.chat };
}

const CrewSchema = z
  .object({
    enabled: z.boolean().default(CREW_DEFAULTS.enabled),
    /** The objective ladder the crew reads; must be a protected path so no drop can edit it. */
    goalPath: z.string().min(1).default(CREW_DEFAULTS.goalPath),
    cycleMinutes: z.number().positive().default(CREW_DEFAULTS.cycleMinutes),
    maxDropsPerDay: z.number().int().nonnegative().default(CREW_DEFAULTS.maxDropsPerDay),
    /** Crew-filed issues wait under this label until Command promotes them. */
    stagedLabel: z.string().min(1).default(CREW_DEFAULTS.stagedLabel),
    maxStaged: z.number().int().nonnegative().default(CREW_DEFAULTS.maxStaged),
    /**
     * Lets a crew refute promote an issue (still held one pass with a Reject option). On unless a
     * zone sets it false, which puts each passing refute to Command as a Promote briefing.
     */
    refutePromotes: z.boolean().default(CREW_DEFAULTS.refutePromotes),
    maxRefute: z.number().int().min(1).default(CREW_DEFAULTS.maxRefute),
    /** Triage attempts on one issue text before it is put to Command as failed. */
    maxTriage: z.number().int().min(1).default(CREW_DEFAULTS.maxTriage),
    /** Lets a Fable arbiter settle a crew disagreement instead of briefing; false briefs as before. */
    arbiter: z.boolean().default(CREW_DEFAULTS.arbiter),
    /**
     * Commits merged to the default branch the crew audits per lead cycle, oldest first. A
     * refuted one becomes a staged crew issue; 0 turns the audit off.
     */
    auditPerCycle: z.number().int().min(0).default(CREW_DEFAULTS.auditPerCycle),
    /** Lets the crew retry a failed implementation once on its own diagnosis; false briefs. */
    autoRetry: z.boolean().default(CREW_DEFAULTS.autoRetry),
    /**
     * Lets crew triage close an issue it finds already done, once the server has verified the
     * evidence it cites (#466); false leaves the comment and keeps the issue open.
     */
    closeDone: z.boolean().default(CREW_DEFAULTS.closeDone),
    /**
     * Sends open issues that carry no Jumpmaster label to crew triage (#467), paced and once per
     * body text, trusted authors only.
     */
    triageBacklog: z.boolean().default(CREW_DEFAULTS.triageBacklog),
    /** A backlog issue carrying any of these labels (compared without case) is not sent. */
    backlogSkipLabels: z
      .array(z.string().min(1))
      .default(() => [...CREW_DEFAULTS.backlogSkipLabels]),
  })
  .default(CREW_DEFAULTS);

/** A GitHub numeric id: a positive safe integer. */
const GitHubId = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);

/** A zone's raw fields as a refinement sees them: the other fields may have failed. */
type ZoneInput = {
  repo?: unknown;
  forge?: unknown;
  gitlab?: unknown;
  githubApp?: unknown;
  egress?: unknown;
};
const zoneInput = (v: unknown): ZoneInput =>
  typeof v === 'object' && v !== null ? (v as ZoneInput) : {};
/** `when`: run even if another field failed, as a field refinement would (the forge is known). */
const whenForge =
  (kind: 'github' | 'gitlab') =>
  (p: { value: unknown }): boolean => {
    const zone = zoneInput(p.value);
    if (zone.forge !== undefined && zone.forge !== 'github' && zone.forge !== 'gitlab')
      return false;
    return forgeKind(zone as { forge?: 'github' | 'gitlab' }) === kind;
  };

/** Operator text shown in a message: printable ASCII only, cut short (as the egress proxy's). */
const shown = (s: string): string => s.replace(/[^\x20-\x7e]/g, '?').slice(0, 100);

/** The canonical host of a GitLab zone's `gitlab.baseUrl`, or null when it has none. */
function gitlabHostOf(zone: ZoneInput): string | null {
  const baseUrl = (zone.gitlab as { baseUrl?: unknown } | undefined)?.baseUrl;
  if (typeof baseUrl !== 'string') return null;
  try {
    return normalizeHost(new URL(baseUrl).hostname);
  } catch {
    return null;
  }
}

/**
 * `egress.private` (issue #890, Ruling 125): only a GitLab zone's own host, as a plain host name
 * its `egress.allow` allows. Unlike the other forge rules, each message names the entry: a host
 * name is not a secret, and the operator needs to see which entry to fix. It is shown printable
 * and cut short, as the egress proxy shows `JM_EGRESS_PRIVATE` entries.
 */
function egressPrivateRule(v: unknown, ctx: z.RefinementCtx<unknown>, isGitlab: boolean): void {
  const zone = zoneInput(v);
  const egress = zone.egress as { allow?: unknown; private?: unknown } | undefined;
  const list = Array.isArray(egress?.private) ? (egress.private as unknown[]) : [];
  if (list.length === 0) return;
  if (!isGitlab) {
    ctx.addIssue({
      code: 'custom',
      path: ['egress', 'private'],
      message: 'egress.private applies only to a zone with forge: gitlab, for its GitLab host',
    });
    return;
  }
  const allow = Array.isArray(egress?.allow)
    ? (egress.allow as unknown[]).filter((e): e is string => typeof e === 'string')
    : [];
  const own = gitlabHostOf(zone);
  list.forEach((entry, i) => {
    const text = typeof entry === 'string' ? entry : String(entry);
    const host = typeof entry !== 'string' || entry.startsWith('*.') ? null : normalizeHost(entry);
    const name = `egress.private entry "${shown(text)}"`;
    const message =
      host === null
        ? `${name} is not a plain host name: no wildcard, IP address, port, path or URL`
        : !hostAllowed(host, allow)
          ? `${name} is not allowed by the zone's egress.allow: add it to egress.allow or remove it from egress.private`
          : host !== own
            ? `${name} is not this zone's GitLab host (the host of gitlab.baseUrl)`
            : null;
    if (message !== null) ctx.addIssue({ code: 'custom', path: ['egress', 'private', i], message });
  });
}

/**
 * The rules that depend on a zone's forge (issue #667), on `DropZoneObject` itself so every parse
 * of a zone, the add baseline's and the catalog's included, keeps them. Each message names the
 * field, never the value, except `egress.private`'s (a host name, not a secret).
 */
function zoneForgeRules() {
  const github = whenForge('github');
  const gitlab = whenForge('gitlab');
  return [
    // The one owner/name rule (issue #265), with its path and message as before.
    z.refine((v: unknown) => isRepoFullName(String(zoneInput(v).repo)), {
      path: ['repo'],
      message: 'repo must be "owner/name" with a valid GitHub owner and repository name',
      when: (p) => github(p) && typeof zoneInput(p.value).repo === 'string',
    }),
    z.refine((v: unknown) => isGitLabProjectPath(String(zoneInput(v).repo)), {
      path: ['repo'],
      message:
        'repo must be a GitLab project path: two or more segments of letters, digits, _, - and .',
      when: (p) => gitlab(p) && typeof zoneInput(p.value).repo === 'string',
    }),
    z.refine((v: unknown) => zoneInput(v).gitlab !== undefined, {
      path: ['gitlab'],
      message: 'a zone with forge: gitlab needs gitlab.baseUrl',
      when: gitlab,
    }),
    z.refine((v: unknown) => zoneInput(v).gitlab === undefined, {
      path: ['gitlab'],
      message: 'gitlab applies only to a zone with forge: gitlab',
      when: github,
    }),
    z.refine((v: unknown) => zoneInput(v).githubApp === undefined, {
      path: ['githubApp'],
      message: 'githubApp applies to GitHub zones only',
      when: gitlab,
    }),
    z.superRefine((v: unknown, ctx) => egressPrivateRule(v, ctx, gitlab({ value: v })), {
      when: (p) => github(p) || gitlab(p),
    }),
  ];
}

/** A GitLab zone's `gitlab.caCert` bounds (issue #918). */
export const CA_CERT_MAX_BYTES = 64 * 1024;
export const CA_CERT_MAX_BLOCKS = 16;

/** One certificate of a CA bundle, as the guard names it: never its PEM text. */
export type CaCertInfo = { subject: string; fingerprint256: string };

const PEM_BLOCK = /-----BEGIN ([^-\r\n]*)-----([\s\S]*?)-----END \1-----/g;

/**
 * Reads a PEM bundle of 1 to `CA_CERT_MAX_BLOCKS` certificates, `CA_CERT_MAX_BYTES` at most, with
 * only whitespace outside its blocks and no block of another type (a private key). The reason
 * names the fault, never any of the text.
 */
export function parseCaBundle(
  pem: string,
): { ok: true; certs: CaCertInfo[] } | { ok: false; reason: string } {
  if (Buffer.byteLength(pem, 'utf8') > CA_CERT_MAX_BYTES)
    return { ok: false, reason: 'must be at most 64 KiB' };
  const certs: CaCertInfo[] = [];
  let outside = '';
  let last = 0;
  let foreign = false;
  for (const m of pem.matchAll(PEM_BLOCK)) {
    outside += pem.slice(last, m.index);
    last = m.index + m[0].length;
    if (m[1] !== 'CERTIFICATE') {
      foreign = true;
      continue;
    }
    try {
      const x = new X509Certificate(m[0]);
      certs.push({ subject: x.subject.split('\n').join(', '), fingerprint256: x.fingerprint256 });
    } catch {
      return { ok: false, reason: 'has a certificate block that does not parse' };
    }
  }
  outside += pem.slice(last);
  if (foreign)
    return {
      ok: false,
      reason: 'may hold only certificate blocks, never a private key or another PEM block',
    };
  if (outside.trim() !== '')
    return { ok: false, reason: 'may hold only whitespace outside its certificate blocks' };
  if (certs.length < 1 || certs.length > CA_CERT_MAX_BLOCKS)
    return { ok: false, reason: `must hold 1 to ${CA_CERT_MAX_BLOCKS} certificates` };
  return { ok: true, certs };
}

/**
 * A zone's fields with their defaults and its forge rules (`zoneForgeRules`), without the other
 * cross-field rules (the add baseline parses with it).
 */
export const DropZoneObject = z
  .object({
    id: z.string().min(1),
    /**
     * The repository: `owner/name` on GitHub, the project path on GitLab. Its rule depends on
     * `forge`, so it is checked below, on the object (`zoneForgeRules`).
     */
    repo: z.string(),
    /**
     * The forge the zone lives on (spec §5.5). Absent means `github`, and nothing fills it in: a
     * GitHub zone's document stays as it was (`forgeKind` reads it).
     */
    forge: z.enum(FORGE_KINDS).optional(),
    /** A GitLab zone's instance: required with `forge: gitlab`, refused otherwise. */
    gitlab: z
      .object({
        // The message names the field, never the value.
        baseUrl: z.string().refine(isHttpsOrigin, {
          message:
            'gitlab.baseUrl must be an https:// origin, with no credentials, path, query or fragment',
        }),
        /**
         * The PEM certificates of a private CA the GitLab host's certificate is issued by (issue
         * #918). Nothing reads it yet; adding a certificate is guarded (`GUARDED_PATHS`).
         */
        caCert: z
          .string()
          .superRefine((pem, ctx) => {
            const r = parseCaBundle(pem);
            if (!r.ok) ctx.addIssue({ code: 'custom', message: `gitlab.caCert ${r.reason}` });
          })
          .optional(),
      })
      .optional(),
    readyLabel: z.string().default(DEFAULT_READY_LABEL),
    gates: z.array(GateSpecSchema),
    services: z
      .array(ServiceSpecSchema)
      .default([])
      .superRefine((list, ctx) => {
        const names = list.map((s) => s.name);
        const repeated = names.find((n, i) => names.indexOf(n) !== i);
        if (repeated) ctx.addIssue({ code: 'custom', message: `duplicate service: ${repeated}` });
      }),
    verification: z.array(VerificationSpecSchema).default([]),
    limits: ContainerLimitsSchema.default({ pids: DEFAULT_PIDS_LIMIT }),
    /**
     * Open agent PRs to take over at cutover, even without the server's marker. Listed by number
     * because a person may author both these and hand-opened PRs, so the login can't tell them apart.
     */
    adoptPulls: z.array(z.number().int().positive()).default([]),
    maxConcurrentImplement: z.number().int().positive().default(1),
    /**
     * The most items the zone has in `pr_open` before it starts no new implement drop (#291).
     * Absent: no cap. Resolve, heal, review, resume and crew drops are never held by it.
     */
    maxOpenPrs: z.number().int().min(1).max(50).optional(),
    /**
     * Hours since the zone's last merge after which, with 3 or more PRs open, the zone starts no
     * new implement drop (#989), until something merges. The clock starts at the last merge, so a
     * zone whose last merge is older than this holds as soon as its third PR opens; with no merge
     * ever, it starts when the earliest of the open PRs was first seen (a new push to it does not
     * move it, #1038). 0 turns the hold off. Resolve, heal, review, resume and crew drops are
     * never held by it.
     */
    mergeStallHours: z.number().int().min(0).max(72).default(4),
    /**
     * The CI backlog check (#997): when `ciBacklogPrs` or more open PRs have checks that have waited
     * `ciBacklogMinutes` for a runner, one briefing is raised and no new implement starts. 0 minutes
     * turns it off. Absent: `CI_BACKLOG_DEFAULTS`, applied when read (`ciBacklogSettings`), so a
     * stored zone document stays as it was.
     */
    ciBacklogMinutes: z.number().int().min(0).max(1440).optional(),
    ciBacklogPrs: z.number().int().min(2).max(50).optional(),
    /** How long an unresolved forge write may stay unknown; defaults to ciDeadlineMinutes. */
    outboxDeadlineMinutes: z.number().positive().optional(),
    /** Names of secrets for gate steps; values come from JM_ZONE_SECRET_<ZONE>_<NAME>[_FILE]. */
    gateSecrets: z.array(z.string()).default([]),
    /** The starting mode, used only until an operator stores one. */
    mode: z.enum(ZONE_MODES).default('active'),
    /** The trooper image. Optional when `preset` is set: the preset's image is used. */
    image: z.string().min(1).optional(),
    /** A prebuilt stack image (see presets.ts). Gates stay explicit config either way. */
    preset: PresetSchema.optional(),
    /**
     * Egress control. Absent or `off` (the default) keeps M3 behaviour. Any other mode needs a stick
     * that advertises `egress-v1`: until one does, the zone's drops stay queued.
     */
    egress: z
      .object({
        mode: z.enum(EGRESS_MODES).default('off'),
        /**
         * Hosts beyond the base and preset lists: a name, or `*.` plus a name (subdomains only).
         * Never an IP literal, a port, a path or a URL.
         */
        allow: z
          .array(
            z.string().refine(validAllowEntry, {
              message: 'egress.allow entries are host names or *.name, never an IP, port or path',
            }),
          )
          .default([]),
        /**
         * A GitLab zone's own host (from `gitlab.baseUrl`), reachable at private-network addresses
         * by every container of the zone (Ruling 125). Absent reads as `[]`; nothing fills it in.
         * Parsed canonical (`normalizeHost`), the document is not rewritten. Its rules depend on
         * `forge`, `gitlab` and `allow`, so they are on the zone (`zoneForgeRules`).
         */
        private: z.array(z.string().overwrite((h) => normalizeHost(h) ?? h)).optional(),
      })
      .optional(),
    /**
     * `true` requires signed images for this zone even when the install doesn't. A zone can't
     * weaken the install-wide setting: `false` under a top-level `true` is a config error.
     */
    requireSignedImages: z.boolean().optional(),
    model: z.string().default('claude-opus-5-5'),
    maxTurns: z.number().int().positive().default(200),
    models: z.partialRecord(RoleSchema, z.string()).default({}),
    budgets: z
      .object({
        maxHeal: z.number().int().nonnegative().default(3),
        maxResolve: z.number().int().nonnegative().default(2),
        maxResolveTotal: z.number().int().nonnegative().default(6),
        maxResume: z.number().int().nonnegative().default(2),
        maxReviewRepeat: z.number().int().nonnegative().default(2),
        maxNoChange: z.number().int().nonnegative().default(1),
        /** Resolves that end in a carried approval (the base merged in cleanly, nothing else). */
        maxBaseSync: z.number().int().min(1).default(12),
      })
      .default({
        maxHeal: 3,
        maxResolve: 2,
        maxResolveTotal: 6,
        maxResume: 2,
        maxReviewRepeat: 2,
        maxNoChange: 1,
        maxBaseSync: 12,
      }),
    ciRequired: z.boolean().default(true),
    ciDeadlineMinutes: z.number().positive().default(45),
    /**
     * The oldest approved PR reserves the zone's next merge for this long after its approval, so
     * younger items that are ready wait for it instead of moving main under it. 0 turns it off.
     */
    mergeReservationMinutes: z.number().int().min(0).max(240).default(30),
    /**
     * When an open PR is brought up to date with its base (#1007). `on_turn`: only the PR next to
     * merge, so each merge reruns one CI. `always`: every PR as soon as it falls behind.
     */
    baseSync: z.enum(['on_turn', 'always']).default('on_turn'),
    retryLabel: z.string().min(1).default('agent-retry'),
    /**
     * Where a trusted human's ready issue that fails the drop-ready format is sent instead of to
     * an implementer (with the crew on and `triage.gate`). Must differ from the other labels.
     */
    triageLabel: z.string().min(1).default('jm-triage'),
    /** Put on an issue triage has finished with (split, or not agent work), replacing the triage label. */
    triagedLabel: z.string().min(1).default('jm-triaged'),
    /** `gate: false` admits every trusted human ready issue, formatted or not, as before #183. */
    triage: z.object({ gate: z.boolean().default(true) }).default({ gate: true }),
    /**
     * Transcript retention (issue #197): a finished drop's events are pruned `retainDays` after it
     * finished (0 keeps them forever), archived first as gzipped JSONL under the data directory
     * unless `archive` is false. The drop row, its result and its artifacts are always kept.
     */
    transcripts: z
      .object({
        retainDays: z.number().int().min(0).default(90),
        archive: z.boolean().default(true),
      })
      .default({ retainDays: 90, archive: true }),
    mergeMethod: z.literal('squash').default('squash'),
    requireBranchProtection: z.boolean().default(true),
    /**
     * Allow the author token's account to be a repository admin, as when the owner of a personal
     * repository authors the PRs. The reviewer must still not be an admin, and neither may bypass.
     */
    authorMayBeAdmin: z.boolean().default(false),
    /**
     * `starter` runs with the author token alone (opt-in): no review is posted, and the author
     * merges on the reviewer drop's verdict and green CI. See STARTER_WARNING.
     */
    identity: z.enum(IDENTITIES).default('two-bot'),
    /**
     * The zone's GitHub App installations (spec §4.2): config, not a secret. One repository id, and
     * one installation id per role, since the author and reviewer apps are separate apps. Guarded:
     * the ids decide which installation and repository minted tokens reach. Nothing mints from them
     * until `verifiedInstallation` (forge/installation-verifier.ts, issue #267) has checked both
     * against `repo` on GitHub; the server never trusts an id it is handed.
     */
    githubApp: z
      .object({
        repositoryId: GitHubId,
        installations: z.object({ author: GitHubId.optional(), reviewer: GitHubId.optional() }),
      })
      .optional(),
    protectedPaths: z.array(z.string()).default(DEFAULT_PROTECTED_PATHS),
    /**
     * Globs (matched like protectedPaths) where the trooper's pre-push check lets a real private key
     * through: for projects that keep throwaway keys as test fixtures. Empty: refused everywhere.
     */
    privateKeyPaths: z.array(z.string()).default([]),
    /**
     * Globs (matched like protectedPaths) whose changes are reviewed on Fable even with
     * `claude.fableReview` off (#836), from the PR's file list as the forge reported it; an unknown
     * list counts as matching. Changes only which model reviews. Empty: as `fableReview` says.
     */
    securityPaths: z.array(z.string()).default([]),
    /**
     * Logins (with write access) whose approval of the exact head lets a gate script or gate tool
     * change through, besides anyone with maintain or admin. Protected paths are never overridden.
     */
    overrideApprovers: z.array(z.string()).default([]),
    /**
     * Accept new registry packages in pnpm-lock.yaml when the root package.json pins pnpm 10 or
     * later, which runs no install script unless allow-listed. Turn on only when the image really
     * runs that pnpm: an older pnpm runs install scripts with only a warning.
     */
    trustPnpmBuildBlocking: z.boolean().default(false),
    /**
     * Gates run with CI=true (frozen pnpm, immutable yarn berry and bun installs, jest --ci, no
     * watch mode). `false` runs them with CI=false instead. A plain setting, not a gate secret:
     * the values that turn CI off are too short to be secrets, and secrets are redacted from logs.
     * Turning it off weakens the guard's lockfile review, since a gate install may then resolve
     * afresh and run what it resolved.
     */
    gateCi: z.boolean().default(true),
    reviewReadToken: z.boolean().default(false),
    /** `false`: the agent adds no Claude co-author trailer or PR attribution. */
    attribution: z.boolean().default(true),
    crew: CrewSchema,
    /** Logins whose ready issues count as crew-filed (never the only provenance signal). */
    botLogins: z.array(z.string()).default([]),
    /**
     * Logins besides the author's own whose agent-branch PRs are adopted as the author's (spec
     * §4.3): an old PAT bot's login, or an app's old slug after a rename. Guarded on additions.
     */
    authorLoginAliases: z
      .array(
        // The message never echoes the entry: a mistyped token must not land in a log.
        z.string().regex(LOGIN_PATTERN, {
          message: 'authorLoginAliases entries are GitHub logins (an app login ends in [bot])',
        }),
      )
      .default([]),
  })
  .check(...zoneForgeRules());

/** Every key a zone may carry, for `ctl zones set` to refuse a path the schema does not know. */
export const ZONE_KEYS: readonly string[] = Object.keys(DropZoneObject.shape);

const DropZoneSchema = DropZoneObject.superRefine((zone, ctx) => {
  if (!zone.image && !zone.preset)
    ctx.addIssue({ code: 'custom', path: ['image'], message: 'a zone needs image or preset' });
  // Fable is chosen per role by the declared plan, never as a zone's default model.
  if (/fable/i.test(zone.model)) {
    ctx.addIssue({
      code: 'custom',
      path: ['model'],
      message: 'model may not name Fable: declare claude.plan and claude.fableModel instead',
    });
  }
  if (zone.identity === 'starter' && !zone.ciRequired) {
    ctx.addIssue({
      code: 'custom',
      path: ['ciRequired'],
      message:
        'a starter zone requires ciRequired: true: with no reviewer identity, required CI is what GitHub enforces',
    });
  }
  if (zone.identity === 'starter' && zone.githubApp) {
    ctx.addIssue({
      code: 'custom',
      path: ['githubApp'],
      message:
        'a starter zone uses personal access tokens; githubApp applies to two-bot zones only',
    });
  }
  if ((zone.egress?.mode ?? 'off') !== 'off' && zone.services.length > MAX_EGRESS_SERVICES) {
    ctx.addIssue({
      code: 'custom',
      path: ['services'],
      message: `with egress on a zone may declare at most ${MAX_EGRESS_SERVICES} services (each drop network is a /28)`,
    });
  }
  // The goal file is read every pass, crew on or off, and served as Command's text: it must be a
  // path no drop can change.
  if (!zone.protectedPaths.some((g) => protectedPathMatches(zone.crew.goalPath, g))) {
    ctx.addIssue({
      code: 'custom',
      path: ['crew', 'goalPath'],
      message: `crew.goalPath ${zone.crew.goalPath} must match a protectedPaths glob`,
    });
  }
  for (const [field, label] of [
    ['readyLabel', zone.readyLabel],
    ['retryLabel', zone.retryLabel],
    ['crew.stagedLabel', zone.crew.stagedLabel],
  ] as const) {
    if (zone.triageLabel === label) {
      ctx.addIssue({
        code: 'custom',
        path: ['triageLabel'],
        message: `triageLabel must differ from ${field}`,
      });
    }
  }
  for (const [field, label] of [
    ['readyLabel', zone.readyLabel],
    ['retryLabel', zone.retryLabel],
    ['triageLabel', zone.triageLabel],
    ['crew.stagedLabel', zone.crew.stagedLabel],
  ] as const) {
    if (zone.triagedLabel === label) {
      ctx.addIssue({
        code: 'custom',
        path: ['triagedLabel'],
        message: `triagedLabel must differ from ${field}`,
      });
    }
  }
  if (!zone.crew.enabled) return;
  if (zone.crew.stagedLabel === zone.readyLabel) {
    ctx.addIssue({
      code: 'custom',
      path: ['crew', 'stagedLabel'],
      message: 'crew.stagedLabel must differ from readyLabel',
    });
  }
});

/**
 * Boot settings: read before the database exists, so never part of the editable document. From
 * the config file when one exists, else from the environment (`config/boot.ts`).
 */
export const BootSchema = z.object({
  listen: z
    .object({
      host: z.string().default('127.0.0.1'),
      port: z.number().int().default(7420),
      /** Accepted Host and Origin values for control routes; defaults to loopback on the port. */
      allowedHosts: z.array(z.string()).optional(),
      /** A TLS terminator the operator declares in front of the UI (or `JM_TLS_TERMINATED=1`). */
      tlsTerminated: z.boolean().optional(),
    })
    .default({ host: '127.0.0.1', port: 7420 }),
  dataDir: z.string().min(1),
});

/** The keys of the boot settings, refused in an editable document. */
export const BOOT_KEYS = ['listen', 'dataDir'] as const;
export const BOOT_MESSAGE = 'set in the config file or the environment; restart to change';

/** Everything the UI and `ctl` may edit: the config without boot settings and without secrets. */
export const EditableSchema = z.object({
  /** Seconds between passes: a cadence, never a busy loop or past setInterval's 2^31-1 ms. */
  pollSeconds: z.number().int().min(MIN_POLL_SECONDS).max(MAX_POLL_SECONDS).default(60),
  dropZones: z.array(DropZoneSchema).default([]),
  usage: z
    .object({
      throttleUtilization: z.number().min(0).max(1).default(0.9),
      probeJitterSeconds: z
        .tuple([z.number().nonnegative(), z.number().nonnegative()])
        .default([30, 90]),
      /**
       * Stop all dispatch when a drop reports running on usage credits (spec §12.2). False only
       * raises a briefing.
       */
      stopOnOverage: z.boolean().default(true),
    })
    .default({ throttleUtilization: 0.9, probeJitterSeconds: [30, 90], stopOnOverage: true }),
  /**
   * The Claude plan as declared (not detected). Fable runs only on a plan that includes it, with
   * `fableModel` set, paced by its reported weekly usage (and, if positive, a trailing seven-day
   * drop cap; 0, the default, is no cap).
   */
  claude: z
    .object({
      plan: z.enum(CLAUDE_PLANS).default('pro'),
      fableModel: z.string().min(1).optional(),
      fableWeeklyDropCap: z.number().int().nonnegative().default(0),
      /**
       * Fable runs while Claude reports its weekly window under this share. Until Claude reports
       * it, a positive `fableWeeklyDropCap` applies instead.
       */
      fableMaxUtilization: z.number().min(0).max(1).default(0.8),
      /** Pull request reviews run on Fable while its weekly budget has room (#605). */
      fableReview: z.boolean().default(true),
      /** Reviews stop using Fable once its reported weekly usage reaches this share. */
      fableReviewMaxUtilization: z.number().min(0).max(1).default(0.5),
      /**
       * When `claude setup-token` made the token (YYYY-MM-DD): such tokens last a year, and the
       * doctor warns from day 330. Not a secret.
       */
      tokenCreatedAt: z
        .string()
        .refine((s) => /^\d{4}-\d{2}-\d{2}/.test(s) && Number.isFinite(Date.parse(s)), {
          message: 'claude.tokenCreatedAt must be a date (YYYY-MM-DD)',
        })
        .optional(),
    })
    .default({
      plan: 'pro',
      fableWeeklyDropCap: 0,
      fableMaxUtilization: 0.8,
      fableReview: true,
      fableReviewMaxUtilization: 0.5,
    }),
  /**
   * Run trooper images only from a stick that verifies signatures (`image-verify-v1`) under the
   * `signed` policy. Off by default; the generated install turns it on.
   */
  requireSignedImages: z.boolean().default(false),
  /**
   * The sticks (issue #427): `autoUpgrade` offers each capable stick behind the server's release an
   * upgrade to it. The stick verifies the image itself and rolls back if it doesn't start.
   */
  sticks: z.object({ autoUpgrade: z.boolean().default(true) }).default({ autoUpgrade: true }),
  /** The zone-scoped MCP server at `/mcp` (off by default; read at start, so a flip needs a restart). */
  mcp: z
    .object({
      enabled: z.boolean().default(MCP_DEFAULTS.enabled),
      maxBodyBytes: z.number().int().positive().default(MCP_DEFAULTS.maxBodyBytes),
      /** Write calls one token may make in a trailing hour. */
      writesPerHour: z.number().int().nonnegative().default(MCP_DEFAULTS.writesPerHour),
      /** Tool calls of any kind one token may make in a trailing hour. */
      callsPerHour: z.number().int().nonnegative().default(MCP_DEFAULTS.callsPerHour),
      /** Open MCP-raised briefings a zone may hold. */
      maxOpenBriefings: z.number().int().nonnegative().default(MCP_DEFAULTS.maxOpenBriefings),
    })
    .default(MCP_DEFAULTS),
  /** The crew chat: always on, so these only tune it. */
  chat: z
    .object({
      model: z.string().min(1).default(CHAT_DEFAULTS.model),
      maxConcurrentTurns: z.number().int().min(1).max(4).default(CHAT_DEFAULTS.maxConcurrentTurns),
      turnMinutes: z.number().int().min(1).max(30).default(CHAT_DEFAULTS.turnMinutes),
    })
    .default(CHAT_DEFAULTS),
  /**
   * The address other machines (a new stick) reach this server at: an https origin, no path, query
   * or fragment (issue #139). Unset by default; file mode reads `JM_PUBLIC_URL`. Applied live.
   */
  server: z
    .object({
      publicUrl: z
        .string()
        .superRefine((s, ctx) => {
          const problem = publicUrlProblem(s);
          if (problem) ctx.addIssue({ code: 'custom', message: problem });
        })
        .optional(),
    })
    .optional(),
});

/** A loaded zone: `image` is always resolved (from the preset when it wasn't given). */
export type DropZoneConfig = Omit<z.infer<typeof DropZoneSchema>, 'image'> & { image: string };
export type Budgets = DropZoneConfig['budgets'];

/** The CI backlog check's settings when a zone leaves them unset (#997): on by default. */
export const CI_BACKLOG_DEFAULTS = { minutes: 60, prs: 3 } as const;

/** A zone's CI backlog settings, defaults applied. `minutes` 0 means the check is off. */
export const ciBacklogSettings = (
  zone: Pick<DropZoneConfig, 'ciBacklogMinutes' | 'ciBacklogPrs'>,
): { minutes: number; prs: number } => ({
  minutes: zone.ciBacklogMinutes ?? CI_BACKLOG_DEFAULTS.minutes,
  prs: zone.ciBacklogPrs ?? CI_BACKLOG_DEFAULTS.prs,
});

/**
 * Whether sync holds back a trusted human ready issue that fails the drop-ready format and sends
 * it to triage: only with the crew on (nothing else would triage it) and `triage.gate` set.
 */
export const triageGateOn = (zone: Pick<DropZoneConfig, 'crew' | 'triage'>): boolean =>
  zone.crew?.enabled === true && zone.triage?.gate !== false;

export interface Config {
  listen: { host: string; port: number; allowedHosts?: string[]; tlsTerminated?: boolean };
  dataDir: string;
  pollSeconds: number;
  dropZones: DropZoneConfig[];
  /** `stopOnOverage` absent means true. */
  usage: {
    throttleUtilization: number;
    probeJitterSeconds: [number, number];
    stopOnOverage?: boolean;
  };
  claude: ClaudeConfig;
  /** Absent means the defaults (`MCP_DEFAULTS`): off. */
  mcp?: Partial<McpConfig>;
  /** Absent means the defaults (`CHAT_DEFAULTS`). */
  chat?: Partial<ChatConfig>;
  /** Absent means false. */
  requireSignedImages?: boolean;
  /** Absent (or `autoUpgrade` absent) means sticks upgrade automatically. */
  sticks?: { autoUpgrade?: boolean };
  /** Absent (or without `publicUrl`): no address for other machines yet. */
  server?: ServerConfig;
  secrets: {
    claudeToken: string;
    githubAuthorToken: string;
    /** Absent only when every zone is `starter`. */
    githubReviewerToken?: string;
    githubReadToken?: string;
    /** The image mirror's registry read token (issue #140), when anonymous access is refused. */
    registryReadToken?: string;
    joinToken: string;
    operatorToken: string;
    /** Per-zone values for gate steps only. Any PR's gate code can read them. */
    zoneSecrets?: Record<string, Record<string, string>>;
  };
}

/** What the config store holds and validates: no boot settings, no secrets. */
export type EditableConfig = Omit<Config, 'listen' | 'dataDir' | 'secrets'>;
export type BootSettings = Pick<Config, 'listen' | 'dataDir'>;
export type ConfigIssue = { path: string; message: string };

export type UsageConfig = Config['usage'];
export type ServerConfig = { publicUrl?: string };

/**
 * File mode's `server` section: `JM_PUBLIC_URL` when set (it wins over the file's), else the
 * file's. An invalid value throws with the rule it breaks.
 */
export function fileModeServer(
  server: ServerConfig | undefined,
  rawEnv: NodeJS.ProcessEnv,
): ServerConfig | undefined {
  const fromEnv = rawEnv.JM_PUBLIC_URL;
  if (!fromEnv) return server;
  const problem = publicUrlProblem(fromEnv);
  if (problem) throw new Error(`JM_PUBLIC_URL: ${problem}`);
  return { ...server, publicUrl: fromEnv };
}
export type ClaudePlan = (typeof CLAUDE_PLANS)[number];
export type ClaudeConfig = {
  plan: ClaudePlan;
  fableModel?: string;
  fableWeeklyDropCap: number;
  fableMaxUtilization?: number;
  /** Absent reads as true (`!== false`). */
  fableReview?: boolean;
  fableReviewMaxUtilization?: number;
  tokenCreatedAt?: string;
};

/** What the server says at startup about risky settings: one line per starter zone. */
export function startupWarnings(config: Pick<Config, 'dropZones'>): string[] {
  return config.dropZones
    .filter((z) => z.identity === 'starter')
    .map((z) => `zone ${z.id}: ${STARTER_WARNING}`);
}

/** The model for a role: the per-role override, else the zone's model. */
export function modelFor(zone: DropZoneConfig, role: Role): string {
  return zone.models[role] ?? zone.model;
}

/** Host and Origin values the operator's browser may use; defaults to loopback on the port. */
export function allowedHostsOf(config: Pick<Config, 'listen'>): string[] {
  const { port, allowedHosts } = config.listen;
  return allowedHosts ?? [`127.0.0.1:${port}`, `localhost:${port}`];
}

/** Every non-empty secret value, for redaction. */
export function secretList(secrets: Config['secrets']): string[] {
  const { zoneSecrets, ...tokens } = secrets;
  return [
    ...Object.values(tokens).filter((v): v is string => typeof v === 'string' && v !== ''),
    ...Object.values(zoneSecrets ?? {}).flatMap((zone) => Object.values(zone)),
  ];
}

/** The gate secrets declared for a zone. */
export function zoneSecrets(
  config: Pick<Config, 'secrets'>,
  zoneId: string,
): Record<string, string> {
  const all = config.secrets.zoneSecrets;
  // Own entries only: a zone named toString must not read Object.prototype's.
  return all && Object.hasOwn(all, zoneId) ? (all[zoneId] ?? {}) : {};
}

const GATE_SECRET_NAME = /^[A-Z][A-Z0-9_]*$/;
const RESERVED_NAME =
  /^(GH_TOKEN|GITHUB_TOKEN|PATH|HOME|USER|SHELL|NODE_OPTIONS|NODE_PATH|(GIT|CLAUDE|ANTHROPIC|JM|LD|DYLD)_.*)$/;

/**
 * The config-only rules for a zone's gate secret names (the values are credentials, judged as
 * problems at dispatch: vault/problems.ts).
 */
function gateSecretNameIssues(
  zone: { id: string; gateSecrets: string[] },
  at: string,
): ConfigIssue[] {
  const issues: ConfigIssue[] = [];
  for (const name of zone.gateSecrets) {
    // NAME_FILE names the file holding NAME, so a zone can't also declare NAME_FILE as a secret.
    if (zone.gateSecrets.includes(`${name}_FILE`))
      issues.push({
        path: at,
        message: `zone ${zone.id} declares gate secrets ${name} and ${name}_FILE; ${name}_FILE collides with the file variable for ${name}. Rename one.`,
      });
    if (name === 'CI')
      issues.push({
        path: at,
        message: `zone ${zone.id}: gate secret CI is not allowed; gates run with CI=true, and the zone's "gateCi": false turns it off`,
      });
    else if (!GATE_SECRET_NAME.test(name) || RESERVED_NAME.test(name))
      issues.push({ path: at, message: `Invalid gate secret name: ${name}` });
  }
  return issues;
}

/** The machine secrets: generated for the install, never entered in the UI, read from variables. */
const MACHINE_VARS = { joinToken: 'JM_JOIN_TOKEN', operatorToken: 'JM_OPERATOR_TOKEN' } as const;

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** A zone id as `zoneIdOf` makes it: lower case letters, digits and inner dashes, at most 63. */
export const ZONE_ID = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/** Names that reach an object's prototype machinery when assigned: never config keys. */
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/** Every own key named in FORBIDDEN_KEYS, at any depth. */
function forbiddenKeys(input: unknown, path: string): ConfigIssue[] {
  const at = (k: string) => (path === '' ? k : `${path}.${k}`);
  if (Array.isArray(input)) return input.flatMap((v, i) => forbiddenKeys(v, at(String(i))));
  if (!isPlainObject(input)) return [];
  return Object.keys(input).flatMap((k) =>
    FORBIDDEN_KEYS.has(k)
      ? [{ path: at(k), message: `a key named ${k} is not allowed in the config` }]
      : forbiddenKeys(input[k], at(k)),
  );
}

/**
 * The lenient read of an M4 file (strict off): a `pollSeconds` outside the bounds the schema now
 * has is clamped to them and said, so an install that ran with it still starts. Writes refuse it.
 */
function clampPoll(json: Record<string, unknown>): {
  json: Record<string, unknown>;
  warnings: string[];
} {
  const p = json.pollSeconds;
  if (typeof p !== 'number' || !Number.isFinite(p) || p <= 0) return { json, warnings: [] };
  const fixed = Math.min(Math.max(Math.round(p), MIN_POLL_SECONDS), MAX_POLL_SECONDS);
  if (fixed === p) return { json, warnings: [] };
  return {
    json: { ...json, pollSeconds: fixed },
    warnings: [
      `pollSeconds ${p} is outside ${MIN_POLL_SECONDS}..${MAX_POLL_SECONDS}: running with ${fixed}; set it in range`,
    ],
  };
}

/**
 * Keys in `input` that the schema dropped from `output` (zod strips what it doesn't know), at
 * any depth: a typo such as `pollseconds` would otherwise be stored and exported with no effect.
 * Records of free keys (per-role `models`) keep their keys and are never reported. A key starting
 * with `_` is a comment (JSON has none; the shipped example carries `_about`): kept, not reported.
 */
function unknownKeys(input: unknown, output: unknown, path: string): ConfigIssue[] {
  const at = (k: string) => (path === '' ? k : `${path}.${k}`);
  if (Array.isArray(input) && Array.isArray(output))
    return input.flatMap((v, i) => unknownKeys(v, output[i], at(String(i))));
  if (!isPlainObject(input) || !isPlainObject(output)) return [];
  return Object.keys(input).flatMap((k) =>
    k.startsWith('_') || Object.hasOwn(output, k)
      ? unknownKeys(input[k], output[k], at(k))
      : [{ path: at(k), message: 'unknown key: it would have no effect' }],
  );
}

/**
 * Validates an editable document (the config without `listen`, `dataDir` and secrets) with every
 * rule the config can judge alone: the schema, duplicate zone ids, image resolution, digest refs
 * for signed zones, and a zone never weakening `requireSignedImages`. The rules that need a
 * credential are not here. Issues are by dotted path (`dropZones.0.repo`); `''` is the root.
 */
export function parseEditable(
  json: unknown,
  /** `strict`: a key the schema doesn't know is an issue (every write from the UI or ctl). */
  opts: { imageLockPath?: string; devImages?: boolean; strict?: boolean } = {},
):
  | { ok: true; config: EditableConfig; warnings?: string[] }
  | { ok: false; issues: ConfigIssue[] } {
  if (!isPlainObject(json))
    return { ok: false, issues: [{ path: '', message: 'the config must be a JSON object' }] };
  const forbidden = forbiddenKeys(json, '');
  if (forbidden.length > 0) return { ok: false, issues: forbidden };
  const lenient: { json: Record<string, unknown>; warnings: string[] } = opts.strict
    ? { json, warnings: [] }
    : clampPoll(json);
  const doc: Record<string, unknown> = lenient.json;
  const boot = BOOT_KEYS.filter((k) => Object.hasOwn(doc, k));
  if (boot.length > 0)
    return { ok: false, issues: boot.map((path) => ({ path, message: BOOT_MESSAGE })) };
  const parsed = EditableSchema.safeParse(doc);
  if (!parsed.success)
    return {
      ok: false,
      issues: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
    };
  if (opts.strict) {
    const unknown = unknownKeys(doc, parsed.data, '');
    if (unknown.length > 0) return { ok: false, issues: unknown };
  }
  const issues: ConfigIssue[] = [];
  const seen = new Set<string>();
  for (const [i, zone] of parsed.data.dropZones.entries()) {
    // Zone ids key plain objects (gate secrets, modes by zone): never a prototype name.
    if (FORBIDDEN_KEYS.has(zone.id))
      issues.push({ path: `dropZones.${i}.id`, message: `a zone id may not be ${zone.id}` });
    // The charset `zoneIdOf` makes. A write keeps to it; an M4 file that doesn't still loads.
    else if (!ZONE_ID.test(zone.id)) {
      if (opts.strict)
        issues.push({
          path: `dropZones.${i}.id`,
          message: `a zone id is lower case letters, digits and inner dashes, at most 63: not ${zone.id}`,
        });
      else
        lenient.warnings.push(
          `zone id ${zone.id} is not lower case letters, digits and inner dashes: a write from the UI or ctl would refuse it; rename it in the file`,
        );
    }
    if (seen.has(zone.id))
      issues.push({ path: `dropZones.${i}.id`, message: `duplicate zone id: ${zone.id}` });
    seen.add(zone.id);
    issues.push(...gateSecretNameIssues(zone, `dropZones.${i}.gateSecrets`));
    // Gate secret variables key on the id folded to upper case and underscores: two ids that fold
    // alike would read each other's.
    const fold = zone.id.toUpperCase().replace(/[^A-Z0-9]/g, '_');
    const twin = parsed.data.dropZones
      .slice(0, i)
      .find((z) => z.id !== zone.id && z.id.toUpperCase().replace(/[^A-Z0-9]/g, '_') === fold);
    if (twin)
      issues.push({
        path: `dropZones.${i}.id`,
        message: `zone ids ${twin.id} and ${zone.id} share the gate secret variables JM_ZONE_SECRET_${fold}_<NAME>: rename one`,
      });
  }
  // A zone without an explicit image runs its preset's: the release lock's digest when the
  // image ships one, else the local `:dev` build.
  const zonesNeedLock = parsed.data.dropZones.some((z) => !z.image);
  const lockPath = opts.imageLockPath ?? IMAGE_LOCK_PATH;
  const lock = zonesNeedLock ? loadImageLock(lockPath) : undefined;
  const dropZones: DropZoneConfig[] = [];
  for (const [i, zone] of parsed.data.dropZones.entries()) {
    const at = (field: string) => `dropZones.${i}.${field}`;
    // Without a lock a preset would run a mutable local `:dev` tag: only when asked for, for
    // development against locally built images.
    if (!zone.image && zone.preset && !lock && !opts.devImages) {
      issues.push({
        path: at('preset'),
        message: `zone ${zone.id}: preset ${zone.preset} needs the release image lock at ${lockPath}; set image explicitly, or JM_DEV_IMAGES=1 to run locally built :dev images`,
      });
      continue;
    }
    // A zone may require signed images when the install doesn't, never the other way round.
    if (parsed.data.requireSignedImages && zone.requireSignedImages === false)
      issues.push({
        path: at('requireSignedImages'),
        message: `zone ${zone.id} sets requireSignedImages: false, but the install requires signed images (top-level requireSignedImages: true); a zone can only strengthen it, so remove the zone's setting`,
      });
    let image: string;
    try {
      image = resolveImage(zone, lock);
    } catch (e) {
      issues.push({ path: at('preset'), message: `zone ${zone.id}: ${(e as Error).message}` });
      continue;
    }
    // A signed zone's stick refuses tags at run time; say so before it is accepted.
    if (parsed.data.requireSignedImages || zone.requireSignedImages) {
      const tag = (what: string, ref: string) =>
        `zone ${zone.id} requires signed images, but its ${what} ${ref} is a tag: use a digest reference (name@sha256:<64 hex>)${zone.preset && !zone.image ? ', or the release image lock for the preset' : ''}`;
      if (!DIGEST_REF.test(image)) issues.push({ path: at('image'), message: tag('image', image) });
      for (const [j, s] of (zone.services ?? []).entries())
        if (!DIGEST_REF.test(s.image))
          issues.push({
            path: at(`services.${j}.image`),
            message: tag(`service ${s.name} image`, s.image),
          });
    }
    dropZones.push({ ...zone, image });
  }
  if (issues.length > 0) return { ok: false, issues };
  return {
    ok: true,
    config: { ...parsed.data, dropZones },
    ...(lenient.warnings.length > 0 ? { warnings: lenient.warnings } : {}),
  };
}

/** One line per issue, as a startup error says it. */
export const formatIssues = (issues: ConfigIssue[]): string =>
  issues.map((i) => `${i.path || '(root)'}: ${i.message}`).join('; ');

/**
 * The config file split in two: its boot settings and its editable document. A file that is not
 * JSON, or whose boot settings don't parse, throws.
 */
export function splitConfigFile(
  path: string,
  text: string,
): { boot: BootSettings; editable: Record<string, unknown> } {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (e) {
    throw new Error(`Invalid config ${path}: not JSON (${(e as Error).message})`);
  }
  if (!isPlainObject(json)) throw new Error(`Invalid config ${path}: the config must be an object`);
  const { listen, dataDir, ...editable } = json;
  const boot = BootSchema.safeParse({ listen, dataDir });
  if (!boot.success) {
    const issues = boot.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message }));
    throw new Error(`Invalid config ${path}: ${formatIssues(issues)}`);
  }
  const l = boot.data.listen;
  return {
    boot: {
      dataDir: boot.data.dataDir,
      listen: {
        host: l.host,
        port: l.port,
        allowedHosts: l.allowedHosts ?? [`127.0.0.1:${l.port}`, `localhost:${l.port}`],
        ...(l.tlsTerminated !== undefined ? { tlsTerminated: l.tlsTerminated } : {}),
      },
    },
    editable,
  };
}

/**
 * The config file with its secrets, as `ctl` tools and tests read it: the credentials from their
 * variables and the files named for them under `JM_SECRETS_DIR` (no vault). No credential rule
 * refuses it: those are dispatch refusals (vault/problems.ts).
 */
export function loadConfig(
  path: string,
  rawEnv: NodeJS.ProcessEnv,
  opts: { imageLockPath?: string } = {},
): Config {
  const { boot, editable } = splitConfigFile(path, readFileSync(path, 'utf8'));
  const parsed = parseEditable(editable, {
    ...opts,
    devImages: rawEnv.JM_DEV_IMAGES === '1',
  });
  if (!parsed.ok) throw new Error(`Invalid config ${path}: ${formatIssues(parsed.issues)}`);
  const zones = parsed.config.dropZones;
  const resolved = resolveCredentials(rawEnv, rawEnv.JM_SECRETS_DIR || undefined, 'disabled', {
    gateSecrets: gateSecretsOf(zones),
  });
  const server = fileModeServer(parsed.config.server, rawEnv);
  return {
    ...boot,
    ...parsed.config,
    ...(server ? { server } : {}),
    secrets: assembleSecrets(resolved, loadMachineSecrets(rawEnv, resolved), zones),
  };
}

/** Every gate secret the zones declare, for `resolveCredentials`. */
export const gateSecretsOf = (zones: readonly { id: string; gateSecrets: string[] }[]) =>
  zones.flatMap((z) => z.gateSecrets.map((name) => ({ zoneId: z.id, name })));

/**
 * Reads every install-wide secret once (`NAME` or `NAME_FILE`, and the credential files named
 * under `secretsDir`) and throws naming the first one that cannot be read, or that is set both
 * ways. Run before the data directory is touched, so an unreadable secret file is reported by
 * name rather than as a database error, as M4's loader did.
 */
export function preflightSecrets(rawEnv: NodeJS.ProcessEnv, secretsDir?: string): void {
  try {
    for (const name of Object.values(MACHINE_VARS)) readSecret(rawEnv, name);
    // Warnings (the /run/secrets fallback) are said once, by the store.
    resolveCredentials(rawEnv, secretsDir, 'disabled', { warn: () => {} });
  } catch (e) {
    if (!(e instanceof Error) || !secretsDir || !isEmptyDir(secretsDir)) throw e;
    // Bootstrap always writes the machine secrets there: an empty directory is a bind that came
    // up empty, not an install without secrets.
    throw new Error(
      `${e.message}. ${secretsDir} is empty: the bind of ./secrets came up empty (seen with Docker Desktop when the install directory is under a symlinked parent such as macOS's /var/folders). Run  docker compose down  then  docker compose up, or install under your home directory`,
    );
  }
}

const isEmptyDir = (dir: string): boolean => {
  try {
    return readdirSync(dir).length === 0;
  } catch {
    return false;
  }
};

/**
 * The join and operator tokens, required at every start, with the operator token's rules: at
 * least 32 characters and different from every other secret. Throws naming the variable.
 */
export function loadMachineSecrets(
  rawEnv: NodeJS.ProcessEnv,
  resolved?: Resolved,
): { joinToken: string; operatorToken: string } {
  const joinToken = readSecret(rawEnv, MACHINE_VARS.joinToken);
  const operatorToken = readSecret(rawEnv, MACHINE_VARS.operatorToken);
  const missing = Object.values(MACHINE_VARS).filter((v) => !readSecret(rawEnv, v));
  if (missing.length > 0 || !joinToken || !operatorToken)
    throw new Error(`Missing required environment variables: ${missing.join(', ')}`);
  if (operatorToken.length < 32)
    throw new Error('JM_OPERATOR_TOKEN must be at least 32 characters');
  const others = [
    joinToken,
    ...Object.values(resolved ?? {}).map((r) => (r as ResolvedCredential).value),
  ];
  if (others.includes(operatorToken))
    throw new Error('JM_OPERATOR_TOKEN must differ from every other token');
  return { joinToken, operatorToken };
}

/**
 * `config.secrets` from the resolved credentials and the machine secrets. A missing Claude or
 * author token is the empty string here (`secretList` skips it): the zones that need it are
 * parked with the problem as their reason, so no drop or forge write uses it.
 */
export function assembleSecrets(
  resolved: Resolved,
  machine: { joinToken: string; operatorToken: string },
  zones: readonly { id: string; gateSecrets: string[] }[],
): Config['secrets'] {
  const zoneValues: Record<string, Record<string, string>> = {};
  for (const z of zones) {
    if (z.gateSecrets.length === 0) continue;
    const values: Record<string, string> = {};
    for (const name of z.gateSecrets) {
      const v = resolved[gateSecretName(z.id, name)]?.value;
      // A value too short to redact stays out of every scrub list (a one-letter value would mask
      // that letter in every line); the zone is parked on its `kind` problem, so no gate gets it.
      if (v && v.length >= MIN_GATE_SECRET) values[name] = v;
    }
    Object.defineProperty(zoneValues, z.id, { value: values, enumerable: true, writable: true });
  }
  const reviewer = resolved.githubReviewerToken.value;
  const read = resolved.githubReadToken.value;
  const registry = resolved.registryReadToken.value;
  return {
    claudeToken: resolved.claudeToken.value ?? '',
    githubAuthorToken: resolved.githubAuthorToken.value ?? '',
    ...(reviewer ? { githubReviewerToken: reviewer } : {}),
    joinToken: machine.joinToken,
    operatorToken: machine.operatorToken,
    ...(read ? { githubReadToken: read } : {}),
    ...(registry ? { registryReadToken: registry } : {}),
    ...(Object.keys(zoneValues).length > 0 ? { zoneSecrets: zoneValues } : {}),
  };
}
