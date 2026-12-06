import type { FastifyInstance } from 'fastify';
import type { DropZoneConfig } from '../config.js';
import { forgeKind, isHttpsOrigin } from '../forge/kind.js';
import {
  PAT_EXPIRATION_DAYS,
  patTemplateUrl,
  repoOf,
  type ZoneGuidance,
} from '../github/guidance.js';
import {
  githubSetupHref,
  PROJECTS_HREF,
  projectHref,
  SYSTEM_CREDENTIALS_HREF,
  SYSTEM_HISTORY_HREF,
  SYSTEM_OTHER_MACHINES_HREF,
  SYSTEM_SERVER_HREF,
  SYSTEM_STICKS_IMAGES_HREF,
} from '../ui/links.js';
import { DOC, type DoctorAction, type DoctorCheck } from './checks.js';

/**
 * The control that fixes each doctor fail (§10.3): a page in this UI, a page on the repository
 * (with the generated file to bring there), or the install runbook. Every href is a GET to a page;
 * the two writes (create the labels, run a doctor drop) are POST actions the page renders as
 * buttons behind the session's CSRF header, never as links.
 */

export type Action = DoctorAction;

/** Which pages exist in this build: the doctor links to them once they do. */
export type Pages = {
  /** `/projects` and `/projects/:id` (Task 11; moved from `/zones` by issue #615). */
  zones: boolean;
  /** `/system/server` and `/system/history` (Task 13; moved from `/settings/…` by issue #623). */
  settings: boolean;
  /** `/system/credentials` (Task 9; moved from `/settings/credentials` by issue #623). */
  credentials: boolean;
};

/** The pages this build registers (M4.5a, before Tasks 9, 11 and 13); `pagesOf` derives them. */
export const PAGES_M45A: Pages = { zones: false, settings: false, credentials: false };

/**
 * Which pages the running app registers, read from its routes after registration: Tasks 9, 11
 * and 13 bring a page and its links together, with no flag to flip early or forget.
 */
export function pagesOf(app: Pick<FastifyInstance, 'hasRoute'>): Pages {
  const has = (url: string) => app.hasRoute({ method: 'GET', url });
  return {
    zones: has(PROJECTS_HREF),
    settings: has(SYSTEM_SERVER_HREF) && has(SYSTEM_HISTORY_HREF),
    credentials: has(SYSTEM_CREDENTIALS_HREF),
  };
}

export type ActionCtx = { zone?: DropZoneConfig; guidance?: ZoneGuidance; pages: Pages };

const GITHUB = 'https://github.com';
const zonePath = (zone: DropZoneConfig) => projectHref(zone.id);

/** The check's own troubleshooting entry (a heading per id), or the topic the check names. */
const docs = (check: DoctorCheck): Action => ({
  kind: 'docs',
  label: `Read the runbook: ${check.id}`,
  href: check.doc ?? `${DOC}#${check.id.replace(/\./g, '')}`,
});
const app = (label: string, href: string): Action => ({ kind: 'app', label, href });

/** Before the Credentials tab, the wizard step that sets the credential. */
function credentials(check: DoctorCheck, ctx: ActionCtx): Action {
  if (ctx.pages.credentials) return app('Open System, Credentials', SYSTEM_CREDENTIALS_HREF);
  // The check names its credentials (the first is the one the wizard reaches first).
  const claude = check.id === 'claude.token-age' || check.credentials?.[0] === 'claudeToken';
  if (check.id === 'vault.key' || check.id === 'credential.shadowed') return docs(check);
  return claude
    ? app('Set the Claude token (setup step)', '/setup/claude')
    : app('Set the GitHub tokens (setup step)', '/setup/forge');
}

function zoneSection(section: string, words: string) {
  return (check: DoctorCheck, ctx: ActionCtx): Action | undefined =>
    ctx.pages.zones && ctx.zone
      ? app(`Edit the ${words} of ${ctx.zone.id}`, `${zonePath(ctx.zone)}/setup#${section}`)
      : docs(check);
}

function settings(path: string, label: string) {
  return (check: DoctorCheck, ctx: ActionCtx): Action =>
    ctx.pages.settings ? app(label, path) : docs(check);
}

