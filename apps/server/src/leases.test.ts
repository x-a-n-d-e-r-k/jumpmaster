import { beforeEach, describe, expect, test } from 'vitest';
import type { Db } from './db/open.js';
import {
  ATTEMPT_KEYS,
  activeDropFor,
  getAttempts,
  getDrop,
  getUsageState,
  insertDrop,
  insertStick,
  listEvents,
  reclaimableDropFor,
  removeStick,
  reserveGrant,
  setKilled,
  setUsageState,
  setWorkItemState,
  updateDrop,
  upsertDropZone,
  upsertWorkItem,
} from './db/repo.js';
import { chargeBudget, MAX_LOST_REFUNDS } from './flow/budgets.js';
import {
  doctorMayLease,
  engageKill,
  expireLeases,
  heartbeat,
  leaseExpirer,
  leaseNextDrop,
  missingFor,
  releaseKill,
  zoneRequirements,
} from './leases.js';
import { missingWords } from './missing-words.js';
import { applyResult, type ResultDeps } from './results.js';
import { makeZone, usageCfg } from './test/fixtures.js';
import { plus, seedQueuedDrop, t0, workItem } from './test/helpers.js';
import { setUsageOverride } from './usage.js';

let db: Db;
beforeEach(() => {
  db = seedQueuedDrop();
});

describe('leaseNextDrop', () => {
  test('leases oldest queued drop and bumps epoch', () => {
    expect(leaseNextDrop(db, 's1', t0, 'open')).toEqual({ dropId: 'd1', epoch: 1 });
    expect(leaseNextDrop(db, 's1', t0, 'open')).toBeNull();
    const d = getDrop(db, 'd1')!;
    expect(d.state).toBe('leased');
    expect(d.stickId).toBe('s1');
    expect(d.leaseExpiresAt).toBe(plus(t0, 60_000).toISOString());
  });

  test('picks the oldest of several queued drops', () => {
    db.prepare("UPDATE drops SET state = 'succeeded' WHERE id = 'd1'").run();
    db.prepare(
      `INSERT INTO work_items (drop_zone_id, issue_number, title, body, author, issue_created_at, updated_at)
       VALUES ('main', 2, 't', 'b', 'a', 'x', 'x'), ('main', 3, 't', 'b', 'a', 'x', 'x')`,
    ).run();
    insertDrop(db, {
      id: 'late',
      dropZoneId: 'main',
      workItemId: 2,
      role: 'r',
      state: 'queued',
      createdAt: plus(t0, 2000).toISOString(),
    });
    insertDrop(db, {
      id: 'early',
      dropZoneId: 'main',
      workItemId: 3,
      role: 'r',
      state: 'queued',
      createdAt: plus(t0, 1000).toISOString(),
    });
    expect(leaseNextDrop(db, 's1', t0, 'open')?.dropId).toBe('early');
  });
});

describe('leaseNextDrop and a per-model hold (#747)', () => {
  const queue = (id: string, role: string, at: number) => {
    const crew = ['crew-lead', 'refute', 'diagnose', 'triage', 'arbitrate', 'audit', 'doctor'];
    const wi = crew.includes(role)
      ? { id: null }
      : (db
          .prepare(
            `INSERT INTO work_items (drop_zone_id, issue_number, title, body, author, issue_created_at, updated_at)
         VALUES ('main', ?, 't', 'b', 'a', 'x', 'x') RETURNING id`,
          )
          .get(100 + at) as { id: number });
    insertDrop(db, {
      id,
      dropZoneId: 'main',
      workItemId: wi.id,
      role,
      state: 'queued',
      createdAt: plus(t0, at).toISOString(),
    });
  };
  const holdA = (d: { id: string }) => d.id === 'A';
  beforeEach(() => {
    db.prepare("UPDATE drops SET state = 'succeeded' WHERE id = 'd1'").run();
  });

  test('a held implement drop is skipped for the next, and stays queued, untouched', () => {
    queue('A', 'implement', 1000);
    queue('B', 'implement', 2000);
    const before = getDrop(db, 'A');
    expect(leaseNextDrop(db, 's1', t0, 'open', [], [], holdA)?.dropId).toBe('B');
    expect(getDrop(db, 'A')).toEqual(before);
    expect(getDrop(db, 'A')?.state).toBe('queued');
    expect(leaseNextDrop(db, 's1', t0, 'open', [], [], holdA)).toBeNull();
  });

  test('the predicate is shown the drop it judges', () => {
    queue('A', 'implement', 1000);
    const seen: unknown[] = [];
    leaseNextDrop(db, 's1', t0, 'open', [], [], (d) => {
      seen.push(d);
      return true;
    });
    expect(seen).toEqual([
      {
        id: 'A',
        role: 'implement',
        dropZoneId: 'main',
        workItemId: getDrop(db, 'A')?.workItemId,
        inputJson: null,
      },
    ]);
    expect(typeof (seen[0] as { workItemId: unknown }).workItemId).toBe('number');
  });

  test.each(['review', 'heal', 'resolve', 'doctor'])(
    'a %s drop it would hold still leases',
    (role) => {
      queue('A', role, 1000);
      expect(leaseNextDrop(db, 's1', t0, 'open', [], [], () => true)?.dropId).toBe('A');
    },
  );

  test('under override a held drop takes no start, and the next eligible drop is leased', () => {
    setUsageOverride(db, { starts: 3, hours: 3, by: 'token' }, t0);
    queue('A', 'implement', 1000);
    queue('B', 'implement', 2000);
    expect(leaseNextDrop(db, 's1', t0, 'override', [], [], holdA)?.dropId).toBe('B');
    expect(getUsageState(db).overrideStartsLeft).toBe(2);
    expect(getDrop(db, 'A')?.state).toBe('queued');
    expect(leaseNextDrop(db, 's1', t0, 'override', [], [], holdA)).toBeNull();
    expect(getUsageState(db).overrideStartsLeft).toBe(2);
  });

  test('with no predicate nothing is held', () => {
    queue('A', 'implement', 1000);
    expect(leaseNextDrop(db, 's1', t0, 'open')?.dropId).toBe('A');
  });
});

describe('leaseNextDrop and a removed stick (issue #255)', () => {
  test('a removed stick is leased nothing, even called directly; a live one is', () => {
    removeStick(db, 's1', t0);
    expect(leaseNextDrop(db, 's1', t0, 'open')).toBeNull();
    expect(getDrop(db, 'd1')).toMatchObject({ state: 'queued', stickId: null });
    insertStick(db, { id: 's2', name: 'stick-2', tokenHash: 'h2', slots: 1 });
    expect(leaseNextDrop(db, 's2', t0, 'open')).toEqual({ dropId: 'd1', epoch: 1 });
  });

  test('a lease and a removal in either order: never leased to a removed stick with a live lease', () => {
    // Lease first, then removal: the lease is ended at once, and the next expireLeases takes it
    // down the lost-stick path.
    leaseNextDrop(db, 's1', t0, 'open');
    removeStick(db, 's1', t0);
    const leased = getDrop(db, 'd1')!;
    expect(leased.state).toBe('leased');
    expect(new Date(leased.leaseExpiresAt!).getTime()).toBeLessThan(t0.getTime());
    expect(expireLeases(db, t0)).toBe(1);
    expect(getDrop(db, 'd1')?.state).toBe('lost');

    // Removal first, then lease: the drop stays queued.
    const other = seedQueuedDrop();
    removeStick(other, 's1', t0);
    expect(leaseNextDrop(other, 's1', t0, 'open')).toBeNull();
    expect(getDrop(other, 'd1')?.state).toBe('queued');
  });
});

