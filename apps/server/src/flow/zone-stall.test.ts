// The pure zone stall check (#1041): every condition must be read true, for an hour.
import { describe, expect, test } from 'vitest';
import { OBJECTIVE_IN_FLIGHT, waitsFor } from '../crew/flush.js';
import {
  type StallPromotion,
  stallLine,
  type ZoneStallFacts,
  zoneStall,
  zoneStallBriefing,
} from './zone-stall.js';

const T0 = '2026-01-01T00:00:00.000Z';
const at = (minutes: number) => new Date(Date.parse(T0) + minutes * 60_000);

const waiting = (number: number, on: StallPromotion['on'] = null): StallPromotion => ({
  key: `k${number}`,
  number,
  wait: on ? waitsFor(on.key, on.number) : OBJECTIVE_IN_FLIGHT,
  on,
});

/** A zone stalled since T0: one parked item, three slots held by waiting promotions. */
const stalled = (o: Partial<ZoneStallFacts> = {}): ZoneStallFacts => ({
  paused: false,
  activeDropRoles: [],
  items: [{ state: 'parked', updatedAt: T0 }],
  freeSlots: 0,
  promotions: [
    waiting(12, { key: 'k10', number: 10, parked: true, briefingId: 345 }),
    waiting(11),
    waiting(13, { key: 'k12', number: 12, parked: false, briefingId: null }),
  ],
  pendingUpdatedAt: ['2025-12-29T00:00:00.000Z'],
  notBefore: null,
  ...o,
});

describe('zoneStall', () => {
  test('a zone stalled for 60 minutes is a stall, its lines in issue order', () => {
    expect(zoneStall(stalled(), at(60))).toEqual({
      since: T0,
      minutes: 60,
      lines: [
        `Crew issue #11 is ${OBJECTIVE_IN_FLIGHT}.`,
        'Crew issue #12 waits for #10 to merge; #10 is parked, see briefing 345.',
        'Crew issue #13 waits for #12 to merge.',
      ],
    });
  });

  test('59 minutes is not yet a stall', () => {
    expect(zoneStall(stalled(), at(59))).toBeNull();
  });

  test('the clock runs from the newest update among items and pending crew issues', () => {
    expect(zoneStall(stalled({ pendingUpdatedAt: [at(30).toISOString()] }), at(89))).toBeNull();
    expect(zoneStall(stalled({ pendingUpdatedAt: [at(30).toISOString()] }), at(90))).not.toBeNull();
  });

  test('no earlier than the last stall briefing was withdrawn', () => {
    expect(zoneStall(stalled({ notBefore: at(10).toISOString() }), at(69))).toBeNull();
    expect(zoneStall(stalled({ notBefore: at(10).toISOString() }), at(70))).not.toBeNull();
  });

  test.each<[string, Partial<ZoneStallFacts>]>([
    ['paused', { paused: true }],
    ['an implement drop running', { activeDropRoles: ['implement'] }],
    ['a diagnose drop queued', { activeDropRoles: ['crew-lead', 'diagnose'] }],
    [
      'a ready item',
      {
        items: [
          { state: 'parked', updatedAt: T0 },
          { state: 'ready', updatedAt: T0 },
        ],
      },
    ],
    ['an item in flight', { items: [{ state: 'in_flight', updatedAt: T0 }] }],
    ['an open PR', { items: [{ state: 'pr_open', updatedAt: T0 }] }],
    ['a free slot', { freeSlots: 1 }],
    ['a promotion with no wait', { promotions: [waiting(11), { ...waiting(12), wait: null }] }],
  ])('%s: never a stall', (_, o) => {
    expect(zoneStall(stalled(o), at(600))).toBeNull();
  });

  test.each<[string, Partial<ZoneStallFacts>]>([
    ['drops', { activeDropRoles: null }],
    ['work items', { items: null }],
    ['slots', { freeSlots: null }],
    ['promotions', { promotions: null }],
    ['pending crew issues', { pendingUpdatedAt: null }],
  ])('a failed read of %s is not a stall', (_, o) => {
    expect(zoneStall(stalled(o), at(600))).toBeNull();
  });

  test('a crew-lead or refute drop running does not prevent a stall', () => {
    expect(zoneStall(stalled({ activeDropRoles: ['crew-lead'] }), at(60))).not.toBeNull();
    expect(zoneStall(stalled({ activeDropRoles: ['refute', 'crew-lead'] }), at(60))).not.toBeNull();
  });

  test('full slots with no waiting promotion: never a stall', () => {
    expect(zoneStall(stalled({ promotions: [] }), at(600))).toBeNull();
  });

  test('nothing to measure from is not a stall', () => {
    expect(zoneStall(stalled({ items: [], pendingUpdatedAt: [] }), at(600))).toBeNull();
  });
});

describe('the zone_stalled text', () => {
  test('a parked after target names its issue and its open briefing', () => {
    expect(stallLine(waiting(12, { key: 'k10', number: 10, parked: true, briefingId: 345 }))).toBe(
      'Crew issue #12 waits for #10 to merge; #10 is parked, see briefing 345.',
    );
  });

  test('a parked target with no open briefing says it is parked and names no briefing', () => {
    const line = stallLine(waiting(12, { key: 'k10', number: 10, parked: true, briefingId: null }));
    expect(line).toBe('Crew issue #12 waits for #10 to merge; #10 is parked.');
    expect(line).not.toMatch(/briefing/);
  });

  test('a target not yet filed is named by its key', () => {
    expect(
      stallLine(waiting(12, { key: 'later', number: null, parked: false, briefingId: null })),
    ).toBe('Crew issue #12 waits for later to merge.');
  });

  test('the briefing: one Noted option, the lines in why, the stall start as sourceRef', () => {
    const s = zoneStall(stalled(), at(75));
    expect(s).not.toBeNull();
    if (!s) return;
    const b = zoneStallBriefing('main', s);
    expect(b).toMatchObject({
      kind: 'zone_stalled',
      subject: 'zone-stalled:main',
      source: 'server',
      sourceRef: T0,
      options: [{ id: 'noted', label: 'Noted', effect: 'none' }],
    });
    expect(b.decision).toContain('75 minutes');
    expect(b.why).toContain(
      'Crew issue #12 waits for #10 to merge; #10 is parked, see briefing 345.',
    );
  });
});
