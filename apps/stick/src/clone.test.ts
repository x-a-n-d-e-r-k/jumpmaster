import {
  CLONE_MAX_BYTES_ENV,
  type CloneGrant,
  CloneGrantSchema,
  ClonePayloadSchema,
  type ClonePlan,
  type CloneResult,
  cloneTooLarge,
  gitlabBasicAuth,
  gitlabBasicAuthAs,
  READY_LINE,
} from '@jumpmaster/protocol';
import { describe, expect, test } from 'vitest';
import type { CloneClient, CloneGrantReply, ClonePlanReply } from './client.js';
import { type CloneDeps, cloneContainer, cloneNetwork, privateHint, runClone } from './clone.js';
import type { ContainerDriver, ContainerHandle, DropNet } from './driver.js';
import { sweepDropNetworks } from './runner.js';

const TROOPER = 'jumpmaster-trooper@sha256:own';
const VOLUME = 'jm-mirror-d1-3-0123abcd';
const TOKEN = 'planted-clone-token-0123456789';
const FORGE = {
  kind: 'gitlab',
  host: 'gitlab.example.com',
  project: 'group/proj',
} as unknown as CloneGrant['forge'];
const GRANT: CloneGrant = { token: TOKEN, forge: FORGE, secrets: ['other-secret-value'] };
const PLAN = { forge: FORGE, maxBytes: 1_000_000 } as ClonePlan;
const EGRESS_PLAN = {
  ...PLAN,
  egress: { mode: 'enforce', allow: ['gitlab.example.com'] },
  limits: { memoryMb: 512 },
} as unknown as ClonePlan;
const NET: DropNet = {
  name: 'jm-clone-d1-3',
  subnet: '172.30.0.32/28',
  gateway: '172.30.0.33',
  proxy: '172.30.0.34',
  trooper: '172.30.0.35',
  dns: '172.30.0.36',
  ipRange: '172.30.0.40/29',
};
const resultLine = (r: CloneResult) => `JM_RESULT ${JSON.stringify(r)}`;
const CLONED = resultLine({ status: 'cloned', bytes: 4242 });

/** The clone container's script: lines before the grant, and (when it waits) after it. */
type Script = { before: string[]; after?: string[]; hang?: boolean; stderr?: string };

function fakeDriver(
  script: Script,
  o: {
    networks?: { name: string; labels: Record<string, string> }[];
    /** Lines the proxy logs once it is stopped: only a drain reads them. */
    proxyLines?: string[];
    /** The proxy's log stream fails once its lines are read. */
    proxyFail?: boolean;
  } = {},
) {
  const order: string[] = [];
  const starts: Parameters<ContainerDriver['start']>[0][] = [];
  const writes: string[] = [];
  const d = {
    order,
    starts,
    writes,
    stdinEnded: false,
    networks: o.networks ?? [],
    /** Set by `active` probes taken while the container runs. */
    activeDuringRun: undefined as boolean | undefined,
    probe: undefined as (() => void) | undefined,
    driver: {
      async start(opts) {
        starts.push(opts);
        order.push(`start ${opts.name}`);
        d.probe?.();
        let release: () => void = () => {};
        const stopped = new Promise<void>((r) => {
          release = r;
        });
        let granted: () => void = () => {};
        const grantIn = new Promise<void>((r) => {
          granted = r;
        });
        let ended = false;
        const handle: ContainerHandle = {
          async *logs() {
            for (const l of script.before) yield l;
            if (script.after) {
              const go = await Promise.race([grantIn.then(() => true), stopped.then(() => false)]);
              if (!go) return;
              for (const l of script.after) yield l;
            }
            if (script.hang) await stopped;
          },
          async wait() {
            return { exitCode: 1 };
          },
          stderrTail: () => script.stderr ?? '',
          async stop() {
            order.push('stop');
            release();
          },
          async kill() {
            order.push('kill');
            release();
          },
          async writeLine(line) {
            if (ended) throw new Error('stdin has ended');
            order.push('write');
            writes.push(line);
            granted();
          },
          endStdin() {
            ended = true;
            d.stdinEnded = true;
          },
        };
        return handle;
      },
      async removeAndWait(name) {
        order.push(`removeAndWait ${name}`);
      },
      async removeVolume(name) {
        order.push(`removeVolume ${name}`);
      },
      async createDropNetwork(name, labels) {
        order.push(`network ${name} ${JSON.stringify(labels)}`);
        return { ...NET, name };
      },
      async createCloneNetwork(name, labels, pool) {
        order.push(`clone-network ${name} ${JSON.stringify(labels)} ${pool}`);
        return name;
      },
      async startEgressProxy(p) {
        order.push(
          `proxy ${p.env.JM_EGRESS_ALLOW}${p.env.JM_EGRESS_PRIVATE === undefined ? '' : ` private=${p.env.JM_EGRESS_PRIVATE}`}`,
        );
        let done: () => void = () => {};
        const end = new Promise<void>((r) => {
          done = r;
        });
        return {
          async *logs() {
            yield '{"ready":true}';
            await end;
            order.push('proxy drained');
            for (const l of o.proxyLines ?? []) yield l;
            if (o.proxyFail) throw new Error('log stream broke');
          },
          async stop() {
            order.push('proxy stop');
            done();
          },
        };
      },
      async removeServices(network) {
        order.push(`teardown ${network}`);
      },
      async listNetworksByLabel() {
        return d.networks;
      },
    } as Partial<ContainerDriver> as ContainerDriver,
  };
  return d;
}

