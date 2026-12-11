import { expect, test } from 'vitest';
import { ciOnlyOses, storedCiRunnerFacts } from '../payloads.js';
import { ciHealInput } from './decide.js';

const macJob = {
  name: 'test-macos',
  conclusion: 'failure',
  checkRunId: 1,
  app: 'github-actions',
  runner: { os: 'macOS' as const, labels: ['macos-14'] },
  url: 'https://github.test/o/r/actions/runs/1/job/1',
};

test('a failed check without runner facts stops the CI-only reading (#1035)', () => {
  const input = ciHealInput([
    macJob,
    // An Actions job whose job read failed, or a commit status: no runner, no url.
    { name: 'test-linux', conclusion: 'failure', checkRunId: 2, app: 'github-actions' },
  ]);
  expect(input.ciRunnersPartial).toBe(true);
  expect(input.ciRunners?.map((r) => r.check)).toEqual(['test-macos']);
  expect(storedCiRunnerFacts(JSON.parse(JSON.stringify(input))).oses).toEqual([]);
});

test('every failed check with runner facts: CI-only as before (#990)', () => {
  const input = ciHealInput([macJob]);
  expect(input).not.toHaveProperty('ciRunnersPartial');
  expect(storedCiRunnerFacts(input).oses).toEqual(['macOS']);
  expect(ciOnlyOses(input.ciRunners ?? [])).toEqual(['macOS']);
});

test('an input stored before #1035 reads as it did, without error', () => {
  const old = { ciRunners: [{ check: 'test-macos', os: 'macOS', labels: ['macos-14'] }] };
  expect(storedCiRunnerFacts(old).oses).toEqual(['macOS']);
  expect(storedCiRunnerFacts({}).oses).toEqual([]);
  expect(storedCiRunnerFacts({ ciRunners: 'x', ciRunnersPartial: 'yes' }).oses).toEqual([]);
});
