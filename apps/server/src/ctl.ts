import { createHash } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fchmodSync,
  mkdirSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { basename, join } from 'node:path';
import { createInterface } from 'node:readline';
import { Writable } from 'node:stream';
import { pathToFileURL } from 'node:url';
import { PRESETS } from '@jumpmaster/protocol';
import { type ControlMethod, CTL_VERBS, PAGES, routeFor, SWITCHES } from './api/manifest.js';
import { BOOT_KEYS, EditableSchema, ZONE_ID, ZONE_KEYS } from './config.js';
import type { DoctorCheck } from './doctor/checks.js';
import { EXPIRATION_NOTE, REPOSITORY_ACCESS_NOTE, RESOURCE_OWNER_NOTE } from './github/guidance.js';
import { readSecret, readSecretFile } from './secrets.js';
import { type StickUpgradeView, upgradeWords } from './stick-upgrade-words.js';
import { jsonLine, plain } from './terminal.js';

const MODES: Record<string, string> = { pause: 'paused', resume: 'active', observe: 'observe' };

/** One control request: a GET or DELETE carries no body; the others carry JSON. */
export type CtlRequest = { path: string; method: ControlMethod; body?: unknown };

/** As the parsers below build it: POST unless said otherwise. */
type Raw = { path: string; method?: ControlMethod; body?: unknown };

/** The schema's zone id rule, from its one definition: a typo is a usage error, not a refusal. */
export const CTL_ZONE_ID = ZONE_ID;

/** `<path>=<json>` words, each path free of the prototype machinery; null when any is not one. */
function pathPairs(words: string[]): { path: string[]; value: unknown }[] | null {
  const bad = (seg: string) =>
    seg === '' || ['__proto__', 'constructor', 'prototype'].includes(seg);
  const pairs = words.map((a) => {
    const eq = a.indexOf('=');
    return eq <= 0 ? null : { path: a.slice(0, eq).split('.'), value: valueOf(a.slice(eq + 1)) };
  });
  if (pairs.length === 0 || pairs.some((p) => p === null || p.path.some(bad))) return null;
  return pairs as { path: string[]; value: unknown }[];
}

/** The words of a `set`, with `--note <text>` taken out (null when `--note` has no text). */
function withoutNote(rest: string[]): string[] | null {
  const words: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === '--note') {
      if (i + 1 >= rest.length) return null;
      i++;
    } else words.push(rest[i] as string);
  }
  return words;
}

/**
 * `ctl config …` verbs that are one request. `set` (a read, then a conditional patch) and
 * `import` (a local file) are built by `runConfig`.
 */
function configRequest(args: string[]): Raw | null {
  const [, verb, ...rest] = args;
  // `set` reads the revision first and `import` reads a file: `runConfig` sends the body.
  if (verb === 'set') {
    const words = withoutNote(rest);
    return words && pathPairs(words) ? { path: '/api/control/config', method: 'PATCH' } : null;
  }
  if (verb === 'import') {
    const words = withoutNote(rest.filter((a) => a !== '--dry-run'));
    return words?.length === 1 ? { path: '/api/control/config/import' } : null;
  }
  if (verb === 'show' && rest.every((a) => a === '--json'))
    return { path: '/api/control/config', method: 'GET' };
  if (verb === 'revisions' && rest.length === 0)
    return { path: '/api/control/config/revisions', method: 'GET' };
  if (verb === 'export' && rest.length === 0)
    return { path: '/api/control/config/export', method: 'GET' };
  if ((verb === 'reload' || verb === 'adopt') && rest.length === 0)
    return { path: `/api/control/config/${verb}`, body: {} };
  if (verb === 'mode')
    return rest.length === 1 && rest[0] === 'file'
      ? { path: '/api/control/config/mode', body: { mode: 'file' } }
      : null;
  if (verb === 'rollback') {
    const [id, ...note] = rest;
    if (!id || !/^\d+$/.test(id)) return null;
    return {
      path: '/api/control/config/rollback',
      body: { id: Number(id), ...(note.length > 0 ? { note: note.join(' ') } : {}) },
    };
  }
  return null;
}

const REPO_ARG = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/;
const EGRESS = ['off', 'monitor', 'enforce'];

/**
 * `ctl zones add <owner/name | https://<project URL>> [--id <id>] [--preset <p>]
 * [--gate <name>=<command>]… [--identity starter] [--egress <mode>] [--resume]`: the same route as
 * the wizard's project step. An owner/name is sent as `zone.repo`; an argument starting with
 * `https://` is sent as `zone.project`, read by the server (a github.com URL or a GitLab project
 * URL). Each `--gate` adds `{name, run}`, split at the first `=`. A GitLab URL needs `--preset` and
 * at least one `--gate`: the server does not detect a GitLab project's gates yet. Without `--gate`
 * no gates are sent and the server detects them. `--egress` defaults to monitor, the wizard's and
 * the add baseline's, never the schema's off.
 */
function zonesAddRequest(args: string[]): Raw | null {
  const [, , target, ...rest] = args;
  if (!target) return null;
  const zone: Record<string, unknown> = {};
  if (target.startsWith('https://')) zone.project = target;
  else if (REPO_ARG.test(target)) zone.repo = target;
  else return null;
  const gates: { name: string; run: string }[] = [];
  let egress = 'monitor';
  let resume = false;
  for (let i = 0; i < rest.length; i++) {
    const flag = rest[i];
    if (flag === '--resume') {
      resume = true;
      continue;
    }
    const value = rest[i + 1];
    if (value === undefined || value.startsWith('--')) return null;
    i += 1;
    if (flag === '--id') {
      // The schema's zone id rule, so a typo is a usage error here, not a refusal.
      if (!CTL_ZONE_ID.test(value)) return null;
      zone.id = value;
    } else if (flag === '--preset') {
      if (!(PRESETS as readonly string[]).includes(value)) return null;
      zone.preset = value;
    } else if (flag === '--gate') {
      const eq = value.indexOf('=');
      if (eq <= 0 || eq === value.length - 1) return null;
      gates.push({ name: value.slice(0, eq), run: value.slice(eq + 1) });
    } else if (flag === '--identity') {
      if (value !== 'starter' && value !== 'two-bot') return null;
      zone.identity = value;
    } else if (flag === '--egress') {
      if (!EGRESS.includes(value)) return null;
      egress = value;
    } else return null;
  }
  if (gates.length > 0) zone.gates = gates;
  zone.egress = { mode: egress };
  return { path: '/api/control/zones', body: { zone, ...(resume ? { resume: true } : {}) } };
}

const GITHUB_LOGIN = /^@?[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$|^@?[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/;

/**
 * `ctl github <zone> recommend | pat <author|reviewer|read> | ruleset | merge-ruleset | codeowners
 * [--reviewer <login>]… | checklist`: one read of the zone's guidance, printed per artifact by `runCtl`.
 */
function githubRequest(args: string[]): Raw | null {
  const [, zone, what, ...rest] = args;
  // `ctl github recommend <owner/name>`: the wizard's recommendation, before a zone exists.
  if (zone === 'recommend' && what && REPO_ARG.test(what)) {
    const body: Record<string, unknown> = { repo: what };
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === '--paid-plan') body.paidPlan = true;
      else if (rest[i] === '--identity' && (rest[i + 1] === 'starter' || rest[i + 1] === 'two-bot'))
        body.identity = rest[++i];
      else return null;
    }
    return { path: '/api/control/github/recommend', body };
  }
  if (!zone || !what) return null;
  const path = `/api/control/zones/${encodeURIComponent(zone)}/github`;
  if (['recommend', 'ruleset', 'merge-ruleset', 'checklist'].includes(what))
    return rest.length === 0 ? { path, method: 'GET' } : null;
  if (what === 'pat')
    return rest.length === 1 && ['author', 'reviewer', 'read'].includes(rest[0] ?? '')
      ? { path, method: 'GET' }
      : null;
  if (what !== 'codeowners') return null;
  const reviewers: string[] = [];
  for (let i = 0; i < rest.length; i += 2) {
    const login = rest[i + 1];
    if (rest[i] !== '--reviewer' || !login || !GITHUB_LOGIN.test(login)) return null;
    reviewers.push(login);
  }
  return reviewers.length === 0
    ? { path, method: 'GET' }
    : { path: `${path}?${new URLSearchParams({ reviewer: reviewers.join(',') })}`, method: 'GET' };
}

type GuidanceView = {
  recommendation: {
    identity: string;
    authorMayBeAdmin: boolean;
    reason: string;
    stop?: string;
    ask?: string;
  };
  pat: Record<string, string>;
  ruleset: { text: string; note?: string };
  mergeRuleset?: { text: string };
  codeowners: { text: string };
  checklist: { url: string; items: string[] };
};

/** One artifact of the guidance, as lines: a file alone (for a redirect), or a link and its notes. */
function githubLines(args: string[], g: GuidanceView): string[] {
  const [, , what, role] = args;
  const text = (t: string) => t.replace(/\n$/, '').split('\n');
  if (what === 'ruleset') return text(g.ruleset.text);
  if (what === 'merge-ruleset') return text(g.mergeRuleset?.text ?? '');
  if (what === 'codeowners') return text(g.codeowners.text);
  if (what === 'pat')
    return [
      g.pat[role ?? ''] ?? '',
      `${RESOURCE_OWNER_NOTE}.`,
      `Then ${REPOSITORY_ACCESS_NOTE}.`,
      `Expiry: ${EXPIRATION_NOTE}.`,
    ];
  if (what === 'checklist') return [g.checklist.url, ...g.checklist.items.map((i) => `- ${i}`)];
  const r = g.recommendation;
  return [
    `identity: ${r.identity}`,
    `authorMayBeAdmin: ${r.authorMayBeAdmin}`,
    r.reason,
    ...(r.stop ? [`stop: ${r.stop}`] : []),
    ...(r.ask ? [`first: ${r.ask}`] : []),
  ];
}

