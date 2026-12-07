import type { DropZoneConfig } from './config.js';
import type { IssueComment } from './forge/github.js';
import type { ForgePair } from './outbox.js';

/**
 * Issue comments a drop reads (#957): comments by people with write access, after the issue's
 * body, oldest first. They are data like the issue text: neutralised and fenced, and they never
 * change what a drop may do (its permissions, gates, egress and protected paths come from config).
 */

/** The most characters of comment bodies a drop sees; over it, the oldest are left out first. */
export const MAX_ISSUE_COMMENT_CHARS = 20_000;

/** A comment kept for the agents: who wrote it, when, and what it says. */
export type KeptComment = Pick<IssueComment, 'author' | 'createdAt' | 'updatedAt' | 'body'>;

/** The kept comments within the cap, oldest first, and how many older ones the cap left out. */
export type IssueComments = { comments: KeptComment[]; omitted: number };

export const NO_COMMENTS: IssueComments = { comments: [], omitted: 0 };

const CUT_MARK = '\n[cut to fit the comment size cap]';

/**
 * The newest comments whose bodies fit in `max` characters together, oldest first. The walk stops
 * at the first that does not fit, so what is kept is always the newest run. A newest comment that
 * is alone over the cap is kept cut to it.
 */
export function capComments(
  comments: readonly KeptComment[],
  max = MAX_ISSUE_COMMENT_CHARS,
): IssueComments {
  const kept: KeptComment[] = [];
  let total = 0;
  for (let i = comments.length - 1; i >= 0; i--) {
    const c = comments[i] as KeptComment;
    const size = [...c.body].length;
    if (total + size <= max) {
      kept.unshift(c);
      total += size;
      continue;
    }
    if (kept.length === 0) {
      const room = Math.max(0, max - CUT_MARK.length);
      kept.unshift({ ...c, body: `${[...c.body].slice(0, room).join('')}${CUT_MARK}` });
    }
    break;
  }
  return { comments: kept, omitted: comments.length - kept.length };
}

/**
 * Whether a comment body ends with a Jumpmaster marker line (`<!-- jm:... -->`), as every
 * comment Jumpmaster posts does (`commentMarker`). Text Jumpmaster relays is escaped so it cannot
 * carry one.
 */
export const endsWithJmMarker = (body: string): boolean => {
  const last = (body.trimEnd().split('\n').pop() ?? '').trim();
  return last.startsWith('<!-- jm:') && last.endsWith(' -->');
};

/**
 * Which comments are listened to: by a login with write access (`trusted`), not a bot by type,
 * not one of `excluded` (the zone's `botLogins` and Jumpmaster's own two-bot logins). A login in
 * `marked` is one a person shares with Jumpmaster (starter mode, #1014): its comments are kept
 * unless they end with a Jumpmaster marker. Logins compare case-insensitively, as GitHub's do.
 */
export async function keepComments(
  comments: readonly IssueComment[],
  o: {
    excluded: readonly string[];
    marked?: readonly string[];
    trusted: (login: string) => Promise<boolean>;
  },
): Promise<KeptComment[]> {
  const excluded = new Set(o.excluded.map((l) => l.toLowerCase()));
  const marked = new Set((o.marked ?? []).map((l) => l.toLowerCase()));
  const kept: KeptComment[] = [];
  for (const c of comments) {
    const login = c.author.toLowerCase();
    if (c.author === '' || c.authorType === 'Bot' || excluded.has(login)) continue;
    if (marked.has(login) && endsWithJmMarker(c.body)) continue;
    if (!(await o.trusted(c.author))) continue;
    kept.push({ author: c.author, createdAt: c.createdAt, updatedAt: c.updatedAt, body: c.body });
  }
  return kept;
}

/**
 * A reader of an issue's kept comments, capped, for one pass: the zone's `botLogins` and both of
 * Jumpmaster's own logins are left out. In a starter zone the author login is the operator's own
 * account, so only its comments ending with a Jumpmaster marker are left out (#1014). Each author's write access is read once (a failed
 * lookup counts as no access). `trust` may be shared with the caller's own trust cache. A failed
 * comment listing rejects.
 */
export function issueCommentReader(
  forges: Pick<ForgePair, 'author' | 'reviewer'>,
  zone: Pick<DropZoneConfig, 'botLogins'> & Partial<Pick<DropZoneConfig, 'identity'>>,
  trust: Map<string, boolean> = new Map(),
): (issueNumber: number) => Promise<IssueComments> {
  let own: Promise<string[]> | undefined;
  const ownLogins = (): Promise<string[]> => {
    own ??= Promise.all([
      forges.author.viewerLogin(),
      forges.reviewer ? forges.reviewer.viewerLogin() : Promise.resolve(''),
    ]).then((ls) => ls.filter((l) => l !== ''));
    own.catch(() => {
      own = undefined;
    });
    return own;
  };
  const trusted = async (login: string): Promise<boolean> => {
    let t = trust.get(login);
    if (t === undefined) {
      try {
        t = await forges.author.isTrusted(login);
      } catch {
        t = false;
      }
      trust.set(login, t);
    }
    return t;
  };
  return async (issueNumber) => {
    const all = await forges.author.listIssueComments(issueNumber);
    if (all.length === 0) return NO_COMMENTS;
    const own = await ownLogins();
    const starter = zone.identity === 'starter';
    const excluded = [...(zone.botLogins ?? []), ...(starter ? [] : own)];
    return capComments(await keepComments(all, { excluded, marked: starter ? own : [], trusted }));
  };
}

/** A login as shown in a header: GitHub and GitLab login characters only. */
const safeLogin = (login: string): string => login.replace(/[^A-Za-z0-9_.\-[\]]/g, '') || '?';

/** A time as shown in a header: one line, no fence or heading characters. */
const safeTime = (t: string): string => t.replace(/[^0-9A-Za-z:.+-]/g, '');

/**
 * The comments as plain text, oldest first, each with its author and time (and when it was
 * edited), with a note of how many older ones were left out. Neither unsanitised nor neutralised:
 * the caller does both, as for the issue text it follows. Empty when there is none.
 */
export function commentsText(c: IssueComments): string {
  if (c.comments.length === 0) return '';
  const lines = c.comments.map((x) => {
    const edited =
      x.updatedAt !== '' && x.updatedAt !== x.createdAt ? `, edited ${safeTime(x.updatedAt)}` : '';
    return `Comment by ${safeLogin(x.author)} at ${safeTime(x.createdAt)}${edited}:\n\n${x.body.trim()}`;
  });
  const omitted =
    c.omitted > 0
      ? [`(${c.omitted} older comment${c.omitted === 1 ? '' : 's'} left out to fit the size cap.)`]
      : [];
  return [...omitted, ...lines].join('\n\n---\n\n');
}

/** The section heading the comments go under, after the issue. */
export const COMMENTS_TITLE = 'Issue comments, oldest first';

/** Stored comments read back; anything unreadable is none. */
export function parseComments(json: string | null): IssueComments {
  if (!json) return NO_COMMENTS;
  try {
    const v = JSON.parse(json) as Partial<IssueComments> | null;
    if (!v || !Array.isArray(v.comments)) return NO_COMMENTS;
    const comments = v.comments.filter(
      (c): c is KeptComment =>
        typeof c?.author === 'string' &&
        typeof c.createdAt === 'string' &&
        typeof c.updatedAt === 'string' &&
        typeof c.body === 'string',
    );
    return { comments, omitted: typeof v.omitted === 'number' ? v.omitted : 0 };
  } catch {
    return NO_COMMENTS;
  }
}
