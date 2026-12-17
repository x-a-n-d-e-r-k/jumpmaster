import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { type AuditDetail, auditedReadds } from '../auth/audit.js';
import type { Principal } from '../auth/guard.js';
import {
  assembleSecrets,
  BOOT_MESSAGE,
  type Config,
  type ConfigIssue,
  type DropZoneConfig,
  type EditableConfig,
  fileModeServer,
  formatIssues,
  gateSecretsOf,
  loadMachineSecrets,
  mcpConfigOf,
  parseEditable,
  secretList,
  splitConfigFile,
} from '../config.js';
import type { Db } from '../db/open.js';
import {
  deleteZoneControls,
  ensureZoneMode,
  setZoneMode,
  zoneDrained,
  zoneHasHistory,
  zoneHistoryRepo,
} from '../db/repo.js';
import { forgeKind } from '../forge/kind.js';
import type { ScrubSet } from '../forge/scrub-set.js';
import {
  appEntryFingerprints,
  type CredentialName,
  type Resolved,
  type ResolvedCredential,
  resolveCredentials,
} from '../vault/credentials.js';
import {
  APP_ENTRY_DIR,
  APP_ROLES,
  type AppRole,
  appEntryName,
  type GitHubAppEntry,
  parseAppEntryName,
  readAppEntry,
  serializeAppEntry,
} from '../vault/github-app-entries.js';
import {
  type GitLabPatRole,
  gitlabPatEntryName,
  gitlabReadEntryName,
} from '../vault/gitlab-pat-entries.js';
import {
  formatGitlabProjectTokenValue,
  type GitlabProjectTokenRole,
  type GitlabProjectTokenValue,
  gitlabProjectTokenEntryName,
} from '../vault/gitlab-project-token-entries.js';
import { type CredentialProblem, credentialProblems } from '../vault/problems.js';
import {
  type ResolvedApps,
  type ResolvedGitlabPats,
  resolveAppEntries,
  resolveGitlabPatEntries,
} from '../vault/resolution.js';
import {
  createVaultKey,
  fingerprintOf,
  openVault,
  type Vault,
  type VaultMeta,
} from '../vault/vault.js';
import type { BootConfig } from './boot.js';
import { RESTART_PATHS } from './boot.js';
import { Confirmations, type ConsumeFailure } from './confirm.js';
import { type Change, diff } from './diff.js';
import { type Classification, classify } from './guarded.js';
import { pinReadyLabels, READY_LABEL_PIN_NOTE, unpinnedZoneIds } from './ready-label.js';
import {
  canonicalJson,
  deleteSetting,
  getRevision,
  getRevisions,
  getSetting,
  hashOf,
  insertRevision,
  latestRevisionVia,
  listRevisions,
  MAX_NOTE,
  type RevisionVia,
  setSetting,
} from './revisions.js';
import type { ConfigMode, ConfigSource, ConfigStatus } from './source.js';

/**
 * The config store (§10.3 live config). The database holds config revisions; the running system
 * reads `current()` at the top of every pass and request, so a change applies without a restart.
 *
 * An install is in **file mode** (the config file is the truth, re-read on `reload`; the UI and
 * `ctl` cannot write) or **db mode** (no file, or the file was adopted: `apply` writes revisions).
 * Every write validates the whole document first and then changes the revision row and the
 * current pointer in one transaction, and only then swaps the in-memory config: a revision that
 * fails validation or storage changes nothing.
 */

export type { ConfigMode, ConfigSource, ConfigStatus } from './source.js';

export type ApplyMeta = {
  via: 'ui' | 'ctl' | 'import' | 'rollback';
  principal: Principal;
  note?: string;
  expectRevision?: number;
  /**
   * A session's confirmation of a pending guarded change: the token the confirmation page minted,
   * naming the pending change it confirms. Only the confirm page's POST sets it, after the
   * passphrase; no API body carries it.
   */
  confirmation?: { pendingId: string; token: string };
  /** Zone ids with history the operator chose to resume (`ctl zones add --resume`). */
  resume?: string[];
  /** Where the confirm page goes after applying a pending change (a path on this host). */
  returnTo?: string;
  /** Where its Cancel goes (a path on this host); home when absent. */
  cancelTo?: string;
  /**
   * The audit row a route writes for its own change (`server.public_url`), kept on a pending
   * change so the confirmation page records the confirmed apply under the same action and fields.
   * The store itself never reads it.
   */
  audit?: { action: string; detail: AuditDetail };
};

/** Mode switches and rollbacks: the via is the operation's own. */
export type OpMeta = { principal: Principal; note?: string; expectRevision?: number };

export type ApplyResult =
  | {
      ok: true;
      revision: number;
      changed: string[];
      restartNeeded: string[];
      /** Zones added back with their history (resumed, or re-added by a rollback); when any. */
      readds?: string[];
      /** The guarded paths this apply changed (token, file or confirmed); when any. */
      guarded?: string[];
    }
  | { ok: false; issues: ConfigIssue[] }
  | { ok: false; conflict: { expected: number; actual: number } }
  | {
      ok: false;
      needsConfirmation: {
        pendingId: string;
        guarded: Classification['guarded'];
        /** The revision the change was judged against. */
        expectRevision: number;
      };
    }
  | { ok: false; sessionForbidden: string[] }
  | { ok: false; confirmation: ConsumeFailure };

export type RevisionView = {
  id: number;
  parentId: number | null;
  createdAt: string;
  via: RevisionVia;
  note: string | null;
  changes: Change[];
  /** The guarded paths this revision changed against its parent (the classifier's judgement). */
  guarded: string[];
  /** Zones this revision re-added with their history, as its apply recorded them. */
  readds: string[];
  /** Zones a revert to this revision would re-add with their history, judged now. */
  revertReadds: string[];
};

export type StoreOptions = {
  db: Db;
  boot: BootConfig;
  /** The config file's path (`serve <path>` or `JM_CONFIG`); it need not exist. */
  filePath?: string;
  env: NodeJS.ProcessEnv;
  now(): Date;
  imageLockPath?: string;
  log?: (msg: string) => void;
  /**
   * The vault (Task 4): credentials neither a variable nor a file under the secrets directory
   * supplies. Absent: `'disabled'`.
   */
  vault?: Vault | 'disabled';
  /**
   * A test seam: the secrets for a set of zones, instead of resolving them from the environment,
   * the secrets directory and the vault.
   */
  secretsFor?: (zones: readonly DropZoneConfig[]) => Config['secrets'];
  /** Where each loaded app PEM is registered for the log scrub; `serverScrubSet` by default. */
  scrubSet?: ScrubSet;
};

/** How many replaced secret values the log and audit scrub keep redacting. */
const MAX_RETIRED = 32;

const TOKEN_ONLY = 'this needs the operator token: run it with jumpmaster ctl';
const unchanged = (revision: number, restartNeeded: string[] = []): ApplyResult => ({
  ok: true,
  revision,
  changed: [],
  restartNeeded,
});
const refused = (message: string, path = ''): ApplyResult => ({
  ok: false,
  issues: [{ path, message }],
});
const tooLong = (note: string | undefined): boolean => note !== undefined && note.length > MAX_NOTE;
const noteRefused = (): ApplyResult => refused(`a note is at most ${MAX_NOTE} characters`, 'note');
const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** The effective value of each restart-only path. */
const restartValues = (c: EditableConfig): Record<(typeof RESTART_PATHS)[number], unknown> => ({
  'mcp.enabled': mcpConfigOf(c).enabled,
  'mcp.maxBodyBytes': mcpConfigOf(c).maxBodyBytes,
});

type Valid = {
  editable: EditableConfig;
  resolved: Resolved;
  apps: ResolvedApps;
  gitlabPats: ResolvedGitlabPats;
  secrets: Config['secrets'];
  warnings?: string[];
};