/**
 * `ctl zones …`: `add` (Task 6), `list [--json]`, `show <zone> [--json]`, `remove <zone>`,
 * `egress observed <zone> [--json]`, `egress adopt <zone> <host>…`. `set` reads first, so `runZonesSet`
 * builds it.
 */
function zonesRequest(args: string[]): Raw | null {
  const [, verb, ...rest] = args;
  const id = (s: string | undefined) => (s && !s.startsWith('--') ? encodeURIComponent(s) : null);
  if (verb === 'add') return zonesAddRequest(args);
  // `set` reads the zone's revision first: `runZonesSet` sends the patch.
  if (verb === 'set') {
    const words = withoutNote(rest.slice(1));
    return id(rest[0]) && words && pathPairs(words)
      ? { path: '/api/control/config', method: 'PATCH' }
      : null;
  }
  if (verb === 'list')
    return rest.every((a) => a === '--json') ? { path: '/api/control/zones', method: 'GET' } : null;
  if (verb === 'show') {
    const z = id(rest[0]);
    return z && rest.slice(1).every((a) => a === '--json')
      ? { path: `/api/control/zones/${z}`, method: 'GET' }
      : null;
  }
  if (verb === 'remove') {
    const z = id(rest[0]);
    return z && rest.length === 1 ? { path: `/api/control/zones/${z}`, method: 'DELETE' } : null;
  }
  if (verb === 'egress') {
    const [what, zoneId, ...hosts] = rest;
    const z = id(zoneId);
    if (!z) return null;
    if (what === 'observed' && hosts.every((a) => a === '--json'))
      return { path: `/api/control/zones/${z}/egress/observed`, method: 'GET' };
    if (what === 'adopt' && hosts.length > 0)
      return { path: `/api/control/zones/${z}/egress/adopt`, body: { hosts } };
  }
  return null;
}

/**
 * `ctl mcp-tokens mint <zone> <read|write> --days N [--label <text>] | list | revoke <id>`: the
 * MCP token routes (M3). The minted value comes back once, to the operator token's holder.
 */
function mcpTokensRequest(args: string[]): Raw | null {
  const [, verb, ...rest] = args;
  const path = '/api/control/mcp-tokens';
  if (verb === 'list') return rest.length === 0 ? { path, method: 'GET' } : null;
  if (verb === 'revoke')
    return rest.length === 1 && /^[1-9]\d*$/.test(rest[0] ?? '')
      ? { path: `${path}/${rest[0]}`, method: 'DELETE' }
      : null;
  if (verb !== 'mint') return null;
  const [zoneId, scope, ...flags] = rest;
  if (!zoneId || zoneId.startsWith('--') || (scope !== 'read' && scope !== 'write')) return null;
  let days: number | undefined;
  let label: string | undefined;
  for (let i = 0; i < flags.length; i += 2) {
    const value = flags[i + 1];
    if (value === undefined) return null;
    if (flags[i] === '--days' && /^[1-9]\d*$/.test(value)) days = Number(value);
    else if (flags[i] === '--label') label = value;
    else return null;
  }
  if (days === undefined) return null;
  return { path, body: { zoneId, scope, days, ...(label !== undefined ? { label } : {}) } };
}

/**
 * The test route of a credential: `github-app/<owner>/<role>`, `gitlab-pat/<zone>/<role|read>` and
 * `gitlab-project-token/<zone>/<role>` name an entry, each segment encoded on its own; any other
 * name is one segment.
 */
function secretTestPath(name: string): string {
  return `${secretPath(name)}/test`;
}

/**
 * The route of a credential, of an app entry (`github-app/<owner>/<role>`, issue #599) or of a
 * GitLab zone's token (`gitlab-pat/<zone>/<role>`, issue #776, its read deploy token
 * `gitlab-pat/<zone>/read`, issue #866, or a project access token
 * `gitlab-project-token/<zone>/<role>`, issue #1109).
 */
function secretPath(name: string): string {
  const entry = /^(github-app|gitlab-pat|gitlab-project-token)\/([^/]+)\/([^/]+)$/.exec(name);
  if (entry) {
    const [, kind = '', first = '', role = ''] = entry;
    return `/api/control/secrets/${kind}/${encodeURIComponent(first)}/${encodeURIComponent(role)}`;
  }
  return `/api/control/secrets/${encodeURIComponent(name)}`;
}

/** The mint route of `gitlab-project-token/<zone>` (issue #1105), or undefined for any other name. */
function mintPath(name: string): string | undefined {
  const m = /^gitlab-project-token\/([^/]+)$/.exec(name);
  return m
    ? `/api/control/secrets/gitlab-project-token/${encodeURIComponent(m[1] ?? '')}/mint`
    : undefined;
}

/**
 * The retire route of `gitlab-project-token/<zone>/reviewer` (issue #1132), the zone encoded, or
 * undefined for any other name: only a leftover reviewer entry is retired.
 */
function retirePath(name: string): string | undefined {
  const m = /^gitlab-project-token\/([^/]+)\/reviewer$/.exec(name);
  return m
    ? `/api/control/secrets/gitlab-project-token/${encodeURIComponent(m[1] ?? '')}/reviewer/retire`
    : undefined;
}

/** Whether `name` is a project access token entry, which the server mints (issue #1109). */
const isGitlabProjectTokenName = (name: string) =>
  /^gitlab-project-token\/[^/]+\/[^/]+$/.test(name);

/** `ctl secrets set gitlab-project-token/…`'s refusal: fixed words, never the name or a value. */
export const PROJECT_TOKEN_SET_REFUSED =
  'gitlab-project-token entries are minted by the server, not set by hand: run `ctl secrets mint gitlab-project-token/<zone>`';

/** Whether `ctl secrets set` sends `name` to the GitLab token route (issue #776). */
const isGitlabPatName = (name: string) => /^gitlab-pat\/[^/]+\/[^/]+$/.test(name);

/** The route `ctl secrets set` sends to: a GitLab token's own, else the name as one segment. */
function secretSetPath(name: string): string {
  return isGitlabPatName(name)
    ? secretPath(name)
    : `/api/control/secrets/${encodeURIComponent(name)}`;
}

/**
 * `ctl secrets list | set <name> | test <name> | remove <name> | reload | vault on|off |
 * vault prefer on|off | copy-to-vault <name>`; `test` and `remove` also take
 * `github-app/<owner>/<role>`, and all three take `gitlab-pat/<zone>/<role|read>`. `set` takes its
 * value from stdin or a file, never argv: `runSecrets` sends it.
 */
function secretsRequest(args: string[]): Raw | null {
  const [, verb, name, ...rest] = args;
  const path = '/api/control/secrets';
  if (verb === 'list') return name === undefined ? { path, method: 'GET' } : null;
  if (verb === 'reload') return name === undefined ? { path: `${path}/reload`, body: {} } : null;
  if (verb === 'vault') return vaultRequest(name, rest);
  if (!name || name.startsWith('--')) return null;
  const at = `${path}/${encodeURIComponent(name)}`;
  if (verb === 'test' && rest.length === 0) return { path: secretTestPath(name), body: {} };
  if (verb === 'remove' && rest.length === 0) return { path: secretPath(name), method: 'DELETE' };
  if (verb === 'copy-to-vault' && rest.length === 0)
    return { path: `${at}/copy-to-vault`, body: {} };
  if (verb === 'set')
    return isGitlabProjectTokenName(name) ? null : { path: secretSetPath(name), method: 'PUT' };
  const mint = verb === 'mint' && rest.length === 0 ? mintPath(name) : undefined;
  if (mint) return { path: mint, method: 'POST' };
  const retire = verb === 'retire' && rest.length === 0 ? retirePath(name) : undefined;
  if (retire) return { path: retire, method: 'POST', body: {} };
  return null;
}

/** `ctl secrets vault on | off | prefer on|off`. */
function vaultRequest(what: string | undefined, rest: string[]): Raw | null {
  const path = '/api/control/secrets/vault';
  if ((what === 'on' || what === 'off') && rest.length === 0)
    return { path: `${path}/${what}`, body: {} };
  const [onOff, ...more] = rest;
  if (what === 'prefer' && (onOff === 'on' || onOff === 'off') && more.length === 0)
    return { path: `${path}/prefer`, body: { prefer: onOff === 'on' } };
  return null;
}

/** `ctl settings set <path>=<json>…`: `config set` for the install-wide paths (`runSettings`). */
function settingsRequest(args: string[]): Raw | null {
  const [, verb, ...rest] = args;
  if (verb !== 'set') return null;
  const words = withoutNote(rest);
  return words && pathPairs(words) ? { path: '/api/control/config', method: 'PATCH' } : null;
}

/** `ctl intake <zone> stub|issue <file.json>`: the intake page's two forms, the answers in a file. */
function intakeRequest(args: string[]): Raw | null {
  const [, zone, what, file, ...rest] = args;
  if (!zone || !file || rest.length > 0) return null;
  if (what !== 'stub' && what !== 'issue') return null;
  return {
    path: `/api/control/zones/${encodeURIComponent(zone)}/intake/${what === 'stub' ? 'goal-stub' : 'issue'}`,
  };
}

/** The control request for a command line, or null when it isn't one. */
export function ctlRequest(args: string[]): CtlRequest | null {
  const r = rawRequest(args);
  if (!r) return null;
  const method = r.method ?? 'POST';
  return method === 'GET' || method === 'DELETE'
    ? { path: r.path, method }
    : { path: r.path, method, ...('body' in r ? { body: r.body } : {}) };
}

