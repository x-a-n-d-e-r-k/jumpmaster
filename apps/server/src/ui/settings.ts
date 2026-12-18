import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { type GuidanceForge, githubGuidanceForge } from '../api/github.js';
import {
  type AppEntryView,
  appEntryViews,
  DELETE_OLD_KEY,
  type GitlabPatView,
  type GitlabProjectTokenView,
  gitlabPatViews,
  gitlabProjectTokenViews,
} from '../api/secrets.js';
import { withCsrf } from '../auth/guard.js';
import type { BootOrigin } from '../config/boot.js';
import { flagRows } from '../config/catalog.js';
import { type ConfigStore, type RevisionView, VAULT_DISABLED } from '../config/store.js';
import {
  CLAUDE_PLANS,
  type Config,
  MAX_POLL_SECONDS,
  MIN_POLL_SECONDS,
  mcpConfigOf,
  planLabel,
} from '../config.js';
import type { Db } from '../db/open.js';
import { FABLE_MAX_UTILIZATION, FABLE_REVIEW_MAX_UTILIZATION } from '../fable.js';
import { forgeKind } from '../forge/kind.js';
import { listMcpTokens, MAX_TOKEN_DAYS, type McpTokenInfo } from '../mcp/tokens.js';
import {
  defaultTailscaleDeps,
  PUBLIC_URL_NEEDED,
  publicOrigin,
  SHARED_BACKOFF_HINT,
  type TailscaleDeps,
  type TailscaleGuidance,
  tailscaleGuidance,
} from '../reach.js';
import {
  CREDENTIAL_ROLES,
  type CredentialName,
  credentialCreatedAt,
  isInstallCredential,
  type OtherSource,
  parseGateSecretName,
  type ResolvedCredential,
} from '../vault/credentials.js';
import { VAULT_KEY_IN_DATA_DIR } from '../vault/vault.js';
import { FLAGS_SCRIPT, renderFlagsForm, savedNote } from './flags.js';
import {
  SYSTEM_ADVANCED_HREF,
  SYSTEM_CREDENTIALS_HREF,
  SYSTEM_HISTORY_HREF,
  SYSTEM_MCP_TOKENS_HREF,
  SYSTEM_OTHER_MACHINES_HREF,
  SYSTEM_SERVER_HREF,
} from './links.js';
import {
  escapeHtml,
  PROJECTS_HREF,
  page,
  projectHref,
  systemNav,
  tokenAgeBanner,
} from './pages.js';
import {
  CONFIG_ANSWER_FN,
  type Control,
  RESTART_NOTE,
  settingControl,
  settingId,
} from './setting-controls.js';
import { appOptionsFor, CLAUDE_SAVED, forgeGuideFor, guideSection } from './setup.js';
import {
  PROJECT_WORDS_FN,
  projectWords,
  type ZoneRef,
  zoneName,
  zoneNamer,
  zoneNameText,
  zoneTextNamer,
} from './zone-name.js';

/**
 * Settings, part one: the Credentials tab (§7.5, §10.3). A page over Task 4's secret routes, with
 * no route of its own: every write is a `PUT`, a `POST …/test` or a `DELETE` there, behind the
 * session's CSRF header and sudo. The page holds no value: each credential shows as its source,
 * fingerprint, login and dates. A file's or the environment's credential is read-only here, with
 * where it comes from and how to change it.
 *
 * Part two (Task 13): **Install** (the install-wide settings through the config routes, guarded
 * ones through the confirmation page, the boot settings read-only with where they are set),
 * **MCP tokens** (§7.5: made with a zone, a scope and an expiry, the value shown once and only
 * after sudo; listed without values; revoked) and **History** (the revisions with their changes,
 * guarded and re-add marks, and Revert, a rollback through the same routes).
 */

export { TOKEN_BANNER_DAYS, tokenAgeBanner } from './pages.js';

const DAY_MS = 86_400_000;

/** The Claude token's age in whole days, when its making is dated (vault, or the config). */
export function claudeTokenDays(store: ConfigStore, now: Date): number | undefined {
  const resolved = store.resolved();
  if (resolved.claudeToken.source === 'missing') return undefined;
  const made = credentialCreatedAt('claudeToken', resolved, store.current().claude);
  const t = made === undefined ? Number.NaN : Date.parse(made);
  return Number.isFinite(t) ? Math.floor((now.getTime() - t) / DAY_MS) : undefined;
}

const day = (iso: string | undefined): string => (iso ? escapeHtml(iso.slice(0, 10)) : '-');

/** What a credential is for; a gate secret's zone is named by its repository. */
export function roleOf(name: CredentialName, zones: readonly ZoneRef[]): string {
  if (isInstallCredential(name)) return CREDENTIAL_ROLES[name];
  const g = parseGateSecretName(name);
  const zone = g ? zoneTextNamer(zones)(g.zoneId) : '?';
  return `gate secret ${g?.name ?? '?'} for ${zone}: gate steps can read it`;
}

/** Another source that holds a value too, in a few words (never the value). */
function otherWords(o: OtherSource): string {
  if (o.source === 'vault') return 'the vault';
  return `<code>${escapeHtml(o.path ?? '?')}</code>`;
}

function sourceCell(c: ResolvedCredential): string {
  const overriding = c.overriding?.length
    ? `, overriding ${c.overriding.map(otherWords).join(' and ')}`
    : '';
  if (c.source === 'vault') return `vault (encrypted)${overriding}`;
  if (c.source === 'file') return `file <code>${escapeHtml(c.path ?? '?')}</code>${overriding}`;
  if (c.source === 'env')
    return `environment variable <code>${escapeHtml(c.path ?? '?')}</code>${overriding}`;
  return c.undecryptable
    ? 'not set: the stored value does not decrypt with the vault key (enter it again)'
    : 'not set';
}

/** Replace, Test and Remove for one credential, or why Replace is not this page's to do. */
function actionsCell(
  name: CredentialName,
  c: ResolvedCredential,
  vault: { on: boolean; prefer: boolean },
  claudeDated: boolean,
): string {
  const n = escapeHtml(name);
  const vaultOn = vault.on;
  // A variable's or file's value is copied server-side: the button sends only the name.
  const copy =
    vaultOn && (c.source === 'file' || c.source === 'env')
      ? ` <button type="button" class="copy" data-name="${n}">Copy into the vault</button>`
      : '';
  const test = c.value ? ` <button type="button" class="test" data-name="${n}">Test</button>` : '';
  // A vault entry behind the variable or file in use (a copy) can be removed: the variable or
  // file stays in use, and an empty vault can be turned off.
  const hidden =
    vaultOn && c.overriding?.some((o) => o.source === 'vault')
      ? ` <button type="button" class="remove" data-name="${n}">Remove from the vault</button>`
      : '';
  const disabled = (why: string) =>
    `<button type="button" disabled>Replace</button>${test}${copy}${hidden} <small>${why}</small>`;
  // With the vault preferred, a value entered here wins over the variable or file.
  if ((c.source === 'file' || c.source === 'env') && vaultOn && vault.prefer)
    return `${replaceForm(n, claudeDated)}${test}${copy}${hidden}`;
  // A variable or file credential is never a dead button: Replace moves credentials to the vault
  // (turning it on if it is off, and preferring it), then the page shows the Replace form.
  const useVault = (why: string) =>
    `<button type="button" class="use-vault" data-name="${n}">Replace</button>${test}${copy}${hidden} <small>${why}. Replace stores a new value in the vault, which then wins over variables and files.</small>`;
  if (c.source === 'file')
    return useVault(
      `managed by ${escapeHtml(c.path ?? '?')}: replace that file and run <code>jumpmaster ctl secrets reload</code> to change it there`,
    );
  if (c.source === 'env')
    return useVault(
      `set by the environment variable ${escapeHtml(c.path ?? '?')}: change it where the server's environment is set, and restart the server, to change it there`,
    );
  if (!vaultOn) return disabled(escapeHtml(VAULT_DISABLED));
  // A vault entry that no longer decrypts can be removed too (then entered again).
  const remove =
    c.source === 'vault' || c.undecryptable
      ? ` <button type="button" class="remove" data-name="${n}">Remove</button>`
      : '';
  return `${replaceForm(n, claudeDated)}${test}${remove}`;
}

/** The Replace form for one (escaped) name: the value goes in a PUT body only. */
function replaceForm(n: string, claudeDated: boolean): string {
  const made = claudeDated
    ? ' <label>Made on <input type="date" name="declaredCreatedAt"></label>'
    : '';
  return `<form class="replace" data-name="${n}"><input type="password" name="value" autocomplete="off" spellcheck="false" aria-label="New value for ${n}">${made} <button>Replace</button> <span class="replace-out" role="status"></span></form>`;
}

/**
 * The vault's switches: Turn on while it is off; Prefer the vault while it is on; Turn off only
 * for an empty vault Settings turned on (else what to do first).
 */
function vaultSection(store: ConfigStore): string {
  const vault = store.vault();
  if (vault === 'disabled')
    return `<p class="warn">${escapeHtml(VAULT_DISABLED)}</p>${
      // No secrets directory: Turn on writes the key beside the data (issue #258). It still works.
      store.vaultKeyGoesToDataDir()
        ? `\n<p class="warn">${escapeHtml(VAULT_KEY_IN_DATA_DIR)}</p>`
        : ''
    }
<p><button type="button" id="vault-on">Turn on the vault</button> <small>Writes a new random key to <code>vault_key</code> under the secrets directory, or under the data directory's <code>vault/</code> when none is set (mode 0600, never over an existing file) and opens the vault now, with no restart; it stays on across restarts. Keep that file with your backups: the database holds only ciphertext.</small></p>`;
  const prefer = store.preferVault();
  const order = prefer
    ? 'A credential in the vault wins over its variable or file.'
    : 'A variable, or a file under <code>secrets/</code> with the credential’s name, wins over the vault.';
  const n = vault.count();
  const off =
    store.vaultKeyFrom() === 'env'
      ? '<small>The key is set by <code>JM_VAULT_KEY_FILE</code>: to turn the vault off, empty it, unset that variable and restart.</small>'
      : n > 0
        ? `<small>The vault holds ${n} credential${n === 1 ? '' : 's'}: to turn it off, remove them first.</small>`
        : '<button type="button" id="vault-off">Turn off the vault</button>';
  return `<p>The vault is on: a credential entered here is tested, encrypted and never shown back. ${order}</p>
<p><label><input type="checkbox" id="prefer-vault"${prefer ? ' checked' : ''}> Prefer the vault</label> <small>On, a vault entry wins over a variable or file for the same credential; it applies at once.</small></p>
<p>${off}</p>`;
}

