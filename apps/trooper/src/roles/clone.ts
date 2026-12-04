import {
  closeSync,
  lstatSync,
  openSync,
  readdirSync,
  readlinkSync,
  readSync,
  type Stats,
} from 'node:fs';
import { join, relative } from 'node:path';
import type { Readable } from 'node:stream';
import {
  CLONE_MAX_BYTES_ENV,
  type CloneGrant,
  type ClonePayload,
  type CloneResult,
  cloneTooLarge,
  gitlabBasicAuthAs,
  READY_LINE,
  RESULT_PREFIX,
  withBasicAuth,
} from '@jumpmaster/protocol';
import {
  type GrantCa,
  type initBare,
  MIRROR_TOO_LARGE,
  type mirrorFetch,
  PROVIDED_MIRROR_DIR,
  writeGrantCa,
} from '../git.js';
import { redact } from '../redact.js';
import { readCloneGrant, StdinClosedError } from '../stdin.js';

/**
 * Where the clone container builds the drop's mirror, and where an agent container later finds it
 * (mounted read-only). Fixed, so the stick and the provided-mirror roles agree on it.
 */
export const CLONE_MIRROR_DIR = PROVIDED_MIRROR_DIR;

export interface CloneDeps {
  /** The rest of stdin after the payload line: the grant arrives here, after the ready line. */
  stdin: Readable;
  emit(line: string): void;
  /** The bare mirror's directory: `CLONE_MIRROR_DIR` in production. */
  mirrorDir: string;
  git: { initBare: typeof initBare; mirrorFetch: typeof mirrorFetch };
  /** The plan's `maxBytes`, from `cloneMaxBytes`; absent (an older stick): no limit. */
  maxBytes?: number;
}

/**
 * The plan's `maxBytes`, as the stick passes it in the container's env (`CLONE_MAX_BYTES_ENV`):
 * a positive decimal integer, else undefined (no limit, as before #972).
 */
export function cloneMaxBytes(env: NodeJS.ProcessEnv): number | undefined {
  const raw = env[CLONE_MAX_BYTES_ENV];
  if (raw === undefined || !/^[1-9][0-9]*$/.test(raw)) return undefined;
  const n = Number(raw);
  return Number.isSafeInteger(n) ? n : undefined;
}

const REASON_MAX = 2000;
const LEAK_REASON = 'the mirror holds the clone token';

/** The token as it can appear: plain, as `username:token`, and in git's basic-auth (base64) form. */
export const cloneTokenForms = (token: string, username = 'oauth2'): string[] => [
  token,
  `${username}:${token}`,
  gitlabBasicAuthAs(username, token),
];

/** Every secret a clone's output is redacted of: the grant's own, and each form of the token. */
export const cloneGrantSecrets = (g: CloneGrant): string[] => [
  ...g.secrets,
  ...cloneTokenForms(g.token, g.username),
  ...(g.username !== undefined ? cloneTokenForms(g.token) : []),
  ...withBasicAuth(g.token),
];

const CHUNK = 1024 * 1024;

/** True when the regular file at `path` holds any of `needles`, read in `chunk`-byte pieces. */
function fileHolds(path: string, needles: Buffer[], chunk: number): boolean {
  const longest = Math.max(...needles.map((b) => b.length));
  let fd: number;
  try {
    fd = openSync(path, 'r');
  } catch (e) {
    // Gone since its listing (a lock file): it holds nothing now.
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw e;
  }
  try {
    // Keep the last `longest - 1` bytes of each piece, so a needle split across two is found.
    let carry = Buffer.alloc(0);
    const buf = Buffer.alloc(chunk);
    for (;;) {
      const got = readSync(fd, buf, 0, chunk, null);
      if (got === 0) return false;
      const window = Buffer.concat([carry, buf.subarray(0, got)]);
      if (needles.some((nd) => window.includes(nd))) return true;
      carry = window.subarray(Math.max(0, window.length - (longest - 1)));
    }
  } finally {
    closeSync(fd);
  }
}

/**
 * True when any path under `root` (relative to it), any symlink's target, or any regular file's
 * raw bytes holds one of `needles`. Never follows a link; object contents are not decompressed, so
 * this catches what git or the remote wrote in plain form (config, refs, logs, ref names).
 */
export function mirrorHolds(root: string, needles: string[], chunk = CHUNK): boolean {
  const wanted = needles.filter((s) => s.length > 0);
  if (wanted.length === 0) return false;
  const bytes = wanted.map((s) => Buffer.from(s));
  const walk = (dir: string): boolean => {
    for (const name of readdirOrEmpty(dir)) {
      const path = join(dir, name);
      if (wanted.some((s) => relative(root, path).includes(s))) return true;
      // Gone since the listing (a lock file): it holds nothing now.
      const st = lstatOrNull(path);
      if (st === null) continue;
      if (st.isDirectory()) {
        if (walk(path)) return true;
      } else if (st.isSymbolicLink()) {
        if (wanted.some((s) => readlinkSync(path).includes(s))) return true;
      } else if (st.isFile() && fileHolds(path, bytes, chunk)) {
        return true;
      }
    }
    return false;
  };
  return walk(root);
}