const DAY_ARG = /^\d{4}-\d{2}-\d{2}$/;

/**
 * `drops transcript <dropId> [--out <file>]` and `zones transcripts <zone> --since <YYYY-MM-DD>
 * [--until <YYYY-MM-DD>] [--out <file>]` (issue #195): the export route, and the file `--out`
 * names (ctl's own: never sent). Each flag at most once; null when the line is not one of these.
 */
export function transcriptArgs(args: string[]): { request: Raw; out?: string } | null {
  const [command, verb, id, ...rest] = args;
  const drop = command === 'drops' && verb === 'transcript';
  if (!drop && !(command === 'zones' && verb === 'transcripts')) return null;
  if (!id || id.startsWith('--') || rest.length % 2 !== 0) return null;
  const allowed = drop ? ['--out'] : ['--out', '--since', '--until'];
  const flags = new Map<string, string>();
  for (let i = 0; i < rest.length; i += 2) {
    const [flag, value] = [rest[i] as string, rest[i + 1] as string];
    if (!allowed.includes(flag) || flags.has(flag) || value === '' || value.startsWith('--'))
      return null;
    flags.set(flag, value);
  }
  const out = flags.get('--out');
  const withOut = (request: Raw) => (out === undefined ? { request } : { request, out });
  if (drop)
    return withOut({
      path: `/api/control/drops/${encodeURIComponent(id)}/transcript`,
      method: 'GET',
    });
  const since = flags.get('--since');
  const until = flags.get('--until');
  if (since === undefined || !DAY_ARG.test(since)) return null;
  if (until !== undefined && !DAY_ARG.test(until)) return null;
  const query = new URLSearchParams({ since, ...(until === undefined ? {} : { until }) });
  return withOut({
    path: `/api/control/zones/${encodeURIComponent(id)}/transcripts?${query}`,
    method: 'GET',
  });
}

/** `drops extend-retention <dropId> <hours>` and `drops cancel <dropId>`: a pending push's. */
function dropsRequest(args: string[]): Raw | null {
  const [, what, dropId, hours, ...rest] = args;
  if (!dropId || rest.length > 0) return null;
  const path = `/api/control/drops/${encodeURIComponent(dropId)}`;
  if (what === 'cancel') return hours === undefined ? { path: `${path}/cancel`, body: {} } : null;
  if (what !== 'extend-retention' || hours === undefined || !/^[0-9]+$/.test(hours)) return null;
  const n = Number(hours);
  return n >= 1 && n <= 168 ? { path: `${path}/extend-retention`, body: { hours: n } } : null;
}

/** `public-url set <url>`, `public-url clear` and `public-url check` (issue #139). */
function publicUrlRequest(args: string[]): Raw | null {
  const [, what, url, ...rest] = args;
  const path = '/api/control/server/public-url';
  if (rest.length > 0) return null;
  if (what === 'set' && url) return { path, method: 'PUT', body: { publicUrl: url } };
  if (url !== undefined) return null;
  if (what === 'clear') return { path, method: 'PUT', body: { publicUrl: null } };
  if (what === 'check') return { path: `${path}/check`, body: {} };
  return null;
}

/**
 * `sticks [--json]`, `sticks slots <name-or-id> <n>`: each stick's trooper count; `sticks remove
 * <name-or-id>` and `sticks cancel <invite>` (issue #138); `sticks upgrade <name-or-id>` and
 * `sticks upgrade --all` (issue #428).
 */
function sticksRequest(args: string[]): Raw | null {
  const [, what, stick, n, ...rest] = args;
  if (what === undefined || (what === '--json' && args.length === 2))
    return { path: '/api/control/sticks', method: 'GET' };
  if (what === 'upgrade' && stick && n === undefined)
    return {
      path:
        stick === '--all'
          ? '/api/control/sticks/upgrade-all'
          : `/api/control/sticks/${encodeURIComponent(stick)}/upgrade`,
      body: {},
    };
  if ((what === 'remove' || what === 'cancel') && stick && n === undefined) {
    const path =
      what === 'remove'
        ? `/api/control/sticks/${encodeURIComponent(stick)}/remove`
        : `/api/control/sticks/invites/${encodeURIComponent(stick)}/cancel`;
    return { path, body: {} };
  }
  if (what !== 'slots' || !stick || n === undefined || rest.length > 0 || !/^[0-9]+$/.test(n))
    return null;
  return {
    path: `/api/control/sticks/${encodeURIComponent(stick)}/slots`,
    body: { slots: Number(n) },
  };
}

type StickView = {
  id: string;
  name: string;
  slots: number;
  desiredSlots: number | null;
  maxSlots: number;
  running: number;
  lastSeenAt: string | null;
  /** Absent from a server older than issue #428. */
  version?: string | null;
  upgrade?: StickUpgradeView;
};

/** `ctl sticks` and `ctl sticks slots` as lines a person reads. */
function sticksLines(args: string[], body: Record<string, unknown>): string[] {
  const troopers = (n: number) => `${n} trooper${n === 1 ? '' : 's'}`;
  if (args[1] === 'remove') {
    const b = body as { id: string; name: string };
    return [`stick ${b.name} (${b.id}) removed: its token is revoked`];
  }
  if (args[1] === 'cancel') {
    const b = body as { id: string; name: string };
    return [`invite for ${b.name} (${b.id}) cancelled: its code no longer works`];
  }
  if (args[1] === 'upgrade' && args[2] === '--all') {
    const b = body as { requested: string[]; skipped: { name: string; reason: string }[] };
    return [
      `requested: ${b.requested.length === 0 ? 'none' : b.requested.join(', ')}`,
      ...b.skipped.map((k) => `skipped ${k.name}: ${k.reason}`),
    ];
  }
  if (args[1] === 'upgrade') {
    const b = body as { id: string; name: string; target: string };
    return [
      `stick ${b.name} (${b.id}): upgrade to v${b.target} requested; it upgrades once its running drops end`,
    ];
  }
  if (args[1] === 'slots') {
    const b = body as { id: string; slots: number; maxSlots: number };
    return [`stick ${b.id}: ${troopers(b.slots)} at once (allows up to ${b.maxSlots})`];
  }
  const sticks = (body.sticks ?? []) as StickView[];
  if (sticks.length === 0) return ['no stick has enrolled'];
  return sticks.map(
    (s) =>
      `${s.name} (${s.id}): ${troopers(s.slots)} (desired ${s.desiredSlots ?? '-'}, max ${s.maxSlots}), ${s.running} running, last seen ${s.lastSeenAt ?? 'never'}` +
      (s.version ? `, v${s.version}` : '') +
      (s.upgrade ? `, ${upgradeWords(s.upgrade)}` : ''),
  );
}

/** One open briefing as `GET /api/control/briefings` serves it. */
type BriefingView = {
  id: number;
  zone: string;
  kind: string;
  decision: string;
  options: { id: string; label: string; effectText?: string }[];
  optionsDigest: string;
  about?: { text: string; url?: string };
  why?: string;
  recommendation?: string;
  onHold?: string;
};

/**
 * `ctl briefings` as text a person reads without the page (#226): per briefing its id, zone and
 * kind, About with its URL, the decision, why, recommendation and on hold, each option with what
 * it does, how to rule, and its page. Control characters are dropped from every line.
 */
export function briefingsLines(body: { briefings?: BriefingView[] }, base: string): string[] {
  const briefings = body.briefings ?? [];
  if (briefings.length === 0) return ['nothing is waiting on you'];
  const url = (path: string) => new URL(path, base).href;
  const out: string[] = [];
  for (const [i, b] of briefings.entries()) {
    if (i > 0) out.push('');
    const about = b.about ?? { text: '' };
    out.push(
      `Briefing ${b.id} (zone ${b.zone}, ${b.kind})`,
      `  About: ${about.text}${about.url ? ` <${about.url}>` : ''}`,
      `  Decision: ${b.decision}`,
    );
    if (b.why) {
      out.push('  Why:');
      for (const line of b.why.split('\n')) {
        // A refute's drop page, made absolute so the terminal can open it.
        const full = line.replace(
          /full text: (\/drops\/[A-Za-z0-9_-]+)$/,
          (_, p) => `full text: ${url(p)}`,
        );
        out.push(full === '' ? '' : `    ${full}`);
      }
    }
    if (b.recommendation) out.push(`  Recommendation: ${b.recommendation}`);
    if (b.onHold) out.push(`  On hold: ${b.onHold}`);
    out.push('  Options:');
    for (const o of b.options) {
      out.push(`    ${o.id}: ${o.label}${o.effectText ? `: ${o.effectText}` : ''}`);
    }
    out.push(
      `  Rule: jumpmaster ctl rule ${b.id} <option> --options ${b.optionsDigest} [note]`,
      `  Page: ${url(`/briefings/${b.id}`)}`,
    );
  }
  return out;
}

/** `usage override [--starts N] [--hours N]` or `usage override --clear` (#728). */
function usageRequest(args: string[]): Raw | null {
  const [, verb, ...rest] = args;
  if (verb !== 'override') return null;
  const path = '/api/control/usage/override';
  if (rest.length === 1 && rest[0] === '--clear') return { path, method: 'DELETE' };
  const body: { starts?: number; hours?: number } = {};
  for (let i = 0; i < rest.length; i += 2) {
    const key = rest[i] === '--starts' ? 'starts' : rest[i] === '--hours' ? 'hours' : null;
    const value = rest[i + 1];
    if (key === null || body[key] !== undefined || !value || !/^[1-9][0-9]?$/.test(value))
      return null;
    body[key] = Number(value);
  }
  return { path, body };
}