function rowFor(
  name: CredentialName,
  c: ResolvedCredential,
  store: ConfigStore,
  vault: { on: boolean; prefer: boolean },
) {
  const created =
    credentialCreatedAt(name, store.resolved(), store.current().claude) ?? c.declaredCreatedAt;
  const test = c.testResult ? `${escapeHtml(c.testResult)} <small>${day(c.testedAt)}</small>` : '-';
  return `<tr data-credential="${escapeHtml(name)}"><td><code>${escapeHtml(name)}</code><br><small>${escapeHtml(roleOf(name, store.current().dropZones))}</small></td><td data-col="source">${sourceCell(c)}</td><td data-col="fingerprint">${c.fingerprint ? `<code>${escapeHtml(c.fingerprint)}</code>` : '-'}</td><td data-col="login">${c.login ? escapeHtml(c.login) : '-'}</td><td data-col="set">${day(c.setAt)}</td><td data-col="created">${day(created)}</td><td data-col="test">${test}</td><td data-col="actions">${actionsCell(name, c, vault, name === 'claudeToken')}</td></tr>`;
}

/** The Claude plan, as the wizard's Claude step offers it: a choice in db mode, the file's otherwise. */
function planSection(store: ConfigStore, config: Config): string {
  if (store.mode() === 'file')
    return `<p>Plan <strong>${escapeHtml(config.claude.plan)}</strong> (set in the config file)</p>`;
  const plans = CLAUDE_PLANS.map(
    (p) =>
      `<option value="${p}"${config.claude.plan === p ? ' selected' : ''}>${escapeHtml(planLabel(p))}</option>`,
  ).join('');
  return `<form id="plan"><label>Plan <select name="plan">${plans}</select></label> <button>Save the plan</button></form>`;
}

/** The link to a GitHub App's page, by its slug (URL-encoded, then escaped). */
const appUrl = (slug: string) => escapeHtml(`https://github.com/apps/${encodeURIComponent(slug)}`);

/**
 * Replace key for a vault app entry (#487, ruling 103): a hidden form with a textarea for the new
 * PEM, which travels in a `PUT` body only. A file entry is replaced in its file; a missing or
 * undecryptable one has no key to replace.
 */
function appKeyForm(a: AppEntryView, owner: string, role: string): string {
  const page =
    a.slug === undefined
      ? "the app's GitHub page"
      : `the app's page, <a href="${appUrl(a.slug)}">${appUrl(a.slug)}</a>`;
  return ` <button type="button" class="app-replace" data-owner="${owner}" data-role="${role}">Replace key</button><form class="app-key" data-owner="${owner}" data-role="${role}" hidden><p><small>Generate a new private key on ${page}, under <strong>Private keys</strong>, and paste the whole .pem file here. Jumpmaster tests it with GitHub before storing it; then delete the old key there.</small></p><textarea name="pem" rows="6" cols="64" autocomplete="off" spellcheck="false" aria-label="New private key for ${owner}/${role}"></textarea><br><button>Replace key</button> <span class="app-key-out" role="status"></span></form>`;
}

/** One app entry's row (#375): what identifies it, never its PEM or client id. */
function appEntryRow(a: AppEntryView): string {
  const owner = escapeHtml(a.owner);
  const role = escapeHtml(a.role);
  const overriding = a.overriding?.length
    ? `, overriding ${a.overriding.map(otherWords).join(' and ')}`
    : '';
  const source =
    a.source === 'vault'
      ? `vault (encrypted)${overriding}`
      : a.source === 'file'
        ? `file <code>${escapeHtml(a.path ?? '?')}</code>${overriding}`
        : a.undecryptable
          ? 'undecryptable'
          : 'not created';
  const slug = a.slug === undefined ? '-' : `<a href="${appUrl(a.slug)}">${escapeHtml(a.slug)}</a>`;
  const test = a.testResult ? `${escapeHtml(a.testResult)} <small>${day(a.testedAt)}</small>` : '-';
  const actions =
    a.source === 'missing'
      ? a.undecryptable
        ? 'The stored entry does not decrypt with the vault key: create the app again, or restore the key it was stored with.'
        : 'Not created yet: one app pair per GitHub owner.'
      : `<a href="${a.slug === undefined ? '#' : `${appUrl(a.slug)}/installations/new`}">Install</a> <button type="button" class="app-test" data-owner="${owner}" data-role="${role}">Test</button>${a.source === 'vault' ? appKeyForm(a, owner, role) : ''}`;
  return `<tr data-app="${owner}/${role}"><td data-col="owner">${owner}</td><td data-col="role">${role}</td><td data-col="source">${source}</td><td data-col="slug">${slug}</td><td data-col="app-id">${a.appId === undefined ? '-' : escapeHtml(a.appId)}</td><td data-col="imported">${day(a.importedAt)}</td><td data-col="test">${test}</td><td data-col="actions">${actions}</td></tr>`;
}

/**
 * Each owner's GitHub App pair the two-bot zones need (#375, spec §4.1/§4.4), from the same views
 * as `GET /api/control/secrets`. Distinct from the create section (`github-apps`, #374).
 */
function appEntriesSection(store: ConfigStore): string {
  const views = appEntryViews(store);
  const body =
    views.length === 0
      ? '<p>GitHub Apps are for two-bot mode: starter projects use tokens.</p>'
      : `<table><tr><th>Owner</th><th>Role</th><th>Source</th><th>App</th><th>App id</th><th>Imported</th><th>Last test</th><th></th></tr>${views.map(appEntryRow).join('')}</table>`;
  return `<section id="app-entries"><h3>GitHub App entries</h3>${body}</section>`;
}

/**
 * One `gitlab-pat/<zone>/<role>` entry's row (#821): its name, zone, role, state, fingerprint and
 * dates, never its value. Set takes a token in a password field; Test and Remove follow once it is
 * set. A starter zone's leftover reviewer offers Remove only: the routes refuse the rest. The read
 * deploy token's row (#875) takes its username as text and its token in a password field.
 */
function gitlabPatRow(v: GitlabPatView, starter: boolean): string {
  const zone = escapeHtml(v.zone);
  const role = escapeHtml(v.role);
  const data = `data-zone="${zone}" data-role="${role}"`;
  const state = v.undecryptable ? "can't be decrypted" : v.set ? 'set' : 'not set';
  const test = v.testResult ? `${escapeHtml(v.testResult)} <small>${day(v.testedAt)}</small>` : '-';
  const leftover = starter && v.role === 'reviewer';
  const name = escapeHtml(v.name);
  // The read deploy token (#875) is `<username>:<token>`: two fields, joined by the page script.
  const set = leftover
    ? ''
    : v.role === 'read'
      ? `<form class="gitlab-read-set" ${data}><input type="text" name="username" autocomplete="off" spellcheck="false" placeholder="deploy token username" aria-label="Deploy token username for ${name}"> <input type="password" name="token" autocomplete="off" spellcheck="false" aria-label="Deploy token for ${name}"> <button>Set</button></form> `
      : `<form class="gitlab-set" ${data}><input type="password" name="value" autocomplete="off" spellcheck="false" aria-label="New token for ${name}"> <button>Set</button></form> `;
  const testButton =
    v.set && !leftover ? `<button type="button" class="gitlab-test" ${data}>Test</button> ` : '';
  const remove =
    v.set || v.undecryptable
      ? `<button type="button" class="gitlab-remove" ${data}>Remove</button> `
      : '';
  return `<tr data-gitlab-pat="${zone}/${role}"><td><code>${escapeHtml(v.name)}</code></td><td data-col="zone">${zone}</td><td data-col="role">${role}</td><td data-col="set">${escapeHtml(state)}</td><td data-col="fingerprint">${v.fingerprint ? `<code>${escapeHtml(v.fingerprint)}</code>` : '-'}</td><td data-col="set-at">${day(v.setAt)}</td><td data-col="test">${test}</td><td data-col="actions">${set}${testButton}${remove}<span class="gitlab-out" role="status"></span></td></tr>`;
}

/**
 * Each GitLab zone's `gitlab-pat` entries (#821, spec §9), from the same views as
 * `GET /api/control/secrets`. Nothing at all when no zone is on GitLab.
 */
function gitlabPatsSection(store: ConfigStore): string {
  const zones = store.current().dropZones.filter((z) => forgeKind(z) === 'gitlab');
  if (zones.length === 0) return '';
  const starters = new Set(zones.filter((z) => z.identity === 'starter').map((z) => z.id));
  const rows = gitlabPatViews(store)
    .map((v) => gitlabPatRow(v, starters.has(v.zone)))
    .join('');
  return `
<section id="gitlab-pats"><h3>GitLab tokens</h3><p>Each GitLab project's bot tokens, kept in the vault: the author, and the reviewer for two bots. The read token is optional: a project deploy token with only <code>read_repository</code>, set as its username and its token. When it is set, drops clone with it instead of the author token; without it, the clone container uses the author token. Either way the author token stays the bot's token for API calls and pushes. Jumpmaster tests a token with GitLab before storing it; <code>jumpmaster ctl secrets set gitlab-pat/&lt;zone&gt;/&lt;role&gt;</code> does the same from a terminal.</p><table><tr><th>Entry</th><th>Project</th><th>Role</th><th>State</th><th>Fingerprint</th><th>Set</th><th>Last test</th><th></th></tr>${rows}</table></section>`;
}

/**
 * One `gitlab-project-token/<zone>/<role>` entry's row (#1113): its name, zone, role, state,
 * fingerprint, set date, expiry and whether it is the role's token now. An unused reviewer entry
 * (#1124) reads `not used`, with the command that retires it in one step (#1132), and the manual
 * way: the command that removes it and the advice to revoke the token on GitLab. Never its value.
 */
function gitlabProjectTokenRow(v: GitlabProjectTokenView): string {
  const zone = escapeHtml(v.zone);
  const role = escapeHtml(v.role);
  const state = v.undecryptable
    ? "can't be decrypted"
    : v.unused
      ? 'not used'
      : v.set
        ? 'set'
        : 'not set';
  const use = v.inUse
    ? 'in use'
    : v.unused
      ? `nothing uses it: <code>jumpmaster ctl secrets retire ${escapeHtml(v.name)}</code> revokes the token on GitLab, then removes the entry; or remove it with <code>jumpmaster ctl secrets remove ${escapeHtml(v.name)}</code> and revoke the token on GitLab by hand`
      : '-';
  return `<tr data-gitlab-project-token="${zone}/${role}"><td><code>${escapeHtml(v.name)}</code></td><td data-col="zone">${zone}</td><td data-col="role">${role}</td><td data-col="set">${escapeHtml(state)}</td><td data-col="fingerprint">${v.fingerprint ? `<code>${escapeHtml(v.fingerprint)}</code>` : '-'}</td><td data-col="set-at">${day(v.setAt)}</td><td data-col="expires">${day(v.expiresAt)}</td><td data-col="in-use">${use}</td></tr>`;
}