describe('heartbeat', () => {
  test('stale epoch is rejected', () => {
    leaseNextDrop(db, 's1', t0, 'open');
    expect(heartbeat(db, 'd1', 's1', 0, t0)).toBe('stale');
  });

  test('stale on stick mismatch', () => {
    leaseNextDrop(db, 's1', t0, 'open');
    expect(heartbeat(db, 'd1', 'other', 1, t0)).toBe('stale');
  });

  test('ok extends lease and moves leased to running; startedAt stays the lease time', () => {
    leaseNextDrop(db, 's1', t0, 'open');
    expect(heartbeat(db, 'd1', 's1', 1, plus(t0, 10_000))).toBe('ok');
    let d = getDrop(db, 'd1')!;
    expect(d.state).toBe('running');
    expect(d.startedAt).toBe(t0.toISOString());
    expect(d.leaseExpiresAt).toBe(plus(t0, 70_000).toISOString());
    expect(heartbeat(db, 'd1', 's1', 1, plus(t0, 20_000))).toBe('ok');
    d = getDrop(db, 'd1')!;
    expect(d.startedAt).toBe(t0.toISOString());
    expect(d.leaseExpiresAt).toBe(plus(t0, 80_000).toISOString());
  });

  test('cancel when the drop is cancelled', () => {
    leaseNextDrop(db, 's1', t0, 'open');
    updateDrop(db, 'd1', { state: 'cancelled' });
    expect(heartbeat(db, 'd1', 's1', 1, t0)).toBe('cancel');
  });

  test('unknown drop is stale', () => {
    expect(heartbeat(db, 'nope', 's1', 1, t0)).toBe('stale');
  });

  test('a heartbeat after expiry is stale', () => {
    leaseNextDrop(db, 's1', t0, 'open');
    expireLeases(db, plus(t0, 61_000));
    expect(heartbeat(db, 'd1', 's1', 1, plus(t0, 62_000))).toBe('stale');
  });
});

describe('expireLeases', () => {
  test('expires leases with grace', () => {
    leaseNextDrop(db, 's1', t0, 'open');
    expect(expireLeases(db, plus(t0, 61_000))).toBe(1);
    const d = getDrop(db, 'd1')!;
    expect(d.state).toBe('lost');
    expect(d.finishedAt).toBe(plus(t0, 61_000).toISOString());
    expect(workItem(db, 1).state).toBe('in_flight');
    expireLeases(db, plus(t0, 61_000 + 119_000));
    expect(workItem(db, 1).state).toBe('in_flight');
    expireLeases(db, plus(t0, 61_000 + 120_000));
    expect(workItem(db, 1).state).toBe('ready');
  });

  test('does not expire a lease that is still live', () => {
    leaseNextDrop(db, 's1', t0, 'open');
    expect(expireLeases(db, plus(t0, 60_000))).toBe(0);
    expect(getDrop(db, 'd1')!.state).toBe('leased');
  });

  test('expires running drops too', () => {
    leaseNextDrop(db, 's1', t0, 'open');
    heartbeat(db, 'd1', 's1', 1, plus(t0, 10_000));
    expect(expireLeases(db, plus(t0, 69_000))).toBe(0);
    expect(expireLeases(db, plus(t0, 71_000))).toBe(1);
    expect(getDrop(db, 'd1')!.state).toBe('lost');
  });

  test('keeps the work item in_flight when another active drop exists', () => {
    leaseNextDrop(db, 's1', t0, 'open');
    expireLeases(db, plus(t0, 61_000));
    insertDrop(db, {
      id: 'd2',
      dropZoneId: 'main',
      workItemId: 1,
      role: 'implement',
      state: 'queued',
      createdAt: plus(t0, 62_000).toISOString(),
    });
    expireLeases(db, plus(t0, 200_000));
    expect(workItem(db, 1).state).toBe('in_flight');
  });

  test('does not touch a work item whose latest drop is not lost', () => {
    leaseNextDrop(db, 's1', t0, 'open');
    expireLeases(db, plus(t0, 61_000));
    insertDrop(db, {
      id: 'd2',
      dropZoneId: 'main',
      workItemId: 1,
      role: 'implement',
      state: 'succeeded',
      createdAt: plus(t0, 62_000).toISOString(),
    });
    expireLeases(db, plus(t0, 400_000));
    expect(workItem(db, 1).state).toBe('in_flight');
  });
});

describe('leaseExpirer', () => {
  test('the first run after startup extends live leases instead of losing them', () => {
    leaseNextDrop(db, 's1', t0, 'open');
    const expire = leaseExpirer(db);
    expect(expire(plus(t0, 5 * 60_000))).toBe(0);
    expect(getDrop(db, 'd1')!.state).toBe('leased');
    expect(Date.parse(getDrop(db, 'd1')!.leaseExpiresAt!)).toBeGreaterThan(
      plus(t0, 5 * 60_000).getTime(),
    );
  });

  test('a gap longer than the lease TTL (the server slept) extends rather than expires', () => {
    leaseNextDrop(db, 's1', t0, 'open');
    const expire = leaseExpirer(db);
    expire(plus(t0, 10_000));
    expect(expire(plus(t0, 10_000 + 30 * 60_000))).toBe(0);
    expect(getDrop(db, 'd1')!.state).toBe('leased');
  });

  test('regular ticks still expire a silent stick', () => {
    leaseNextDrop(db, 's1', t0, 'open');
    const expire = leaseExpirer(db);
    let lost = 0;
    for (let ms = 10_000; ms <= 200_000; ms += 10_000) lost += expire(plus(t0, ms));
    expect(lost).toBe(1);
    expect(getDrop(db, 'd1')!.state).toBe('lost');
  });

  test('the lease expirer reads the current usage settings on each run', () => {
    leaseNextDrop(db, 's1', t0, 'open');
    const reads: number[] = [];
    let current = { throttleUtilization: 0.9, probeJitterSeconds: [30, 90] as [number, number] };
    const expire = leaseExpirer(db, () => {
      reads.push(current.throttleUtilization);
      return current;
    });
    expire(plus(t0, 10_000));
    current = { ...current, throttleUtilization: 0.5 };
    expire(plus(t0, 20_000));
    expire(plus(t0, 30_000));
    // Read once per run, after the startup run, and the second run already saw the new value.
    expect(reads).toEqual([0.5, 0.5]);
  });
});

