import { describe, expect, test } from 'vitest';
import { type CiBacklogEntry, ciBacklog } from './ci-backlog.js';
import { stuckChecks } from './decide.js';

const NOW = new Date('2026-12-06T12:00:00Z');
const ago = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000).toISOString();
const cfg = { minutes: 60, prs: 3 };

const entry = (
  prNumber: number,
  minutes: number,
  queued: string[] = ['preflight'],
  requiredChecks: string[] = [],
): CiBacklogEntry => ({ prNumber, queued, requiredChecks, headFirstSeenAt: ago(minutes) });

describe('ciBacklog', () => {
  test('three pull requests waiting on preflight past 60 minutes make a backlog', () =>
    expect(ciBacklog([entry(10, 90), entry(11, 75), entry(12, 61)], NOW, cfg)).toEqual({
      prs: [10, 11, 12],
      checks: ['preflight'],
      oldestMinutes: 90,
    }));

  test('with one head first seen 59 minutes ago only two wait: null', () =>
    expect(ciBacklog([entry(10, 90), entry(11, 75), entry(12, 59)], NOW, cfg)).toBeNull());

  test('a queued check that is not required does not count', () =>
    expect(
      ciBacklog(
        [10, 11, 12].map((n) => entry(n, 120, ['lint'], ['preflight'])),
        NOW,
        cfg,
      ),
    ).toBeNull());

  test('0 minutes turns the check off whatever the input', () =>
    expect(
      ciBacklog([entry(10, 900), entry(11, 900), entry(12, 900)], NOW, { minutes: 0, prs: 2 }),
    ).toBeNull());

  test('a head first seen exactly cfg.minutes ago counts; a minute less does not', () => {
    expect(ciBacklog([entry(1, 60), entry(2, 60), entry(3, 60)], NOW, cfg)).toEqual({
      prs: [1, 2, 3],
      checks: ['preflight'],
      oldestMinutes: 60,
    });
    expect(ciBacklog([entry(1, 60), entry(2, 60), entry(3, 59)], NOW, cfg)).toBeNull();
  });

  test('exactly cfg.prs waiting raises; one fewer is null', () => {
    const two = [entry(5, 70), entry(4, 80)];
    expect(ciBacklog(two, NOW, { minutes: 60, prs: 2 })).toEqual({
      prs: [4, 5],
      checks: ['preflight'],
      oldestMinutes: 80,
    });
    expect(ciBacklog(two, NOW, { minutes: 60, prs: 3 })).toBeNull();
  });

  test('a pull request with no queued check never waits', () =>
    expect(ciBacklog([entry(1, 90), entry(2, 90), entry(3, 90, [])], NOW, cfg)).toBeNull());

  test('the required-check filter keeps only required queued checks (skipping it would raise)', () => {
    const entries = [10, 11, 12].map((n) => entry(n, 90, ['lint'], ['preflight']));
    expect(ciBacklog(entries, NOW, cfg)).toBeNull();
    // Without the filter every queued check counts: the same lint queue would raise.
    const unfiltered = [10, 11, 12].map((n) => entry(n, 90, ['lint'], []));
    expect(ciBacklog(unfiltered, NOW, cfg)?.checks).toEqual(['lint']);
    // A required check queued beside it is the only one named.
    const both = [10, 11, 12].map((n) => entry(n, 90, ['lint', 'preflight'], ['preflight']));
    expect(ciBacklog(both, NOW, cfg)?.checks).toEqual(['preflight']);
  });

  test('check names repeated across pull requests appear once, sorted', () =>
    expect(
      ciBacklog(
        [entry(3, 61, ['zeta', 'build']), entry(1, 62, ['build']), entry(2, 63, ['alpha', 'zeta'])],
        NOW,
        cfg,
      ),
    ).toEqual({ prs: [1, 2, 3], checks: ['alpha', 'build', 'zeta'], oldestMinutes: 63 }));

  test('the oldest wait is floored to whole minutes', () =>
    expect(
      ciBacklog(
        [1, 2, 3].map((n) => ({
          prNumber: n,
          queued: ['preflight'],
          requiredChecks: [],
          headFirstSeenAt: new Date(NOW.getTime() - (90 * 60_000 + 59_000)).toISOString(),
        })),
        NOW,
        cfg,
      )?.oldestMinutes,
    ).toBe(90));

  test('an empty entry list is null', () => expect(ciBacklog([], NOW, cfg)).toBeNull());
});

describe('stuckChecks, shared with decide step 26', () => {
  test('required checks given: only queued required checks', () =>
    expect(stuckChecks(['lint', 'preflight'], ['preflight'])).toEqual(['preflight']));
  test('no required checks: every queued check', () =>
    expect(stuckChecks(['lint', 'preflight'], [])).toEqual(['lint', 'preflight']));
  test('nothing queued: none', () => expect(stuckChecks(undefined, ['preflight'])).toEqual([]));
});