/**
 * The document as it will be stored, read back from its canonical JSON: own data properties
 * only, so what is validated, what is stored and what runs are one document (nothing can come
 * from a prototype the stored text does not hold).
 */
const asStored = (doc: unknown): unknown =>
  doc === undefined ? undefined : (JSON.parse(canonicalJson(doc)) as unknown);

/**
 * The issue for adding an id with history and no resume. It keeps the validator's word, zone, for
 * the API, ctl and the log; a page shows it through `projectWords` (#872). The control API spots
 * it by this text, to answer with the history Resume would bring back.
 */
export const ZONE_HISTORY_ISSUE = 'this zone has history: pick another id, or resume it';

export class ConfigStore implements ConfigSource {
  private modeValue: ConfigMode = 'db';
  private rev = 0;
  private doc: Record<string, unknown> = {};
  private cfg!: Config;
  /** The editable config this process started with: restart-only paths are judged against it. */
  private running!: EditableConfig;
  /** Boot settings a reload found changed in the file (a restart applies them). */
  private bootPending: string[] = [];
  private fileProblem: ConfigIssue[] | undefined;
  /** What the lenient read of the file adjusted (an out-of-range pollSeconds), while it runs. */
  private warnings: string[] | undefined;
  private readonly subscribers = new Set<(c: Config, rev: number, changes: Change[]) => void>();
  /** Guarded changes from sessions waiting for the confirmation page (in memory only). */
  readonly confirmations: Confirmations;
  private resolvedValue!: Resolved;
  private appsValue: ResolvedApps = new Map();
  private gitlabPatsValue: ResolvedGitlabPats = new Map();
  /** The loaded app entries' fingerprints, for `onAppsChanged`. */
  private appsSignature = '';
  private readonly appsListeners = new Set<() => void>();
  /** The vault as it is now: Settings can turn it on (and off, empty) while the server runs. */
  private vaultValue: Vault | 'disabled';
  private readonly retiredValues = new Set<string>();
  private readonly warned = new Set<string>();
  /** The zones pinned to the old ready label at the upgrade (#198): each file read pins them. */
  private pins: string[] = [];

  private constructor(private readonly o: StoreOptions) {
    this.confirmations = new Confirmations(o.now);
    this.vaultValue = o.vault ?? 'disabled';
  }

  /**
   * Decides the mode and loads the current revision. The mode is the stored one; else a config
   * file present means file mode (revision 1 recorded `via: 'file'` when its content is new) and
   * no file means db mode (revision 1 = the defaults with no zones, `via: 'setup'`). An invalid
   * file, or file mode without its file, stops the start.
   */
  static open(o: StoreOptions): ConfigStore {
    const s = new ConfigStore(o);
    const { db } = o;
    const stored = getSetting(db, 'config.mode');
    const fileExists = s.fileExists();
    const now = o.now();
    if (stored === 'file' || (stored === undefined && fileExists)) {
      if (!fileExists)
        throw new Error(
          `config mode is file, but ${o.filePath ?? 'the config file'} does not exist: restore it, or start with the file it was exported to`,
        );
      const raw = s.readFileDoc();
      const cur = s.storedCurrent();
      const pinsStored = storedPins(db);
      // The upgrade's pin (#198): the zones this install already ran, as the database knows them.
      const known = new Set(cur ? zoneIdsOf(cur.doc) : []);
      s.pins =
        pinsStored ?? unpinnedZoneIds(raw).filter((id) => known.has(id) || zoneHasHistory(db, id));
      const { doc, pinned } = pinReadyLabels(raw, s.pins);
      const v = s.validate(doc);
      if ('issues' in v) throw new Error(`Invalid config ${o.filePath}: ${formatIssues(v.issues)}`);
      const hash = hashOf(canonicalJson(doc));
      db.transaction(() => {
        if (!cur || cur.sourceHash !== hash) {
          const note = !pinsStored && pinned.length > 0 ? { note: READY_LABEL_PIN_NOTE } : {};
          const id = insertRevision(
            db,
            { parentId: cur?.id ?? null, doc, via: 'file', ...note },
            now,
          );
          setSetting(db, 'config.current', id, now);
        }
        if (!pinsStored) setSetting(db, 'config.ready_label_pins', s.pins, now);
        setSetting(db, 'config.mode', 'file', now);
      })();
      s.modeValue = 'file';
      s.load(doc, v);
    } else {
      let cur = s.storedCurrent();
      // An install already in db mode never starts empty: that would drop every zone.
      if (!cur && stored === 'db')
        throw new Error(
          'config mode is db, but the current revision is missing: restore the data directory from a backup, or the config file from `ctl config export`',
        );
      if (!cur) {
        db.transaction(() => {
          const id = insertRevision(db, { parentId: null, doc: {}, via: 'setup' }, now);
          setSetting(db, 'config.current', id, now);
          setSetting(db, 'config.mode', 'db', now);
        })();
        cur = s.storedCurrent();
      }
      if (!cur) throw new Error('the config store could not record its first revision');
      if (stored === undefined) setSetting(db, 'config.mode', 'db', now);
      // The upgrade's pin (#198), once: every zone stored without a readyLabel ran on the old default.
      const pins = storedPins(db);
      if (pins) s.pins = pins;
      else {
        const from = cur;
        const { doc, pinned } = pinReadyLabels(from.doc, unpinnedZoneIds(from.doc));
        db.transaction(() => {
          if (pinned.length > 0) {
            const id = insertRevision(
              db,
              { parentId: from.id, doc, via: 'setup', note: READY_LABEL_PIN_NOTE },
              now,
            );
            setSetting(db, 'config.current', id, now);
          }
          setSetting(db, 'config.ready_label_pins', pinned, now);
        })();
        s.pins = pinned;
        cur = s.storedCurrent();
        if (!cur) throw new Error('the config store lost its current revision');
      }
      const v = s.validate(cur.doc);
      if ('issues' in v)
        throw new Error(
          `the stored config (revision ${cur.id}) is invalid: ${formatIssues(v.issues)}; roll back with jumpmaster ctl config rollback once the server runs, or restore the data directory`,
        );
      s.modeValue = 'db';
      s.load(cur.doc, v);
      const ignored = s.status().fileIgnored;
      if (ignored) o.log?.(ignored);
    }
    s.running = s.cfg;
    // A fresh start runs with every setting: nothing waits for a restart.
    deleteSetting(db, 'config.restart_pending');
    for (const zone of s.cfg.dropZones) ensureZoneMode(db, zone.id, zone.mode, now);
    return s;
  }

  current(): Config {
    return this.cfg;
  }

  mode(): ConfigMode {
    return this.modeValue;
  }

  revision(): number {
    return this.rev;
  }

  /** The current editable document as stored (what a merge patch applies to). */
  document(): Record<string, unknown> {
    return structuredClone(this.doc);
  }

  boot(): BootConfig {
    return this.o.boot;
  }

  status(): ConfigStatus {
    const { filePath } = this.o;
    let ignored: { fileIgnored: string; fileMatchesExport: boolean } | undefined;
    if (this.modeValue === 'db' && this.fileExists()) {
      const adopted = latestRevisionVia(this.o.db, 'adopt');
      let mirror = false;
      try {
        mirror = hashOf(readFileSync(filePath as string, 'utf8')) === hashOf(this.exportJson());
      } catch {
        mirror = false;
      }
      ignored = {
        fileIgnored: adopted
          ? `config file ignored: adopted on ${adopted.createdAt}`
          : 'config file ignored: this install keeps its config in the database',
        fileMatchesExport: mirror,
      };
    }
    return {
      mode: this.modeValue,
      revision: this.rev,
      ...(filePath ? { filePath } : {}),
      ...(this.fileProblem ? { fileProblem: this.fileProblem } : {}),
      ...(ignored ?? {}),
      ...(this.warnings ? { warnings: this.warnings } : {}),
      restartPending: this.pending(this.cfg),
    };
  }

