import { stuckChecks } from './decide.js';

/** One open pull request's CI facts, as its snapshot already read them this pass. */
export type CiBacklogEntry = {
  prNumber: number;
  queued: string[];
  requiredChecks: string[];
  headFirstSeenAt: string;
};

/** The pull requests whose checks have waited too long for a runner, and what they wait on. */
export type CiBacklog = { prs: number[]; checks: string[]; oldestMinutes: number };

/**
 * A zone's CI backlog (#997): `cfg.prs` or more pull requests whose stuck checks (decide step 26's
 * filter, `stuckChecks`) have waited at least `cfg.minutes` since their head was first seen. null
 * when fewer wait, or when `cfg.minutes` is 0 (the check is off). Reads no forge.
 */
export function ciBacklog(
  entries: CiBacklogEntry[],
  now: Date,
  cfg: { minutes: number; prs: number },
): CiBacklog | null {
  if (cfg.minutes === 0) return null;
  const prs: number[] = [];
  const checks = new Set<string>();
  let oldestMs = 0;
  for (const e of entries) {
    const stuck = stuckChecks(e.queued, e.requiredChecks);
    const waitedMs = now.getTime() - Date.parse(e.headFirstSeenAt);
    if (stuck.length === 0 || !(waitedMs >= cfg.minutes * 60_000)) continue;
    prs.push(e.prNumber);
    for (const c of stuck) checks.add(c);
    oldestMs = Math.max(oldestMs, waitedMs);
  }
  if (prs.length < cfg.prs) return null;
  return {
    prs: prs.sort((a, b) => a - b),
    checks: [...checks].sort(),
    oldestMinutes: Math.floor(oldestMs / 60_000),
  };
}

/** The subject of a zone's one `ci_backlog` briefing. */
export const ciBacklogSubject = (zoneId: string): string => `ci-backlog:${zoneId}`;

/**
 * The `ci_backlog` briefing for a backlog: one `Noted` option (effect `none`), the waiting pull
 * request numbers in `sourceRef` (comma-separated), which the scheduler's hold counts.
 */
export function ciBacklogBriefing(zoneId: string, b: CiBacklog, cfg: { minutes: number }) {
  const prs = b.prs.map((n) => `#${n}`).join(', ');
  const oldest = b.oldestMinutes === 1 ? '1 minute' : `${b.oldestMinutes} minutes`;
  return {
    zoneId,
    kind: 'ci_backlog' as const,
    subject: ciBacklogSubject(zoneId),
    decision: `CI checks on ${b.prs.length} pull requests have waited over ${cfg.minutes} minutes for a runner.`,
    why:
      `Pull requests ${prs} have checks that no runner has started: ${b.checks.join(', ')}. ` +
      `The oldest has waited ${oldest}. A runner may be offline, or there may be too few ` +
      'runners for the queue. No new implement starts until the checks start, so the queue does ' +
      'not grow.',
    options: [{ id: 'noted', label: 'Noted', effect: 'none' as const }],
    recommendation: "Check that the project's CI runners are online.",
    source: 'server' as const,
    sourceRef: b.prs.join(','),
  };
}