describe('crew drops', () => {
  const crew = (id: string, role: string, at: number) =>
    insertDrop(db, {
      id,
      dropZoneId: 'main',
      workItemId: null,
      role,
      state: 'queued',
      createdAt: plus(t0, at).toISOString(),
    });

  test('an older crew drop leases after a newer implement or review drop', () => {
    db.prepare("UPDATE drops SET created_at = ? WHERE id = 'd1'").run(plus(t0, 5000).toISOString());
    crew('c1', 'crew-lead', 0);
    expect(leaseNextDrop(db, 's1', t0, 'open')?.dropId).toBe('d1');
    expect(leaseNextDrop(db, 's1', t0, 'open')?.dropId).toBe('c1');
  });

  test('a finishing drop leases before an older implement drop', () => {
    db.prepare(
      `INSERT INTO work_items (drop_zone_id, issue_number, title, body, author, issue_created_at, updated_at)
       VALUES ('main', 2, 't', 'b', 'a', 'x', 'x')`,
    ).run();
    insertDrop(db, {
      id: 'rev',
      dropZoneId: 'main',
      workItemId: 2,
      role: 'review',
      state: 'queued',
      createdAt: plus(t0, 9000).toISOString(),
    });
    expect(leaseNextDrop(db, 's1', t0, 'open')?.dropId).toBe('rev');
  });

  test('the probe also leases a crew drop last', () => {
    db.prepare("UPDATE drops SET created_at = ? WHERE id = 'd1'").run(plus(t0, 5000).toISOString());
    crew('c1', 'crew-lead', 0);
    expect(leaseNextDrop(db, 's1', t0, 'probe')?.dropId).toBe('d1');
  });

  test('expireLeases marks a lost crew drop and touches no work item', () => {
    db.prepare("UPDATE drops SET state = 'succeeded' WHERE id = 'd1'").run();
    crew('c1', 'crew-lead', 0);
    leaseNextDrop(db, 's1', t0, 'open');
    const before = workItem(db, 1);
    expect(expireLeases(db, plus(t0, 61_000))).toBe(1);
    expect(getDrop(db, 'c1')?.state).toBe('lost');
    expect(expireLeases(db, plus(t0, 400_000))).toBe(0);
    expect(workItem(db, 1)).toEqual(before);
  });
});

describe('doctor drops', () => {
  const queue = (id: string, role: string, at: number) =>
    insertDrop(db, {
      id,
      dropZoneId: 'main',
      workItemId: null,
      role,
      state: 'queued',
      createdAt: plus(t0, at).toISOString(),
    });

  test('a doctor drop leases after crew drops and never while paused, observe, killed or usage-paused', () => {
    // The oldest is the doctor drop; it still goes last.
    queue('doc', 'doctor', -9000);
    queue('c1', 'crew-lead', 5000);
    expect(leaseNextDrop(db, 's1', t0, 'open')?.dropId).toBe('d1');
    expect(leaseNextDrop(db, 's1', t0, 'open')?.dropId).toBe('c1');
    for (const gate of ['closed', 'stopped', 'probe', 'credits_resume'] as const)
      expect(leaseNextDrop(db, 's1', t0, gate)).toBeNull();
    for (const mode of ['paused', 'observe']) {
      db.prepare(
        "INSERT OR REPLACE INTO zone_controls (zone_id, mode, updated_at) VALUES ('main', ?, 'x')",
      ).run(mode);
      expect(leaseNextDrop(db, 's1', t0, 'open')).toBeNull();
    }
    db.prepare("UPDATE zone_controls SET mode = 'active' WHERE zone_id = 'main'").run();
    setKilled(db, true, t0);
    expect(leaseNextDrop(db, 's1', t0, 'open')).toBeNull();
    setKilled(db, false, t0);
    expect(leaseNextDrop(db, 's1', t0, 'open')?.dropId).toBe('doc');
  });

  test('under finishing_only a doctor drop leases after finishing work; implement and crew wait', () => {
    // An operator-requested readiness check (one Claude call plus the zone's gates): the throttle holds new
    // work, not the check that tells the operator whether the zone can run it.
    queue('doc', 'doctor', -9000);
    queue('c1', 'crew-lead', -8000);
    const item = upsertWorkItem(db, {
      dropZoneId: 'main',
      issueNumber: 77,
      title: 't',
      body: 'b',
      author: 'a',
      priority: 0,
      isFix: false,
      issueCreatedAt: t0.toISOString(),
    });
    insertDrop(db, {
      id: 'r1',
      dropZoneId: 'main',
      workItemId: item.id,
      role: 'review',
      state: 'queued',
      createdAt: plus(t0, 5000).toISOString(),
    });
    expect(leaseNextDrop(db, 's1', t0, 'finishing_only')?.dropId).toBe('r1');
    expect(leaseNextDrop(db, 's1', t0, 'finishing_only')?.dropId).toBe('doc');
    expect(leaseNextDrop(db, 's1', t0, 'finishing_only')).toBeNull();
    expect(getDrop(db, 'd1')?.state).toBe('queued');
    expect(getDrop(db, 'c1')?.state).toBe('queued');
  });

  test('doctorMayLease: open, finishing_only and override only', () => {
    const gates = [
      'open',
      'finishing_only',
      'override',
      'closed',
      'stopped',
      'probe',
      'credits_resume',
    ] as const;
    expect(gates.filter(doctorMayLease)).toEqual(['open', 'finishing_only', 'override']);
  });

  test('the usage probe never selects a doctor drop', () => {
    db.prepare("UPDATE drops SET state = 'succeeded' WHERE id = 'd1'").run();
    queue('doc', 'doctor', 0);
    expect(leaseNextDrop(db, 's1', t0, 'probe')).toBeNull();
    expect(getUsageState(db).probeDropId).toBeNull();
    expect(getDrop(db, 'doc')?.state).toBe('queued');
  });
});

