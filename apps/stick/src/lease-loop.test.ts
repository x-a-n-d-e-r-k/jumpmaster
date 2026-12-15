// The stick's lease loop while its first health check pulls the trooper image (issue #157).
import type { DropPayload, StickStarting } from '@jumpmaster/protocol';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { LeaseTerms } from './client.js';
import { runLeaseLoop, STARTING_REPORT_MS } from './lease-loop.js';
import { SlotTarget } from './slots.js';

const IMAGE = `ghcr.io/o/jumpmaster-trooper@sha256:${'a'.repeat(64)}`;
const DROP = { dropId: 'd1', epoch: 1 } as unknown as DropPayload;

type Lease = { free: number; terms: LeaseTerms; starting: StickStarting | null | undefined };

/**
 * A stick whose first health check (the base-image check that pulls the trooper) stays pending
 * until the test releases it, against a server that offers a drop on every lease, even one with no
 * free slot. `created` counts the trooper containers the stick starts.
 */
function harness(slots = 1) {
  let release!: () => void;
  let fail!: (e: Error) => void;
  const firstCheck = new Promise<void>((res, rej) => {
    release = res;
    fail = rej;
  });
  let starting: StickStarting | null | undefined;
  const leases: Lease[] = [];
  const client = {
    reportStarting: (s: StickStarting | null) => {
      starting = s;
    },
    lease: vi.fn(async (free: number, terms: LeaseTerms = {}) => {
      leases.push({ free, terms, starting });
      if (starting === null) starting = undefined;
      return { drop: DROP, skipped: [], slots: null };
    }),
  };
  const created: DropPayload[] = [];
  let stop = false;
  const done = runLeaseLoop({
    client,
    target: new SlotTarget(slots, 4),
    terms: () => ({ capabilities: ['egress-v1'] }),
    firstCheck,
    recheck: async () => {},
    start: (drop) => {
      created.push(drop);
      // A trooper that runs until the test ends.
      return new Promise<void>(() => {});
    },
    image: IMAGE,
    leaseLog: { skipped: () => {}, error: () => {} },
    log: () => {},
    stopped: () => stop,
  });
  return {
    leases,
    created,
    release,
    fail,
    done,
    stop: () => {
      stop = true;
    },
  };
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('the lease loop while the first health check is pending (issue #157)', () => {
  test('reports in at once with no free slot, leases no free slot until the check resolves, then leases normally', async () => {
    const h = harness();
    await vi.advanceTimersByTimeAsync(0);
    // Seen at once, while the check (and the trooper pull) is still running.
    expect(h.leases).toHaveLength(1);
    expect(h.leases[0]).toEqual({
      free: 0,
      terms: { capabilities: ['egress-v1'] },
      starting: { image: IMAGE },
    });
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(h.leases.length).toBeGreaterThan(1);
    expect(h.leases.every((l) => l.free === 0 && l.starting?.image === IMAGE)).toBe(true);
    expect(h.created).toEqual([]);
    h.release();
    await vi.advanceTimersByTimeAsync(0);
    // The next lease asks for work, and clears the starting report.
    const after = h.leases.at(-1);
    expect(after).toMatchObject({ free: 1, starting: null });
    expect(h.created).toEqual([DROP]);
    h.stop();
    await vi.advanceTimersByTimeAsync(60_000);
    await h.done;
  });

  test('a server offering a drop while the check is pending: no container is created', async () => {
    const h = harness(2);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(h.leases.length).toBeGreaterThan(0);
    expect(h.created).toEqual([]);
    h.stop();
    await vi.advanceTimersByTimeAsync(60_000);
    await h.done;
    expect(h.created).toEqual([]);
  });

  test('a second no-free-slot report comes by 30 s while the check is still pending', async () => {
    expect(STARTING_REPORT_MS).toBeLessThanOrEqual(30_000);
    const h = harness();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.leases).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(h.leases.length).toBeGreaterThanOrEqual(2);
    expect(h.leases[1]).toMatchObject({ free: 0, starting: { image: IMAGE } });
    h.stop();
    h.release();
    await vi.advanceTimersByTimeAsync(60_000);
    await h.done;
  });

  test('a first check that throws ends the loop with its error, as awaiting it did', async () => {
    const h = harness();
    await vi.advanceTimersByTimeAsync(0);
    h.fail(new Error('engine gone'));
    await expect(h.done).rejects.toThrow('engine gone');
    expect(h.created).toEqual([]);
  });
});