function fakeClient(o: { plan?: ClonePlanReply; grant?: CloneGrantReply; planError?: Error } = {}) {
  const c = {
    order: [] as string[],
    async clonePlan() {
      c.order.push('plan');
      if (o.planError) throw o.planError;
      return o.plan ?? PLAN;
    },
    async cloneGrant() {
      c.order.push('grant');
      return o.grant ?? { grant: GRANT };
    },
  } satisfies CloneClient & Record<string, unknown>;
  return c;
}

function setup(
  script: Script,
  o: Parameters<typeof fakeClient>[0] & {
    deps?: Partial<CloneDeps>;
    proxyLines?: string[];
    proxyFail?: boolean;
  } = {},
) {
  const d = fakeDriver(script, {
    ...(o.proxyLines ? { proxyLines: o.proxyLines } : {}),
    ...(o.proxyFail ? { proxyFail: true } : {}),
  });
  const client = fakeClient(o);
  const logs: string[] = [];
  const active = new Set<string>();
  const deps: CloneDeps = {
    client,
    driver: d.driver,
    stickId: 's1',
    image: TROOPER,
    egressImage: 'egress:1',
    subnetPool: '172.30.0.0/16',
    ceiling: null,
    active,
    log: (l: string) => logs.push(l),
    ...o.deps,
  };
  const run = () => runClone({ dropId: 'd1', epoch: 3, volume: VOLUME }, deps);
  return { d, client, logs, active, deps, run };
}

const LABELS = { 'jumpmaster.drop': 'd1', 'jumpmaster.epoch': '3', 'jumpmaster.stick': 's1' };