/** The indefinite article for a word: "an" before a vowel sound's letter, else "a". */
const article = (word: string): string => (/^[aeiou]/i.test(word) ? 'an' : 'a');

function reads(role: 'author' | 'reviewer') {
  return (check: DoctorCheck, ctx: ActionCtx): Action =>
    ctx.zone
      ? {
          kind: 'forge',
          label: `Make ${article(role)} ${role} token with the right permissions`,
          href:
            ctx.guidance?.pat[role] ??
            patTemplateUrl(role, repoOf(ctx.zone), { expirationDays: PAT_EXPIRATION_DAYS }),
        }
      : docs(check);
}

/** Without the guidance (GitHub unreadable just now), the GitHub section of Setup has every file. */
const githubPage = (ctx: ActionCtx, what: string): Action | undefined =>
  ctx.zone ? app(`Get the ${what} for ${ctx.zone.id}`, githubSetupHref(ctx.zone.id)) : undefined;

type Rule = (check: DoctorCheck, ctx: ActionCtx) => Action | undefined;

/**
 * A page of a GitLab zone's project (#976), built only from its stored `gitlab.baseUrl` (an https
 * origin) and project path: never github.com, never the Setup section (which sends the operator
 * here), never a query. Undefined when the zone has no https base URL to build it on.
 */
export function gitlabProjectPage(zone: DropZoneConfig, page: string): string | undefined {
  const base = zone.gitlab?.baseUrl;
  if (typeof base !== 'string' || !isHttpsOrigin(base)) return undefined;
  const path = zone.repo.split('/').map(encodeURIComponent).join('/');
  return `${new URL(base).origin}/${path}/${page}`;
}

/** The GitLab project page that fixes each GitHub-worded check, with the label that names it. */
const GITLAB_PAGES: Record<string, { label: string; page: string }> = {
  'forge.branch-rules': {
    label: 'Open the protected branches on GitLab',
    page: '-/settings/repository#js-protected-branches-settings',
  },
  'forge.codeowners': {
    label: 'Open the repository files on GitLab (CODEOWNERS)',
    page: '-/tree/HEAD',
  },
  'forge.ci': {
    label: 'Open the merge request settings on GitLab (Pipelines must succeed)',
    page: '-/settings/merge_requests',
  },
  'zone.ready-label': { label: 'Open the labels on GitLab', page: '-/labels' },
};

/**
 * For a GitLab zone, the check's GitLab project page. A zone with no https base URL (which config
 * refuses) gets no link: the runbook is on github.com, and the GitHub rules would loop to Setup.
 */
const gitlabAction = (check: DoctorCheck, zone: DropZoneConfig): Action | undefined => {
  const target = GITLAB_PAGES[check.id];
  const href = target && gitlabProjectPage(zone, target.page);
  return target && href ? { kind: 'forge', label: target.label, href } : undefined;
};

