import { gitlabBasicAuth } from '@jumpmaster/protocol';
import { type ForgeKind, forgeKind } from '../forge/kind.js';
import { type ScrubSet, serverScrubSet } from '../forge/scrub-set.js';
import type { InstallCredential } from './credentials.js';
import {
  APP_ROLES,
  type AppEntryRead,
  type AppRole,
  type CredentialRef,
  ownerOfRepo,
  readAppEntry,
} from './github-app-entries.js';
import {
  GITLAB_PAT_ROLES,
  type GitLabPatRole,
  type GitlabReadValue,
  gitlabPatEntryName,
  gitlabReadEntryName,
  gitlabReadSecretForms,
  parseGitlabReadValue,
} from './gitlab-pat-entries.js';
import {
  gitlabProjectTokenEntryName,
  gitlabProjectTokenSecretForms,
  parseGitlabProjectTokenValue,
} from './gitlab-project-token-entries.js';
import { type Vault, VaultKeyError } from './vault.js';

/**
 * App-first credential resolution (§4.4): per zone and role, a two-bot zone uses its repository
 * owner's GitHub App when the owner has an entry for the role, else the install-wide PAT; a
 * starter zone always uses the PAT. Each owner is read once; every loaded PEM goes to the scrub set
 * before resolution returns.
 */

/** Each read owner (lowercased) and its entry reads for both roles. */
export type ResolvedApps = ReadonlyMap<string, Readonly<Record<AppRole, AppEntryRead>>>;

/** The zone fields resolution reads; `identity` absent is the schema's default, two-bot. */
export type ZoneForCredentials = { repo: string; identity?: 'starter' | 'two-bot' };

export type CredentialResolution = { ref: CredentialRef; problem?: 'undecryptable' };

const PAT_OF: Record<AppRole, InstallCredential> = {
  author: 'githubAuthorToken',
  reviewer: 'githubReviewerToken',
};

/** The lowercased owner of a repository, or undefined when it is not a valid GitHub owner. */
function ownerOf(repo: string): string | undefined {
  try {
    return ownerOfRepo(repo);
  } catch {
    return undefined;
  }
}

const isTwoBot = (z: Pick<ZoneForCredentials, 'identity'>): boolean =>
  (z.identity ?? 'two-bot') === 'two-bot';

/**
 * The app entries of every two-bot zone's owner, both roles each. Starter zones and zones whose
 * owner is not a GitHub owner name are not read for. A malformed entry in use throws
 * `readAppEntry`'s secret-free error.
 */
export function resolveAppEntries(
  zones: readonly ZoneForCredentials[],
  o: {
    vault: Vault | 'disabled';
    secretsDir?: string;
    preferVault?: boolean;
    scrubSet?: ScrubSet;
    /** A test seam: the read of one owner's entry for a role. */
    read?: typeof readAppEntry;
  },
): ResolvedApps {
  const read = o.read ?? readAppEntry;
  const set = o.scrubSet ?? serverScrubSet;
  const opts = {
    vault: o.vault,
    ...(o.secretsDir ? { secretsDir: o.secretsDir } : {}),
    ...(o.preferVault !== undefined ? { preferVault: o.preferVault } : {}),
  };
  const out = new Map<string, Record<AppRole, AppEntryRead>>();
  for (const z of zones) {
    if (!isTwoBot(z)) continue;
    const owner = ownerOf(z.repo);
    if (owner === undefined || out.has(owner)) continue;
    const reads = {} as Record<AppRole, AppEntryRead>;
    for (const role of APP_ROLES) {
      const r = read(opts, owner, role);
      if (r.source !== 'missing') set.addPem(r.entry.pem);
      reads[role] = r;
    }
    out.set(owner, reads);
  }
  return out;
}

