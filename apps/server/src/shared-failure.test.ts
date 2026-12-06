import { describe, expect, test } from 'vitest';
import type { CheckAnnotation, FailedCheck } from './forge/github.js';
import {
  failureSignature,
  SHARED_FAILURE_MIN_PRS,
  sharedFailureReason,
  sharedFailures,
} from './shared-failure.js';

const check: FailedCheck = { name: 'preflight', conclusion: 'failure', checkRunId: 1 };
const ann = (path: string, startLine: number, message = 'expected 1 to be 2'): CheckAnnotation => ({
  path,
  startLine,
  level: 'failure',
  title: 'AssertionError',
  message,
});
const exit = ann('.github', 1, 'Process completed with exit code 1.');

describe('failureSignature', () => {
  test('check name and sorted unique path:line list', () => {
    expect(
      failureSignature(check, [ann('src/b.test.ts', 9), ann('src/a.test.ts', 177), exit]),
    ).toBe('preflight|src/a.test.ts:177,src/b.test.ts:9');
  });

  test('two annotations out of order give the same signature as in order', () => {
    const a = ann('src/a.test.ts', 177);
    const b = ann('src/a.test.ts', 20, 'another message');
    expect(failureSignature(check, [b, a])).toBe(failureSignature(check, [a, b]));
    expect(failureSignature(check, [a, b, a])).toBe(failureSignature(check, [a, b]));
  });

  test('only exit-code lines: null', () => {
    expect(failureSignature(check, [exit])).toBeNull();
    expect(failureSignature(check, [])).toBeNull();
  });

  test('a different check name at the same location: a different signature', () => {
    const a = [ann('src/a.test.ts', 177)];
    const other = failureSignature({ ...check, name: 'test' }, a);
    expect(other).toBe('test|src/a.test.ts:177');
    expect(other).not.toBe(failureSignature(check, a));
  });
});

describe('sharedFailures', () => {
  const sig = 'preflight|src/a.test.ts:177';
  const row = (prNumber: number, signatures = [sig], itemId = prNumber) => ({
    itemId,
    prNumber,
    headSha: `h${prNumber}`,
    signatures,
  });

  test('the minimum is 3', () => expect(SHARED_FAILURE_MIN_PRS).toBe(3));

  test('3 distinct PRs: reported, PR numbers ascending', () => {
    expect(sharedFailures([row(12), row(3), row(7, [sig, 'other|x:1'])])).toEqual([
      {
        signature: sig,
        check: 'preflight',
        locations: ['src/a.test.ts:177'],
        prNumbers: [3, 7, 12],
      },
    ]);
  });

  test('2 PRs: not reported', () => {
    expect(sharedFailures([row(1), row(2)])).toEqual([]);
  });

  test('3 rows from the same PR number: not reported', () => {
    expect(sharedFailures([row(5, [sig], 1), row(5, [sig], 2), row(5, [sig], 3)])).toEqual([]);
    // Non-vacuous: three distinct PRs with the same rows are reported.
    expect(sharedFailures([row(5, [sig], 1), row(6, [sig], 2), row(7, [sig], 3)])).toHaveLength(1);
  });

  test('sorted by signature; min may be given', () => {
    const b = 'z|b.ts:1,c.ts:2';
    const a = 'a|a.ts:1';
    expect(sharedFailures([row(1, [b, a]), row(2, [b, a])], 2)).toEqual([
      { signature: a, check: 'a', locations: ['a.ts:1'], prNumbers: [1, 2] },
      { signature: b, check: 'z', locations: ['b.ts:1', 'c.ts:2'], prNumbers: [1, 2] },
    ]);
  });

  test('the waiting reason', () => {
    expect(sharedFailureReason('preflight', 5)).toBe(
      'waiting: shared CI failure (preflight) on 5 PRs',
    );
  });
});