describe('runClone', () => {
  test('names', () => {
    expect(cloneNetwork('d1', 3)).toBe('jm-clone-d1-3');
    expect(cloneContainer('d1', 3)).toBe('jumpmaster-clone-d1-3');
  });

  test('the happy path with egress: own network and proxy, the grant after ready, the volume kept', async () => {
    const s = setup({ before: ['noise', READY_LINE], after: [CLONED] }, { plan: EGRESS_PLAN });
    s.d.probe = () => {
      s.d.activeDuringRun = s.active.has('jm-clone-d1-3');
    };
    expect(await s.run()).toEqual({ ok: true, bytes: 4242 });

    expect(s.d.order[0]).toBe(`network jm-clone-d1-3 ${JSON.stringify(LABELS)}`);
    expect(s.d.order).toContain('proxy gitlab.example.com');
    const started = s.d.starts[0];
    expect(started?.image).toBe(TROOPER);
    expect(started?.clone).toBe(true);
    expect(started?.mirror).toEqual({ volume: VOLUME, target: '/jm/mirror' });
    expect(started?.mount).toBeUndefined();
    expect(started?.holdStdin).toBe(true);
    expect(started?.name).toBe('jumpmaster-clone-d1-3');
    expect(started?.labels).toEqual(LABELS);
    expect(started?.network).toBe('jm-clone-d1-3');
    expect(started?.egress?.name).toBe('jm-clone-d1-3');
    expect(started?.limits).toEqual({ memoryMb: 512 });
    const payload = ClonePayloadSchema.parse(JSON.parse(started?.payload ?? ''));
    expect(payload).toEqual({ protocol: 1, role: 'clone', dropId: 'd1', epoch: 3, egress: true });
    expect(started?.payload).not.toContain(TOKEN);

    expect(s.client.order).toEqual(['plan', 'grant']);
    expect(s.d.writes).toEqual([JSON.stringify(GRANT)]);
    expect(s.d.stdinEnded).toBe(true);

    expect(s.d.activeDuringRun).toBe(true);
    expect(s.active.has('jm-clone-d1-3')).toBe(false);
    const at = (p: string) => s.d.order.findIndex((l) => l.startsWith(p));
    expect(at('removeAndWait jumpmaster-clone-d1-3')).toBeGreaterThan(at('write'));
    expect(at('proxy stop')).toBeGreaterThan(at('removeAndWait'));
    expect(at('teardown jm-clone-d1-3')).toBeGreaterThan(at('proxy stop'));
    expect(s.d.order).not.toContain(`removeVolume ${VOLUME}`);
  });

  test('a plan whose egress lists a private host starts a proxy with JM_EGRESS_PRIVATE', async () => {
    const plan = {
      ...EGRESS_PLAN,
      egress: {
        mode: 'enforce' as const,
        allow: ['gitlab.example.com'],
        private: ['gitlab.example.com'],
      },
    };
    const s = setup({ before: [READY_LINE], after: [CLONED] }, { plan });
    expect(await s.run()).toEqual({ ok: true, bytes: 4242 });
    expect(s.d.order).toContain('proxy gitlab.example.com private=gitlab.example.com');
  });

  test('without egress: its own clone network with a route out, no proxy, no egress in the payload', async () => {
    const s = setup({ before: [READY_LINE], after: [CLONED] });
    s.d.probe = () => {
      s.d.activeDuringRun = s.active.has('jm-clone-d1-3');
    };
    expect(await s.run()).toEqual({ ok: true, bytes: 4242 });
    const at = (p: string) => s.d.order.findIndex((l) => l.startsWith(p));
    expect(s.d.order[0]).toBe(
      `clone-network jm-clone-d1-3 ${JSON.stringify(LABELS)} 172.30.0.0/16`,
    );
    expect(at('clone-network')).toBeLessThan(at('start jumpmaster-clone-d1-3'));
    expect(s.d.order.some((l) => l.startsWith('network ') || l.startsWith('proxy'))).toBe(false);
    expect(s.d.starts).toHaveLength(1);
    expect(s.d.starts[0]?.network).toBe('jm-clone-d1-3');
    expect(s.d.starts[0]?.egress).toBeUndefined();
    const payload = ClonePayloadSchema.parse(JSON.parse(s.d.starts[0]?.payload ?? ''));
    expect(payload).not.toHaveProperty('egress');
    expect(s.d.activeDuringRun).toBe(true);
    expect(at('teardown jm-clone-d1-3')).toBeGreaterThan(at('removeAndWait jumpmaster-clone-d1-3'));
    expect(s.active.size).toBe(0);
  });

  describe('without egress, the clone network goes on every failing outcome', () => {
    const expectGone = (s: ReturnType<typeof setup>) => {
      expect(s.d.order.some((l) => l.startsWith('clone-network jm-clone-d1-3'))).toBe(true);
      expect(s.d.order).toContain('teardown jm-clone-d1-3');
      const at = (p: string) => s.d.order.findIndex((l) => l.startsWith(p));
      expect(at('teardown jm-clone-d1-3')).toBeGreaterThan(at('removeAndWait'));
      expect(s.active.size).toBe(0);
    };

    test('a refused grant', async () => {
      const s = setup(
        { before: [READY_LINE], after: [CLONED] },
        { grant: { refused: 'kill switch on', retryable: false } },
      );
      expect(await s.run()).toMatchObject({ ok: false });
      expectGone(s);
    });

    test('halted mid-clone', async () => {
      let halted = false;
      const s = setup(
        { before: [READY_LINE], after: [], hang: true },
        { deps: { halted: () => halted, haltPollMs: 5 } },
      );
      const p = s.run();
      setTimeout(() => {
        halted = true;
      }, 20);
      expect(await p).toMatchObject({ ok: false, reason: 'halted' });
      expectGone(s);
    });

    test('the timeout', async () => {
      const s = setup({ before: [READY_LINE], after: [], hang: true }, { deps: { timeoutMs: 30 } });
      expect(await s.run()).toMatchObject({ ok: false, reason: 'clone timed out' });
      expectGone(s);
    });

    test('a failed result', async () => {
      const s = setup({
        before: [READY_LINE],
        after: [resultLine({ status: 'failed', reason: 'too big', retryable: false })],
      });
      expect(await s.run()).toEqual({ ok: false, reason: 'too big', retryable: false });
      expectGone(s);
    });

    test('the container not confirmed gone', async () => {
      const s = setup({ before: [READY_LINE], after: [CLONED] });
      s.d.driver.removeAndWait = async (name) => {
        s.d.order.push(`removeAndWait ${name}`);
        throw new Error('container not removed');
      };
      expect(await s.run()).toEqual({
        ok: false,
        reason: 'clone container not confirmed gone',
        retryable: true,
      });
      expectGone(s);
    });

    test('a failing network create starts nothing and leaves nothing active', async () => {
      const s = setup({ before: [READY_LINE], after: [CLONED] });
      s.d.driver.createCloneNetwork = async () => {
        throw new Error('no drop subnet after 8 conflicts');
      };
      expect(await s.run()).toMatchObject({ ok: false, retryable: true });
      expect(s.d.starts).toEqual([]);
      expect(s.active.size).toBe(0);
    });
  });

  test('a stale plan returns stale; nothing starts, no grant, the volume goes', async () => {
    const s = setup({ before: [READY_LINE], after: [CLONED] }, { plan: 'stale' });
    expect(await s.run()).toBe('stale');
    expect(s.d.starts).toEqual([]);
    expect(s.client.order).toEqual(['plan']);
    expect(s.d.order.some((l) => l.startsWith('network') || l.startsWith('clone-network'))).toBe(
      false,
    );
    expect(s.active.size).toBe(0);
    expect(s.d.order).toContain(`removeVolume ${VOLUME}`);
  });

  test('a refused plan fails with the refusal (redacted) and its retryable; nothing starts', async () => {
    const shaped = `ghp_${'a'.repeat(36)}`;
    const s = setup(
      { before: [READY_LINE], after: [CLONED] },
      { plan: { refused: `kill switch ${shaped}`, retryable: true } },
    );
    const r = await s.run();
    expect(r).toEqual({ ok: false, reason: 'kill switch [REDACTED]', retryable: true });
    expect(s.d.starts).toEqual([]);
    expect(s.client.order).toEqual(['plan']);
    expect(s.d.order.some((l) => l.startsWith('network') || l.startsWith('clone-network'))).toBe(
      false,
    );
    expect(s.active.size).toBe(0);
    expect(s.d.order).toContain(`removeVolume ${VOLUME}`);
  });

  test('the ceiling refuses an outside host: nothing is created and the reason names it', async () => {
    const s = setup(
      { before: [READY_LINE], after: [CLONED] },
      {
        plan: EGRESS_PLAN,
        deps: { ceiling: ['github.com'] },
      },
    );
    const r = await s.run();
    expect(r).toMatchObject({ ok: false });
    expect(r !== 'stale' && !r.ok && r.reason).toContain('gitlab.example.com');
    expect(s.d.starts).toEqual([]);
    expect(s.d.order.some((l) => l.startsWith('network') || l.startsWith('proxy'))).toBe(false);
    expect(s.client.order).toEqual(['plan']);
    expect(s.active.size).toBe(0);
  });

  test('no ready line within the ready timeout: stopped, no grant, the volume goes', async () => {
    const s = setup({ before: ['starting'], hang: true }, { deps: { readyTimeoutMs: 20 } });
    const r = await s.run();
    expect(r).toMatchObject({ ok: false });
    expect(s.client.order).toEqual(['plan']);
    expect(s.d.order).toContain('stop');
    expect(s.d.writes).toEqual([]);
    expect(s.d.order).toContain('removeAndWait jumpmaster-clone-d1-3');
    expect(s.d.order).toContain(`removeVolume ${VOLUME}`);
  });

  test.each([
    ['refused', { refused: 'kill switch on', retryable: false }],
    ['stale', { stale: true }],
  ] as const)(
    'a %s grant stops the container, writes nothing, and removes the volume',
    async (_n, grant) => {
      const s = setup({ before: [READY_LINE], after: [CLONED] }, { grant });
      const r = await s.run();
      if ('stale' in grant) expect(r).toBe('stale');
      else expect(r).toEqual({ ok: false, reason: 'kill switch on', retryable: false });
      expect(s.d.writes).toEqual([]);
      expect(s.d.order).toContain('stop');
      expect(s.d.order).toContain('removeAndWait jumpmaster-clone-d1-3');
      expect(s.d.order).toContain(`removeVolume ${VOLUME}`);
    },
  );

  test('a failed result fails with its reason and retryable', async () => {
    const s = setup({
      before: [READY_LINE],
      after: [resultLine({ status: 'failed', reason: 'too big', retryable: false })],
    });
    expect(await s.run()).toEqual({ ok: false, reason: 'too big', retryable: false });
    expect(s.d.order).toContain('removeAndWait jumpmaster-clone-d1-3');
    expect(s.d.order).toContain(`removeVolume ${VOLUME}`);
  });

  test('an exit without a result line fails', async () => {
    const s = setup({ before: [READY_LINE], after: ['JM_RESULT not json'] });
    const r = await s.run();
    expect(r).toMatchObject({ ok: false });
    expect(s.d.order).toContain('removeAndWait jumpmaster-clone-d1-3');
    expect(s.d.order).toContain(`removeVolume ${VOLUME}`);
  });

  test('the overall timeout kills the container at once', async () => {
    const s = setup({ before: [READY_LINE], after: [], hang: true }, { deps: { timeoutMs: 30 } });
    expect(await s.run()).toMatchObject({ ok: false, reason: 'clone timed out' });
    expect(s.d.order).toContain('kill');
    expect(s.d.order).toContain('removeAndWait jumpmaster-clone-d1-3');
    expect(s.d.order).toContain(`removeVolume ${VOLUME}`);
  });

  test('an abort kills the container at once', async () => {
    const ac = new AbortController();
    const s = setup(
      { before: [READY_LINE], after: [], hang: true },
      { deps: { signal: ac.signal } },
    );
    const p = s.run();
    setTimeout(() => ac.abort(), 20);
    expect(await p).toMatchObject({ ok: false, reason: 'halted' });
    expect(s.d.order).toContain('kill');
    expect(s.d.order).toContain('removeAndWait jumpmaster-clone-d1-3');
    expect(s.d.order).toContain(`removeVolume ${VOLUME}`);
  });

  test('a halt (kill switch) kills the container at once', async () => {
    let halted = false;
    const s = setup(
      { before: [READY_LINE], after: [], hang: true },
      { plan: EGRESS_PLAN, deps: { halted: () => halted, haltPollMs: 5 } },
    );
    const p = s.run();
    setTimeout(() => {
      halted = true;
    }, 20);
    expect(await p).toMatchObject({ ok: false, reason: 'halted' });
    expect(s.d.order).toContain('kill');
    expect(s.d.order).toContain('removeAndWait jumpmaster-clone-d1-3');
    expect(s.d.order).toContain('teardown jm-clone-d1-3');
    expect(s.active.size).toBe(0);
    expect(s.d.order).toContain(`removeVolume ${VOLUME}`);
  });

  describe('a GitLab host the proxy refused as a private address', () => {
    const privateDeny = (host: string) =>
      JSON.stringify({ at: 't', host, port: 443, decision: 'deny', reason: 'private address' });
    const FAILED = resultLine({
      status: 'failed',
      reason: 'git: could not connect to gitlab.example.com',
      retryable: true,
    });
    const HINT =
      "; the egress proxy refused gitlab.example.com: it resolves to a private address. If it is a GitLab on your network, list gitlab.example.com in the zone's egress.private (a guarded setting)";

    test('a failed clone names the host and egress.private; cleanup is unchanged', async () => {
      const s = setup(
        { before: [READY_LINE], after: [FAILED] },
        { plan: EGRESS_PLAN, proxyLines: [privateDeny('GitLab.Example.com')] },
      );
      const r = await s.run();
      expect(r).toEqual({
        ok: false,
        reason: `git: could not connect to gitlab.example.com${HINT}`,
        retryable: true,
      });
      const at = (p: string) => s.d.order.indexOf(p);
      expect(at('removeAndWait jumpmaster-clone-d1-3')).toBeGreaterThanOrEqual(0);
      expect(at('proxy stop')).toBeGreaterThan(at('removeAndWait jumpmaster-clone-d1-3'));
      expect(at('proxy drained')).toBeGreaterThan(at('proxy stop'));
      expect(at('teardown jm-clone-d1-3')).toBeGreaterThan(at('proxy drained'));
      expect(at(`removeVolume ${VOLUME}`)).toBeGreaterThan(at('teardown jm-clone-d1-3'));
      expect(s.active.size).toBe(0);
    });

    test('retryable follows the clone result', async () => {
      const s = setup(
        {
          before: [READY_LINE],
          after: [resultLine({ status: 'failed', reason: 'no route', retryable: false })],
        },
        { plan: EGRESS_PLAN, proxyLines: [privateDeny('gitlab.example.com')] },
      );
      expect(await s.run()).toEqual({ ok: false, reason: `no route${HINT}`, retryable: false });
    });

    test('a drain that fails still cleans up and keeps the hint from lines already read', async () => {
      const s = setup(
        { before: [READY_LINE], after: [FAILED] },
        { plan: EGRESS_PLAN, proxyLines: [privateDeny('gitlab.example.com')], proxyFail: true },
      );
      expect(await s.run()).toEqual({
        ok: false,
        reason: `git: could not connect to gitlab.example.com${HINT}`,
        retryable: true,
      });
      const at = (p: string) => s.d.order.indexOf(p);
      expect(at('teardown jm-clone-d1-3')).toBeGreaterThan(at('proxy stop'));
      expect(at(`removeVolume ${VOLUME}`)).toBeGreaterThan(at('teardown jm-clone-d1-3'));
      expect(s.active.size).toBe(0);
    });

    test('a drain that fails before any line keeps the reason and still cleans up', async () => {
      const s = setup(
        { before: [READY_LINE], after: [FAILED] },
        { plan: EGRESS_PLAN, proxyFail: true },
      );
      expect(await s.run()).toEqual({
        ok: false,
        reason: 'git: could not connect to gitlab.example.com',
        retryable: true,
      });
      expect(s.d.order).toContain('teardown jm-clone-d1-3');
      expect(s.d.order).toContain(`removeVolume ${VOLUME}`);
    });

    test('an upper-case host in the plan is matched and named as the plan spells it', async () => {
      const plan = {
        ...EGRESS_PLAN,
        egress: { mode: 'enforce' as const, allow: ['GitLab.Example.com'] },
      };
      const s = setup(
        { before: [READY_LINE], after: [FAILED] },
        { plan, proxyLines: [privateDeny('gitlab.example.com')] },
      );
      const r = await s.run();
      expect(r).toMatchObject({ ok: false, retryable: true });
      expect(r.ok === false && r.reason).toBe(
        "git: could not connect to gitlab.example.com; the egress proxy refused GitLab.Example.com: it resolves to a private address. If it is a GitLab on your network, list GitLab.Example.com in the zone's egress.private (a guarded setting)",
      );
    });

    test('a successful clone is unchanged', async () => {
      const s = setup(
        { before: [READY_LINE], after: [CLONED] },
        { plan: EGRESS_PLAN, proxyLines: [privateDeny('gitlab.example.com')] },
      );
      expect(await s.run()).toEqual({ ok: true, bytes: 4242 });
    });

    test('a host already in egress.private keeps the reason as it is', async () => {
      const plan = {
        ...EGRESS_PLAN,
        egress: {
          mode: 'enforce' as const,
          allow: ['gitlab.example.com'],
          private: ['GITLAB.example.com'],
        },
      };
      const s = setup(
        { before: [READY_LINE], after: [FAILED] },
        { plan, proxyLines: [privateDeny('gitlab.example.com')] },
      );
      expect(await s.run()).toEqual({
        ok: false,
        reason: 'git: could not connect to gitlab.example.com',
        retryable: true,
      });
    });

    test('another host refused as private is never named', async () => {
      const s = setup(
        { before: [READY_LINE], after: [FAILED] },
        { plan: EGRESS_PLAN, proxyLines: [privateDeny('internal.evil.example')] },
      );
      const r = await s.run();
      expect(r).toEqual({
        ok: false,
        reason: 'git: could not connect to gitlab.example.com',
        retryable: true,
      });
    });

    test('a failure without such a denial keeps the reason as it is', async () => {
      const deny = JSON.stringify({
        host: 'gitlab.example.com',
        decision: 'deny',
        reason: 'port not allowed',
      });
      const s = setup(
        { before: [READY_LINE], after: [FAILED] },
        { plan: EGRESS_PLAN, proxyLines: [deny] },
      );
      expect(await s.run()).toEqual({
        ok: false,
        reason: 'git: could not connect to gitlab.example.com',
        retryable: true,
      });
    });

    test('a halted clone keeps its reason', async () => {
      let halted = false;
      const s = setup(
        { before: [READY_LINE], after: [], hang: true },
        {
          plan: EGRESS_PLAN,
          proxyLines: [privateDeny('gitlab.example.com')],
          deps: { halted: () => halted, haltPollMs: 5 },
        },
      );
      const p = s.run();
      setTimeout(() => {
        halted = true;
      }, 20);
      expect(await p).toEqual({ ok: false, reason: 'halted', retryable: false });
    });

    test('a timed-out clone keeps its reason', async () => {
      const s = setup(
        { before: [READY_LINE], after: [], hang: true },
        {
          plan: EGRESS_PLAN,
          proxyLines: [privateDeny('gitlab.example.com')],
          deps: { timeoutMs: 30 },
        },
      );
      expect(await s.run()).toEqual({ ok: false, reason: 'clone timed out', retryable: false });
    });

    test('the hint is scrubbed like the rest of the reason', async () => {
      const s = setup(
        {
          before: [READY_LINE],
          after: [resultLine({ status: 'failed', reason: `leak ${TOKEN}`, retryable: true })],
        },
        { plan: EGRESS_PLAN, proxyLines: [privateDeny('gitlab.example.com')] },
      );
      const r = await s.run();
      expect(r).toMatchObject({ ok: false });
      const reason = (r as { reason: string }).reason;
      expect(reason).not.toContain(TOKEN);
      expect(reason.endsWith(HINT)).toBe(true);
    });
  });

  test('a container that is not confirmed gone keeps the volume', async () => {
    const s = setup({
      before: [READY_LINE],
      after: [resultLine({ status: 'failed', reason: 'x', retryable: true })],
    });
    s.d.driver.removeAndWait = async () => {
      throw new Error('container not removed');
    };
    expect(await s.run()).toMatchObject({ ok: false });
    expect(s.d.order).not.toContain(`removeVolume ${VOLUME}`);
  });

  test('a cloned result whose container is not confirmed gone is not a success', async () => {
    const s = setup({ before: [READY_LINE], after: [CLONED] });
    s.d.driver.removeAndWait = async () => {
      throw new Error('container not removed');
    };
    const out = await s.run();
    expect(out).toMatchObject({ ok: false });
    // The container may still hold the volume: it is kept for the sweep.
    expect(s.d.order).not.toContain(`removeVolume ${VOLUME}`);
  });

  test('an unconfirmed removal after a cloned result fails retryably, cleaning up the rest', async () => {
    const s = setup({ before: [READY_LINE], after: [CLONED] }, { plan: EGRESS_PLAN });
    s.d.driver.removeAndWait = async (name) => {
      s.d.order.push(`removeAndWait ${name}`);
      throw new Error('container not removed: jumpmaster-clone-d1-3');
    };
    expect(await s.run()).toEqual({
      ok: false,
      reason: 'clone container not confirmed gone',
      retryable: true,
    });
    expect(s.d.order).not.toContain(`removeVolume ${VOLUME}`);
    expect(s.d.order).toContain('proxy stop');
    expect(s.d.order).toContain('teardown jm-clone-d1-3');
    expect(s.active.has('jm-clone-d1-3')).toBe(false);
    expect(s.logs.some((l) => l.includes('mirror volume kept'))).toBe(true);
    expect(s.logs.some((l) => l.includes('"what":"cloned"'))).toBe(false);
  });

  describe('the planted token never leaks', () => {
    const forms = [
      ['plain', GRANT, TOKEN],
      ['oauth2 basic auth', GRANT, gitlabBasicAuth(TOKEN)],
      [
        'username basic auth',
        { ...GRANT, username: 'gitlab+deploy-token-7' },
        gitlabBasicAuthAs('gitlab+deploy-token-7', TOKEN),
      ],
    ] as const;
    test.each(forms)('%s, in stderr and in the result reason', async (_n, grant, leaked) => {
      const s = setup(
        {
          before: [READY_LINE],
          after: [
            resultLine({
              status: 'failed',
              reason: `found ${leaked} and other-secret-value in the volume`,
              retryable: false,
            }),
          ],
          stderr: `fatal: ${leaked}`,
        },
        { grant: { grant } },
      );
      const r = await s.run();
      expect(r).toMatchObject({ ok: false });
      const reason = r !== 'stale' && !r.ok ? r.reason : '';
      expect(reason).toContain('[REDACTED]');
      for (const text of [reason, ...s.logs]) {
        expect(text).not.toContain(leaked);
        expect(text).not.toContain(TOKEN);
        expect(text).not.toContain('other-secret-value');
      }
    });
    test.each(forms)('%s, in stderr on an exit without a result', async (_n, grant, leaked) => {
      const s = setup(
        { before: [READY_LINE], after: [], stderr: `fatal: ${leaked}` },
        {
          grant: { grant },
        },
      );
      const r = await s.run();
      expect(r).toMatchObject({ ok: false });
      const reason = r !== 'stale' && !r.ok ? r.reason : '';
      expect(s.logs.join('\n')).toContain('[REDACTED]');
      for (const text of [reason, ...s.logs]) expect(text).not.toContain(leaked);
    });
    test.each(forms)(
      '%s, on a cloned result whose container is not confirmed gone',
      async (_n, grant, leaked) => {
        const s = setup(
          { before: [READY_LINE], after: [CLONED], stderr: `fatal: ${leaked}` },
          { grant: { grant } },
        );
        s.d.driver.removeAndWait = async () => {
          throw new Error(`container not removed: ${leaked}`);
        };
        const r = await s.run();
        expect(r).toMatchObject({ ok: false });
        const reason = r !== 'stale' && !r.ok ? r.reason : '';
        for (const text of [reason, ...s.logs]) {
          expect(text).not.toContain(leaked);
          expect(text).not.toContain(TOKEN);
          expect(text).not.toContain('other-secret-value');
        }
      },
    );
    test('a token cut by the stderr truncation does not leak its tail', async () => {
      const stderr = `fatal: ${TOKEN}${'x'.repeat(1990)}`;
      const s = setup({ before: [READY_LINE], after: [], stderr });
      await s.run();
      for (const l of s.logs) expect(l).not.toContain(TOKEN.slice(-10));
    });
    test('a token straddling the stderr log cut never appears in part', async () => {
      // 3000 chars; the cut at -2000 lands 10 chars into TOKEN.
      const stderr = `${'x'.repeat(990)}${TOKEN}${'y'.repeat(1980)}`;
      const s = setup({ before: [READY_LINE], after: [], stderr });
      await s.run();
      for (const l of s.logs) expect(l).not.toContain(TOKEN.slice(10));
    });
  });

  test('the real sweep keeps the clone network while it is active and removes it after', async () => {
    const s = setup({ before: [READY_LINE], after: [CLONED] }, { plan: EGRESS_PLAN });
    s.d.networks.push({ name: 'jm-clone-d1-3', labels: LABELS });
    let sweptDuring = -1;
    s.d.probe = () => {
      void sweepDropNetworks(s.d.driver, 's1', s.active).then((n) => {
        sweptDuring = n;
      });
    };
    expect(await s.run()).toEqual({ ok: true, bytes: 4242 });
    expect(sweptDuring).toBe(0);
    const before = s.d.order.length;
    expect(await sweepDropNetworks(s.d.driver, 's1', s.active)).toBe(1);
    expect(s.d.order.slice(before)).toEqual(['teardown jm-clone-d1-3']);
  });
  test('the real sweep keeps a live non-egress clone network and removes a leaked one', async () => {
    const s = setup({ before: [READY_LINE], after: [CLONED] });
    s.d.networks.push({ name: 'jm-clone-d1-3', labels: LABELS });
    s.d.networks.push({
      name: 'jm-clone-dead-1',
      labels: { 'jumpmaster.drop': 'dead', 'jumpmaster.epoch': '1', 'jumpmaster.stick': 's1' },
    });
    let swept: string[] = [];
    s.d.probe = () => {
      const before = s.d.order.length;
      void sweepDropNetworks(s.d.driver, 's1', s.active).then(() => {
        swept = s.d.order.slice(before).filter((l) => l.startsWith('teardown'));
      });
    };
    expect(await s.run()).toEqual({ ok: true, bytes: 4242 });
    expect(swept).toEqual(['teardown jm-clone-dead-1']);
  });
});