/**
 * A GitLab zone's one Mint form (#1113): the bootstrap token in a password field, sent once by the
 * page script to the zone's mint route and never kept. The zone's outcome shows beside the button.
 */
function gitlabMintForm(zoneId: string): string {
  const zone = escapeHtml(zoneId);
  return `<form class="gitlab-mint" data-zone="${zone}"><p>Mint from a bootstrap token: a personal access token with the <code>api</code> scope and the Maintainer or Owner role on the project, that expires within a day. Jumpmaster uses it once to mint the author bot's project access token only, and forgets it: it is never stored. The reviewer bot uses its <code>gitlab-pat</code> token.</p><input type="password" name="bootstrap" autocomplete="off" spellcheck="false" aria-label="Bootstrap token for ${zone}"> <button>Mint</button> <span class="gitlab-mint-out" role="status"></span></form>`;
}

/**
 * Each GitLab zone's project access tokens (#1113, spec §9), from `gitlabProjectTokenViews`, with
 * one Mint form per zone. Nothing at all when no zone is on GitLab.
 */
function gitlabProjectTokensSection(store: ConfigStore): string {
  const views = gitlabProjectTokenViews(store);
  if (views.length === 0) return '';
  const zones = [...new Set(views.map((v) => v.zone))];
  const blocks = zones
    .map(
      (zone) =>
        `<h4>Project <code>${escapeHtml(zone)}</code></h4><table><tr><th>Entry</th><th>Project</th><th>Role</th><th>State</th><th>Fingerprint</th><th>Set</th><th>Expires</th><th>Use</th></tr>${views
          .filter((v) => v.zone === zone)
          .map(gitlabProjectTokenRow)
          .join('')}</table>${gitlabMintForm(zone)}`,
    )
    .join('');
  return `
<section id="gitlab-project-tokens"><h3>GitLab project access tokens</h3><p>The project access token the server mints for each GitLab project's author and rotates itself before it expires. Minting makes the author bot's token only; the reviewer bot uses its <code>gitlab-pat</code> token. Project tokens serve the author only: when one is set it is the author's token in use, ahead of the author's <code>gitlab-pat</code> token. A two-bot project's reviewer is always its bot-user token in <code>gitlab-pat/&lt;zone&gt;/reviewer</code>; a leftover <code>gitlab-project-token/&lt;zone&gt;/reviewer</code> entry is not used: <code>jumpmaster ctl secrets retire gitlab-project-token/&lt;zone&gt;/reviewer</code> revokes the token on GitLab, then removes the entry, in one step; or remove it with <code>jumpmaster ctl secrets remove gitlab-project-token/&lt;zone&gt;/reviewer</code> and revoke the token on GitLab by hand. <code>jumpmaster ctl secrets mint gitlab-project-token/&lt;zone&gt;</code> mints the author's token from a terminal.</p>${blocks}</section>`;
}

/**
 * The tab's script. `jmReplaceCredential`, `jmTestCredential` and `jmRemoveCredential` take the
 * sudo state the page knows (`{ sudo, passphrase }`) and a status element: without sudo and with
 * no passphrase they answer `'sudo'` and touch nothing (the page then shows the prompt); with one,
 * they `POST /api/control/sudo` first. The value travels in a `PUT` body only, never a URL, and the
 * field is cleared at once. The page's own wiring is at the end.
 */
/**
 * Sudo from a page (§7.5): with it held, nothing to do; without it and with no passphrase typed,
 * say why it is asked and touch nothing; else `POST /api/control/sudo` once and clear the field.
 * The Credentials and MCP tokens tabs share it: one sudo mechanism, the guard's.
 */
const SUDO_FN = `async function jmSudo(state, status, why) {
  if (state.sudo) return true;
  if (!state.passphrase) { status.textContent = why || 'Re-enter your passphrase to change a credential.'; return false; }
  const r = await jmFetch('/api/control/sudo', { passphrase: state.passphrase });
  state.passphrase = '';
  if (!r.ok) { status.textContent = 'The passphrase was not accepted (' + r.status + ').'; return false; }
  state.sudo = true;
  return true;
}`;

/** The passphrase prompt the sudo scripts open: hidden until a write asks for it. */
const SUDO_PROMPT = (what: string) =>
  `<div id="sudo-prompt" hidden><p><label>Your passphrase (${what} asks for it again) <input type="password" id="sudo-pass" autocomplete="current-password"></label> Then press the button again.</p></div>`;