const TABLE: Record<string, Rule> = {
  'config.listen': settings(SYSTEM_SERVER_HREF, 'Open System, Server'),
  'server.public-url': settings(SYSTEM_OTHER_MACHINES_HREF, 'Open System, Server, Other machines'),
  'server.image-mirror': () => app('See the images on Sticks', SYSTEM_STICKS_IMAGES_HREF),
  'claude.plan': settings(SYSTEM_SERVER_HREF, 'Open System, Server'),
  'usage.gate': settings(SYSTEM_SERVER_HREF, 'Open System, Server'),
  'config.file': settings(SYSTEM_HISTORY_HREF, 'Open System, History'),
  'config.uid': docs,
  'transcripts.retention': docs,
  'install.github-rate-limit': docs,
  'config.secret-files': docs,
  // Server's install settings carry the restart-pending badge and the restart command.
  'config.restart': settings(SYSTEM_SERVER_HREF, 'Open System, Server'),
  'claude.token-age': credentials,
  'forge.author': credentials,
  'forge.reviewer': credentials,
  'forge.admin': credentials,
  'forge.private-clone': credentials,
  'credential.install': credentials,
  'credential.missing': credentials,
  'credential.kind': credentials,
  'credential.same': credentials,
  'credential.shadowed': credentials,
  'vault.key': credentials,
  'forge.author-reads': reads('author'),
  'forge.reviewer-reads': reads('reviewer'),
  // The install-wide line is fixed in the install directory; a zone's line by its read token.
  'chat.service': (check, ctx) => (check.zoneId ? credentials(check, ctx) : docs(check)),
  'control.kill': () => app('Open the kill switch in the top bar', '/'),
  'stick.seen': () => app('See the sticks on home', '/'),
  'stick.image-policy': () => app('See the sticks on home', '/'),
  'stick.capabilities': () => app('See the sticks on home', '/'),
  'stick.volumes': () => app('See the sticks on home', '/'),
  'forge.branch-rules': (check, ctx) =>
    ctx.guidance
      ? {
          kind: 'forge',
          label: 'Import the ruleset file on GitHub',
          href: ctx.guidance.rulesUrl,
          artifact: { filename: ctx.guidance.ruleset.filename, text: ctx.guidance.ruleset.text },
        }
      : (githubPage(ctx, 'ruleset file') ?? docs(check)),
  'forge.codeowners': (check, ctx) =>
    ctx.guidance
      ? {
          kind: 'forge',
          label: 'Create .github/CODEOWNERS on GitHub',
          href: ctx.guidance.codeowners.newFileUrl,
          artifact: { filename: 'CODEOWNERS', text: ctx.guidance.codeowners.text },
        }
      : (githubPage(ctx, 'CODEOWNERS text') ?? docs(check)),
  'forge.ci': (check, ctx) => {
    if (!ctx.zone) return docs(check);
    const jobs = ctx.guidance?.ciJobs ?? [];
    return {
      kind: 'forge',
      label: `Open GitHub Actions${jobs.length > 0 ? ` (detected jobs: ${jobs.join(', ')})` : ''}`,
      href: `${GITHUB}/${ctx.zone.repo}/actions`,
    };
  },
  'forge.labels': (check, ctx) =>
    ctx.zone
      ? {
          kind: 'app',
          label: 'Create the missing labels',
          href: `/api/control/zones/${encodeURIComponent(ctx.zone.id)}/labels`,
          method: 'POST',
        }
      : docs(check),
  'zone.ready-label': (check, ctx) =>
    ctx.zone
      ? {
          kind: 'forge',
          label: 'Open the labels on GitHub',
          href: `${GITHUB}/${ctx.zone.repo}/labels`,
        }
      : docs(check),
  'zone.mode': (_c, ctx) =>
    ctx.pages.zones ? app('Open Projects', PROJECTS_HREF) : app('Open Home (project modes)', '/'),
  // The zone page's sections (Task 11): Stack, Egress, Merging, and Advanced for the rest.
  'zone.preset': zoneSection('stack', 'preset'),
  'zone.services': zoneSection('stack', 'services'),
  'zone.egress': zoneSection('egress', 'egress'),
  'zone.identity': zoneSection('merging', 'identity'),
  'zone.goals': zoneSection('advanced', 'goals'),
  'zone.crew-cap': zoneSection('advanced', 'crew'),
  'zone.doctor-drop': (check, ctx) =>
    ctx.zone
      ? {
          kind: 'app',
          label: `Run a doctor drop for ${ctx.zone.id}`,
          href: '/api/control/doctor/drop',
          method: 'POST',
          body: { zone: ctx.zone.id },
        }
      : docs(check),
};

/** Check ids with no action, and why (none today: every check has at least its runbook entry). */
export const NO_ACTION: Record<string, string> = {};

export const ACTION_IDS = Object.keys(TABLE);

/** The action for a fail or a warn; a pass or a skip has none. */
export function actionFor(check: DoctorCheck, ctx: ActionCtx): Action | undefined {
  if (check.status === 'pass' || check.status === 'skip') return undefined;
  if (ctx.zone && forgeKind(ctx.zone) === 'gitlab' && check.id in GITLAB_PAGES)
    return gitlabAction(check, ctx.zone);
  const rule = TABLE[check.id];
  return rule ? rule(check, ctx) : docs(check);
}