/** The credential a zone uses for a role: its owner's app when present, else the PAT. */
export function credentialFor(
  zone: ZoneForCredentials,
  role: AppRole,
  apps: ResolvedApps,
): CredentialResolution {
  const pat: CredentialResolution = { ref: { kind: 'github-pat', name: PAT_OF[role] } };
  if (!isTwoBot(zone)) return pat;
  const owner = ownerOf(zone.repo);
  const r = owner === undefined ? undefined : apps.get(owner)?.[role];
  if (!r || owner === undefined) return pat;
  if (r.source !== 'missing') return { ref: { kind: 'github-app', owner } };
  // An entry that exists but won't decrypt keeps the app: falling back to the PAT would change
  // which identity authors or merges.
  if (r.undecryptable) return { ref: { kind: 'github-app', owner }, problem: 'undecryptable' };
  return pat;
}

/** The zone fields `appInstallationFor` reads: the recorded ids, config not secret (§4.2). */
export type ZoneForAppInstallation = Pick<ZoneForCredentials, 'identity'> & {
  githubApp?: {
    repositoryId: number;
    installations: { author?: number; reviewer?: number };
  };
};

/**
 * The recorded installation and repository a role's app tokens are for, or undefined when the
 * zone is starter, has no `githubApp`, or records no installation for the role. Pure: it reads the
 * zone alone. Nothing mints from it until `verifiedInstallation` (forge/installation-verifier.ts,
 * issue #267) has checked both ids against `zone.repo` on GitHub, since the server never trusts an
 * id it is handed; the tests there prove it.
 */
export function appInstallationFor(
  zone: ZoneForAppInstallation,
  role: AppRole,
): { installationId: number; repositoryId: number } | undefined {
  if (!isTwoBot(zone) || !zone.githubApp) return undefined;
  const installationId = zone.githubApp.installations[role];
  if (installationId === undefined) return undefined;
  return { installationId, repositoryId: zone.githubApp.repositoryId };
}

/**
 * An app-reviewer zone (§4.2, §4.4, issue #237): a two-bot zone whose reviewer credential is its
 * owner's GitHub App, decryptable, with a recorded reviewer installation. Its review, crew and
 * doctor drops clone with a reviewer `contents: read` token minted per drop, not the read PAT.
 */
export function isAppReviewerZone(
  zone: ZoneForCredentials & ZoneForAppInstallation,
  apps: ResolvedApps,
): boolean {
  return isAppZoneFor(zone, 'reviewer', apps);
}

/**
 * An app-author zone (§4.2, issue #249): a two-bot zone whose author credential is its owner's
 * GitHub App, decryptable, with a recorded author installation. Its implement, heal and resolve
 * drops fetch with an author `contents: read` token minted per drop, not a PAT.
 */
export function isAppAuthorZone(
  zone: ZoneForCredentials & ZoneForAppInstallation,
  apps: ResolvedApps,
): boolean {
  return isAppZoneFor(zone, 'author', apps);
}

function isAppZoneFor(
  zone: ZoneForCredentials & ZoneForAppInstallation,
  role: AppRole,
  apps: ResolvedApps,
): boolean {
  const r = credentialFor(zone, role, apps);
  return (
    r.ref.kind === 'github-app' &&
    r.problem === undefined &&
    appInstallationFor(zone, role) !== undefined
  );
}

/** The zone fields `resolveGitlabPatEntries` reads. */
export type ZoneForGitlabPats = Pick<ZoneForCredentials, 'identity'> & {
  id: string;
  forge?: ForgeKind | undefined;
};

/**
 * Which entry a GitLab role's token came from (issue #1104). For the author, a
 * `gitlab-project-token` wins over its `gitlab-pat`; the reviewer is always a `gitlab-pat`
 * (issue #1123). `gitlabPat` is the role's own `gitlab-pat` value when that entry decrypts,
 * whichever kind won. Expiry is recorded, never judged here.
 */