  /**
   * Calls `fn` whenever a load (a revision, a reload or a secrets refresh) changes the app
   * entries' fingerprints: a replaced or swapped app, or one added or gone. The app token cache
   * clears on it (issue #266), so no token minted with the old entry is served again.
   */
  onAppsChanged(fn: () => void): () => void {
    this.appsListeners.add(fn);
    return () => this.appsListeners.delete(fn);
  }

  subscribe(fn: (c: Config, rev: number, changes: Change[]) => void): () => void {
    this.subscribers.add(fn);
    return () => this.subscribers.delete(fn);
  }

  /**
   * Validates `next` as the whole editable document and stores it as a new revision. Before it
   * commits, the change is classified (guarded.ts): a `repo` change on an existing zone is refused
   * for everyone; a removed zone must be drained in observe; an added id with history needs
   * `resume` (a rollback implies it). From a session, a session-forbidden change is refused
   * whatever else the set carries, and a guarded one is held as a pending change until the
   * confirmation page confirms it (`meta.confirmation`). The token is the operator's business.
   */
  apply(next: unknown, meta: ApplyMeta): ApplyResult {
    if (tooLong(meta.note)) return noteRefused();
    if (this.modeValue === 'file')
      return refused(
        `config is managed by the file at ${this.o.filePath}: edit it and run \`jumpmaster ctl config reload\`, or adopt it into the UI`,
      );
    // A confirmed change reports a moved revision as a stale confirmation, below.
    if (!meta.confirmation && meta.expectRevision !== undefined && meta.expectRevision !== this.rev)
      return { ok: false, conflict: { expected: meta.expectRevision, actual: this.rev } };
    const doc = asStored(next) as Record<string, unknown>;
    const v = this.validate(doc, true);
    if ('issues' in v) return { ok: false, issues: v.issues };
    let c: Classification;
    try {
      c = classify(this.doc, doc);
    } catch (e) {
      // Fail closed: what cannot be judged is not applied.
      return refused(`the change could not be judged: ${(e as Error).message}`);
    }
    if (c.refused.length > 0) return { ok: false, issues: c.refused };
    const zones = this.zoneRules(doc, c, meta);
    if ('issues' in zones) return { ok: false, issues: zones.issues };
    const p = meta.principal;
    // A chat turn acts for the browser session that posted the owner's message: treated alike.
    if (p.via === 'session' || p.via === 'chat') {
      if (c.sessionForbidden.length > 0) return { ok: false, sessionForbidden: c.sessionForbidden };
      const sid = p.sessionId;
      if ((meta.confirmation || c.guarded.length > 0) && !sid)
        return refused('a session without an id cannot confirm a change');
      if (meta.confirmation && sid) {
        // Spent whether or not the change still weakens anything: a confirmation is single-use.
        const used = this.confirmations.consumeFor(meta.confirmation, doc, sid, this.rev);
        if (!used.ok) return { ok: false, confirmation: used.reason };
      } else if (c.guarded.length > 0 && sid) {
        const { confirmation: _c, returnTo, cancelTo, ...kept } = meta;
        const pending = this.confirmations.addPending({
          sessionIdHash: sid,
          patch: doc,
          expectRevision: this.rev,
          meta: kept,
          ...(returnTo ? { returnTo } : {}),
          ...(cancelTo ? { cancelTo } : {}),
          guarded: c.guarded,
          notes: c.notes,
        });
        return {
          ok: false,
          needsConfirmation: {
            pendingId: pending.id,
            guarded: c.guarded,
            expectRevision: pending.expectRevision,
          },
        };
      }
    }
    if (hashOf(canonicalJson(doc)) === hashOf(canonicalJson(this.doc))) return unchanged(this.rev);
    const r = this.commit(doc, v, meta.via, meta.note, undefined, c.removed, zones.readds);
    if (r.ok) {
      if (zones.readds.length > 0) r.readds = zones.readds;
      const guarded = [...new Set(c.guarded.map((g) => g.path))];
      if (guarded.length > 0) r.guarded = guarded;
    }
    return r;
  }

  /**
   * The zone rules every principal meets: a removed zone is drained in observe; an added id with
   * history is resumed (`meta.resume`, or a rollback, which re-adds what it restores) and only with
   * the repository its history was recorded against.
   */
  private zoneRules(
    doc: Record<string, unknown>,
    c: Classification,
    meta: ApplyMeta,
  ): { readds: string[] } | { issues: ConfigIssue[] } {
    const { db } = this.o;
    const issues: ConfigIssue[] = [];
    for (const id of c.removed)
      if (!zoneDrained(db, id))
        issues.push({
          path: 'dropZones',
          message: `zone ${id} can't be removed until it is drained: set it to observe and let its drops and forge writes finish`,
        });
    const zones = (Array.isArray(doc.dropZones) ? doc.dropZones : []) as {
      id?: unknown;
      repo?: unknown;
    }[];
    const readds: string[] = [];
    for (const id of c.added) {
      if (!zoneHasHistory(db, id)) continue;
      const i = zones.findIndex((z) => z.id === id);
      const at = `dropZones.${i}.id`;
      if (meta.via !== 'rollback' && !meta.resume?.includes(id)) {
        issues.push({ path: at, message: ZONE_HISTORY_ISSUE });
        continue;
      }
      const repo = zoneHistoryRepo(db, id);
      if (repo !== undefined && repo !== zones[i]?.repo) {
        issues.push({
          path: at,
          message: `zone ${id}'s history is for ${repo}: resume it with that repository, or pick another id`,
        });
        continue;
      }
      readds.push(id);
    }
    return issues.length > 0 ? { issues } : { readds };
  }

  /**
   * An import: the exported document, boot settings included. A boot setting equal to the running
   * one is dropped; a different one is refused at its path.
   */
  importDoc(json: unknown, meta: ApplyMeta): ApplyResult {
    const s = this.withoutBoot(json);
    if ('issues' in s) return { ok: false, issues: s.issues };
    return this.apply(s.doc, meta);
  }

  /**
   * What an import would change, why it would be refused, and what of it is guarded or
   * session-forbidden (judged only when it is valid), without applying anything.
   */
  preview(json: unknown): {
    changes: Change[];
    issues: ConfigIssue[];
    guarded: Classification['guarded'];
    sessionForbidden: string[];
  } {
    const none = { guarded: [], sessionForbidden: [] };
    const s = this.withoutBoot(json);
    if ('issues' in s) return { changes: [], issues: s.issues, ...none };
    const doc = asStored(s.doc) as Record<string, unknown>;
    const v = this.validate(doc, true);
    if ('issues' in v) return { changes: diff(this.doc, doc), issues: v.issues, ...none };
    const c = classify(this.doc, doc);
    return {
      changes: diff(this.doc, doc),
      issues: c.refused,
      guarded: c.guarded,
      sessionForbidden: c.sessionForbidden,
    };
  }

  private withoutBoot(json: unknown): { doc: Record<string, unknown> } | { issues: ConfigIssue[] } {
    if (!isObject(json))
      return { issues: [{ path: '', message: 'the config must be a JSON object' }] };
    const { listen, dataDir, ...doc } = json;
    const exported = this.exportDoc();
    const issues: ConfigIssue[] = [];
    if (listen !== undefined && canonicalJson(listen) !== canonicalJson(exported.listen))
      issues.push({ path: 'listen', message: BOOT_MESSAGE });
    if (dataDir !== undefined && dataDir !== exported.dataDir)
      issues.push({ path: 'dataDir', message: BOOT_MESSAGE });
    return issues.length > 0 ? { issues } : { doc };
  }