export const CREDENTIALS_SCRIPT = `<script>
${SUDO_FN}
// A response's JSON, read once and kept: jmLapsed and jmWhy may both need it.
async function jmBody(r) {
  if (!('jmBody' in r)) { try { r.jmBody = await r.json(); } catch (e) { r.jmBody = {}; } }
  return r.jmBody;
}
async function jmWhy(r) {
  try {
    const j = await jmBody(r);
    if (j.error) return j.error;
    if (j.tested === false) return 'the test failed (' + (j.status == null ? 'no answer' : j.status) + ')' + (j.permission ? ': needs ' + j.permission : '') + (j.problem ? ': ' + j.problem : '');
  } catch (e) {}
  return '';
}
// A refusal because sudo lapsed (five minutes): the page opens the passphrase prompt.
async function jmLapsed(r, state, status) {
  if (r.status !== 403) return false;
  const j = await jmBody(r);
  if (!j.sudo) return false;
  state.sudo = false;
  status.textContent = 'This asks for your passphrase again: enter it below, then press the button again.';
  return true;
}
function jmRefreshLink(status) {
  status.insertAdjacentHTML('beforeend', ' <a href="${SYSTEM_CREDENTIALS_HREF}">Refresh the list</a>');
}
async function jmReplaceCredential(c, state, status) {
  if (!c.value) { status.textContent = 'Enter a token first.'; return 'empty'; }
  if (!(await jmSudo(state, status))) return 'sudo';
  const body = { value: c.value };
  if (c.declaredCreatedAt) body.declaredCreatedAt = c.declaredCreatedAt;
  const r = await jmFetch('/api/control/secrets/' + encodeURIComponent(c.name), body, 'PUT');
  if (!r.ok) {
    if (await jmLapsed(r, state, status)) return 'sudo';
    if (r.status === 403) state.sudo = false;
    status.textContent = c.name + ' was not saved (' + r.status + '): ' + (await jmWhy(r));
    return 'refused';
  }
  const j = await r.json();
  // The route's running-drops line, only when a drop still carries the previous value.
  // Only a check against the provider is a test: a Claude token's form is all that was checked.
  const said = j.tested ? 'Saved and tested.' : c.name === 'claudeToken' ? ${JSON.stringify(CLAUDE_SAVED)} : 'Saved. Only its form was checked.';
  status.textContent = said + (j.runningDropsWithPrevious > 0 && j.hint ? ' ' + j.hint : '');
  jmRefreshLink(status);
  return 'saved';
}
async function jmTestCredential(name, state, status) {
  if (!(await jmSudo(state, status))) return 'sudo';
  const r = await jmFetch('/api/control/secrets/' + encodeURIComponent(name) + '/test', {});
  if (!r.ok) { if (await jmLapsed(r, state, status)) return 'sudo'; if (r.status === 403) state.sudo = false; status.textContent = name + ': ' + r.status + ' ' + (await jmWhy(r)); return 'refused'; }
  const j = await r.json();
  status.textContent = j.tested ? name + ': ' + j.result + (j.login ? ' (' + j.login + ')' : '') : name + ': ' + (await jmWhy({ json: async () => j }));
  jmRefreshLink(status);
  return j.tested ? 'ok' : 'failed';
}
// A GitHub App entry's test (#375): its own route, by owner and role.
async function jmTestApp(owner, role, state, status) {
  const name = 'github-app/' + owner + '/' + role;
  if (!(await jmSudo(state, status))) return 'sudo';
  const r = await jmFetch('/api/control/secrets/github-app/' + encodeURIComponent(owner) + '/' + encodeURIComponent(role) + '/test', {});
  if (!r.ok) { if (await jmLapsed(r, state, status)) return 'sudo'; if (r.status === 403) state.sudo = false; status.textContent = name + ': ' + r.status + ' ' + (await jmWhy(r)); return 'refused'; }
  const j = await jmBody(r);
  status.textContent = j.tested ? name + ': ' + j.result + (j.login ? ' (' + j.login + ')' : '') : name + ': ' + (await jmWhy({ json: async () => j }));
  jmRefreshLink(status);
  return j.tested ? 'tested' : 'failed';
}
// Replace key on a GitHub App entry (#487): the PEM goes in a PUT body only, tested before stored.
async function jmReplaceAppKey(c, state, status) {
  const name = 'github-app/' + c.owner + '/' + c.role;
  if (!c.pem || !c.pem.trim()) { status.textContent = 'Paste the new private key first.'; return 'empty'; }
  if (!(await jmSudo(state, status))) return 'sudo';
  const r = await jmFetch('/api/control/secrets/github-app/' + encodeURIComponent(c.owner) + '/' + encodeURIComponent(c.role) + '/key', { pem: c.pem }, 'PUT');
  if (!r.ok) {
    if (await jmLapsed(r, state, status)) return 'sudo';
    if (r.status === 403) state.sudo = false;
    status.textContent = name + ': the key was not replaced (' + r.status + '): ' + (await jmWhy(r));
    return 'refused';
  }
  const j = await jmBody(r);
  status.textContent = name + ': the new key tested ' + j.result + '. ' + ${JSON.stringify(DELETE_OLD_KEY)};
  return 'replaced';
}
// After a replace, the row's Imported and Last test cells from the list (never a key: it has none).
async function jmRefreshAppRow(owner, role) {
  try {
    const r = await fetch('/api/control/secrets');
    if (!r.ok) return;
    const a = ((await r.json()).apps || []).find((x) => x.owner === owner && x.role === role);
    const row = document.querySelector('tr[data-app="' + owner + '/' + role + '"]');
    if (!a || !row) return;
    const day = (iso) => (iso ? String(iso).slice(0, 10) : '-');
    row.querySelector('td[data-col=imported]').textContent = day(a.importedAt);
    row.querySelector('td[data-col=test]').textContent = a.testResult ? a.testResult + ' ' + day(a.testedAt) : '-';
  } catch (e) {}
}
async function jmRemoveCredential(name, state, status) {
  if (!(await jmSudo(state, status))) return 'sudo';
  const r = await jmFetch('/api/control/secrets/' + encodeURIComponent(name), {}, 'DELETE');
  if (!r.ok) { if (await jmLapsed(r, state, status)) return 'sudo'; if (r.status === 403) state.sudo = false; status.textContent = name + ' was not removed (' + r.status + '): ' + (await jmWhy(r)); return 'refused'; }
  status.textContent = name + ' removed.';
  return 'removed';
}
// A GitLab zone's token (#821): zone and role each encoded on its own, never the whole name.
function jmGitlabUrl(c) {
  return '/api/control/secrets/gitlab-pat/' + encodeURIComponent(c.zone) + '/' + encodeURIComponent(c.role);
}
// Set, Test and Remove on a gitlab-pat entry: sudo first, the token in a PUT body only, the field
// cleared once the request is made, the server's words on a refusal.
async function jmGitlabPat(kind, c, state, status) {
  const name = 'gitlab-pat/' + c.zone + '/' + c.role;
  if (kind === 'set' && !c.field.value) { status.textContent = 'Enter a token first.'; return 'empty'; }
  if (!(await jmSudo(state, status))) return 'sudo';
  let r;
  if (kind === 'set') {
    const value = c.field.value;
    try { r = await jmFetch(jmGitlabUrl(c), { value }, 'PUT'); } finally { c.field.value = ''; }
  } else if (kind === 'test') r = await jmFetch(jmGitlabUrl(c) + '/test', {});
  else r = await jmFetch(jmGitlabUrl(c), {}, 'DELETE');
  if (!r.ok) {
    if (await jmLapsed(r, state, status)) return 'sudo';
    if (r.status === 403) state.sudo = false;
    const what = kind === 'set' ? ' was not saved' : kind === 'test' ? ' was not tested' : ' was not removed';
    status.textContent = name + what + ' (' + r.status + '): ' + (await jmWhy(r));
    return 'refused';
  }
  const j = await jmBody(r);
  if (kind === 'remove') { status.textContent = name + ' removed.'; return 'removed'; }
  const login = j.login ? ' (' + j.login + ')' : '';
  if (kind === 'set') { status.textContent = name + ': saved and tested, ' + j.result + login + '.'; jmRefreshLink(status); return 'saved'; }
  status.textContent = j.tested ? name + ': ' + j.result + login : name + ': ' + (await jmWhy({ json: async () => j }));
  jmRefreshLink(status);
  return j.tested ? 'tested' : 'failed';
}
function jmSetGitlabPat(c, state, status) { return jmGitlabPat('set', c, state, status); }
// The read deploy token (#875): its username and token joined as <username>:<token>, both fields
// cleared once the request is made. Never shown: a refusal shows the server's words only.
async function jmSetGitlabRead(c, state, status) {
  if (!c.username.value || !c.token.value) { status.textContent = 'Enter the deploy token username and token first.'; return 'empty'; }
  const field = { value: c.username.value + ':' + c.token.value };
  try {
    return await jmGitlabPat('set', { zone: c.zone, role: 'read', field }, state, status);
  } finally {
    // jmGitlabPat clears the joined value once its request is made, even one that throws: then
    // clear what was typed too.
    if (field.value === '') { c.username.value = ''; c.token.value = ''; }
    field.value = '';
  }
}
function jmTestGitlabPat(c, state, status) { return jmGitlabPat('test', c, state, status); }
function jmRemoveGitlabPat(c, state, status) { return jmGitlabPat('remove', c, state, status); }
// Mint a GitLab zone's author project access token (#1113, author only since #1123): sudo first, the bootstrap token in the POST
// body only, the field cleared once the request is made, whatever comes back or if it throws. The
// status is built from the stored entries' names and the failure's words only, nothing else.
async function jmMintGitlab(c, state, status) {
  if (!c.field.value) { status.textContent = 'Paste a bootstrap token first.'; return 'empty'; }
  if (!(await jmSudo(state, status))) return 'sudo';
  const bootstrap = c.field.value;
  let r;
  try {
    r = await jmFetch('/api/control/secrets/gitlab-project-token/' + encodeURIComponent(c.zone) + '/mint', { bootstrap });
  } finally { c.field.value = ''; }
  if (!r.ok && (await jmLapsed(r, state, status))) return 'sudo';
  const j = await jmBody(r);
  const names = (Array.isArray(j.stored) ? j.stored : []).map((x) => (x && typeof x.name === 'string' ? x.name : '')).filter((n) => n);
  if (r.ok && j.minted) {
    status.textContent = 'Minted and stored: ' + names.join(', ') + '.';
    jmRefreshLink(status);
    return 'minted';
  }
  if (r.status === 403) state.sudo = false;
  const why = typeof j.error === 'string' ? j.error : j.failed && typeof j.failed.reason === 'string' ? j.failed.reason : '';
  status.textContent = 'Not minted (' + r.status + ')' + (why ? ': ' + why : '') + (names.length ? '. Stored before it stopped: ' + names.join(', ') + '.' : '');
  return 'refused';
}
function jmConfirmRemove(name) {
  return confirm('Remove ' + name + ' from the vault? Jumpmaster refuses to remove it while a project still needs it.');
}
// The vault's switches and Copy into the vault: each sends no value, only the name or the choice.
async function jmVaultPost(url, body, state, status, what) {
  if (!(await jmSudo(state, status))) return 'sudo';
  const r = await jmFetch(url, body);
  if (!r.ok) { if (await jmLapsed(r, state, status)) return 'sudo'; if (r.status === 403) state.sudo = false; status.textContent = what + ' was refused (' + r.status + '): ' + (await jmWhy(r)); return 'refused'; }
  return 'done';
}
document.addEventListener('DOMContentLoaded', () => {
  const root = document.getElementById('credentials');
  const status = document.getElementById('credentials-status');
  const prompt = document.getElementById('sudo-prompt');
  const pass = document.getElementById('sudo-pass');
  const state = () => ({ sudo: root.dataset.sudo === '1', passphrase: pass.value });
  const after = (s, outcome) => {
    pass.value = '';
    root.dataset.sudo = s.sudo ? '1' : '0';
    if (outcome === 'sudo') { prompt.hidden = false; pass.focus(); }
    else prompt.hidden = true;
  };
  for (const form of document.querySelectorAll('form.replace')) form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const field = form.querySelector('input[name=value]');
    const date = form.querySelector('input[name=declaredCreatedAt]');
    const s = state();
    const c = { name: form.dataset.name, value: field.value, declaredCreatedAt: date ? date.value : '' };
    // Beside the button, so an empty field's "Enter a token first." is seen where it was pressed.
    const out = form.querySelector('.replace-out');
    const outcome = await jmReplaceCredential(c, s, out);
    if (outcome === 'saved') field.value = '';
    after(s, outcome);
  });
  for (const b of document.querySelectorAll('button.test')) b.addEventListener('click', async () => {
    const s = state(); after(s, await jmTestCredential(b.dataset.name, s, status));
  });
  for (const b of document.querySelectorAll('button.app-test')) b.addEventListener('click', async () => {
    const s = state(); after(s, await jmTestApp(b.dataset.owner, b.dataset.role, s, status));
  });
  for (const b of document.querySelectorAll('button.app-replace')) b.addEventListener('click', () => {
    const form = b.parentElement.querySelector('form.app-key');
    form.hidden = !form.hidden;
    if (!form.hidden) form.querySelector('textarea').focus();
  });
  for (const form of document.querySelectorAll('form.app-key')) form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const field = form.querySelector('textarea[name=pem]');
    const out = form.querySelector('.app-key-out');
    const s = state();
    const outcome = await jmReplaceAppKey({ owner: form.dataset.owner, role: form.dataset.role, pem: field.value }, s, out);
    if (outcome === 'replaced') field.value = '';
    after(s, outcome);
    if (outcome === 'replaced') await jmRefreshAppRow(form.dataset.owner, form.dataset.role);
  });
  for (const b of document.querySelectorAll('button.remove')) b.addEventListener('click', async () => {
    if (!jmConfirmRemove(b.dataset.name)) return;
    const s = state(); const outcome = await jmRemoveCredential(b.dataset.name, s, status); after(s, outcome);
    if (outcome === 'removed') location.reload();
  });
  // A GitLab token's row (#821): its own status beside the buttons.
  const glOut = (el) => el.closest('tr').querySelector('.gitlab-out');
  const glOf = (el) => ({ zone: el.dataset.zone, role: el.dataset.role });
  for (const form of document.querySelectorAll('form.gitlab-set')) form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const s = state();
    const outcome = await jmSetGitlabPat({ ...glOf(form), field: form.querySelector('input[name=value]') }, s, glOut(form));
    after(s, outcome);
  });
  for (const form of document.querySelectorAll('form.gitlab-read-set')) form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const s = state();
    const c = { zone: form.dataset.zone, username: form.querySelector('input[name=username]'), token: form.querySelector('input[name=token]') };
    after(s, await jmSetGitlabRead(c, s, glOut(form)));
  });
  for (const b of document.querySelectorAll('button.gitlab-test')) b.addEventListener('click', async () => {
    const s = state(); after(s, await jmTestGitlabPat(glOf(b), s, glOut(b)));
  });
  for (const b of document.querySelectorAll('button.gitlab-remove')) b.addEventListener('click', async () => {
    if (!jmConfirmRemove('gitlab-pat/' + b.dataset.zone + '/' + b.dataset.role)) return;
    const s = state(); const outcome = await jmRemoveGitlabPat(glOf(b), s, glOut(b)); after(s, outcome);
    if (outcome === 'removed') location.reload();
  });
  // A GitLab zone's Mint form (#1113): its own status beside the button.
  for (const form of document.querySelectorAll('form.gitlab-mint')) form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const s = state();
    const c = { zone: form.dataset.zone, field: form.querySelector('input[name=bootstrap]') };
    after(s, await jmMintGitlab(c, s, form.querySelector('.gitlab-mint-out')));
  });
  const vaultOn = document.getElementById('vault-on');
  if (vaultOn) vaultOn.addEventListener('click', async () => {
    const s = state(); const outcome = await jmVaultPost('/api/control/secrets/vault/on', {}, s, status, 'Turning the vault on'); after(s, outcome);
    if (outcome === 'done') location.reload();
  });
  const vaultOff = document.getElementById('vault-off');
  if (vaultOff) vaultOff.addEventListener('click', async () => {
    if (!confirm('Turn the vault off? Its key file is removed; credentials then come from variables and files only.')) return;
    const s = state(); const outcome = await jmVaultPost('/api/control/secrets/vault/off', {}, s, status, 'Turning the vault off'); after(s, outcome);
    if (outcome === 'done') location.reload();
  });
  const prefer = document.getElementById('prefer-vault');
  if (prefer) prefer.addEventListener('change', async () => {
    const want = prefer.checked;
    const s = state(); const outcome = await jmVaultPost('/api/control/secrets/vault/prefer', { prefer: want }, s, status, 'Prefer the vault'); after(s, outcome);
    if (outcome === 'done') location.reload(); else prefer.checked = !want;
  });
  for (const b of document.querySelectorAll('button.use-vault')) b.addEventListener('click', async () => {
    if (!confirm('Replace ' + b.dataset.name + ' in the vault? This turns the vault on if it is off and makes it win over environment variables and files, for every credential it holds. Credentials not in the vault keep coming from their variable or file.')) return;
    const s = state();
    let outcome = 'done';
    // The vault is on when its Prefer switch is on the page, or once this click turned it on.
    if (b.dataset.vault !== 'on' && !document.getElementById('prefer-vault')) {
      outcome = await jmVaultPost('/api/control/secrets/vault/on', {}, s, status, 'Turning the vault on');
      if (outcome === 'done') b.dataset.vault = 'on';
    }
    if (outcome === 'done') outcome = await jmVaultPost('/api/control/secrets/vault/prefer', { prefer: true }, s, status, 'Prefer the vault');
    after(s, outcome);
    if (outcome === 'done') location.reload();
  });
  for (const b of document.querySelectorAll('button.copy')) b.addEventListener('click', async () => {
    const s = state(); const outcome = await jmVaultPost('/api/control/secrets/' + encodeURIComponent(b.dataset.name) + '/copy-to-vault', {}, s, status, 'Copying ' + b.dataset.name); after(s, outcome);
    if (outcome === 'done') location.reload();
  });
  // A GitHub App button without sudo (#374): the passphrase first, then the plain form POST.
  for (const form of document.querySelectorAll('form.app-create[data-sudo-first]')) form.addEventListener('submit', async (e) => {
    if (e.defaultPrevented || root.dataset.sudo === '1') return;
    e.preventDefault();
    const s = state();
    const out = form.querySelector('.app-out') || status;
    const ok = await jmSudo(s, out, 'Creating a GitHub App asks for your passphrase again: enter it above, then press the button again.');
    after(s, ok ? 'done' : 'sudo');
    if (ok) form.submit();
  });
  const plan = document.getElementById('plan');
  if (plan) plan.addEventListener('submit', async (e) => {
    e.preventDefault();
    const now = await (await fetch('/api/control/config')).json();
    const r = await jmFetch('/api/control/config', { patch: { claude: { plan: plan.querySelector('select').value } }, expectRevision: now.revision }, 'PATCH');
    status.textContent = r.ok ? 'Plan saved.' : 'The plan was not saved (' + r.status + ').';
  });
});
</script>`;

