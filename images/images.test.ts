// Static checks on the shipped Dockerfiles and the image workflow. The runtime behaviour (uid,
// read-only root, file secrets, enrollment) is checked by images/smoke.sh, which images.yml runs.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { load } from 'js-yaml';
import { describe, expect, test } from 'vitest';
import { type Instruction, instructions, LOCAL_IMAGE_FILES, walk } from '../scripts/repo-files.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const read = (file: string): string => readFileSync(join(ROOT, file), 'utf8');

/** The instructions of the last stage (from its FROM on). */
const finalStage = (all: Instruction[]): Instruction[] =>
  all.slice(all.map((i) => i.op).lastIndexOf('FROM'));

const SHIPPED = [
  'images/server/Dockerfile',
  'images/stick/Dockerfile',
  'images/trooper/Dockerfile',
  'images/egress/Dockerfile',
];
const dockerfiles = () =>
  walk(ROOT, ['images']).filter((f) => /(^|\/)Dockerfile(\.[^/]*)?$|\.Dockerfile$/.test(f));

describe('Dockerfiles', () => {
  test('the shipped Dockerfiles exist', () => {
    for (const file of SHIPPED) expect(existsSync(join(ROOT, file)), file).toBe(true);
  });

  test('the server image ends with a non-root USER and installs no docker client', () => {
    const text = read('images/server/Dockerfile');
    const users = finalStage(instructions(text)).filter((i) => i.op === 'USER');
    const last = users.at(-1)?.args ?? '';
    expect(last).toMatch(/^\d+(:\d+)?$/);
    expect(last.split(':')[0]).not.toBe('0');
    // No Docker CLI, engine or API client in any stage of the server image.
    expect(text).not.toMatch(/docker(\.io|-ce|-cli)|\bdockerode\b|@jumpmaster\/stick|apps\/stick/);
    const final = finalStage(instructions(text));
    expect(final).toContainEqual(expect.objectContaining({ op: 'WORKDIR', args: '/app' }));
    expect(final.some((i) => i.op === 'ENV' && /\bJM_CONTAINER=1\b/.test(i.args))).toBe(true);
    expect(final.some((i) => i.op === 'ENV' && /\bTMPDIR=\/tmp\b/.test(i.args))).toBe(true);
  });

  test('the server image carries the files the server reads at runtime', () => {
    // payloads.ts reads ../../trooper/prompts/<role>.md and migrations.ts reads ./schema.sql,
    // both relative to the compiled module; /app keeps the repository layout.
    const text = read('images/server/Dockerfile');
    expect(text).toMatch(/apps\/trooper\/prompts/);
    expect(text).toMatch(/schema\.sql apps\/server\/dist\/db\/schema\.sql/);
    expect(read('apps/server/src/payloads.ts')).toContain('../../trooper/prompts/');
  });

  test('the server image runs a better-sqlite3 compiled in the image, not a shipped prebuild', () => {
    // better-sqlite3 13 ships prebuilt binaries in its tarball and loads them ahead of
    // build/Release, so the build stage deletes them, compiles against the image's own Node
    // headers (no header download) and fails unless the compiled addon is the one left.
    const runs = instructions(read('images/server/Dockerfile'))
      .filter((i) => i.op === 'RUN')
      .map((i) => i.args)
      .join('\n');
    const rm = runs.search(/rm -rf [^\n&]*better-sqlite3\/prebuilds/);
    const gyp = runs.search(
      /node-gyp(\.js)? rebuild --release --force_build=1 --nodedir=\/usr\/local/,
    );
    expect(rm, 'removes the shipped prebuilds').toBeGreaterThanOrEqual(0);
    expect(gyp, 'compiles with force_build against /usr/local').toBeGreaterThan(rm);
    expect(runs).toMatch(/test -f [^\n&]*better-sqlite3\/build\/Release\/better_sqlite3\.node/);
    expect(runs).toMatch(/test ! -e [^\n&]*better-sqlite3\/prebuilds/);
  });

  test('the stick image runs as root with its writable state under /state', () => {
    const final = finalStage(instructions(read('images/stick/Dockerfile')));
    expect(final.filter((i) => i.op === 'USER').at(-1)?.args).toBe('root');
    const env = final
      .filter((i) => i.op === 'ENV')
      .map((i) => i.args)
      .join(' ');
    expect(env).toMatch(/\bJM_STATE_DIR=\/state\b/);
    expect(env).toMatch(/\bTUF_ROOT=\/state\/sigstore\b/);
    expect(env).toMatch(/\bJM_CONTAINER=1\b/);
  });

  test('the egress proxy image runs as a non-root user with no npm install in its final stage', () => {
    const final = finalStage(instructions(read('images/egress/Dockerfile')));
    const user = final.filter((i) => i.op === 'USER').at(-1)?.args ?? '';
    expect(user).toMatch(/^\d+:\d+$/);
    expect(user.split(':')[0]).not.toBe('0');
    expect(final.some((i) => i.op === 'RUN' && /\bnpm\b/.test(i.args))).toBe(false);
    expect(final.some((i) => i.op === 'RUN' && SETUID_SWEEP.test(i.args))).toBe(true);
    // Only the stdlib egress module of the protocol package loads: it must not import zod.
    expect(read('packages/protocol/src/egress.ts')).not.toMatch(/from '(zod|\.\/index\.js)'/);
    expect(read('apps/egress/package.json')).not.toMatch(/"zod"/);
  });

  test('no Dockerfile passes a JM_ secret as ARG or ENV', () => {
    const secretish = /\bJM_\w*(TOKEN|SECRET|PASSWORD|KEY)\w*/;
    const offenders = dockerfiles().flatMap((file) =>
      instructions(read(file))
        .filter((i) => (i.op === 'ARG' || i.op === 'ENV') && secretish.test(i.args))
        .map((i) => `${file}: ${i.op} ${i.args}`),
    );
    expect(offenders).toEqual([]);
    // The check itself sees a secret through a continuation line.
    const planted = instructions('ENV JM_CONTAINER=1 \\\n    JM_CLAUDE_TOKEN_FILE=/x\n');
    expect(planted.filter((i) => secretish.test(i.args))).toHaveLength(1);
  });

  test('every Dockerfile sets the org.opencontainers.image.source label from a build argument', () => {
    const files = dockerfiles().filter((f) => !(f in LOCAL_IMAGE_FILES));
    expect(files).toEqual(expect.arrayContaining(SHIPPED));
    for (const file of files) {
      const final = finalStage(instructions(read(file)));
      const label = final.find(
        (i) => i.op === 'LABEL' && i.args.includes('org.opencontainers.image.source='),
      );
      expect(label?.args, file).toMatch(
        /org\.opencontainers\.image\.source="?\$\{?SOURCE_URL\}?"?/,
      );
      // The ARG must be declared in the final stage, or the label is empty.
      expect(
        final.some((i) => i.op === 'ARG' && /^SOURCE_URL(=|$)/.test(i.args)),
        file,
      ).toBe(true);
    }
  });
});

