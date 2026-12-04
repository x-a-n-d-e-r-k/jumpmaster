import { execFileSync, spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import {
  CLONE_MAX_BYTES_ENV,
  type CloneGrant,
  type ClonePayload,
  ClonePayloadSchema,
  type CloneResult,
  cloneTooLarge,
  READY_LINE,
  RESULT_PREFIX,
} from '@jumpmaster/protocol';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { initBare, mirrorFetch, setSpawn, setSystemCaBundle, setWorkRoot } from '../git.js';
import {
  CLONE_MIRROR_DIR,
  type CloneDeps,
  cloneMaxBytes,
  mirrorHolds,
  NO_AUTO_MAINTENANCE,
  runClone,
} from './clone.js';

const TOKEN = 'dtok-Zx9plain0123456789ab';
const USER = 'gitlab+deploy-token-7';
const b64 = (s: string) => Buffer.from(s).toString('base64');
const FORMS = [TOKEN, `${USER}:${TOKEN}`, b64(`${USER}:${TOKEN}`), b64(`oauth2:${TOKEN}`)];
const GITLAB = {
  kind: 'gitlab' as const,
  origin: 'https://git.example.internal:8443',
  projectPath: 'group/project',
};

const payload: ClonePayload = { protocol: 1, role: 'clone', dropId: 'd7', epoch: 1 };
const grant = (over: Partial<CloneGrant> = {}): CloneGrant => ({
  token: TOKEN,
  username: USER,
  forge: GITLAB,
  secrets: ['zone-secret-xyz'],
  ...over,
});

let tmp: string;
let origin: string;
let n = 0;
const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

/** A bare origin with `main`, `feature`, and any extra branches. */
function makeOrigin(extra: string[] = []): string {
  const dir = join(tmp, `origin-${n++}.git`);
  const seed = `${dir}-seed`;
  git(tmp, 'init', '-q', '--bare', '-b', 'main', dir);
  git(tmp, 'init', '-q', '-b', 'main', seed);
  git(seed, 'config', 'user.name', 'seed');
  git(seed, 'config', 'user.email', 'seed@example.com');
  writeFileSync(join(seed, 'a.txt'), 'a\n');
  git(seed, 'add', '.');
  git(seed, 'commit', '-qm', 'init');
  for (const b of ['feature', ...extra]) git(seed, 'branch', b);
  git(seed, 'push', '-q', dir, '--all');
  return dir;
}

beforeAll(() => {
  tmp = mkdtempSync(join(realpathSync(tmpdir()), 'clonerole-'));
  origin = makeOrigin();
});
afterAll(() => rmSync(tmp, { recursive: true, force: true }));
afterEach(() => setSpawn(null));

type Run = { result: CloneResult; lines: string[]; log: string[]; mirror: string };

/**
 * Runs the role with the grant on stdin. The real `initBare`, and the real `mirrorFetch` pointed at
 * `from` over file://; `after` runs once the fetch is done.
 */
async function run(
  o: {
    grant?: CloneGrant | string;
    from?: string | null;
    after?: (mirror: string) => void;
    early?: boolean;
    /** Sees the options the role passed to `mirrorFetch`, while the fetch runs. */
    onFetch?: (opts: Parameters<typeof mirrorFetch>[4]) => void;
    /** The limit the stick passed in the container's env; absent: none, as an older stick. */
    maxBytes?: number;
  } = {},
): Promise<Run> {
  const mirror = join(tmp, `mirror-${n++}`);
  const lines: string[] = [];
  const log: string[] = [];
  const stdin = new PassThrough();
  const line = typeof o.grant === 'string' ? o.grant : JSON.stringify(o.grant ?? grant());
  if (o.early !== false) stdin.write(`${line}\n`);
  const from = o.from === undefined ? origin : o.from;
  const deps: CloneDeps = {
    stdin,
    mirrorDir: mirror,
    ...(o.maxBytes !== undefined ? { maxBytes: o.maxBytes } : {}),
    emit: (l) => {
      lines.push(l);
      if (l === READY_LINE) log.push(`ready(unread=${stdin.readableLength > 0})`);
    },
    git: {
      initBare: async (d) => {
        log.push('init');
        await initBare(d);
      },
      mirrorFetch: async (d, t, target, refs, opts) => {
        log.push(`fetch ${refs.join(',')}`);
        o.onFetch?.(opts);
        await mirrorFetch(d, t, from ? { ...target, url: `file://${from}` } : target, refs, opts);
        o.after?.(d);
      },
    },
  };
  const result = await runClone(payload, deps);
  return { result, lines, log, mirror };
}

const resultOf = (r: Run): CloneResult => {
  const last = r.lines.at(-1) as string;
  expect(last.startsWith(RESULT_PREFIX)).toBe(true);
  return JSON.parse(last.slice(RESULT_PREFIX.length)) as CloneResult;
};

const noSecretIn = (lines: string[]) => {
  for (const l of lines) for (const f of FORMS) expect(l).not.toContain(f);
};

test('the production mirror is the fixed /jm/mirror', () => {
  expect(CLONE_MIRROR_DIR).toBe('/jm/mirror');
});

test('ready comes first: a grant written before it is still unread then', async () => {
  const r = await run();
  expect(r.lines[0]).toBe(READY_LINE);
  expect(r.log).toEqual(['ready(unread=true)', 'init', 'fetch *']);
});

test('a file:// fetch leaves a bare mirror with every head, the fixed config and no hooks', async () => {
  const r = await run();
  expect(r.result.status).toBe('cloned');
  expect(resultOf(r)).toEqual(r.result);
  if (r.result.status !== 'cloned') throw new Error('not cloned');
  expect(r.result.bytes).toBeGreaterThan(0);
  const heads = git(r.mirror, 'for-each-ref', '--format=%(refname)').split('\n').sort();
  expect(heads).toEqual(['refs/heads/feature', 'refs/heads/main']);
  expect(readFileSync(join(r.mirror, 'config'), 'utf8')).toBe(
    '[core]\n\trepositoryformatversion = 0\n\tbare = true\n',
  );
  expect(existsSync(join(r.mirror, 'hooks'))).toBe(false);
  // No checkout: a bare repository has no working tree.
  expect(existsSync(join(r.mirror, 'a.txt'))).toBe(false);
  expect(r.lines).toHaveLength(2);
  noSecretIn(r.lines);
});

describe('the recorded fetch for a GitLab forge', () => {
  type Call = { argv: string[]; env: NodeJS.ProcessEnv };
  /** Real git for init; the fetch is recorded and `fetch` stands in for it. */
  const record = (fetch: string): Call[] => {
    const calls: Call[] = [];
    setSpawn((cmd, args, opts) => {
      if (!args.includes('fetch')) return spawn(cmd, args, opts);
      calls.push({ argv: [cmd, ...args], env: (opts.env ?? {}) as NodeJS.ProcessEnv });
      return spawn('sh', ['-c', fetch], { ...opts, cwd: '/' });
    });
    return calls;
  };

  test.each([
    ['the deploy-token username', USER, USER],
    ['oauth2 when no username is given', undefined, 'oauth2'],
  ])(
    'authenticates as %s, scoped to <origin>/, with redirects refused',
    async (_, username, as) => {
      const calls = record('exit 0');
      const g = grant();
      if (username === undefined) delete g.username;
      const r = await run({ grant: g, from: null });
      expect(r.result.status).toBe('cloned');
      expect(calls).toHaveLength(1);
      const c = calls[0] as Call;
      expect(c.env.GIT_CONFIG_KEY_0).toBe('http.https://git.example.internal:8443/.extraheader');
      expect(c.env.GIT_CONFIG_VALUE_0).toBe(`AUTHORIZATION: basic ${b64(`${as}:${TOKEN}`)}`);
      expect(c.env.GIT_CONFIG_KEY_1).toBe('http.followRedirects');
      expect(c.env.GIT_CONFIG_VALUE_1).toBe('false');
      // No background maintenance after the fetch (`NO_AUTO_MAINTENANCE`).
      expect(c.env.GIT_CONFIG_KEY_2).toBe('maintenance.auto');
      expect(c.env.GIT_CONFIG_VALUE_2).toBe('false');
      expect(c.env.GIT_CONFIG_KEY_3).toBe('gc.auto');
      expect(c.env.GIT_CONFIG_VALUE_3).toBe('0');
      expect(c.env.GIT_CONFIG_COUNT).toBe('4');
      expect(c.argv).toContain('https://git.example.internal:8443/group/project.git');
      expect(c.argv).toContain('+refs/heads/*:refs/heads/*');
      expect(c.argv).toContain('core.hooksPath=/dev/null');
      expect(c.argv).not.toContain('--recurse-submodules');
      for (const a of c.argv) for (const f of FORMS) expect(a).not.toContain(f);
      noSecretIn(r.lines);
    },
  );

  test('a refused credential fails retryable, with a reason that holds no token', async () => {
    record(
      `echo "remote: HTTP Basic: Access denied for ${FORMS.join(' ')}" >&2; ` +
        `echo "fatal: Authentication failed (401) ${TOKEN}" >&2; exit 128`,
    );
    const r = await run({ from: null });
    expect(r.result).toMatchObject({ status: 'failed', retryable: true });
    if (r.result.status !== 'failed') throw new Error('not failed');
    expect(r.result.reason).toContain('Authentication failed');
    for (const f of FORMS) expect(r.result.reason).not.toContain(f);
    expect(resultOf(r)).toEqual(r.result);
    noSecretIn(r.lines);
  });
});

describe('the token search after the fetch', () => {
  const user = (t: string) => [t, `${USER}:${t}`, b64(`${USER}:${t}`)];

  test.each([
    ['plain', TOKEN],
    ['basic-auth', b64(`${USER}:${TOKEN}`)],
  ])('a token in a fetched ref name (%s form) fails the clone', async (_, form) => {
    const leaky = makeOrigin([`leak-${form}`]);
    const r = await run({ from: leaky });
    expect(existsSync(join(r.mirror, 'refs/heads', `leak-${form}`))).toBe(true);
    expect(r.result).toEqual({
      status: 'failed',
      reason: 'the mirror holds the clone token',
      retryable: false,
    });
    noSecretIn(r.lines);
  });

  test.each([
    ['plain', TOKEN],
    ['username:token', `${USER}:${TOKEN}`],
    ['basic-auth', b64(`${USER}:${TOKEN}`)],
  ])(
    'a token written into a mirror file (%s form) fails the clone, removing nothing',
    async (_, form) => {
      const r = await run({
        after: (m) => {
          mkdirSync(join(m, 'logs'), { recursive: true });
          writeFileSync(join(m, 'logs', 'note'), `before ${form} after`);
        },
      });
      expect(r.result).toEqual({
        status: 'failed',
        reason: 'the mirror holds the clone token',
        retryable: false,
      });
      expect(existsSync(join(r.mirror, 'logs', 'note'))).toBe(true);
      noSecretIn(r.lines);
    },
  );

  test('mirrorHolds finds a needle split across read chunks, and nothing in a clean tree', () => {
    const dir = join(tmp, `walk-${n++}`);
    mkdirSync(join(dir, 'a', 'b'), { recursive: true });
    writeFileSync(join(dir, 'a', 'clean'), 'x'.repeat(100));
    expect(mirrorHolds(dir, user(TOKEN), 16)).toBe(false);
    writeFileSync(join(dir, 'a', 'b', 'big'), `${'y'.repeat(37)}${TOKEN}${'z'.repeat(50)}`);
    expect(mirrorHolds(dir, user(TOKEN), 16)).toBe(true);
  });
});

test('a malformed grant fails final, and no fetch runs', async () => {
  const r = await run({ grant: '{"token":"x"}' });
  expect(r.result).toMatchObject({ status: 'failed', retryable: false });
  expect(r.log).toEqual(['ready(unread=true)']);
});

test('stdin closing before the grant fails retryable', async () => {
  const mirror = join(tmp, `mirror-${n++}`);
  const stdin = new PassThrough();
  stdin.end();
  const lines: string[] = [];
  const r = await runClone(payload, {
    stdin,
    mirrorDir: mirror,
    emit: (l) => void lines.push(l),
    git: { initBare, mirrorFetch },
  });
  expect(r).toMatchObject({ status: 'failed', retryable: true });
  expect(lines[0]).toBe(READY_LINE);
});

describe('a grant with caCert (#947)', () => {
  const CERT =
    '-----BEGIN CERTIFICATE-----\nMIIBszCCAVmgAwIBAgIUY2xvbmUtY2E=\n-----END CERTIFICATE-----\n';
  const PEM_LINES = CERT.trim().split('\n');
  const SYSTEM = '-----BEGIN CERTIFICATE-----\nU1lTVEVN\n-----END CERTIFICATE-----\n';
  const KEY = 'http.https://git.example.internal:8443/.sslCAInfo';
  let scratch: string;
  let system: string;

  beforeAll(() => {
    scratch = join(tmp, 'scratch');
    mkdirSync(scratch);
    system = join(tmp, 'system-ca.crt');
    writeFileSync(system, SYSTEM);
  });
  beforeEach(() => {
    setWorkRoot(scratch);
    setSystemCaBundle(system);
  });
  afterEach(() => {
    setWorkRoot(realpathSync(tmpdir()));
    setSystemCaBundle(null);
  });

  type Seen = { config?: [string, string][]; body?: string; dirMode?: number; fileMode?: number };
  const watchFetch = (seen: Seen) => (opts: Parameters<typeof mirrorFetch>[4]) => {
    // Only the CA entries: the role always adds `NO_AUTO_MAINTENANCE` (tested on its own).
    const ca = opts?.extraConfig?.filter(([k]) => k.endsWith('.sslCAInfo'));
    seen.config = ca?.length ? ca : undefined;
    const file = opts?.extraConfig?.find(([k]) => k === KEY)?.[1];
    if (!file) return;
    seen.body = readFileSync(file, 'utf8');
    seen.fileMode = statSync(file).mode & 0o777;
    seen.dirMode = statSync(join(file, '..')).mode & 0o777;
  };

  test('the mirror fetch trusts the bundle for the origin only; the file is gone after', async () => {
    const seen: Seen = {};
    const r = await run({ grant: grant({ caCert: CERT }), onFetch: watchFetch(seen) });
    expect(r.result.status).toBe('cloned');
    expect(seen.config).toEqual([[KEY, expect.any(String)]]);
    const file = (seen.config as [string, string][])[0]?.[1] as string;
    expect(file.startsWith(`${r.mirror}/`)).toBe(false);
    expect(seen.body).toBe(SYSTEM + CERT);
    expect(seen.dirMode).toBe(0o700);
    expect(seen.fileMode).toBe(0o600);
    expect(existsSync(file)).toBe(false);
    expect(readdirSync(scratch)).toEqual([]);
  });

  test('without caCert the mirror fetch gets no CA config', async () => {
    const seen: Seen = {};
    const r = await run({ onFetch: watchFetch(seen) });
    expect(r.result.status).toBe('cloned');
    expect(seen.config).toBeUndefined();
  });

  test('a failed fetch removes the file, and its reason holds no PEM line', async () => {
    const seen: Seen = {};
    const r = await run({
      grant: grant({ caCert: CERT }),
      from: join(tmp, 'no-such-origin.git'),
      onFetch: watchFetch(seen),
    });
    expect(r.result).toMatchObject({ status: 'failed', retryable: true });
    expect(seen.body).toBe(SYSTEM + CERT);
    for (const l of r.lines) for (const p of PEM_LINES) expect(l).not.toContain(p);
    expect(readdirSync(scratch)).toEqual([]);
  });

  test('a missing system bundle fails for good before the mirror fetch', async () => {
    setSystemCaBundle(join(tmp, 'no-such-bundle.crt'));
    const r = await run({ grant: grant({ caCert: CERT }) });
    expect(r.result).toMatchObject({ status: 'failed', retryable: false });
    if (r.result.status !== 'failed') return;
    expect(r.result.reason).toContain('the GitLab CA bundle');
    expect(r.result.reason).not.toContain('no-such-bundle');
    expect(r.log.some((l) => l.startsWith('fetch'))).toBe(false);
    for (const l of r.lines) for (const p of PEM_LINES) expect(l).not.toContain(p);
    expect(readdirSync(scratch)).toEqual([]);
  });
});

describe("the size limit: the plan's maxBytes, from the container's env (#972)", () => {
  /** Real git for init; the fetch writes `bytes` into the mirror, then sleeps unless killed. */
  const fetchWrites = (bytes: number, then: string) =>
    setSpawn((cmd, args, opts) => {
      if (!args.includes('fetch')) return spawn(cmd, args, opts);
      return spawn(
        'sh',
        ['-c', `head -c ${bytes} /dev/zero > "$GIT_DIR/objects/big.pack"; ${then}`],
        { ...opts, cwd: '/' },
      );
    });
  const sizeOf = (r: Run) => (r.result.status === 'cloned' ? r.result.bytes : -1);

  test('a fetch whose mirror passes maxBytes is stopped while it runs, final, token-free', async () => {
    // The fetch would sleep 30 s; only the size watch ends it in time.
    fetchWrites(50_000, `echo "fatal: oversized pack for ${FORMS.join(' ')}" >&2; sleep 30`);
    const started = Date.now();
    const r = await run({ from: null, maxBytes: 10_000 });
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(r.result).toEqual({ status: 'failed', reason: cloneTooLarge(10_000), retryable: false });
    expect(resultOf(r)).toEqual(r.result);
    noSecretIn(r.lines);
  }, 20_000);

  test('a fetch that ends past maxBytes fails too, and its git error never leaks the token', async () => {
    fetchWrites(50_000, `echo "fatal: ${FORMS.join(' ')}" >&2; exit 128`);
    const r = await run({ from: null, maxBytes: 10_000 });
    expect(r.result).toEqual({ status: 'failed', reason: cloneTooLarge(10_000), retryable: false });
    noSecretIn(r.lines);
  });

  test('a fetch that finishes past maxBytes before the watch looks still fails', async () => {
    fetchWrites(50_000, 'exit 0');
    const r = await run({ from: null, maxBytes: 10_000 });
    expect(r.result).toEqual({ status: 'failed', reason: cloneTooLarge(10_000), retryable: false });
  });

  test('the same mirror passes under one maxBytes and fails under a smaller one', async () => {
    const free = await run();
    const size = sizeOf(free);
    expect(size).toBeGreaterThan(0);
    const under = await run({ maxBytes: size });
    expect(under.result).toEqual({ status: 'cloned', bytes: size });
    const over = await run({ maxBytes: size - 1 });
    expect(over.result).toEqual({
      status: 'failed',
      reason: cloneTooLarge(size - 1),
      retryable: false,
    });
  });

  test('the mirror fetch starts no background maintenance that could change the mirror after it', async () => {
    // A newer git runs `maintenance --auto` detached after a fetch: it writes and removes
    // `objects/maintenance.lock` (and may repack) while the role measures and scans the mirror.
    const seen: ([string, string][] | undefined)[] = [];
    await run({ onFetch: (o) => void seen.push(o?.extraConfig) });
    await run({
      grant: grant({ caCert: undefined }),
      onFetch: (o) => void seen.push(o?.extraConfig),
    });
    for (const c of seen) {
      expect(c).toEqual(expect.arrayContaining([...NO_AUTO_MAINTENANCE]));
      expect(new Map(c).get('maintenance.auto')).toBe('false');
      expect(new Map(c).get('gc.auto')).toBe('0');
    }
  });

  test('the role passes the limit to the mirror fetch, and none without it', async () => {
    const seen: (number | undefined)[] = [];
    await run({ maxBytes: 1e9, onFetch: (o) => void seen.push(o?.maxBytes) });
    await run({ onFetch: (o) => void seen.push(o?.maxBytes) });
    expect(seen).toEqual([1e9, undefined]);
  });

  test('cloneMaxBytes reads a positive integer from the env, else no limit', () => {
    expect(CLONE_MAX_BYTES_ENV).toBe('JM_CLONE_MAX_BYTES');
    expect(cloneMaxBytes({ JM_CLONE_MAX_BYTES: '4294967296' })).toBe(4 * 1024 ** 3);
    for (const v of [undefined, '', '0', '-5', '1.5', 'abc', '12abc', '1e3']) {
      expect(cloneMaxBytes({ JM_CLONE_MAX_BYTES: v })).toBeUndefined();
    }
  });

  test("today's strict payload schema still parses the payload, which carries no limit", () => {
    const p = { protocol: 1, role: 'clone', dropId: 'd7', epoch: 1, egress: true };
    expect(ClonePayloadSchema.parse(p)).toEqual(p);
  });
});