function rawRequest(args: string[]): Raw | null {
  const [command, zone] = args;
  if (command === 'usage') return usageRequest(args);
  if (command === 'sticks') return sticksRequest(args);
  if (command === 'public-url') return publicUrlRequest(args);
  if (command === 'config') return configRequest(args);
  if (command === 'secrets') return secretsRequest(args);
  if (command === 'settings') return settingsRequest(args);
  if (command === 'intake') return intakeRequest(args);
  if (command === 'mcp-tokens') return mcpTokensRequest(args);
  if (command === 'github') return githubRequest(args);
  if (command === 'detect')
    return args.length === 2 && zone && REPO_ARG.test(zone)
      ? { path: '/api/control/detect', body: { repo: zone } }
      : null;
  const transcript = transcriptArgs(args);
  if (transcript) return transcript.request;
  if (command === 'zones') return zonesRequest(args);
  if (command === 'drops') return dropsRequest(args);
  if (command === 'briefings')
    return args.length === 1 || (args.length === 2 && args[1] === '--json')
      ? { path: '/api/control/briefings', method: 'GET' }
      : null;
  // What Jumpmaster is doing and why it waits: the home banner's line.
  if (command === 'status')
    return args.length === 1 || (args.length === 2 && args[1] === '--json')
      ? { path: '/api/control/status', method: 'GET' }
      : null;
  // Setup and the passphrase. The passphrase itself comes from stdin, never argv.
  if (command === 'setup-code')
    return args.length === 1 ? { path: '/api/control/setup/code', body: {} } : null;
  if (command === 'setup')
    return args.length === 2 && zone === 'reopen'
      ? { path: '/api/control/setup/reopen', body: {} }
      : null;
  if (command === 'passphrase')
    return args.length === 2 && zone === 'set'
      ? { path: '/api/control/passphrase', method: 'PUT', body: {} }
      : null;
  if (command === 'labels')
    return args.length === 2 && zone
      ? { path: `/api/control/zones/${encodeURIComponent(zone)}/labels`, body: {} }
      : null;
  if (command === 'doctor') {
    // The latest run, as the doctor page shows it: a read, nothing runs.
    if (args.includes('--last'))
      return args.slice(1).every((a) => a === '--last' || a === '--json')
        ? { path: '/api/control/doctor', method: 'GET' }
        : null;
    const drop = args.includes('--drop');
    const cancel = args.includes('--cancel');
    // `--artifacts <dir>` is ctl's own (where the fails' files go): not part of the request.
    const rest = args.slice(1);
    const at = rest.indexOf('--artifacts');
    if (at >= 0) {
      const dir = rest[at + 1];
      if (!dir || dir.startsWith('--')) return null;
      rest.splice(at, 2);
    }
    const words = rest.filter((a) => a !== '--json' && a !== '--drop' && a !== '--cancel');
    if (words.some((w) => w.startsWith('--')) || words.length > 1) return null;
    const [only] = words;
    // A doctor drop is for one zone, and spends a turn of usage: never all zones at once.
    if (drop && cancel) return null;
    if (cancel)
      return only ? { path: '/api/control/doctor/drop', body: { zone: only, cancel: true } } : null;
    if (drop) return only ? { path: '/api/control/doctor/drop', body: { zone: only } } : null;
    return { path: '/api/control/doctor', body: only ? { zone: only } : {} };
  }
  if (command === 'rule') {
    const [, briefing, optionId, ...rest] = args;
    if (!briefing || !optionId) return null;
    // `--options <digest>` from `ctl briefings`: required to rule on an assistant briefing.
    const digest = rest[0] === '--options' ? rest[1] : undefined;
    if (rest[0] === '--options' && !digest) return null;
    const note = digest ? rest.slice(2) : rest;
    return {
      path: `/api/control/briefings/${encodeURIComponent(briefing)}/rule`,
      body: {
        optionId,
        ...(digest ? { optionsDigest: digest } : {}),
        ...(note.length > 0 ? { note: note.join(' ') } : {}),
      },
    };
  }
  if (command === 'dismiss') {
    // The zone's briefings named, as its briefings page dismisses the ones it shows.
    const ids = args.slice(2);
    if (!zone || ids.length === 0 || !ids.every((i) => /^[1-9][0-9]*$/.test(i))) return null;
    return {
      path: `/api/control/zones/${encodeURIComponent(zone)}/briefings/dismiss`,
      body: { ids: ids.map(Number) },
    };
  }
  if (command === 'backlog')
    return args.length === 2 && zone
      ? { path: `/api/control/zones/${encodeURIComponent(zone)}/backlog`, method: 'GET' }
      : null;
  if (command === 'queue') {
    const issue = args[2];
    if (args.length !== 3 || !zone || !issue || !/^[1-9][0-9]*$/.test(issue)) return null;
    return {
      path: `/api/control/zones/${encodeURIComponent(zone)}/queue`,
      body: { issue: Number(issue) },
    };
  }
  if (command === 'crew-cycle') {
    if (!zone) return null;
    return { path: `/api/control/zones/${encodeURIComponent(zone)}/crew-cycle`, body: {} };
  }
  if (command === 'kill' || command === 'unkill') {
    return { path: '/api/control/kill', body: { engaged: command === 'kill' } };
  }
  const mode = command === undefined ? undefined : MODES[command];
  if (mode === undefined || !zone) return null;
  return { path: `/api/control/zones/${encodeURIComponent(zone)}`, body: { mode } };
}

const STATUS_WORD: Record<DoctorCheck['status'], string> = {
  pass: 'PASS',
  warn: 'WARN',
  fail: 'FAIL',
  skip: 'SKIP',
  info: 'INFO',
};

/** The doctor's run as lines a person reads: each check, then its fix and doc for any not passing. */
export function formatDoctor(
  run: {
    id: number;
    finishedAt: string | null;
    checks: DoctorCheck[];
  },
  /** The artifacts `--artifacts` wrote, by check. */
  opts: { written?: Map<DoctorCheck, { path: string; overwrote: boolean }> } = {},
) {
  const lines = [`Jumpmaster doctor, run ${run.id} (${run.finishedAt ?? 'unfinished'})`, ''];
  const zoneWidth = Math.max(4, ...run.checks.map((c) => (c.zoneId ?? '').length));
  const idWidth = Math.max(...run.checks.map((c) => c.id.length));
  for (const c of run.checks) {
    lines.push(
      `${STATUS_WORD[c.status]}  ${(c.zoneId ?? '').padEnd(zoneWidth)}  ${c.id.padEnd(idWidth)}  ${c.summary}`,
    );
    // Under the summary column: status (4), zone and id, each followed by two spaces.
    const indent = ' '.repeat(4 + 2 + zoneWidth + 2 + idWidth + 2);
    if (c.status !== 'pass' && c.fix)
      for (const [i, l] of c.fix.split('\n').entries())
        lines.push(`${indent}${i === 0 ? 'fix: ' : '     '}${l}`);
    if (c.status !== 'pass' && c.doc) lines.push(`${indent}see: ${c.doc}`);
    const a = c.status === 'pass' || c.status === 'skip' ? undefined : c.action;
    if (a) {
      const verb =
        a.href.endsWith('/labels') && c.zoneId
          ? ` (jumpmaster ctl labels ${c.zoneId})`
          : a.href === '/api/control/doctor/drop' && c.zoneId
            ? ` (jumpmaster ctl doctor ${c.zoneId} --drop)`
            : '';
      lines.push(`${indent}action: ${a.label}: ${a.method ? `${a.method} ` : ''}${a.href}${verb}`);
      if (a.artifact) {
        const written = opts.written?.get(c);
        lines.push(
          written
            ? `${indent}${written.overwrote ? 'overwrote' : 'wrote'} ${written.path}`
            : `${indent}file: ${a.artifact.filename} (jumpmaster ctl doctor --artifacts <dir> writes it)`,
        );
      }
    }
  }
  const n = (s: DoctorCheck['status']) => run.checks.filter((c) => c.status === s).length;
  lines.push(
    '',
    `${n('pass')} pass, ${n('warn')} warn, ${n('fail')} fail, ${n('skip')} skip${n('info') > 0 ? `, ${n('info')} info` : ''}${n('fail') > 0 ? ': fix each FAIL, then run the doctor again' : ''}`,
  );
  return lines;
}

/** JSON shown to a person, a line per write, each line kept whole by `plain` (see `jsonLine`). */
const jsonLines = (value: unknown): string[] =>
  JSON.stringify(value, null, 2).split('\n').map(jsonLine);

const formsOf = (verb: string): string[] => CTL_VERBS.find((v) => v.verb === verb)?.forms ?? [];
const CONFIG_USAGE = formsOf('config').join(' | ');
export const SECRETS_USAGE = formsOf('secrets').join(' | ');
const SETTINGS_USAGE = `usage: ${formsOf('settings').join(' | ')}`;
/** The install-wide settings: the editable document's keys other than the zones. */
const INSTALL_KEYS = Object.keys(EditableSchema.shape).filter((k) => k !== 'dropZones');

/** Every form of every verb, from the manifest. */
const USAGE = `usage: ctl help | ctl <verb> --help | ${CTL_VERBS.flatMap((v) => v.forms).join(' | ')}`;

/** `ctl help`: every verb's forms, grouped by the page that does the same. */
export function ctlHelp(): string {
  const lines = ['usage: ctl <verb> …  (ctl <verb> --help for one verb)', ''];
  for (const page of PAGES) {
    lines.push(`${page}:`);
    for (const v of CTL_VERBS.filter((x) => x.page === page))
      for (const f of v.forms) lines.push(`  ${f}`);
  }
  return lines.join('\n');
}