describe('stick capabilities, per zone', () => {
  const m3 = { capabilities: [], imagePolicy: 'allowlist' as const };

  test('zoneRequirements: egress-v1 unless egress is off; image-verify-v1 and signed when required', () => {
    const req = (zone: Parameters<typeof zoneRequirements>[0], signed?: boolean) => {
      const r = zoneRequirements(zone, signed === undefined ? {} : { requireSignedImages: signed });
      return { caps: [...r.caps].sort(), signed: r.signed };
    };
    expect(req(makeZone())).toEqual({ caps: [], signed: false });
    expect(req(makeZone({ egress: { mode: 'off' } }))).toEqual({ caps: [], signed: false });
    expect(req(makeZone({ egress: { mode: 'monitor' } }))).toEqual({
      caps: ['egress-v1'],
      signed: false,
    });
    expect(req(makeZone({ egress: { mode: 'enforce' } }), true)).toEqual({
      caps: ['egress-v1', 'image-verify-v1'],
      signed: true,
    });
    expect(req(makeZone(), false)).toEqual({ caps: [], signed: false });
    // A zone can only strengthen the install-wide setting, never weaken it.
    expect(req(makeZone({ requireSignedImages: true }), false)).toEqual({
      caps: ['image-verify-v1'],
      signed: true,
    });
    expect(req(makeZone({ requireSignedImages: false }), true)).toEqual({
      caps: ['image-verify-v1'],
      signed: true,
    });
  });

  test('missingFor names each missing capability and a policy that is not signed', () => {
    const need = zoneRequirements(makeZone({ egress: { mode: 'enforce' } }), {
      requireSignedImages: true,
    });
    expect(missingFor(m3, need)).toEqual(['egress-v1', 'image-verify-v1', 'image-policy:signed']);
    expect(
      missingFor({ capabilities: ['image-verify-v1', 'egress-v1'], imagePolicy: 'signed' }, need),
    ).toEqual([]);
    expect(
      missingFor(
        { capabilities: ['egress-v1', 'image-verify-v1'], imagePolicy: 'allowlist' },
        need,
      ),
    ).toEqual(['image-policy:signed']);
    // An unknown capability string never satisfies a requirement it doesn't name.
    expect(
      missingFor(
        { capabilities: ['egress-v2'], imagePolicy: 'allowlist' },
        zoneRequirements(makeZone({ egress: { mode: 'monitor' } }), {}),
      ),
    ).toEqual(['egress-v1']);
    expect(missingFor(m3, zoneRequirements(makeZone(), {}))).toEqual([]);
  });

  describe('the egress ceiling (#780)', () => {
    const zone = (mode: 'off' | 'monitor' | 'enforce', allow: string[] = []) =>
      makeZone({ egress: { mode, allow } });
    const stick = (egressCeiling: string[] | null | undefined) => ({
      capabilities: ['egress-v1'],
      imagePolicy: 'allowlist' as const,
      ...(egressCeiling === undefined ? {} : { egressCeiling }),
    });
    const ceiling = ['api.anthropic.com', 'github.com', 'registry.npmjs.org'];

    test("zoneRequirements carries what egressFor gives the zone's drops", () => {
      expect(zoneRequirements(zone('off'), {}).egress).toBeUndefined();
      expect(zoneRequirements(zone('enforce', ['Registry.npmjs.org']), {}).egress).toEqual({
        mode: 'enforce',
        allow: ['api.anthropic.com', 'github.com', 'registry.npmjs.org'],
      });
      // The preset's hosts are in it too.
      expect(
        zoneRequirements(makeZone({ preset: 'go', egress: { mode: 'enforce' } }), {}).egress?.allow,
      ).toContain('proxy.golang.org');
    });

    test('a stick with no ceiling (null or none sent) is judged as before', () => {
      const need = zoneRequirements(zone('monitor', ['anything.example.com']), {});
      expect(missingFor(stick(null), need)).toEqual([]);
      expect(missingFor(stick(undefined), need)).toEqual([]);
    });

    test('hosts outside the ceiling are named; a covered zone is runnable', () => {
      expect(missingFor(stick(ceiling), zoneRequirements(zone('enforce'), {}))).toEqual([]);
      expect(
        missingFor(
          stick(ceiling),
          zoneRequirements(zone('enforce', ['registry.npmjs.org', 'gitlab.example.com']), {}),
        ),
      ).toEqual(['egress-ceiling:gitlab.example.com']);
    });

    test('monitor, or off, with a ceiling: egress-ceiling:mode', () => {
      expect(missingFor(stick(ceiling), zoneRequirements(zone('monitor'), {}))).toEqual([
        'egress-ceiling:mode',
      ]);
      expect(missingFor(stick(ceiling), zoneRequirements(zone('off'), {}))).toEqual([
        'egress-ceiling:mode',
      ]);
    });

    test('at most 3 hosts, each cut to 100 characters, then +N', () => {
      const long = `${'a'.repeat(120)}.example.com`;
      const need = zoneRequirements(
        zone('enforce', ['a.example.com', long, 'c.example.com', 'd.example.com', 'e.example.com']),
        {},
      );
      expect(missingFor(stick(ceiling), need)).toEqual([
        `egress-ceiling:a.example.com+${'a'.repeat(100)}+c.example.com+2`,
      ]);
    });

    test('a lone host named mode is not read as the mode case', () => {
      const item = missingFor(stick(ceiling), zoneRequirements(zone('enforce', ['mode']), {}));
      expect(item).toEqual(['egress-ceiling:mode+']);
      expect(item).not.toEqual(['egress-ceiling:mode']);
      expect(missingWords(item[0]!)).toBe("mode in the stick's JM_EGRESS_CEILING");
    });

    test('invalid ceiling entries (a bare *, an IP) cover nothing', () => {
      const need = zoneRequirements(zone('enforce', ['gitlab.example.com']), {});
      expect(missingFor(stick(['*', '203.0.113.7', '*.*']), need)).toEqual([
        'egress-ceiling:api.anthropic.com+github.com+gitlab.example.com',
      ]);
      // An empty ceiling (what an unparseable stored one reads as) covers nothing either.
      expect(missingFor(stick([]), need)).toEqual([
        'egress-ceiling:api.anthropic.com+github.com+gitlab.example.com',
      ]);
    });
  });

  describe('a GitLab zone needs clone-v1 (#862)', () => {
    const gitlab = makeZone({ forge: 'gitlab', gitlab: { baseUrl: 'https://gitlab.example.com' } });

    test('zoneRequirements adds clone-v1 for a GitLab zone, never for a GitHub one', () => {
      expect([...zoneRequirements(gitlab, {}).caps]).toEqual(['clone-v1']);
      expect([...zoneRequirements(makeZone(), {}).caps]).toEqual([]);
      expect([...zoneRequirements(makeZone({ forge: 'github' }), {}).caps]).toEqual([]);
      expect(
        [...zoneRequirements({ ...gitlab, egress: { mode: 'enforce' } }, {}).caps].sort(),
      ).toEqual(['clone-v1', 'egress-v1']);
    });

    test('missingFor reports clone-v1 for a GitLab zone and not for a GitHub zone', () => {
      expect(missingFor(m3, zoneRequirements(gitlab, {}))).toEqual(['clone-v1']);
      expect(missingFor(m3, zoneRequirements(makeZone(), {}))).toEqual([]);
      expect(
        missingFor(
          { capabilities: ['clone-v1'], imagePolicy: 'allowlist' },
          zoneRequirements(gitlab, {}),
        ),
      ).toEqual([]);
    });

    test('a stick lacking clone-v1 is leased no drop of a GitLab zone, in any role', () => {
      upsertDropZone(db, {
        id: 'gl',
        repo: 'grp/sub/proj',
        defaultBranch: 'main',
        configJson: '{}',
      });
      const roles = ['implement', 'heal', 'resolve', 'review', 'crew-lead', 'doctor'] as const;
      roles.forEach((role, i) => {
        const w = upsertWorkItem(db, {
          dropZoneId: 'gl',
          issueNumber: 7 + i,
          title: 't',
          body: 'b',
          author: 'a',
          priority: 0,
          isFix: false,
          issueCreatedAt: t0.toISOString(),
        });
        insertDrop(db, {
          id: `gl-${role}`,
          dropZoneId: 'gl',
          workItemId: role === 'doctor' || role === 'crew-lead' ? null : w.id,
          role,
          state: 'queued',
          createdAt: plus(t0, -60_000 - i).toISOString(),
        });
      });
      db.prepare("UPDATE drops SET state = 'succeeded' WHERE id = 'd1'").run();
      const zones = [
        { id: 'gl', z: { ...gitlab, id: 'gl' } },
        { id: 'main', z: makeZone() },
      ];
      const exclude = zones
        .filter(({ z }) => missingFor(m3, zoneRequirements(z, {})).length > 0)
        .map(({ id }) => id);
      expect(exclude).toEqual(['gl']);
      expect(leaseNextDrop(db, 's1', t0, 'open', exclude)).toBeNull();
      for (const role of roles) expect(getDrop(db, `gl-${role}`)?.state, role).toBe('queued');
      // A stick with clone-v1 excludes nothing and leases them.
      const able = { capabilities: ['clone-v1'], imagePolicy: 'allowlist' as const };
      expect(zones.filter(({ z }) => missingFor(able, zoneRequirements(z, {})).length > 0)).toEqual(
        [],
      );
      expect(leaseNextDrop(db, 's1', t0, 'open', [])?.dropId).toMatch(/^gl-/);
    });
  });

  describe('a zone with egress.private needs egress-private-v1 (#897)', () => {
    const gitlab = makeZone({ forge: 'gitlab', gitlab: { baseUrl: 'https://gitlab.example.com' } });
    const withPrivate = (mode: 'off' | 'monitor' | 'enforce', priv?: string[]) => ({
      ...gitlab,
      egress: {
        mode,
        allow: ['gitlab.example.com'],
        ...(priv === undefined ? {} : { private: priv }),
      },
    });

    test.each(['monitor', 'enforce'] as const)(
      'required for a GitLab zone with egress.private under %s',
      (mode) => {
        expect(
          [...zoneRequirements(withPrivate(mode, ['gitlab.example.com']), {}).caps].sort(),
        ).toEqual(['clone-v1', 'egress-private-v1', 'egress-v1']);
      },
    );

    test('not required with mode off, without the setting, or for a GitHub zone', () => {
      expect([...zoneRequirements(withPrivate('off', ['gitlab.example.com']), {}).caps]).toEqual([
        'clone-v1',
      ]);
      expect([...zoneRequirements(withPrivate('enforce'), {}).caps].sort()).toEqual([
        'clone-v1',
        'egress-v1',
      ]);
      expect([...zoneRequirements(withPrivate('enforce', []), {}).caps].sort()).toEqual([
        'clone-v1',
        'egress-v1',
      ]);
      expect([
        ...zoneRequirements(makeZone({ egress: { mode: 'enforce', allow: [] } }), {}).caps,
      ]).toEqual(['egress-v1']);
    });

    test('a stick with egress-v1 and clone-v1 but not egress-private-v1 is passed over', () => {
      const need = zoneRequirements(withPrivate('enforce', ['gitlab.example.com']), {});
      const older = { capabilities: ['egress-v1', 'clone-v1'], imagePolicy: 'allowlist' as const };
      expect(missingFor(older, need)).toEqual(['egress-private-v1']);
      expect(
        missingFor(
          { ...older, capabilities: ['egress-v1', 'egress-private-v1', 'clone-v1'] },
          need,
        ),
      ).toEqual([]);
    });
  });

  describe('a GitLab zone on a port other than 443 needs egress-ports-v1 (#915)', () => {
    const at = (baseUrl: string, mode: 'off' | 'monitor' | 'enforce') =>
      makeZone({
        forge: 'gitlab',
        gitlab: { baseUrl },
        egress: { mode, allow: ['gitlab.example.com'] },
      });

    test.each(['monitor', 'enforce'] as const)('required for an 8443 zone under %s', (mode) => {
      expect(
        [...zoneRequirements(at('https://gitlab.example.com:8443', mode), {}).caps].sort(),
      ).toEqual(['clone-v1', 'egress-ports-v1', 'egress-v1']);
    });

    test('not required on port 443, for a GitHub zone, or with egress off', () => {
      for (const url of ['https://gitlab.example.com', 'https://gitlab.example.com:443']) {
        expect([...zoneRequirements(at(url, 'enforce'), {}).caps].sort()).toEqual([
          'clone-v1',
          'egress-v1',
        ]);
      }
      expect([
        ...zoneRequirements(makeZone({ egress: { mode: 'enforce', allow: [] } }), {}).caps,
      ]).toEqual(['egress-v1']);
      expect([...zoneRequirements(at('https://gitlab.example.com:8443', 'off'), {}).caps]).toEqual([
        'clone-v1',
      ]);
    });

    test('a stick without egress-ports-v1 is passed over', () => {
      const need = zoneRequirements(at('https://gitlab.example.com:8443', 'enforce'), {});
      const older = { capabilities: ['egress-v1', 'clone-v1'], imagePolicy: 'allowlist' as const };
      expect(missingFor(older, need)).toEqual(['egress-ports-v1']);
      expect(
        missingFor({ ...older, capabilities: ['egress-v1', 'egress-ports-v1', 'clone-v1'] }, need),
      ).toEqual([]);
    });
  });

  describe('a GitLab zone with gitlab.caCert needs gitlab-ca-v1 (#931)', () => {
    const PEM = '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n';
    const at = (mode: 'off' | 'monitor' | 'enforce', caCert?: string) =>
      makeZone({
        forge: 'gitlab',
        gitlab: {
          baseUrl: 'https://gitlab.example.com',
          ...(caCert === undefined ? {} : { caCert }),
        },
        egress: { mode, allow: ['gitlab.example.com'] },
      });
    const caps = (z: Parameters<typeof zoneRequirements>[0]) =>
      [...zoneRequirements(z, {}).caps].sort();

    test('required with egress off', () => {
      expect(caps(at('off', PEM))).toEqual(['clone-v1', 'gitlab-ca-v1']);
    });

    test.each(['monitor', 'enforce'] as const)('required with egress %s', (mode) => {
      expect(caps(at(mode, PEM))).toEqual(['clone-v1', 'egress-v1', 'gitlab-ca-v1']);
    });

    test('without the setting, and for a GitHub zone, the requirements are as before', () => {
      expect(caps(at('off'))).toEqual(['clone-v1']);
      expect(caps(at('enforce'))).toEqual(['clone-v1', 'egress-v1']);
      expect(caps(at('enforce', ''))).toEqual(['clone-v1', 'egress-v1']);
      expect(caps(makeZone())).toEqual([]);
      expect(caps(makeZone({ egress: { mode: 'enforce', allow: [] } }))).toEqual(['egress-v1']);
      // A GitHub zone never needs it, even with a stray gitlab block.
      expect(
        caps(
          makeZone({
            forge: 'github',
            gitlab: { baseUrl: 'https://gitlab.example.com', caCert: PEM },
          }),
        ),
      ).toEqual([]);
    });

    test('a stick without gitlab-ca-v1 is passed over and leased no drop of the zone', () => {
      const need = zoneRequirements(at('off', PEM), {});
      const older = { capabilities: ['clone-v1'], imagePolicy: 'allowlist' as const };
      expect(missingFor(older, need)).toEqual(['gitlab-ca-v1']);
      expect(missingFor({ ...older, capabilities: ['clone-v1', 'gitlab-ca-v1'] }, need)).toEqual(
        [],
      );
      upsertDropZone(db, { id: 'ca', repo: 'grp/proj', defaultBranch: 'main', configJson: '{}' });
      const w = upsertWorkItem(db, {
        dropZoneId: 'ca',
        issueNumber: 31,
        title: 't',
        body: 'b',
        author: 'a',
        priority: 0,
        isFix: false,
        issueCreatedAt: t0.toISOString(),
      });
      insertDrop(db, {
        id: 'ca-1',
        dropZoneId: 'ca',
        workItemId: w.id,
        role: 'implement',
        state: 'queued',
        createdAt: plus(t0, -60_000).toISOString(),
      });
      db.prepare("UPDATE drops SET state = 'succeeded' WHERE id = 'd1'").run();
      const zones = [
        { id: 'ca', z: { ...at('off', PEM), id: 'ca' } },
        { id: 'main', z: makeZone() },
      ];
      const excluded = (st: typeof older) =>
        zones
          .filter(({ z }) => missingFor(st, zoneRequirements(z, {})).length > 0)
          .map((z) => z.id);
      expect(excluded(older)).toEqual(['ca']);
      expect(leaseNextDrop(db, 's1', t0, 'open', excluded(older))).toBeNull();
      expect(getDrop(db, 'ca-1')?.state).toBe('queued');
      const able = { ...older, capabilities: ['clone-v1', 'gitlab-ca-v1'] };
      expect(excluded(able)).toEqual([]);
      expect(leaseNextDrop(db, 's1', t0, 'open', excluded(able))?.dropId).toBe('ca-1');
    });
  });

  function secondZone() {
    upsertDropZone(db, {
      id: 'locked',
      repo: 'octo/locked',
      defaultBranch: 'main',
      configJson: '{}',
    });
    const w = upsertWorkItem(db, {
      dropZoneId: 'locked',
      issueNumber: 9,
      title: 't',
      body: 'b',
      author: 'a',
      priority: 0,
      isFix: false,
      issueCreatedAt: t0.toISOString(),
    });
    // Older than d1, so it would lease first if it were not excluded.
    insertDrop(db, {
      id: 'x1',
      dropZoneId: 'locked',
      workItemId: w.id,
      role: 'implement',
      state: 'queued',
      createdAt: plus(t0, -60_000).toISOString(),
    });
  }

  test('an excluded zone is skipped and its drop stays queued, untouched', () => {
    secondZone();
    expect(leaseNextDrop(db, 's1', t0, 'open', ['locked'])).toEqual({ dropId: 'd1', epoch: 1 });
    expect(leaseNextDrop(db, 's1', t0, 'open', ['locked'])).toBeNull();
    expect(getDrop(db, 'x1')).toMatchObject({
      state: 'queued',
      stickId: null,
      epoch: 0,
      leaseExpiresAt: null,
      startedAt: null,
    });
    // Without the exclusion the older drop leases first.
    expect(leaseNextDrop(db, 's1', t0, 'open')?.dropId).toBe('x1');
  });

  test('a probe never picks a drop from an excluded zone', () => {
    secondZone();
    db.prepare("UPDATE drops SET state = 'succeeded' WHERE id = 'd1'").run();
    expect(leaseNextDrop(db, 's1', t0, 'probe', ['locked'])).toBeNull();
    expect(getUsageState(db).probeDropId).toBeNull();
    expect(getDrop(db, 'x1')?.state).toBe('queued');
    setUsageState(db, { probeDropId: null }, t0);
    expect(leaseNextDrop(db, 's1', t0, 'probe')?.dropId).toBe('x1');
  });

  test('a credits resume never picks a drop from an excluded zone', () => {
    secondZone();
    const bound = getDrop(db, 'x1')?.workItemId ?? null;
    setUsageState(db, { overageResumeWorkItemId: bound }, t0);
    expect(leaseNextDrop(db, 's1', t0, 'credits_resume', ['locked'])).toBeNull();
    expect(leaseNextDrop(db, 's1', t0, 'credits_resume')?.dropId).toBe('x1');
  });
});