/**
 * Config for the clone's fetch: no `gc --auto` or `maintenance --auto` after it. A newer git runs
 * them detached once a fetch ends; they write and remove lock files (and may repack) under the
 * mirror while the role measures and scans it, which made the size and the scan race them.
 */
export const NO_AUTO_MAINTENANCE: readonly [string, string][] = [
  ['maintenance.auto', 'false'],
  ['gc.auto', '0'],
];

/** `lstat`, or null when the entry went away between its listing and now. */
function lstatOrNull(path: string): Stats | null {
  try {
    return lstatSync(path);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw e;
  }
}

/** `readdir`, or empty when the directory went away between its listing and now. */
function readdirOrEmpty(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw e;
  }
}

/** The total size of the regular files under `root`, never following a link. */
function treeBytes(root: string): number {
  let total = 0;
  for (const name of readdirOrEmpty(root)) {
    const path = join(root, name);
    const st = lstatOrNull(path);
    if (st?.isDirectory()) total += treeBytes(path);
    else if (st?.isFile()) total += st.size;
  }
  return total;
}

/** Redacts the reason, bounds it, and serialises the result line with the same secrets. */
function finish(r: CloneResult, secrets: string[], emit: (l: string) => void): CloneResult {
  const out: CloneResult =
    r.status === 'cloned' ? r : { ...r, reason: redact(r.reason, secrets).slice(0, REASON_MAX) };
  // Redact the serialised line too: JSON escaping could otherwise hide a secret from the reason pass.
  emit(redact(RESULT_PREFIX + JSON.stringify(out), secrets));
  return out;
}

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/**
 * The clone container's role. No agent runs here; the token arrives last.
 *
 * 1. print the ready line; only then read the grant (which carries the token) from stdin;
 * 2. create the root-owned bare mirror: fixed config, no hooks; with a `caCert`, write the
 *    system roots and the grant's certificates to a file outside the mirror (removed after);
 * 3. fetch every head from the grant's GitLab project: no checkout, no submodules, the auth header
 *    only on `<origin>/`, as the grant's username (else `oauth2`), redirects refused, and the CA
 *    file (if any) trusted for `<origin>/` only; past `maxBytes` the fetch is killed and the clone
 *    fails for good (`cloneTooLarge`), as it does when the finished mirror is over it;
 * 4. search every path and file under the mirror for the token's forms; a hit fails the clone.
 *
 * Prints exactly one result line, redacted of the token in every form.
 */
export async function runClone(_payload: ClonePayload, deps: CloneDeps): Promise<CloneResult> {
  // No secret is known before the grant; redact still strips anything token-shaped.
  let secrets: string[] = [];
  const done = (r: CloneResult) => finish(r, secrets, deps.emit);
  const fail = (reason: string, retryable: boolean) =>
    done({ status: 'failed', reason, retryable });
  try {
    deps.emit(READY_LINE);
    let grant: CloneGrant;
    try {
      grant = await readCloneGrant(deps.stdin);
    } catch (e) {
      // The stick went away after ready: retryable. A malformed grant is final.
      if (e instanceof StdinClosedError) return fail(e.message, true);
      return fail(message(e), false);
    }
    secrets = cloneGrantSecrets(grant);
    const mirror = deps.mirrorDir;
    const maxBytes = deps.maxBytes;
    const over = () => maxBytes !== undefined && treeBytes(mirror) > maxBytes;
    const tooLarge = (e: unknown) =>
      maxBytes !== undefined && (message(e) === MIRROR_TOO_LARGE || over());
    // A private CA: the system roots plus the grant's certificates, for the origin only, in a
    // file outside the mirror (an agent mounts it later). No fallback when it can't be written.
    let ca: GrantCa | null = null;
    if (grant.caCert !== undefined) {
      try {
        ca = writeGrantCa(grant.forge, grant.caCert);
      } catch (e) {
        return fail(message(e), false);
      }
    }
    try {
      try {
        await deps.git.initBare(mirror);
      } catch (e) {
        return fail(`mirror setup failed: ${message(e)}`, false);
      }
      try {
        await deps.git.mirrorFetch(
          mirror,
          grant.token,
          { owner: '', name: '', forge: grant.forge },
          ['*'],
          {
            ...(grant.username !== undefined ? { username: grant.username } : {}),
            refuseRedirects: true,
            extraConfig: [...NO_AUTO_MAINTENANCE, ...(ca ? ca.config : [])],
            ...(maxBytes !== undefined ? { maxBytes } : {}),
          },
        );
      } catch (e) {
        // Over the limit: final, or a project too large would loop through new drops. The git
        // error is not kept: the reason names only the limit.
        if (tooLarge(e)) return fail(cloneTooLarge(maxBytes as number), false);
        // A network fault or a refused credential: the server may retry with a fresh grant.
        return fail(`clone fetch failed: ${message(e)}`, true);
      }
    } finally {
      ca?.remove();
    }
    // The watch polls: a fetch can finish past the limit before it looks.
    if (over()) return fail(cloneTooLarge(maxBytes as number), false);
    // Removes nothing: the stick drops the whole volume with the failed drop.
    if (mirrorHolds(mirror, cloneTokenForms(grant.token, grant.username))) {
      return fail(LEAK_REASON, false);
    }
    return done({ status: 'cloned', bytes: treeBytes(mirror) });
  } catch (e) {
    return fail(message(e), false);
  }
}