type Call = (
  method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE',
  path: string,
  body?: unknown,
) => Promise<Response>;
type Change = { path: string; from?: unknown; to?: unknown };
type Issue = { path: string; message: string };

const shown = (v: unknown): string => (v === undefined ? '(unset)' : JSON.stringify(v));
const changeLine = (c: Change): string => `${c.path}: ${shown(c.from)} -> ${shown(c.to)}`;
const issueLine = (i: Issue): string => `issue: ${i.path || '(root)'}: ${i.message}`;
/** A value as typed: JSON when it parses, else the text itself (`readyLabel=go`). */
const valueOf = (text: string): unknown => {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
};
const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** Sets `value` at `path` in `obj` (null removes, as a merge patch would). */
function setPath(obj: Record<string, unknown>, path: string[], value: unknown): void {
  const [head, ...rest] = path as [string, ...string[]];
  if (rest.length === 0) {
    if (value === null) delete obj[head];
    else obj[head] = value;
    return;
  }
  const next = isObject(obj[head]) ? (obj[head] as Record<string, unknown>) : {};
  obj[head] = next;
  setPath(next, rest, value);
}

/** Sets `value` at `path`, keeping `null` (a merge patch's removal) rather than deleting. */
function setPatchPath(obj: Record<string, unknown>, path: string[], value: unknown): void {
  const [head, ...rest] = path as [string, ...string[]];
  if (rest.length === 0) {
    obj[head] = value;
    return;
  }
  const next = isObject(obj[head]) ? (obj[head] as Record<string, unknown>) : {};
  obj[head] = next;
  setPatchPath(next, rest, value);
}

const ZONES_SET_USAGE = 'usage: ctl zones set <zone> <path>=<json>… [--note <text>]';

/**
 * `ctl zones set <zone> <path>=<json>…`: one merge patch for that zone, conditional on the
 * revision it read. The first segment of each path must be a zone key; `id` and `repo` are not
 * changed here (a zone is renamed or moved by removing and re-adding it).
 */
async function runZonesSet(
  args: string[],
  call: Call,
  out: (line: string) => void,
  err: (line: string) => void,
): Promise<number> {
  const [, , zoneId, ...rest] = args;
  let note: string | undefined;
  const words: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === '--note') {
      note = rest[i + 1];
      if (note === undefined) return (err(ZONES_SET_USAGE), 2);
      i += 1;
    } else words.push(rest[i] as string);
  }
  const bad = (seg: string) =>
    seg === '' || ['__proto__', 'constructor', 'prototype'].includes(seg);
  const pairs = words.map((a) => {
    const eq = a.indexOf('=');
    return eq <= 0 ? null : { path: a.slice(0, eq).split('.'), value: valueOf(a.slice(eq + 1)) };
  });
  if (!zoneId || pairs.length === 0 || pairs.some((p) => p === null || p.path.some(bad))) {
    err(ZONES_SET_USAGE);
    return 2;
  }
  for (const p of pairs as { path: string[] }[]) {
    const key = p.path[0] as string;
    if (key === 'id' || key === 'repo') {
      err(`${key} can't be set: remove the zone (ctl zones remove) and add it again`);
      return 2;
    }
    if (!ZONE_KEYS.includes(key)) {
      err(`${key} is not a zone setting; the zone's keys are: ${ZONE_KEYS.join(', ')}`);
      return 2;
    }
  }
  const cur = await call('GET', '/api/control/config');
  if (!cur.ok) {
    out(`${cur.status} ${await cur.text()}`);
    return 1;
  }
  const { revision, config } = (await cur.json()) as {
    revision: number;
    config: { dropZones?: { id?: unknown }[] };
  };
  if (!(config.dropZones ?? []).some((z) => z.id === zoneId)) {
    err(`no zone ${zoneId} in the config: ctl zones list lists them`);
    return 2;
  }
  const zone: Record<string, unknown> = { id: zoneId };
  for (const p of pairs as { path: string[]; value: unknown }[])
    setPatchPath(zone, p.path, p.value);
  const res = await call('PATCH', '/api/control/config', {
    patch: { dropZones: [zone] },
    expectRevision: revision,
    ...(note !== undefined ? { note } : {}),
  });
  if (!res.ok) {
    out(`${res.status} ${await res.text()}`);
    return 1;
  }
  out(appliedLine(await res.json()));
  return 0;
}

/** `ctl zones list | show | remove | egress …` as lines a person reads. */
function zonesLines(args: string[], body: Record<string, unknown>): string[] {
  const [, verb] = args;
  if (verb === 'list') {
    const zones = (body.zones ?? []) as {
      id: string;
      repo: string;
      modeLabel: string;
      egress: string;
      identity: string;
      problems: string[];
    }[];
    if (zones.length === 0) return ['no zones: ctl zones add <owner/name>'];
    return zones.map(
      (z) =>
        `${z.id}  ${z.repo}  ${z.modeLabel}; egress ${z.egress}; ${z.identity}${z.problems.length ? `; needs: ${z.problems.join('; ')}` : ''}`,
    );
  }
  if (verb === 'show') return [`${body.modeLabel}`, ...jsonLines(body.zone)];
  if (verb === 'remove')
    return [`removed zone ${body.removed} (revision ${body.revision}); its history is kept`];
  if (verb === 'egress' && args[2] === 'observed') {
    const hosts = (body.hosts ?? []) as {
      host: string;
      decision: string;
      count: number;
      drops: string[];
    }[];
    if (hosts.length === 0) return [`nothing observed since ${body.since}`];
    return hosts.map((h) => `${h.host}  ${h.decision} ${h.count}x  drops: ${h.drops.join(', ')}`);
  }
  if (verb === 'egress') return [appliedLine(body as never)];
  return [JSON.stringify(body)];
}

/** The applied revision as a line: what changed, and what waits for a restart. */
function appliedLine(body: { revision: number; changed: string[]; restartNeeded: string[] }) {
  const changed = body.changed.length > 0 ? body.changed.join(', ') : 'nothing changed';
  const restart =
    body.restartNeeded.length > 0
      ? `; restart to apply ${body.restartNeeded.join(', ')} (docker compose restart jumpmaster)`
      : '';
  return `revision ${body.revision}: ${changed}${restart}`;
}

/**
 * `ctl settings set <path>=<json>… [--note <text>]`: `ctl config set` limited to the install-wide
 * paths (the Install tab's), so a zone or a boot setting is a usage error before any request.
 */
async function runSettings(
  args: string[],
  call: Call,
  out: (line: string) => void,
  err: (line: string) => void,
): Promise<number> {
  const [, verb, ...rest] = args;
  const usage = () => {
    err(SETTINGS_USAGE);
    return 2;
  };
  if (verb !== 'set') return usage();
  // Flags first: `--note` takes the next word whatever it is, so a note is never read as a path.
  let note: string | undefined;
  const words: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i] as string;
    if (a === '--note') {
      if (i + 1 >= rest.length) return usage();
      note = rest[i + 1];
      i++;
    } else words.push(a);
  }
  if (words.length === 0) return usage();
  for (const w of words) {
    const eq = w.indexOf('=');
    if (eq <= 0) return usage();
    const key = w.slice(0, eq).split('.')[0] as string;
    if (key === 'dropZones') {
      err('a zone is not an install setting: change it with ctl zones set <zone> <path>=<json>');
      return 2;
    }
    if ((BOOT_KEYS as readonly string[]).includes(key)) {
      err(
        `${key} is a boot setting, read at start: set it in the config file or the environment (JM_LISTEN_HOST, JM_LISTEN_PORT, JM_ALLOWED_HOSTS, JM_TLS_TERMINATED, JM_DATA_DIR), then restart`,
      );
      return 2;
    }
    if (!INSTALL_KEYS.includes(key)) {
      err(`${key} is not an install setting; the install settings are: ${INSTALL_KEYS.join(', ')}`);
      return 2;
    }
  }
  // Every word was checked above; the note goes last, after the words it can't be mistaken for.
  return runConfig(
    ['config', 'set', ...words, ...(note !== undefined ? ['--note', note] : [])],
    call,
    out,
    err,
  );
}

/** `ctl mcp-tokens mint | list` as lines: the minted value once, the list never a value. */
function mcpTokenLines(verb: string | undefined, body: Record<string, unknown>): string[] {
  if (verb === 'mint')
    return [
      `MCP token ${body.id} for zone ${body.zoneId} (${body.scope}), expires ${body.expiresAt}`,
      String(body.token),
      `It is shown this once: store it now (a password manager), or revoke it with jumpmaster ctl mcp-tokens revoke ${body.id}.`,
    ];
  if (verb === 'list') {
    const tokens = (body.tokens ?? []) as {
      id: number;
      zoneId: string;
      scope: string;
      label: string;
      expiresAt: string;
      revokedAt: string | null;
      lastUsedAt: string | null;
    }[];
    if (tokens.length === 0)
      return ['no MCP tokens: ctl mcp-tokens mint <zone> <read|write> --days N'];
    return tokens.map(
      (t) =>
        `#${t.id}  ${t.zoneId}  ${t.scope}  ${JSON.stringify(t.label)}  ${t.revokedAt ? `revoked ${t.revokedAt}` : `expires ${t.expiresAt}`}  last used ${t.lastUsedAt ?? 'never'}`,
    );
  }
  return [`revoked MCP token ${body.id}`];
}

/**
 * `ctl config …`. `set` reads the current document and revision, then sends one merge patch
 * conditional on that revision (a zone path `dropZones.<id>.<key>` edits that zone and sends the
 * zone list whole, as a merge patch replaces arrays). `import` reads a local file. `export` writes
 * the JSON alone to stdout, for the host to redirect.
 */