describe('an upgrade offer holds the loop (issue #430)', () => {
  test('while held, leases ask for no slot, no drop starts, and the running count is passed on', async () => {
    const idle: number[] = [];
    let held = false;
    const leases: number[] = [];
    const created: DropPayload[] = [];
    let stop = false;
    const offer = {
      version: '0.6.0',
      image: `ghcr.io/o/jumpmaster-stick@sha256:${'e'.repeat(64)}`,
    };
    const client = {
      upgradeOffer: undefined as typeof offer | undefined,
      reportStarting() {},
      async lease(free: number) {
        leases.push(free);
        client.upgradeOffer = held ? offer : undefined;
        return { drop: free > 0 ? DROP : null, skipped: [], slots: null };
      },
    };
    const answered: (typeof offer | undefined)[] = [];
    const done = runLeaseLoop({
      client,
      target: new SlotTarget(2, 4),
      terms: () => ({ capabilities: [] }),
      firstCheck: Promise.resolve(),
      recheck: async () => {},
      start: (drop) => {
        created.push(drop);
        return new Promise<void>(() => {});
      },
      image: IMAGE,
      leaseLog: { skipped: () => {}, error: () => {} },
      log: () => {},
      stopped: () => stop,
      upgrade: {
        holding: () => held,
        answered: (o) => answered.push(o),
        idle: (running) => idle.push(running),
      },
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(created).toHaveLength(2);
    held = true;
    const at = leases.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(created).toHaveLength(2);
    expect(leases.length).toBeGreaterThan(at);
    expect(leases.slice(at).every((f) => f === 0)).toBe(true);
    expect(idle.length).toBeGreaterThan(0);
    expect(idle.every((r) => r === 2)).toBe(true);
    expect(answered.at(-1)).toEqual(offer);
    stop = true;
    await vi.advanceTimersByTimeAsync(60_000);
    await done;
  });
});

describe("restarting when the server's name can't be looked up (issue #1078)", () => {
  type Outcome = 'ENOTFOUND' | 'EAI_AGAIN' | 'ECONNREFUSED' | 'answer' | 'status500';
  const LINE = (code: string) =>
    `cannot look up the server's name for 10 minutes (${code} server.example): restarting to pick up the host's current DNS settings`;
  const netError = (code: string) =>
    new TypeError('fetch failed', {
      cause: Object.assign(new Error(`getaddrinfo ${code} server.example`), {
        code,
        hostname: 'server.example',
      }),
    });

  /**
   * A stick in a container that may restart itself, against a server that is reached (or not) as
   * `outcome` says. Drops it is offered run until the test ends them; `restarts` counts the times
   * it asked to be restarted, `lines` what it logged.
   */
  function stick(
    o: {
      outcome?: Outcome;
      firstCheck?: Promise<unknown>;
      pushing?: () => number;
      upgrade?: { holding?: () => boolean; replacing?: () => boolean };
    } = {},
  ) {
    let outcome: Outcome = o.outcome ?? 'ENOTFOUND';
    let offerDrop = false;
    const ends: (() => void)[] = [];
    const lines: string[] = [];
    let restarts = 0;
    let stop = false;
    const client = {
      reportStarting() {},
      async lease(free: number) {
        if (outcome === 'ENOTFOUND' || outcome === 'EAI_AGAIN' || outcome === 'ECONNREFUSED')
          throw netError(outcome);
        if (outcome === 'status500') throw new Error('lease failed: 500 {"error":"boom"}');
        // A real lease long-polls: an answer takes a moment.
        await new Promise((r) => setTimeout(r, 1000));
        const drop = offerDrop && free > 0 ? DROP : null;
        if (drop) offerDrop = false;
        return { drop, skipped: [], slots: null };
      },
    };
    const done = runLeaseLoop({
      client,
      target: new SlotTarget(1, 4),
      terms: () => ({ capabilities: [] }),
      firstCheck: o.firstCheck ?? Promise.resolve(),
      recheck: async () => {},
      start: () => new Promise<void>((r) => ends.push(r)),
      image: IMAGE,
      leaseLog: { skipped: () => {}, error: () => {} },
      log: (l) => lines.push(l),
      stopped: () => stop,
      restart: {
        pushing: o.pushing ?? (() => 0),
        exit: () => {
          restarts++;
        },
      },
      ...(o.upgrade
        ? {
            upgrade: {
              holding: o.upgrade.holding ?? (() => false),
              answered: () => {},
              idle: () => {},
              ...(o.upgrade.replacing ? { replacing: o.upgrade.replacing } : {}),
            },
          }
        : {}),
    });
    return {
      lines,
      restarts: () => restarts,
      set: (x: Outcome) => {
        outcome = x;
      },
      offer: () => {
        offerDrop = true;
      },
      endDrops: () => {
        for (const e of ends.splice(0)) e();
      },
      done,
      async end() {
        stop = true;
        this.endDrops();
        await vi.advanceTimersByTimeAsync(60_000);
        await done;
      },
    };
  }

  const MIN = 60_000;

  test.each(['ENOTFOUND', 'EAI_AGAIN'] as const)(
    '10 minutes of %s: no restart at 9:59, one at 10:00, with the line',
    async (code) => {
      const s = stick({ outcome: code });
      await vi.advanceTimersByTimeAsync(10 * MIN - 1000);
      expect(s.restarts()).toBe(0);
      await vi.advanceTimersByTimeAsync(1000);
      expect(s.restarts()).toBe(1);
      expect(s.lines.filter((l) => l.startsWith('cannot look up'))).toEqual([LINE(code)]);
      // The loop ends with the restart: no second one.
      await s.done;
      await vi.advanceTimersByTimeAsync(30 * MIN);
      expect(s.restarts()).toBe(1);
    },
  );

  test('an hour of ECONNREFUSED: no restart', async () => {
    const s = stick({ outcome: 'ECONNREFUSED' });
    await vi.advanceTimersByTimeAsync(60 * MIN);
    expect(s.restarts()).toBe(0);
    await s.end();
  });

  test.each(['answer', 'status500', 'ECONNREFUSED'] as const)(
    'one %s after 9 minutes starts the 10 minutes again',
    async (between) => {
      const s = stick();
      await vi.advanceTimersByTimeAsync(9 * MIN);
      s.set(between);
      // The next lease (at 9:05, after a failure's 5 s wait) gets that outcome.
      await vi.advanceTimersByTimeAsync(6000);
      s.set('ENOTFOUND');
      // That outcome came at 9:05 at the earliest: no restart before 19:05.
      await vi.advanceTimersByTimeAsync(10 * MIN - 2000);
      expect(s.restarts()).toBe(0);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(s.restarts()).toBe(1);
      await s.done;
    },
  );

  test('a drop running past the 10 minutes delays the restart until it ends', async () => {
    const s = stick({ outcome: 'answer' });
    s.offer();
    await vi.advanceTimersByTimeAsync(2000);
    s.set('ENOTFOUND');
    await vi.advanceTimersByTimeAsync(30 * MIN);
    expect(s.restarts()).toBe(0);
    s.endDrops();
    await vi.advanceTimersByTimeAsync(5000);
    expect(s.restarts()).toBe(1);
    await s.done;
  });

  test('a push container running past the 10 minutes delays it; a queued push does not', async () => {
    let pushing = 1;
    const s = stick({ pushing: () => pushing });
    await vi.advanceTimersByTimeAsync(30 * MIN);
    expect(s.restarts()).toBe(0);
    pushing = 0;
    // The next round: a failed lease waits 5 s.
    await vi.advanceTimersByTimeAsync(5000);
    expect(s.restarts()).toBe(1);
    await s.done;
  });

  test('a first health check still pending after 10 minutes: no restart until it settles', async () => {
    let settle!: () => void;
    const s = stick({ firstCheck: new Promise<void>((r) => (settle = r)) });
    await vi.advanceTimersByTimeAsync(20 * MIN);
    expect(s.restarts()).toBe(0);
    settle();
    await vi.advanceTimersByTimeAsync(1000);
    expect(s.restarts()).toBe(1);
    await s.done;
  });

  test('an upgrade replacing the container, or a new stick yet to report: no restart', async () => {
    const holding = stick({ upgrade: { holding: () => true } });
    const replacing = stick({ upgrade: { replacing: () => true } });
    await vi.advanceTimersByTimeAsync(60 * MIN);
    expect(holding.restarts()).toBe(0);
    expect(replacing.restarts()).toBe(0);
    await holding.end();
    await replacing.end();
  });

  test('a stick that reaches its server never restarts', async () => {
    const s = stick({ outcome: 'answer' });
    await vi.advanceTimersByTimeAsync(60 * MIN);
    expect(s.restarts()).toBe(0);
    await s.end();
  });
});