  /**
   * Judges `next` exactly as `apply` would (strict schema, rules, secrets) and changes nothing:
   * the seam for a caller that must look at the validated document before applying it (Task 3's
   * guarded-path classifier).
   */
  validateOnly(
    next: unknown,
  ): { ok: true; config: EditableConfig } | { ok: false; issues: ConfigIssue[] } {
    const v = this.validate(asStored(next), true);
    return 'issues' in v ? { ok: false, issues: v.issues } : { ok: true, config: v.editable };
  }

  /**
   * Re-reads the secrets for the current zones (Task 4: a credential replaced or a secrets
   * reload) and swaps them in with no new revision; subscribers hear it with no changes, so the
   * forge pairs rebuild at the next pass. A failed read keeps the old secrets.
   */
  refreshSecrets(): ApplyResult {
    const v = this.validate(this.doc);
    if ('issues' in v) return { ok: false, issues: v.issues };
    this.load(this.doc, v);
    this.notify([]);
    return unchanged(this.rev);
  }

  /** Every credential as it resolved: source, path, fingerprint, dates and the value. */
  resolved(): Resolved {
    return this.resolvedValue;
  }

  /** The GitHub App entries of the two-bot zones' owners, as they resolved (§4.4). */
  resolvedApps(): ResolvedApps {
    return this.appsValue;
  }

  /**
   * Each GitLab zone's `gitlab-pat/<zone>/<role>` vault entries, by zone id, as they resolved (§9):
   * vault only, and empty when `secretsFor` supplies the secrets.
   */
  resolvedGitlabPats(): ResolvedGitlabPats {
    return this.gitlabPatsValue;
  }

  /**
   * The slug of each role's GitHub App entry for `owner` (vault or secrets-directory file), for the
   * pages that offer to create the apps (#374). Only the slug leaves: never the PEM or the client
   * id. Unlike `resolvedApps()` it reads any owner, not only those of configured zones. A missing,
   * undecryptable or unreadable entry (a bad file mode, unparsable JSON, a refused owner) is no
   * entry, and nothing is logged: a page never fails, and no error text can carry the file.
   */
  appSlugs(owner: string): Partial<Record<AppRole, { slug: string }>> {
    const out: Partial<Record<AppRole, { slug: string }>> = {};
    for (const role of APP_ROLES) {
      const entry = this.appEntry(owner, role);
      if (entry) out[role] = { slug: entry.slug };
    }
    return out;
  }

  /**
   * An owner's app entry for a role, read directly (vault or secrets-directory file) like
   * `appSlugs`, for a read before any zone of that owner exists (issue #549: detection on the
   * author app). A missing, undecryptable or unreadable entry is undefined, and nothing is logged.
   * The PEM it holds is the caller's to keep out of every response and log line.
   */
  appEntry(owner: string, role: AppRole): GitHubAppEntry | undefined {
    try {
      const r = readAppEntry(
        {
          vault: this.vault(),
          ...(this.o.boot.secretsDir ? { secretsDir: this.o.boot.secretsDir } : {}),
          preferVault: this.preferVault(),
        },
        owner,
        role,
      );
      return r.source === 'missing' ? undefined : r.entry;
    } catch {
      // A broken entry counts as none.
      return undefined;
    }
  }

  /**
   * Whether some owner has both an author and a reviewer app entry that `appEntry()` reads (#549,
   * #597): a vault entry or a `github-app/<owner>/<role>.json` file in the secrets directory, as
   * detection resolves it. Candidate owners are the vault's app entry names and every name under
   * the secrets directory's `github-app/`, a symlinked owner directory included (#609). An unreadable or undecryptable entry counts as none,
   * and nothing is logged.
   */
  hasAppPair(): boolean {
    const owners = new Set<string>();
    const vault = this.vault();
    if (vault !== 'disabled')
      for (const m of vault.list()) {
        const n = parseAppEntryName(m.name);
        if (n) owners.add(n.owner);
      }
    const dir = this.o.boot.secretsDir;
    if (dir) {
      try {
        // Every name is a candidate, whatever its entry type (#609): a symlinked owner directory is
        // read by appEntry(), and a plain file, a dangling link or an invalid name reads as none.
        for (const name of readdirSync(join(dir, APP_ENTRY_DIR))) owners.add(name);
      } catch {
        // No app entry directory: no file-sourced owner.
      }
    }
    return [...owners].some((owner) => APP_ROLES.every((role) => this.appEntry(owner, role)));
  }

  /** The vault, or `'disabled'` when there is no key file. */
  vault(): Vault | 'disabled' {
    return this.vaultValue;
  }

  /**
   * Where the vault key comes from: `JM_VAULT_KEY_FILE` (`'env'`, which wins), the key file
   * Settings wrote (`'settings'`), or nowhere (the vault is off).
   */
  vaultKeyFrom(): 'env' | 'settings' | undefined {
    if (this.vaultValue === 'disabled') return undefined;
    return this.o.env.JM_VAULT_KEY_FILE ? 'env' : 'settings';
  }

  /**
   * The vault's effective key file (issue #258: the doctor judges where it lies): the file the open
   * vault read its key from, else `JM_VAULT_KEY_FILE`, which wins, else the one Settings wrote
   * (`vault.key_file`); undefined with none.
   */
  vaultKeyFile(): string | undefined {
    if (this.vaultValue !== 'disabled' && this.vaultValue.keyFile) return this.vaultValue.keyFile;
    if (this.o.env.JM_VAULT_KEY_FILE) return this.o.env.JM_VAULT_KEY_FILE;
    const stored = getSetting(this.o.db, 'vault.key_file');
    return typeof stored === 'string' ? stored : undefined;
  }

  /** Whether the vault key Turn on would write lands in the data directory (no secrets directory). */
  vaultKeyGoesToDataDir(): boolean {
    return !this.o.boot.secretsDir;
  }

  /** Whether a vault entry wins over a variable or a file for the same credential. */
  preferVault(): boolean {
    return getSetting(this.o.db, 'vault.prefer') === true;
  }

  /** Records "Prefer the vault" and swaps the credentials in at once; a failed swap undoes it. */
  setPreferVault(on: boolean): { ok: true } | { ok: false; issues: ConfigIssue[] } {
    const was = this.preferVault();
    if (was === on) return { ok: true };
    setSetting(this.o.db, 'vault.prefer', on, this.o.now());
    const r = this.refreshSecrets();
    if (r.ok) return { ok: true };
    setSetting(this.o.db, 'vault.prefer', was, this.o.now());
    return { ok: false, issues: 'issues' in r ? r.issues : [] };
  }

  /**
   * Turns the vault on with no restart: a new key file (32 random bytes, base64url, 0600) under the
   * secrets directory, or `<dataDir>/vault` (0700) when none is set, never over an existing file;
   * its path recorded so a restart opens it without `JM_VAULT_KEY_FILE`. No answer carries the key.
   */
  turnOnVault(): { ok: true; keyId: string; keyFile: string } | { ok: false; message: string } {
    if (this.vaultValue !== 'disabled') return { ok: false, message: 'the vault is already on' };
    let keyFile: string;
    let vault: Vault | 'disabled';
    try {
      let dir = this.o.boot.secretsDir;
      if (!dir) {
        // No JM_SECRETS_DIR: the key lives beside the database, in a directory only the server reads.
        dir = join(this.o.boot.dataDir, 'vault');
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        chmodSync(dir, 0o700);
      }
      keyFile = createVaultKey(dir);
      vault = openVault(keyFile, this.o.db, this.o.boot.dataDir, SETTINGS_KEY_LABEL);
    } catch (e) {
      return { ok: false, message: (e as Error).message };
    }
    if (vault === 'disabled') return { ok: false, message: 'the vault did not open' };
    setSetting(this.o.db, 'vault.key_file', keyFile, this.o.now());
    this.vaultValue = vault;
    this.refreshSecrets();
    return { ok: true, keyId: vault.keyId, keyFile };
  }