async function runConfig(
  args: string[],
  call: Call,
  out: (line: string) => void,
  err: (line: string) => void,
): Promise<number> {
  const [, verb, ...rest] = args;
  const usage = () => {
    err(`usage: ${CONFIG_USAGE}`);
    return 2;
  };
  const fail = async (res: Response) => {
    out(`${res.status} ${await res.text()}`);
    return 1;
  };
  const flag = (name: string): { value?: string; rest: string[] } | null => {
    const i = rest.indexOf(name);
    if (i < 0) return { rest };
    const value = rest[i + 1];
    if (value === undefined) return null;
    return { value, rest: [...rest.slice(0, i), ...rest.slice(i + 2)] };
  };

  if (verb === 'set') {
    const n = flag('--note');
    if (!n) return usage();
    const pairs = n.rest.map((a) => {
      const eq = a.indexOf('=');
      return eq <= 0 ? null : { path: a.slice(0, eq).split('.'), value: valueOf(a.slice(eq + 1)) };
    });
    // A path segment naming the prototype machinery would set a prototype, here or in the patch.
    const bad = (seg: string) =>
      seg === '' || ['__proto__', 'constructor', 'prototype'].includes(seg);
    if (pairs.length === 0 || pairs.some((p) => p === null || p.path.some(bad))) return usage();
    // The PATCH matches zones by id and never removes one: the list as a whole, or a zone as a
    // whole, is not something `set` can mean.
    if (pairs.some((p) => p?.path[0] === 'dropZones' && p.path.length < 3)) {
      err(
        'dropZones is not set whole or a zone at a time here: add one with ctl zones add, change it with ctl zones set <zone> <path>=<json>, remove one with ctl zones remove <zone>, or replace the whole config with ctl config import <file>',
      );
      return 2;
    }
    const cur = await call('GET', '/api/control/config');
    if (!cur.ok) return fail(cur);
    const { revision, config } = (await cur.json()) as {
      revision: number;
      config: Record<string, unknown>;
    };
    const patch: Record<string, unknown> = {};
    const zones = Array.isArray(config.dropZones)
      ? (config.dropZones as Record<string, unknown>[])
      : [];
    // The PATCH matches zones by id: each touched zone is sent as its own partial patch (a null
    // still removes a key), and the others are left alone.
    const zonePatches = new Map<string, Record<string, unknown>>();
    for (const p of pairs as { path: string[]; value: unknown }[]) {
      if (p.path[0] === 'dropZones' && p.path.length >= 3) {
        const id = p.path[1] as string;
        if (!zones.some((z) => z.id === id)) {
          err(`no zone ${id} in the config: ctl config show lists the zones`);
          return 2;
        }
        const zp = zonePatches.get(id) ?? { id };
        zonePatches.set(id, zp);
        setPatchPath(zp, p.path.slice(2), p.value);
      } else setPath(patch, p.path, p.value);
    }
    if (zonePatches.size > 0) patch.dropZones = [...zonePatches.values()];
    const res = await call('PATCH', '/api/control/config', {
      patch,
      expectRevision: revision,
      ...(n.value !== undefined ? { note: n.value } : {}),
    });
    if (!res.ok) return fail(res);
    out(appliedLine(await res.json()));
    return 0;
  }

  if (verb === 'import') {
    const dry = rest.includes('--dry-run');
    const n = flag('--note');
    if (!n) return usage();
    const words = n.rest.filter((a) => a !== '--dry-run');
    if (words.length !== 1) return usage();
    let config: unknown;
    try {
      config = JSON.parse(readFileSync(words[0] as string, 'utf8')) as unknown;
    } catch (e) {
      err(`cannot read ${words[0]}: ${e instanceof Error ? e.message : String(e)}`);
      return 2;
    }
    // A real import is conditional on the revision read just before it, as `set` is.
    let expectRevision: number | undefined;
    if (!dry) {
      const cur = await call('GET', '/api/control/config');
      if (!cur.ok) return fail(cur);
      expectRevision = ((await cur.json()) as { revision: number }).revision;
    }
    const res = await call('POST', '/api/control/config/import', {
      config,
      ...(dry ? { dryRun: true } : { expectRevision }),
      ...(n.value !== undefined ? { note: n.value } : {}),
    });
    if (!res.ok) return fail(res);
    if (dry) {
      const body = (await res.json()) as { changes: Change[]; issues: Issue[] };
      for (const c of body.changes) out(changeLine(c));
      for (const i of body.issues) out(issueLine(i));
      out(
        body.issues.length > 0 ? 'dry run: refused, nothing applied' : 'dry run: nothing applied',
      );
      return body.issues.length > 0 ? 1 : 0;
    }
    out(appliedLine(await res.json()));
    return 0;
  }

  const request = configRequest(args);
  if (!request) return usage();
  let body = 'body' in request ? request.body : undefined;
  if (verb === 'rollback') {
    // Conditional on the revision read just before it: a change made meanwhile is a conflict.
    const cur = await call('GET', '/api/control/config');
    if (!cur.ok) return fail(cur);
    const { revision } = (await cur.json()) as { revision: number };
    body = { ...(body as object), expectRevision: revision };
  }
  const res =
    request.method === 'GET'
      ? await call('GET', request.path)
      : await call('POST', request.path, body);
  if (!res.ok) return fail(res);
  if (verb === 'export') {
    // Exactly the JSON, a line per write: `out` ends each line, the last as the JSON's own
    // trailing newline would. A control a string holds raw is written as its JSON escape.
    for (const line of (await res.text()).replace(/\n$/, '').split('\n')) out(jsonLine(line));
    return 0;
  }
  if (verb === 'show') {
    const body = (await res.json()) as {
      mode: string;
      revision: number;
      config: unknown;
      restartPending: string[];
      warnings?: string[];
    };
    if (rest.includes('--json')) {
      out(JSON.stringify(body, null, 2));
      return 0;
    }
    const pending =
      body.restartPending.length > 0 ? `, restart pending: ${body.restartPending.join(', ')}` : '';
    out(`config: ${body.mode} mode, revision ${body.revision}${pending}`);
    for (const w of body.warnings ?? []) out(`warning: ${w}`);
    for (const line of jsonLines(body.config)) out(line);
    return 0;
  }
  if (verb === 'revisions') {
    const { revisions } = (await res.json()) as {
      revisions: {
        id: number;
        createdAt: string;
        via: string;
        note: string | null;
        changes: Change[];
      }[];
    };
    for (const r of revisions) {
      out(`#${r.id} ${r.createdAt} ${r.via}${r.note ? ` ${JSON.stringify(r.note)}` : ''}`);
      for (const c of r.changes) out(`    ${changeLine(c)}`);
    }
    return 0;
  }
  out(`${res.status} ${await res.text()}`);
  return 0;
}

/**
 * `ctl secrets`: the credential routes. `set` takes the value from `--from-file` or stdin, never
 * from argv (the shell history and the process list would keep it), and prints no value.
 */
async function runSecrets(
  args: string[],
  call: Call,
  out: (line: string) => void,
  err: (line: string) => void,
  readStdin: () => Promise<string>,
): Promise<number> {
  const [, verb, name, ...rest] = args;
  const at = (n: string) => `/api/control/secrets/${encodeURIComponent(n)}`;
  const show = async (res: Response) => {
    out(`${res.status} ${await res.text()}`);
    return res.ok ? 0 : 1;
  };
  const usage = () => {
    err(SECRETS_USAGE);
    return 2;
  };
  if (verb === 'list' && !name) return show(await call('GET', '/api/control/secrets'));
  if (verb === 'reload' && !name)
    return show(await call('POST', '/api/control/secrets/reload', {}));
  if (verb === 'vault') {
    const r = vaultRequest(name, rest);
    return r ? show(await call('POST', r.path, r.body ?? {})) : usage();
  }
  if (!name) return usage();
  if (verb === 'copy-to-vault' && rest.length === 0)
    return show(await call('POST', `${at(name)}/copy-to-vault`, {}));
  if (verb === 'test' && rest.length === 0)
    return show(await call('POST', secretTestPath(name), {}));
  if (verb === 'remove' && rest.length === 0) return show(await call('DELETE', secretPath(name)));
  if (verb === 'mint') return runMint(name, rest, call, show, err, readStdin);
  if (verb === 'retire') {
    const path = rest.length === 0 ? retirePath(name) : undefined;
    if (!path) {
      err(`ctl secrets retire takes gitlab-project-token/<zone>/reviewer only. ${SECRETS_USAGE}`);
      return 2;
    }
    return show(await call('POST', path, {}));
  }
  if (verb !== 'set') return usage();
  // Refused before stdin is read and before any request.
  if (isGitlabProjectTokenName(name)) {
    err(PROJECT_TOKEN_SET_REFUSED);
    return 2;
  }
  let file: string | undefined;
  let created: string | undefined;
  for (let i = 0; i < rest.length; i++) {
    const flag = rest[i];
    const v = rest[i + 1];
    if (flag === '--from-file' && v) file = v;
    // A GitLab token's route takes the value only.
    else if (flag === '--created' && v && /^\d{4}-\d{2}-\d{2}$/.test(v) && !isGitlabPatName(name))
      created = v;
    else {
      err(
        `ctl secrets set takes the value from stdin or --from-file, never from argv. ${SECRETS_USAGE}`,
      );
      return 2;
    }
    i++;
  }
  let value: string;
  try {
    value = file
      ? readSecretFile(file, '--from-file')
      : ((await readStdin()).split('\n')[0]?.replace(/\r$/, '') ?? '');
  } catch (e) {
    err((e as Error).message);
    return 2;
  }
  if (!value) {
    err(`ctl secrets set reads the value from stdin or --from-file. ${SECRETS_USAGE}`);
    return 2;
  }
  return show(
    await call('PUT', secretSetPath(name), {
      value,
      ...(created ? { declaredCreatedAt: created } : {}),
    }),
  );
}

