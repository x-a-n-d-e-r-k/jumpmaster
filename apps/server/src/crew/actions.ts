import { type CrewLeadOutput, protectedPathMatches } from '@jumpmaster/protocol';
import { OBJECTIVE_PREFIX, objectiveDoneWhy, raiseBriefing } from '../briefings.js';
import type { DropZoneConfig } from '../config.js';
import type { Db } from '../db/open.js';
import { getZoneMode, isKilled } from '../db/repo.js';
import { GOAL_CHANGE_PREFIX, proposeGoalChange } from '../goal-change.js';
import { getGoals, zoneObjective } from '../goals.js';
import { sanitizeCrewText } from '../outbox.js';
import { placementPaths } from '../scheduler.js';
import { crewBodySha, waitLoop } from './flush.js';
import {
  type CrewIssue,
  closedWithoutMerging,
  commandRejection,
  getCrewIssueByKey,
  insertCrewIssue,
  MAX_REPLACEMENTS,
  normTitle,
  OPEN_STATES,
  unfinishedList,
  unfinishedObjectiveIssues,
} from './store.js';

/** Lower case, punctuation and repeated whitespace collapsed: how two titles are compared. */
export const normaliseTitle = normTitle;

/** Where a crew action came from: a crew drop's result, or (later) a zone-scoped MCP token. */
export type CrewSource = { kind: 'drop'; dropId: string } | { kind: 'mcp'; tokenId: number };

export type CrewActionInput = Partial<
  Pick<CrewLeadOutput, 'fileIssues' | 'briefings' | 'objectiveDone' | 'goalChange'>
>;

export type ApplyReport = { filed: number[]; briefings: number[]; refused: string[] };

/**
 * An `ApplyReport` with, parallel to `refused`, the index in `fileIssues` of the proposal each
 * entry refused, null for an entry that is not an issue's (#934). A key may repeat in one output,
 * so only this index says which proposal's title an entry belongs to.
 */
export type TrackedApplyReport = { report: ApplyReport; refusedIssues: (number | null)[] };

/**
 * How a triage drop files through the same path as the lead: `objective` is the one objective
 * (`triage:#N`) its issues may carry besides the ladder's, `allOrNothing` files no issue at all
 * when any is refused, and `ownBriefing` raises a drop's briefing under `crew:<subject>` as given
 * (the triage request's own, already scoped by issue number) instead of under the current
 * objective with one open per objective.
 */
export type ApplyOptions = { objective?: string; allOrNothing?: boolean; ownBriefing?: boolean };

/** Thrown inside the transaction to roll back an all-or-nothing batch with a refusal. */
class Refused extends Error {}

export { OPEN_STATES };

const HEADING = /^#{1,6}\s+(.+?)\s*#*\s*$/;
const UNCHECKED = /^\s*[-*+]\s+\[ \]\s+\S/;
const LIST_ITEM = /^\s*(?:[-*+]|\d+[.)])\s+\S/;

/** The lines under each `##`-level heading, keyed by lower-cased heading text. */
function sectionLines(body: string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  let current: string[] | null = null;
  for (const line of body.split(/\r?\n/)) {
    const h = HEADING.exec(line);
    if (h) {
      current = [];
      out.set((h[1] ?? '').toLowerCase(), current);
      continue;
    }
    current?.push(line);
  }
  return out;
}

/**
 * The issue has a `## Security-touching checklist` section, matched like `validateIssueSpec`'s
 * sections: any heading level, any case. A heading inside a fence counts too (errs toward Fable).
 */
export const isSecurityTouching = (body: string): boolean =>
  sectionLines(body).has('security-touching checklist');

/**
 * The drop-ready format (§8.3). An empty list means valid; otherwise each entry is a short reason
 * that never echoes the issue's text.
 */
export function validateIssueSpec(title: string, body: string): string[] {
  const reasons: string[] = [];
  const sections = sectionLines(body);
  const criteria = sections.get('acceptance criteria') ?? [];
  if (!criteria.some((l) => UNCHECKED.test(l)))
    reasons.push('no "## Acceptance criteria" checklist');
  const tests = [...(sections.get('tests') ?? []), ...(sections.get('required tests') ?? [])];
  if (!tests.some((l) => LIST_ITEM.test(l)))
    reasons.push('no "## Tests" or "## Required tests" list');
  if (/[\r\n]/.test(title)) reasons.push('the title has a line break');
  if (title.includes('jm:op:') || body.includes('jm:op:')) reasons.push('contains "jm:op:"');
  return reasons;
}