  /**
   * Turns off a vault Settings turned on, only while it holds no entries; the key file it wrote
   * protects nothing then and is removed, so Turn on can write a new one.
   */
  turnOffVault(): { ok: true } | { ok: false; message: string } {
    const vault = this.vaultValue;
    if (vault === 'disabled') return { ok: false, message: 'the vault is already off' };
    if (this.o.env.JM_VAULT_KEY_FILE)
      return {
        ok: false,
        message:
          'the vault key is set by JM_VAULT_KEY_FILE: unset it where the server environment is set, and restart',
      };
    const n = vault.count();
    if (n > 0)
      return {
        ok: false,
        message: `the vault holds ${n} credential${n === 1 ? '' : 's'}: remove them first`,
      };
    const keyFile = getSetting(this.o.db, 'vault.key_file');
    deleteSetting(this.o.db, 'vault.key_file');
    this.vaultValue = 'disabled';
    this.refreshSecrets();
    if (typeof keyFile === 'string') rmSync(keyFile, { force: true });
    return { ok: true };
  }

  /**
   * Copies a credential's value from the variable or file in use into the vault, server-side:
   * the answer names where it came from and its fingerprint, never the value.
   */
  copyToVault(
    name: CredentialName,
  ):
    | { ok: true; from: string; fingerprint: string; meta: VaultMeta }
    | { ok: false; message: string } {
    const r = this.resolvedValue[name];
    if (this.vaultValue === 'disabled') return { ok: false, message: VAULT_DISABLED };
    if (!r || (r.source !== 'env' && r.source !== 'file') || !r.value)
      return { ok: false, message: `${name} does not come from a variable or a file` };
    const from = r.path ?? r.source;
    const put = this.putCredential(name, r.value, { note: `copied from ${from}` });
    if (!put.ok) return { ok: false, message: formatIssues(put.issues) };
    return { ok: true, from, fingerprint: put.meta.fingerprint, meta: put.meta };
  }

  /**
   * The credentials as they would resolve with `name`'s vault entry gone: the variable or file
   * that holds it takes over, or it goes missing. The vault is not changed.
   */
  resolvedWithoutVaultEntry(name: CredentialName): Resolved {
    let fallback: ResolvedCredential = { source: 'missing' };
    if (!this.o.secretsFor) {
      const without = resolveCredentials(this.o.env, this.o.boot.secretsDir, 'disabled', {
        gateSecrets: gateSecretsOf(this.cfg.dropZones),
      });
      fallback = without[name] ?? fallback;
    }
    return { ...this.resolvedValue, [name]: fallback } as Resolved;
  }

  /** The credential problems of every zone (dispatch refusals; doctor `credential.*`). */
  problems(): CredentialProblem[] {
    return this.cfg.dropZones.flatMap((z) =>
      credentialProblems(z, this.resolvedValue, this.appsValue, this.gitlabPatsValue),
    );
  }

  /** Secret values replaced while this process ran: logs and audit rows keep redacting them. */
  retired(): string[] {
    return [...this.retiredValues];
  }

  /**
   * Stores a credential in the vault and swaps it in. When the new set does not load (a value
   * equal to the operator token, say), the previous entry is put back exactly as it was and the
   * old credential stays in effect.
   */
  putCredential(
    name: CredentialName,
    value: string,
    o: { declaredCreatedAt?: string; note?: string; test?: { result: string; login?: string } },
  ): { ok: true; meta: VaultMeta } | { ok: false; issues: ConfigIssue[] } {
    const vault = this.vault();
    if (vault === 'disabled') return { ok: false, issues: [{ path: '', message: VAULT_DISABLED }] };
    const before = vault.snapshot(name);
    const now = this.o.now();
    const meta = vault.put(name, value, { now, ...o });
    if (o.test) vault.recordTest(name, { at: now, ...o.test });
    const r = this.refreshSecrets();
    if (!r.ok) {
      vault.restore(name, before);
      return { ok: false, issues: 'issues' in r ? r.issues : [] };
    }
    return { ok: true, meta: vault.meta(name) ?? meta };
  }

  /**
   * Stores a GitHub App entry (`github-app/<owner>/<role>`) in the vault and swaps it in, as
   * `putCredential` does: when the new set does not load, the previous entry is put back.
   */
  putAppEntry(
    owner: string,
    role: AppRole,
    entry: GitHubAppEntry,
  ): { ok: true } | { ok: false; issues: ConfigIssue[] } {
    const vault = this.vault();
    if (vault === 'disabled') return { ok: false, issues: [{ path: '', message: VAULT_DISABLED }] };
    const name = appEntryName(owner, role);
    const before = vault.snapshot(name);
    vault.put(name, serializeAppEntry(entry), { now: this.o.now() });
    const r = this.refreshSecrets();
    if (!r.ok) {
      vault.restore(name, before);
      return { ok: false, issues: 'issues' in r ? r.issues : [] };
    }
    return { ok: true };
  }

  /**
   * Removes the vault copy of a GitHub App entry (`github-app/<owner>/<role>`) and swaps the
   * credentials, as `deleteCredential` does: when the new set does not load, the entry is put back.
   */
  deleteAppEntry(
    owner: string,
    role: AppRole,
  ): { ok: true; deleted: boolean } | { ok: false; issues: ConfigIssue[] } {
    const vault = this.vault();
    if (vault === 'disabled') return { ok: false, issues: [{ path: '', message: VAULT_DISABLED }] };
    const name = appEntryName(owner, role);
    const before = vault.snapshot(name);
    const deleted = vault.delete(name);
    const r = this.refreshSecrets();
    if (!r.ok) {
      vault.restore(name, before);
      return { ok: false, issues: 'issues' in r ? r.issues : [] };
    }
    // The role must still resolve to an entry, its file (issue #611): otherwise the vault entry
    // was its only copy, so it is put back.
    const now = this.appsValue.get(owner)?.[role];
    if (now?.source === 'missing' || this.appFileOnDisk(owner, role) === undefined) {
      vault.restore(name, before);
      this.refreshSecrets();
      return {
        ok: false,
        issues: [
          {
            path: name,
            message: `no file sets ${name}: the vault entry is its only copy, so it stays`,
          },
        ],
      };
    }
    return { ok: true, deleted };
  }

  /**
   * Stores a GitLab zone's `gitlab-pat/<zoneId>/<role>` token in the vault with its test result
   * and swaps it in, as `putCredential` does: when the new set does not load, the previous entry
   * is put back exactly as it was.
   */
  putGitlabPat(
    zoneId: string,
    role: GitLabPatRole,
    value: string,
    test: { result: string; login?: string },
  ): { ok: true; meta: VaultMeta } | { ok: false; issues: ConfigIssue[] } {
    return this.putGitlabEntry(gitlabPatEntryName(zoneId, role), value, test);
  }

  /**
   * Removes a GitLab zone's `gitlab-pat/<zoneId>/<role>` vault entry and swaps the credentials:
   * when the new set does not load, the entry is put back.
   */
  deleteGitlabPat(
    zoneId: string,
    role: GitLabPatRole,
  ): { ok: true; deleted: boolean } | { ok: false; issues: ConfigIssue[] } {
    return this.deleteGitlabEntry(gitlabPatEntryName(zoneId, role));
  }