/**
 * `ctl secrets mint gitlab-project-token/<zone>` (issue #1105): the bootstrap token from stdin (a
 * hidden prompt on a terminal), never from argv. The answer names roles, fingerprints and token
 * ids only, never a token.
 */
async function runMint(
  name: string,
  rest: string[],
  call: Call,
  show: (res: Response) => Promise<number>,
  err: (line: string) => void,
  readStdin: () => Promise<string>,
): Promise<number> {
  const path = mintPath(name);
  if (!path || rest.length > 0) {
    err(
      `ctl secrets mint takes gitlab-project-token/<zone> only, and the bootstrap token from stdin, never from argv. ${SECRETS_USAGE}`,
    );
    return 2;
  }
  if (process.stdin.isTTY) err('Paste the bootstrap token (it is not shown), then press Enter:');
  const bootstrap = (await readStdin()).split('\n')[0]?.replace(/\r$/, '') ?? '';
  if (!bootstrap) {
    err(`ctl secrets mint reads the bootstrap token from stdin. ${SECRETS_USAGE}`);
    return 2;
  }
  return show(await call('POST', path, { bootstrap }));
}

/**
 * The generated files of the fails (a ruleset, CODEOWNERS) written into `dir`, each by its base
 * name only, so a name can never place a file elsewhere. They hold no secret (the doctor redacts
 * them before they are stored).
 */
function writeArtifacts(
  checks: DoctorCheck[],
  dir: string,
): Map<DoctorCheck, { path: string; overwrote: boolean }> {
  const written = new Map<DoctorCheck, { path: string; overwrote: boolean }>();
  mkdirSync(dir, { recursive: true });
  for (const c of checks) {
    const a = c.status === 'pass' || c.status === 'skip' ? undefined : c.action?.artifact;
    if (!a) continue;
    const name = basename(a.filename);
    if (!name || name === '.' || name === '..') continue;
    const path = join(dir, name);
    const existed = existsSync(path);
    writeFileSync(path, a.text, { mode: 0o644 });
    written.set(c, { path, overwrote: existed });
  }
  return written;
}

/**
 * The first line of stdin, without its line ending (`ctl passphrase set`, `ctl secrets set` and
 * `mint`). On a terminal the typing is not echoed.
 */
