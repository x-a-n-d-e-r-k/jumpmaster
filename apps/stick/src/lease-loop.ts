// The stick's lease loop. It starts at once after startup recovery: until the first health check
// (which pulls the trooper image, minutes on a cold cache) has a result, the stick only reports in,
// with no free slot, so the server sees it alive and starting but leases it nothing (issue #157).
import type { DropPayload, StickStarting, UpgradeOffer } from '@jumpmaster/protocol';
import { type LeaseTerms, type leaseLogger, lookupFailure, type StickClient } from './client.js';
import type { SlotTarget } from './slots.js';

/** How often a starting stick reports in while its first health check runs. */
export const STARTING_REPORT_MS = 30_000;
/** How long a starting stick waits after a failed report before trying again. */
const STARTING_RETRY_MS = 5_000;
/** How long a stick below the free floor waits between re-measurements. */
const FLOOR_WAIT_MS = 30_000;
/** How often a stick holding an upgrade offer asks whether it still stands (issue #430). */
export const UPGRADE_POLL_MS = 5_000;
/** How often a full stick asks the server (with no free slot) whether its trooper count changed. */
const SLOTS_POLL_MS = 10_000;
/** How long every lease must fail to look up the server's name before the stick restarts. */
export const LOOKUP_RESTART_MS = 10 * 60_000;

const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** The stick upgrade's hold on the lease loop (issue #430, see upgrade.ts). */
export interface UpgradeControl {
  /** An offer is held: no new drop starts, and leases ask for none. */
  holding(): boolean;
  /** Each lease answer's offer (undefined: the answer carried none). */
  answered(offer: UpgradeOffer | undefined): void;
  /** Each round while holding, with the drops still running. */
  idle(running: number): void;
  /**
   * A new stick has yet to confirm its upgrade (issue #1078): the helper waits on it, and rolls
   * back without it, so the stick must not restart itself meanwhile.
   */
  replacing?(): boolean;
}

/**
 * Restarting the stick when it can't look up the server's name (issue #1078). Given only when its
 * container's restart policy starts it again (`canRestartSelf`).
 */
export interface SelfRestart {
  /** Push containers running now (a queued push doesn't count: startup finds it again). */
  pushing(): number;
  /** Ends the process with status 1, after the loop logged why; the restart policy does the rest. */
  exit(): void;
}

export interface LeaseLoopDeps {
  client: Pick<StickClient, 'lease' | 'reportStarting'> & {
    readonly upgradeOffer?: UpgradeOffer | undefined;
  };
  target: SlotTarget;
  /** What the next lease says (null: below the free floor, lease nothing). */
  terms: () => LeaseTerms | null;
  /** The first health check: until it settles, nothing is leased. A rejection ends the loop. */
  firstCheck: Promise<unknown>;
  /** Re-measures health (below the floor). */
  recheck: () => Promise<void>;
  /** Runs a leased drop; settles when it is done with its lease slot. */
  start: (drop: DropPayload) => Promise<void>;
  /** The trooper image the first check checks, for the starting report. */
  image: string;
  leaseLog: Pick<ReturnType<typeof leaseLogger>, 'skipped' | 'error'>;
  log?: (line: string) => void;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  /** Ends the loop when true (tests). */
  stopped?: () => boolean;
  /** The stick upgrade (issue #430); absent, offers are ignored. */
  upgrade?: UpgradeControl;
  /** Restarting on failed lookups (issue #1078); absent, the stick never does. */
  restart?: SelfRestart;
}

