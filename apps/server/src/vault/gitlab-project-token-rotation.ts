// The GitLab project token rotation sweep (issue #1107; spec
// docs/superpowers/specs/2026-11-13-github-app-auth.md §9 and §13 item 12). Each GitLab zone's
// `gitlab-project-token/<zone>/<role>` entry rotates itself with `self_rotate` once fewer than 7
// days are left, asking for a new expiry 30 days out, and the new token is written back through
// the store's put, so later forge pairs and push and clone grants use it.
//
// A failed rotation keeps the entry as it was and is tried again on the next sweep. No log line or
// result holds a token: only the zone id, the role and an HTTP status.
import { gitlabBasicAuth } from '@jumpmaster/protocol';
import type { ConfigStore } from '../config/store.js';
import { type GitlabCaDeps, gitlabFetchFor } from '../forge/gitlab-ca.js';
import { GitLabTokenError, needsRotation, rotateSelf } from '../forge/gitlab-tokens.js';
import { forgeKind } from '../forge/kind.js';
import { type ScrubSet, serverScrubSet } from '../forge/scrub-set.js';
import {
  GITLAB_PROJECT_TOKEN_ROLES,
  type GitlabProjectTokenRole,
  type GitlabProjectTokenValue,
  gitlabProjectTokenEntryName,
  parseGitlabProjectTokenValue,
} from './gitlab-project-token-entries.js';
import { VaultKeyError } from './vault.js';

/** How often main.ts runs the sweep: hourly, well inside the 7-day window. */
export const GITLAB_PROJECT_TOKEN_ROTATION_MS = 3_600_000;
/** The lifetime asked for at each rotation: the token client's mint default. */
const LIFETIME_DAYS = 30;
const DAY_MS = 86_400_000;

/** What the sweep needs of the config store. */
export type RotationStore = Pick<
  ConfigStore,
  'current' | 'vault' | 'resolvedGitlabPats' | 'putGitlabProjectToken'
>;

export type RotationDeps = {
  log: (msg: string) => void;
  /** The clock in milliseconds. */
  now?: () => number;
  /** Seams for the zone's CA fetch (`gitlabFetchFor`'s deps). */
  caDeps?: GitlabCaDeps;
  /** The fetch for a zone's `gitlab.caCert`; by default `gitlabFetchFor(caCert, caDeps)`. */
  fetchFor?: (caCert: string | undefined) => typeof fetch;
  /** Where both tokens are pinned; the server scrub set by default. */
  scrubSet?: ScrubSet;
};

export type RotationResult = { rotated: number; failed: number; skipped: boolean };

type Due = {
  zoneId: string;
  role: GitlabProjectTokenRole;
  baseUrl: string;
  caCert: string | undefined;
  value: GitlabProjectTokenValue;
};

/**
 * The sweep. Each call rotates every due entry, one at a time; a call made while one is running is
 * skipped and says so in its result. It never throws.
 */
export function gitlabProjectTokenRotator(
  store: RotationStore,
  deps: RotationDeps,
): () => Promise<RotationResult> {
  const now = deps.now ?? Date.now;
  const fetchFor = deps.fetchFor ?? ((ca) => gitlabFetchFor(ca, deps.caDeps));
  const set = deps.scrubSet ?? serverScrubSet;
  const pin = (token: string) => {
    for (const s of [set, serverScrubSet]) {
      s.pin(token);
      s.pin(gitlabBasicAuth(token));
    }
  };
  let running = false;

  const rotateOne = async (d: Due, nowMs: number): Promise<boolean> => {
    const where = `zone ${d.zoneId} ${d.role}`;
    pin(d.value.token);
    let rotated: { token: string; expiresAt: string };
    try {
      rotated = await rotateSelf(
        d.baseUrl,
        d.value.token,
        d.value.projectId,
        new Date(nowMs + LIFETIME_DAYS * DAY_MS),
        { fetch: fetchFor(d.caCert), now: () => nowMs },
      );
    } catch (e) {
      // Only the status: the error's message names fixed words, but a fetch seam's may not.
      const status = e instanceof GitLabTokenError ? e.status : 0;
      deps.log(
        `GitLab project token rotation failed for ${where}: HTTP ${status}; the entry is unchanged and will be tried again`,
      );
      return false;
    }
    pin(rotated.token);
    const mustMint = `GitLab project token for ${where} was rotated but could not be stored; the old token no longer works, so the entry must be minted again`;
    try {
      const { token: _old, ...info } = d.value;
      const r = store.putGitlabProjectToken(d.zoneId, d.role, rotated.token, {
        ...info,
        expiresAt: rotated.expiresAt,
      });
      if (!r.ok) {
        deps.log(mustMint);
        return false;
      }
    } catch {
      deps.log(mustMint);
      return false;
    }
    return true;
  };

  return async () => {
    if (running) return { rotated: 0, failed: 0, skipped: true };
    running = true;
    const result: RotationResult = { rotated: 0, failed: 0, skipped: false };
    try {
      const nowMs = now();
      for (const d of dueEntries(store, nowMs, deps.log)) {
        if (await rotateOne(d, nowMs)) result.rotated++;
        else result.failed++;
      }
    } catch {
      // Reading the config or the vault failed: said without the error, which could quote a value.
      deps.log('GitLab project token rotation sweep failed; it will run again');
    } finally {
      running = false;
    }
    return result;
  };
}

/** Every role of every GitLab zone whose token is a project token entry due for rotation. */
function dueEntries(store: RotationStore, nowMs: number, log: (msg: string) => void): Due[] {
  const vault = store.vault();
  if (vault === 'disabled') return [];
  const resolved = store.resolvedGitlabPats();
  const due: Due[] = [];
  for (const zone of store.current().dropZones) {
    if (forgeKind(zone) !== 'gitlab') continue;
    const credentials = resolved.get(zone.id)?.credentials;
    if (!credentials) continue;
    for (const role of GITLAB_PROJECT_TOKEN_ROLES) {
      if (credentials[role]?.kind !== 'gitlab-project-token') continue;
      let raw: string | undefined;
      try {
        raw = vault.get(gitlabProjectTokenEntryName(zone.id, role));
      } catch (e) {
        if (!(e instanceof VaultKeyError)) throw e;
        continue;
      }
      const value = raw === undefined ? undefined : parseGitlabProjectTokenValue(raw);
      if (!value || !needsRotation(value.expiresAt, nowMs)) continue;
      const baseUrl = zone.gitlab?.baseUrl;
      if (!baseUrl) {
        log(`GitLab project token rotation skipped for zone ${zone.id} ${role}: no gitlab.baseUrl`);
        continue;
      }
      due.push({ zoneId: zone.id, role, baseUrl, caCert: zone.gitlab?.caCert, value });
    }
  }
  return due;
}