export function renderCredentials(o: {
  store: ConfigStore;
  config: Config;
  sudo: boolean;
  now: Date;
  runningSince?: (since: string) => number;
  guide?: Awaited<ReturnType<typeof forgeGuideFor>>;
}): string {
  const { store, config } = o;
  const vault = { on: store.vault() !== 'disabled', prefer: store.preferVault() };
  const resolved = store.resolved();
  const rows = (Object.entries(resolved) as [CredentialName, ResolvedCredential][])
    .map(([name, c]) => rowFor(name, c, store, vault))
    .join('');
  // Active drops leased before a vault credential was replaced still carry the previous value.
  const running = (Object.entries(resolved) as [CredentialName, ResolvedCredential][])
    .filter(([, c]) => c.source === 'vault')
    .map(([name, c]) => ({ name, n: runningBefore(o.runningSince, c.setAt) }))
    .filter((r) => r.n > 0)
    .map(
      (r) =>
        `<p class="warn running">${r.n} running drop${r.n === 1 ? '' : 's'} still carr${r.n === 1 ? 'ies' : 'y'} the previous ${escapeHtml(r.name)}: revoke the old one with its provider once ${r.n === 1 ? 'it finishes' : 'they finish'}.</p>`,
    )
    .join('');
  const vaultLine = vaultSection(store);
  return page(
    `${systemNav('credentials')}<h2>Credentials</h2>${tokenAgeBanner(claudeTokenDays(store, o.now))}
<div id="credentials" data-sudo="${o.sudo ? '1' : '0'}">
${vaultLine}${running}
<table><tr><th>Credential</th><th>Source</th><th>Fingerprint</th><th>Login</th><th>Set</th><th>Created</th><th>Last test</th><th></th></tr>${rows}</table>
${appEntriesSection(store)}${gitlabPatsSection(store)}${gitlabProjectTokensSection(store)}
${SUDO_PROMPT('changing a credential')}
<p id="credentials-status" role="status"></p>
<h3>Claude</h3>
<p>Make the token on your own computer with <code>claude setup-token</code> (it lasts a year) and replace it above; its “Made on” date starts the expiry reminder.</p>
${planSection(store, config)}
<h3>GitHub</h3>
${guideSection(o.guide, SYSTEM_CREDENTIALS_HREF, appOptionsFor(store, o.guide, o.sudo))}
</div>
${CREDENTIALS_SCRIPT}`,
  );
}

/** Active drops leased before `since` (Task 4's running-drops count), via the injected reader. */
const runningBefore = (reader: ((since: string) => number) | undefined, since?: string): number =>
  reader && since ? reader(since) : 0;

// ---------------------------------------------------------------------------------------------
// Install: the install-wide settings of the editable document, and the boot settings read-only.

type Setting = Control & {
  /** The §4 plain-English words beside the key. */
  label: string;
  /** Read-only even in db mode, with `note` saying where it is changed. */
  note?: string;
};

function installSettings(config: Config): Setting[] {
  const mcp = mcpConfigOf(config);
  const signed = config.requireSignedImages === true;
  return [
    {
      path: 'pollSeconds',
      label: 'seconds between passes (how often Jumpmaster looks at GitHub and the runners)',
      kind: 'number',
      value: config.pollSeconds,
      attrs: `min="${MIN_POLL_SECONDS}" max="${MAX_POLL_SECONDS}" step="1"`,
    },
    {
      path: 'usage.throttleUtilization',
      label: 'the share of the Claude usage window at which dispatch slows (0 to 1)',
      kind: 'number',
      value: config.usage.throttleUtilization,
      // Any value: a stored 0.855 must not make the browser refuse the whole form.
      attrs: 'min="0" max="1" step="any"',
    },
    {
      path: 'usage.stopOnOverage',
      label: 'stop all dispatch when a drop runs on paid usage credits',
      kind: 'bool',
      value: config.usage.stopOnOverage !== false,
      note: 'turning it off asks for confirmation (a briefing is then all that happens)',
    },
    {
      path: 'claude.plan',
      label: 'the Claude plan, as you declare it',
      kind: 'select',
      value: config.claude.plan,
      options: CLAUDE_PLANS,
      optionLabel: planLabel,
    },
    {
      path: 'claude.fableModel',
      label: 'the model Fable drops run on, reviews included (empty: no Fable)',
      kind: 'text',
      value: config.claude.fableModel ?? null,
    },
    {
      path: 'claude.fableWeeklyDropCap',
      label: 'Fable drops allowed in a trailing seven days (0 = no limit)',
      kind: 'number',
      value: config.claude.fableWeeklyDropCap,
      attrs: 'min="0" step="1"',
    },
    {
      path: 'claude.fableMaxUtilization',
      label:
        'Fable stops at this share of its weekly limit (until Claude reports it, the drop cap applies)',
      kind: 'number',
      value: config.claude.fableMaxUtilization ?? FABLE_MAX_UTILIZATION,
      // Any value (review M2): a step of 0.05 would make a stored 0.82 block the whole form.
      attrs: 'min="0" max="1" step="any"',
    },
    {
      path: 'claude.fableReview',
      label: 'run every pull request review on Fable while its weekly budget has room',
      kind: 'bool',
      value: config.claude.fableReview !== false,
    },
    {
      path: 'claude.fableReviewMaxUtilization',
      label:
        'reviews stop using Fable at this share of its weekly limit (audit, diagnose and arbitrate keep it)',
      kind: 'number',
      value: config.claude.fableReviewMaxUtilization ?? FABLE_REVIEW_MAX_UTILIZATION,
      attrs: 'min="0" max="1" step="any"',
    },
    {
      path: 'requireSignedImages',
      label: 'run only signed images (signed image policy): a runner must verify signatures',
      kind: 'bool',
      value: signed,
      locked: signed,
      note: signed
        ? `on: to turn it off, ${SESSION_FORBIDDEN_NOTE}`
        : 'turning it on parks every runner that cannot verify signatures',
    },
    {
      path: 'mcp.enabled',
      label: "Command's MCP server at /mcp (project-scoped tokens, under MCP tokens)",
      kind: 'bool',
      value: mcp.enabled,
      note: `${RESTART_NOTE}; turning it on asks for confirmation`,
    },
    {
      path: 'mcp.maxBodyBytes',
      label: 'the largest MCP request body, in bytes',
      kind: 'number',
      value: mcp.maxBodyBytes,
      attrs: 'min="1" step="1"',
      note: RESTART_NOTE,
    },
    {
      path: 'mcp.writesPerHour',
      label: 'MCP write calls one token may make in an hour',
      kind: 'number',
      value: mcp.writesPerHour,
      attrs: 'min="0" step="1"',
    },
    {
      path: 'mcp.callsPerHour',
      label: 'MCP calls of any kind one token may make in an hour',
      kind: 'number',
      value: mcp.callsPerHour,
      attrs: 'min="0" step="1"',
    },
    {
      path: 'mcp.maxOpenBriefings',
      label: 'open MCP-raised briefings a project may hold',
      kind: 'number',
      value: mcp.maxOpenBriefings,
      attrs: 'min="0" step="1"',
    },
  ];
}

/** Where a session may never weaken a guard (§7.5): words for the page. */
const SESSION_FORBIDDEN_NOTE = 'set with <code>jumpmaster ctl</code> or in the config file';

/** The boot settings, read before the database opens: each value and where it really comes from. */
function bootSection(store: ConfigStore): string {
  const b = store.boot();
  const file = store.status().filePath;
  const fileMode = b.source.listen === 'file';
  // A hand-built boot without origins: the old reading, by the whole section's source.
  const origin =
    b.origin ??
    ({
      host: b.source.listen,
      port: b.source.listen,
      allowedHosts: b.source.listen,
      tlsTerminated: b.listen.tlsTerminated ? 'env' : 'default',
      dataDir: b.source.dataDir,
    } as const);
  const where = (o: BootOrigin, env: string, key: string): string => {
    if (o === 'file') return `the config file <code>${escapeHtml(file ?? '?')}</code>`;
    if (o === 'env') return `the environment: <code>${env}</code>`;
    if (key === 'listen.tlsTerminated')
      return fileMode
        ? `the default; set <code>${env}</code> or <code>${key}</code> in the config file`
        : `the default; set <code>${env}</code>`;
    return fileMode
      ? `the default; set <code>${key}</code> in the config file`
      : `the default; set <code>${env}</code>`;
  };
  const rows: [string, unknown, BootOrigin, string][] = [
    ['listen.host', b.listen.host, origin.host, 'JM_LISTEN_HOST'],
    ['listen.port', b.listen.port, origin.port, 'JM_LISTEN_PORT'],
    [
      'listen.allowedHosts',
      b.listen.allowedHosts.join(', '),
      origin.allowedHosts,
      'JM_ALLOWED_HOSTS',
    ],
    ['listen.tlsTerminated', b.listen.tlsTerminated, origin.tlsTerminated, 'JM_TLS_TERMINATED=1'],
    ['dataDir', b.dataDir, origin.dataDir, 'JM_DATA_DIR'],
  ];
  return `<h3>Boot settings</h3>
<p>Read once, before the database opens: change each where it is set, then restart (<code>docker compose restart jumpmaster</code>).</p>
<table><tr><th>Setting</th><th>Value</th><th>Set in</th></tr>${rows
    .map(
      ([path, value, o, env]) =>
        `<tr data-boot="${path}"><td><code>${path}</code></td><td>${escapeHtml(value)}</td><td>${where(o, env, path)}</td></tr>`,
    )
    .join('')}</table>`;
}