export type GitlabRoleCredential =
  | { kind: 'gitlab-pat'; gitlabPat: string }
  | {
      kind: 'gitlab-project-token';
      tokenId: number;
      projectId: number;
      expiresAt: string;
      gitlabPat?: string;
    };

/**
 * Each GitLab zone's present tokens, by zone id; a missing role is absent. `author` is the winning
 * token: its `gitlab-project-token` entry's token, else its `gitlab-pat` value. `reviewer` is only
 * ever its `gitlab-pat` value, never a project token (issue #1123): until GitLab approval rules are
 * confirmed to count a project-token bot's approval, the reviewer keeps a bot-user PAT. `read` is
 * the zone's parsed read deploy token (`gitlab-pat/<zoneId>/read`, issue #831), for the clone
 * container only: everything that iterates the author and reviewer roles ignores it.
 *
 * `credentials` says, per resolved role, which kind won and holds the role's own `gitlab-pat`
 * value; a present `credentials.reviewer` is always of kind `gitlab-pat`. It is present only when
 * the author's project token won: absent, every role's token is its `gitlab-pat` value, so a zone
 * without project tokens resolves exactly as it did before them. Read the `gitlab-pat` value with
 * `gitlabPatValueOf`, not from this field.
 */
export type GitlabPats = {
  author?: string;
  reviewer?: string;
  read?: GitlabReadValue;
  credentials?: Partial<Record<GitLabPatRole, GitlabRoleCredential>>;
};
export type ResolvedGitlabPats = ReadonlyMap<string, Readonly<GitlabPats>>;

/** A role's own `gitlab-pat` value, never a project token; undefined when that entry is not set. */
export function gitlabPatValueOf(
  pats: Readonly<GitlabPats>,
  role: GitLabPatRole,
): string | undefined {
  return pats.credentials ? pats.credentials[role]?.gitlabPat : pats[role];
}

/**
 * The zone's resolution as it would be without its `gitlab-pat/<zone>/<role>` entry: a role a
 * project token covers keeps its token, one only its PAT covers goes missing.
 */
export function withoutGitlabPat(pats: Readonly<GitlabPats>, role: GitLabPatRole): GitlabPats {
  const c = pats.credentials?.[role];
  if (c?.kind === 'gitlab-project-token') {
    const { gitlabPat: _gone, ...kept } = c;
    return { ...pats, credentials: { ...pats.credentials, [role]: kept } };
  }
  const { [role]: _token, credentials, ...rest } = pats;
  if (!credentials) return rest;
  const { [role]: _cred, ...others } = credentials;
  return { ...rest, credentials: others };
}

/**
 * The zone's resolution as it would be without its `gitlab-project-token/<zone>/<role>` entry
 * (issue #1109): the role falls back to its own `gitlab-pat` value when that entry is stored, and
 * goes missing otherwise. With no project token left, `credentials` is dropped, so the zone reads
 * exactly as one that never had project tokens.
 */
export function withoutGitlabProjectToken(
  pats: Readonly<GitlabPats>,
  role: GitLabPatRole,
): GitlabPats {
  const c = pats.credentials?.[role];
  if (c?.kind !== 'gitlab-project-token') return { ...pats };
  const fallback = c.gitlabPat;
  const credentials: Partial<Record<GitLabPatRole, GitlabRoleCredential>> = {};
  const out: GitlabPats = {};
  // Built in resolution's own key order: author, reviewer, read, credentials.
  for (const r of GITLAB_PAT_ROLES) {
    const token = r === role ? fallback : pats[r];
    if (token !== undefined) out[r] = token;
    const cred =
      r === role
        ? fallback === undefined
          ? undefined
          : { kind: 'gitlab-pat' as const, gitlabPat: fallback }
        : pats.credentials?.[r];
    if (cred) credentials[r] = cred;
  }
  if (pats.read !== undefined) out.read = pats.read;
  if (Object.values(credentials).some((x) => x?.kind === 'gitlab-project-token'))
    out.credentials = credentials;
  return out;
}