describe('pending pushes', () => {
  const SHA = 'a'.repeat(40);
  const HOUR = 3_600_000;

  /** d1 as the result route leaves it: push_pending on s1 at epoch 1, deadline `deadlineMs` after t0. */
  function pendingPush(o: { role?: string; headSha?: string | null; deadlineMs?: number } = {}) {
    updateDrop(db, 'd1', {
      role: o.role ?? 'implement',
      state: 'push_pending',
      stickId: 's1',
      epoch: 1,
      headSha: o.headSha ?? null,
      pushKind: 'final',
      pushExpectSha: SHA,
      pushDeadline: plus(t0, o.deadlineMs ?? 24 * HOUR).toISOString(),
      resultJson: JSON.stringify({ status: 'completed', headSha: SHA, gates: [] }),
      runningAt: t0.toISOString(),
      finishedAt: t0.toISOString(),
      usageApplied: 1,
    });
  }
  const liveGrants = (): number =>
    (
      db.prepare('SELECT COUNT(*) AS n FROM push_tokens WHERE revoked_at IS NULL').get() as {
        n: number;
      }
    ).n;
  const drops = () =>
    db
      .prepare('SELECT id, state, head_sha AS headSha FROM drops ORDER BY created_at, rowid')
      .all() as { id: string; state: string; headSha: string | null }[];

  test('engageKill leaves pending pushes in place', () => {
    pendingPush();
    expect(engageKill(db, t0)).toEqual({ cancelled: 0 });
    expect(getDrop(db, 'd1')).toMatchObject({ state: 'push_pending', pushKind: 'final' });
  });

  test('retention never expires while killed, and release credits the pause', () => {
    pendingPush({ deadlineMs: HOUR });
    engageKill(db, plus(t0, 30 * 60_000));
    // Long past the deadline, but the switch is on.
    expireLeases(db, plus(t0, 5 * HOUR));
    expect(getDrop(db, 'd1')?.state).toBe('push_pending');
    // Released after 4 h 30 min engaged: the deadline moves out by exactly that.
    expect(releaseKill(db, plus(t0, 5 * HOUR))).toBe(4.5 * HOUR);
    expect(getDrop(db, 'd1')?.pushDeadline).toBe(plus(t0, 5.5 * HOUR).toISOString());
    expireLeases(db, plus(t0, 5.5 * HOUR - 1));
    expect(getDrop(db, 'd1')?.state).toBe('push_pending');
    expireLeases(db, plus(t0, 5.5 * HOUR + 1));
    expect(getDrop(db, 'd1')?.state).toBe('lost');
    // A release with the switch already off credits nothing.
    pendingPush({ deadlineMs: 6 * HOUR });
    expect(releaseKill(db, plus(t0, 6 * HOUR))).toBe(0);
    expect(getDrop(db, 'd1')?.pushDeadline).toBe(plus(t0, 6 * HOUR).toISOString());
  });

  test('retention expiry requeues the item for a charged resume', () => {
    pendingPush({ headSha: 'prior1', deadlineMs: HOUR });
    reserveGrant(db, 'd1', 1, t0);
    expect(expireLeases(db, plus(t0, HOUR + 1))).toBe(1);
    const d = getDrop(db, 'd1');
    expect(d).toMatchObject({ state: 'lost', runningAt: null });
    expect(d?.finishedAt).toBe(plus(t0, HOUR + 1).toISOString());
    expect(liveGrants()).toBe(0);
    expect(listEvents(db, 'd1').map((e) => e.data)).toContainEqual({
      message: 'push retention expired',
    });
    // Back to ready: the reconciler's charged resume picks the pushed commit up from the branch.
    expect(activeDropFor(db, 1)).toBeUndefined();
    expect(workItem(db, 1).state).toBe('ready');
    // Given up on: never reclaimable, so a salvage can't bring it back.
    expect(reclaimableDropFor(db, 1, plus(t0, HOUR + 2))).toBeUndefined();
  });

  test('retention expiry with nothing pushed yet sends the item back to ready', () => {
    pendingPush({ deadlineMs: HOUR });
    expireLeases(db, plus(t0, HOUR + 1));
    expect(getDrop(db, 'd1')?.state).toBe('lost');
    expect(activeDropFor(db, 1)).toBeUndefined();
    expect(workItem(db, 1).state).toBe('ready');
  });

  test('retention expiry leaves heal and resolve items pr_open', () => {
    for (const role of ['heal', 'resolve']) {
      db = seedQueuedDrop();
      setWorkItemState(db, 1, 'pr_open');
      pendingPush({ role, headSha: 'prhead', deadlineMs: HOUR });
      expireLeases(db, plus(t0, HOUR + 1));
      expect(getDrop(db, 'd1')?.state, role).toBe('lost');
      expect(activeDropFor(db, 1), role).toBeUndefined();
      expireLeases(db, plus(t0, 2 * HOUR));
      expect(workItem(db, 1).state, role).toBe('pr_open');
    }
  });

  test('a lost running drop holds its item for the reclaim window', () => {
    leaseNextDrop(db, 's1', t0, 'open');
    heartbeat(db, 'd1', 's1', 1, plus(t0, 10_000));
    const lostAt = plus(t0, 71_000);
    expect(expireLeases(db, lostAt)).toBe(1);
    expect(reclaimableDropFor(db, 1, lostAt)?.id).toBe('d1');
    // Past the lost grace, still within the window: the item holds.
    expireLeases(db, plus(lostAt, 5 * 60_000));
    expect(workItem(db, 1).state).toBe('in_flight');
    expireLeases(db, plus(lostAt, 15 * 60_000));
    expect(workItem(db, 1).state).toBe('in_flight');
    // The window has passed: it requeues as today.
    expect(reclaimableDropFor(db, 1, plus(lostAt, 15 * 60_000 + 1))).toBeUndefined();
    expireLeases(db, plus(lostAt, 15 * 60_000 + 1));
    expect(workItem(db, 1).state).toBe('ready');
  });

  test('a drop lost before it ever ran requeues after the lost grace, as today', () => {
    leaseNextDrop(db, 's1', t0, 'open');
    expireLeases(db, plus(t0, 61_000));
    expect(reclaimableDropFor(db, 1, plus(t0, 61_000))).toBeUndefined();
    expireLeases(db, plus(t0, 181_000));
    expect(workItem(db, 1).state).toBe('ready');
  });

  test('server restart: pending pushes survive and running drops get a lease period', () => {
    leaseNextDrop(db, 's1', t0, 'open');
    heartbeat(db, 'd1', 's1', 1, plus(t0, 10_000));
    db.prepare(
      `INSERT INTO work_items (drop_zone_id, issue_number, title, body, author, issue_created_at, updated_at, state)
       VALUES ('main', 2, 't', 'b', 'a', 'x', 'x', 'in_flight')`,
    ).run();
    insertDrop(db, {
      id: 'p1',
      dropZoneId: 'main',
      workItemId: 2,
      role: 'implement',
      state: 'queued',
      createdAt: t0.toISOString(),
    });
    const deadline = plus(t0, 24 * HOUR).toISOString();
    updateDrop(db, 'p1', {
      state: 'push_pending',
      stickId: 's1',
      epoch: 1,
      pushKind: 'final',
      pushDeadline: deadline,
      runningAt: t0.toISOString(),
      finishedAt: t0.toISOString(),
    });
    // The server was down for an hour: its first run after startup.
    const back = plus(t0, HOUR);
    const expire = leaseExpirer(db);
    expect(expire(back)).toBe(0);
    expect(getDrop(db, 'd1')).toMatchObject({
      state: 'running',
      leaseExpiresAt: plus(back, 60_000).toISOString(),
    });
    expect(getDrop(db, 'p1')).toMatchObject({
      state: 'push_pending',
      pushDeadline: deadline,
      leaseExpiresAt: null,
    });
    // Regular ticks: the pending push stays; the running drop is lost only if it stays silent.
    expect(expire(plus(back, 10_000))).toBe(0);
    expect(expire(plus(back, 61_000))).toBe(1);
    expect(drops()).toEqual([
      { id: 'd1', state: 'lost', headSha: null },
      { id: 'p1', state: 'push_pending', headSha: null },
    ]);
  });
});