/**
 * The Install tab's script. `jmInstallPatch` turns the form's fields (`{ path, kind, value,
 * original }`) into one merge patch of what changed; `jmSaveInstall` sends it conditional on the
 * revision drawn and follows the answer: applied, the confirmation page (`go`), a conflict, the
 * ctl-or-file note, or the issues by path.
 */
export const INSTALL_SCRIPT = `<script>
function jmInstallPatch(fields) {
  const patch = {};
  for (const f of fields) {
    let v;
    if (f.kind === 'number') {
      if (f.value === '') continue;
      const n = Number(f.value);
      v = Number.isFinite(n) ? n : f.value;
    } else if (f.kind === 'bool') v = !!f.value;
    else if (f.kind === 'text') v = f.value === '' ? null : f.value;
    else v = f.value;
    if (v === (f.original === undefined ? null : f.original)) continue;
    const keys = f.path.split('.');
    let at = patch;
    for (const k of keys.slice(0, -1)) at = at[k] = at[k] || {};
    at[keys[keys.length - 1]] = v;
  }
  return patch;
}
${CONFIG_ANSWER_FN}
async function jmSaveInstall(patch, revision, status, go) {
  if (Object.keys(patch).length === 0) { status.textContent = 'Nothing changed.'; return 'unchanged'; }
  const r = await jmFetch('/api/control/config', { patch, expectRevision: revision, returnTo: '${SYSTEM_SERVER_HREF}', cancelTo: '${SYSTEM_SERVER_HREF}' }, 'PATCH');
  return jmConfigAnswer(r, status, go, '${SYSTEM_SERVER_HREF}');
}
document.addEventListener('DOMContentLoaded', () => {
  const form = document.getElementById('install');
  if (!form || form.dataset.readonly === '1') return;
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const fields = [...form.querySelectorAll('[data-path]')].filter((el) => !el.disabled).map((el) => ({
      path: el.dataset.path,
      kind: el.dataset.kind,
      value: el.dataset.kind === 'bool' ? el.checked : el.value,
      original: JSON.parse(el.dataset.original),
    }));
    const out = document.getElementById('install-out');
    await jmSaveInstall(jmInstallPatch(fields), Number(form.dataset.revision), out, (to) => { location.href = to; });
  });
});
</script>`;

/** File mode: the install's settings are the config file's, read-only here (Install and Advanced). */
const fileModeBanner = (store: ConfigStore): string =>
  `<p class="warn">These settings are set in the config file <code>${escapeHtml(store.status().filePath ?? '?')}</code> (file mode), so they are read-only here: edit the file and run <code>jumpmaster ctl config reload</code>, or adopt it into the database (<code>jumpmaster ctl config adopt</code>, or the button on <a href="${PROJECTS_HREF}">Projects</a>) to change them here.</p>`;

/** Server (#623): the install settings, then Other machines, under the System sub-nav. */
export function renderServer(o: {
  store: ConfigStore;
  config: Config;
  guidance: TailscaleGuidance;
  /** The revision a Save just applied (`?saved=N`), said at the top. */
  saved?: number;
}): string {
  return page(
    `${systemNav('server')}<h2>Server</h2>
${installSection(o)}
${otherMachinesSection(o)}`,
    { title: 'Server' },
  );
}

/** The install-wide settings through the config routes (once the Install tab). */
function installSection(o: { store: ConfigStore; config: Config; saved?: number }): string {
  const { store, config } = o;
  const status = store.status();
  const saved =
    o.saved === undefined
      ? ''
      : `<p class="saved" role="status">Saved as revision ${o.saved}: it takes effect at the next pass.</p>`;
  const fileMode = store.mode() === 'file';
  const restart =
    status.restartPending.length > 0
      ? `<p class="warn restart-pending" role="status"><strong>Restart pending:</strong> ${escapeHtml(status.restartPending.join(', '))} changed since the server started and ${RESTART_NOTE}: run <code>docker compose restart jumpmaster</code>.</p>`
      : '';
  const warnings = status.warnings?.length
    ? `<div class="warn warnings"><p>The config file was read leniently:</p><ul>${status.warnings.map((w) => `<li>${escapeHtml(projectWords(w))}</li>`).join('')}</ul></div>`
    : '';
  const banner = fileMode
    ? fileModeBanner(store)
    : '<p>Each change applies at the next pass, except those marked for the next restart. A change that weakens a guard asks for confirmation first.</p>';
  const rows = installSettings(config)
    .map(
      (s) =>
        `<tr data-setting="${s.path}"><td><label for="${settingId(s.path)}"><code>${s.path}</code></label><br><small>${escapeHtml(s.label)}</small></td><td>${settingControl(s)}</td><td><small>${s.note ?? ''}</small></td></tr>`,
    )
    .join('');
  const save = fileMode
    ? ''
    : '<p><button>Save</button> <span id="install-out" role="status"></span></p>';
  return `<h3 id="install-settings">Install</h3>
${saved}${restart}${warnings}${banner}
<form id="install" data-revision="${store.revision()}" data-readonly="${fileMode ? '1' : '0'}"><fieldset${fileMode ? ' disabled' : ''}>
<table><tr><th>Setting</th><th>Value</th><th></th></tr>${rows}</table>
</fieldset>${save}</form>
${bootSection(store)}
${INSTALL_SCRIPT}`;
}

// ---------------------------------------------------------------------------------------------
// Advanced (issue #323): every install-wide setting of the catalog, one per row, as a zone's
// advanced settings page draws its own (`flags.ts`), and a link to each zone's page.

export function renderInstallFlags(o: { store: ConfigStore; saved?: number }): string {
  const { store } = o;
  const doc = store.document() as Record<string, unknown>;
  const readOnly = store.mode() === 'file';
  const zones = store.current().dropZones;
  const links = zones
    .map((z) => `<li><a href="${projectHref(z.id, 'flags')}">${zoneName(z, zones)}</a></li>`)
    .join('');
  const form = renderFlagsForm({
    scope: 'install',
    rows: flagRows('install', doc, doc),
    target: { savedTo: SYSTEM_ADVANCED_HREF },
    revision: store.revision(),
    readOnly,
    forbiddenNote: SESSION_FORBIDDEN_NOTE,
  });
  return page(
    `${systemNav('advanced')}<h2>Advanced</h2>
<h3>Advanced settings · this install</h3>
<p>Every install-wide setting. Changes apply at the next pass, except those marked for the next restart; one that loosens a safeguard asks you to confirm first.</p>
<p>Each project has its own advanced settings:</p>
${zones.length ? `<ul class="zone-flags">${links}</ul>` : '<p><small>No projects yet.</small></p>'}
${savedNote(o.saved)}${readOnly ? fileModeBanner(store) : ''}
${form}
${FLAGS_SCRIPT}`,
    { title: 'Advanced settings · this install' },
  );
}

// ---------------------------------------------------------------------------------------------
// Other machines (issue #139): the address a new machine reaches this server at, its Check, and
// how to make it work on a tailnet. The server shows the tailscale command; it never runs it.

/**
 * The Other machines tab's script: Save sends the address alone (`PUT`, empty clears it) and
 * redraws, or goes to the confirmation page the change waits on (issue #254); Check asks the server to fetch `<publicUrl>/healthz` and says what it answered.
 */
export const OTHER_MACHINES_SCRIPT = `<script>
${PROJECT_WORDS_FN}function jmGo(to) {
  const u = new URL(to, location.href);
  // Only the hash differs (Other machines is a section of this page): draw the page again.
  if (u.pathname === location.pathname && u.search === location.search) { location.hash = u.hash; location.reload(); return; }
  location.href = to;
}
async function jmSavePublicUrl(value, status, go) {
  const r = await jmFetch('/api/control/server/public-url', { publicUrl: value === '' ? null : value }, 'PUT');
  let j = {};
  try { j = await r.json(); } catch (e) {}
  if (r.ok) { status.textContent = 'Saved as revision ' + j.revision + '.'; go('${SYSTEM_OTHER_MACHINES_HREF}'); return 'saved'; }
  if (r.status === 409 && j.needsConfirmation) { go(j.confirm); return 'confirm'; }
  if (j.issues) { status.textContent = j.issues.map((i) => projectWords(i.message)).join('; '); return 'refused'; }
  status.textContent = j.error || ('Refused (' + r.status + ')');
  return 'refused';
}
async function jmCheckPublicUrl(status) {
  status.textContent = 'Checking…';
  const r = await jmFetch('/api/control/server/public-url/check', {});
  let j = {};
  try { j = await r.json(); } catch (e) {}
  status.textContent = j.message || j.error || ('Refused (' + r.status + ')');
  status.dataset.ok = j.ok ? '1' : '0';
  return j.ok === true;
}
document.addEventListener('DOMContentLoaded', () => {
  const form = document.getElementById('public-url-form');
  if (!form) return;
  const out = document.getElementById('public-url-out');
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (form.dataset.readonly === '1') return;
    await jmSavePublicUrl(document.getElementById('public-url').value.trim(), out, jmGo);
  });
  const check = document.getElementById('public-url-check');
  if (check) check.addEventListener('click', () => jmCheckPublicUrl(out));
});
</script>`;

