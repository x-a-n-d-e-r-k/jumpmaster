import { gitlabBasicAuth, isGitLabProjectPath, stripTrailingSlashes } from '@jumpmaster/protocol';
import { ZONE_ID } from '../config.js';
import { gitlabFetchFor } from '../forge/gitlab-ca.js';
import { forgeKind, isHttpsOrigin } from '../forge/kind.js';
import { type ScrubSet, serverScrubSet } from '../forge/scrub-set.js';
import { tlsCodeOf } from '../reach.js';
import type { TestResult } from './credentials.js';
import {
  GITLAB_PAT_BAD_ZONE,
  GITLAB_PAT_NOT_GITLAB_ZONE,
  GITLAB_PAT_REJECTED,
  GITLAB_PAT_ROLES,
  GITLAB_PAT_UNREACHABLE,
  GITLAB_TLS_UNTRUSTED,
  type GitLabPatRole,
  type GitLabPatZone,
} from './gitlab-pat-entries.js';
import { fingerprintOf } from './vault.js';

/**
 * A GitLab zone's project access tokens (§9, credential kind `gitlab-project-token`), one per role
 * per zone: the vault entry `gitlab-project-token/<zoneId>/<role>`. The server mints each with the
 * operator's bootstrap PAT (forge/gitlab-tokens.ts) and the token rotates itself, so the stored
 * value is structured: one line of JSON holding the token and what rotation needs to find it again.
 *
 * No error and no result holds the token, the raw value, a refused zone id or role, GitLab's body,
 * the base URL or the project path.
 */

export {
  GITLAB_PAT_BAD_ZONE,
  GITLAB_PAT_NOT_GITLAB_ZONE,
  GITLAB_PAT_REJECTED,
  GITLAB_PAT_UNREACHABLE,
  GITLAB_TLS_UNTRUSTED,
};

export const GITLAB_PROJECT_TOKEN_ROLES = GITLAB_PAT_ROLES;
export type GitlabProjectTokenRole = GitLabPatRole;

const isRole = (r: unknown): r is GitlabProjectTokenRole =>
  typeof r === 'string' && (GITLAB_PROJECT_TOKEN_ROLES as readonly string[]).includes(r);
const isZoneId = (id: unknown): id is string => typeof id === 'string' && ZONE_ID.test(id);

/** A `gitlab-project-token` vault entry's name. */
export type GitlabProjectTokenEntryName =
  `gitlab-project-token/${string}/${GitlabProjectTokenRole}`;

/** `gitlab-project-token/<zoneId>/<role>`; throws (never echoing the input) on a bad zone id or role. */
export function gitlabProjectTokenEntryName(
  zoneId: string,
  role: GitlabProjectTokenRole,
): GitlabProjectTokenEntryName {
  if (!isZoneId(zoneId))
    throw new Error('gitlab-project-token: the zone id is not a valid zone id');
  if (!isRole(role)) throw new Error('gitlab-project-token: the role is not author or reviewer');
  return `gitlab-project-token/${zoneId}/${role}`;
}

/** The zone id and role of a `gitlab-project-token` entry name, or undefined for any other name. */
export function parseGitlabProjectTokenEntryName(
  name: string,
): { zoneId: string; role: GitlabProjectTokenRole } | undefined {
  const m = typeof name === 'string' ? /^gitlab-project-token\/([^/]+)\/([^/]+)$/.exec(name) : null;
  if (!m) return undefined;
  const [, zoneId, role] = m;
  if (!isZoneId(zoneId) || !isRole(role)) return undefined;
  return { zoneId, role };
}

/** A parsed `gitlab-project-token` value. */
export type GitlabProjectTokenValue = {
  token: string;
  /** The project access token's id, which rotation addresses. */
  id: number;
  /** The numeric id of the project the token belongs to. */
  projectId: number;
  /** The id of the bot user GitLab created for the token. */
  botUserId: number;
  /** `YYYY-MM-DD`, as GitLab gives it. */
  expiresAt: string;
};

const VALUE_VERSION = 1;
const isPositiveInt = (n: unknown): n is number =>
  typeof n === 'number' && Number.isSafeInteger(n) && n > 0;
const isToken = (t: unknown): t is string => typeof t === 'string' && /^\S+$/.test(t);
const isDate = (d: unknown): d is string => typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d);

/** One line of JSON: `{"v":1,"token":…,"id":…,"projectId":…,"botUserId":…,"expiresAt":…}`. */
export function formatGitlabProjectTokenValue(v: GitlabProjectTokenValue): string {
  return JSON.stringify({
    v: VALUE_VERSION,
    token: v.token,
    id: v.id,
    projectId: v.projectId,
    botUserId: v.botUserId,
    expiresAt: v.expiresAt,
  });
}