const FENCE = /^ {0,3}(`{3,}|~{3,})/;
const HEADING_LEVEL = /^(#{1,6})\s+(.+?)\s*#*\s*$/;
/** An inline code span with no whitespace inside: how an issue names a path. */
const CODE_SPAN = /`([^`\s]+)`/g;
/** A line that says its paths stay as they are. */
const KEEPS = /protected|unchanged|not changed/i;

/**
 * The protected globs an issue body asks to change, sorted and de-duplicated: a path in an inline
 * code span (outside fenced blocks and any `## Out of scope` section, on a line that does not say
 * `protected`, `unchanged` or `not changed`) that matches a glob through `protectedPathMatches`,
 * the push check's matcher. A miss only falls back to the push check refusing the branch.
 */
export function protectedPathsNamed(body: string, protectedPaths: readonly string[]): string[] {
  const found = new Set<string>();
  let fence: string | null = null;
  let outOfScope: number | null = null;
  for (const line of body.split(/\r?\n/)) {
    const f = FENCE.exec(line);
    if (fence !== null) {
      if (
        f?.[1] &&
        f[1][0] === fence[0] &&
        f[1].length >= fence.length &&
        !line.slice(f[0].length).trim()
      )
        fence = null;
      continue;
    }
    if (f?.[1]) {
      fence = f[1];
      continue;
    }
    const h = HEADING_LEVEL.exec(line);
    if (h) {
      const level = h[1]?.length ?? 1;
      if (outOfScope !== null && level <= outOfScope) outOfScope = null;
      if ((h[2] ?? '').toLowerCase() === 'out of scope') outOfScope = level;
    }
    if (outOfScope !== null || KEEPS.test(line)) continue;
    for (const m of line.matchAll(CODE_SPAN)) {
      const path = (m[1] ?? '').replace(/^(?:\.\/)+/, '');
      if (!path) continue;
      for (const glob of protectedPaths) if (protectedPathMatches(path, glob)) found.add(glob);
    }
  }
  return [...found].sort();
}

/**
 * Why an issue is held back from an implementer: its drop-ready format reasons, then each
 * protected glob it names. Empty means it may go to a work item.
 */
export function issueGateReasons(
  title: string,
  body: string,
  protectedPaths: readonly string[],
): string[] {
  return [
    ...validateIssueSpec(title, body),
    ...protectedPathsNamed(body, protectedPaths).map(
      (g) => `protected path ${g} named in the issue`,
    ),
  ];
}

/** How many consecutive words of a ruling note make a copy of it (#893). */
export const NOTE_RUN = 6;
/** A note shorter than `NOTE_RUN` words is matched whole only when it has at least this many. */
export const NOTE_MIN_WORDS = 3;
/** How many of the zone's latest non-empty ruling notes are checked. */
export const NOTE_WINDOW = 50;

/**
 * Characters that render as nothing, dropped so no one of them can split or alter a word:
 * - every Unicode default-ignorable code point (zero-width spaces and joiners, the soft
 *   hyphen, the BOM, bidi controls and isolates, variation selectors, Hangul fillers, tag
 *   characters, ...);
 * - every control character (C0, DEL and C1) except the whitespace controls tab, LF, VT, FF,
 *   CR and U+0085, which display as a break and so still separate words;
 * - the interlinear annotation characters U+FFF9 to U+FFFB.
 * Other characters, such as visible format characters, private-use characters and U+FFFC,
 * are kept and separate words as any non-letter does.
 */
const INVISIBLE = /(?![\t-\r\u0085])[\p{Default_Ignorable_Code_Point}\p{Cc}\uFFF9-\uFFFB]/gu;

/**
 * A text's words as a note copy is judged: compatibility-normalised, `INVISIBLE` characters
 * dropped (after NFKC, which can turn a filler into one), lower-cased, and split on anything
 * that is not a letter, mark or digit, so case, punctuation, whitespace (including the
 * whitespace controls), Markdown emphasis and `INVISIBLE` characters between or inside words
 * change nothing.
 */
export function noteWords(text: string): string[] {
  return text
    .normalize('NFKC')
    .replace(INVISIBLE, '')
    .toLowerCase()
    .split(/[^\p{L}\p{M}\p{N}]+/u)
    .filter(Boolean);
}

/** Every run of `n` consecutive words, joined by single spaces. */
function runsOf(words: readonly string[], n: number): Set<string> {
  const out = new Set<string>();
  for (let i = 0; i + n <= words.length; i++) out.add(words.slice(i, i + n).join(' '));
  return out;
}

/** Why a crew text is refused as a copy of a ruling note, or null when it is not one. */
export type NoteCopyCheck = (text: string) => string | null;

/** The refusal when the zone's notes can't be read: fails closed, every text is refused. */
export const NOTES_UNREADABLE = "Command's ruling notes could not be read";

/**
 * The check that keeps Command's private ruling notes out of crew-written public text (#893):
 * issue titles and bodies, refute revisions, triage children and goal changes, from a drop or an
 * MCP token. A text copies a note when, both compared as `noteWords`, it holds `NOTE_RUN`
 * consecutive words of one of the zone's latest `NOTE_WINDOW` non-empty notes; a note of
 * `NOTE_MIN_WORDS` to `NOTE_RUN - 1` words is matched whole, a shorter one never. A run that is
 * also in one of `allowed` (texts already on the default branch, such as the goal file) is not a
 * copy from the note. The refusal names the ruling and never repeats the note's words. Notes are
 * read once, when the check is made; an error reading them refuses every text.
 */
export function noteCopyCheck(
  db: Db,
  zoneId: string,
  allowed: readonly string[] = [],
): NoteCopyCheck {
  let notes: { id: number; words: string[] }[];
  try {
    const rows = db
      .prepare(
        `SELECT id, note FROM rulings WHERE zone_id = ? AND trim(note) <> ''
           ORDER BY id DESC LIMIT ?`,
      )
      .all(zoneId, NOTE_WINDOW) as { id: number; note: string }[];
    notes = rows
      .map((r) => ({ id: r.id, words: noteWords(r.note) }))
      .filter((n) => n.words.length >= NOTE_MIN_WORDS);
  } catch {
    return () => NOTES_UNREADABLE;
  }
  const allowedWords = allowed.map(noteWords);
  const allowedRuns = new Map<number, Set<string>>();
  const allowedAt = (n: number): Set<string> => {
    let runs = allowedRuns.get(n);
    if (!runs) {
      runs = new Set(allowedWords.flatMap((w) => [...runsOf(w, n)]));
      allowedRuns.set(n, runs);
    }
    return runs;
  };
  return (text) => {
    if (notes.length === 0) return null;
    const words = noteWords(text);
    const textRuns = new Map<number, Set<string>>();
    for (const note of notes) {
      const n = Math.min(NOTE_RUN, note.words.length);
      let runs = textRuns.get(n);
      if (!runs) {
        runs = runsOf(words, n);
        textRuns.set(n, runs);
      }
      if (runs.size === 0) continue;
      for (const run of runsOf(note.words, n)) {
        if (runs.has(run) && !allowedAt(n).has(run)) {
          return `copies Command's ruling note (ruling ${note.id})`;
        }
      }
    }
    return null;
  };
}

/** The texts on the default branch a crew text may share words with: the zone's goal file. */
export const mainTexts = (db: Db, zoneId: string): string[] => {
  const raw = getGoals(db, zoneId)?.raw;
  return raw ? [raw] : [];
};

/** A crew issue's title and body, as one text for `noteCopyCheck`. */
export const issueText = (title: string, body: string): string => `${title}\n${body}`;

/** Free crew-issue slots: `maxStaged` less the open crew issues, floored at 0. */
export function crewIssueSlots(db: Db, zone: DropZoneConfig): number {
  const { n } = db
    .prepare(
      `SELECT COUNT(*) AS n FROM crew_issues
         WHERE zone_id = ? AND state IN (${OPEN_STATES.map(() => '?').join(', ')})`,
    )
    .get(zone.id, ...OPEN_STATES) as { n: number };
  return Math.max(0, zone.crew.maxStaged - n);
}

export { MAX_REPLACEMENTS };

/** Why a refiling fails when its chain is full; the lead raises a briefing instead. */
export const REPLACED_TWICE = 'replaced twice already: raise a briefing';

/**
 * Why `issue` may not replace the crew issue keyed `key` (#784), or null when it may: that key is
 * a `rejected` issue of the same zone and objective, rejected by a refute or the arbiter and never
 * by Command's ruling, with a different body, not replaced yet, and fewer than
 * `MAX_REPLACEMENTS` replacements behind it.
 */
function replacementRefusal(
  db: Db,
  zoneId: string,
  issue: { objective: string; body: string },
  key: string,
): string | null {
  const old = getCrewIssueByKey(db, zoneId, key);
  if (!old) return `replaces ${key}: no such crew issue`;
  if (old.objective !== issue.objective) return `replaces ${key}: another objective's issue`;
  if (old.state !== 'rejected') return `replaces ${key}: not a rejected issue`;
  if (commandRejection(db, old)) return `replaces ${key}: Command rejected it`;
  const replaced = db
    .prepare('SELECT 1 FROM crew_issues WHERE zone_id = ? AND replaces = ? LIMIT 1')
    .get(zoneId, key);
  if (replaced) return `replaces ${key}: already replaced`;
  const sameBody =
    old.body === issue.body ||
    (old.bodySha !== null && old.bodySha === crewBodySha(sanitizeCrewText(issue.body, [])));
  if (sameBody) return `replaces ${key}: the body is unchanged`;
  // The replacements already behind `old`, walked back through `replaces`, bounded against loops.
  let behind = 0;
  for (let at: CrewIssue | undefined = old; at?.replaces != null && behind <= MAX_REPLACEMENTS; ) {
    behind++;
    at = getCrewIssueByKey(db, zoneId, at.replaces);
  }
  if (behind >= MAX_REPLACEMENTS) return REPLACED_TWICE;
  return null;
}

/**
 * The keys of the chain behind a valid replacement of `key` (#927): `key` and every key reached by
 * following `replaces` back from it, with the loop bound `replacementRefusal` uses.
 */
function replacedChain(db: Db, zoneId: string, key: string): Set<string> {
  const chain = new Set<string>([key]);
  let at = getCrewIssueByKey(db, zoneId, key);
  for (let steps = 0; at?.replaces != null && steps <= MAX_REPLACEMENTS; steps++) {
    chain.add(at.replaces);
    at = getCrewIssueByKey(db, zoneId, at.replaces);
  }
  return chain;
}

/** The most keys an issue's `after` may name (#843). */
export const MAX_AFTER = 5;

/** Why an issue with an `after` list needs a Placement section (#843). */
export const AFTER_NEEDS_PLACEMENT = 'an issue with after needs a Placement section';

/**
 * Why `issue`'s `after` list is refused (#843), or null when it holds: at most `MAX_AFTER` keys,
 * each an existing crew issue of the zone and the same objective (an earlier item of the same
 * result is one by now), never the issue's own key nor a later item; a replacement's keys never
 * lead back to it, with it counted as the newest issue of the chain it replaces (#1076); and the
 * issue's Placement names at least one path, so the scheduler can keep two builds off the same
 * files.
 */
function afterRefusal(
  db: Db,
  zoneId: string,
  issue: {
    key: string;
    objective: string;
    body: string;
    after: readonly string[];
    replaces?: string | undefined;
  },
  later: ReadonlySet<string>,
): string | null {
  if (issue.after.length > MAX_AFTER) return `after names more than ${MAX_AFTER} issues`;
  for (const key of issue.after) {
    if (key === issue.key) return `after ${key}: its own key`;
    const target = getCrewIssueByKey(db, zoneId, key);
    if (!target) {
      return later.has(key)
        ? `after ${key}: a later item of this result`
        : `after ${key}: no such crew issue`;
    }
    if (target.objective !== issue.objective) return `after ${key}: another objective's issue`;
  }
  if (issue.replaces !== undefined) {
    const loop = waitLoop(db, zoneId, issue, { key: issue.key, replaces: issue.replaces });
    if (loop) {
      return `after ${loop.via}: it waits for ${issue.replaces}, which this issue replaces; leave ${loop.via} out of after`;
    }
  }
  if (placementPaths(issue.body).length === 0) return AFTER_NEEDS_PLACEMENT;
  return null;
}

const sourceRefOf = (s: CrewSource): string => (s.kind === 'drop' ? s.dropId : String(s.tokenId));

/**
 * The crew's report that the current objective is finished, raised as a server briefing whose
 * "Mark it done" ruling records it done (`advance_objective`). Only a crew drop may report it, and
 * only for the zone's current objective; a second report while it is open updates the briefing.
 * The server checks the claim (#882): it is refused while any crew issue of the objective is
 * unfinished (`unfinishedObjectiveIssues`), read in the transaction that records the briefing.
 * Issues closed without merging do not refuse it; the why names them for Command (#978).
 */
function objectiveDoneBriefing(
  db: Db,
  zone: DropZoneConfig,
  done: NonNullable<CrewActionInput['objectiveDone']>,
  source: CrewSource,
  now: Date,
): number | { refused: string } {
  if (source.kind !== 'drop') return { refused: 'an MCP source cannot report it' };
  const current = zoneObjective(db, zone.id);
  if (!current || current.key !== done.key) return { refused: 'not the current objective' };
  const unfinished = unfinishedObjectiveIssues(db, zone.id, current.key);
  if (unfinished.length > 0) return { refused: `not done: ${unfinishedList(unfinished)}` };
  return raiseBriefing(
    db,
    {
      zoneId: zone.id,
      kind: 'objective_done',
      subject: `${OBJECTIVE_PREFIX}${current.key}`,
      decision: `Mark objective "${current.title}" done?`,
      why: objectiveDoneWhy(done.why, closedWithoutMerging(db, zone.id, current.key), []),
      leadWhy: done.why,
      options: [
        { id: 'done', label: 'Mark it done', effect: 'advance_objective' },
        { id: 'keep', label: 'Keep it open', effect: 'none' },
      ],
      onHold: 'All crew filing for the next objective',
      source: 'server',
      sourceRef: sourceRefOf(source),
    },
    now,
  );
}

/**
 * The crew lead's proposed goal file, recorded as a proposed goal change and raised as a server
 * briefing whose "Open the PR" ruling opens it (`open_goal_change`). Only a crew drop may propose
 * through here (the chat has its own tool), one at a time: another proposal is refused while a
 * crew goal change waits for its ruling. Merging still needs the owner's browser confirmation.
 */
export function goalChangeBriefing(
  db: Db,
  zone: DropZoneConfig,
  change: NonNullable<CrewActionInput['goalChange']>,
  source: CrewSource,
  now: Date,
  copiesNote: NoteCopyCheck = noteCopyCheck(db, zone.id, mainTexts(db, zone.id)),
): number | { refused: string } {
  if (source.kind !== 'drop') return { refused: 'an MCP source cannot propose it' };
  const copied = copiesNote(change.text);
  if (copied !== null) return { refused: copied };
  const waiting = db
    .prepare(
      `SELECT g.id FROM goal_changes g JOIN briefings b
         ON b.zone_id = g.zone_id AND b.subject = ? || g.id AND b.state = 'open'
       WHERE g.zone_id = ? AND g.source = 'crew' AND g.state = 'proposed' ORDER BY g.id LIMIT 1`,
    )
    .get(GOAL_CHANGE_PREFIX, zone.id) as { id: number } | undefined;
  if (waiting) return { refused: `goal change ${waiting.id} is waiting for a ruling` };
  const proposed = proposeGoalChange(
    db,
    zone,
    { text: change.text, source: 'crew', sourceRef: source.dropId },
    now,
  );
  if (!proposed.ok) return { refused: proposed.error };
  const path = zone.crew.goalPath;
  return raiseBriefing(
    db,
    {
      zoneId: zone.id,
      kind: 'goal_change',
      subject: `${GOAL_CHANGE_PREFIX}${proposed.id}`,
      decision: `Open a pull request changing ${path} as the crew lead proposes?`,
      why: change.why,
      options: [
        { id: 'open', label: 'Open the PR', effect: 'open_goal_change' },
        { id: 'no', label: 'Leave the goals as they are', effect: 'none' },
      ],
      onHold: `Nothing: ${path} stays as it is until you confirm the PR in the browser`,
      source: 'server',
      sourceRef: source.dropId,
    },
    now,
  );
}

/**
 * Records the crew's proposed actions as intents, in one transaction that touches only the
 * database: forge writes happen later in `flushCrewOps`. Nothing is recorded unless the zone is
 * active with the kill switch off.
 */
export function applyCrewActions(
  db: Db,
  zone: DropZoneConfig,
  input: CrewActionInput,
  source: CrewSource,
  now: Date,
  opts: ApplyOptions = {},
): ApplyReport {
  return applyCrewActionsTracked(db, zone, input, source, now, opts).report;
}

/** `applyCrewActions`, also saying which issue proposal each refused entry refused (#934). */
export function applyCrewActionsTracked(
  db: Db,
  zone: DropZoneConfig,
  input: CrewActionInput,
  source: CrewSource,
  now: Date,
  opts: ApplyOptions = {},
): TrackedApplyReport {
  const issues = input.fileIssues ?? [];
  const briefs = input.briefings ?? [];
  const done = input.objectiveDone;
  const goalChange = input.goalChange;
  const report: ApplyReport = { filed: [], briefings: [], refused: [] };
  const refusedIssues: (number | null)[] = [];
  /** Records a refused entry, with the index of the issue proposal it refused, if any. */
  const refuseEntry = (entry: string, issue: number | null = null) => {
    report.refused.push(entry);
    refusedIssues.push(issue);
  };
  const run = db.transaction((): ApplyReport => {
    const mode = getZoneMode(db, zone.id, zone.mode);
    const blocked = isKilled(db)
      ? 'kill switch is engaged'
      : mode !== 'active'
        ? `zone is ${mode}`
        : null;
    if (blocked) {
      issues.forEach((i, n) => refuseEntry(`${i.key}: ${blocked}`, n));
      briefs.forEach((_, n) => {
        refuseEntry(`briefing ${n + 1}: ${blocked}`);
      });
      if (done) refuseEntry(`objectiveDone ${done.key}: ${blocked}`);
      if (goalChange) refuseEntry(`goalChange: ${blocked}`);
      return report;
    }

    const goals = getGoals(db, zone.id)?.parse;
    const ladder = new Set(goals?.ok ? goals.objectives.map((o) => o.key) : []);
    if (opts.objective !== undefined) ladder.add(opts.objective);
    const keyUsed = db.prepare('SELECT 1 FROM crew_issues WHERE zone_id = ? AND key = ?');
    const titleUsed = db.prepare(
      `SELECT 1 FROM crew_issues WHERE zone_id = ? AND objective = ? AND title_norm = ?
         AND state NOT IN ('rejected', 'failed') LIMIT 1`,
    );
    const recentlyRejected = db.prepare(
      `SELECT key FROM crew_issues WHERE zone_id = ? AND objective = ? AND title_norm = ?
         AND state = 'rejected' AND updated_at > ?`,
    );
    const weekAgo = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000).toISOString();
    let slots = crewIssueSlots(db, zone);
    const copiesNote = noteCopyCheck(db, zone.id, mainTexts(db, zone.id));
    for (const [n, i] of issues.entries()) {
      const refuse = (why: string) => refuseEntry(`${i.key}: ${why}`, n);
      if (!ladder.has(i.objective)) {
        refuse(`objective "${i.objective.slice(0, 60)}" is not on the ladder`);
        continue;
      }
      if (keyUsed.get(zone.id, i.key)) {
        refuse('key already used');
        continue;
      }
      if (titleUsed.get(zone.id, i.objective, normaliseTitle(i.title))) {
        refuse('duplicate of an open crew issue');
        continue;
      }
      // A named replacement must hold (#784); only then is the 7-day refusal lifted, and only for
      // the replaced issue's own chain, never for an issue Command rejected (#927).
      const replacing =
        i.replaces === undefined ? null : replacementRefusal(db, zone.id, i, i.replaces);
      if (replacing !== null) {
        refuse(replacing);
        continue;
      }
      const chain =
        i.replaces === undefined ? new Set<string>() : replacedChain(db, zone.id, i.replaces);
      const rejectedKeys = (
        recentlyRejected.all(zone.id, i.objective, normaliseTitle(i.title), weekAgo) as {
          key: string;
        }[]
      ).map((row) => row.key);
      const rejectedElsewhere = rejectedKeys.some((key) => {
        if (!chain.has(key)) return true;
        const row = getCrewIssueByKey(db, zone.id, key);
        return row !== undefined && commandRejection(db, row) !== undefined;
      });
      if (rejectedElsewhere) {
        refuse('duplicate of a crew issue rejected in the last 7 days');
        continue;
      }
      const reasons = validateIssueSpec(i.title, i.body);
      if (reasons.length > 0) {
        refuse(reasons.join('; '));
        continue;
      }
      const copied = copiesNote(issueText(i.title, i.body));
      if (copied !== null) {
        refuse(copied);
        continue;
      }
      const named = protectedPathsNamed(i.body, zone.protectedPaths);
      if (named.length > 0) {
        refuse(named.map((g) => `names protected path ${g}`).join('; '));
        continue;
      }
      if (i.after !== undefined) {
        const later = new Set(issues.slice(n + 1).map((x) => x.key));
        const why = afterRefusal(db, zone.id, { ...i, after: i.after }, later);
        if (why !== null) {
          refuse(why);
          continue;
        }
      }
      if (slots <= 0) {
        refuse('no free slot');
        continue;
      }
      slots--;
      report.filed.push(
        insertCrewIssue(db, {
          zoneId: zone.id,
          key: i.key,
          source: source.kind,
          sourceRef: sourceRefOf(source),
          objective: i.objective,
          title: i.title,
          body: i.body,
          priority: i.priority ?? null,
          replaces: i.replaces ?? null,
          after: i.after ?? null,
          createdAt: now.toISOString(),
        }),
      );
    }
    if (opts.allOrNothing && report.refused.length > 0) throw new Refused();

    // An MCP briefing is the assistant's, under its own `mcp:` prefix: it can never update a
    // crew-drop briefing (`crew:`) or a server one, and Command can tell it from the crew's.
    const mcp = source.kind === 'mcp';
    // A lead's briefing is scoped to the current objective, with one open per objective: a run
    // that sees the same stuck state may update it (same subject) but not ask again in new words.
    const perObjective = !mcp && !opts.ownBriefing;
    const objectiveKey = perObjective ? (zoneObjective(db, zone.id)?.key ?? 'none') : '';
    const scope = `crew:${objectiveKey}:`;
    const openForObjective = db.prepare(
      `SELECT id, subject FROM briefings WHERE zone_id = ? AND state = 'open'
         AND substr(subject, 1, ?) = ? ORDER BY id LIMIT 1`,
    );
    briefs.forEach((b, n) => {
      const subject = mcp ? `mcp:${b.subject}` : `${perObjective ? scope : 'crew:'}${b.subject}`;
      if (perObjective) {
        const open = openForObjective.get(zone.id, scope.length, scope) as
          | { id: number; subject: string }
          | undefined;
        if (open && open.subject !== subject) {
          refuseEntry(
            `briefing ${n + 1}: briefing ${open.id} is open for objective ${objectiveKey}`,
          );
          return;
        }
      }
      // The crew issue whose decision it asks for (#1074): any of this zone's, filed earlier or by
      // this output. A bad key costs the link, never the decision.
      let issueKey: string | null = null;
      if (!mcp && b.issue !== undefined) {
        if (keyUsed.get(zone.id, b.issue)) issueKey = b.issue;
        else
          refuseEntry(
            `briefing ${n + 1}: issue ${b.issue}: no such crew issue; raised without a link`,
          );
      }
      report.briefings.push(
        raiseBriefing(
          db,
          {
            issueKey,
            zoneId: zone.id,
            kind: 'crew',
            // Prefixed so it can never update a server briefing (item:, issue:, credits:).
            subject,
            decision: b.decision,
            why: b.why,
            options: b.options.map((label, n) => ({ id: `o${n + 1}`, label, effect: 'none' })),
            recommendation: b.recommendation,
            onHold: b.onHold,
            source: mcp ? 'mcp' : 'crew',
            sourceRef: sourceRefOf(source),
          },
          now,
        ),
      );
    });
    if (done) {
      const id = objectiveDoneBriefing(db, zone, done, source, now);
      if (typeof id === 'number') report.briefings.push(id);
      else refuseEntry(`objectiveDone ${done.key}: ${id.refused}`);
    }
    if (goalChange) {
      const id = goalChangeBriefing(db, zone, goalChange, source, now, copiesNote);
      if (typeof id === 'number') report.briefings.push(id);
      else refuseEntry(`goalChange: ${id.refused}`);
    }
    return report;
  });
  try {
    return { report: run(), refusedIssues };
  } catch (e) {
    if (!(e instanceof Refused)) throw e;
    // Rolled back: nothing filed, nothing briefed.
    return { report: { filed: [], briefings: [], refused: report.refused }, refusedIssues };
  }
}
