import type { DropZoneConfig } from '../config.js';
import { crewIssueSlots } from '../crew/actions.js';
import { PENDING, promotionHold } from '../crew/flush.js';
import { listCrewIssues } from '../crew/store.js';
import type { Db } from '../db/open.js';
import { ACTIVE_STATES_SQL, type WorkItemState } from '../db/repo.js';

/** How long a zone must have stood still before its stall is briefed (#1041). */
export const STALL_MINUTES = 60;

/** Drops that run while a zone stands still: the crew lead finding no free slot, and refutes. */
const IDLE_ROLES: readonly string[] = ['crew-lead', 'refute'];

/** A crew issue in `promoting` or `promote_held`, and what its promotion waits on. */
export type StallPromotion = {
  key: string;
  number: number | null;
  /** `promotionWait`'s reason, or null when it may go now. */
  wait: string | null;
  /** The `after` target it waits to merge, if any, and whether its work item is parked. */
  on: {
    key: string;
    number: number | null;
    parked: boolean;
    /** The open briefing on the parked item, whose ruling would unpark it; null when none. */
    briefingId: number | null;
  } | null;
};

/**
 * What `zoneStall` judges, read from the database. A read that failed is null, and a null is
 * never taken as stalled: absence is not proof.
 */
export type ZoneStallFacts = {
  paused: boolean;
  /** The roles of the zone's drops queued or running. */
  activeDropRoles: string[] | null;
  /** The zone's work items in any state but `done`. */
  items: { state: WorkItemState; updatedAt: string }[] | null;
  freeSlots: number | null;
  promotions: StallPromotion[] | null;
  /** `updated_at` of the zone's pending crew issues (`PENDING` states). */
  pendingUpdatedAt: string[] | null;
  /**
   * When the last stall briefing was withdrawn, or found over once noted: a new stall is measured
   * from no earlier.
   */
  notBefore: string | null;
};

/** A stalled zone: since when, for how long, and one plain line per waiting promotion. */
export type ZoneStall = { since: string; minutes: number; lines: string[] };

const issueName = (p: { key: string; number: number | null }): string =>
  p.number === null ? p.key : `#${p.number}`;

/** The line naming a waiting promotion and what it waits on. */
export function stallLine(p: StallPromotion): string {
  const who = `Crew issue ${issueName(p)}`;
  if (p.on) {
    const target = issueName(p.on);
    if (!p.on.parked) return `${who} waits for ${target} to merge.`;
    const see = p.on.briefingId === null ? '' : `, see briefing ${p.on.briefingId}`;
    return `${who} waits for ${target} to merge; ${target} is parked${see}.`;
  }
  return `${who} is ${p.wait ?? 'waiting'}.`;
}

/**
 * Whether the zone has stood still for `STALL_MINUTES` (#1041): not paused; no drop queued or
 * running but a crew lead's or a refute's; every work item done or parked; no free crew slot; and
 * at least one promotion, every one waiting. Measured from the newest `updated_at` among the non-done items and the
 * pending crew issues (and no earlier than `notBefore`). Null when any of it does not hold, or a
 * read failed. Reads nothing itself.
 */
export function zoneStall(facts: ZoneStallFacts, now: Date): ZoneStall | null {
  const { activeDropRoles, items, freeSlots, promotions, pendingUpdatedAt } = facts;
  if (facts.paused) return null;
  if (activeDropRoles === null || items === null || freeSlots === null) return null;
  if (promotions === null || pendingUpdatedAt === null) return null;
  if (activeDropRoles.some((r) => !IDLE_ROLES.includes(r))) return null;
  if (items.some((i) => i.state !== 'done' && i.state !== 'parked')) return null;
  if (freeSlots !== 0) return null;
  if (promotions.length === 0 || promotions.some((p) => p.wait === null)) return null;
  const stamps = [
    ...items.filter((i) => i.state !== 'done').map((i) => i.updatedAt),
    ...pendingUpdatedAt,
  ];
  if (stamps.length === 0) return null;
  if (facts.notBefore !== null) stamps.push(facts.notBefore);
  const sinceMs = Math.max(...stamps.map((s) => Date.parse(s)));
  if (Number.isNaN(sinceMs)) return null;
  const waitedMs = now.getTime() - sinceMs;
  if (!(waitedMs >= STALL_MINUTES * 60_000)) return null;
  const lines = [...promotions]
    .sort((a, b) => (a.number ?? Infinity) - (b.number ?? Infinity) || (a.key < b.key ? -1 : 1))
    .map(stallLine);
  return {
    since: new Date(sinceMs).toISOString(),
    minutes: Math.floor(waitedMs / 60_000),
    lines,
  };
}