describe("the size limit: the plan's maxBytes (#972)", () => {
  const USER = 'gitlab+deploy-token-7';
  const FORMS = [TOKEN, `${USER}:${TOKEN}`, gitlabBasicAuthAs(USER, TOKEN), gitlabBasicAuth(TOKEN)];
  const torn = (s: ReturnType<typeof setup>) => {
    expect(s.d.order).toContain('removeAndWait jumpmaster-clone-d1-3');
    expect(s.d.order).toContain('proxy stop');
    expect(s.d.order).toContain('teardown jm-clone-d1-3');
    expect(s.d.order).toContain(`removeVolume ${VOLUME}`);
    expect(s.active.has('jm-clone-d1-3')).toBe(false);
  };

  test.each([1_000_000, 4 * 1024 ** 3])(
    'the container gets the plan maxBytes (%d) in its env, not in its payload or grant',
    async (maxBytes) => {
      const s = setup(
        { before: [READY_LINE], after: [CLONED] },
        {
          plan: { ...EGRESS_PLAN, maxBytes },
          grant: {
            grant: {
              token: TOKEN,
              username: USER,
              forge: {
                kind: 'gitlab',
                origin: 'https://gitlab.example.com',
                projectPath: 'group/proj',
              },
              secrets: [],
            },
          },
        },
      );
      expect(await s.run()).toEqual({ ok: true, bytes: 4242 });
      const started = s.d.starts[0];
      expect(started?.env).toEqual({ [CLONE_MAX_BYTES_ENV]: String(maxBytes) });
      // Today's strict schemas, as an older trooper parses them: no new key.
      const payload = JSON.parse(started?.payload ?? '');
      expect(ClonePayloadSchema.parse(payload)).toEqual(payload);
      const sent = JSON.parse(s.d.writes[0] ?? '');
      expect(CloneGrantSchema.parse(sent)).toEqual(sent);
      expect(started?.payload).not.toContain(String(maxBytes));
    },
  );

  test("the trooper's size-limit failure is final; container, proxy, network and volume go", async () => {
    const s = setup(
      {
        before: [READY_LINE],
        after: [
          resultLine({ status: 'failed', reason: cloneTooLarge(1_000_000), retryable: false }),
        ],
      },
      { plan: EGRESS_PLAN },
    );
    expect(await s.run()).toEqual({
      ok: false,
      reason: cloneTooLarge(1_000_000),
      retryable: false,
    });
    torn(s);
  });

  test('a size-limit failure holding the token in any form is redacted, reason and log', async () => {
    const s = setup(
      {
        before: [READY_LINE],
        after: [
          resultLine({
            status: 'failed',
            reason: `${cloneTooLarge(1_000_000)}: ${FORMS.join(' ')}`,
            retryable: false,
          }),
        ],
        stderr: FORMS.join(' '),
      },
      { plan: EGRESS_PLAN, grant: { grant: { ...GRANT, username: USER } } },
    );
    const r = await s.run();
    expect(r).toMatchObject({ ok: false, retryable: false });
    if (typeof r !== 'object' || r.ok) throw new Error('not failed');
    expect(r.reason).toContain(cloneTooLarge(1_000_000));
    for (const f of FORMS) {
      expect(r.reason).not.toContain(f);
      for (const l of s.logs) expect(l).not.toContain(f);
    }
    torn(s);
  });

  test('a cloned result past maxBytes (a trooper that got no limit) fails final', async () => {
    const s = setup(
      { before: [READY_LINE], after: [CLONED] },
      { plan: { ...EGRESS_PLAN, maxBytes: 4241 } },
    );
    expect(await s.run()).toEqual({ ok: false, reason: cloneTooLarge(4241), retryable: false });
    torn(s);
  });

  test('the same mirror passes at exactly maxBytes and fails one byte under it', async () => {
    const at = setup(
      { before: [READY_LINE], after: [CLONED] },
      { plan: { ...PLAN, maxBytes: 4242 } },
    );
    expect(await at.run()).toEqual({ ok: true, bytes: 4242 });
    expect(at.d.order).not.toContain(`removeVolume ${VOLUME}`);
    const under = setup(
      { before: [READY_LINE], after: [CLONED] },
      { plan: { ...PLAN, maxBytes: 4241 } },
    );
    expect(await under.run()).toEqual({ ok: false, reason: cloneTooLarge(4241), retryable: false });
    expect(under.d.order).toContain(`removeVolume ${VOLUME}`);
  });
});

describe('privateHint', () => {
  const refused = ['gitlab.example.com'];

  test('names the single allowed host when the proxy refused it as private', () => {
    expect(privateHint({ mode: 'enforce', allow: ['gitlab.example.com'] }, refused)).toContain(
      'list gitlab.example.com in the zone',
    );
  });

  test('compares an upper-case plan host case-insensitively', () => {
    expect(privateHint({ mode: 'enforce', allow: ['GITLAB.EXAMPLE.COM'] }, refused)).toContain(
      'list GITLAB.EXAMPLE.COM in the zone',
    );
  });

  test('adds nothing when the plan allows no host', () => {
    expect(privateHint({ mode: 'enforce', allow: [] }, refused)).toBe('');
  });

  test('adds nothing when the plan allows several hosts', () => {
    expect(
      privateHint({ mode: 'enforce', allow: ['gitlab.example.com', 'other.example.com'] }, refused),
    ).toBe('');
  });

  test('adds nothing without egress', () => {
    expect(privateHint(undefined, refused)).toBe('');
  });
});