const PRESET_FILES = {
  python: 'images/trooper/presets/python/Dockerfile',
  go: 'images/trooper/presets/go/Dockerfile',
  jvm: 'images/trooper/presets/jvm/Dockerfile',
} as const;
const SETUID_SWEEP = /find \/ -xdev -type f -perm \/6000 -exec chmod a-s \{\} \+/;
const IS_DIGEST_REF = /@sha256:[0-9a-f]{64}$/;

describe('stack presets', () => {
  test('preset Dockerfiles take a digest ARG BASE, keep the setuid sweep and set no USER', () => {
    for (const file of Object.values(PRESET_FILES)) {
      expect(existsSync(join(ROOT, file)), file).toBe(true);
      const all = instructions(read(file));
      const first = all.findIndex((i) => i.op === 'FROM');
      const base = all.slice(0, first).find((i) => i.op === 'ARG' && i.args.startsWith('BASE='));
      expect(base?.args.slice(5), file).toMatch(IS_DIGEST_REF);
      const final = finalStage(all);
      expect(final[0]?.args, file).toMatch(/^\$\{?BASE\}?$/);
      expect(
        all.filter((i) => i.op === 'USER'),
        file,
      ).toEqual([]);
      // The sweep is the final stage's last RUN, so nothing added after it keeps a setuid bit.
      const runs = final.filter((i) => i.op === 'RUN');
      expect(runs.at(-1)?.args, file).toMatch(SETUID_SWEEP);
      // Every toolchain directory the preset adds loses group and world write, so the agent
      // (uid 10001) can't change a binary the gate (uid 10002) runs.
      const added = final
        .filter((i) => i.op === 'COPY' && i.args.startsWith('--from='))
        .map((i) => i.args.split(/\s+/).at(-1) as string)
        .filter((dst) => dst !== '/usr/local/bin/');
      const writeSweep = runs.map((r) => r.args).join('\n');
      for (const dir of [...added, ...(file.includes('python') ? ['/opt/uv'] : [])]) {
        const sweep = writeSweep
          .split(/&&|\n/)
          .find((cmd) => /chmod -R \S*go-w/.test(cmd) && cmd.split(/\s+/).includes(dir));
        expect(sweep, `${file} ${dir}`).toBeDefined();
      }
      // Image pins live on named FROM stages (which Dependabot bumps), never inline in COPY.
      for (const c of final.filter((i) => i.op === 'COPY'))
        expect(c.args, file).not.toMatch(/--from=\S*@sha256:/);
      // A build from the wrong base (the default is the plain Node image) fails loudly.
      expect(
        final.some((i) => i.op === 'RUN' && i.args.includes('test -f /opt/trooper/main.js')),
        file,
      ).toBe(true);
    }
    // The base trooper (the node preset) keeps its own sweep after the Claude CLI install.
    const trooper = finalStage(instructions(read('images/trooper/Dockerfile')));
    const sweep = trooper.findIndex((i) => i.op === 'RUN' && SETUID_SWEEP.test(i.args));
    const install = trooper.findIndex((i) => i.op === 'RUN' && /\bnpm ci\b/.test(i.args));
    expect(install).toBeGreaterThanOrEqual(0);
    expect(sweep).toBeGreaterThan(install);
  });

  test('every toolchain directory a preset puts on PATH is put back for login shells', () => {
    // /etc/profile resets PATH in a login shell; each preset's /etc/profile.d snippet restores it.
    for (const file of Object.values(PRESET_FILES)) {
      const final = finalStage(instructions(read(file)));
      const dirs = final
        .filter((i) => i.op === 'ENV')
        .flatMap((i) => /(?:^|\s)PATH=(\S+)/.exec(i.args)?.[1]?.split(':') ?? [])
        .filter((d) => d.startsWith('/'));
      const runs = final
        .filter((i) => i.op === 'RUN')
        .map((i) => i.args)
        .join('\n');
      const snippet = /printf[^\n]*>\s*\/etc\/profile\.d\/jm-[\w-]+\.sh/.exec(runs)?.[0] ?? '';
      if (file.includes('python')) expect(dirs, file).toEqual([]);
      for (const dir of dirs) expect(snippet, `${file} ${dir}`).toContain(`${dir}:`);
    }
  });

  test('the pnpm example zone image is pinned and leaves the Corepack shims where they are', () => {
    const text = read('images/trooper/examples/Dockerfile.pnpm');
    const runs = instructions(text)
      .filter((i) => i.op === 'RUN')
      .map((i) => i.args);
    const all = runs.join('\n');
    // A bare `corepack enable` would put shims back into /usr/local/bin; @latest isn't a pin.
    expect(all).not.toMatch(/\bcorepack (enable|prepare|install)\b/);
    expect(all).not.toMatch(/@latest\b/);
    const pack = /npm pack\b[^\n&]*\bpnpm@(\d+\.\d+\.\d+)\b/.exec(all);
    expect(pack).not.toBeNull();
    const version = pack?.[1] as string;
    expect(all).toMatch(
      new RegExp(`[0-9a-f]{128}\\s+pnpm-${version}\\.tgz"\\s*\\|\\s*sha512sum -c -`),
    );
    expect(all).toMatch(new RegExp(`npm i -g [^\\n&]*\\./pnpm-${version}\\.tgz`));
    expect(runs.at(-1)).toMatch(SETUID_SWEEP);
    // The preset e2e builds it and runs its pnpm.
    expect(read('images/trooper/e2e/presets.sh')).toMatch(
      /-t jumpmaster-trooper-example-pnpm:dev -f images\/trooper\/examples\/Dockerfile\.pnpm/,
    );
  });

  test('the trooper installs the Claude CLI with npm ci from a lockfile with an integrity hash', () => {
    const text = read('images/trooper/Dockerfile');
    expect(text).not.toMatch(/npm (i|install)\b[^\n]*claude-code/);
    expect(text).toMatch(
      /COPY images\/trooper\/claude\/package\.json images\/trooper\/claude\/package-lock\.json /,
    );
    expect(text).toMatch(/\bnpm ci\b/);
    const manifest = JSON.parse(read('images/trooper/claude/package.json')) as {
      dependencies: Record<string, string>;
    };
    const version = manifest.dependencies['@anthropic-ai/claude-code'];
    expect(version).toMatch(/^\d+\.\d+\.\d+$/);
    const lock = JSON.parse(read('images/trooper/claude/package-lock.json')) as {
      lockfileVersion: number;
      packages: Record<string, { version?: string; integrity?: string; resolved?: string }>;
    };
    expect(lock.lockfileVersion).toBe(3);
    const cli = lock.packages['node_modules/@anthropic-ai/claude-code'];
    expect(cli?.version).toBe(version);
    expect(cli?.integrity).toMatch(/^sha512-[A-Za-z0-9+/]+=*$/);
    // Every locked package (the platform binaries too) carries its own integrity hash.
    for (const [name, p] of Object.entries(lock.packages)) {
      if (name === '') continue;
      expect(p.integrity, name).toMatch(/^sha512-/);
      expect(p.resolved, name).toMatch(/^https:\/\/registry\.npmjs\.org\//);
    }
    expect(Object.keys(lock.packages)).toEqual(
      expect.arrayContaining([
        'node_modules/@anthropic-ai/claude-code-linux-x64',
        'node_modules/@anthropic-ai/claude-code-linux-arm64',
      ]),
    );
  });

  test("the trooper's Corepack shims sit on PATH after /usr/local/bin, so a global npm install wins", () => {
    // Shims in /usr/local/bin made `npm i -g pnpm` in a zone image fail with EEXIST; in their own
    // directory, last on PATH, they still serve `packageManager` repos and detected gates.
    const final = finalStage(instructions(read('images/trooper/Dockerfile')));
    const runs = final.filter((i) => i.op === 'RUN').map((i) => i.args);
    const enable = runs.flatMap((r) => r.split(/&&/)).find((c) => /\bcorepack enable\b/.test(c));
    expect(enable).toMatch(/--install-directory[= ]\/opt\/corepack\/bin\b/);
    expect(enable).toMatch(/\bpnpm\b/);
    expect(enable).toMatch(/\byarn\b/);
    const path = final
      .filter((i) => i.op === 'ENV')
      .map((i) => /(?:^|\s)PATH=(\S+)/.exec(i.args)?.[1])
      .filter((p) => p !== undefined)
      .at(-1);
    expect(path).toMatch(/^\$\{?PATH\}?:\/opt\/corepack\/bin$/);
    // A login shell resets PATH from /etc/profile; the profile.d snippet puts the shims back.
    expect(runs.join('\n')).toMatch(/\/etc\/profile\.d\/\S*corepack\S*\.sh/);
    // The Node image's bundled Yarn 1 would shadow Corepack's yarn (and block `npm i -g yarn`).
    expect(runs.join('\n')).toMatch(/\brm -rf [^&\n]*\/usr\/local\/bin\/yarn\b/);
  });

  test('the trooper declares egress support in an image label the stick checks', () => {
    // FROM-derived zone images inherit it; one built on an older trooper lacks it, and the stick
    // refuses to run that image under egress (it would ignore payload.egress).
    const final = finalStage(instructions(read('images/trooper/Dockerfile')));
    const labels = final
      .filter((i) => i.op === 'LABEL')
      .map((i) => i.args)
      .join(' ');
    expect(labels).toMatch(/(^|\s)org\.jumpmaster\.trooper\.egress="1"(\s|$)/);
    const stick = read('apps/stick/src/egress.ts');
    expect(stick).toContain("TROOPER_EGRESS_LABEL = 'org.jumpmaster.trooper.egress'");
    expect(stick).toContain("TROOPER_EGRESS_VERSION = '1'");
    // The egress e2e runs an unlabelled image under egress.
    expect(read('images/trooper/e2e/egress.sh')).toMatch(
      /LABEL org\.jumpmaster\.trooper\.egress=""[\s\S]*-t jumpmaster-trooper:e2e-pre-egress/,
    );
  });

  test('the trooper carries the push label and an agent-owned repo directory', () => {
    const final = finalStage(instructions(read('images/trooper/Dockerfile')));
    const labels = final
      .filter((i) => i.op === 'LABEL')
      .map((i) => i.args)
      .join(' ');
    expect(labels).toMatch(/(^|\s)org\.jumpmaster\.trooper\.push="1"(\s|$)/);
    const runs = final
      .filter((i) => i.op === 'RUN')
      .map((i) => i.args)
      .join('\n');
    expect(runs).toMatch(/install -d -o agent -g agent -m 0700 \/home\/agent\/repo\b/);
    // The presets build FROM the trooper and must not reset the label.
    for (const file of Object.values(PRESET_FILES)) {
      expect(read(file), file).not.toMatch(/org\.jumpmaster\.trooper\.push/);
    }
  });

  test('the trooper carries the clone label beside the push and egress labels', () => {
    const final = finalStage(instructions(read('images/trooper/Dockerfile')));
    const labels = final
      .filter((i) => i.op === 'LABEL')
      .map((i) => i.args)
      .join(' ');
    expect(labels).toMatch(/(^|\s)org\.jumpmaster\.trooper\.clone="1"(\s|$)/);
    expect(labels).toMatch(/(^|\s)org\.jumpmaster\.trooper\.push="1"(\s|$)/);
    expect(labels).toMatch(/(^|\s)org\.jumpmaster\.trooper\.egress="1"(\s|$)/);
    const stick = read('apps/stick/src/clone.ts');
    expect(stick).toContain("TROOPER_CLONE_LABEL = 'org.jumpmaster.trooper.clone'");
    expect(stick).toContain("TROOPER_CLONE_VERSION = '1'");
    // The presets build FROM the trooper and must not reset the label.
    for (const file of Object.values(PRESET_FILES)) {
      expect(read(file), file).not.toMatch(/org\.jumpmaster\.trooper\.clone/);
    }
  });

  test('the trooper carries the mirror label beside the clone label', () => {
    const final = finalStage(instructions(read('images/trooper/Dockerfile')));
    const labels = final
      .filter((i) => i.op === 'LABEL')
      .map((i) => i.args)
      .join(' ');
    expect(labels).toMatch(/(^|\s)org\.jumpmaster\.trooper\.mirror="1"(\s|$)/);
    expect(labels).toMatch(/(^|\s)org\.jumpmaster\.trooper\.clone="1"(\s|$)/);
    // The presets build FROM the trooper and must not reset the label.
    for (const file of Object.values(PRESET_FILES)) {
      expect(read(file), file).not.toMatch(/org\.jumpmaster\.trooper\.mirror/);
    }
  });

  test('the trooper carries the ca label for a GitLab grant private CA (#947)', () => {
    const final = finalStage(instructions(read('images/trooper/Dockerfile')));
    const labels = final
      .filter((i) => i.op === 'LABEL')
      .map((i) => i.args)
      .join(' ');
    expect(labels).toMatch(/(^|\s)org\.jumpmaster\.trooper\.ca="1"(\s|$)/);
    const stick = read('apps/stick/src/clone.ts');
    expect(stick).toContain("TROOPER_CA_LABEL = 'org.jumpmaster.trooper.ca'");
    expect(stick).toContain("TROOPER_CA_VERSION = '1'");
    // The presets build FROM the trooper and must not reset the label.
    for (const file of Object.values(PRESET_FILES)) {
      expect(read(file), file).not.toMatch(/org\.jumpmaster\.trooper\.ca\b/);
    }
  });

  test('the lazy-fetch e2e drives the real stageFromAgent offline as the agent', () => {
    const e2e = read('images/trooper/e2e/lazy-fetch.sh');
    expect(read('apps/trooper/src/git.ts')).toContain(
      'GIT_NO_LAZY_FETCH=1 git -c core.fsmonitor=false',
    );
    expect(e2e).toContain('import { stageFromAgent, setWorkRoot } from "/opt/trooper/git.js"');
    expect(e2e).toMatch(/--network none/);
    expect(e2e).toMatch(/setpriv --reuid=10001 --regid=10001/);
    expect(e2e).toContain('as = { uid: 10001, gid: 10001');
    expect(e2e).toContain('lazy fetching disabled');
    expect(e2e).toContain('already refuses lazy fetch inside upload-pack');
    expect(read('.github/workflows/images.yml')).toContain('images/trooper/e2e/lazy-fetch.sh');
  });

  test('the push e2e drives the real runDrop, pushOnce and DockerDriver, hermetic', () => {
    const sh = read('images/trooper/e2e/push.sh');
    const drop = read('images/trooper/e2e/push-drop.mjs');
    const image = read('images/trooper/e2e/push.Dockerfile');
    // The stick's own code, with a fake server client, against a local bare remote.
    expect(drop).toContain("import('/app/apps/stick/dist/runner.js')");
    expect(drop).toContain("import('/app/apps/stick/dist/push.js')");
    expect(drop).toContain('class E2EDriver extends DockerDriver');
    expect(drop).toMatch(/await runDrop\(/);
    expect(drop).toMatch(/await pushOnce\(/);
    expect(sh).toContain('git daemon');
    // No GitHub: the only github.com in the script is in its comments.
    expect(sh.split('\n').filter((l) => !l.startsWith('#') && /github\.com/.test(l))).toEqual([]);
    expect(image).toMatch(/^FROM jumpmaster-trooper:dev$/m);
    expect(image).toContain('git://REMOTE_HOST/');
    // What it proves.
    for (const s of [
      'the write token never reached the agent container',
      'ready came first, then the grant was asked for and written',
      "the agent container's only mount is the drop's volume",
      'the planted fsmonitor never ran in the push container',
      'no agent-uid process alive in the push container at ready',
      'the volume is removed and no container is left',
      'push e2e: ok',
    ])
      expect(drop, s).toContain(s);
    expect(read('.github/workflows/images.yml')).toContain('images/trooper/e2e/push.sh');
  });

  test('the clone e2e drives the real runDrop, runClone and DockerDriver against a local HTTPS remote, hermetic', () => {
    const sh = read('images/trooper/e2e/clone.sh');
    const drop = read('images/trooper/e2e/clone-drop.mjs');
    const remote = read('images/trooper/e2e/clone-remote.mjs');
    const image = read('images/trooper/e2e/clone.Dockerfile');
    // The stick's own code, with a fake server client, against a local smart-HTTPS remote.
    expect(drop).toContain("import('/app/apps/stick/dist/runner.js')");
    expect(drop).toContain("import('/app/apps/stick/dist/clone.js')");
    expect(drop).toContain('class E2EDriver extends DockerDriver');
    expect(drop).toMatch(/await runDrop\(/);
    expect(drop).toContain("mirror: 'provided'");
    // The clone plan carries no egress: the proxy refuses private addresses.
    expect(drop).not.toMatch(/egress:\s*\{/);
    expect(remote).toContain("'http-backend'");
    expect(remote).toContain('WWW-Authenticate');
    // Hermetic: no gitlab.com outside comments, and the test CA is made at run time.
    expect(sh.split('\n').filter((l) => !l.startsWith('#') && /gitlab\.com/.test(l))).toEqual([]);
    expect(sh).toContain('openssl req');
    expect(sh).not.toContain('-----BEGIN');
    expect(image).toMatch(/^FROM jumpmaster-trooper:dev$/m);
    expect(image).toContain('update-ca-certificates');
    // What it proves.
    for (const s of [
      'the clone container printed ready before the grant was written to its stdin',
      'is read-only in the agent container',
      "holds the remote's commit",
      'the planted token is absent from',
      'control: the same search finds the planted token in the clone container',
      'the clone container is gone before the agent container is created',
      'no jm-clone- network or egress proxy exists for the drop',
      'the agent container made no call to the remote',
      'the mirror volume is removed at drop end',
      'hostile: the clone failed cleanly',
      "hostile: the other host's log shows no request carrying an Authorization header or the token",
      'clone e2e: ok',
    ])
      expect(drop, s).toContain(s);
    expect(sh).toContain('control: a clone attempt without the token is refused by the remote');
  });

  test('the python preset ships 3.11 and a uv-installed 3.12 every user can find', () => {
    const final = finalStage(instructions(read(PRESET_FILES.python)));
    const env = final
      .filter((i) => i.op === 'ENV')
      .map((i) => i.args)
      .join(' ');
    expect(env).toMatch(/\bUV_PYTHON_DOWNLOADS=automatic\b/);
    // The shipped 3.12 goes to a world-readable root-owned directory, but the variable is not
    // left set: a run-time download into that shared directory fails (or, if it were writable,
    // would let the agent swap the gate's interpreter). Each user's uv downloads into its home.
    expect(env).not.toMatch(/UV_PYTHON_INSTALL_DIR/);
    const runs = final.filter((i) => i.op === 'RUN').map((i) => i.args);
    expect(runs.join('\n')).toMatch(/python3-venv/);
    expect(runs.join('\n')).toMatch(
      /UV_PYTHON_INSTALL_DIR=\/opt\/uv\/python uv python install --no-bin 3\.12\.\d+/,
    );
    expect(runs.join('\n')).toMatch(/ln -s[^\n]*\/usr\/local\/bin\/python3\.12/);
    // uv is copied from a stage that checked its checksum.
    const text = read(PRESET_FILES.python);
    expect(text).toMatch(/uv-\$\{?\w+\}?-unknown-linux-gnu\.tar\.gz/);
    expect(text).toMatch(/sha256sum -c/);
  });

  test('the go preset copies Go from a digest-pinned image; jvm a JDK and a checked Maven', () => {
    const go = read(PRESET_FILES.go);
    expect(go).toMatch(/^FROM golang:[\w.-]+@sha256:[0-9a-f]{64} AS go$/m);
    // The shipped toolchain only: go never downloads another one (that would need an egress host).
    const goEnv = finalStage(instructions(go))
      .filter((i) => i.op === 'ENV')
      .map((i) => i.args)
      .join(' ');
    expect(goEnv).toMatch(/\bGOTOOLCHAIN=local\b/);
    expect(go).toMatch(/COPY --from=go \/usr\/local\/go \/usr\/local\/go/);
    expect(go).toMatch(/ENV [^\n]*PATH=\/usr\/local\/go\/bin:/);
    const jvm = read(PRESET_FILES.jvm);
    expect(jvm).toMatch(/^FROM eclipse-temurin:21[\w.-]*@sha256:[0-9a-f]{64} AS jdk$/m);
    expect(jvm).toMatch(/COPY --from=jdk \/opt\/java\/openjdk \/opt\/java\/openjdk/);
    expect(jvm).toMatch(/apache-maven-[\d.]+-bin\.tar\.gz/);
    expect(jvm).toMatch(/sha512sum -c/);
    expect(jvm).toMatch(/JAVA_HOME=\/opt\/java\/openjdk/);
  });

  test('the image e2e builds every preset and runs its toolchain as the agent and gate users', () => {
    const e2e = read('images/trooper/e2e/presets.sh');
    for (const [preset, file] of Object.entries(PRESET_FILES))
      expect(e2e, preset).toMatch(
        new RegExp(`-t jumpmaster-trooper-${preset}:dev -f ${file.replace(/\//g, '\\/')}`),
      );
    expect(e2e).toMatch(/--build-arg BASE=jumpmaster-trooper:dev/);
    for (const probe of [
      'python3 --version && python3.12 --version && uv --version',
      'uv python find 3.12',
      'python3.12 -V',
      'go version',
      'java -version && mvn -v',
    ])
      expect(e2e).toContain(probe);
    // The agent can't write any toolchain directory the gate runs from.
    for (const dir of ['/opt/uv', '/usr/local/go', '/opt/java/openjdk', '/opt/maven'])
      expect(e2e).toContain(dir);
    expect(e2e).toMatch(/-writable/);
    // The agent user runs the probes directly, and the gate user runs them as a drop's gate.
    expect(e2e).toMatch(/--user 10001:10001/);
    expect(e2e).toMatch(/gates: \[\{ name: "toolchain", run/);
    // The node preset: a zone image with a global npm pnpm builds, and that pnpm wins for both
    // users, while Corepack still serves a repository's `packageManager`.
    expect(e2e).toMatch(
      /-t jumpmaster-trooper-globalpnpm:dev -f images\/trooper\/e2e\/global-pnpm\.Dockerfile/,
    );
    for (const probe of ['pnpm@10.18.3+sha512.', 'yarn@1.22.22+sha512.', '/opt/corepack/bin/'])
      expect(e2e).toContain(probe);
    expect(e2e).toMatch(/'node as agent'/);
    expect(e2e).toMatch(/'node as gate'/);
    expect(e2e).toMatch(/'global pnpm as agent'/);
    expect(e2e).toMatch(/'global pnpm as gate'/);
    // Login shells (which reset PATH from /etc/profile) still find every preset's toolchain.
    expect(e2e).toContain('"$1 in a login shell"');
    for (const [preset, image] of [
      ['python', 'python'],
      ['go', 'go'],
      ['jvm', 'jvm'],
      ['example pnpm', 'example-pnpm'],
    ]) {
      expect(e2e).toMatch(new RegExp(`jumpmaster-trooper-${image}:dev -lc `));
      expect(e2e).toContain(`in_login '${preset}' `);
    }
  });
});

describe("Sigstore's pinned trusted root (issue #167)", () => {
  const FILE = 'images/sigstore/trusted_root.json';
  const COPY = `${FILE} /app/sigstore/trusted_root.json`;

  test('the committed file is a Sigstore trusted root', () => {
    const root = JSON.parse(read(FILE)) as { mediaType?: string; tlogs?: unknown[] };
    expect(root.mediaType).toMatch(/^application\/vnd\.dev\.sigstore\.trustedroot/);
    expect(root.tlogs?.length).toBeGreaterThan(0);
  });

  test('the stick and server images copy exactly that file to /app/sigstore/trusted_root.json, read-only', () => {
    for (const image of ['images/stick/Dockerfile', 'images/server/Dockerfile']) {
      const final = finalStage(instructions(read(image)));
      expect(
        final.some((i) => i.op === 'COPY' && i.args === COPY),
        image,
      ).toBe(true);
      expect(
        final.some(
          (i) => i.op === 'RUN' && i.args.includes('chmod 0444 /app/sigstore/trusted_root.json'),
        ),
        image,
      ).toBe(true);
    }
    // The stick verifies against that path, and the server serves the installer from it.
    expect(read('apps/stick/src/verify.ts')).toContain(
      "TRUSTED_ROOT_PATH = '/app/sigstore/trusted_root.json'",
    );
    expect(read('apps/server/src/install/routes.ts')).toContain(
      "TRUSTED_ROOT_FILE = '/app/sigstore/trusted_root.json'",
    );
  });
});

describe('image verification in the stick image', () => {
  test('the stick image ships cosign at the pinned version, checked with sha256sum -c, and sets the signed policy', () => {
    const text = read('images/stick/Dockerfile');
    const version = /export const COSIGN_VERSION = '(v[\d.]+)'/.exec(
      read('apps/stick/src/verify.ts'),
    )?.[1];
    expect(version).toBeDefined();
    // From Sigstore's own image, pinned by digest, as a named stage.
    expect(text).toMatch(
      new RegExp(
        `^FROM ghcr\\.io/sigstore/cosign/cosign:${version?.replace(/\./g, '\\.')}@sha256:[0-9a-f]{64} AS cosign$`,
        'm',
      ),
    );
    const final = finalStage(instructions(text));
    expect(
      final.some(
        (i) => i.op === 'COPY' && i.args === '--from=cosign /ko-app/cosign /usr/local/bin/cosign',
      ),
    ).toBe(true);
    const runs = final
      .filter((i) => i.op === 'RUN')
      .map((i) => i.args)
      .join('\n');
    // Each platform's binary is checked against its own SHA-256, and the version is asserted.
    expect(runs).toMatch(/amd64\) sum=[0-9a-f]{64}/);
    expect(runs).toMatch(/arm64\) sum=[0-9a-f]{64}/);
    expect(runs).toMatch(/sha256sum -c -/);
    // cosign checks TLS against the system store, which the slim base lacks.
    expect(runs).toMatch(/apt-get install -y --no-install-recommends ca-certificates/);
    expect(runs).toContain(`gitVersion !== '${version}'`);
    const env = final
      .filter((i) => i.op === 'ENV')
      .map((i) => i.args)
      .join(' ');
    expect(env).toMatch(/\bJM_IMAGE_POLICY=signed\b/);
    expect(env).toMatch(/\bJM_EGRESS_IMAGE=\$\{EGRESS_IMAGE\}/);
    expect(final.some((i) => i.op === 'ARG' && i.args === 'EGRESS_IMAGE')).toBe(true);
    expect(env).toMatch(/\bJM_TROOPER_IMAGE=\$\{TROOPER_IMAGE\}/);
    expect(final.some((i) => i.op === 'ARG' && i.args === 'TROOPER_IMAGE')).toBe(true);
    // The setuid sweep runs after cosign is in place.
    const sweep = final.findIndex((i) => i.op === 'RUN' && SETUID_SWEEP.test(i.args));
    const copy = final.findIndex(
      (i) => i.op === 'COPY' && i.args.includes('/usr/local/bin/cosign'),
    );
    expect(sweep).toBeGreaterThan(copy);
  });

  test('images.yml builds the stick with a trusted signer, and runs the verification e2e', () => {
    const text = read('.github/workflows/images.yml');
    expect(text).toMatch(
      /--build-arg RELEASE_REPOSITORY="\$RELEASE_REPOSITORY"[^\n]*-t jumpmaster-stick:dev/,
    );
    expect(text).toContain('images/trooper/e2e/verify.sh');
    const e2e = read('images/trooper/e2e/verify.sh');
    // An unsigned local image is refused under signed, and the same image runs once pinned.
    expect(e2e).toContain('verify-drop.mjs');
    const drop = read('images/trooper/e2e/verify-drop.mjs');
    for (const s of ['image not verified', "via: 'pinned'", 'image-verify-v1', 'a tag reference'])
      expect(drop, s).toContain(s);
  });

  test('verify.sh builds the stick with a release version, so cosign is reached (#270)', () => {
    // Without a version the floor refuses every signed image before cosign runs, and the e2e's
    // cosign refusals would never be exercised.
    const e2e = read('images/trooper/e2e/verify.sh');
    expect(e2e).toMatch(
      /--build-arg RELEASE_REPOSITORY="\$REPO" --build-arg RELEASE_VERSION="\$[A-Z_]+"[^\n]*-t jumpmaster-stick:dev/,
    );
    const drop = read('images/trooper/e2e/verify-drop.mjs');
    // The release version is baked in, and a stick without one refuses a signed image.
    expect(drop).toContain('release?.version === env.E2E_RELEASE_VERSION');
    expect(drop).toContain('this stick has no release version');
  });
});

test('every e2e script records the engine architecture it ran on', () => {
  for (const f of [
    'images/smoke.sh',
    'images/trooper/e2e/run.sh',
    'images/trooper/e2e/egress.sh',
    'images/trooper/e2e/verify.sh',
    'images/trooper/e2e/presets.sh',
    'images/trooper/e2e/push.sh',
    'images/trooper/e2e/clone.sh',
  ])
    expect(read(f), f).toContain('{{.Server.Os}}/{{.Server.Arch}}');
});

describe('release metadata in the images', () => {
  test('the server image bakes images.lock.json from IMAGES_LOCK only when given, and checks it', () => {
    const final = finalStage(instructions(read('images/server/Dockerfile')));
    // No default: a build without the argument has no lock, and a preset zone then needs
    // JM_DEV_IMAGES=1 or an explicit image.
    expect(final.some((i) => i.op === 'ARG' && i.args === 'IMAGES_LOCK')).toBe(true);
    const write = final.find((i) => i.op === 'RUN' && i.args.includes('/app/images.lock.json'));
    expect(write?.args).toMatch(/if \[ -n "\$IMAGES_LOCK" \]/);
    // The build parses it with the server's own loader, so a malformed lock fails the build.
    expect(write?.args).toMatch(/loadImageLock\('\/app\/images\.lock\.json'\)/);
    expect(read('apps/server/src/presets.ts')).toContain(
      "export const IMAGE_LOCK_PATH = '/app/images.lock.json'",
    );
  });

  test('the server image exports its release version (JM_RELEASE_VERSION) from a build argument', () => {
    const final = finalStage(instructions(read('images/server/Dockerfile')));
    expect(final.some((i) => i.op === 'ARG' && i.args === 'RELEASE_VERSION')).toBe(true);
    const env = final
      .filter((i) => i.op === 'ENV')
      .map((i) => i.args)
      .join(' ');
    expect(env).toMatch(/JM_RELEASE_VERSION=\$\{RELEASE_VERSION\}/);
  });

  test('the stick image records its release version and repository from build arguments', () => {
    const final = finalStage(instructions(read('images/stick/Dockerfile')));
    for (const arg of ['RELEASE_VERSION', 'RELEASE_REPOSITORY'])
      expect(
        final.some((i) => i.op === 'ARG' && i.args === arg),
        arg,
      ).toBe(true);
    const write = final.find((i) => i.op === 'RUN' && i.args.includes('/app/release.json'));
    expect(write?.args).toContain('RELEASE_VERSION');
    expect(write?.args).toContain('RELEASE_REPOSITORY');
  });

  test('each preset ARG BASE default is the published trooper digest, or the marked placeholder before the first release', () => {
    const published = JSON.parse(read('images/published.json')) as {
      version: string | null;
      registry: string | null;
      images: Record<string, string>;
    };
    const trooper = published.images['jumpmaster-trooper'];
    // The server's Node base, whatever its tag: the comparison below then names both sides.
    const nodeBase = /^FROM (node:\S+@sha256:[0-9a-f]{64})/m.exec(
      read('images/server/Dockerfile'),
    )?.[1];
    expect(nodeBase, 'images/server/Dockerfile has a digest-pinned node FROM').toBeDefined();
    for (const file of Object.values(PRESET_FILES)) {
      const text = read(file);
      const base = /^ARG BASE=(\S+)$/m.exec(text)?.[1];
      if (trooper) {
        expect(published.registry, 'images/published.json names its registry').toMatch(
          /^ghcr\.io\//,
        );
        expect(base, file).toBe(`${published.registry}/jumpmaster-trooper@${trooper}`);
      } else {
        // Nothing published yet: the plain Node image, which the build's own check refuses.
        // Dependabot rewrites FROM lines but not ARG defaults, so a Node digest bump has to
        // carry this line by hand.
        expect(published.version).toBeNull();
        expect(base, `${file} (ARG BASE, which Dependabot does not rewrite)`).toBe(nodeBase);
        expect(text, file).toContain('images/published.json');
      }
    }
  });
});

test('every Node base in the images is one pinned image, on the Node major CI tests with', () => {
  // CI runs the suite on one Node major; the images must ship that same runtime. A newer major
  // is a deliberate migration (Node 25 dropped Corepack, which the trooper's pnpm/yarn use).
  const ciNode = (load(read('.github/workflows/ci.yml')) as Workflow).jobs;
  const majors = Object.values(ciNode).flatMap((j) =>
    j.steps
      .filter((s) => s.uses?.startsWith('actions/setup-node@'))
      .map((s) => s.with?.['node-version']),
  );
  expect(majors.length).toBeGreaterThan(0);
  const major = String(majors[0]);
  const refs = new Map<string, string>();
  for (const file of [...SHIPPED, ...Object.values(PRESET_FILES)])
    for (const m of read(file).matchAll(/^(?:FROM|ARG BASE=)\s*(node:\S+)/gm))
      refs.set(`${file}: ${m[0]}`, m[1] ?? '');
  expect(refs.size).toBeGreaterThan(0);
  const distinct = new Set(refs.values());
  expect([...distinct], [...refs.keys()].join('\n')).toHaveLength(1);
  expect([...distinct][0]).toMatch(new RegExp(`^node:${major}-bookworm-slim@sha256:[0-9a-f]{64}$`));
});

// Images whose major is a support line the project chose: Node (the major CI tests with) and the
// jvm preset's Temurin JDK (an LTS). A new major is a deliberate migration, not a bump; Dependabot
// still brings digest, minor and patch updates. golang has no such line (its major is always 1,
// and the go preset tracks current releases), and the python preset has no base image.
for (const image of ['node', 'eclipse-temurin'])
  test(`dependabot keeps ${image} on its major: no major-version updates`, () => {
    type Ignore = { 'dependency-name': string; 'update-types'?: string[] };
    type Update = { 'package-ecosystem': string; ignore?: Ignore[] };
    const updates = (load(read('.github/dependabot.yml')) as { updates: Update[] }).updates;
    const docker = updates.find((u) => u['package-ecosystem'] === 'docker');
    const rule = docker?.ignore?.find((i) => i['dependency-name'] === image);
    expect(rule?.['update-types'] ?? []).toContain('version-update:semver-major');
  });

test('dependabot watches the preset Dockerfiles and the Claude CLI lockfile', () => {
  type Update = { 'package-ecosystem': string; directory?: string; directories?: string[] };
  const updates = (load(read('.github/dependabot.yml')) as { updates: Update[] }).updates;
  const dirs = (eco: string) =>
    updates
      .filter((u) => u['package-ecosystem'] === eco)
      .flatMap((u) => [...(u.directories ?? []), ...(u.directory ? [u.directory] : [])]);
  expect(dirs('docker')).toContain('/images/trooper/presets/*');
  expect(dirs('npm')).toContain('/images/trooper/claude');
});

type Workflow = {
  on: Record<string, unknown>;
  permissions?: Record<string, string>;
  jobs: Record<
    string,
    {
      'runs-on': string;
      'timeout-minutes'?: number;
      steps: { uses?: string; run?: string; with?: Record<string, unknown> }[];
    }
  >;
};

describe('images.yml', () => {
  type FullJob = Workflow['jobs'][string] & {
    services?: Record<string, { image?: string }>;
    permissions?: unknown;
    steps: {
      id?: string;
      uses?: string;
      run?: string;
      env?: Record<string, string>;
      with?: Record<string, unknown>;
    }[];
  };
  const job = (name: string) =>
    (load(read('.github/workflows/images.yml')) as { jobs: Record<string, FullJob> }).jobs[name];

  test('a PR job runs the real release-index.sh on two real per-arch builds, without emulation or GHCR', () => {
    const j = job('release-index') as FullJob;
    expect(j).toBeDefined();
    expect(j['runs-on']).toBe('ubuntu-24.04');
    // A job-local registry, pinned; no login, no write token.
    expect(j.services?.registry?.image).toMatch(/^registry:[\d.]+@sha256:[0-9a-f]{64}$/);
    const text = JSON.stringify(j);
    expect(text).not.toMatch(/docker login|login-action|ghcr\.io|id-token|qemu|binfmt/i);
    // FROM scratch with COPY only: nothing of the other arch executes, so no emulation is needed.
    const runs = j.steps.map((s) => s.run ?? '').join('\n');
    expect(runs).toMatch(/FROM scratch/);
    expect(runs).not.toMatch(/^RUN /m);
    const builds = j.steps.filter((s) => s.uses?.startsWith('docker/build-push-action@'));
    expect(builds.map((b) => b.with?.platforms).sort()).toEqual(['linux/amd64', 'linux/arm64']);
    for (const b of builds) {
      expect(b.with?.provenance).toBe('mode=max');
      expect(b.with?.sbom).toBe(true);
      expect(String(b.with?.outputs)).toMatch(
        /^type=image,name=localhost:5000\/ci\/jumpmaster-ci,push-by-digest=true,name-canonical=true,push=true$/,
      );
    }
    // The real script, as a release runs it, then the result checked as a four-manifest index.
    const index = j.steps.find((s) => s.run?.includes('scripts/release-index.sh'));
    expect(index?.env?.RELEASE).toBe('true');
    expect(runs).toMatch(/imagetools inspect "localhost:5000\/ci\/jumpmaster-ci@\$digest" --raw/);
    expect(runs).toContain('linux/amd64,linux/arm64,unknown/unknown,unknown/unknown');
  });

  test('a PR job builds the trooper and the stick natively on arm64 and runs verify.sh and run.sh there', () => {
    const j = job('arm64') as FullJob;
    expect(j).toBeDefined();
    expect(j['runs-on']).toBe('ubuntu-24.04-arm');
    const runs = j.steps.map((s) => s.run ?? '').join('\n');
    expect(runs).toMatch(/images\/trooper\/e2e\/verify\.sh/);
    expect(runs).toMatch(/images\/trooper\/e2e\/run\.sh/);
    expect(runs).toMatch(/docker version/);
    expect(JSON.stringify(j)).not.toMatch(/docker login|login-action|id-token|qemu|binfmt/i);
  });

  const workflow = () => load(read('.github/workflows/images.yml')) as Workflow;

  test('runs on pull requests and main, read-only', () => {
    const w = workflow();
    expect(Object.keys(w.on).sort()).toEqual(['pull_request', 'push']);
    expect(w.on.push).toEqual({ branches: ['main'] });
    expect(w.permissions).toEqual({ contents: 'read' });
  });

  test('images.yml runs the trooper e2e and records docker version', () => {
    const jobs = Object.values(workflow().jobs);
    expect(jobs.every((j) => /^ubuntu-/.test(j['runs-on']))).toBe(true);
    const runs = jobs.flatMap((j) => j.steps.map((s) => s.run ?? ''));
    const summary = runs.find((r) => /docker version/.test(r));
    expect(summary).toMatch(/GITHUB_STEP_SUMMARY/);
    expect(runs.some((r) => /images\/trooper\/e2e\/run\.sh/.test(r))).toBe(true);
    expect(runs.some((r) => /images\/smoke\.sh/.test(r))).toBe(true);
  });

  test('images.yml runs the egress e2e after building the egress image, in the job that records the Engine', () => {
    const jobs = Object.values(workflow().jobs);
    const job = jobs.find((j) =>
      j.steps.some((s) => /images\/trooper\/e2e\/egress\.sh/.test(s.run ?? '')),
    );
    expect(job).toBeDefined();
    const runs = job?.steps.map((s) => s.run ?? '') ?? [];
    expect(runs.find((r) => /docker version/.test(r))).toMatch(/GITHUB_STEP_SUMMARY/);
    const build = runs.findIndex((r) =>
      /-t jumpmaster-egress:dev -f images\/egress\/Dockerfile/.test(r),
    );
    const e2e = runs.findIndex((r) => /egress\.sh/.test(r));
    expect(build).toBeGreaterThanOrEqual(0);
    expect(build).toBeLessThan(e2e);
    // The e2e builds the proxy locally (pulling by digest arrives with image verification).
    expect(read('images/trooper/e2e/egress.sh')).toMatch(
      /-t jumpmaster-egress:dev -f images\/egress\/Dockerfile/,
    );
  });

  test('images.yml runs the preset e2e in its own job, recording the Engine there too', () => {
    const jobs = Object.values(workflow().jobs);
    const job = jobs.find((j) =>
      j.steps.some((s) => /images\/trooper\/e2e\/presets\.sh/.test(s.run ?? '')),
    );
    expect(job).toBeDefined();
    const runs = job?.steps.map((s) => s.run ?? '') ?? [];
    expect(runs.find((r) => /docker version/.test(r))).toMatch(/GITHUB_STEP_SUMMARY/);
  });

  test('builds each shipped image by name and never pushes or logs in', () => {
    const text = read('.github/workflows/images.yml');
    const buildsIn = (j: Workflow['jobs'][string]) =>
      j.steps
        .map((s) => s.run ?? '')
        .flatMap((run) => run.split('\n'))
        .filter((line) => /^\s*docker build /.test(line));
    // Each job that builds the :dev images (`images`, and `compose` beside it) builds every
    // shipped image exactly once, the same way.
    const building = Object.entries(workflow().jobs).filter(([, j]) => buildsIn(j).length > 0);
    expect(building.map(([name]) => name).sort()).toEqual(['compose', 'images']);
    for (const [name, j] of building) {
      const builds = buildsIn(j);
      for (const file of SHIPPED) {
        const image = file.split('/')[1] as string;
        const build = builds.find((line) => line.includes(` -f ${file} `));
        expect(build, `${name}: ${file}`).toMatch(
          new RegExp(` -t jumpmaster-${image}:dev -f ${file} \\.$`),
        );
        expect(build, `${name}: ${file}`).toMatch(/--build-arg SOURCE_URL="\$SOURCE_URL"/);
      }
      expect(builds, name).toHaveLength(SHIPPED.length);
    }
    expect(text).not.toMatch(/--push|docker push|docker login|login-action|packages: write/);
  });

  test('the compose install smoke runs once, in its own job, after that job builds the images', () => {
    const jobs = workflow().jobs;
    const withSmoke = Object.entries(jobs).filter(([, j]) =>
      j.steps.some((s) => /deploy\/smoke\.sh/.test(s.run ?? '')),
    );
    expect(withSmoke.map(([name]) => name)).toEqual(['compose']);
    const runs = (jobs.compose as Workflow['jobs'][string]).steps.map((s) => s.run ?? '');
    const build = runs.findIndex((r) => /-t jumpmaster-server:dev/.test(r));
    const smoke = runs.findIndex((r) => /deploy\/smoke\.sh/.test(r));
    expect(build).toBeGreaterThanOrEqual(0);
    expect(build).toBeLessThan(smoke);
    expect(runs.find((r) => /docker version/.test(r))).toMatch(/GITHUB_STEP_SUMMARY/);
  });

  test('checkout keeps no credentials and every job has a timeout', () => {
    for (const job of Object.values(workflow().jobs)) {
      expect(job['timeout-minutes']).toBeGreaterThan(0);
      expect(job['timeout-minutes']).toBeLessThanOrEqual(45);
      for (const step of job.steps.filter((s) => s.uses?.startsWith('actions/checkout@')))
        expect(step.with?.['persist-credentials']).toBe(false);
    }
  });
});

// `ctl briefings` prints readable text since #226 (no `200 {json}` line): on a fresh server it
// says nothing is waiting, and a wrong token still answers `401 …`. The smoke scripts expect that.
test('the smoke scripts expect the text form of ctl briefings', () => {
  for (const f of ['images/smoke.sh', 'deploy/smoke.sh']) {
    const text = read(f);
    expect(text, f).not.toMatch(/ctl briefings answered/);
    expect(text, f).toContain("'nothing is waiting on you'");
  }
});