  /**
   * Stores a GitLab zone's project access token under `gitlab-project-token/<zoneId>/<role>`
   * (issue #1104), as the entries module formats it, with the test result `minted`, and swaps it
   * in as `putGitlabPat` does: when the new set does not load, the previous entry is put back.
   * Refused, writing nothing, for a disabled vault, a zone that is unknown or not a GitLab zone,
   * and a starter zone's reviewer. No refusal holds the token, the zone id or the role.
   */
  putGitlabProjectToken(
    zoneId: string,
    role: GitlabProjectTokenRole,
    token: string,
    info: Omit<GitlabProjectTokenValue, 'token'>,
  ): { ok: true; meta: VaultMeta } | { ok: false; issues: ConfigIssue[] } {
    const refuse = (message: string) => ({ ok: false as const, issues: [{ path: '', message }] });
    if (this.vault() === 'disabled') return refuse(VAULT_DISABLED);
    const zone = this.current().dropZones.find((z) => z.id === zoneId);
    if (!zone || forgeKind(zone) !== 'gitlab') return refuse(GITLAB_PROJECT_TOKEN_NO_ZONE);
    if (role === 'reviewer' && zone.identity === 'starter')
      return refuse(GITLAB_PROJECT_TOKEN_STARTER_REVIEWER);
    const value = formatGitlabProjectTokenValue({ token, ...info });
    return this.putGitlabEntry(gitlabProjectTokenEntryName(zoneId, role), value, {
      result: 'minted',
    });
  }

  /**
   * Removes a GitLab zone's `gitlab-project-token/<zoneId>/<role>` vault entry (issue #1109) and
   * swaps the credentials, as `deleteGitlabPat` does: when the new set does not load, the entry is
   * put back. The role then resolves to its `gitlab-pat` value, or goes missing.
   */
  deleteGitlabProjectToken(
    zoneId: string,
    role: GitlabProjectTokenRole,
  ): { ok: true; deleted: boolean } | { ok: false; issues: ConfigIssue[] } {
    return this.deleteGitlabEntry(gitlabProjectTokenEntryName(zoneId, role));
  }

  /**
   * Stores a GitLab zone's read deploy token `gitlab-pat/<zoneId>/read` (`<username>:<token>`,
   * issue #866) with its test result and swaps it in, as `putGitlabPat` does.
   */
  putGitlabRead(
    zoneId: string,
    value: string,
    test: { result: string },
  ): { ok: true; meta: VaultMeta } | { ok: false; issues: ConfigIssue[] } {
    return this.putGitlabEntry(gitlabReadEntryName(zoneId), value, test);
  }

  /** Removes a GitLab zone's `gitlab-pat/<zoneId>/read` vault entry, as `deleteGitlabPat` does. */
  deleteGitlabRead(
    zoneId: string,
  ): { ok: true; deleted: boolean } | { ok: false; issues: ConfigIssue[] } {
    return this.deleteGitlabEntry(gitlabReadEntryName(zoneId));
  }

  private putGitlabEntry(
    name: string,
    value: string,
    test: { result: string; login?: string },
  ): { ok: true; meta: VaultMeta } | { ok: false; issues: ConfigIssue[] } {
    const vault = this.vault();
    if (vault === 'disabled') return { ok: false, issues: [{ path: '', message: VAULT_DISABLED }] };
    const before = vault.snapshot(name);
    const now = this.o.now();
    const meta = vault.put(name, value, { now });
    vault.recordTest(name, { at: now, ...test });
    const r = this.refreshSecrets();
    if (!r.ok) {
      vault.restore(name, before);
      return { ok: false, issues: 'issues' in r ? r.issues : [] };
    }
    return { ok: true, meta: vault.meta(name) ?? meta };
  }

  private deleteGitlabEntry(
    name: string,
  ): { ok: true; deleted: boolean } | { ok: false; issues: ConfigIssue[] } {
    const vault = this.vault();
    if (vault === 'disabled') return { ok: false, issues: [{ path: '', message: VAULT_DISABLED }] };
    const before = vault.snapshot(name);
    const deleted = vault.delete(name);
    const r = this.refreshSecrets();
    if (!r.ok) {
      vault.restore(name, before);
      return { ok: false, issues: 'issues' in r ? r.issues : [] };
    }
    return { ok: true, deleted };
  }

  /**
   * The path of `github-app/<owner>/<role>`'s file in the secrets directory when it exists and
   * reads as a valid app entry now, on disk (issue #611): not the cached resolution, which changes
   * only on a reload. Undefined otherwise; nothing is logged and no error text leaves.
   */
  appFileOnDisk(owner: string, role: AppRole): string | undefined {
    const secretsDir = this.o.boot.secretsDir;
    if (!secretsDir) return undefined;
    try {
      const r = readAppEntry({ vault: 'disabled', secretsDir }, owner, role);
      return r.source === 'file' ? r.path : undefined;
    } catch {
      return undefined;
    }
  }

  /** Removes a vault entry and swaps the credentials; refused when the vault is off. */
  deleteCredential(
    name: CredentialName,
  ): { ok: true; deleted: boolean } | { ok: false; issues: ConfigIssue[] } {
    const vault = this.vault();
    if (vault === 'disabled') return { ok: false, issues: [{ path: '', message: VAULT_DISABLED }] };
    const before = vault.snapshot(name);
    const deleted = vault.delete(name);
    const r = this.refreshSecrets();
    if (!r.ok) {
      vault.restore(name, before);
      return { ok: false, issues: 'issues' in r ? r.issues : [] };
    }
    return { ok: true, deleted };
  }

  /** A new revision with an old revision's content; history is never deleted. */
  rollback(id: number, meta: OpMeta): ApplyResult {
    const old = getRevision(this.o.db, id);
    if (!old) return refused(`no revision ${id}`, 'id');
    // A revision from before the upgrade's pin keeps a pinned zone on its label (#198).
    return this.apply(pinReadyLabels(old.doc, this.pins).doc, {
      ...meta,
      via: 'rollback',
      note: meta.note ?? `rollback to ${id}`,
    });
  }

  /**
   * File mode: re-reads the file. Invalid → the old config stays and the doctor reports it; valid
   * and changed → a new revision; a changed boot setting is listed as needing a restart. In db
   * mode the file is ignored and this changes nothing.
   */
  reload(): ApplyResult {
    if (this.modeValue === 'db') return unchanged(this.rev);
    let text: string;
    let split: ReturnType<typeof splitConfigFile>;
    try {
      text = readFileSync(this.o.filePath as string, 'utf8');
      split = splitConfigFile(this.o.filePath as string, text);
    } catch (e) {
      this.fileProblem = [{ path: '', message: (e as Error).message }];
      return { ok: false, issues: this.fileProblem };
    }
    const doc = pinReadyLabels(split.editable, this.pins).doc;
    const v = this.validate(doc);
    if ('issues' in v) {
      this.fileProblem = v.issues;
      return { ok: false, issues: v.issues };
    }
    this.fileProblem = undefined;
    this.bootPending = this.bootChanges(split.boot);
    if (hashOf(canonicalJson(doc)) === hashOf(canonicalJson(this.doc))) {
      this.storePending(this.cfg);
      return unchanged(this.rev, [...this.bootPending]);
    }
    const r = this.commit(doc, v, 'file');
    if (r.ok) r.restartNeeded = [...this.bootPending, ...r.restartNeeded];
    return r;
  }

  /** File mode → db mode: the file as it is now becomes a revision `via: 'adopt'`. */
  adopt(meta: OpMeta): ApplyResult {
    if (this.modeValue === 'db') return refused('config is already in the database (db mode)');
    // Before the reload, which may itself record a revision.
    if (tooLong(meta.note)) return noteRefused();
    const r = this.reload();
    if (!r.ok) return r;
    const v = this.validate(this.doc, true);
    if ('issues' in v) return { ok: false, issues: v.issues };
    const done = this.commit(this.doc, v, 'adopt', meta.note, 'db');
    if (done.ok) done.restartNeeded = r.restartNeeded;
    return done;
  }

