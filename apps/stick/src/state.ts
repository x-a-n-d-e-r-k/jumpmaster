import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  egressCeiling,
  type ImagePolicy,
  ImagePolicySchema,
  isReleaseVersion,
  readSecret,
  type StickCapability,
  type StickInfo,
} from '@jumpmaster/protocol';
import type { ImageSource } from './pull.js';
import { MAX_PENDING_PUSHES } from './push.js';
import { allowedImages, type BaseVerdict, type StickHealth, type VolumeHealth } from './runner.js';
import type { ReleaseInfo } from './verify.js';
import { VOLUME_FREE_FLOOR_BYTES } from './volumes.js';

/** Where the stick keeps its enrollment (and, in the image, its verify state). */
export const stateDir = (env: NodeJS.ProcessEnv): string =>
  env.JM_STATE_DIR || join(homedir(), '.jumpmaster');

/** The join token, from JM_JOIN_TOKEN or the file named by JM_JOIN_TOKEN_FILE. */
export function joinToken(env: NodeJS.ProcessEnv): string {
  const token = readSecret(env, 'JM_JOIN_TOKEN');
  if (!token) throw new Error('JM_JOIN_TOKEN or JM_JOIN_TOKEN_FILE is required');
  return token;
}

/** What a stick enrolls with: a one-time code from an invite (issue #138), or the join token. */
export type EnrollCredential = { enrollCode: string } | { joinToken: string };

/**
 * `JM_ENROLL_CODE` or the file `JM_ENROLL_CODE_FILE` names (the installer's: the install token it
 * swapped the code for, issue #269), sent as `enrollCode` instead of the join token; without one,
 * the join token as ever.
 */
export function enrollCredential(env: NodeJS.ProcessEnv): EnrollCredential {
  const code = readSecret(env, 'JM_ENROLL_CODE')?.trim();
  if (code) return { enrollCode: code };
  const token = readSecret(env, 'JM_JOIN_TOKEN');
  if (!token)
    throw new Error('JM_JOIN_TOKEN or JM_JOIN_TOKEN_FILE (or JM_ENROLL_CODE_FILE) is required');
  return { joinToken: token };
}

/**
 * Enrolls, saves the enrollment and logs the line the installer waits for. A one-time code's file
 * (`JM_ENROLL_CODE_FILE`) is deleted once the stick has enrolled, so the spent code never stays in
 * the state volume, even when the installer stopped waiting. Returns the stick id.
 */
export async function enrollStick(
  client: {
    enroll(
      credential: EnrollCredential,
      name: string,
      slots: number,
    ): Promise<{ stickId: string; stickToken: string; name?: string }>;
  },
  env: NodeJS.ProcessEnv,
  dir: string,
  serverUrl: string,
  slots: number,
  log: (line: string) => void,
): Promise<string> {
  const name = env.JM_STICK_NAME ?? 'stick';
  // A one-time code (the installer's, issue #138) names the stick from its invite.
  const out = await client.enroll(enrollCredential(env), name, slots);
  saveEnrollment(dir, { serverUrl, stickId: out.stickId, stickToken: out.stickToken });
  if (env.JM_ENROLL_CODE_FILE) rmSync(env.JM_ENROLL_CODE_FILE, { force: true });
  // The installer waits for this line, and prints the name.
  log(`enrolled as ${out.name ?? name} (${out.stickId})`);
  return out.stickId;
}

type Enrollment = { stickId: string; stickToken: string };

/** The saved enrollment for this server URL, if any. */
export function loadEnrollment(dir: string, serverUrl: string): Enrollment | undefined {
  const file = join(dir, 'stick.json');
  if (!existsSync(file)) return undefined;
  const saved = JSON.parse(readFileSync(file, 'utf8')) as {
    serverUrl?: string;
    stickId?: string;
    stickToken?: string;
  };
  if (saved.serverUrl === serverUrl && saved.stickId && saved.stickToken)
    return { stickId: saved.stickId, stickToken: saved.stickToken };
  return undefined;
}