/** Other machines (issue #139): the second section of Server. */
function otherMachinesSection(o: {
  store: ConfigStore;
  config: Config;
  guidance: TailscaleGuidance;
}): string {
  const { store, config, guidance } = o;
  const fileMode = store.mode() === 'file';
  const current = publicOrigin(config);
  const value = config.server?.publicUrl ?? '';
  const how = fileMode
    ? '<p class="warn">File mode: the address is read from <code>JM_PUBLIC_URL</code> in the server&#39;s environment. Set it there and restart, or adopt the config into the database to set it here.</p>'
    : '<p>A plain <code>https://</code> origin: a host name or a bracketed IPv6 address and an optional port, with no path, query or fragment. New machines download and run the installer from it as root, so saving asks for your passphrase on a confirmation page first; it then applies at once, with no restart.</p>';
  const state = current
    ? `<p>Other machines reach this server at <code>${escapeHtml(current)}</code>.</p>`
    : `<p class="warn">${escapeHtml(PUBLIC_URL_NEEDED)}: until then, nothing that needs it (such as adding a stick on another machine) is offered.</p>`;
  const shared =
    current && config.listen.tlsTerminated !== true
      ? `<p class="warn">${escapeHtml(SHARED_BACKOFF_HINT)}</p>`
      : '';
  const tailnet = guidance.present
    ? `<h3>On your tailnet</h3><p>This server&#39;s host has the <code>tailscale</code> CLI. To expose the server on the tailnet over HTTPS, run this on the host (the server does not run it for you):</p><pre><code>${escapeHtml(guidance.command)}</code></pre>${
        guidance.publicUrl
          ? `<p>The address is then <code>${escapeHtml(guidance.publicUrl)}</code>: save it above, then Check.</p>`
          : '<p>The address is then <code>https://</code> and this machine&#39;s name on the tailnet (<code>tailscale status</code> shows it): save it above, then Check.</p>'
      }`
    : `<h3>Making the address work</h3><p>${escapeHtml(guidance.note)}</p>`;
  return `<h3 id="other-machines">Other machines</h3>
<p>The address other machines, such as a new stick on a VPS, reach this server at.</p>
${state}${shared}${how}
<form id="public-url-form" data-readonly="${fileMode ? '1' : '0'}">
<p><label for="public-url"><code>server.publicUrl</code></label> <input type="url" id="public-url" name="publicUrl" placeholder="https://jumpmaster.example.ts.net" value="${escapeHtml(value)}"${fileMode ? ' disabled' : ''}>
${fileMode ? '' : '<button>Save</button> '}<button type="button" id="public-url-check"${current ? '' : ' disabled'}>Check</button>
<output id="public-url-out" role="status" aria-live="polite"></output></p>
</form>
<p><small>Check: this server fetches <code>&lt;address&gt;/healthz</code> (5 seconds at most) and says Reachable, or what failed.</small></p>
${tailnet}
${OTHER_MACHINES_SCRIPT}`;
}

// ---------------------------------------------------------------------------------------------
// MCP tokens (§7.5): Command's tokens, made here with a zone, a scope and an expiry.

/** The token table's frame, shared by the server's render and the script's redraw (no quotes). */
const NO_TOKENS = '<p>No MCP tokens yet.</p>';
const TOKENS_HEAD =
  '<table><tr><th>#</th><th>Project</th><th>Scope</th><th>Label</th><th>Made</th><th>Expires</th><th>Last used</th><th></th></tr>';
const TOKENS_TAIL =
  '</table><p><small>A last use you do not recognise means the token is in someone else&#39;s hands: revoke it.</small></p>';

/**
 * The MCP tokens tab's script. `jmMintToken` takes the sudo state (`{ sudo, passphrase }`), a
 * status element and the element the value is shown in once: without sudo and with no passphrase
 * it answers `'sudo'` and sends nothing; the value never reaches the page before the route
 * answers, and only that element holds it. After a mint the list (`list`, the `#token-list`
 * container) is read again and redrawn by `jmTokenTable`, the client's copy of the server's table,
 * so the new token is listed while its value stays shown. `jmRevokeToken` sends one `DELETE`.
 */
export const MCP_TOKENS_SCRIPT = `<script>
${SUDO_FN}
function jmEsc(v) {
  return String(v).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;');
}
function jmTokenTable(tokens, now, names) {
  const zone = (id) => (names && Object.hasOwn(names, id) ? String(names[id]) : jmEsc(id));
  if (tokens.length === 0) return '${NO_TOKENS}';
  const day = (iso) => (iso ? jmEsc(String(iso).slice(0, 10)) : '-');
  const state = (t) => t.revokedAt ? 'revoked ' + day(t.revokedAt) : Date.parse(t.expiresAt) <= now ? 'expired' : '<button type="button" class="revoke" data-id="' + Number(t.id) + '">Revoke</button>';
  const rows = tokens.map((t) => '<tr data-token="' + Number(t.id) + '"><td>' + Number(t.id) + '</td><td>' + zone(t.zoneId) + '</td><td>' + jmEsc(t.scope) + '</td><td>' + (t.label ? jmEsc(t.label) : '-') + '</td><td>' + day(t.createdAt) + '</td><td>' + day(t.expiresAt) + '</td><td>' + (t.lastUsedAt ? day(t.lastUsedAt) : 'never') + '</td><td>' + state(t) + '</td></tr>').join('');
  return '${TOKENS_HEAD}' + rows + '${TOKENS_TAIL}';
}
async function jmRefreshTokens(list) {
  if (!list) return;
  const r = await fetch('/api/control/mcp-tokens');
  if (!r.ok) return;
  const j = await r.json();
  // Each zone's name as the server renders it (escaped HTML), by id.
  const names = list.dataset && list.dataset.zones ? JSON.parse(list.dataset.zones) : {};
  list.innerHTML = jmTokenTable(j.tokens || [], Date.now(), names);
}
async function jmMintToken(c, state, out, reveal, list) {
  if (!(await jmSudo(state, out, 'An MCP token is shown once, so making one asks for your passphrase again.'))) return 'sudo';
  const body = { zoneId: c.zoneId, scope: c.scope, days: Number(c.days) };
  if (c.label) body.label = c.label;
  const r = await jmFetch('/api/control/mcp-tokens', body);
  let j = {};
  try { j = await r.json(); } catch (e) {}
  if (r.status === 403 && j.sudo) { state.sudo = false; out.textContent = 'An MCP token is shown once, so making one asks for your passphrase again.'; return 'sudo'; }
  if (!r.ok) { out.textContent = 'No token was made (' + r.status + '): ' + (j.error || ''); return 'refused'; }
  reveal.textContent = j.token;
  reveal.hidden = false;
  out.textContent = 'Token ' + j.id + ' for ' + (c.zoneName || j.zoneId) + ' (' + j.scope + '), expires ' + String(j.expiresAt).slice(0, 10) + '. It is shown this once: copy it into a password manager now. Reloading the page clears it.';
  try { await jmRefreshTokens(list); } catch (e) {}
  return 'minted';
}
async function jmRevokeToken(id, status) {
  const r = await jmFetch('/api/control/mcp-tokens/' + encodeURIComponent(id), {}, 'DELETE');
  if (!r.ok) { status.textContent = 'Token ' + id + ' was not revoked (' + r.status + ').'; return 'refused'; }
  status.textContent = 'Token ' + id + ' revoked.';
  return 'revoked';
}
document.addEventListener('DOMContentLoaded', () => {
  const root = document.getElementById('mcp-tokens');
  const form = document.getElementById('mint');
  const status = document.getElementById('tokens-status');
  if (form) {
    const prompt = document.getElementById('sudo-prompt');
    const pass = document.getElementById('sudo-pass');
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const s = { sudo: root.dataset.sudo === '1', passphrase: pass.value };
      const c = { zoneId: form.zoneId.value, zoneName: form.zoneId.selectedOptions[0].textContent, scope: form.scope.value, days: form.days.value, label: form.label.value };
      const outcome = await jmMintToken(c, s, document.getElementById('mint-out'), document.getElementById('mint-value'), document.getElementById('token-list'));
      pass.value = '';
      if (s.sudo) root.dataset.sudo = '1'; else root.dataset.sudo = '0';
      if (outcome === 'sudo') { prompt.hidden = false; pass.focus(); } else prompt.hidden = true;
    });
  }
  // Delegated, so a row drawn after a mint has a working Revoke too.
  const list = document.getElementById('token-list');
  list.addEventListener('click', async (e) => {
    const b = e.target.closest('button.revoke');
    if (!b) return;
    if (!confirm('Revoke MCP token ' + b.dataset.id + '? Its next call is refused.')) return;
    if ((await jmRevokeToken(b.dataset.id, status)) === 'revoked') await jmRefreshTokens(list);
  });
});
</script>`;

export function renderMcpTokens(o: {
  config: Config;
  tokens: McpTokenInfo[];
  /** Whether this server registered the token routes (mcp.enabled when it started). */
  routes: boolean;
  sudo: boolean;
  now: Date;
}): string {
  const { config, tokens, routes } = o;
  const intro =
    "<p>An MCP token lets Command (a Claude session you run) reach one project through Jumpmaster's MCP server at <code>/mcp</code>: <strong>read</strong> looks only, <strong>write</strong> may also raise briefings and file work through its tools. Each token expires; the server keeps only its hash, so the value is shown once, when it is made.</p>";
  const enabled = mcpConfigOf(config).enabled;
  const off = routes
    ? ''
    : `<p class="warn">Command's MCP server is off on this server, so no token can be made or used. ${
        enabled
          ? '<code>mcp.enabled</code> is on and takes effect at the next restart: run <code>docker compose restart jumpmaster</code>.'
          : `Turn on <code>mcp.enabled</code> under <a href="${SYSTEM_SERVER_HREF}">System, Server</a>; it takes effect at the next restart.`
      }</p>`;
  const zones = config.dropZones
    .map(
      (z) =>
        `<option value="${escapeHtml(z.id)}">${escapeHtml(zoneNameText(z, config.dropZones))}</option>`,
    )
    .join('');
  const mint = !routes
    ? ''
    : config.dropZones.length === 0
      ? `<p>A token belongs to a project: <a href="${PROJECTS_HREF}/new">add a project</a> first.</p>`
      : `<h3>Make a token</h3>
<form id="mint"><label>Project <select name="zoneId">${zones}</select></label> <label>Scope <select name="scope"><option value="read" selected>read</option><option value="write">write</option></select></label> <label>Days <input type="number" name="days" min="1" max="${MAX_TOKEN_DAYS}" value="30" required></label> <label>Label <input name="label" maxlength="80" autocomplete="off"></label> <button>Make a token</button></form>
${SUDO_PROMPT('making a token')}
<p id="mint-out" role="status"></p>
<p><code id="mint-value" hidden></code></p>`;
  const zoneName = zoneNamer(config.dropZones);
  const names = Object.fromEntries(config.dropZones.map((z) => [z.id, zoneName(z.id)]));
  const at = o.now.getTime();
  const state = (t: McpTokenInfo): string => {
    if (t.revokedAt) return `revoked ${day(t.revokedAt)}`;
    if (Date.parse(t.expiresAt) <= at) return 'expired';
    return routes
      ? `<button type="button" class="revoke" data-id="${t.id}">Revoke</button>`
      : 'active';
  };
  const rows = tokens
    .map(
      (t) =>
        `<tr data-token="${t.id}"><td>${t.id}</td><td>${zoneName(t.zoneId)}</td><td>${escapeHtml(t.scope)}</td><td>${t.label ? escapeHtml(t.label) : '-'}</td><td>${day(t.createdAt)}</td><td>${day(t.expiresAt)}</td><td>${t.lastUsedAt ? day(t.lastUsedAt) : 'never'}</td><td>${state(t)}</td></tr>`,
    )
    .join('');
  const list = tokens.length === 0 ? NO_TOKENS : `${TOKENS_HEAD}${rows}${TOKENS_TAIL}`;
  return page(
    `${systemNav('mcp-tokens')}<h2>MCP tokens</h2>
<div id="mcp-tokens" data-sudo="${o.sudo ? '1' : '0'}">
${intro}${off}${mint}
<h3>Tokens</h3><div id="token-list" data-zones="${escapeHtml(JSON.stringify(names))}">${list}</div>
<p id="tokens-status" role="status"></p>
<p><small>The same from a terminal: <code>jumpmaster ctl mcp-tokens mint &lt;zone&gt; &lt;read|write&gt; --days N</code>, <code>list</code>, <code>revoke &lt;id&gt;</code>.</small></p>
</div>
${MCP_TOKENS_SCRIPT}`,
  );
}