  /**
   * Db mode → file mode, with the operator token only: refused unless the file's bytes equal
   * `exportJson()`, so nothing in the database is lost on the way.
   */
  toFileMode(meta: OpMeta): ApplyResult {
    if (meta.principal.via !== 'token') return refused(TOKEN_ONLY);
    if (this.modeValue === 'file') return refused('config is already managed by the file');
    if (!this.o.filePath)
      return refused(
        'no config file path is set (JM_CONFIG, or jumpmaster serve <path>): set one and write `ctl config export` to it first',
      );
    if (!this.fileExists())
      return refused(
        `there is no config file at ${this.o.filePath}: write \`ctl config export\` to it first`,
      );
    const text = readFileSync(this.o.filePath, 'utf8');
    if (hashOf(text) !== hashOf(this.exportJson()))
      return refused(
        'the file differs from the current config: write `ctl config export` to it first',
      );
    const v = this.validate(this.doc, true);
    if ('issues' in v) return { ok: false, issues: v.issues };
    return this.commit(this.doc, v, 'ctl', 'to file mode', 'file');
  }

  /** The editable document plus the boot settings, without secrets, as byte-stable JSON. */
  exportJson(): string {
    return canonicalJson(this.exportDoc());
  }

  revisions(limit: number): RevisionView[] {
    const { db } = this.o;
    const list = listRevisions(db, limit);
    // Parents in one query: most are in the list itself, the oldest one's usually is not.
    const parents = new Map(list.map((r) => [r.id, r.doc]));
    const missing = list.flatMap((r) =>
      r.parentId !== null && !parents.has(r.parentId) ? [r.parentId] : [],
    );
    for (const p of getRevisions(db, missing)) parents.set(p.id, p.doc);
    const readds = auditedReadds(
      db,
      list.map((r) => r.id),
    );
    const zoneIds = (doc: Record<string, unknown>): string[] =>
      (Array.isArray(doc.dropZones) ? (doc.dropZones as { id?: unknown }[]) : []).map((z) =>
        String(z.id),
      );
    const here = new Set(zoneIds(this.doc));
    return list.map((r) => {
      const parent = r.parentId === null ? undefined : parents.get(r.parentId);
      let guarded: string[] = [];
      try {
        guarded = [...new Set(classify(parent ?? {}, r.doc).guarded.map((g) => g.path))];
      } catch {
        // A document an older schema accepted and this one cannot read: no marks; the changes stay.
      }
      return {
        id: r.id,
        parentId: r.parentId,
        createdAt: r.createdAt,
        via: r.via,
        note: r.note,
        changes: diff(parent ?? {}, r.doc),
        guarded,
        readds: readds.get(r.id) ?? [],
        // A rollback re-adds what it restores (zoneRules): the ids not here now that have a past.
        revertReadds: zoneIds(r.doc).filter((id) => !here.has(id) && zoneHasHistory(db, id)),
      };
    });
  }

  // -------------------------------------------------------------------------------------------

  private notify(changes: Change[]): void {
    for (const fn of this.subscribers) {
      try {
        fn(this.cfg, this.rev, changes);
      } catch (e) {
        this.o.log?.(`config subscriber failed: ${(e as Error).message}`);
      }
    }
  }

  private exportDoc(): Record<string, unknown> {
    const { listen, dataDir } = this.o.boot;
    return {
      ...this.doc,
      listen: {
        host: listen.host,
        port: listen.port,
        allowedHosts: listen.allowedHosts,
        ...(listen.tlsTerminated ? { tlsTerminated: true } : {}),
      },
      dataDir,
    };
  }

  private fileExists(): boolean {
    return this.o.filePath !== undefined && existsSync(this.o.filePath);
  }

  private readFileDoc(): Record<string, unknown> {
    const path = this.o.filePath as string;
    return splitConfigFile(path, readFileSync(path, 'utf8')).editable;
  }

  private storedCurrent() {
    const id = getSetting(this.o.db, 'config.current');
    return typeof id === 'number' ? getRevision(this.o.db, id) : undefined;
  }

  /**
   * `strict` (every write from the UI, ctl, an import or an adopt) refuses keys the schema does
   * not know. The file as file mode reads it, and a stored revision at start, are read as M4 read
   * the file: unknown keys ignored.
   */
  private validate(doc: unknown, strict = false): Valid | { issues: ConfigIssue[] } {
    const parsed = parseEditable(doc, {
      ...(this.o.imageLockPath ? { imageLockPath: this.o.imageLockPath } : {}),
      devImages: this.o.env.JM_DEV_IMAGES === '1',
      strict,
    });
    if (!parsed.ok) return { issues: parsed.issues };
    // No credential rule here (they are dispatch refusals: vault/problems.ts). Only a secret that
    // cannot be read at all (a file's mode, a variable set both ways) stops the change.
    try {
      const zones = parsed.config.dropZones;
      let resolved: Resolved;
      let apps: ResolvedApps = new Map();
      let gitlabPats: ResolvedGitlabPats = new Map();
      let secrets: Config['secrets'];
      if (this.o.secretsFor) {
        secrets = this.o.secretsFor(zones);
        resolved = resolvedFromSecrets(secrets, zones);
      } else {
        const preferVault = this.preferVault();
        resolved = resolveCredentials(this.o.env, this.o.boot.secretsDir, this.vault(), {
          gateSecrets: gateSecretsOf(zones),
          preferVault,
          warn: (m) => this.warnOnce(m),
        });
        apps = resolveAppEntries(zones, {
          vault: this.vault(),
          ...(this.o.boot.secretsDir ? { secretsDir: this.o.boot.secretsDir } : {}),
          preferVault,
          ...(this.o.scrubSet ? { scrubSet: this.o.scrubSet } : {}),
        });
        gitlabPats = resolveGitlabPatEntries(zones, {
          vault: this.vault(),
          ...(this.o.scrubSet ? { scrubSet: this.o.scrubSet } : {}),
        });
        secrets = assembleSecrets(resolved, loadMachineSecrets(this.o.env, resolved), zones);
      }
      return {
        editable: parsed.config,
        resolved,
        apps,
        gitlabPats,
        secrets,
        ...(parsed.warnings ? { warnings: parsed.warnings } : {}),
      };
    } catch (e) {
      return { issues: [{ path: '', message: (e as Error).message }] };
    }
  }

  private warnOnce(msg: string): void {
    if (this.warned.has(msg)) return;
    this.warned.add(msg);
    this.o.log?.(`warning: ${msg}`);
  }

  private load(doc: Record<string, unknown>, v: Valid): void {
    const id = getSetting(this.o.db, 'config.current');
    this.rev = typeof id === 'number' ? id : 0;
    this.doc = doc;
    this.warnings = v.warnings;
    for (const w of v.warnings ?? []) this.o.log?.(`config: ${w}`);
    const { listen, dataDir } = this.o.boot;
    // A replaced value stays in the scrub lists: a running drop and a log line may still carry it.
    if (this.cfg) {
      const now = new Set(secretList(v.secrets));
      for (const old of secretList(this.cfg.secrets))
        if (!now.has(old)) this.retiredValues.add(old);
      while (this.retiredValues.size > MAX_RETIRED) {
        this.retiredValues.delete(this.retiredValues.values().next().value as string);
        this.o.log?.(
          `warning: a replaced secret left the redaction list (it keeps the latest ${MAX_RETIRED}); restart the server once the drops that carried it are done`,
        );
      }
    }
    this.resolvedValue = v.resolved;
    this.appsValue = v.apps;
    this.gitlabPatsValue = v.gitlabPats;
    const signature = appEntryFingerprints(v.apps).join('\n');
    const appsChanged = this.cfg !== undefined && signature !== this.appsSignature;
    this.appsSignature = signature;
    const server = this.serverOf(v.editable);
    const { server: _stored, ...editable } = v.editable;
    this.cfg = { listen, dataDir, ...editable, ...(server ? { server } : {}), secrets: v.secrets };
    if (appsChanged)
      for (const fn of this.appsListeners) {
        try {
          fn();
        } catch (e) {
          this.o.log?.(`app entry listener failed: ${(e as Error).message}`);
        }
      }
  }