async function readStdinLine(): Promise<string> {
  if (process.stdin.isTTY) return readHiddenLine();
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    chunks.push(b);
    if (b.includes(10)) break;
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** One line typed at the terminal, echoed nowhere; empty on Ctrl-C or Ctrl-D. */
function readHiddenLine(): Promise<string> {
  const muted = new Writable({ write: (_chunk, _enc, cb) => cb() });
  const rl = createInterface({ input: process.stdin, output: muted, terminal: true });
  return new Promise((resolve) => {
    let line = '';
    rl.once('line', (l) => {
      line = l;
      rl.close();
    });
    rl.once('SIGINT', () => rl.close());
    rl.once('close', () => resolve(line));
  });
}

/** The operator token from the environment or its file; null (said on `err`) when absent. */
function operatorToken(env: NodeJS.ProcessEnv, err: (line: string) => void): string | null {
  let token: string | undefined;
  try {
    token = readSecret(env, 'JM_OPERATOR_TOKEN');
  } catch (e) {
    err(e instanceof Error ? e.message : String(e));
    return null;
  }
  if (!token) {
    err('JM_OPERATOR_TOKEN or JM_OPERATOR_TOKEN_FILE is required');
    return null;
  }
  return token;
}

/**
 * `--help` asks for a verb's forms only right after its words: `ctl <verb> --help`, or
 * `ctl <verb> <subcommand> --help` (a subcommand is a fixed second word of one of its forms).
 * Anywhere else it is an argument, such as a label.
 */
function helpAsked(verb: { forms: string[] }, args: string[]): boolean {
  if (args[1] === '--help') return args.length === 2;
  const subs = new Set(
    verb.forms
      .map((f) => f.split(' ')[2])
      .filter((w): w is string => !!w && /^[a-z][a-z-]*$/.test(w)),
  );
  return args[2] === '--help' && args.length === 3 && subs.has(args[1] as string);
}

/**
 * The default idempotency key of an intake issue: a UUID (version 8) from the zone and the file's
 * bytes, so running the same file again is the same filing and the server deduplicates it.
 */
export function intakeKey(zone: string, bytes: Buffer): string {
  const h = createHash('sha256').update(zone).update('\0').update(bytes).digest('hex');
  const variant = ((Number.parseInt(h[16] as string, 16) & 0x3) | 0x8).toString(16);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-8${h.slice(13, 16)}-${variant}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/** A request that never reached the server: said in one line, never as a stack. */
class Unreachable extends Error {}

/** Why a fetch failed, as the system says it (`ECONNREFUSED`, `ENOTFOUND`, …). */
function causeOf(e: unknown): string {
  const cause = (e as { cause?: { code?: string; message?: string; errors?: { code?: string }[] } })
    .cause;
  return (
    cause?.code ??
    cause?.errors?.find((x) => x.code)?.code ??
    cause?.message ??
    (e instanceof Error ? e.message : String(e))
  );
}

/**
 * A route missing because its switch is off answers with the router's own 404: say which switch
 * instead (the manifest's `requires`). A handler's 404 (an unknown id) passes through as it is.
 */
function switchOff(method: string, path: string, status: number, text: string): string | null {
  if (status !== 404) return null;
  const route = routeFor(method, path);
  if (!route?.requires) return null;
  try {
    const j = JSON.parse(text) as { message?: unknown; error?: unknown };
    if (j.error === 'Not Found' && typeof j.message === 'string' && j.message.startsWith('Route '))
      return SWITCHES[route.requires];
  } catch {
    return null;
  }
  return null;
}

/** Runs one control command against the server. Returns the process exit code. */
export async function runCtl(
  args: string[],
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch,
  out: (line: string) => void = console.log,
  err: (line: string) => void = console.error,
  readStdin: () => Promise<string> = readStdinLine,
): Promise<number> {
  // Every line passes `plain` here (issue #264), so no formatter can forget it: forge and agent
  // text reaches these lines. `--json` prints the answer as it came; JSON escapes its controls.
  const json = args.includes('--json');
  const toOut = out;
  const toErr = err;
  out = json ? toOut : (line) => toOut(plain(line));
  err = (line) => toErr(plain(line));
  // Help needs no server and no token.
  const lines = (to: (line: string) => void, text: string) => {
    for (const l of text.split('\n')) to(l);
  };
  if (args.length === 0) {
    lines(err, ctlHelp());
    return 2;
  }
  if (args.length === 1 && ['help', '--help', '-h'].includes(args[0] as string)) {
    lines(out, ctlHelp());
    return 0;
  }
  if (args[0] === 'help') {
    const named = CTL_VERBS.find((v) => v.verb === args[1]);
    if (!named || args.length > 2) {
      lines(err, ctlHelp());
      return 2;
    }
    for (const f of named.forms) out(f);
    return 0;
  }
  const verb = CTL_VERBS.find((v) => v.verb === args[0]);
  if (verb && helpAsked(verb, args)) {
    for (const f of verb.forms) out(f);
    return 0;
  }
  const base = env.JM_SERVER_URL ?? 'http://127.0.0.1:7420';
  let parsed: URL | undefined;
  try {
    parsed = new URL(base);
  } catch {
    parsed = undefined;
  }
  if (!parsed || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) {
    err(`bad server url ${base}: JM_SERVER_URL is http://host:port or https://host:port`);
    return 1;
  }
  const transcript = transcriptArgs(args);
  if (transcript) return runTranscript(transcript, env, base, fetchImpl, out, err);
  // The whole answer is read here, so a connection cut mid-body is "cannot reach" too.
  const reach: typeof fetch = async (url, init) => {
    try {
      const res = await fetchImpl(url, init);
      const body = await res.arrayBuffer();
      return new Response(res.status === 204 || res.status === 304 ? null : body, {
        status: res.status,
        statusText: res.statusText,
        headers: res.headers,
      });
    } catch (e) {
      throw new Unreachable(`cannot reach ${base}: ${causeOf(e)}`);
    }
  };
  try {
    return await runCtlOn(args, env, base, reach, out, err, readStdin);
  } catch (e) {
    if (!(e instanceof Unreachable)) throw e;
    err(e.message);
    return 1;
  }
}

/**
 * `ctl drops transcript` and `ctl zones transcripts` (issue #195): the export streamed as it
 * arrives, never held whole, to stdout or to `--out`. The file is created 0600 (transcripts hold
 * private code) and never overwrites one already there; a failed export leaves no file.
 */
async function runTranscript(
  t: { request: Raw; out?: string },
  env: NodeJS.ProcessEnv,
  base: string,
  fetchImpl: typeof fetch,
  out: (line: string) => void,
  err: (line: string) => void,
): Promise<number> {
  const token = operatorToken(env, err);
  if (token === null) return 2;
  let fd: number | undefined;
  if (t.out !== undefined) {
    try {
      fd = openSync(t.out, 'wx', 0o600);
      fchmodSync(fd, 0o600); // Whatever the umask.
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      err(
        code === 'EEXIST'
          ? `${t.out} exists: not overwritten (choose another --out, or remove it first)`
          : `cannot write ${t.out}: ${e instanceof Error ? e.message : String(e)}`,
      );
      return 1;
    }
  }
  const fail = (line: string) => {
    if (fd !== undefined) {
      closeSync(fd);
      unlinkSync(t.out as string);
    }
    err(line);
    return 1;
  };
  let res: Response;
  try {
    res = await fetchImpl(new URL(t.request.path, base), {
      method: 'GET',
      headers: { authorization: `Bearer ${token}` },
    });
  } catch (e) {
    return fail(`cannot reach ${base}: ${causeOf(e)}`);
  }
  if (!res.ok) return fail(`${res.status} ${await res.text().catch(() => '')}`);
  const decoder = new TextDecoder();
  let partial = '';
  try {
    for await (const chunk of (res.body ?? []) as AsyncIterable<Uint8Array>) {
      if (fd !== undefined) {
        writeSync(fd, chunk);
        continue;
      }
      const lines = (partial + decoder.decode(chunk, { stream: true })).split('\n');
      partial = lines.pop() ?? '';
      for (const line of lines) out(jsonLine(line));
    }
  } catch (e) {
    return fail(`cannot reach ${base}: the export was cut off (${causeOf(e)})`);
  }
  if (fd !== undefined) {
    closeSync(fd);
    err(`wrote ${t.out}`);
    return 0;
  }
  partial += decoder.decode();
  if (partial !== '') out(jsonLine(partial));
  return 0;
}

async function runCtlOn(
  args: string[],
  env: NodeJS.ProcessEnv,
  base: string,
  fetchImpl: typeof fetch,
  out: (line: string) => void,
  err: (line: string) => void,
  readStdin: () => Promise<string>,
): Promise<number> {
  if (
    args[0] === 'config' ||
    args[0] === 'secrets' ||
    args[0] === 'settings' ||
    (args[0] === 'zones' && args[1] === 'set')
  ) {
    const token = operatorToken(env, err);
    if (token === null) return 2;
    const call: Call = (method, path, body) =>
      fetchImpl(new URL(path, base), {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    if (args[0] === 'zones') return runZonesSet(args, call, out, err);
    if (args[0] === 'settings') return runSettings(args, call, out, err);
    return args[0] === 'secrets'
      ? runSecrets(args, call, out, err, readStdin)
      : runConfig(args, call, out, err);
  }
  const request = ctlRequest(args);
  if (!request) {
    err(USAGE);
    return 2;
  }
  let body = 'body' in request ? request.body : undefined;
  if (request.path === '/api/control/passphrase') {
    const line = (await readStdin()).split('\n')[0]?.replace(/\r$/, '') ?? '';
    if (!line) {
      err(
        'ctl passphrase set reads the passphrase from stdin: printf %s "$PASSPHRASE" | jumpmaster ctl passphrase set',
      );
      return 2;
    }
    body = { passphrase: line };
  }
  if (args[0] === 'intake') {
    // The answers come from a file, as the intake page's form would send them.
    const file = args[3] as string;
    let bytes: Buffer;
    try {
      bytes = readFileSync(file);
      body = JSON.parse(bytes.toString('utf8')) as unknown;
    } catch (e) {
      err(`cannot read ${file}: ${e instanceof Error ? e.message : String(e)}`);
      return 2;
    }
    // The same file run again is the same filing: the key comes from the zone and the bytes,
    // unless the file names its own.
    if (args[2] === 'issue' && isObject(body) && body.idempotencyKey === undefined)
      body = { ...body, idempotencyKey: intakeKey(args[1] as string, bytes) };
  }
  const token = operatorToken(env, err);
  if (token === null) return 2;
  const res = await fetchImpl(
    new URL(request.path, base),
    request.method === 'GET' || request.method === 'DELETE'
      ? { method: request.method, headers: { authorization: `Bearer ${token}` } }
      : {
          method: request.method,
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          body: JSON.stringify(body ?? {}),
        },
  );
  const text = await res.text();
  const off = switchOff(request.method, request.path, res.status, text);
  if (off) {
    err(off);
    return 1;
  }
  if (args[0] === 'doctor' && !args.includes('--drop') && !args.includes('--cancel') && res.ok) {
    const { run } = JSON.parse(text) as {
      run: { id: number; finishedAt: string | null; checks: DoctorCheck[] } | null;
    };
    if (run === null) {
      out('no doctor run yet: jumpmaster ctl doctor runs one');
      return 0;
    }
    const at = args.indexOf('--artifacts');
    const written = at >= 0 ? writeArtifacts(run.checks, args[at + 1] as string) : new Map();
    if (args.includes('--json')) out(JSON.stringify({ run }, null, 2));
    else for (const line of formatDoctor(run, { written })) out(line);
    return run.checks.some((c) => c.status === 'fail') ? 1 : 0;
  }
  if (args[0] === 'status' && res.ok) {
    if (args.includes('--json')) {
      out(JSON.stringify(JSON.parse(text), null, 2));
      return 0;
    }
    const st = JSON.parse(text) as {
      headline: string;
      detail?: string;
      also?: { text: string; href?: string }[];
      action?: { label: string; href: string };
    };
    // Code is in backticks for the page; the terminal gets the words.
    const say = (line: string) => out(line.replace(/`([^`]*)`/g, '$1'));
    say(st.headline);
    if (st.detail) say(st.detail);
    for (const a of st.also ?? []) say(`- ${a.text}${a.href ? ` (fix: ${a.href})` : ''}`);
    if (st.action) say(`next: ${st.action.label}: ${st.action.href}`);
    return 0;
  }
  if (args[0] === 'briefings' && res.ok) {
    const parsed = JSON.parse(text) as { briefings?: BriefingView[] };
    if (args.includes('--json')) out(JSON.stringify(parsed, null, 2));
    else for (const line of briefingsLines(parsed, base)) out(line);
    return 0;
  }
  if (args[0] === 'sticks' && args[1] === 'upgrade' && !res.ok) {
    // A refusal is its reason, on its own line (issue #428).
    let reason: unknown;
    try {
      reason = (JSON.parse(text) as { error?: unknown }).error;
    } catch {
      reason = undefined;
    }
    if (typeof reason === 'string') {
      err(args[2] === '--all' ? reason : `stick ${args[2]}: ${reason}`);
      return 1;
    }
  }
  if (args[0] === 'sticks' && res.ok) {
    const parsed = JSON.parse(text) as Record<string, unknown>;
    if (args.includes('--json')) out(JSON.stringify(parsed, null, 2));
    else for (const line of sticksLines(args, parsed)) out(line);
    return 0;
  }
  if (args[0] === 'public-url' && res.ok) {
    const b = JSON.parse(text) as {
      ok?: boolean;
      message?: string;
      revision?: number;
      publicUrl?: string | null;
    };
    if (args[1] === 'check') {
      out(b.message ?? '');
      return b.ok ? 0 : 1;
    }
    out(`server.publicUrl is ${b.publicUrl ?? 'unset'} (revision ${b.revision})`);
    return 0;
  }
  if (args[0] === 'mcp-tokens' && res.ok) {
    for (const line of mcpTokenLines(args[1], JSON.parse(text))) out(line);
    return 0;
  }
  if (args[0] === 'intake' && args[2] === 'stub' && res.ok) {
    for (const line of (JSON.parse(text) as { markdown: string }).markdown
      .replace(/\n$/, '')
      .split('\n'))
      out(line);
    return 0;
  }
  if (args[0] === 'github' && !request.path.endsWith('/github/recommend') && res.ok) {
    const g = JSON.parse(text) as GuidanceView;
    // The merge ruleset exists only for a zone whose author and reviewer are both GitHub Apps.
    if (args[2] === 'merge-ruleset' && !g.mergeRuleset) {
      err(
        `zone ${args[1]} is not a two-app zone (author and reviewer both GitHub Apps): it has no merge ruleset`,
      );
      return 1;
    }
    for (const line of githubLines(args, g)) out(line);
    return 0;
  }
  if (args[0] === 'zones' && args[1] !== 'add' && res.ok && !args.includes('--json')) {
    for (const line of zonesLines(args, JSON.parse(text))) out(line);
    return 0;
  }
  if (args[0] === 'zones' && args[1] === 'add' && res.ok) {
    // What was written, as `init` says it: the zone, its preset and each gate.
    const added = JSON.parse(text) as {
      zone: string;
      revision: number;
      forge?: string;
      preset?: string;
      egress?: string;
      gates?: { name: string; run: string }[];
    };
    out(
      `added zone ${added.zone} (revision ${added.revision}),${added.forge ? ` forge ${added.forge},` : ''} preset ${added.preset ?? '(image)'}, egress ${added.egress ?? 'monitor'}`,
    );
    for (const g of added.gates ?? []) out(`  gate ${g.name}: ${g.run}`);
    return 0;
  }
  out(`${res.status} ${text}`);
  if ((args[0] === 'kill' || args[0] === 'unkill') && res.ok)
    for (const line of killLines(args[0], text)) out(line);
  return res.ok ? 0 : 1;
}

/** One line per app installation the kill switch could not suspend or unsuspend (issue #225). */
function killLines(command: 'kill' | 'unkill', text: string): string[] {
  let failed: unknown;
  try {
    failed = (JSON.parse(text) as { installations?: { failed?: unknown } }).installations?.failed;
  } catch {
    return [];
  }
  if (!Array.isArray(failed)) return [];
  const verb = command === 'kill' ? 'suspend' : 'unsuspend';
  return failed.map(
    (f: { owner?: unknown; role?: unknown; installationId?: unknown; status?: unknown }) =>
      `could not ${verb} the ${String(f.role)} app installation ${String(f.installationId)} of ${String(f.owner)} (status ${String(f.status)})`,
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await runCtl(process.argv.slice(2));
}