describe('a lost drop gives its attempt back (#1085)', () => {
  const MIN = 60_000;
  const budgets = {
    ...makeZone().budgets,
    maxHeal: 10,
    maxReviewRepeat: 10,
    maxResolve: 10,
    maxResolveTotal: 20,
  };
  type Key = 'review' | 'heal' | 'resolve';
  const counters = () =>
    Object.fromEntries(
      ATTEMPT_KEYS.filter((k) => k !== 'lost').map((k) => [k, getAttempts(db, 1, k).count]),
    );
  const lostCount = () => getAttempts(db, 1, 'lost').count;
  let n = 0;
  /** A charged `key` drop of item 1, leased to s1 at `at`. */
  function chargedDrop(key: Key, at: Date, fp = 'fp'): string {
    const id = `x${++n}`;
    const charge = chargeBudget(db, 1, key, fp, budgets);
    if (!charge.ok) throw new Error(charge.reason);
    insertDrop(
      db,
      {
        id,
        dropZoneId: 'main',
        workItemId: 1,
        role: key,
        state: 'queued',
        prNumber: 1,
        headSha: 'h1',
        chargedKey: charge.charged.join(','),
      },
      at,
    );
    expect(leaseNextDrop(db, 's1', at, 'open')?.dropId).toBe(id);
    return id;
  }
  /** One drop of item 1, from charge to its end, an hour after the previous one. */
  function runDrop(key: Key, end: 'lost' | 'succeeded' | 'failed'): string {
    const at = plus(t0, n * 3_600_000);
    const id = chargedDrop(key, at);
    if (end === 'lost') expect(expireLeases(db, plus(at, MIN + 1))).toBe(1);
    else updateDrop(db, id, { state: end, finishedAt: plus(at, MIN).toISOString() });
    return id;
  }

  beforeEach(() => {
    n = 0;
    db.prepare('DELETE FROM drops').run();
    setWorkItemState(db, 1, 'pr_open');
  });

  test.each(['review', 'heal', 'resolve'] as const)(
    'a charged %s drop that expires leaves the counters as before its charge',
    (key) => {
      // Something already spent, so a refund to 0 would not pass by accident.
      chargeBudget(db, 1, key, 'fp', budgets);
      const before = counters();
      runDrop(key, 'lost');
      expect(getDrop(db, 'x1')?.state).toBe('lost');
      expect(counters()).toEqual(before);
      expect(lostCount()).toBe(1);
    },
  );

  test('expiry running twice over the same lost drop refunds it once', () => {
    const before = counters();
    runDrop('heal', 'lost');
    expect(counters()).toEqual(before);
    expireLeases(db, plus(t0, 2 * MIN));
    expireLeases(db, plus(t0, 30 * MIN));
    expect(counters()).toEqual(before);
    expect(lostCount()).toBe(1);
  });

  test('the sixth lost drop in a row is not refunded', () => {
    for (let i = 0; i < MAX_LOST_REFUNDS; i++) runDrop('heal', 'lost');
    expect(getAttempts(db, 1, 'heal').count).toBe(0);
    expect(lostCount()).toBe(MAX_LOST_REFUNDS);
    runDrop('heal', 'lost');
    expect(getAttempts(db, 1, 'heal').count).toBe(1);
    expect(lostCount()).toBe(MAX_LOST_REFUNDS);
  });

  test('lost, lost, succeeded, lost: the count of lost ones reads 1', () => {
    runDrop('heal', 'lost');
    runDrop('heal', 'lost');
    expect(lostCount()).toBe(2);
    runDrop('heal', 'succeeded');
    expect(lostCount()).toBe(0);
    runDrop('heal', 'lost');
    expect(lostCount()).toBe(1);
    expect(getAttempts(db, 1, 'heal').count).toBe(1);
  });

  test('a drop that failed is not refunded', () => {
    runDrop('heal', 'lost');
    runDrop('heal', 'failed');
    expect(getAttempts(db, 1, 'heal').count).toBe(1);
    expect(lostCount()).toBe(0);
  });

  test('a push whose retention expired is refunded', () => {
    const before = counters();
    const id = chargedDrop('heal', t0);
    updateDrop(db, id, {
      state: 'push_pending',
      pushKind: 'final',
      pushExpectSha: 'a'.repeat(40),
      pushDeadline: plus(t0, 3_600_000).toISOString(),
      resultJson: JSON.stringify({ status: 'completed', headSha: 'a'.repeat(40), gates: [] }),
      runningAt: t0.toISOString(),
      usageApplied: 1,
    });
    expect(getAttempts(db, 1, 'heal').count).toBe(1);
    expect(expireLeases(db, plus(t0, 3_600_001))).toBe(1);
    expect(getDrop(db, id)?.state).toBe('lost');
    expect(counters()).toEqual(before);
    expect(lostCount()).toBe(1);
  });

  test('a refunded lost drop salvaged and lost again is not refunded twice', () => {
    // One heal spent before, so a second refund would show.
    chargeBudget(db, 1, 'heal', 'fp', budgets);
    const before = counters();
    const id = runDrop('heal', 'lost');
    expect(counters()).toEqual(before);
    // Salvaged, as the salvage route leaves it, then its retention runs out.
    const at = plus(t0, 2 * MIN);
    updateDrop(db, id, {
      state: 'push_pending',
      pushKind: 'salvage',
      pushDeadline: plus(at, 3_600_000).toISOString(),
      resultJson: JSON.stringify({ status: 'interrupted', role: 'heal', gates: [] }),
      runningAt: at.toISOString(),
      usageApplied: 1,
    });
    expect(expireLeases(db, plus(at, 3_600_001))).toBe(1);
    expect(getDrop(db, id)?.state).toBe('lost');
    expect(counters()).toEqual(before);
    expect(lostCount()).toBe(1);
  });

  test('a kill-cancelled drop resets the lost streak and is not refunded again when lost', () => {
    chargeBudget(db, 1, 'heal', 'fp', budgets);
    runDrop('heal', 'lost');
    expect(lostCount()).toBe(1);
    const before = counters();
    const id = chargedDrop('heal', plus(t0, 5 * 3_600_000));
    engageKill(db, plus(t0, 5 * 3_600_000 + 1));
    expect(counters()).toEqual(before);
    expect(lostCount()).toBe(0);
    // Salvaged after the kill, then its retention runs out.
    const at = plus(t0, 6 * 3_600_000);
    updateDrop(db, id, {
      state: 'push_pending',
      pushKind: 'salvage',
      pushDeadline: plus(at, 3_600_000).toISOString(),
      resultJson: JSON.stringify({ status: 'interrupted', role: 'heal', gates: [] }),
      runningAt: at.toISOString(),
      usageApplied: 1,
    });
    releaseKill(db, at);
    expect(expireLeases(db, plus(at, 3 * 3_600_000))).toBe(1);
    expect(getDrop(db, id)?.state).toBe('lost');
    expect(counters()).toEqual(before);
    expect(lostCount()).toBe(0);
  });

  test('a salvaged drop ends with its charge in place once', async () => {
    setWorkItemState(db, 1, 'in_flight');
    const charge = chargeBudget(db, 1, 'resume', 'fp', budgets);
    expect(charge.ok).toBe(true);
    insertDrop(
      db,
      { id: 's', dropZoneId: 'main', workItemId: 1, role: 'implement', state: 'queued' },
      t0,
    );
    updateDrop(db, 's', { chargedKey: 'resume' });
    leaseNextDrop(db, 's1', t0, 'open');
    heartbeat(db, 's', 's1', 1, plus(t0, 10_000));
    expireLeases(db, plus(t0, 71_000));
    expect(getAttempts(db, 1, 'resume').count).toBe(0);
    // Salvaged, as the salvage route leaves it, then its push reports back.
    updateDrop(db, 's', {
      state: 'push_pending',
      pushKind: 'salvage',
      pushDeadline: plus(t0, 3_600_000).toISOString(),
      resultJson: JSON.stringify({ status: 'interrupted', role: 'implement', gates: [] }),
      usageApplied: 1,
    });
    const deps = {
      forges: {} as ResultDeps['forges'],
      zone: makeZone({ budgets }),
      secrets: [],
      usageCfg,
    } satisfies ResultDeps;
    const failed = { status: 'failed', role: 'implement', gates: [], reason: 'x' } as const;
    await applyResult(db, deps, 's', failed, plus(t0, 2 * MIN));
    expect(getDrop(db, 's')?.state).toBe('failed');
    expect(getAttempts(db, 1, 'resume').count).toBe(1);
    // Neither a second apply nor another expiry moves it again.
    await applyResult(db, deps, 's', failed, plus(t0, 3 * MIN));
    expireLeases(db, plus(t0, 5 * 3_600_000));
    expect(getAttempts(db, 1, 'resume').count).toBe(1);
    expect(lostCount()).toBe(0);
  });
});
