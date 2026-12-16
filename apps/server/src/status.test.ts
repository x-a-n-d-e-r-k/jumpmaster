import { describe, expect, test, vi } from 'vitest';
import { raiseBriefing } from './briefings.js';
import type { Config } from './config.js';
import { openDb } from './db/open.js';
import {
  type Drop,
  insertStick,
  type OutboxRow,
  setCheckRestartState,
  setUsageState,
  setWorkItemState,
  setZoneMode,
  stampStick,
  startCheckRestart,
  upsertDropZone,
  upsertPullRequest,
  upsertWorkItem,
  type WorkItem,
} from './db/repo.js';
import type { DoctorCheck } from './doctor/checks.js';
import {
  credentialKey,
  noteHeaders,
  noteLimited,
  resetBudgets,
  STALE_BUDGET_MS,
} from './forge/github-budget.js';
import {
  cannotRunText,
  GITHUB_BUDGET_LOW_PERCENT,
  githubBudgetText,
  goneStickLines,
  lastPassAt,
  projectFails,
  recordPass,
  type Status,
  type StatusInput,
  type StatusZone,
  statusInputOf,
  statusOf,
  type UsageFacts,
} from './status.js';
import { crewOn } from './test/crew.js';
import type { FakeIssue } from './test/fakes.js';
import { makeZone, usageCfg } from './test/fixtures.js';
import { harness } from './test/flowHarness.js';
import { plus, t0, tmpDbFile } from './test/helpers.js';
import { renderHome } from './ui/pages.js';
import type { CredentialProblem } from './vault/problems.js';

const NOW = plus(t0, 60 * 60_000);
const MIN = 60_000;

const item = (o: Partial<WorkItem> = {}): WorkItem => ({
  id: 1,
  dropZoneId: 'main',
  issueNumber: 7,
  title: 'Add sum',
  body: 'b',
  author: 'a',
  priority: 0,
  isFix: false,
  issueCreatedAt: t0.toISOString(),
  state: 'ready',
  reason: null,
  prNumber: null,
  retryLabelSeen: false,
  waitingSince: null,
  blockedBy: [],
  ...o,
});

const drop = (o: Partial<Drop> = {}): Drop => ({
  id: 'd1',
  dropZoneId: 'main',
  workItemId: 1,
  role: 'implement',
  state: 'running',
  stickId: 's1',
  epoch: 1,
  leaseExpiresAt: null,
  promptVersion: null,
  image: null,
  resultJson: null,
  createdAt: t0.toISOString(),
  startedAt: plus(NOW, -12 * MIN).toISOString(),
  finishedAt: null,
  fingerprint: null,
  prNumber: null,
  headSha: null,
  inputJson: null,
  chargedKey: null,
  requestedModel: null,
  servedModel: null,
  ...o,
});

const fail = (id: string): DoctorCheck => ({ id, zoneId: null, status: 'fail', summary: id });
const problem = (o: Partial<CredentialProblem> = {}): CredentialProblem => ({
  zoneId: 'main',
  kind: 'missing',
  credential: 'claudeToken',
  message: 'no Claude token is set: enter it under System, Credentials',
  ...o,
});
const outbox = (o: Partial<OutboxRow> = {}): OutboxRow => ({
  id: 'o1',
  opKey: 'k',
  kind: 'merge',
  workItemId: 1,
  zoneId: 'main',
  payloadJson: '{}',
  state: 'unknown',
  resultJson: null,
  error: null,
  createdAt: t0.toISOString(),
  updatedAt: t0.toISOString(),
  resends: 0,
  cleanReads: 0,
  cleanReadAt: null,
  ...o,
});

const zone = (o: Partial<StatusZone> = {}): StatusZone => ({
  id: 'main',
  mode: 'active',
  items: [],
  drops: [],
  parked: 0,
  credentialProblems: [],
  repo: 'octo/demo',
  ciDeadlineMinutes: 45,
  gateCount: 3,
  ...o,
});

/** A healthy, idle install: a live stick with a free slot, one active zone, nothing to do. */
const base = (o: Partial<StatusInput> = {}): StatusInput => ({
  setupActive: false,
  killed: false,
  sticks: { live: 1, slots: 1, busy: 0 },
  doctor: { fails: [] },
  lastPassAt: plus(NOW, -MIN).toISOString(),
  openBriefings: 0,
  zones: [zone()],
  outboxRetrying: [],
  restartPending: false,
  ...o,
});

const STOP_AT = plus(NOW, -10 * MIN).toISOString();
const RESET_AT = plus(NOW, 4 * 60 * MIN).toISOString();
const stopped: UsageFacts = {
  gate: 'stopped',
  overageDropId: 'cd9',
  overageStoppedAt: STOP_AT,
  overageUntil: RESET_AT,
};

/**
 * Every state at once, highest first: removing the top condition each time must surface the next
 * headline. Each row: what to remove, then the expected headline, waitingOn and action href.
 */
function everything(): StatusInput {
  return base({
    setupActive: true,
    killed: true,
    killedSince: plus(NOW, -5 * MIN).toISOString(),
    usage: stopped,
    usagePausedUntil: plus(NOW, 30 * MIN).toISOString(),
    sticks: { live: 0, slots: 0, busy: 0 },
    doctor: { fails: [fail('forge.labels'), fail('stick.seen')], finishedAt: NOW.toISOString() },
    lastPassAt: plus(NOW, -MIN).toISOString(),
    openBriefings: 2,
    outboxRetrying: [outbox()],
    zones: [
      zone({
        items: [
          item({ id: 1, issueNumber: 7, state: 'in_flight' }),
          item({ id: 2, issueNumber: 8, state: 'pr_open', prNumber: 12 }),
          item({
            id: 3,
            issueNumber: 9,
            state: 'parked',
            reason: 'CODEOWNERS does not cover GOAL.md',
          }),
          item({ id: 4, issueNumber: 10, state: 'in_flight' }),
          item({ id: 5, issueNumber: 11, state: 'ready' }),
        ],
        drops: [drop(), drop({ id: 'q1', workItemId: 4, state: 'queued', startedAt: null })],
        parked: 1,
        prs: [{ workItemId: 2, number: 12, headFirstSeenAt: plus(NOW, -20 * MIN).toISOString() }],
        gateEvents: { d1: 1 },
      }),
      // The credential problem is another zone's: a zone parked for one has no held work.
      zone({ id: 'docs', credentialProblems: [problem({ zoneId: 'docs' })] }),
    ],
  });
}

type Step = [string, (i: StatusInput) => void, string, string, string | undefined];
const z0 = (i: StatusInput) => i.zones[0] as StatusZone;

const STEPS: Step[] = [
  ['setup', (i) => void (i.setupActive = false), 'Finish setup', 'setup', '/setup'],
  [
    'killed',
    (i) => void (i.killed = false),
    `Stopped by the kill switch since ${plus(NOW, -5 * MIN).toISOString()}`,
    'you',
    '/',
  ],
  [
    'credits stop',
    (i) => void (i.usage = { gate: 'finishing_only' }),
    `Stopped: drop cd9 ran on usage credits at ${STOP_AT}; nothing new runs until you rule on the credits briefing or the window resets at ${RESET_AT}`,
    'you',
    '/#waiting-on-you',
  ],
  [
    'usage pause',
    (i) => void delete i.usagePausedUntil,
    `Paused by Claude's usage limit until ${plus(NOW, 30 * MIN).toISOString()}`,
    'claude',
    '/',
  ],
  [
    'stick',
    (i) => void (i.sticks = { live: 1, slots: 1, busy: 1 }),
    "No runner: the stick hasn't checked in",
    'stick',
    '/#sticks',
  ],
  [
    'running',
    (i) => void z0(i).drops.shift(),
    'Working: implement #7 in main, 12m 0s, gate 1 of 3',
    'nothing',
    '/drops/d1',
  ],
  [
    'ci',
    (i) => void delete z0(i).prs,
    'Waiting on CI for PR #12 (20 of 45 min)',
    'ci',
    'https://github.com/octo/demo/pull/12',
  ],
  [
    'held',
    (i) => {
      // The gate opens, and the zone is paused: the states below it read a paused zone.
      i.usage = { gate: 'open' };
      z0(i).mode = 'paused';
      (i.zones[1] as StatusZone).mode = 'paused';
    },
    "Held by Claude's usage throttle: 2 issues wait; only finishing work starts",
    'claude',
    '/',
  ],
  [
    'credentials',
    (i) => void ((i.zones[1] as StatusZone).credentialProblems = []),
    'Blocked: docs needs claudeToken: no Claude token is set: enter it under System, Credentials',
    'credentials',
    '/system/credentials',
  ],
  [
    'doctor',
    (i) => void (i.doctor = { fails: [] }),
    '2 doctor fails, first forge.labels',
    'doctor',
    '/system',
  ],
  [
    'briefings',
    (i) => void (i.openBriefings = 0),
    'Waiting on you: 2 briefings',
    'you',
    '/#waiting-on-you',
  ],
  [
    'paused',
    (i) => void (z0(i).mode = 'active'),
    'Paused by you: main (paused), docs (paused)',
    'you',
    '/projects',
  ],
  [
    'outbox',
    (i) => void (i.outboxRetrying = []),
    'Retrying a GitHub call: merge in main',
    'forge',
    '/',
  ],
  [
    'parked',
    (i) => void (z0(i).parked = 0),
    '1 parked: CODEOWNERS does not cover GOAL.md',
    'you',
    '/',
  ],
  [
    'queued',
    (i) => void (z0(i).drops = []),
    'Queued: 1 issue; every slot is busy',
    'stick',
    undefined,
  ],
  [
    'ready, waiting for the pass',
    (i) => void (z0(i).items = z0(i).items.filter((it) => it.state !== 'ready')),
    '1 ready issue waits for the next pass',
    'nothing',
    undefined,
  ],
  [
    'idle',
    () => {},
    'Idle: no ready issues. Label one drop-ready or file a new issue',
    'you',
    '/projects/main/issues/new',
  ],
];