export async function runLeaseLoop(d: LeaseLoopDeps): Promise<void> {
  const sleep = d.sleep ?? realSleep;
  const now = d.now ?? Date.now;
  const stopped = d.stopped ?? (() => false);
  const log = d.log ?? ((line: string) => console.log(line));
  const { client, target, leaseLog } = d;
  let asked = 0;
  // Lookups (issue #1078): since when every lease failed to look up the server's name (counted
  // from the start of the process), and how the latest one failed; undefined after an answer or
  // another failure.
  let lookupSince = now();
  let lookup: string | undefined;
  /** A lease answered (with any status) or failed: the lookup clock goes on or starts again. */
  const outcome = (e?: unknown) => {
    const failed = e === undefined ? undefined : lookupFailure(e);
    if (failed === undefined || lookup === undefined) lookupSince = now();
    lookup = failed;
  };
  /** A lease's failure, logged and counted. */
  const failed = (e: unknown) => {
    outcome(e);
    leaseLog.error(e);
  };
  /** Tells the upgrade what the latest answer offered. */
  const answered = () => d.upgrade?.answered(client.upgradeOffer);
  /** Applies the server's trooper count, saying so when the target moves. */
  const follow = (told: number | null) => {
    const before = target.target;
    target.follow(told);
    asked = now();
    if (target.target !== before) log(`troopers: now ${target.target} at once`);
  };

  // Starting: report in with no free slot, at once and every STARTING_REPORT_MS, until the first
  // check settles. The answer's trooper count applies; a drop in it is never acted on.
  let checked = false;
  const first = d.firstCheck.then(() => {
    checked = true;
  });
  // Settled either way, so a rejection is not unhandled while a report is in flight.
  first.catch(() => {});
  const starting: StickStarting = { image: d.image };
  client.reportStarting(starting);
  while (!checked && !stopped()) {
    let wait = STARTING_REPORT_MS;
    try {
      const answer = await client.lease(0, d.terms() ?? {});
      outcome();
      follow(answer.slots);
      answered();
    } catch (e) {
      asked = now();
      wait = STARTING_RETRY_MS;
      failed(e);
    }
    if (checked) break;
    // Rethrows a failed first check, which ends the stick as awaiting it did.
    await Promise.race([first, sleep(wait)]);
  }
  if (!checked) return;
  // The next lease says the check is done.
  client.reportStarting(null);

  let running = 0;
  /**
   * Whether to restart now (issue #1078): every lease for LOOKUP_RESTART_MS failed to look up the
   * server's name, and nothing would be cut short: no drop, no push container, no upgrade.
   */
  const restartDue = (): boolean =>
    d.restart !== undefined &&
    lookup !== undefined &&
    now() - lookupSince >= LOOKUP_RESTART_MS &&
    running === 0 &&
    d.restart.pushing() === 0 &&
    !d.upgrade?.holding() &&
    !d.upgrade?.replacing?.();
  while (!stopped()) {
    if (restartDue()) {
      log(
        `cannot look up the server's name for ${LOOKUP_RESTART_MS / 60_000} minutes (${lookup}): restarting to pick up the host's current DNS settings`,
      );
      d.restart?.exit();
      return;
    }
    if (d.upgrade?.holding()) {
      // An upgrade is offered (issue #430): no new drop. Running drops, their heartbeats and
      // pending pushes go on; the upgrade acts once they are done. Each answer (no free slot)
      // says whether the offer still stands.
      d.upgrade.idle(running);
      if (now() - asked >= UPGRADE_POLL_MS) {
        try {
          const answer = await client.lease(0, d.terms() ?? {});
          outcome();
          follow(answer.slots);
          answered();
        } catch (e) {
          asked = now();
          failed(e);
        }
      }
      await sleep(500);
      continue;
    }
    if (target.free(running) < 1) {
      // Full: nothing running is stopped. Ask now and then, with no free slot, whether the count
      // went up, so a raise applies before a drop finishes.
      const terms = d.terms();
      if (terms && now() - asked >= SLOTS_POLL_MS) {
        try {
          const answer = await client.lease(0, terms);
          outcome();
          follow(answer.slots);
          answered();
        } catch (e) {
          asked = now();
          failed(e);
        }
      }
      await sleep(500);
      continue;
    }
    if (!d.terms()) {
      // Measured below the floor: look again now, so leasing resumes once space is freed.
      await d.recheck().catch(() => {});
      if (!d.terms()) await sleep(FLOOR_WAIT_MS);
      continue;
    }
    const terms = d.terms();
    if (!terms) continue;
    try {
      const { drop, skipped, slots: told } = await client.lease(target.free(running), terms);
      outcome();
      follow(told);
      answered();
      leaseLog.skipped(skipped);
      if (!drop) continue;
      running++;
      void d
        .start(drop)
        .catch(() => {})
        .finally(() => {
          running--;
        });
    } catch (e) {
      failed(e);
      await sleep(5000);
    }
  }
}