/** A stored value back into its fields, or undefined for anything malformed. Never throws. */
export function parseGitlabProjectTokenValue(raw: string): GitlabProjectTokenValue | undefined {
  if (typeof raw !== 'string') return undefined;
  let o: unknown;
  try {
    o = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (typeof o !== 'object' || o === null || Array.isArray(o)) return undefined;
  const r = o as Record<string, unknown>;
  if (r.v !== VALUE_VERSION) return undefined;
  const { token, id, projectId, botUserId, expiresAt } = r;
  if (!isToken(token) || !isPositiveInt(id) || !isPositiveInt(projectId)) return undefined;
  if (!isPositiveInt(botUserId) || !isDate(expiresAt)) return undefined;
  return { token, id, projectId, botUserId, expiresAt };
}

/** The scrub forms of a project token: the token and git's basic-auth form of it. */
export function gitlabProjectTokenSecretForms(v: GitlabProjectTokenValue): string[] {
  return [v.token, gitlabBasicAuth(v.token)];
}

/**
 * `gitlab-project-token/<zoneId>/<role>=<fingerprint of the token>`; no secret. Over the token
 * alone, so a rotation changes it and a change to the other fields does not.
 */
export function gitlabProjectTokenEntryFingerprint(
  zoneId: string,
  role: GitlabProjectTokenRole,
  v: GitlabProjectTokenValue,
): string {
  return `${gitlabProjectTokenEntryName(zoneId, role)}=${fingerprintOf(v.token)}`;
}

/** A 403 on `GET /user`: a project token has no scope to fix, unlike a PAT. */
export const GITLAB_PROJECT_TOKEN_FORBIDDEN =
  'GitLab refused this project access token (403): it may be blocked or lack access';

/** `TestResult` plus, on a live ok, whether the token's user is the stored bot user. */
export type GitlabProjectTokenTestResult =
  | (Extract<TestResult, { ok: true }> & { botUserMatches?: boolean })
  | Extract<TestResult, { ok: false }>;

/**
 * Tests a project access token: `GET /api/v4/user` on the zone's instance, following no redirect.
 * The token's secret forms are registered with `scrub` before any request. It sends with
 * `deps.fetch`, or else the zone's CA fetch (`gitlabFetchFor`). A result holds a status and fixed
 * words only, besides GitLab's username. Never throws.
 */
export async function testGitlabProjectTokenEntry(
  value: GitlabProjectTokenValue,
  zone: GitLabPatZone,
  deps: { fetch?: typeof fetch; scrub?: Pick<ScrubSet, 'add'> } = {},
): Promise<GitlabProjectTokenTestResult> {
  try {
    return await testEntry(value, zone, deps);
  } catch {
    return { ok: false, status: null, problem: GITLAB_PAT_UNREACHABLE };
  }
}

async function testEntry(
  value: GitlabProjectTokenValue,
  zone: GitLabPatZone,
  deps: { fetch?: typeof fetch; scrub?: Pick<ScrubSet, 'add'> },
): Promise<GitlabProjectTokenTestResult> {
  const token = typeof value === 'object' && value !== null ? value.token : undefined;
  if (!isToken(token)) return { ok: false, status: null, problem: GITLAB_PAT_UNREACHABLE };
  const scrub = deps.scrub ?? serverScrubSet;
  for (const form of gitlabProjectTokenSecretForms(value)) scrub.add(form);
  if (forgeKind(zone) !== 'gitlab')
    return { ok: false, status: null, problem: GITLAB_PAT_NOT_GITLAB_ZONE };
  const baseUrl = zone.gitlab?.baseUrl;
  if (typeof baseUrl !== 'string' || !isHttpsOrigin(baseUrl) || !isGitLabProjectPath(zone.repo))
    return { ok: false, status: null, problem: GITLAB_PAT_BAD_ZONE };
  let res: Response;
  try {
    res = await (deps.fetch ?? gitlabFetchFor(zone.gitlab?.caCert))(
      `${stripTrailingSlashes(baseUrl)}/api/v4/user`,
      {
        method: 'GET',
        redirect: 'manual',
        headers: { 'PRIVATE-TOKEN': token, accept: 'application/json' },
      },
    );
  } catch (e) {
    // Only the error's TLS code is read, to tell an untrusted certificate apart; never its text.
    const problem = tlsCodeOf(e) !== null ? GITLAB_TLS_UNTRUSTED : GITLAB_PAT_UNREACHABLE;
    return { ok: false, status: null, problem };
  }
  if (res.status !== 200) {
    await res.body?.cancel().catch(() => {});
    if (res.status === 401) return { ok: false, status: 401, problem: GITLAB_PAT_REJECTED };
    if (res.status === 403)
      return { ok: false, status: 403, problem: GITLAB_PROJECT_TOKEN_FORBIDDEN };
    return { ok: false, status: res.status };
  }
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    return { ok: false, status: null, problem: GITLAB_PAT_UNREACHABLE };
  }
  const user = typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : {};
  if (typeof user.id !== 'number' || !Number.isFinite(user.id))
    return { ok: false, status: null, problem: GITLAB_PAT_UNREACHABLE };
  const result: GitlabProjectTokenTestResult = {
    ok: true,
    result: 'ok',
    live: true,
    botUserMatches: user.id === value.botUserId,
  };
  if (typeof user.username === 'string') result.login = user.username;
  return result;
}