export function saveEnrollment(dir: string, data: Enrollment & { serverUrl: string }): void {
  const file = join(dir, 'stick.json');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(file, JSON.stringify(data), { mode: 0o600 });
  chmodSync(file, 0o600);
}

const DIGEST_REF = /@sha256:[0-9a-f]{64}$/;

/**
 * The capabilities a stick advertises from what its checks proved: `egress-v1` when the egress
 * check passed, with `egress-private-v1` beside it (its proxy honours `JM_EGRESS_PRIVATE` since
 * #888) and `egress-ports-v1` (it passes the payload's `ports` to the proxy as `JM_EGRESS_PORTS`
 * since #914; an older stick strips the field, so its proxy would refuse a non-443 host),
 * `image-verify-v1` only under the signed policy (a stick that doesn't verify
 * signatures must never lease a drop from a zone that requires signed images), and `push-v1`
 * while the latest volume self-check passed above the free floor. `clone-v1` when `clone` (see
 * `leaseTerms`), with `gitlab-ca-v1` right after it when `ca` as well (#930). `upgrade-v1` when `upgrade` (see `canUpgrade`) and the policy is signed.
 */
export function advertisedCapabilities(o: {
  egress: boolean;
  policy: ImagePolicy;
  push?: boolean;
  clone?: boolean;
  ca?: boolean;
  upgrade?: boolean;
}): StickCapability[] {
  return [
    ...(o.egress ? (['egress-v1', 'egress-private-v1', 'egress-ports-v1'] as const) : []),
    ...(o.policy === 'signed' ? (['image-verify-v1'] as const) : []),
    ...(o.push ? (['push-v1'] as const) : []),
    ...(o.clone ? (['clone-v1'] as const) : []),
    ...(o.clone && o.ca ? (['gitlab-ca-v1'] as const) : []),
    ...(o.upgrade && o.policy === 'signed' ? (['upgrade-v1'] as const) : []),
  ];
}

/**
 * Whether this stick can upgrade itself in place (issue #430): it verifies signatures, fetches
 * its images from the server, runs in a container it can name, and is a release.
 */
export function canUpgrade(o: {
  policy: ImagePolicy;
  source: ImageSource;
  containerId: string | undefined;
  version: string;
}): boolean {
  return (
    o.policy === 'signed' &&
    o.source === 'server' &&
    o.containerId !== undefined &&
    isReleaseVersion(o.version)
  );
}

/** The restart policies that start a stick again after it exits with status 1. */
const RESTARTING_POLICIES: ReadonlySet<string> = new Set(['always', 'unless-stopped']);

/**
 * Whether the stick may exit to be restarted (issue #1078): it runs in a container whose restart
 * policy, read once at startup, is `always` or `unless-stopped`. Outside a container, under any
 * other policy, or when the inspection fails: never.
 */
export async function canRestartSelf(o: {
  containerId: string | undefined;
  /** The container's restart policy name, by inspecting it. */
  restartPolicy: (containerId: string) => Promise<string | undefined>;
}): Promise<boolean> {
  if (o.containerId === undefined) return false;
  try {
    const policy = await o.restartPolicy(o.containerId);
    return policy !== undefined && RESTARTING_POLICIES.has(policy);
  } catch {
    return false;
  }
}

/**
 * The latest free-space reading, in three states: `unmeasured` (the probe failed or never ran),
 * `below` the floor, or `ok`.
 */
export function freeSpace(h: VolumeHealth): 'unmeasured' | 'below' | 'ok' {
  if (h.freeBytes === null) return 'unmeasured';
  return h.freeBytes >= VOLUME_FREE_FLOOR_BYTES ? 'ok' : 'below';
}

/**
 * What the next lease says, from the latest health check. A measured value below the free floor:
 * null (the stick doesn't lease at all). Unmeasured: a lease without push-v1 (non-pushing roles
 * still run). At or above the floor: push-v1 when the self-check passed, and clone-v1 when, as
 * well, the base image's verdict is ok and it carries the clone label, and gitlab-ca-v1 with clone-v1
 * when it carries the ca label too. `noPush` at
 * `MAX_PENDING_PUSHES`.
 */