  /**
   * The `server` section that runs: in file mode `JM_PUBLIC_URL` wins over the file's (issue #139);
   * an invalid value is said once and left out. Db mode runs the stored document's.
   */
  private serverOf(editable: EditableConfig): Config['server'] {
    if (this.modeValue !== 'file') return editable.server;
    try {
      return fileModeServer(editable.server, this.o.env);
    } catch (e) {
      this.warnOnce(`${(e as Error).message}; the address for other machines is left unset`);
      return editable.server;
    }
  }

  /** Restart-only paths whose new value differs from the one this process runs with. */
  private pending(c: EditableConfig): string[] {
    if (!this.running) return [...this.bootPending];
    const was = restartValues(this.running);
    const now = restartValues(c);
    return [...this.bootPending, ...RESTART_PATHS.filter((p) => was[p] !== now[p])];
  }

  private storePending(c: EditableConfig): void {
    const list = this.pending(c);
    if (list.length > 0) setSetting(this.o.db, 'config.restart_pending', list, this.o.now());
    else deleteSetting(this.o.db, 'config.restart_pending');
  }

  private bootChanges(file: Pick<Config, 'listen' | 'dataDir'>): string[] {
    const run = this.o.boot;
    const out: string[] = [];
    const listen = {
      host: file.listen.host,
      port: file.listen.port,
      allowedHosts: file.listen.allowedHosts,
      tlsTerminated: run.listen.tlsTerminated || file.listen.tlsTerminated === true,
    };
    const running = {
      host: run.listen.host,
      port: run.listen.port,
      allowedHosts: run.listen.allowedHosts,
      tlsTerminated: run.listen.tlsTerminated,
    };
    if (run.source.listen !== 'file' || canonicalJson(listen) !== canonicalJson(running))
      out.push('listen');
    if (run.source.dataDir !== 'file' || file.dataDir !== run.dataDir) out.push('dataDir');
    return out;
  }

  /**
   * One transaction: the revision row, the current pointer, the new zones' mode rows, the
   * restart marker and (for a mode switch) the mode. Then the in-memory swap, then subscribers.
   */
  private commit(
    doc: Record<string, unknown>,
    v: Valid,
    via: RevisionVia,
    note?: string,
    mode?: ConfigMode,
    /** Zones this revision removes: their mode rows go with it (their history stays). */
    removed: string[] = [],
    /** Zones re-added with their history: they come back paused, never dispatching at once. */
    readds: string[] = [],
  ): ApplyResult {
    // Every path checks the note first; this keeps a long one a refusal, never a storage error.
    if (tooLong(note)) return noteRefused();
    const { db } = this.o;
    const now = this.o.now();
    const before = this.cfg.dropZones.map((z) => z.id);
    const was = restartValues(this.cfg);
    const id = db.transaction(() => {
      const rid = insertRevision(
        db,
        { parentId: this.rev || null, doc, via, ...(note !== undefined ? { note } : {}) },
        now,
      );
      setSetting(db, 'config.current', rid, now);
      for (const zone of v.editable.dropZones)
        if (!before.includes(zone.id)) ensureZoneMode(db, zone.id, zone.mode, now);
      // A re-added zone is paused whatever row it left behind: a file-mode removal (or an M4
      // hand edit) keeps a stale row, which ensureZoneMode would leave as it is.
      for (const id of readds) setZoneMode(db, id, 'paused', now);
      for (const id of removed) deleteZoneControls(db, id);
      this.storePending(v.editable);
      if (mode) setSetting(db, 'config.mode', mode, now);
      return rid;
    })();
    const changes = diff(this.doc, doc);
    if (mode) this.modeValue = mode;
    this.load(doc, v);
    const after = restartValues(v.editable);
    const restartNeeded = RESTART_PATHS.filter((p) => was[p] !== after[p]);
    this.notify(changes);
    return { ok: true, revision: id, changed: changes.map((c) => c.path), restartNeeded };
  }
}

/** The zone ids pinned at the upgrade (#198), or undefined when the pin has not run. */
function storedPins(db: Db): string[] | undefined {
  const v = getSetting(db, 'config.ready_label_pins');
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : undefined;
}

const zoneIdsOf = (doc: Record<string, unknown>): string[] =>
  (Array.isArray(doc.dropZones) ? (doc.dropZones as { id?: unknown }[]) : []).flatMap((z) =>
    typeof z?.id === 'string' ? [z.id] : [],
  );

/** `putGitlabProjectToken`'s refusals: fixed words, never the zone id or the role. */
export const GITLAB_PROJECT_TOKEN_NO_ZONE = 'no GitLab project has this id';
export const GITLAB_PROJECT_TOKEN_STARTER_REVIEWER = 'a starter project has no reviewer token';
export const VAULT_DISABLED =
  'the vault is off: turn it on under System, Credentials (or set JM_VAULT_KEY_FILE, a 32-byte key file under ./secrets), or write the credential to its file under secrets/';

/** How a start's errors name the key file Settings wrote (no variable names it). */
const SETTINGS_KEY_LABEL = 'the vault key file turned on in Settings';

/**
 * The vault at start: the key file `JM_VAULT_KEY_FILE` names, which wins, else the one Settings
 * wrote and recorded (`vault.key_file`), else none (`openVault`'s rules for an empty vault).
 */
export function startVault(env: NodeJS.ProcessEnv, db: Db, dataDir?: string): Vault | 'disabled' {
  if (env.JM_VAULT_KEY_FILE) return openVault(env.JM_VAULT_KEY_FILE, db, dataDir);
  const stored = getSetting(db, 'vault.key_file');
  return typeof stored === 'string'
    ? openVault(stored, db, dataDir, SETTINGS_KEY_LABEL)
    : openVault(undefined, db, dataDir);
}

/** The test seam's secrets as resolved credentials (source `env`). */
function resolvedFromSecrets(
  s: Config['secrets'],
  zones: readonly { id: string; gateSecrets: string[] }[],
): Resolved {
  const one = (value: string | undefined, path: string): ResolvedCredential =>
    value
      ? { value, source: 'env', path, fingerprint: fingerprintOf(value) }
      : { source: 'missing' };
  const out = {
    claudeToken: one(s.claudeToken, 'JM_CLAUDE_TOKEN'),
    githubAuthorToken: one(s.githubAuthorToken, 'JM_GITHUB_AUTHOR_TOKEN'),
    githubReviewerToken: one(s.githubReviewerToken, 'JM_GITHUB_REVIEWER_TOKEN'),
    githubReadToken: one(s.githubReadToken, 'JM_GITHUB_READ_TOKEN'),
  } as Resolved;
  for (const z of zones)
    for (const name of z.gateSecrets) {
      const v =
        s.zoneSecrets && Object.hasOwn(s.zoneSecrets, z.id)
          ? s.zoneSecrets[z.id]?.[name]
          : undefined;
      Object.defineProperty(out, `zone:${z.id}:${name}`, { value: one(v, name), enumerable: true });
    }
  return out;
}