// ---------------------------------------------------------------------------------------------
// History (§10.3): the config revisions, their changes and marks, and Revert.

const VIA_WORDS: Record<string, string> = {
  file: 'the config file',
  ui: 'the browser',
  ctl: 'jumpmaster ctl',
  rollback: 'a revert',
  adopt: 'adoption of the file',
  import: 'an import',
  setup: 'the setup wizard',
};

/** A value in a change line: JSON, cut at 80 characters, escaped by the caller. */
const shortJson = (v: unknown): string => {
  if (v === undefined) return '(unset)';
  const s = JSON.stringify(v) ?? String(v);
  return s.length > 80 ? `${s.slice(0, 77)}...` : s;
};

const MAX_CHANGES_SHOWN = 20;
const HISTORY_LIMIT = 50;

/**
 * The History tab's script. `jmRevert` asks first (naming any zone the revert re-adds with its
 * history), then posts a rollback to that revision conditional on the revision drawn; a revert
 * that weakens a guard goes to the confirmation page (`go`), as any session apply does.
 */
export const HISTORY_SCRIPT = `<script>
${PROJECT_WORDS_FN}async function jmRevert(r, status, ask, go) {
  const n = r.readds.length;
  const readds = n === 0 ? '' : ' It re-adds project' + (n > 1 ? 's ' : ' ') + r.readds.join(', ') + ' with ' + (n > 1 ? 'their' : 'its') + ' history; ' + (n > 1 ? 'they come' : 'it comes') + ' back paused.';
  if (!ask('Revert to revision ' + r.id + '? It is applied as a new revision, and the history is kept.' + readds)) return 'cancelled';
  const res = await jmFetch('/api/control/config/rollback', { id: r.id, expectRevision: r.revision, returnTo: '${SYSTEM_HISTORY_HREF}', cancelTo: '${SYSTEM_HISTORY_HREF}' });
  let j = {};
  try { j = await res.json(); } catch (e) {}
  if (res.ok) { go('${SYSTEM_HISTORY_HREF}'); return 'reverted'; }
  if (res.status === 409 && j.needsConfirmation) { go(j.confirm); return 'confirm'; }
  if (res.status === 409 && j.conflict) { status.textContent = 'The config changed since this page was drawn: reload it and revert again.'; return 'conflict'; }
  if (res.status === 403 && j.sessionForbidden) { status.textContent = 'Not from the browser: ' + j.sessionForbidden.join(', ') + ' is set with jumpmaster ctl or in the config file.'; return 'forbidden'; }
  if (j.issues) { status.textContent = j.issues.map((i) => (i.path ? i.path + ': ' : '') + projectWords(i.message)).join('; '); return 'refused'; }
  status.textContent = j.error || ('Refused (' + res.status + ')');
  return 'refused';
}
document.addEventListener('DOMContentLoaded', () => {
  const root = document.getElementById('history');
  const status = document.getElementById('history-status');
  for (const b of document.querySelectorAll('button.revert')) b.addEventListener('click', () =>
    jmRevert({ id: Number(b.dataset.id), revision: Number(root.dataset.revision), readds: JSON.parse(b.dataset.readds) }, status, (q) => confirm(q), (to) => { location.href = to; }));
});
</script>`;

/**
 * A revision note as the page says it: a project's removal is stored as `remove zone <id>` (the
 * note `ctl` and the API show, `removalNote`), and said here as `remove project <id>`.
 */
const noteWords = (note: string): string => note.replace(/^remove zone /, 'remove project ');

export function renderHistory(o: { store: ConfigStore; revisions: RevisionView[] }): string {
  const { store, revisions } = o;
  const current = store.revision();
  const fileMode = store.mode() === 'file';
  const changes = (r: RevisionView): string => {
    if (r.changes.length === 0) return '<small>no change</small>';
    const shown = r.changes
      .slice(0, MAX_CHANGES_SHOWN)
      .map(
        (c) =>
          `<li><code>${escapeHtml(c.path)}</code>: ${escapeHtml(shortJson(c.from))} → ${escapeHtml(shortJson(c.to))}</li>`,
      )
      .join('');
    const more =
      r.changes.length > MAX_CHANGES_SHOWN
        ? `<li>and ${r.changes.length - MAX_CHANGES_SHOWN} more (<code>jumpmaster ctl config revisions</code>)</li>`
        : '';
    return `<ul>${shown}${more}</ul>`;
  };
  const marks = (r: RevisionView): string =>
    [
      r.guarded.length > 0
        ? `<span class="mark guarded" title="a change that weakened a guard: it needed the operator token, the file, or a confirmation">guarded: ${escapeHtml(r.guarded.join(', '))}</span>`
        : '',
      r.readds.length > 0
        ? `<span class="mark readds">re-added ${escapeHtml(r.readds.join(', '))} with history</span>`
        : '',
    ]
      .filter((m) => m !== '')
      .join('<br>');
  const revert = (r: RevisionView): string => {
    if (r.id === current) return '<small>current</small>';
    if (fileMode) return '';
    const n = r.revertReadds.length;
    const says =
      n > 0
        ? ` <small>re-adds project${n > 1 ? 's' : ''} ${escapeHtml(r.revertReadds.join(', '))} with ${n > 1 ? 'their' : 'its'} history (paused)</small>`
        : '';
    return `<button type="button" class="revert" data-id="${r.id}" data-readds="${escapeHtml(JSON.stringify(r.revertReadds))}">Revert</button>${says}`;
  };
  const rows = revisions
    .map(
      (r) =>
        `<tr data-revision="${r.id}"><td>#${r.id}</td><td>${escapeHtml(r.createdAt.slice(0, 16).replace('T', ' '))}</td><td>${escapeHtml(VIA_WORDS[r.via] ?? r.via)}</td><td>${r.note ? escapeHtml(noteWords(r.note)) : '-'}</td><td>${changes(r)}</td><td>${marks(r)}</td><td>${revert(r)}</td></tr>`,
    )
    .join('');
  const intro = fileMode
    ? '<p class="warn">In file mode the config file is the config: each reload that changed it is a revision here, and a revert is made by editing the file (or, after adopting it, here).</p>'
    : '<p>Every change to the config is a revision, kept for good. Revert applies an old revision’s content as a new revision; one that weakens a guard asks for confirmation first, and one that brings back a removed project says so before it runs.</p>';
  return page(
    `${systemNav('history')}<h2>History</h2>
<div id="history" data-revision="${current}">
${intro}
<table><tr><th>Revision</th><th>When (UTC)</th><th>Made by</th><th>Note</th><th>Changes</th><th>Marks</th><th></th></tr>${rows}</table>
<p id="history-status" role="status"></p>
<p><small>The latest ${HISTORY_LIMIT} revisions; <code>jumpmaster ctl config revisions</code> and <code>jumpmaster ctl config rollback &lt;id&gt;</code> do the same from a terminal.</small></p>
</div>
${HISTORY_SCRIPT}`,
  );
}

const html = (req: FastifyRequest, reply: FastifyReply, body: string) =>
  reply.type('text/html; charset=utf-8').send(withCsrf(req, body));

export function registerSettingsPages(
  app: FastifyInstance,
  deps: {
    db: Db;
    store: ConfigStore;
    now(): Date;
    /** Active drops started before a time: the drops that carry a replaced credential's old value. */
    runningSince(since: string): number;
    guidanceForge?: (repo: string, token: string) => GuidanceForge;
    /** The tailscale CLI lookup (tests); default `PATH` and `tailscale status --json`. */
    tailscale?: TailscaleDeps;
  },
): void {
  const { store, now } = deps;
  const forgeOf = deps.guidanceForge ?? githubGuidanceForge;
  // Server (#623): the install settings, then Other machines.
  app.get<{ Querystring: { saved?: string } }>(SYSTEM_SERVER_HREF, async (req, reply) => {
    // Only a revision number is echoed back: anything else says nothing.
    const raw = req.query.saved;
    const saved = typeof raw === 'string' && /^[1-9]\d{0,9}$/.test(raw) ? Number(raw) : undefined;
    const config = req.jmConfig ?? store.current();
    const guidance = await tailscaleGuidance(
      config.listen.port,
      deps.tailscale ?? defaultTailscaleDeps,
    );
    return html(
      req,
      reply,
      renderServer({ store, config, guidance, ...(saved !== undefined ? { saved } : {}) }),
    );
  });
  app.get<{ Querystring: { saved?: string } }>(SYSTEM_ADVANCED_HREF, async (req, reply) => {
    const raw = req.query.saved;
    const saved = typeof raw === 'string' && /^[1-9]\d{0,9}$/.test(raw) ? Number(raw) : undefined;
    return html(
      req,
      reply,
      renderInstallFlags({ store, ...(saved !== undefined ? { saved } : {}) }),
    );
  });
  app.get(SYSTEM_MCP_TOKENS_HREF, async (req, reply) =>
    html(
      req,
      reply,
      renderMcpTokens({
        config: req.jmConfig ?? store.current(),
        tokens: listMcpTokens(deps.db),
        // Registered at start when mcp.enabled was on; a later flip waits for a restart.
        routes: app.hasRoute({ method: 'POST', url: '/api/control/mcp-tokens' }),
        sudo: req.principal?.sudo === true,
        now: now(),
      }),
    ),
  );
  app.get(SYSTEM_HISTORY_HREF, async (req, reply) =>
    html(req, reply, renderHistory({ store, revisions: store.revisions(HISTORY_LIMIT) })),
  );
  app.get(SYSTEM_CREDENTIALS_HREF, async (req, reply) => {
    const config = req.jmConfig ?? store.current();
    const guide = await forgeGuideFor(store, config, req.query, forgeOf, now);
    return html(
      req,
      reply,
      renderCredentials({
        store,
        config,
        sudo: req.principal?.sudo === true,
        now: now(),
        runningSince: deps.runningSince,
        ...(guide ? { guide } : {}),
      }),
    );
  });
}