export function leaseTerms(o: {
  egress: boolean;
  policy: ImagePolicy;
  /** The latest health check; without a base verdict clone-v1 is withheld. */
  health: VolumeHealth & { base?: BaseVerdict };
  pending: number;
  /** `canUpgrade` holds (issue #430). */
  upgrade?: boolean;
}): { capabilities: StickCapability[]; noPush?: true } | null {
  const space = freeSpace(o.health);
  if (space === 'below') return null;
  const push = space === 'ok' && o.health.selfCheck;
  const clone = push && o.health.base?.ok === true && o.health.clone;
  const capabilities = advertisedCapabilities({
    egress: o.egress,
    policy: o.policy,
    push,
    clone,
    ca: clone && o.health.ca,
    ...(o.upgrade ? { upgrade: true } : {}),
  });
  return o.pending >= MAX_PENDING_PUSHES ? { capabilities, noPush: true } : { capabilities };
}

/**
 * What this stick advertises. `capabilities` are the ones its startup checks proved (`egress-v1`
 * when `egressCapability` passes, `image-verify-v1` when it starts under the signed policy). The
 * policy is `JM_IMAGE_POLICY` (unset: `allowlist`); the pins are the digest refs it allows. The
 * egress ceiling is `JM_EGRESS_CEILING` parsed (base hosts included), null when unset (#780).
 */
export function stickInfo(
  env: NodeJS.ProcessEnv,
  version: string,
  capabilities: string[] = [],
): StickInfo {
  const policy = ImagePolicySchema.safeParse(env.JM_IMAGE_POLICY || 'allowlist');
  if (!policy.success)
    throw new Error(`JM_IMAGE_POLICY must be allowlist or signed, not ${env.JM_IMAGE_POLICY}`);
  return {
    capabilities: [...capabilities],
    imagePolicy: policy.data,
    version,
    pinnedImages: [...allowedImages(env)].filter((i) => DIGEST_REF.test(i)).sort(),
    egressCeiling: egressCeiling(env.JM_EGRESS_CEILING),
  };
}

/** Where the stick image's build records its release (see images/stick/Dockerfile). */
export const RELEASE_FILE = new URL('../../../release.json', import.meta.url);

/**
 * The release this stick image was built for: its version and the repository whose release
 * workflow it trusts. Undefined for a build without release arguments (or outside the image).
 */
export function loadRelease(file: URL | string = RELEASE_FILE): ReleaseInfo | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return undefined;
  }
  const { version, repository } = (raw ?? {}) as { version?: unknown; repository?: unknown };
  return {
    version: typeof version === 'string' && version !== '' ? version : null,
    repository: typeof repository === 'string' && repository !== '' ? repository : null,
  };
}

/**
 * This stick's version: the release it was built for, else its package.json version marked
 * `-dev` (a build from a checkout is not a release, and must not look like 0.0.0 of one).
 */
export function stickVersion(release: ReleaseInfo | undefined = loadRelease()): string {
  if (release?.version) return release.version;
  try {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
      version?: unknown;
    };
    return typeof pkg.version === 'string' && pkg.version !== '' ? `${pkg.version}-dev` : 'unknown';
  } catch {
    return 'unknown';
  }
}

/** The one line that says what the latest health check means, naming the real cause. */
export function healthLine(h: StickHealth): string {
  const space = freeSpace(h);
  if (space === 'below') return `free space ${h.freeBytes} bytes is below the floor: not leasing`;
  if (!h.base.ok) return `push-v1 withheld: ${h.base.reason}; non-pushing roles still lease`;
  if (space === 'unmeasured')
    return 'push-v1 withheld: free space could not be measured; non-pushing roles still lease';
  return h.selfCheck
    ? 'volume self-check passed: push-v1 advertised'
    : 'push-v1 withheld: the volume self-check failed';
}