/** The subject of a zone's one `zone_stalled` briefing. */
export const zoneStallSubject = (zoneId: string): string => `zone-stalled:${zoneId}`;

/**
 * The `zone_stalled` briefing for a stall: one `Noted` option (effect `none`); `sourceRef` is when
 * the stall began, so an answered one stays in force while it lasts.
 */
export function zoneStallBriefing(zoneId: string, s: ZoneStall) {
  const span = s.minutes === 1 ? '1 minute' : `${s.minutes} minutes`;
  return {
    zoneId,
    kind: 'zone_stalled' as const,
    subject: zoneStallSubject(zoneId),
    decision: `Nothing has run in this zone for ${span}: every crew slot is held by a waiting promotion.`,
    why:
      `${s.lines.join(' ')} ` +
      'No item is ready or open, and the crew lead files nothing while no slot is free, so the ' +
      'zone stays still until what these promotions wait on moves.',
    options: [{ id: 'noted', label: 'Noted', effect: 'none' as const }],
    recommendation:
      'Rule the briefings of the parked items named above; a Retry or a Close lets the waiting promotions go.',
    source: 'server' as const,
    sourceRef: s.since,
  };
}

/** Runs one read; a throw is a failed read, null. */
function read<T>(f: () => T): T | null {
  try {
    return f();
  } catch {
    return null;
  }
}

/** The facts `zoneStall` judges, read from the database; each failed read is null. */
export function readZoneStallFacts(db: Db, zone: DropZoneConfig, paused: boolean): ZoneStallFacts {
  const parkedItem = db.prepare(
    `SELECT id FROM work_items WHERE drop_zone_id = ? AND issue_number = ? AND state = 'parked'`,
  );
  const openBriefing = db.prepare(
    `SELECT id FROM briefings WHERE zone_id = ? AND subject = ? AND state = 'open'`,
  );
  return {
    paused,
    activeDropRoles: read(() =>
      (
        db
          .prepare(
            `SELECT role FROM drops WHERE drop_zone_id = ? AND state IN (${ACTIVE_STATES_SQL})`,
          )
          .all(zone.id) as { role: string }[]
      ).map((r) => r.role),
    ),
    items: read(
      () =>
        db
          .prepare(
            `SELECT state, updated_at AS updatedAt FROM work_items
               WHERE drop_zone_id = ? AND state <> 'done'`,
          )
          .all(zone.id) as { state: WorkItemState; updatedAt: string }[],
    ),
    freeSlots: read(() => crewIssueSlots(db, zone)),
    promotions: read(() =>
      listCrewIssues(db, zone.id, ['promoting', 'promote_held']).map((row): StallPromotion => {
        const hold = promotionHold(db, zone, row);
        const on = hold?.on;
        if (!on) return { key: row.key, number: row.number, wait: hold?.reason ?? null, on: null };
        const item =
          on.number === null
            ? undefined
            : (parkedItem.get(zone.id, on.number) as { id: number } | undefined);
        const briefing = item
          ? (openBriefing.get(zone.id, `item:${item.id}`) as { id: number } | undefined)
          : undefined;
        return {
          key: row.key,
          number: row.number,
          wait: hold?.reason ?? null,
          on: { ...on, parked: item !== undefined, briefingId: briefing?.id ?? null },
        };
      }),
    ),
    pendingUpdatedAt: read(() => listCrewIssues(db, zone.id, PENDING).map((r) => r.updatedAt)),
    notBefore: read(
      () =>
        (
          db
            .prepare(
              `SELECT updated_at AS at FROM briefings WHERE zone_id = ? AND subject = ?
                 AND (state = 'withdrawn'
                   OR (state IN ('ruled','dismissed') AND source_ref IS NULL))
                 ORDER BY id DESC LIMIT 1`,
            )
            .get(zone.id, zoneStallSubject(zone.id)) as { at: string } | undefined
        )?.at ?? null,
    ),
  };
}