describe('statusOf', () => {
  test('no next step or list line points at a /zones page path (#631)', () => {
    const input = everything();
    const hrefs: string[] = [];
    for (const [, remove] of STEPS) {
      const s = statusOf(input, NOW);
      hrefs.push(s.action?.href ?? '', ...(s.also ?? []).map((a) => a.href ?? ''));
      remove(input);
    }
    hrefs.push(statusOf({ ...base(), zones: [] }, NOW).action?.href ?? '');
    expect(hrefs.filter((h) => h.startsWith('/zones'))).toEqual([]);
    expect(hrefs).toContain('/projects');
    expect(hrefs).toContain('/projects/main/issues/new');
  });

  test('the paused next step says Projects, not zones, when the projects page is registered (#664)', () => {
    const s = statusOf(
      base({
        zones: [zone({ mode: 'paused' })],
        pages: { zones: true, settings: true, credentials: true },
      }),
      NOW,
    );
    expect(s.action?.href).toBe('/projects');
    expect(s.action?.label).toContain('Projects');
    expect(s.action?.label).not.toContain('zones');
  });

  test('statusOf returns one headline per state, in priority order, over the fixture table', () => {
    const input = everything();
    const seen: [string, string, string, string | undefined][] = [];
    for (const [name, remove] of STEPS) {
      const s = statusOf(input, NOW);
      seen.push([name, s.headline, s.waitingOn, s.action?.href]);
      remove(input);
    }
    expect(seen).toEqual(STEPS.map(([name, , h, w, href]) => [name, h, w, href]));
  });

  test('running work outranks a doctor fail older than the last pass and a credential problem in another zone, which move to the list of other blockers', () => {
    const s = statusOf(
      base({
        doctor: { fails: [fail('forge.labels')], finishedAt: plus(NOW, -10 * MIN).toISOString() },
        lastPassAt: plus(NOW, -MIN).toISOString(),
        restartPending: true,
        zones: [
          zone({ items: [item({ state: 'in_flight' })], drops: [drop()], gateEvents: {} }),
          zone({ id: 'docs', credentialProblems: [problem({ zoneId: 'docs' })] }),
        ],
      }),
      NOW,
    );
    expect(s.headline).toBe('Working: implement #7 in main, 12m 0s, gate 0 of 3');
    // The elapsed time changes with the clock alone, so the Floor's live script ignores it.
    expect(s.volatile).toBe('12m 0s');
    expect(s.since).toBe(plus(NOW, -12 * MIN).toISOString());
    // The detail explains the headline only; every other cause is a short item with its fix.
    expect(s.detail).toBe('');
    expect(s.also).toEqual([
      { text: 'docs: no Claude token', href: '/system/credentials' },
      { text: '1 doctor fail (forge.labels), from a run before the last pass', href: '/system' },
      { text: 'a setting takes effect at the next restart' },
    ]);
    // An older doctor fail alone never takes the headline.
    const idle = statusOf(
      base({
        doctor: { fails: [fail('forge.labels')], finishedAt: plus(NOW, -10 * MIN).toISOString() },
      }),
      NOW,
    );
    expect(idle.headline).toMatch(/^Idle/);
    expect(idle.also?.map((a) => a.text)).toEqual([
      '1 doctor fail (forge.labels), from a run before the last pass',
    ]);
  });

  test('a credential problem takes the headline only when no zone is working, naming the zone and the credential', () => {
    const blocked = statusOf(
      base({
        zones: [
          zone({
            credentialProblems: [
              problem({ credential: 'githubAuthorToken', message: 'no author token' }),
              problem({
                credential: 'githubReviewerToken',
                kind: 'same',
                message: 'same as author',
              }),
            ],
          }),
        ],
      }),
      NOW,
    );
    expect(blocked.headline).toBe('Blocked: main needs githubAuthorToken: no author token');
    expect(blocked.waitingOn).toBe('credentials');
    expect(blocked.action).toEqual({
      label: 'Open System, Credentials',
      href: '/system/credentials',
    });
    // The other problem is listed, in the short form; the headline's own is not repeated.
    expect(blocked.also).toEqual([
      { text: 'main: the reviewer token is the same as another', href: '/system/credentials' },
    ]);
    // Before the Credentials tab exists, the wizard step that sets it.
    const early = statusOf(
      base({
        zones: [zone({ credentialProblems: [problem()] })],
        pages: { zones: false, settings: false, credentials: false },
      }),
      NOW,
    );
    expect(early.action?.href).toBe('/setup/claude');
    const working = statusOf(
      base({
        zones: [
          zone({ id: 'docs', credentialProblems: [problem({ zoneId: 'docs' })] }),
          zone({ items: [item({ state: 'in_flight' })], drops: [drop()] }),
        ],
      }),
      NOW,
    );
    expect(working.headline).toMatch(/^Working: implement #7 in main/);
  });

  test('pausing a zone with work still running says it is draining, and a queued doctor drop says why it waits', () => {
    const draining = statusOf(
      base({
        zones: [
          zone({
            mode: 'observe',
            drops: [drop({ state: 'queued', startedAt: null })],
            items: [item({ state: 'in_flight' })],
          }),
        ],
      }),
      NOW,
    );
    expect(draining.headline).toBe('Paused by you: main (observe)');
    expect(draining.detail).toContain('main is still draining 1 drop');
    const doctorQueued = statusOf(
      base({
        zones: [
          zone({
            drops: [drop({ role: 'doctor', workItemId: null, state: 'queued', startedAt: null })],
            doctorWait: 'waiting for a free stick slot',
          }),
        ],
      }),
      NOW,
    );
    // A doctor drop is not an issue (M7), and a free slot is not "busy".
    expect(doctorQueued.headline).toBe('Queued: 1 drop; it starts when a stick next asks for work');
    expect(doctorQueued.detail).toContain(
      'The doctor drop in main: waiting for a free stick slot.',
    );
  });

  test("the idle headline names the zone's own ready label (#198)", () => {
    const s = statusOf(base({ zones: [zone({ items: [], readyLabel: 'go' })] }), NOW);
    expect(s.headline).toBe('Idle: no ready issues. Label one go or file a new issue');
  });

  test('the status names zones, issues and PRs and never a token', () => {
    const token = 'github_pat_' + 'STATUSNEVERSHOWN0123456789';
    const s = statusOf(everything(), NOW);
    expect(JSON.stringify(s)).not.toContain(token);
    // Text is plain: the page escapes it.
    const odd = statusOf(
      base({ zones: [zone({ parked: 1, items: [item({ state: 'parked', reason: 'r <x>' })] })] }),
      NOW,
    );
    expect(odd.headline).toBe('1 parked: r <x>');
  });
});

describe('a merge reservation (#287)', () => {
  test('a reserved-out PR says which issue it waits to merge after', () => {
    const s = statusOf(
      base({
        zones: [
          zone({
            items: [
              item({
                id: 2,
                issueNumber: 263,
                state: 'pr_open',
                prNumber: 12,
                reason: 'waiting to merge after #257',
              }),
            ],
            prs: [
              { workItemId: 2, number: 12, headFirstSeenAt: plus(NOW, -20 * MIN).toISOString() },
            ],
          }),
        ],
      }),
      NOW,
    );
    expect(s.headline).toBe('PR #12 is waiting to merge after #257');
    expect(s.waitingOn).toBe('ci');
    expect(s.action?.href).toBe('https://github.com/octo/demo/pull/12');
  });

  test('after a restart of its checks, the minutes count from the reopen (#1082)', () => {
    const s = statusOf(
      base({
        zones: [
          zone({
            items: [item({ id: 1, issueNumber: 257, state: 'pr_open', prNumber: 11 })],
            prs: [
              {
                workItemId: 1,
                number: 11,
                headFirstSeenAt: plus(NOW, -50 * MIN).toISOString(),
                checksRestartedAt: plus(NOW, -12 * MIN).toISOString(),
              },
            ],
          }),
        ],
      }),
      NOW,
    );
    expect(s.headline).toBe('Waiting on CI for PR #11 (12 of 45 min)');
    expect(s.since).toBe(plus(NOW, -12 * MIN).toISOString());
  });

  test('the status read from the database carries the reopen of a restarted head (#1082)', () => {
    const db = openDb(tmpDbFile());
    upsertDropZone(db, { id: 'main', repo: 'octo/demo', defaultBranch: 'main', configJson: '{}' });
    const it = upsertWorkItem(db, {
      dropZoneId: 'main',
      issueNumber: 3,
      title: 't',
      body: 'b',
      author: 'a',
      priority: 0,
      isFix: false,
      issueCreatedAt: t0.toISOString(),
    });
    setWorkItemState(db, it.id, 'pr_open');
    upsertPullRequest(
      db,
      { workItemId: it.id, number: 4, headRef: 'agent/issue-3', headSha: 'h', state: 'open' },
      t0,
    );
    const pages = { zones: true, settings: true, credentials: true };
    const config = { dropZones: [makeZone({})], usage: usageCfg, secrets: {} } as unknown as Config;
    const prs = () => statusInputOf({ db, config, now: NOW, pages }).zones[0]?.prs;
    expect(prs()).toEqual([{ workItemId: it.id, number: 4, headFirstSeenAt: t0.toISOString() }]);
    const reopened = plus(t0, 7 * MIN);
    startCheckRestart(db, it.id, 'h', plus(t0, 6 * MIN));
    // Still closing: no reopen to count from.
    expect(prs()?.[0]).not.toHaveProperty('checksRestartedAt');
    setCheckRestartState(db, it.id, 'h', 'reopened', reopened);
    expect(prs()?.[0]).toMatchObject({ checksRestartedAt: reopened.toISOString() });
    const at = plus(t0, 20 * MIN);
    const read = statusInputOf({ db, config, now: at, pages }).zones[0]?.prs;
    const shown = statusOf(
      base({
        zones: [
          zone({
            items: [item({ id: it.id, issueNumber: 3, state: 'pr_open', prNumber: 4 })],
            ...(read ? { prs: read } : {}),
          }),
        ],
      }),
      at,
    );
    expect(shown.headline).toBe('Waiting on CI for PR #4 (13 of 45 min)');
  });

  test('behind a holder waiting on CI, the reserved-out PR is listed with whose merge it waits for', () => {
    const s = statusOf(
      base({
        zones: [
          zone({
            items: [
              item({ id: 1, issueNumber: 257, state: 'pr_open', prNumber: 11 }),
              item({
                id: 2,
                issueNumber: 263,
                state: 'pr_open',
                prNumber: 12,
                reason: 'waiting to merge after #257',
              }),
            ],
            prs: [
              { workItemId: 1, number: 11, headFirstSeenAt: plus(NOW, -20 * MIN).toISOString() },
              { workItemId: 2, number: 12, headFirstSeenAt: plus(NOW, -10 * MIN).toISOString() },
            ],
          }),
        ],
      }),
      NOW,
    );
    expect(s.headline).toBe('Waiting on CI for PR #11 (20 of 45 min)');
    expect(s.volatile).toBe('(20 of 45 min)');
    expect(s.also).toEqual([
      {
        text: 'PR #12 is waiting to merge after #257',
        href: 'https://github.com/octo/demo/pull/12',
      },
    ]);
  });
});

describe('usage holds (round 2, I1 and I2)', () => {
  const ready = () => [item({ id: 5, issueNumber: 11, state: 'ready' })];

  test('the credits stop has its own headline after the kill switch, with the two rulings in the detail', () => {
    const s = statusOf(
      base({ usage: stopped, openBriefings: 1, zones: [zone({ items: ready() })] }),
      NOW,
    );
    expect(s.headline).toBe(
      `Stopped: drop cd9 ran on usage credits at ${STOP_AT}; nothing new runs until you rule on the credits briefing or the window resets at ${RESET_AT}`,
    );
    expect(s.waitingOn).toBe('you');
    expect(s.since).toBe(STOP_AT);
    expect(s.action).toEqual({ label: 'Rule on it', href: '/#waiting-on-you' });
    expect(s.detail).toContain('Run on credits now');
    expect(s.detail).toContain('Noted');
    expect(s.detail).toContain('reviews included');
    // Above a usage pause too; below the kill switch.
    expect(statusOf(base({ usage: stopped, usagePausedUntil: RESET_AT }), NOW).headline).toMatch(
      /^Stopped: drop cd9/,
    );
    expect(statusOf(base({ usage: stopped, killed: true }), NOW).headline).toMatch(
      /^Stopped by the kill switch/,
    );
  });

  test('the throttle holds ready work: the line names it instead of Idle', () => {
    const s = statusOf(
      base({ usage: { gate: 'finishing_only' }, zones: [zone({ items: ready() })] }),
      NOW,
    );
    expect(s.headline).toBe(
      "Held by Claude's usage throttle: 1 issue waits; only finishing work starts",
    );
    expect(s.waitingOn).toBe('claude');
    // Nothing ready or queued: the throttle holds nothing, so the line is Idle.
    expect(statusOf(base({ usage: { gate: 'finishing_only' } }), NOW).headline).toMatch(/^Idle/);
  });

  test("the throttle-held headline's detail carries the reason (#753)", () => {
    const reason = '7-day usage at 93% is at or above the 90% throttle';
    const s = statusOf(
      base({ usage: { gate: 'finishing_only', reason }, zones: [zone({ items: ready() })] }),
      NOW,
    );
    expect(s.headline).toMatch(/^Held by Claude's usage throttle/);
    expect(s.detail).toBe(
      '7-day usage at 93% is at or above the 90% throttle: reviews, heals and merges go on; new work starts once usage falls back.',
    );
  });

  test('a probe after a pause or a credits stop says one drop runs until the limit shows clear', () => {
    const s = statusOf(
      base({
        usage: { gate: 'probe', overageProbeSince: STOP_AT },
        zones: [zone({ items: ready() })],
      }),
      NOW,
    );
    expect(s.headline).toBe(
      'Probing the usage limit: one drop runs until it shows the limit cleared; 1 issue waits',
    );
    expect(s.detail).toContain(`The credits stop ended at ${STOP_AT}`);
    expect(s.waitingOn).toBe('claude');
  });

  test('a credits Resume names the work item that runs and until when', () => {
    const s = statusOf(
      base({
        usage: { gate: 'credits_resume', overageResumeWorkItemId: 4, overageResumeUntil: RESET_AT },
        zones: [
          zone({
            items: [...ready(), item({ id: 4, issueNumber: 10, state: 'in_flight' })],
            drops: [drop({ id: 'q2', workItemId: 5, state: 'queued', startedAt: null })],
          }),
        ],
      }),
      NOW,
    );
    expect(s.headline).toBe(`Resuming after a credits stop: only #10 runs until ${RESET_AT}`);
    expect(s.waitingOn).toBe('claude');
  });

  test('queued work no live stick can run says which capability is missing, and every-slot-busy only when it is', () => {
    const q = () => [drop({ id: 'q1', workItemId: 5, state: 'queued', startedAt: null })];
    const items = [item({ id: 5, issueNumber: 11, state: 'in_flight' })];
    const capability = statusOf(
      base({ zones: [zone({ items, drops: q(), cannotRun: 'no live stick has egress-v1' })] }),
      NOW,
    );
    expect(capability.headline).toBe(
      'Queued: 1 issue; no stick can run project main: no live stick has egress-v1',
    );
    expect(capability.waitingOn).toBe('stick');
    const busy = statusOf(
      base({ sticks: { live: 1, slots: 2, busy: 2 }, zones: [zone({ items, drops: q() })] }),
      NOW,
    );
    expect(busy.headline).toBe('Queued: 1 issue; every slot is busy');
    const free = statusOf(
      base({ sticks: { live: 1, slots: 2, busy: 1 }, zones: [zone({ items, drops: q() })] }),
      NOW,
    );
    expect(free.headline).toBe('Queued: 1 issue; it starts when a stick next asks for work');
  });
});

describe('ready work held in a paused or observing zone (#495)', () => {
  const ready = (n: number) => Array.from({ length: n }, () => item({ state: 'ready' }));

  test('a paused zone with ready items and an active zone with none: the line names it', () => {
    const s = statusOf(
      base({
        zones: [zone(), zone({ id: 'merlin', mode: 'paused', items: ready(3) })],
        zoneName: (id) => `octo/${id}`,
      }),
      NOW,
    );
    expect(s.headline).toBe('Nothing will start: 3 ready issues wait in paused octo/merlin');
    expect(s.waitingOn).toBe('you');
    expect(s.action).toEqual({ label: 'Open octo/merlin', href: '/projects/merlin' });
  });

  test('two held zones are both named', () => {
    const s = statusOf(
      base({
        zones: [
          zone(),
          zone({ id: 'merlin', mode: 'paused', items: ready(1) }),
          zone({ id: 'docs', mode: 'observe', items: ready(2) }),
        ],
      }),
      NOW,
    );
    expect(s.headline).toContain('merlin');
    expect(s.headline).toContain('docs');
    expect(s.headline).toBe(
      'Nothing will start: 1 ready issue waits in paused merlin, 2 ready issues wait in observing docs',
    );
  });

  test('the idle action is New issue on the first active zone (#500)', () => {
    const s = statusOf(base({ zones: [zone({ id: 'docs', mode: 'paused' }), zone()] }), NOW);
    expect(s.action).toEqual({ label: 'New issue', href: '/projects/main/issues/new' });
  });

  test('with no ready items anywhere the idle line is unchanged', () => {
    const s = statusOf(base({ zones: [zone(), zone({ id: 'merlin', mode: 'paused' })] }), NOW);
    expect(s.headline).toBe('Idle: no ready issues. Label one drop-ready or file a new issue');
  });
});

describe('the detail and its list (round 2: S1, M2, M3)', () => {
  test('a paused zone among active ones is listed with a link to it', () => {
    const s = statusOf(base({ zones: [zone(), zone({ id: 'docs', mode: 'paused' })] }), NOW);
    expect(s.headline).toMatch(/^Idle/);
    expect(s.also).toEqual([{ text: 'docs is paused', href: '/projects/docs' }]);
  });

  test('before the first pass the list says so, and fails count as new', () => {
    const s = statusOf(
      base({
        lastPassAt: undefined,
        doctor: { fails: [fail('forge.labels')], finishedAt: STOP_AT },
      }),
      NOW,
    );
    expect(s.headline).toBe('1 doctor fail, first forge.labels');
    expect(s.also).toEqual([{ text: 'no pass yet since start' }]);
  });
});

describe('the last pass (round 2, M3)', () => {
  test('the end of a pass is stamped in the database, so a restart keeps it', () => {
    const file = tmpDbFile();
    const db = openDb(file);
    expect(lastPassAt(db)).toBeUndefined();
    recordPass(db, NOW);
    db.close();
    expect(lastPassAt(openDb(file))).toBe(NOW.toISOString());
  });
});

describe('round 3', () => {
  const blocked = (id: number, by: string[]) =>
    item({ id, issueNumber: id + 10, state: 'ready', blockedBy: by });

  test('a ready issue blocked by another says what it waits on, and never counts as held', () => {
    const one = statusOf(base({ zones: [zone({ items: [blocked(5, ['#5'])] })] }), NOW);
    expect(one.headline).toBe('1 ready issue waits on the issues it is blocked by (#5)');
    const two = statusOf(
      base({ zones: [zone({ items: [blocked(5, ['#5']), blocked(6, ['#5', 'octo/lib#2'])] })] }),
      NOW,
    );
    expect(two.headline).toBe(
      '2 ready issues wait on the issues they are blocked by (#5, octo/lib#2)',
    );
    // Under the throttle, a blocked item is not work the gate holds.
    const throttled = statusOf(
      base({ usage: { gate: 'finishing_only' }, zones: [zone({ items: [blocked(5, ['#5'])] })] }),
      NOW,
    );
    expect(throttled.headline).toBe('1 ready issue waits on the issues it is blocked by (#5)');
    const mixed = statusOf(
      base({
        usage: { gate: 'finishing_only' },
        zones: [zone({ items: [blocked(5, ['#5']), item({ id: 9, state: 'ready' })] })],
      }),
      NOW,
    );
    expect(mixed.headline).toBe(
      "Held by Claude's usage throttle: 1 issue waits; only finishing work starts",
    );
  });

  test('a ready issue an open PR overlaps says which PR and path it waits for (#291)', () => {
    const held = item({
      id: 5,
      issueNumber: 15,
      state: 'ready',
      reason: 'waiting: overlaps #257 on src/a.ts',
    });
    const s = statusOf(base({ zones: [zone({ items: [held] })] }), NOW);
    expect(s.headline).toBe(
      '1 ready issue waits on an open PR that changes the same files (#15: waiting: overlaps #257 on src/a.ts)',
    );
    // With another ready issue free to start, that one is the work the next pass takes.
    const mixed = statusOf(
      base({ zones: [zone({ items: [held, item({ id: 9, state: 'ready' })] })] }),
      NOW,
    );
    expect(mixed.headline).toBe('1 ready issue waits for the next pass');
  });

  test('a ready issue a shared CI failure holds says so, even at the open PR cap (#991)', () => {
    const reason = 'waiting: shared CI failure (preflight) on 4 PRs';
    const open = (id: number) => item({ id, issueNumber: id + 10, state: 'pr_open' });
    const items = [open(1), open(2), item({ id: 3, state: 'ready', reason })];
    const s = statusOf(base({ zones: [zone({ items, maxOpenPrs: 2 })] }), NOW);
    expect(s.headline).toBe(`1 ready issue waits: ${reason}`);
  });

  test('a zone at maxOpenPrs says so, and its ready issues are not counted as startable (#291)', () => {
    const open = (id: number) => item({ id, issueNumber: id + 10, state: 'pr_open' });
    const items = [open(1), open(2), item({ id: 3, state: 'ready' })];
    const s = statusOf(base({ zones: [zone({ items, maxOpenPrs: 2 })] }), NOW);
    expect(s.headline).toBe('1 ready issue waits: main is waiting: 2 open PRs (cap 2)');
    expect(s.also).toBeUndefined();
    // Under the cap, the ready issue is the next pass's work.
    const under = statusOf(base({ zones: [zone({ items, maxOpenPrs: 3 })] }), NOW);
    expect(under.headline).toBe('1 ready issue waits for the next pass');
    // Something else takes the headline: the cap is still said, as an extra line.
    const busy = statusOf(
      base({
        zones: [zone({ items, maxOpenPrs: 2, drops: [drop({ workItemId: 1, role: 'review' })] })],
      }),
      NOW,
    );
    expect(busy.also).toContainEqual({
      text: 'main: waiting: 2 open PRs (cap 2)',
      href: '/projects/main',
    });
  });

  test('a zone whose open PRs stopped merging says so, the cap winning when both apply (#989)', () => {
    const open = (id: number) => item({ id, issueNumber: id + 10, state: 'pr_open' });
    const items = [open(1), open(2), open(3), open(4), open(5), item({ id: 6, state: 'ready' })];
    const since = plus(NOW, -(4 * 60 + 1) * MIN).toISOString();
    const s = statusOf(
      base({ zones: [zone({ items, mergeStallHours: 4, stallSince: since })] }),
      NOW,
    );
    expect(s.headline).toBe('1 ready issue waits: main is waiting: no merge in 4h with 5 open PRs');
    // A minute younger, nothing holds.
    const young = plus(NOW, -(4 * 60 - 1) * MIN).toISOString();
    const under = statusOf(
      base({ zones: [zone({ items, mergeStallHours: 4, stallSince: young })] }),
      NOW,
    );
    expect(under.headline).toBe('1 ready issue waits for the next pass');
    const both = statusOf(
      base({ zones: [zone({ items, maxOpenPrs: 3, mergeStallHours: 4, stallSince: since })] }),
      NOW,
    );
    expect(both.headline).toBe('1 ready issue waits: main is waiting: 5 open PRs (cap 3)');
  });

  test('a zone parked for a credential is not throttled work: the credential takes the headline', () => {
    const s = statusOf(
      base({
        usage: { gate: 'finishing_only' },
        zones: [zone({ items: [item({ state: 'ready' })], credentialProblems: [problem()] })],
      }),
      NOW,
    );
    expect(s.headline).toMatch(/^Blocked: main needs claudeToken/);
  });

  test('a queued crew-lead drop under the throttle is held, not about to start', () => {
    const s = statusOf(
      base({
        usage: { gate: 'finishing_only' },
        zones: [
          zone({
            drops: [
              drop({
                id: 'c1',
                role: 'crew-lead',
                workItemId: null,
                state: 'queued',
                startedAt: null,
              }),
            ],
          }),
        ],
      }),
      NOW,
    );
    expect(s.headline).toBe(
      "Held by Claude's usage throttle: 1 drop waits; only finishing work starts",
    );
  });

  test('a missing capability is named for every stick, or as shared only when every stick lacks it', () => {
    const egress = 'egress-v1';
    expect(
      cannotRunText([
        { name: 'a', missing: [egress] },
        { name: 'b', missing: [egress, 'image-verify-v1'] },
      ]),
    ).toBe('no live stick has egress-v1');
    expect(
      cannotRunText([
        { name: 'a', missing: [egress] },
        { name: 'b', missing: ['image-verify-v1'] },
      ]),
    ).toBe('no live stick can run it (a lacks egress-v1; b lacks image-verify-v1)');
    expect(cannotRunText([{ name: 'a', missing: [] }])).toBeUndefined();
  });
});

describe('zones named by a namer (#99)', () => {
  const name = (id: string) => (id === 'main' ? 'octo/demo' : `octo/other (${id})`);
  const items = [item({ state: 'ready' })];
  const queued = [drop({ state: 'queued', startedAt: null })];

  test('with no namer every line names the zone by id, as `ctl status` shows it', () => {
    const s = statusOf(base({ zones: [zone({ mode: 'paused' })] }), NOW);
    expect(s.headline).toBe('Paused by you: main (paused)');
  });

  test('a write being retried says how many times it was resent, once it was (#787)', () => {
    expect(statusOf(base({ outboxRetrying: [outbox({ resends: 2 })] }), NOW).headline).toBe(
      'Retrying a GitHub call: merge in main, resent 2 times',
    );
    expect(statusOf(base({ outboxRetrying: [outbox()] }), NOW).headline).toBe(
      'Retrying a GitHub call: merge in main',
    );
  });

  test('every headline and list line that names a zone uses the namer', () => {
    const cases: [StatusInput, RegExp][] = [
      [base({ zones: [zone({ drops: [drop()] })] }), /in octo\/demo,/],
      [base({ zones: [zone({ credentialProblems: [problem()] })] }), /^Blocked: octo\/demo needs/],
      [base({ zones: [zone({ mode: 'paused' })] }), /^Paused by you: octo\/demo \(paused\)$/],
      [base({ outboxRetrying: [outbox()] }), /^Retrying a GitHub call: merge in octo\/demo$/],
      [
        base({ zones: [zone({ items, drops: queued, cannotRun: 'no live stick has x' })] }),
        /no stick can run project octo\/demo:/,
      ],
    ];
    for (const [input, headline] of cases)
      expect(statusOf({ ...input, zoneName: name }, NOW).headline).toMatch(headline);

    const also = statusOf(
      base({
        zoneName: name,
        zones: [
          zone({ credentialProblems: [problem(), problem({ zoneId: 'docs' })] }),
          zone({ id: 'docs', mode: 'paused' }),
        ],
      }),
      NOW,
    ).also;
    expect(also?.map((a) => a.text)).toEqual([
      'octo/other (docs): no Claude token',
      'octo/other (docs) is paused',
    ]);
    // The links keep the id.
    expect(also?.[1]?.href).toBe('/projects/docs');

    const draining = statusOf(
      base({
        zoneName: name,
        zones: [zone({ mode: 'paused', drops: [drop({ state: 'queued' })] })],
      }),
      NOW,
    );
    expect(draining.detail).toBe('octo/demo is still draining 1 drop.');
    const doctor = statusOf(
      base({
        zoneName: name,
        zones: [
          zone({
            items,
            drops: [drop({ role: 'doctor', state: 'queued', workItemId: null })],
            doctorWait: 'waiting for a free stick slot',
          }),
        ],
      }),
      NOW,
    );
    expect(doctor.detail).toBe('The doctor drop in octo/demo: waiting for a free stick slot.');
  });
});

describe('a held promotion is a notice, not a briefing waiting on you (#449)', () => {
  const OPERATOR = { authorization: `Bearer ${'o'.repeat(32)}`, host: 'localhost:80' };

  test('one open promote_held and one parked: the headline counts 1', async () => {
    const h = await harness();
    await h.app.inject({
      method: 'POST',
      url: '/api/sticks/lease',
      headers: h.stickHeaders(),
      payload: { freeSlots: 1, capabilities: ['push-v1'] },
    });
    const base = { zoneId: 'main', why: 'w', source: 'server' as const };
    raiseBriefing(
      h.db,
      {
        ...base,
        kind: 'promote_held',
        subject: 'issue:1',
        decision: 'Held. It goes ahead in about a minute unless you reject it.',
        options: [
          { id: 'reject', label: 'Reject', effect: 'reject_issue' },
          { id: 'promote', label: 'Promote now', effect: 'promote_issue' },
        ],
      },
      h.now(),
    );
    const status = async () =>
      (await h.app.inject({ method: 'GET', url: '/api/control/status', headers: OPERATOR })).json()
        .headline as string;
    expect(await status()).not.toContain('Waiting on you');
    raiseBriefing(
      h.db,
      {
        ...base,
        kind: 'parked',
        subject: 'item:2',
        decision: 'Parked. Retry?',
        options: [{ id: 'retry', label: 'Retry', effect: 'none' }],
      },
      h.now(),
    );
    expect(await status()).toBe('Waiting on you: 1 briefing');
  });
});

describe('pending guarded changes wait on you as a briefing does (#507)', () => {
  test('one pending change and no briefing: waiting on you, linking to the floor', () => {
    const s = statusOf(base({ pendingChanges: 1 }), NOW);
    expect(s.waitingOn).toBe('you');
    expect(s.headline).toBe('Waiting on you: 1 guarded change to confirm');
    expect(statusOf(base(), NOW).headline).not.toContain('Waiting on you');
  });

  test('briefings and pending changes are both named', () => {
    const s = statusOf(base({ openBriefings: 2, pendingChanges: 1 }), NOW);
    expect(s.headline).toBe('Waiting on you: 2 briefings, 1 guarded change to confirm');
    expect(s.action?.href).toBe('/#waiting-on-you');
  });
});

describe('an open goal change waits on Command (#645)', () => {
  const OPERATOR = { authorization: `Bearer ${'o'.repeat(32)}`, host: 'localhost:80' };

  /** A harness with a live stick and a paused side zone, nothing else waiting. */
  async function world() {
    const h = await harness({ extraZones: [{ id: 'side' }] });
    await h.app.inject({
      method: 'POST',
      url: '/api/sticks/lease',
      headers: h.stickHeaders(),
      payload: { freeSlots: 1, capabilities: ['push-v1'] },
    });
    setZoneMode(h.db, 'side', 'paused', h.now());
    const change = (zoneId: string, state: string, pr: number | null) =>
      (
        h.db
          .prepare(
            `INSERT INTO goal_changes (zone_id, source, source_ref, text, text_sha256, pr_number,
               state, created_at, updated_at) VALUES (?, 'chat', 'chat:1:1', 't', 'x', ?, ?, ?, ?)
             RETURNING id`,
          )
          .get(zoneId, pr, state, h.now().toISOString(), h.now().toISOString()) as { id: number }
      ).id;
    const status = async () =>
      (
        await h.app.inject({ method: 'GET', url: '/api/control/status', headers: OPERATOR })
      ).json() as Status;
    return { h, change, status };
  }

  test('with no goal changes nothing waits on you', async () => {
    const w = await world();
    expect((await w.status()).headline).not.toContain('Waiting on you');
  });

  test('one open goal change, nothing else: waiting on you, approve and merge on its confirm page', async () => {
    const w = await world();
    const id = w.change('main', 'open', 613);
    const s = await w.status();
    expect(s.headline).toBe('Waiting on you: 1 goal change to confirm');
    expect(s.waitingOn).toBe('you');
    expect(s.detail).toBe(
      'Work under the objectives it adds waits until you approve and merge it.',
    );
    expect(s.action).toEqual({ label: 'Approve and merge', href: `/goal-changes/${id}/confirm` });
  });

  test('the oldest open change is the one linked; the count is plural', async () => {
    const w = await world();
    const first = w.change('main', 'open', 613);
    w.change('main', 'open', 614);
    const s = await w.status();
    expect(s.headline).toBe('Waiting on you: 2 goal changes to confirm');
    expect(s.action?.href).toBe(`/goal-changes/${first}/confirm`);
  });

  test('with an open briefing: both are named, briefings first, and the action answers them', async () => {
    const w = await world();
    w.change('main', 'open', 613);
    raiseBriefing(
      w.h.db,
      {
        zoneId: 'main',
        why: 'w',
        source: 'server',
        kind: 'parked',
        subject: 'item:2',
        decision: 'Parked. Retry?',
        options: [{ id: 'retry', label: 'Retry', effect: 'none' }],
      },
      w.h.now(),
    );
    const s = await w.status();
    expect(s.headline).toBe('Waiting on you: 1 briefing, 1 goal change to confirm');
    expect(s.action).toEqual({ label: 'Answer them', href: '/#waiting-on-you' });
    expect(s.detail).toBe('Work they hold waits for your ruling.');
  });

  test.each([
    ['merged', 'main'],
    ['refused', 'main'],
    ['closed', 'main'],
    ['proposed', 'main'],
    ['confirmed', 'main'],
    ['open', 'ghost'],
    ['open', 'side'],
  ])('a change %s in zone %s does not count', async (state, zoneId) => {
    const w = await world();
    w.change(zoneId, state, 700);
    const id = w.change('main', 'open', 613);
    const s = await w.status();
    expect(s.headline).toBe('Waiting on you: 1 goal change to confirm');
    expect(s.action?.href).toBe(`/goal-changes/${id}/confirm`);
  });
});

describe('goal changes on every other line (#645)', () => {
  const running = () =>
    base({
      zones: [
        zone({
          items: [item({ id: 1, issueNumber: 622, state: 'running' })],
          drops: [drop({ workItemId: 1, role: 'implement', state: 'running' })],
        }),
      ],
    });

  test('an implement drop running: the working line stays, and also links the goal change', () => {
    const plain = statusOf(running(), NOW);
    const s = statusOf(
      {
        ...running(),
        goalChangesToConfirm: [{ zoneId: 'main', id: 1, prNumber: 613, since: NOW.toISOString() }],
      },
      NOW,
    );
    expect(s.headline).toMatch(/^Working: implement #622 in main, /);
    expect(s.headline).toBe(plain.headline);
    expect(s.detail).toBe(plain.detail);
    expect(s.also).toContainEqual({
      text: '1 goal change to confirm',
      href: '/goal-changes/1/confirm',
    });
    expect(plain.also ?? []).not.toContainEqual(
      expect.objectContaining({ text: '1 goal change to confirm' }),
    );
  });

  test('several: plural, linked to the lowest id', () => {
    const s = statusOf(
      {
        ...running(),
        goalChangesToConfirm: [
          { zoneId: 'main', id: 4, prNumber: 9, since: NOW.toISOString() },
          { zoneId: 'main', id: 2, prNumber: 8, since: NOW.toISOString() },
        ],
      },
      NOW,
    );
    expect(s.also).toContainEqual({
      text: '2 goal changes to confirm',
      href: '/goal-changes/2/confirm',
    });
  });

  test('guarded changes and goal changes, no briefing: the guarded-change detail and action stay', () => {
    const s = statusOf(
      base({
        pendingChanges: 1,
        goalChangesToConfirm: [{ zoneId: 'main', id: 3, prNumber: 9, since: NOW.toISOString() }],
      }),
      NOW,
    );
    expect(s.headline).toBe(
      'Waiting on you: 1 guarded change to confirm, 1 goal change to confirm',
    );
    expect(s.detail).toBe('A guarded change lapses unless you confirm it in time.');
    expect(s.action).toEqual({ label: 'Review them on home', href: '/' });
    expect(s.also ?? []).not.toContainEqual(
      expect.objectContaining({ text: '1 goal change to confirm' }),
    );
  });
});

describe('projectFails: the failing checks that block a project, for Home (#625)', () => {
  const check = (over: Partial<DoctorCheck>): DoctorCheck => ({
    id: 'c',
    zoneId: 'main',
    status: 'fail',
    summary: 's',
    ...over,
  });

  test('keeps a fail of a configured zone; drops a warn, a pass, an install-wide check and an unconfigured zone', () => {
    const checks: DoctorCheck[] = [
      check({ id: 'kept', summary: 'labels missing' }),
      check({ id: 'warned', status: 'warn' }),
      check({ id: 'passed', status: 'pass' }),
      check({ id: 'install', zoneId: null }),
      check({ id: 'gone', zoneId: 'removed' }),
      check({ id: 'other', zoneId: 'second', summary: 'no token' }),
    ];
    expect(projectFails(checks, [{ id: 'main' }, { id: 'second' }])).toEqual([
      { zoneId: 'main', id: 'kept', summary: 'labels missing' },
      { zoneId: 'second', id: 'other', summary: 'no token' },
    ]);
  });

  test('no checks, or no zones, is no rows', () => {
    expect(projectFails([], [{ id: 'main' }])).toEqual([]);
    expect(projectFails([check({})], [])).toEqual([]);
  });
});

describe('the usage throttle holding the crew, queued work or not (#727)', () => {
  const OPERATOR = { authorization: `Bearer ${'o'.repeat(32)}`, host: 'localhost:80' };
  const CREW_HEADLINE = "Held by Claude's usage throttle: the crew waits until usage falls back";
  const CREW_ALSO = "The crew waits on Claude's usage throttle";

  /** A harness with a live stick and nothing queued; the crew on unless `crew` is false. */
  async function world(o: { crew?: boolean; issues?: FakeIssue[] } = {}) {
    const h = await harness({
      issues: o.issues ?? [],
      zone: o.crew === false ? {} : { crew: crewOn, triage: { gate: false } },
    });
    await h.app.inject({
      method: 'POST',
      url: '/api/sticks/lease',
      headers: h.stickHeaders(),
      payload: { freeSlots: 1, capabilities: ['push-v1'] },
    });
    const observedAt = h.now().toISOString();
    const throttle = () =>
      setUsageState(
        h.db,
        {
          pausedUntil: null,
          status: 'allowed_warning',
          observedAt,
          warningWindow: 'five_hour',
          warningAt: observedAt,
        },
        h.now(),
      );
    const brief = () =>
      raiseBriefing(
        h.db,
        {
          zoneId: 'main',
          why: 'w',
          source: 'server',
          kind: 'parked',
          subject: 'item:2',
          decision: 'Parked. Retry?',
          options: [{ id: 'retry', label: 'Retry', effect: 'none' }],
        },
        h.now(),
      );
    const status = async () =>
      (
        await h.app.inject({ method: 'GET', url: '/api/control/status', headers: OPERATOR })
      ).json() as Status;
    return { h, observedAt, throttle, brief, status };
  }
  const texts = (s: Status) => [s.headline, s.detail, ...(s.also ?? []).map((a) => a.text)];

  test('the throttle with nothing waiting and no briefing: the headline says the crew waits', async () => {
    const w = await world();
    w.throttle();
    const s = await w.status();
    expect(s.headline).toBe(CREW_HEADLINE);
    expect(s.detail).toBe(
      'Claude warned of 5-hour usage and reported no figure for it. Reviews, heals and merges go on; the crew lead, audits and new work start again once it clears.',
    );
    expect(s.waitingOn).toBe('claude');
    expect(s.since).toBe(w.observedAt);
  });

  test('a hold from the warning alone dates from the warning, not an older usage report (#748)', async () => {
    const w = await world();
    const warnedAt = new Date(w.h.now().getTime() - 20 * 60_000).toISOString();
    setUsageState(
      w.h.db,
      {
        pausedUntil: null,
        status: 'allowed_warning',
        observedAt: new Date(w.h.now().getTime() - 3 * 60 * 60_000).toISOString(),
        warningWindow: 'five_hour',
        warningAt: warnedAt,
      },
      w.h.now(),
    );
    const s = await w.status();
    expect(s.headline).toBe(CREW_HEADLINE);
    expect(s.since).toBe(warnedAt);
  });

  test('with an open briefing: waiting on you leads, and the crew hold is an also item', async () => {
    const w = await world();
    w.throttle();
    w.brief();
    const s = await w.status();
    expect(s.headline).toBe('Waiting on you: 1 briefing');
    expect(s.also?.map((a) => a.text)).toContain(CREW_ALSO);
  });

  test('the gate open: no throttle text', async () => {
    const w = await world();
    w.brief();
    const s = await w.status();
    expect(texts(s).join(' ')).not.toContain('throttle');
    const idle = await (await world()).status();
    expect(texts(idle).join(' ')).not.toContain('throttle');
  });

  test('the crew disabled in every zone: no crew-throttle text', async () => {
    const w = await world({ crew: false });
    w.throttle();
    const s = await w.status();
    expect(s.headline).not.toBe(CREW_HEADLINE);
    expect(texts(s)).not.toContain(CREW_ALSO);
    expect(s.headline).toMatch(/^Idle/);
  });

  test('two ready issues under the throttle: the existing line, without the crew item', async () => {
    const issue = (number: number): FakeIssue => ({
      number,
      title: `Issue ${number}`,
      body: 'b',
      author: 'human',
      labels: ['agent-ready'],
      createdAt: '2026-01-01T00:00:00.000Z',
    });
    const w = await world({ issues: [issue(1), issue(2)] });
    w.throttle();
    await w.h.sync();
    const s = await w.status();
    expect(s.headline).toMatch(/^Held by Claude's usage throttle: 2 issues wait; /);
    expect(texts(s)).not.toContain(CREW_ALSO);
  });
});

describe("a GitLab zone's gitlab-pat problems on Home (issue #764)", () => {
  test('the short line names a GitLab author or reviewer token, never a gate secret', () => {
    const s = statusOf(
      base({
        zones: [
          zone({ items: [item({ state: 'in_flight' })], drops: [drop()], gateEvents: {} }),
          zone({
            id: 'web',
            credentialProblems: [
              problem({ zoneId: 'web', credential: 'gitlab-pat/web/author' }),
              problem({ zoneId: 'web', credential: 'gitlab-pat/web/reviewer' }),
              problem({ zoneId: 'web', kind: 'same', credential: 'gitlab-pat/web/reviewer' }),
            ],
          }),
        ],
      }),
      NOW,
    );
    expect(s.also?.map((a) => a.text)).toEqual([
      'web: no GitLab author token',
      'web: no GitLab reviewer token',
      'web: the GitLab reviewer token is the same as another',
    ]);
    expect(JSON.stringify(s)).not.toContain('gate secret');
  });

  test('the wording for every other credential is unchanged', () => {
    const s = statusOf(
      base({
        zones: [
          zone({ items: [item({ state: 'in_flight' })], drops: [drop()], gateEvents: {} }),
          zone({
            id: 'web',
            credentialProblems: [
              problem({ zoneId: 'web', credential: 'githubAuthorToken' }),
              problem({ zoneId: 'web', credential: 'zone:web:NPM_TOKEN' }),
            ],
          }),
        ],
      }),
      NOW,
    );
    expect(s.also?.map((a) => a.text)).toEqual([
      'web: no author token',
      'web: no gate secret NPM_TOKEN',
    ]);
  });
});

describe('a stick whose egress ceiling a zone exceeds (#780)', () => {
  const NPM = ['api.anthropic.com', 'github.com', 'registry.npmjs.org'];

  test('cannotRunText says what is missing in words, for hosts and for the mode', () => {
    expect(cannotRunText([{ name: 'a', missing: ['egress-ceiling:gitlab.example.com'] }])).toBe(
      "no live stick has gitlab.example.com in the stick's JM_EGRESS_CEILING",
    );
    expect(cannotRunText([{ name: 'a', missing: ['egress-ceiling:mode'] }])).toBe(
      "no live stick has egress set to enforce (the stick's JM_EGRESS_CEILING requires it)",
    );
    expect(
      cannotRunText([
        { name: 'a', missing: ['egress-ceiling:a.example.com+b.example.com+c.example.com+2'] },
        { name: 'b', missing: ['egress-v1'] },
      ]),
    ).toBe(
      "no live stick can run it (a lacks a.example.com, b.example.com, c.example.com and 2 more in the stick's JM_EGRESS_CEILING; b lacks egress-v1)",
    );
  });

  test('the status read from the database names the host only the ceiling stick lacks', () => {
    const db = openDb(tmpDbFile());
    insertStick(db, { id: 's1', name: 'ceilinged', tokenHash: 'h1', slots: 1 });
    const advert = {
      capabilities: ['egress-v1'],
      imagePolicy: 'allowlist' as const,
      version: null,
    };
    stampStick(db, 's1', { ...advert, pinnedImages: [], egressCeiling: NPM }, t0);
    const zoneCfg = makeZone({
      egress: { mode: 'enforce', allow: ['registry.npmjs.org', 'gitlab.example.com'] },
    });
    const config = { dropZones: [zoneCfg], usage: usageCfg, secrets: {} } as unknown as Config;
    const input = statusInputOf({
      db,
      config,
      now: t0,
      pages: { zones: true, settings: true, credentials: true },
    });
    expect(input.zones[0]?.cannotRun).toBe(
      "no live stick has gitlab.example.com in the stick's JM_EGRESS_CEILING",
    );
    // A stick with no ceiling runs it.
    stampStick(db, 's1', { ...advert, pinnedImages: [], egressCeiling: null }, t0);
    expect(
      statusInputOf({
        db,
        config,
        now: t0,
        pages: { zones: true, settings: true, credentials: true },
      }).zones[0]?.cannotRun,
    ).toBeUndefined();
  });

  test('the status read from the database carries the merge-stall key and clock (#989)', () => {
    const db = openDb(tmpDbFile());
    upsertDropZone(db, { id: 'main', repo: 'octo/demo', defaultBranch: 'main', configJson: '{}' });
    const pages = { zones: true, settings: true, credentials: true };
    const cfg = (z: Parameters<typeof makeZone>[0]) =>
      ({ dropZones: [makeZone(z)], usage: usageCfg, secrets: {} }) as unknown as Config;
    expect(statusInputOf({ db, config: cfg({}), now: t0, pages }).zones[0]).toMatchObject({
      mergeStallHours: 4,
    });
    expect(statusInputOf({ db, config: cfg({}), now: t0, pages }).zones[0]).not.toHaveProperty(
      'stallSince',
    );
    const it = upsertWorkItem(db, {
      dropZoneId: 'main',
      issueNumber: 3,
      title: 't',
      body: 'b',
      author: 'a',
      priority: 0,
      isFix: false,
      issueCreatedAt: t0.toISOString(),
    });
    setWorkItemState(db, it.id, 'done', 'merged', t0);
    expect(statusInputOf({ db, config: cfg({}), now: t0, pages }).zones[0]?.stallSince).toBe(
      t0.toISOString(),
    );
    const off = statusInputOf({ db, config: cfg({ mergeStallHours: 0 }), now: t0, pages });
    expect(off.zones[0]).not.toHaveProperty('mergeStallHours');
    expect(off.zones[0]).not.toHaveProperty('stallSince');
  });

  test('with no merge, a new head on the earliest open PR leaves the stall clock (#1038)', () => {
    const db = openDb(tmpDbFile());
    upsertDropZone(db, { id: 'main', repo: 'octo/demo', defaultBranch: 'main', configJson: '{}' });
    const pages = { zones: true, settings: true, credentials: true };
    const config = { dropZones: [makeZone({})], usage: usageCfg, secrets: {} } as unknown as Config;
    const H = 3_600_000;
    const item = (n: number, when: Date) => {
      const id = upsertWorkItem(db, {
        dropZoneId: 'main',
        issueNumber: n,
        title: 't',
        body: 'b',
        author: 'a',
        priority: 0,
        isFix: false,
        issueCreatedAt: t0.toISOString(),
      }).id;
      setWorkItemState(db, id, 'pr_open', undefined, when);
      const pr = (sha: string, at: Date) =>
        upsertPullRequest(
          db,
          { workItemId: id, number: n, headRef: `agent/issue-${n}`, headSha: sha, state: 'open' },
          at,
        );
      pr('s1', when);
      return pr;
    };
    const push = item(1, plus(t0, -6 * H));
    item(2, plus(t0, -3 * H));
    item(3, plus(t0, -3 * H));
    push('s2', plus(t0, -30 * 60_000));
    upsertWorkItem(db, {
      dropZoneId: 'main',
      issueNumber: 4,
      title: 't',
      body: 'b',
      author: 'a',
      priority: 0,
      isFix: false,
      issueCreatedAt: t0.toISOString(),
    });
    insertStick(db, { id: 's1', name: 'live', tokenHash: 'h1', slots: 1 });
    const advert = { imagePolicy: 'allowlist' as const, version: null, pinnedImages: [] };
    stampStick(db, 's1', { ...advert, capabilities: ['egress-v1', 'image-verify-v1'] }, t0);
    const input = statusInputOf({ db, config, now: t0, pages });
    expect(input.zones[0]?.stallSince).toBe(plus(t0, -6 * H).toISOString());
    expect(statusOf(input, t0).also).toContainEqual({
      text: 'main: waiting: no merge in 4h with 3 open PRs',
      href: '/projects/main',
    });
  });

  test('a GitLab zone whose only live stick lacks clone-v1 says what clone-v1 is for (#871)', () => {
    const db = openDb(tmpDbFile());
    insertStick(db, { id: 's1', name: 'no-clone', tokenHash: 'h1', slots: 1 });
    const advert = { imagePolicy: 'allowlist' as const, version: null, pinnedImages: [] };
    stampStick(db, 's1', { ...advert, capabilities: ['egress-v1', 'image-verify-v1'] }, t0);
    const zoneCfg = makeZone({
      forge: 'gitlab',
      gitlab: { baseUrl: 'https://gitlab.example.com' },
    } as Parameters<typeof makeZone>[0]);
    const config = { dropZones: [zoneCfg], usage: usageCfg, secrets: {} } as unknown as Config;
    const pages = { zones: true, settings: true, credentials: true };
    expect(statusInputOf({ db, config, now: t0, pages }).zones[0]?.cannotRun).toBe(
      "no live stick has clone-v1 (the clone container a GitLab project's drops need)",
    );
    stampStick(
      db,
      's1',
      { ...advert, capabilities: ['egress-v1', 'image-verify-v1', 'clone-v1'] },
      t0,
    );
    expect(statusInputOf({ db, config, now: t0, pages }).zones[0]?.cannotRun).toBeUndefined();
  });
});

describe('GitHub API budget (#995)', () => {
  const TOKEN = 'ghp_' + 'statusstatusstatusstatusstatus012345';
  const pages = { zones: true, settings: true, credentials: true };
  const config = { dropZones: [], usage: usageCfg, secrets: {} } as unknown as Config;
  const reset = Date.parse('2026-12-06T23:06:00Z') / 1000;

  const texts = (db: ReturnType<typeof openDb>, at: Date) =>
    (statusOf(statusInputOf({ db, config, now: at, pages }), at).also ?? []).map((a) => a.text);
  const budgetLines = (db: ReturnType<typeof openDb>, at: Date) =>
    texts(db, at).filter((t) => t.startsWith('GitHub API'));
  const seen = (remaining: string, limit = '5000') => {
    resetBudgets();
    const db = openDb(tmpDbFile());
    const key = credentialKey(TOKEN);
    noteHeaders(key, {
      'x-ratelimit-limit': limit,
      'x-ratelimit-remaining': remaining,
      'x-ratelimit-reset': String(reset),
    });
    return { db, key };
  };
  const now = new Date('2026-12-06T22:50:00Z');

  test('the threshold is 5%', () => {
    expect(GITHUB_BUDGET_LOW_PERCENT).toBe(5);
  });

  test('a credential above 5% left and not blocked adds no line', () => {
    for (const remaining of ['4823', '251']) {
      const { db } = seen(remaining);
      expect(statusInputOf({ db, config, now, pages }).githubBudget).toHaveLength(1);
      expect(budgetLines(db, now)).toEqual([]);
    }
    resetBudgets();
  });

  test('exactly 5% left shows the line in the new wording', () => {
    const { db } = seen('250');
    expect(budgetLines(db, now)).toEqual(['GitHub API: 250 of 5,000 calls left, resets 23:06 UTC']);
    resetBudgets();
  });

  test('a blocked credential shows its line with the waiting suffix, whatever its count', () => {
    const { db, key } = seen('4823');
    noteLimited(
      key,
      Object.assign(new Error('API rate limit exceeded'), {
        status: 403,
        response: { headers: { 'x-ratelimit-reset': String(reset) } },
      }),
      now,
    );
    expect(budgetLines(db, now)).toEqual([
      'GitHub API: 4,823 of 5,000 calls left, resets 23:06 UTC, waiting until 23:06 UTC',
    ]);
    resetBudgets();
  });

  test('0 left: blocked with the suffix, then after the reset without it', () => {
    const { db, key } = seen('4200');
    noteLimited(
      key,
      Object.assign(new Error('API rate limit exceeded'), {
        status: 403,
        response: { headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(reset) } },
      }),
      now,
    );
    expect(budgetLines(db, now)).toEqual([
      'GitHub API: 0 of 5,000 calls left, resets 23:06 UTC, waiting until 23:06 UTC',
    ]);
    // At the reset the wait is over: the line stays, the suffix goes.
    expect(budgetLines(db, new Date(reset * 1000))).toEqual([
      'GitHub API: 0 of 5,000 calls left, resets 23:06 UTC',
    ]);
    resetBudgets();
  });

  test('a row with null remaining or limit adds no line', () => {
    const row = {
      key: 'k',
      limit: 5000 as number | null,
      remaining: 0 as number | null,
      resetAt: null,
      blockedUntil: '2026-12-06T23:06:00.000Z',
      skippedPasses: 0,
      lastLimitedAt: null,
    };
    expect(githubBudgetText({ ...row, remaining: null }, now)).toBeNull();
    expect(githubBudgetText({ ...row, limit: null }, now)).toBeNull();
    const input = { ...statusInputOf({ db: openDb(tmpDbFile()), config, now, pages }) };
    const also =
      statusOf({ ...input, githubBudget: [{ ...row, remaining: null }] }, now).also ?? [];
    expect(also.some((a) => a.text.startsWith('GitHub API'))).toBe(false);
  });

  test('the status never contains the token or its credential key', () => {
    const { db, key } = seen('3');
    expect(budgetLines(db, now)).toHaveLength(1);
    const all = JSON.stringify(statusOf(statusInputOf({ db, config, now, pages }), now));
    expect(all).not.toContain(TOKEN);
    expect(all).not.toContain(key);
    resetBudgets();
  });

  test('githubBudgetText groups thousands with the en-US locale, never the host default', () => {
    const row = {
      key: 'k',
      limit: 5000,
      remaining: 4823,
      resetAt: '2026-12-06T23:06:00.000Z',
      blockedUntil: '2026-12-06T23:06:00.000Z',
      skippedPasses: 0,
      lastLimitedAt: null,
    };
    const spy = vi.spyOn(Intl, 'NumberFormat');
    try {
      expect(githubBudgetText(row, now)).toBe(
        'GitHub API: 4,823 of 5,000 calls left, resets 23:06 UTC, waiting until 23:06 UTC',
      );
      expect(spy).toHaveBeenCalled();
      for (const call of spy.mock.calls) expect(call[0]).toBe('en-US');
    } finally {
      spy.mockRestore();
    }
    // With the host default swapped for de-DE, the text still reads 5,000.
    const Real = Intl.NumberFormat;
    const stub = vi.spyOn(Intl, 'NumberFormat').mockImplementation(function (
      locales?: string | string[],
      options?: Intl.NumberFormatOptions,
    ) {
      return new Real(locales ?? 'de-DE', options);
    } as typeof Intl.NumberFormat);
    try {
      expect(githubBudgetText(row, now)).toContain('4,823 of 5,000');
    } finally {
      stub.mockRestore();
    }
  });

  test('a stale row is omitted and prints no GitHub API line', () => {
    resetBudgets();
    const db = openDb(tmpDbFile());
    const seenAt = new Date('2026-12-06T20:00:00Z');
    noteHeaders(
      credentialKey(TOKEN),
      { 'x-ratelimit-limit': '5000', 'x-ratelimit-remaining': '10', 'x-ratelimit-reset': '1' },
      seenAt,
    );
    const fresh = new Date(seenAt.getTime() + STALE_BUDGET_MS);
    expect(statusInputOf({ db, config, now: fresh, pages }).githubBudget).toHaveLength(1);
    const later = new Date(seenAt.getTime() + STALE_BUDGET_MS + 1000);
    const input = statusInputOf({ db, config, now: later, pages });
    expect(input.githubBudget).toBeUndefined();
    const texts = (statusOf(input, later).also ?? []).map((a) => a.text);
    expect(texts.some((t) => t.startsWith('GitHub API:'))).toBe(false);
    resetBudgets();
  });
});

describe('a gone stick is a Needs you row, never the headline (#1061)', () => {
  const ADVERT = {
    capabilities: [],
    imagePolicy: 'allowlist' as const,
    version: null,
    pinnedImages: [],
  };

  test('a credential problem keeps the headline; the gone stick is listed beside it', () => {
    const db = openDb(tmpDbFile());
    insertStick(db, { id: 'a', name: 'stick-a', tokenHash: 'ha', slots: 1 });
    insertStick(db, { id: 'b', name: 'stick-b', tokenHash: 'hb', slots: 1 });
    stampStick(db, 'a', ADVERT, plus(NOW, -5_000));
    stampStick(db, 'b', ADVERT, plus(NOW, -2 * 86_400_000));
    const config = {
      dropZones: [makeZone({})],
      usage: usageCfg,
      secrets: {},
    } as unknown as Config;
    const input = statusInputOf({
      db,
      config,
      now: NOW,
      pages: { zones: true, settings: true, credentials: true },
    });
    (input.zones[0] as StatusZone).credentialProblems = [problem()];
    const status = statusOf(input, NOW);
    expect(status.headline).toMatch(/^Blocked: main needs claudeToken/);
    expect(status.headline).not.toContain('stick-b');
    const gone = goneStickLines(db, NOW);
    expect(gone.map((g) => g.name)).toEqual(['stick-b']);
    const html = renderHome({
      status,
      zones: config.dropZones,
      items: [],
      drops: [],
      sticks: [],
      goneSticks: gone,
      now: NOW,
    });
    const card = html.slice(html.indexOf('id="waiting-on-you"'));
    expect(card).toContain('<strong>stick-b</strong>');
    expect(card).toContain('data-kind="stick"');
    expect(html).toContain('Blocked: ');
  });

  test('none while every stick is live or inside the restart window', () => {
    const db = openDb(tmpDbFile());
    insertStick(db, { id: 'a', name: 'stick-a', tokenHash: 'ha', slots: 1 });
    insertStick(db, { id: 'b', name: 'stick-b', tokenHash: 'hb', slots: 1 });
    stampStick(db, 'a', ADVERT, plus(NOW, -5_000));
    stampStick(db, 'b', ADVERT, plus(NOW, -15 * MIN));
    expect(goneStickLines(db, NOW)).toEqual([]);
    stampStick(db, 'b', ADVERT, plus(NOW, -15 * MIN - 1_000));
    expect(goneStickLines(db, NOW).map((g) => g.name)).toEqual(['stick-b']);
  });
});