/**
 * The GitLab token entries of every GitLab zone (§9): the author's `gitlab-project-token/<zone>/author`
 * first, then its `gitlab-pat/<zone>/author`; the reviewer of a two-bot zone from
 * `gitlab-pat/<zone>/reviewer` only, never from a project token (issue #1123), so a two-bot zone
 * without that entry has no reviewer; and the read deploy token in either mode. A leftover
 * `gitlab-project-token/<zone>/reviewer` is read so its values are pinned, and is otherwise
 * ignored: a zone whose only project token it is resolves as one with none. A disabled vault, an absent entry, one that won't
 * decrypt and an unparseable project token all read as missing, without a throw or a log line.
 * Each present value, every project token's raw value (even unparseable), and for the author and
 * reviewer the git basic-auth form of each token, is pinned in the scrub set before resolution
 * returns: configured, long-lived credentials are never evicted.
 */
export function resolveGitlabPatEntries(
  zones: readonly ZoneForGitlabPats[],
  o: { vault: Vault | 'disabled'; scrubSet?: ScrubSet },
): ResolvedGitlabPats {
  const set = o.scrubSet ?? serverScrubSet;
  const out = new Map<string, GitlabPats>();
  for (const z of zones) {
    if (forgeKind(z) !== 'gitlab' || out.has(z.id)) continue;
    const roles: GitlabPats = {};
    const credentials: Partial<Record<GitLabPatRole, GitlabRoleCredential>> = {};
    let projectTokenWon = false;
    for (const role of GITLAB_PAT_ROLES) {
      if (role === 'reviewer' && !isTwoBot(z)) continue;
      // The raw value is pinned even when unparseable: it may be a bare token.
      const raw = readGitlabPat(o.vault, gitlabProjectTokenEntryName(z.id, role));
      if (raw !== undefined) set.pin(raw);
      const pt = raw === undefined ? undefined : parseGitlabProjectTokenValue(raw);
      if (pt) for (const f of gitlabProjectTokenSecretForms(pt)) set.pin(f);
      const v = readGitlabPat(o.vault, gitlabPatEntryName(z.id, role));
      if (v !== undefined) {
        // The token and the git basic-auth form the trooper sends (base64 of `oauth2:<token>`),
        // which no token shape matches.
        set.pin(v);
        set.pin(gitlabBasicAuth(v));
      }
      // Project tokens serve the author alone (issue #1123): a reviewer entry is pinned above,
      // never used, so the reviewer is always its bot-user `gitlab-pat`.
      if (pt && role === 'author') {
        projectTokenWon = true;
        roles[role] = pt.token;
        credentials[role] = {
          kind: 'gitlab-project-token',
          tokenId: pt.id,
          projectId: pt.projectId,
          expiresAt: pt.expiresAt,
          ...(v !== undefined ? { gitlabPat: v } : {}),
        };
      } else if (v !== undefined) {
        roles[role] = v;
        credentials[role] = { kind: 'gitlab-pat', gitlabPat: v };
      }
    }
    // The read deploy token, in either mode; an unparseable value is left absent.
    const raw = readGitlabPat(o.vault, gitlabReadEntryName(z.id));
    // The raw value is pinned even when unparseable: it may be a bare token.
    if (raw !== undefined) set.pin(raw);
    const read = raw === undefined ? undefined : parseGitlabReadValue(raw);
    if (read) {
      for (const f of gitlabReadSecretForms(read)) set.pin(f);
      roles.read = read;
    }
    if (projectTokenWon) roles.credentials = credentials;
    out.set(z.id, roles);
  }
  return out;
}

function readGitlabPat(vault: Vault | 'disabled', name: string): string | undefined {
  if (vault === 'disabled') return undefined;
  try {
    return vault.get(name);
  } catch (e) {
    if (!(e instanceof VaultKeyError)) throw e;
    return undefined;
  }
}
