import dns from 'node:dns';
import nock from 'nock';
import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from 'vitest';
import { BASE_MOVE, githubCompare, MOVED_LINE } from '../test/base-move.js';
import {
  bufferedResponse,
  type CompareFile,
  digestCompareFiles,
  GitHubForge,
  gitBlobSha,
  isForgeMerge,
  runnerOs,
  sameChange,
  staticTokenProvider,
  type TokenProvider,
} from './github.js';

const api = 'https://api.github.com';

// Every request here is mocked. A real DNS lookup means a request went to the network: nock 15's
// interceptor passes a request through for real when it is aborted before the mock answers, and
// that real connection stays in fetch's pool for api.github.com, where the next mocked request
// can land on it and fail with "SocketError: closed" once GitHub drops it.
const lookups: string[] = [];
const realLookup = dns.lookup;
beforeAll(() => {
  vi.spyOn(dns, 'lookup').mockImplementation(((host: string, ...rest: unknown[]) => {
    lookups.push(host);
    return (realLookup as (...a: unknown[]) => unknown)(host, ...rest);
  }) as typeof dns.lookup);
});
afterAll(() => {
  vi.restoreAllMocks();
  expect(lookups, 'no forge test reaches the network').toEqual([]);
});
const forge = new GitHubForge('o', 'r', 'tok');

function issue(n: number, extra: Record<string, unknown> = {}) {
  return {
    number: n,
    title: `t${n}`,
    body: `b${n}`,
    user: { login: 'alice', type: 'User' },
    labels: [{ name: 'agent-ready' }, 'plain'],
    created_at: '2026-01-01T00:00:00Z',
    ...extra,
  };
}

type BlockerNode = { number: number; state: 'OPEN' | 'CLOSED'; repo?: string } | null;
const blockerEntry = (open: number, nodes: BlockerNode[]) => ({
  issueDependenciesSummary: { blockedBy: open },
  blockedBy: {
    nodes: nodes.map((n) =>
      n === null
        ? null
        : { number: n.number, state: n.state, repository: { nameWithOwner: n.repo ?? 'o/r' } },
    ),
  },
});
const aliasesOf = (body: unknown) =>
  [...String((body as { query: string }).query).matchAll(/(i\d+): issue\(/g)].map((m) => m[1]);
/** Answers every blocker query with no blockers, `times` times. */
function noBlockers(times = 1) {
  nock(api)
    .post('/graphql')
    .times(times)
    // nock 15 hands a reply function the fetch Request; the GraphQL query is its JSON body.
    .reply(200, async (request: Request) => ({
      data: {
        repository: Object.fromEntries(
          aliasesOf(await request.json()).map((a) => [a, blockerEntry(0, [])]),
        ),
      },
    }));
}

describe('GitHubForge', () => {
  beforeAll(() => {
    nock.disableNetConnect();
  });
  afterEach(() => {
    expect(nock.pendingMocks()).toEqual([]);
    nock.cleanAll();
  });

  test("uses the repo's default branch", async () => {
    nock(api).get('/repos/o/r').reply(200, { default_branch: 'trunk' });
    expect(await forge.getDefaultBranch()).toBe('trunk');
  });

  test('paginates ready issues and drops pull requests', async () => {
    const page1 = Array.from({ length: 100 }, (_, i) => issue(i + 1));
    page1[3] = issue(4, { pull_request: { url: 'x' } });
    const page2 = Array.from({ length: 5 }, (_, i) => issue(101 + i));
    nock(api)
      .get('/repos/o/r/issues')
      .query({ labels: 'agent-ready', state: 'open', per_page: '100' })
      .reply(200, page1, { Link: `<${api}/repositories/1/issues?page=2>; rel="next"` });
    nock(api).get('/repositories/1/issues').query({ page: '2' }).reply(200, page2);
    noBlockers(2); // 104 issues: blockers are read in batches of 100
    const issues = await forge.listReadyIssues('agent-ready');
    expect(issues.length).toBe(104);
    expect(issues.some((i) => i.number === 4)).toBe(false);
    expect(issues[0]).toEqual({
      number: 1,
      title: 't1',
      body: 'b1',
      author: 'alice',
      authorType: 'User',
      labels: ['agent-ready', 'plain'],
      createdAt: '2026-01-01T00:00:00Z',
      blockedBy: [],
    });
  });

  test('null issue body becomes an empty string', async () => {
    nock(api)
      .get('/repos/o/r/issues')
      .query(true)
      .reply(200, [issue(1, { body: null })]);
    noBlockers();
    expect((await forge.listReadyIssues('agent-ready'))[0]?.body).toBe('');
  });

  test('no ready issues makes no blocker query', async () => {
    nock(api).get('/repos/o/r/issues').query(true).reply(200, []);
    expect(await forge.listReadyIssues('agent-ready')).toEqual([]);
  });

  describe('native blockers', () => {
    const listOne = (n: number) =>
      nock(api)
        .get('/repos/o/r/issues')
        .query(true)
        .reply(200, [issue(n)]);

    test('listReadyIssues returns open blockers and ignores closed ones', async () => {
      listOne(5);
      nock(api)
        .post('/graphql')
        .reply(200, {
          data: {
            repository: {
              i5: blockerEntry(2, [
                { number: 7, state: 'OPEN' },
                { number: 8, state: 'CLOSED' },
                { number: 3, state: 'OPEN', repo: 'other/repo' },
              ]),
            },
          },
        });
      const [one] = await forge.listReadyIssues('agent-ready');
      expect(one?.blockedBy).toEqual(['#7', 'other/repo#3']);
    });

    test('counts blockers the token cannot see as unreadable', async () => {
      listOne(5);
      nock(api)
        .post('/graphql')
        .reply(200, {
          data: { repository: { i5: blockerEntry(2, [{ number: 7, state: 'OPEN' }]) } },
        });
      expect((await forge.listReadyIssues('agent-ready'))[0]?.blockedBy).toEqual([
        '#7',
        '1 unreadable blocker',
      ]);
    });

    test('a forbidden blocker node does not fail intake', async () => {
      listOne(5);
      nock(api)
        .post('/graphql')
        .reply(200, {
          data: { repository: { i5: blockerEntry(1, [null]) } },
          errors: [
            {
              type: 'FORBIDDEN',
              message: 'Resource not accessible',
              path: ['repository', 'i5', 'blockedBy', 'nodes', 0],
            },
          ],
        });
      expect((await forge.listReadyIssues('agent-ready'))[0]?.blockedBy).toEqual([
        '1 unreadable blocker',
      ]);
    });

    test('an error on the whole blocker list holds the issue instead of clearing it', async () => {
      listOne(5);
      nock(api)
        .post('/graphql')
        .reply(200, {
          data: { repository: { i5: null } },
          errors: [
            {
              message: 'Something went wrong while executing your query',
              path: ['repository', 'i5', 'blockedBy'],
            },
          ],
        });
      expect((await forge.listReadyIssues('agent-ready'))[0]?.blockedBy).toEqual([
        'unreadable blockers',
      ]);
    });

    test('a null blocker node list holds the issue', async () => {
      listOne(5);
      nock(api)
        .post('/graphql')
        .reply(200, {
          data: {
            repository: {
              i5: { issueDependenciesSummary: { blockedBy: 1 }, blockedBy: { nodes: null } },
            },
          },
          errors: [{ message: 'x', path: ['repository', 'i5', 'blockedBy', 'nodes'] }],
        });
      expect((await forge.listReadyIssues('agent-ready'))[0]?.blockedBy).toEqual([
        '1 unreadable blocker',
      ]);
    });

    test('an error outside blocker nodes fails intake', async () => {
      listOne(5);
      nock(api)
        .post('/graphql')
        .reply(200, {
          data: { repository: { i5: null } },
          errors: [{ type: 'NOT_FOUND', message: 'gone', path: ['repository', 'i5'] }],
        });
      await expect(forge.listReadyIssues('agent-ready')).rejects.toThrow();
    });

    test('listBlockedBy reads every link of one issue, open and closed, and counts unreadable ones', async () => {
      nock(api)
        .post('/graphql')
        .reply(200, {
          data: {
            repository: {
              i9: blockerEntry(3, [
                { number: 7, state: 'OPEN' },
                { number: 8, state: 'CLOSED' },
                { number: 3, state: 'OPEN', repo: 'other/repo' },
              ]),
            },
          },
        });
      expect(await forge.listBlockedBy(9)).toEqual({
        blockers: [
          { number: 7, repo: 'o/r', open: true },
          { number: 8, repo: 'o/r', open: false },
          { number: 3, repo: 'other/repo', open: true },
        ],
        unreadable: 1,
      });
    });

    test('addBlockedBy sends the mutation with both node ids', async () => {
      const bodies: { query: string; variables: Record<string, unknown> }[] = [];
      nock(api)
        .post('/graphql')
        .times(2)
        .reply(200, async (request: Request) => {
          const body = (await request.json()) as {
            query: string;
            variables: Record<string, unknown>;
          };
          bodies.push(body);
          return body.query.includes('mutation')
            ? { data: { addBlockedBy: { issue: { id: 'I_12' } } } }
            : { data: { repository: { issue: { id: 'I_12' }, blocker: { id: 'I_4' } } } };
        });
      await forge.addBlockedBy(12, 4);
      expect(bodies[0]?.query).toMatch(/issue: issue\(number: 12\)/);
      expect(bodies[0]?.query).toMatch(/blocker: issue\(number: 4\)/);
      expect(bodies[1]?.query).toMatch(
        /addBlockedBy\(input: \{ issueId: \$issueId, blockingIssueId: \$blockingIssueId \}\)/,
      );
      expect(bodies[1]?.variables).toEqual({ issueId: 'I_12', blockingIssueId: 'I_4' });
    });

    test('addBlockedBy: a link that already exists is success; any other error throws', async () => {
      const ids = { data: { repository: { issue: { id: 'I_12' }, blocker: { id: 'I_4' } } } };
      nock(api).post('/graphql').reply(200, ids);
      nock(api)
        .post('/graphql')
        .reply(200, {
          data: { addBlockedBy: null },
          errors: [{ type: 'UNPROCESSABLE', message: 'Blocked by issue already exists' }],
        });
      await expect(forge.addBlockedBy(12, 4)).resolves.toBeUndefined();

      nock(api).post('/graphql').reply(200, ids);
      nock(api)
        .post('/graphql')
        .reply(200, {
          data: { addBlockedBy: null },
          errors: [{ type: 'FORBIDDEN', message: 'Resource not accessible by integration' }],
        });
      await expect(forge.addBlockedBy(12, 4)).rejects.toThrow(/not accessible/);
    });
  });

  test('trusts write/maintain/admin only; 404 is untrusted, other errors throw', async () => {
    nock(api).get('/repos/o/r/collaborators/alice/permission').reply(200, { permission: 'write' });
    nock(api).get('/repos/o/r/collaborators/bob/permission').reply(200, { permission: 'read' });
    nock(api).get('/repos/o/r/collaborators/eve/permission').reply(500);
    nock(api).get('/repos/o/r/collaborators/mal/permission').reply(404);
    nock(api)
      .get('/repos/o/r/collaborators/maint/permission')
      .reply(200, { permission: 'write', role_name: 'maintain' });
    nock(api)
      .get('/repos/o/r/collaborators/trg/permission')
      .reply(200, { permission: 'read', role_name: 'triage' });
    nock(api)
      .get('/repos/o/r/collaborators/adm/permission')
      .reply(200, { permission: 'admin', role_name: 'admin' });
    expect(await forge.isTrusted('alice')).toBe(true);
    expect(await forge.isTrusted('bob')).toBe(false);
    await expect(forge.isTrusted('eve')).rejects.toThrow();
    expect(await forge.isTrusted('mal')).toBe(false);
    expect(await forge.isTrusted('maint')).toBe(true);
    expect(await forge.isTrusted('trg')).toBe(false);
    expect(await forge.isTrusted('adm')).toBe(true);
  });

  test('a maintainer has maintain or admin; write is not enough; 404 is not one', async () => {
    const perm = (login: string, body: Record<string, string>) =>
      nock(api).get(`/repos/o/r/collaborators/${login}/permission`).reply(200, body);
    perm('wr', { permission: 'write', role_name: 'write' });
    perm('maint', { permission: 'write', role_name: 'maintain' });
    perm('adm', { permission: 'admin', role_name: 'admin' });
    perm('legacy', { permission: 'write' });
    nock(api).get('/repos/o/r/collaborators/mal/permission').reply(404);
    nock(api).get('/repos/o/r/collaborators/eve/permission').reply(500);
    expect(await forge.isMaintainer('wr')).toBe(false);
    expect(await forge.isMaintainer('maint')).toBe(true);
    expect(await forge.isMaintainer('adm')).toBe(true);
    expect(await forge.isMaintainer('legacy')).toBe(false);
    expect(await forge.isMaintainer('mal')).toBe(false);
    await expect(forge.isMaintainer('eve')).rejects.toThrow();
  });

  test('findOrCreatePullRequest returns an existing PR for the head branch', async () => {
    nock(api)
      .get('/repos/o/r/pulls')
      .query({ head: 'o:agent/issue-7', state: 'open' })
      .reply(200, [{ number: 12, html_url: 'u' }]);
    expect(
      await forge.findOrCreatePullRequest({
        head: 'agent/issue-7',
        base: 'main',
        title: 't',
        body: 'b',
      }),
    ).toEqual({ number: 12, url: 'u', created: false });
  });

  test('findOrCreatePullRequest creates a PR when none is open', async () => {
    nock(api)
      .get('/repos/o/r/pulls')
      .query({ head: 'o:agent/issue-8', state: 'open' })
      .reply(200, []);
    nock(api)
      .post('/repos/o/r/pulls', {
        head: 'agent/issue-8',
        base: 'main',
        title: 't',
        body: 'Closes #8',
      })
      .reply(201, { number: 13, html_url: 'v' });
    expect(
      await forge.findOrCreatePullRequest({
        head: 'agent/issue-8',
        base: 'main',
        title: 't',
        body: 'Closes #8',
      }),
    ).toEqual({ number: 13, url: 'v', created: true });
  });

  describe('PR lifecycle reads and writes', () => {
    const pullJson = (n: number, extra: Record<string, unknown> = {}) => ({
      number: n,
      title: `pr${n}`,
      state: 'open',
      merged_at: null,
      user: { login: 'bot' },
      head: { sha: 'h1', ref: 'agent/issue-1', repo: { full_name: 'o/r' } },
      base: { ref: 'main' },
      ...extra,
    });
    const link = (path: string) => ({ Link: `<${api}${path}>; rel="next"` });

    test('viewerLogin is cached per instance', async () => {
      const f = new GitHubForge('o', 'r', 'tok');
      nock(api).get('/user').once().reply(200, { login: 'jm-bot' });
      expect(await f.viewerLogin()).toBe('jm-bot');
      expect(await f.viewerLogin()).toBe('jm-bot');
    });

    test('getPull maps merged, head repo and null headSha', async () => {
      nock(api)
        .get('/repos/o/r/pulls/5')
        .reply(
          200,
          pullJson(5, {
            state: 'closed',
            merged_at: '2026-01-01T00:00:00Z',
            head: { sha: null, ref: 'agent/issue-1', repo: null },
          }),
        );
      nock(api).get('/repos/o/r/pulls/6').reply(404, { message: 'Not Found' });
      expect(await forge.getPull(5)).toEqual({
        number: 5,
        title: 'pr5',
        state: 'closed',
        merged: true,
        headSha: null,
        headRef: 'agent/issue-1',
        headRepo: null,
        baseRef: 'main',
        author: 'bot',
        body: '',
        labels: [],
      });
      expect(await forge.getPull(6)).toBeNull();
    });

    test('getPull maps body and label names', async () => {
      nock(api)
        .get('/repos/o/r/pulls/7')
        .reply(200, pullJson(7, { body: 'text', labels: [{ name: 'jm:hold' }, { name: 'x' }] }));
      expect(await forge.getPull(7)).toMatchObject({ body: 'text', labels: ['jm:hold', 'x'] });
    });

    test('findOpenPullByHead uses owner:branch and rejects fork heads', async () => {
      nock(api)
        .get('/repos/o/r/pulls')
        .query({ head: 'o:agent/issue-1', state: 'open' })
        .reply(200, [
          pullJson(7, { head: { sha: 'f', ref: 'agent/issue-1', repo: { full_name: 'evil/r' } } }),
          pullJson(8),
        ]);
      nock(api)
        .get('/repos/o/r/pulls')
        .query({ head: 'o:agent/issue-2', state: 'open' })
        .reply(200, []);
      expect((await forge.findOpenPullByHead('agent/issue-1'))?.number).toBe(8);
      expect(await forge.findOpenPullByHead('agent/issue-2')).toBeNull();
    });

    test('listOpenAgentPulls paginates past 100', async () => {
      const mk = (i: number) =>
        pullJson(i, {
          head: {
            sha: 's',
            ref: i <= 120 ? `agent/issue-${i}` : `feat/${i}`,
            repo: { full_name: 'o/r' },
          },
        });
      const page1 = Array.from({ length: 100 }, (_, i) => mk(i + 1));
      const page2 = Array.from({ length: 50 }, (_, i) => mk(i + 101));
      page2.push(
        pullJson(999, { head: { sha: 's', ref: 'agent/fork', repo: { full_name: 'x/r' } } }),
      );
      nock(api)
        .get('/repos/o/r/pulls')
        .query({ state: 'open', per_page: '100' })
        .reply(200, page1, link('/repositories/1/pulls?page=2'));
      nock(api).get('/repositories/1/pulls').query({ page: '2' }).reply(200, page2);
      expect(await forge.listOpenAgentPulls('agent/')).toHaveLength(120);
    });

    test('getIssueState, getIssueLabels, branchSha', async () => {
      nock(api).get('/repos/o/r/issues/3').reply(200, { state: 'closed' });
      nock(api)
        .get('/repos/o/r/issues/3/labels')
        .query(true)
        .reply(200, [{ name: 'a' }, { name: 'b' }]);
      nock(api)
        .get('/repos/o/r/branches/agent%2Fissue-3')
        .reply(200, { commit: { sha: 'abc' } });
      nock(api).get('/repos/o/r/branches/gone').reply(404, { message: 'Not Found' });
      expect(await forge.getIssueState(3)).toBe('closed');
      expect(await forge.getIssueLabels(3)).toEqual(['a', 'b']);
      expect(await forge.branchSha('agent/issue-3')).toBe('abc');
      expect(await forge.branchSha('gone')).toBeNull();
    });

    test('compare maps ahead, behind and merge base', async () => {
      nock(api)
        .get('/repos/o/r/compare/main...agent%2Fissue-3')
        .query(true)
        .reply(200, {
          ahead_by: 2,
          behind_by: 1,
          base_commit: { sha: 'b1' },
          merge_base_commit: { sha: 'mb' },
        });
      expect(await forge.compare('main', 'agent/issue-3')).toEqual({
        aheadBy: 2,
        behindBy: 1,
        baseSha: 'b1',
        mergeBaseSha: 'mb',
      });
    });

    describe('firstParentCommits (#385)', () => {
      // A recorded compare response, trimmed to the fields read: main went b0 -> m1 (merging
      // feature commit f1, itself on f0) -> c2. GitHub lists every commit reachable from the head
      // and not from the base, oldest first, the feature branch's included.
      const c = (sha: string, message: string, parents: string[]) => ({
        sha,
        commit: { message },
        parents: parents.map((p) => ({ sha: p })),
      });
      const recorded = {
        status: 'ahead',
        ahead_by: 4,
        behind_by: 0,
        total_commits: 4,
        base_commit: { sha: 'b0' },
        merge_base_commit: { sha: 'b0' },
        commits: [
          c('f0', 'wip', ['b0']),
          c('f1', 'more wip', ['f0']),
          c('m1', 'Merge pull request #7 from o/agent/issue-3', ['b0', 'f1']),
          c('c2', 'feat: thing (#8)', ['m1']),
        ],
        files: [],
      };
      const answer = (body: unknown, basehead = 'b0...c2') =>
        nock(api)
          .get(`/repos/o/r/compare/${basehead}`)
          .query({ per_page: '250' })
          .reply(200, body as Record<string, unknown>);

      test("skips a merge commit's second parent, oldest first", async () => {
        answer(recorded);
        expect(await forge.firstParentCommits('b0', 'c2', 10)).toEqual({
          commits: [
            { sha: 'm1', message: 'Merge pull request #7 from o/agent/issue-3' },
            { sha: 'c2', message: 'feat: thing (#8)' },
          ],
          complete: true,
        });
      });

      test('honours max, keeping the oldest', async () => {
        answer(recorded);
        expect(await forge.firstParentCommits('b0', 'c2', 1)).toEqual({
          commits: [{ sha: 'm1', message: 'Merge pull request #7 from o/agent/issue-3' }],
          complete: true,
        });
      });

      test('an unreachable base gives complete: false', async () => {
        // History rewritten: the head no longer descends from the base (a diverged compare).
        answer(
          {
            ...recorded,
            status: 'diverged',
            behind_by: 1,
            merge_base_commit: { sha: 'r0' },
            commits: [c('r1', 'rewritten', ['r0']), c('c2', 'feat: thing (#8)', ['r1'])],
          },
          'old...c2',
        );
        expect(await forge.firstParentCommits('old', 'c2', 5)).toEqual({
          commits: [],
          complete: false,
        });
        // More than one page between them: the head is not in the listed commits.
        answer({ ...recorded, commits: recorded.commits.slice(0, 2), total_commits: 300 });
        expect((await forge.firstParentCommits('b0', 'c2', 5)).complete).toBe(false);
        // A base GitHub no longer has.
        nock(api).get('/repos/o/r/compare/gone...c2').query(true).reply(404, {});
        expect(await forge.firstParentCommits('gone', 'c2', 5)).toEqual({
          commits: [],
          complete: false,
        });
      });

      test('the same base and head is complete with no commits, and asks nothing', async () => {
        expect(await forge.firstParentCommits('c2', 'c2', 5)).toEqual({
          commits: [],
          complete: true,
        });
      });
    });

    describe('changeDigest', () => {
      const file = (name: string, patch = `@@ -1 +1 @@\n-old ${name}\n+new ${name}`) => ({
        filename: name,
        status: 'modified',
        patch,
      });
      const answer = (files: CompareFile[] | undefined, basehead = 'main...h1') =>
        nock(api)
          .get(`/repos/o/r/compare/${basehead}`)
          .query(true)
          .reply(200, {
            ahead_by: 1,
            behind_by: 0,
            base_commit: { sha: 'b1' },
            merge_base_commit: { sha: 'mb' },
            ...(files ? { files } : {}),
          });
      const digestOf = async (files: CompareFile[] | undefined) => {
        answer(files);
        return forge.changeDigest('main', 'h1');
      };

      test('reads the three-dot comparison from the merge base to head', async () => {
        answer([file('a.ts')], 'main...agent%2Fissue-3');
        const d = await forge.changeDigest('main', 'agent/issue-3');
        expect(d.complete).toBe(true);
        expect(d.digest).toMatch(/^[0-9a-f]{64}$/);
      });

      test('is stable under file order', async () => {
        const one = await digestOf([file('a.ts'), file('b.ts'), file('c.ts')]);
        const two = await digestOf([file('c.ts'), file('a.ts'), file('b.ts')]);
        expect(one.complete).toBe(true);
        expect(two).toEqual(one);
      });

      test('changes when one line of one patch changes', async () => {
        const one = await digestOf([file('a.ts'), file('b.ts')]);
        const two = await digestOf([
          file('a.ts'),
          file('b.ts', '@@ -1 +1 @@\n-old b.ts\n+newer b.ts'),
        ]);
        expect(two.complete).toBe(true);
        expect(two.digest).not.toBe(one.digest);
      });

      test('changes when a file is renamed (previousPath)', async () => {
        const one = await digestOf([
          { ...file('a.ts'), status: 'renamed', previous_filename: 'x.ts' },
        ]);
        const two = await digestOf([
          { ...file('a.ts'), status: 'renamed', previous_filename: 'y.ts' },
        ]);
        const plain = await digestOf([file('a.ts')]);
        expect(new Set([one.digest, two.digest, plain.digest]).size).toBe(3);
      });

      test('changes with the status', async () => {
        const one = await digestOf([file('a.ts')]);
        const two = await digestOf([{ ...file('a.ts'), status: 'added' }]);
        expect(two.digest).not.toBe(one.digest);
      });

      test('is incomplete when a field holds NUL, so no record boundary can move', async () => {
        expect(await digestOf([file('a', 'x\0b'), file('c', 'y')])).toEqual({
          digest: '',
          strict: '',
          complete: false,
        });
      });

      test('is incomplete for a 300-file response', async () => {
        const many = Array.from({ length: 300 }, (_, i) => file(`f${i}.ts`));
        expect(await digestOf(many)).toEqual({ digest: '', strict: '', complete: false });
      });

      test('is incomplete when a file has no patch', async () => {
        const binary = { filename: 'logo.png', status: 'modified' };
        expect(await digestOf([file('a.ts'), binary])).toEqual({
          digest: '',
          strict: '',
          complete: false,
        });
      });

      test('is incomplete when the response has no file list', async () => {
        expect(await digestOf(undefined)).toEqual({ digest: '', strict: '', complete: false });
      });

      test('the same changed lines with shifted line numbers and context give one digest', async () => {
        answer(githubCompare(BASE_MOVE.before).files);
        const before = await forge.changeDigest('main', 'h1');
        answer(githubCompare(BASE_MOVE.shifted).files);
        const shifted = await forge.changeDigest('main', 'h1');
        expect(shifted.digest).toBe(before.digest);
        // The edited context line tells them apart on the strict comparison (#1037).
        expect(shifted.strict).not.toBe(before.strict);
        answer(githubCompare(BASE_MOVE.changedLine).files);
        expect((await forge.changeDigest('main', 'h1')).digest).not.toBe(before.digest);
      });
    });

    describe('forgeMadeHead (#1037)', () => {
      const FROM = 'a'.repeat(40);
      const BASE = 'b'.repeat(40);
      const HEAD = 'c'.repeat(40);
      const webFlow = { name: 'GitHub', email: 'noreply@github.com', date: '2026-12-01T00:00:00Z' };
      const commit = (o: Record<string, unknown> = {}) => ({
        sha: HEAD,
        parents: [{ sha: FROM }, { sha: BASE }],
        committer: webFlow,
        author: { name: 'someone', email: 'someone@example.com', date: '2026-12-01T00:00:00Z' },
        verification: { verified: true, reason: 'valid', signature: 'sig', payload: 'p' },
        ...o,
      });
      const answer = (body: unknown, status = 200) =>
        nock(api)
          .get(`/repos/o/r/git/commits/${HEAD}`)
          .reply(status, body as nock.Body);

      test("GitHub's verified web-flow merge of the head and a recorded base is forge-made", async () => {
        const scope = answer(commit());
        expect(await forge.forgeMadeHead(HEAD, FROM, ['e'.repeat(40), BASE])).toBe(true);
        expect(scope.isDone()).toBe(true);
      });

      test('wrong parents are not forge-made', async () => {
        const cases = [
          [{ sha: FROM }],
          [{ sha: BASE }, { sha: FROM }],
          [{ sha: FROM }, { sha: 'd'.repeat(40) }],
          [{ sha: 'd'.repeat(40) }, { sha: BASE }],
          [{ sha: FROM }, { sha: BASE }, { sha: 'd'.repeat(40) }],
        ];
        for (const parents of cases) {
          answer(commit({ parents }));
          expect(await forge.forgeMadeHead(HEAD, FROM, [BASE])).toBe(false);
        }
      });

      test('an unverified signature (an amended merge) is not forge-made', async () => {
        answer(commit({ verification: { verified: false, reason: 'unsigned', signature: null } }));
        expect(await forge.forgeMadeHead(HEAD, FROM, [BASE])).toBe(false);
        answer(commit({ verification: undefined }));
        expect(await forge.forgeMadeHead(HEAD, FROM, [BASE])).toBe(false);
      });

      test('a committer other than GitHub is not forge-made, verified or not', async () => {
        const others = [
          { ...webFlow, name: 'agent' },
          { ...webFlow, email: 'agent@example.com' },
        ];
        for (const committer of others) {
          answer(commit({ committer }));
          expect(await forge.forgeMadeHead(HEAD, FROM, [BASE])).toBe(false);
        }
      });

      test('a failed read rejects, and no recorded base asks nothing', async () => {
        answer({ message: 'Server Error' }, 500);
        await expect(forge.forgeMadeHead(HEAD, FROM, [BASE])).rejects.toBeDefined();
        expect(await forge.forgeMadeHead(HEAD, FROM, [])).toBe(false);
      });
    });

    test('listPullFiles paginates and keeps previousPath', async () => {
      const f = (i: number) => ({ filename: `f${i}`, status: 'modified' });
      const page1 = Array.from({ length: 100 }, (_, i) => f(i));
      nock(api)
        .get('/repos/o/r/pulls/5/files')
        .query({ per_page: '100' })
        .reply(200, page1, link('/repositories/1/pulls/5/files?page=2'));
      nock(api)
        .get('/repositories/1/pulls/5/files')
        .query({ page: '2' })
        .reply(200, [{ filename: 'new.ts', previous_filename: 'old.ts', status: 'renamed' }]);
      const res = await forge.listPullFiles(5);
      expect(res.complete).toBe(true);
      expect(res.files).toHaveLength(101);
      expect(res.files[0]).toEqual({ path: 'f0' });
      expect(res.files[100]).toEqual({ path: 'new.ts', previousPath: 'old.ts' });
    });

    describe('rerunFailedChecks (#420)', () => {
      const job = (name: string, conclusion: string | null) => ({
        name,
        status: conclusion === null ? 'in_progress' : 'completed',
        conclusion,
      });
      const runs = (ids: number[], status: (id: number) => string = () => 'completed') =>
        nock(api)
          .get('/repos/o/r/actions/runs')
          .query((q) => q.head_sha === 'sha1')
          .reply(200, {
            total_count: ids.length,
            workflow_runs: ids.map((id) => ({ id, status: status(id) })),
          });
      const jobs = (id: number, js: unknown[]) =>
        nock(api)
          .get(`/repos/o/r/actions/runs/${id}/jobs`)
          .query(true)
          .reply(200, { total_count: js.length, jobs: js });

      test('re-runs the failed jobs of each run with a failed job of a named check, once', async () => {
        runs([11, 12, 13]);
        jobs(11, [job('images', 'failure'), job('lint', 'success')]);
        jobs(12, [job('lint', 'failure')]);
        jobs(13, [job('images', 'success')]);
        const post = nock(api).post('/repos/o/r/actions/runs/11/rerun-failed-jobs').reply(201, {});
        expect(await forge.rerunFailedChecks(5, 'sha1', ['images'])).toEqual({
          runIds: [11],
          running: false,
        });
        expect(post.isDone()).toBe(true);
      });

      test('no failed run of a named check: no POST', async () => {
        runs([11]);
        jobs(11, [job('images', 'success')]);
        expect(await forge.rerunFailedChecks(5, 'sha1', ['images'])).toEqual({
          runIds: [],
          running: false,
        });
      });

      test('a matching run still in progress with a failed job (#772) → running, no POST', async () => {
        runs([11], () => 'in_progress');
        jobs(11, [job('images', 'failure'), job('lint', null)]);
        // No POST is mocked and the network is off: a POST would reject.
        expect(await forge.rerunFailedChecks(5, 'sha1', ['images'])).toEqual({
          runIds: [],
          running: true,
        });
        expect(nock.pendingMocks()).toEqual([]);
      });

      test('two matching runs, one completed and one in progress (#772) → no POST', async () => {
        runs([11, 12], (id) => (id === 11 ? 'completed' : 'in_progress'));
        jobs(11, [job('images', 'failure')]);
        jobs(12, [job('images', 'failure')]);
        expect(await forge.rerunFailedChecks(5, 'sha1', ['images'])).toEqual({
          runIds: [],
          running: true,
        });
        expect(nock.pendingMocks()).toEqual([]);
      });

      test('a run in progress that does not match does not hold back the re-run (#772)', async () => {
        runs([11, 12], (id) => (id === 11 ? 'completed' : 'in_progress'));
        jobs(11, [job('images', 'failure')]);
        jobs(12, [job('lint', null)]);
        const post = nock(api).post('/repos/o/r/actions/runs/11/rerun-failed-jobs').reply(201, {});
        expect(await forge.rerunFailedChecks(5, 'sha1', ['images'])).toEqual({
          runIds: [11],
          running: false,
        });
        expect(post.isDone()).toBe(true);
      });

      test('a POST refused 403 "already running" (#772) → running', async () => {
        runs([11]);
        jobs(11, [job('images', 'failure')]);
        nock(api)
          .post('/repos/o/r/actions/runs/11/rerun-failed-jobs')
          .reply(403, { message: 'This workflow is already running' });
        expect(await forge.rerunFailedChecks(5, 'sha1', ['images'])).toEqual({
          runIds: [],
          running: true,
        });
      });

      test('an earlier run re-run, then a POST refused 403 "already running" (#925) → the re-run run is reported', async () => {
        runs([11, 12]);
        jobs(11, [job('images', 'failure')]);
        jobs(12, [job('images', 'failure')]);
        const first = nock(api).post('/repos/o/r/actions/runs/11/rerun-failed-jobs').reply(201, {});
        nock(api)
          .post('/repos/o/r/actions/runs/12/rerun-failed-jobs')
          .reply(403, { message: 'This workflow is already running' });
        const out = await forge.rerunFailedChecks(5, 'sha1', ['images']);
        expect(first.isDone()).toBe(true);
        expect(nock.pendingMocks()).toEqual([]);
        expect(out).toEqual({ runIds: [11], running: true });
      });

      test('a refused re-run rejects with its status', async () => {
        runs([11]);
        jobs(11, [job('images', 'failure')]);
        nock(api)
          .post('/repos/o/r/actions/runs/11/rerun-failed-jobs')
          .reply(403, { message: 'Resource not accessible by personal access token' });
        await expect(forge.rerunFailedChecks(5, 'sha1', ['images'])).rejects.toMatchObject({
          status: 403,
        });
      });
    });

    describe('checkAnnotations (#652)', () => {
      const ann = (i: number, level: string) => ({
        path: `src/f${i}.ts`,
        start_line: i,
        end_line: i,
        annotation_level: level,
        title: `t${i}`,
        message: `m${i}`,
        raw_details: null,
      });

      test('keeps only failure-level annotations, mapped', async () => {
        nock(api)
          .get('/repos/o/r/check-runs/77/annotations')
          .query(true)
          .reply(200, [ann(1, 'warning'), ann(2, 'failure'), ann(3, 'notice')]);
        expect(await forge.checkAnnotations(77)).toEqual([
          { path: 'src/f2.ts', startLine: 2, level: 'failure', title: 't2', message: 'm2' },
        ]);
      });

      test('caps the list at 20', async () => {
        const all = Array.from({ length: 30 }, (_, i) => ann(i + 1, 'failure'));
        nock(api).get('/repos/o/r/check-runs/77/annotations').query(true).reply(200, all);
        const got = await forge.checkAnnotations(77);
        expect(got).toHaveLength(20);
        expect(got[19]?.startLine).toBe(20);
      });

      test('an error rejects', async () => {
        nock(api).get('/repos/o/r/check-runs/77/annotations').query(true).reply(500, {});
        await expect(forge.checkAnnotations(77)).rejects.toMatchObject({ status: 500 });
      });
    });

    describe('actionsJob (#990)', () => {
      test("reads the job of an Actions check run's id: its labels and page", async () => {
        nock(api)
          .get('/repos/o/r/actions/jobs/2')
          .reply(200, {
            id: 2,
            labels: ['self-hosted', 'macOS', 'ARM64'],
            html_url: 'https://github.com/o/r/actions/runs/1/job/2',
          });
        expect(await forge.actionsJob(2)).toEqual({
          labels: ['self-hosted', 'macOS', 'ARM64'],
          url: 'https://github.com/o/r/actions/runs/1/job/2',
        });
      });

      test('a refused read rejects with its status', async () => {
        nock(api).get('/repos/o/r/actions/jobs/2').reply(403, { message: 'nope' });
        await expect(forge.actionsJob(2)).rejects.toMatchObject({ status: 403 });
      });
    });

    describe('checksFor', () => {
      const run = (name: string, status: string, conclusion: string | null) => ({
        name,
        status,
        conclusion,
      });
      const mock = (runs: unknown[], statuses: unknown[]) => {
        nock(api)
          .get('/repos/o/r/commits/sha1/check-runs')
          .query(true)
          .reply(200, { total_count: runs.length, check_runs: runs });
        nock(api)
          .get('/repos/o/r/commits/sha1/status')
          .query(true)
          .reply(200, { state: 'pending', statuses });
      };

      // GitHub never lets a fine-grained token read check runs; Actions jobs carry the same names.
      const refuseCheckRuns = () =>
        nock(api)
          .get('/repos/o/r/commits/sha1/check-runs')
          .query(true)
          .reply(403, { message: 'Resource not accessible by personal access token' });
      const statusesOnly = (statuses: unknown[]) =>
        nock(api)
          .get('/repos/o/r/commits/sha1/status')
          .query(true)
          .reply(200, { state: 'pending', statuses });

      test('a refused check-runs read falls back to the Actions jobs for the commit', async () => {
        refuseCheckRuns();
        nock(api)
          .get('/repos/o/r/actions/runs')
          .query((q) => q.head_sha === 'sha1')
          .reply(200, { total_count: 2, workflow_runs: [{ id: 11 }, { id: 12 }] });
        nock(api)
          .get('/repos/o/r/actions/runs/11/jobs')
          .query(true)
          .reply(200, { total_count: 1, jobs: [run('preflight', 'completed', 'success')] });
        nock(api)
          .get('/repos/o/r/actions/runs/12/jobs')
          .query(true)
          .reply(200, { total_count: 1, jobs: [run('unblock', 'in_progress', null)] });
        statusesOnly([{ context: 'ci/x', state: 'success' }]);
        expect(await forge.checksFor('sha1')).toEqual({
          state: 'pending',
          names: ['preflight', 'unblock', 'ci/x'],
          failed: [],
        });
      });

      test('jobs no runner has picked up are reported as queued', async () => {
        refuseCheckRuns();
        nock(api)
          .get('/repos/o/r/actions/runs')
          .query(true)
          .reply(200, { total_count: 1, workflow_runs: [{ id: 11 }] });
        nock(api)
          .get('/repos/o/r/actions/runs/11/jobs')
          .query(true)
          .reply(200, {
            total_count: 5,
            jobs: [
              run('preflight', 'queued', null),
              run('guard', 'waiting', null),
              run('lint', 'in_progress', null),
              run('build', 'queued', null),
              run('preflight', 'queued', null),
            ],
          });
        statusesOnly([]);
        expect(await forge.checksFor('sha1')).toEqual({
          state: 'pending',
          names: ['preflight', 'guard', 'lint', 'build', 'preflight'],
          failed: [],
          queued: ['build', 'preflight'], // de-duplicated, sorted; `waiting` is an approval hold
        });
      });

      test('a failed Actions job fails the checks through the fallback', async () => {
        refuseCheckRuns();
        nock(api)
          .get('/repos/o/r/actions/runs')
          .query(true)
          .reply(200, { total_count: 1, workflow_runs: [{ id: 11 }] });
        nock(api)
          .get('/repos/o/r/actions/runs/11/jobs')
          .query(true)
          .reply(200, { total_count: 1, jobs: [run('preflight', 'completed', 'failure')] });
        statusesOnly([]);
        expect((await forge.checksFor('sha1')).state).toBe('failure');
      });

      test('when the fallback is refused too, the read fails as before', async () => {
        refuseCheckRuns();
        nock(api).get('/repos/o/r/actions/runs').query(true).reply(403, { message: 'nope' });
        await expect(forge.checksFor('sha1')).rejects.toMatchObject({ status: 403 });
      });

      test('combines check runs and statuses', async () => {
        mock([run('build', 'completed', 'success')], [{ context: 'ci/x', state: 'success' }]);
        expect(await forge.checksFor('sha1')).toEqual({
          state: 'success',
          names: ['build', 'ci/x'],
          failed: [],
        });
        mock([run('build', 'completed', 'success'), run('slow', 'in_progress', null)], []);
        expect((await forge.checksFor('sha1')).state).toBe('pending');
        mock([run('build', 'queued', null)], [{ context: 'ci/x', state: 'error' }]);
        expect(await forge.checksFor('sha1')).toEqual({
          state: 'failure',
          names: ['build', 'ci/x'],
          failed: [{ name: 'ci/x', conclusion: 'error' }],
          queued: ['build'],
        });
        mock([run('lint', 'completed', 'timed_out'), run('slow', 'queued', null)], []);
        expect((await forge.checksFor('sha1')).state).toBe('failure');
        mock(
          [run('opt', 'completed', 'skipped'), run('n', 'completed', 'neutral')],
          [{ context: 'ci/y', state: 'pending' }],
        );
        expect((await forge.checksFor('sha1')).state).toBe('pending');
      });

      test('none when both are empty', async () => {
        mock([], []);
        expect(await forge.checksFor('sha1')).toEqual({ state: 'none', names: [], failed: [] });
      });

      test('lists failed check runs and statuses, sorted by name and de-duplicated', async () => {
        mock(
          [
            run('c', 'completed', 'failure'),
            run('b', 'completed', 'success'),
            run('a', 'completed', 'cancelled'),
            run('c', 'completed', 'failure'),
          ],
          [{ context: 'd', state: 'error' }],
        );
        const facts = await forge.checksFor('sha1');
        expect(facts.state).toBe('failure');
        expect(facts.failed).toEqual([
          { name: 'a', conclusion: 'cancelled' },
          { name: 'c', conclusion: 'failure' },
          { name: 'd', conclusion: 'error' },
        ]);
        mock([run('a', 'completed', 'success'), run('b', 'completed', 'success')], []);
        expect((await forge.checksFor('sha1')).failed).toEqual([]);
      });

      test('failed check runs carry their id and app; statuses and passing runs do not (#652)', async () => {
        mock(
          [
            {
              id: 77,
              app: { slug: 'github-advanced-security' },
              ...run('CodeQL', 'completed', 'failure'),
            },
            { id: 78, app: { slug: 'github-actions' }, ...run('ci', 'completed', 'success') },
          ],
          [{ context: 'ci/x', state: 'failure' }],
        );
        const facts = await forge.checksFor('sha1');
        expect(facts.failed).toEqual([
          {
            name: 'CodeQL',
            conclusion: 'failure',
            checkRunId: 77,
            app: 'github-advanced-security',
          },
          { name: 'ci/x', conclusion: 'failure' },
        ]);
        expect(Object.keys(facts.failed[1] ?? {})).toEqual(['name', 'conclusion']);
      });

      test('the Actions-jobs fallback leaves checkRunId and app unset (#652)', async () => {
        refuseCheckRuns();
        nock(api)
          .get('/repos/o/r/actions/runs')
          .query(true)
          .reply(200, { total_count: 1, workflow_runs: [{ id: 11 }] });
        nock(api)
          .get('/repos/o/r/actions/runs/11/jobs')
          .query(true)
          .reply(200, {
            total_count: 1,
            jobs: [{ id: 99, ...run('preflight', 'completed', 'failure') }],
          });
        statusesOnly([]);
        const facts = await forge.checksFor('sha1');
        expect(facts.failed).toEqual([{ name: 'preflight', conclusion: 'failure' }]);
        expect(Object.keys(facts.failed[0] ?? {})).toEqual(['name', 'conclusion']);
      });

      test("the Actions-jobs fallback carries each failed job's runner and page (#990)", async () => {
        refuseCheckRuns();
        nock(api)
          .get('/repos/o/r/actions/runs')
          .query(true)
          .reply(200, { total_count: 1, workflow_runs: [{ id: 11 }] });
        nock(api)
          .get('/repos/o/r/actions/runs/11/jobs')
          .query(true)
          .reply(200, {
            total_count: 2,
            jobs: [
              {
                id: 2,
                labels: ['self-hosted', 'macOS', 'ARM64'],
                html_url: 'https://github.com/o/r/actions/runs/11/job/2',
                ...run('preflight', 'completed', 'failure'),
              },
              {
                id: 3,
                labels: ['ubuntu-latest'],
                html_url: 'https://github.com/o/r/actions/runs/11/job/3',
                ...run('preflight', 'completed', 'failure'),
              },
            ],
          });
        statusesOnly([]);
        const facts = await forge.checksFor('sha1');
        // Two jobs of one name on two runners are two failures, each with its own runner.
        expect(facts.failed).toEqual([
          {
            name: 'preflight',
            conclusion: 'failure',
            runner: { os: 'macOS', labels: ['self-hosted', 'macOS', 'ARM64'] },
            url: 'https://github.com/o/r/actions/runs/11/job/2',
          },
          {
            name: 'preflight',
            conclusion: 'failure',
            runner: { os: 'Linux', labels: ['ubuntu-latest'] },
            url: 'https://github.com/o/r/actions/runs/11/job/3',
          },
        ]);
      });

      test('two failed check runs of one name are both kept; one run listed twice is one (#990)', async () => {
        mock(
          [
            { id: 5, app: { slug: 'github-actions' }, ...run('preflight', 'completed', 'failure') },
            { id: 6, app: { slug: 'github-actions' }, ...run('preflight', 'completed', 'failure') },
            { id: 6, app: { slug: 'github-actions' }, ...run('preflight', 'completed', 'failure') },
          ],
          [],
        );
        expect((await forge.checksFor('sha1')).failed.map((f) => f.checkRunId)).toEqual([5, 6]);
      });

      test('failed is empty while the checks are not failing', async () => {
        mock([run('a', 'completed', 'cancelled')], []);
        expect((await forge.checksFor('sha1')).state).toBe('failure');
        mock([run('a', 'completed', 'success'), run('b', 'in_progress', null)], []);
        expect(await forge.checksFor('sha1')).toMatchObject({ state: 'pending', failed: [] });
      });
    });

    test('getFileAt reads the raw file (any size) and returns null on 404', async () => {
      const big = 'x'.repeat(2 * 1024 * 1024);
      nock(api, { reqheaders: { accept: 'application/vnd.github.raw' } })
        .get('/repos/o/r/contents/a/b.txt')
        .query({ ref: 'main' })
        .reply(200, big, { 'content-type': 'application/vnd.github.raw; charset=utf-8' });
      nock(api).get('/repos/o/r/contents/nope').query({ ref: 'main' }).reply(404, { message: 'x' });
      expect(await forge.getFileAt('main', 'a/b.txt')).toBe(big);
      expect(await forge.getFileAt('main', 'nope')).toBeNull();
    });

    test('getFileAt is null for a directory and decodes a binary file', async () => {
      nock(api)
        .get('/repos/o/r/contents/dir')
        .query({ ref: 'main' })
        .reply(200, [{ type: 'file', name: 'a' }]);
      nock(api)
        .get('/repos/o/r/contents/bun.lockb')
        .query({ ref: 'main' })
        .reply(200, Buffer.from('bin'), { 'content-type': 'application/octet-stream' });
      expect(await forge.getFileAt('main', 'dir')).toBeNull();
      expect(await forge.getFileAt('main', 'bun.lockb')).toBe('bin');
    });

    describe('reviews', () => {
      const rv = (id: number, login: string, body: string, state = 'APPROVED') => ({
        id,
        user: { login },
        state,
        commit_id: 'c1',
        body,
        submitted_at: '2026-01-01T00:00:00Z',
      });

      test('listReviews paginates past 100', async () => {
        const page1 = Array.from({ length: 100 }, (_, i) => rv(i + 1, 'x', ''));
        nock(api)
          .get('/repos/o/r/pulls/5/reviews')
          .query({ per_page: '100' })
          .reply(200, page1, link('/repositories/1/pulls/5/reviews?page=2'));
        nock(api)
          .get('/repositories/1/pulls/5/reviews')
          .query({ page: '2' })
          .reply(200, [rv(101, 'y', 'b', 'CHANGES_REQUESTED')]);
        const all = await forge.listReviews(5);
        expect(all).toHaveLength(101);
        expect(all[100]).toEqual({
          id: 101,
          author: 'y',
          state: 'CHANGES_REQUESTED',
          commitId: 'c1',
          body: 'b',
          submittedAt: '2026-01-01T00:00:00Z',
        });
      });

      test('findReviewByMarker ignores other authors and non-final markers', async () => {
        const f = new GitHubForge('o', 'r', 'tok');
        nock(api).get('/user').reply(200, { login: 'jm-bot' });
        nock(api)
          .get('/repos/o/r/pulls/5/reviews')
          .query(true)
          .reply(200, [
            rv(1, 'other', 'text\n<!-- jm:op:k1 -->'),
            rv(2, 'jm-bot', '<!-- jm:op:k1 -->\nmore text'),
            rv(3, 'jm-bot', 'text\n<!-- jm:op:k1 -->\n'),
          ]);
        nock(api).get('/repos/o/r/pulls/5/reviews').query(true).reply(200, []);
        expect(await f.findReviewByMarker(5, '<!-- jm:op:k1 -->')).toEqual({ id: 3 });
        expect(await f.findReviewByMarker(5, '<!-- jm:op:k1 -->')).toBeNull();
      });

      test('createReview posts event, body and commit_id', async () => {
        nock(api)
          .post(
            '/repos/o/r/pulls/5/reviews',
            (b) => b.event === 'APPROVE' && b.body === 'ok' && b.commit_id === 'abc',
          )
          .reply(200, { id: 77 });
        expect(
          await forge.createReview(5, { event: 'APPROVE', body: 'ok', commitId: 'abc' }),
        ).toEqual({
          id: 77,
        });
      });
    });

    describe('merge', () => {
      const m = { sha: 'abc', method: 'squash' as const, title: 'T', message: 'Closes #3' };

      test('is pinned to sha and sets title and message', async () => {
        nock(api)
          .put(
            '/repos/o/r/pulls/5/merge',
            (b) =>
              b.sha === 'abc' &&
              b.merge_method === 'squash' &&
              b.commit_title === 'T' &&
              b.commit_message === 'Closes #3',
          )
          .reply(200, { merged: true, sha: 'm1' });
        expect(await forge.merge(5, m)).toEqual({ merged: true, sha: 'm1' });
      });

      test('adapter errors carry status', async () => {
        nock(api).put(/merge/).reply(405, { message: 'Base branch was modified' });
        await expect(forge.merge(5, m)).rejects.toMatchObject({ status: 405 });
      });
    });

    describe('updateBranch', () => {
      const url = '/repos/o/r/pulls/5/update-branch';

      test('sends expected_head_sha and maps 202 to updated', async () => {
        nock(api)
          .put(url, (b) => b.expected_head_sha === 'aaa' && Object.keys(b).length === 1)
          .reply(202, { message: 'Updating pull request branch.', url: 'https://x' });
        expect(await forge.updateBranch(5, 'aaa')).toEqual({ kind: 'updated' });
      });

      test('a 422 naming a merge conflict is conflict', async () => {
        nock(api).put(url).reply(422, { message: 'merge conflict between base and head' });
        expect(await forge.updateBranch(5, 'aaa')).toEqual({ kind: 'conflict' });
      });

      test('a 422 naming the expected head is head_moved', async () => {
        nock(api)
          .put(url)
          .reply(422, { message: "expected head sha didn't match current head ref." });
        expect(await forge.updateBranch(5, 'aaa')).toEqual({ kind: 'head_moved' });
      });

      test.each([
        [422, 'Validation Failed'],
        [403, 'Resource not accessible by integration'],
        [404, 'Not Found'],
        [500, 'Server Error'],
      ])('any other answer (%i %s) throws with its status', async (status, message) => {
        nock(api).put(url).reply(status, { message });
        await expect(forge.updateBranch(5, 'aaa')).rejects.toMatchObject({ status });
      });

      test('a 2xx other than 202 throws', async () => {
        nock(api).put(url).reply(200, { message: 'ok' });
        await expect(forge.updateBranch(5, 'aaa')).rejects.toThrow(/update-branch answered 200/);
      });
    });

    describe('getBranchRules', () => {
      const rulesUrl = '/repos/o/r/rules/branches/main';
      const prRule = (id: number, count = 1, stale = true) => ({
        type: 'pull_request',
        ruleset_id: id,
        parameters: {
          required_approving_review_count: count,
          dismiss_stale_reviews_on_push: stale,
        },
      });
      const checksRule = (id: number, checks: { context: string; integration_id?: number }[]) => ({
        type: 'required_status_checks',
        ruleset_id: id,
        parameters: { required_status_checks: checks },
      });
      const rulesetUrl = (id: number) => `/repos/o/r/rulesets/${id}`;
      const mockRuleset = (id: number, body: Record<string, unknown>) =>
        nock(api).get(rulesetUrl(id)).query({ includes_parents: 'true' }).reply(200, body);
      const mockViewer = (permission: string) => {
        nock(api).get('/user').reply(200, { login: 'jm-bot' });
        nock(api)
          .get('/repos/o/r/collaborators/jm-bot/permission')
          .reply(200, { permission, role_name: permission });
      };
      const fresh = () => new GitHubForge('o', 'r', 'tok');

      test('reads approvals, stale dismissal, checks and bypass', async () => {
        nock(api)
          .get(rulesUrl)
          .query(true)
          .reply(200, [
            prRule(1, 2, true),
            checksRule(1, [{ context: 'build', integration_id: 15368 }]),
            { type: 'deletion', ruleset_id: 1 },
          ]);
        mockRuleset(1, { enforcement: 'active', current_user_can_bypass: 'never' });
        mockViewer('write');
        expect(await fresh().getBranchRules('main')).toEqual({
          kind: 'ok',
          rules: {
            requiredApprovals: 2,
            dismissStaleOnPush: true,
            requiredChecks: ['build'],
            unpinnedChecks: [],
            viewerCanBypass: false,
            bypass: [{ rulesetId: 1, name: '', restrictUpdatesOnly: false, can: 'no' }],
            viewerIsAdmin: false,
            requiresPullRequest: true,
            requireCodeOwnerReview: false,
          },
        });
      });

      test('an ok read never carries approvalRules', async () => {
        nock(api)
          .get(rulesUrl)
          .query(true)
          .reply(200, [prRule(1, 1, true)]);
        mockRuleset(1, { enforcement: 'active', current_user_can_bypass: 'never' });
        mockViewer('write');
        const read = await fresh().getBranchRules('main');
        if (read.kind !== 'ok') throw new Error('not ok');
        expect('approvalRules' in read.rules).toBe(false);
      });

      test('reads a code-owner review requirement, and no PR rule as requiresPullRequest false', async () => {
        nock(api)
          .get(rulesUrl)
          .query(true)
          .reply(200, [
            {
              type: 'pull_request',
              ruleset_id: 1,
              parameters: { required_approving_review_count: 1, require_code_owner_review: true },
            },
          ]);
        mockRuleset(1, { enforcement: 'active', current_user_can_bypass: 'never' });
        mockViewer('write');
        expect(await fresh().getBranchRules('main')).toMatchObject({
          kind: 'ok',
          rules: { requiresPullRequest: true, requireCodeOwnerReview: true },
        });
        nock(api)
          .get(rulesUrl)
          .query(true)
          .reply(200, [checksRule(1, [{ context: 'ci', integration_id: 1 }])]);
        mockRuleset(1, { enforcement: 'active', current_user_can_bypass: 'never' });
        mockViewer('write');
        expect(await fresh().getBranchRules('main')).toMatchObject({
          kind: 'ok',
          rules: { requiresPullRequest: false, requireCodeOwnerReview: false },
        });
      });

      test('reports merge-queue and required-deployment rules as unsupported', async () => {
        nock(api)
          .get(rulesUrl)
          .query(true)
          .reply(200, [
            prRule(1),
            { type: 'merge_queue', ruleset_id: 1, parameters: {} },
            { type: 'required_deployments', ruleset_id: 1, parameters: {} },
            { type: 'required_linear_history', ruleset_id: 1 },
          ]);
        mockRuleset(1, { enforcement: 'active', current_user_can_bypass: 'never' });
        mockViewer('write');
        const r = await fresh().getBranchRules('main');
        expect(r.kind === 'ok' && r.rules.unsupportedRules).toEqual([
          'merge_queue',
          'required_deployments',
        ]);
      });

      test('treats a missing current_user_can_bypass as bypass', async () => {
        nock(api)
          .get(rulesUrl)
          .query(true)
          .reply(200, [prRule(1)]);
        mockRuleset(1, { enforcement: 'active' });
        mockViewer('write');
        const res = await fresh().getBranchRules('main');
        expect(res.kind === 'ok' && res.rules.viewerCanBypass).toBe(true);
      });

      test('ignores evaluate and disabled rulesets', async () => {
        nock(api)
          .get(rulesUrl)
          .query(true)
          .reply(200, [prRule(1, 5), prRule(2, 3), prRule(3, 1, false)]);
        mockRuleset(1, { enforcement: 'evaluate', current_user_can_bypass: 'always' });
        mockRuleset(2, { enforcement: 'disabled', current_user_can_bypass: 'always' });
        mockRuleset(3, { enforcement: 'active', current_user_can_bypass: 'never' });
        mockViewer('write');
        const res = await fresh().getBranchRules('main');
        expect(res).toMatchObject({
          kind: 'ok',
          rules: { requiredApprovals: 1, dismissStaleOnPush: false, viewerCanBypass: false },
        });
      });

      test('a 403 secondary rate limit is unavailable, a plain 403 is none', async () => {
        nock(api)
          .get(rulesUrl)
          .query(true)
          .reply(403, { message: 'You have exceeded a secondary rate limit. Please wait.' });
        expect(await fresh().getBranchRules('main')).toEqual({ kind: 'unavailable' });
        nock(api)
          .get(rulesUrl)
          .query(true)
          .reply(403, { message: 'Forbidden' }, { 'x-ratelimit-remaining': '0' });
        expect(await fresh().getBranchRules('main')).toEqual({ kind: 'unavailable' });
        nock(api).get(rulesUrl).query(true).reply(403, { message: 'Resource not accessible' });
        expect(await fresh().getBranchRules('main')).toEqual({ kind: 'none' });
      });

      test('none when no ruleset is active', async () => {
        nock(api)
          .get(rulesUrl)
          .query(true)
          .reply(200, [prRule(1)]);
        mockRuleset(1, { enforcement: 'evaluate' });
        expect(await fresh().getBranchRules('main')).toEqual({ kind: 'none' });
        nock(api).get(rulesUrl).query(true).reply(200, []);
        expect(await fresh().getBranchRules('main')).toEqual({ kind: 'none' });
      });

      test('unreachable, not none, when the rules read but the permission read is refused', async () => {
        for (const status of [403, 404]) {
          nock(api)
            .get(rulesUrl)
            .query(true)
            .reply(200, [prRule(1)]);
          mockRuleset(1, { enforcement: 'active', current_user_can_bypass: 'never' });
          nock(api).get('/user').reply(200, { login: 'jm-bot' });
          nock(api)
            .get('/repos/o/r/collaborators/jm-bot/permission')
            .reply(status, { message: 'Resource not accessible by personal access token' });
          expect(await fresh().getBranchRules('main')).toEqual({ kind: 'unreachable' });
        }
      });

      test('flags unpinned checks and an admin bot', async () => {
        nock(api)
          .get(rulesUrl)
          .query(true)
          .reply(200, [
            checksRule(1, [{ context: 'build', integration_id: 1 }, { context: 'lint' }]),
          ]);
        mockRuleset(1, { enforcement: 'active', current_user_can_bypass: 'never' });
        mockViewer('admin');
        expect(await fresh().getBranchRules('main')).toMatchObject({
          kind: 'ok',
          rules: {
            requiredChecks: ['build', 'lint'],
            unpinnedChecks: ['lint'],
            viewerIsAdmin: true,
          },
        });
      });

      test('lists required checks pinned to an app other than GitHub Actions', async () => {
        nock(api)
          .get(rulesUrl)
          .query(true)
          .reply(200, [
            checksRule(1, [
              { context: 'build', integration_id: 15368 },
              { context: 'other', integration_id: 1 },
              { context: 'lint' },
            ]),
          ]);
        mockRuleset(1, { enforcement: 'active', current_user_can_bypass: 'never' });
        mockViewer('write');
        expect(await fresh().getBranchRules('main')).toMatchObject({
          kind: 'ok',
          rules: { unpinnedChecks: ['lint'], nonActionsChecks: ['other'] },
        });
      });

      test('5xx is unavailable, 403 is none', async () => {
        nock(api).get(rulesUrl).query(true).reply(503, { message: 'down' });
        expect(await fresh().getBranchRules('main')).toEqual({ kind: 'unavailable' });
        nock(api).get(rulesUrl).query(true).reply(403, { message: 'nope' });
        expect(await fresh().getBranchRules('main')).toEqual({ kind: 'none' });
        nock(api).get(rulesUrl).query(true).reply(404, { message: 'nope' });
        expect(await fresh().getBranchRules('main')).toEqual({ kind: 'none' });
      });
    });
  });
});

describe('GitHubForge issue writes', () => {
  beforeAll(() => {
    nock.disableNetConnect();
  });
  afterEach(() => {
    expect(nock.pendingMocks()).toEqual([]);
    nock.cleanAll();
  });
  const MARK = '<!-- jm:op:issue:main:o:k -->';

  test('findIssueByMarker pages past 100 issues', async () => {
    const f = new GitHubForge('o', 'r', 'tok');
    nock(api).get('/user').reply(200, { login: 'jm-bot' });
    const page1 = Array.from({ length: 100 }, (_, i) =>
      issue(i + 1, { user: { login: 'jm-bot' }, body: `x\n${MARK.replace('k', `k${i}`)}` }),
    );
    const page2 = [
      issue(150, { user: { login: 'jm-bot' }, pull_request: { url: 'x' }, body: `y\n${MARK}` }),
      issue(151, { user: { login: 'jm-bot' }, body: `${MARK}\nnot last` }),
      issue(152, { user: { login: 'jm-bot' }, body: `body\n\n${MARK}\n` }),
    ];
    nock(api)
      .get('/repos/o/r/issues')
      .query({ creator: 'jm-bot', state: 'all', since: '2026-01-01T00:00:00Z', per_page: '100' })
      .reply(200, page1, { Link: `<${api}/repositories/1/issues?page=2>; rel="next"` });
    nock(api).get('/repositories/1/issues').query({ page: '2' }).reply(200, page2);
    expect(await f.findIssueByMarker(MARK, '2026-01-01T00:00:00Z')).toEqual({ number: 152 });
  });

  test('findIssuesByMarker lists every issue of this viewer ending with the marker, lowest first (#900)', async () => {
    const f = new GitHubForge('o', 'r', 'tok');
    nock(api).get('/user').reply(200, { login: 'jm-bot' });
    nock(api)
      .get('/repos/o/r/issues')
      .query({ creator: 'jm-bot', state: 'all', since: '2026-01-01T00:00:00Z', per_page: '100' })
      .reply(200, [
        issue(9, { user: { login: 'jm-bot' }, body: `b\n${MARK}` }),
        issue(8, { user: { login: 'other' }, body: `b\n${MARK}` }),
        issue(7, { user: { login: 'jm-bot' }, pull_request: { url: 'x' }, body: `b\n${MARK}` }),
        issue(6, { user: { login: 'jm-bot' }, body: 'no marker' }),
        issue(4, { user: { login: 'jm-bot' }, body: `a\n\n${MARK}\n` }),
      ]);
    expect(await f.findIssuesByMarker(MARK, '2026-01-01T00:00:00Z')).toEqual([
      { number: 4 },
      { number: 9 },
    ]);
  });

  test('closePull and reopenPull send their state and check the answer (#1082)', async () => {
    const f = new GitHubForge('o', 'r', 'tok');
    nock(api).patch('/repos/o/r/pulls/7', { state: 'closed' }).reply(200, { state: 'closed' });
    await f.closePull(7);
    nock(api).patch('/repos/o/r/pulls/7', { state: 'open' }).reply(200, { state: 'open' });
    await f.reopenPull(7);
    // An answer showing the other state is a failure, either way.
    nock(api).patch('/repos/o/r/pulls/7', { state: 'closed' }).reply(200, { state: 'open' });
    await expect(f.closePull(7)).rejects.toThrow(/#7 is open, not closed/);
    nock(api).patch('/repos/o/r/pulls/7', { state: 'open' }).reply(200, { state: 'closed' });
    await expect(f.reopenPull(7)).rejects.toThrow(/#7 is closed, not open/);
    // An error status rejects.
    nock(api).patch('/repos/o/r/pulls/7', { state: 'open' }).reply(422, { message: 'merged' });
    await expect(f.reopenPull(7)).rejects.toThrow();
    nock(api).patch('/repos/o/r/pulls/7', { state: 'closed' }).reply(403, { message: 'forbidden' });
    await expect(f.closePull(7)).rejects.toThrow();
  });

  test('createIssue, updateIssue and getIssue map the API', async () => {
    const f = new GitHubForge('o', 'r', 'tok');
    nock(api)
      .post('/repos/o/r/issues', { title: 'T', body: 'B', labels: ['agent-staged'] })
      .reply(201, issue(9));
    expect(await f.createIssue({ title: 'T', body: 'B', labels: ['agent-staged'] })).toEqual({
      number: 9,
    });
    nock(api).patch('/repos/o/r/issues/9', { state: 'closed' }).reply(200, issue(9));
    await f.updateIssue(9, { state: 'closed' });
    nock(api)
      .patch('/repos/o/r/issues/9', { state: 'closed', state_reason: 'completed' })
      .reply(200, issue(9));
    await f.updateIssue(9, { state: 'closed', stateReason: 'completed' });
    // Undo of a chat close reopens: the state alone, no body and no reason.
    nock(api).patch('/repos/o/r/issues/9', { state: 'open' }).reply(200, issue(9));
    await f.updateIssue(9, { state: 'open' });
    nock(api)
      .get('/repos/o/r/issues/9')
      .reply(200, issue(9, { state: 'closed', body: null }));
    expect(await f.getIssue(9)).toEqual({
      title: 't9',
      body: '',
      state: 'closed',
      labels: ['agent-ready', 'plain'],
      author: 'alice',
    });
    // A pull request number answers through the issues API too, marked as one.
    nock(api)
      .get('/repos/o/r/issues/11')
      .reply(200, issue(11, { state: 'open', pull_request: { url: 'https://api.github.com/x' } }));
    expect(await f.getIssue(11)).toMatchObject({ pullRequest: true, state: 'open' });
    nock(api).get('/repos/o/r/issues/10').reply(404, {});
    expect(await f.getIssue(10)).toBeNull();
  });

  test('getIssue names why a closed issue was closed (#466)', async () => {
    const f = new GitHubForge('o', 'r', 'tok');
    nock(api)
      .get('/repos/o/r/issues/9')
      .reply(200, issue(9, { state: 'closed', state_reason: 'completed' }));
    expect(await f.getIssue(9)).toMatchObject({ state: 'closed', stateReason: 'completed' });
    nock(api)
      .get('/repos/o/r/issues/9')
      .reply(200, issue(9, { state: 'closed', state_reason: 'not_planned' }));
    expect(await f.getIssue(9)).toMatchObject({ state: 'closed', stateReason: 'not_planned' });
    nock(api)
      .get('/repos/o/r/issues/9')
      .reply(200, issue(9, { state: 'closed', state_reason: 'something-new' }));
    expect((await f.getIssue(9))?.stateReason).toBeUndefined();
  });

  describe('goal-change writes (#362)', () => {
    test('createBranch posts the ref; an existing ref on the same SHA is success, on another SHA it throws', async () => {
      const f = new GitHubForge('o', 'r', 'tok');
      nock(api)
        .post('/repos/o/r/git/refs', { ref: 'refs/heads/jm/goal-change-7', sha: 'base1' })
        .reply(201, { ref: 'refs/heads/jm/goal-change-7', object: { sha: 'base1' } });
      await f.createBranch('jm/goal-change-7', 'base1');
      const exists = { message: 'Reference already exists' };
      nock(api).post('/repos/o/r/git/refs').reply(422, exists);
      nock(api)
        .get('/repos/o/r/branches/jm%2Fgoal-change-7')
        .reply(200, { name: 'jm/goal-change-7', commit: { sha: 'base1' } });
      await f.createBranch('jm/goal-change-7', 'base1');
      nock(api).post('/repos/o/r/git/refs').reply(422, exists);
      nock(api)
        .get('/repos/o/r/branches/jm%2Fgoal-change-7')
        .reply(200, { name: 'jm/goal-change-7', commit: { sha: 'other' } });
      await expect(f.createBranch('jm/goal-change-7', 'base1')).rejects.toThrow(/another commit/);
      nock(api).post('/repos/o/r/git/refs').reply(403, { message: 'no' });
      await expect(f.createBranch('jm/goal-change-7', 'base1')).rejects.toMatchObject({
        status: 403,
      });
    });

    test('putFile puts the base64 content on the branch, naming the blob it replaces', async () => {
      const f = new GitHubForge('o', 'r', 'tok');
      let body: unknown;
      nock(api)
        .put('/repos/o/r/contents/docs/GOAL.md', (b) => {
          body = b;
          return true;
        })
        .reply(200, { content: { sha: 'blob2' }, commit: { sha: 'commit2' } });
      expect(
        await f.putFile({
          branch: 'jm/goal-change-7',
          path: 'docs/GOAL.md',
          content: '# Goals\n',
          message: 'Update docs/GOAL.md',
          expectBlobSha: 'blob1',
        }),
      ).toEqual({ commitSha: 'commit2' });
      expect(body).toEqual({
        message: 'Update docs/GOAL.md',
        content: Buffer.from('# Goals\n').toString('base64'),
        branch: 'jm/goal-change-7',
        sha: 'blob1',
      });
      // A new file names no blob.
      nock(api)
        .put('/repos/o/r/contents/GOAL.md', (b) => {
          body = b;
          return true;
        })
        .reply(201, { content: { sha: 'blob3' }, commit: { sha: 'commit3' } });
      await f.putFile({
        branch: 'b',
        path: 'GOAL.md',
        content: 'x',
        message: 'm',
        expectBlobSha: null,
      });
      expect(body).not.toHaveProperty('sha');
      nock(api).put('/repos/o/r/contents/GOAL.md').reply(409, { message: 'sha mismatch' });
      await expect(
        f.putFile({ branch: 'b', path: 'GOAL.md', content: 'x', message: 'm', expectBlobSha: 'z' }),
      ).rejects.toMatchObject({ status: 409 });
    });

    test("gitBlobSha is git's blob id of the text", () => {
      // `printf 'hello\n' | git hash-object --stdin`
      expect(gitBlobSha('hello\n')).toBe('ce013625030ba8dba906f756967f9e9ca394464a');
    });
  });

  describe('issue comments', () => {
    const MARK = '<!-- jm:comment:jm:triage:179 -->';
    const comment = (id: number, login: string, body: string) => ({
      id,
      user: { login, type: 'User' },
      body,
      created_at: `2026-01-01T00:00:${String(id).padStart(2, '0')}Z`,
    });

    test('createIssueComment posts the body and returns the id', async () => {
      const f = new GitHubForge('o', 'r', 'tok');
      nock(api)
        .post('/repos/o/r/issues/9/comments', { body: `hi\n\n${MARK}` })
        .reply(201, comment(41, 'jm-bot', `hi\n\n${MARK}`));
      expect(await f.createIssueComment(9, `hi\n\n${MARK}`)).toEqual({ id: 41 });
    });

    test("findIssueCommentByMarker ignores another author's marker copy and returns our newest", async () => {
      const f = new GitHubForge('o', 'r', 'tok');
      nock(api).get('/user').reply(200, { login: 'jm-bot' });
      nock(api)
        .get('/repos/o/r/issues/9/comments')
        .query({ per_page: '100' })
        .reply(200, [comment(1, 'mallory', `fake\n\n${MARK}`)]);
      expect(await f.findIssueCommentByMarker(9, MARK)).toBeNull();

      const page1 = [
        comment(1, 'mallory', `fake\n\n${MARK}`),
        comment(2, 'jm-bot', `first\n\n${MARK}`),
        comment(3, 'jm-bot', `${MARK}\nnot at the end`),
      ];
      nock(api)
        .get('/repos/o/r/issues/9/comments')
        .query({ per_page: '100' })
        .reply(200, page1, {
          Link: `<${api}/repositories/1/issues/9/comments?page=2>; rel="next"`,
        });
      nock(api)
        .get('/repositories/1/issues/9/comments')
        .query({ page: '2' })
        .reply(200, [
          comment(4, 'jm-bot', `second\n\n${MARK}\n`),
          comment(5, 'mallory', `later\n\n${MARK}`),
        ]);
      expect(await f.findIssueCommentByMarker(9, MARK)).toEqual({ id: 4 });
    });

    test('listIssueComments lists every comment oldest first, across pages, with author and times (#957)', async () => {
      const f = new GitHubForge('o', 'r', 'tok');
      nock(api)
        .get('/repos/o/r/issues/9/comments')
        .query({ per_page: '100' })
        .reply(
          200,
          [
            { ...comment(1, 'owner', 'Option A'), updated_at: '2026-01-02T00:00:00Z' },
            {
              ...comment(2, 'app', 'beep'),
              user: { login: 'app[bot]', type: 'Bot' },
              updated_at: '2026-01-01T00:00:02Z',
            },
          ],
          { Link: `<${api}/repositories/1/issues/9/comments?page=2>; rel="next"` },
        );
      nock(api)
        .get('/repositories/1/issues/9/comments')
        .query({ page: '2' })
        .reply(200, [{ ...comment(3, 'ghost', ''), body: null, user: null, updated_at: 'u' }]);
      expect(await f.listIssueComments(9)).toEqual([
        {
          author: 'owner',
          authorType: 'User',
          createdAt: '2026-01-01T00:00:01Z',
          updatedAt: '2026-01-02T00:00:00Z',
          body: 'Option A',
        },
        {
          author: 'app[bot]',
          authorType: 'Bot',
          createdAt: '2026-01-01T00:00:02Z',
          updatedAt: '2026-01-01T00:00:02Z',
          body: 'beep',
        },
        { author: '', authorType: '', createdAt: '2026-01-01T00:00:03Z', updatedAt: 'u', body: '' },
      ]);
    });
  });

  test('setLabels adds and removes, ignoring a label already gone', async () => {
    const f = new GitHubForge('o', 'r', 'tok');
    nock(api)
      .post('/repos/o/r/issues/9/labels', { labels: ['agent-ready'] })
      .reply(200, []);
    nock(api).delete('/repos/o/r/issues/9/labels/agent-staged').reply(404, {});
    await f.setLabels(9, { add: ['agent-ready'], remove: ['agent-staged'] });
  });

  test('open issues report the author type', async () => {
    const f = new GitHubForge('o', 'r', 'tok');
    nock(api)
      .get('/repos/o/r/issues')
      .query({ state: 'open', per_page: '100' })
      .reply(200, [issue(1, { user: { login: 'app[bot]', type: 'Bot' } })]);
    noBlockers(1);
    const [one] = await f.listOpenIssues();
    expect(one).toMatchObject({ author: 'app[bot]', authorType: 'Bot' });
  });
});

describe('GitHubForge doctor reads', () => {
  beforeAll(() => {
    nock.disableNetConnect();
  });
  afterEach(() => {
    expect(nock.pendingMocks()).toEqual([]);
    nock.cleanAll();
  });

  test('I-3: with a request timeout, a read that never answers is aborted', async () => {
    // A fetch that never answers (no status line, no headers) and only honours its signal. Not a
    // nock reply that waits: nock 15 sends a request aborted before its mock answers to the real
    // network, which the file-level lookup check catches.
    const seen: string[] = [];
    vi.stubGlobal('fetch', (input: string | URL | Request, init: RequestInit = {}) => {
      seen.push(String(input instanceof Request ? input.url : input));
      return new Promise<Response>((_, reject) => {
        init.signal?.addEventListener('abort', () => reject(init.signal?.reason));
      });
    });
    try {
      const f = new GitHubForge('o', 'r', 'tok', { requestTimeoutMs: 50 });
      const started = Date.now();
      await expect(f.repoAccess()).rejects.toThrow();
      expect(Date.now() - started).toBeLessThan(1500);
      expect(seen).toEqual(['https://api.github.com/repos/o/r']);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  test('I-3: a body that stalls after the headers is aborted, never read as an empty answer', async () => {
    // nock 15's delay sends the headers at once and holds the end of the body. Octokit swallows
    // a failed body read and hands back "" as the data, which reads as "no permissions". The
    // body has a length, as GitHub's do: an EOF-delimited one makes the mock socket's close
    // after the abort trip an undici assertion (an artefact of the mock, not of the forge). The
    // wrapper was also checked against a real node:http server with a stalled chunked body: it
    // rejects at the deadline with no assertion, so don't chase that one into the forge.
    nock(api).get('/repos/o/r').delay(2000).reply(200, '{"default_branch":"main"}', {
      'Content-Type': 'application/json',
      'Content-Length': '25',
    });
    const f = new GitHubForge('o', 'r', 'tok', { requestTimeoutMs: 50 });
    const started = Date.now();
    await expect(f.repoAccess()).rejects.toThrow();
    expect(Date.now() - started).toBeLessThan(1500);
  });

  test('I-3: with a request timeout, answers still read in full: JSON and headers, 404, empty 204', async () => {
    const f = new GitHubForge('o', 'r', 'tok', { requestTimeoutMs: 5000 });
    nock(api)
      .get('/repos/o/r')
      .reply(200, { private: true, default_branch: 'trunk' }, { 'x-oauth-scopes': 'repo' });
    expect(await f.repoAccess()).toMatchObject({
      private: true,
      defaultBranch: 'trunk',
      scopes: ['repo'],
    });
    nock(api).get('/repos/o/r/issues/10').reply(404, {});
    expect(await f.getIssue(10)).toBeNull();
    nock(api).delete('/repos/o/r/issues/9/labels/agent-staged').reply(204);
    await f.setLabels(9, { add: [], remove: ['agent-staged'] });
  });

  test('the buffered copy keeps status, headers and url, minus the wire encoding and length', async () => {
    // fetch has already decoded the body, so the copy's content-encoding and content-length
    // would describe bytes it no longer holds.
    const wire = new Response('{"a":1}', {
      status: 201,
      statusText: 'Created',
      headers: {
        'content-type': 'application/json',
        'content-encoding': 'gzip',
        'content-length': '31',
        etag: 'x',
      },
    });
    Object.defineProperty(wire, 'url', { value: 'https://api.github.com/x' });
    const copy = await bufferedResponse(wire);
    expect([copy.status, copy.statusText, copy.url]).toEqual([
      201,
      'Created',
      'https://api.github.com/x',
    ]);
    expect(copy.headers.get('content-encoding')).toBeNull();
    expect(copy.headers.get('content-length')).toBeNull();
    expect(copy.headers.get('etag')).toBe('x');
    expect(await copy.json()).toEqual({ a: 1 });
    expect((await bufferedResponse(new Response(null, { status: 204 }))).status).toBe(204);
  });

  test('repoAccess reads the token account permissions, scopes and expiry', async () => {
    nock(api)
      .get('/repos/o/r')
      .reply(
        200,
        {
          private: true,
          default_branch: 'trunk',
          owner: { login: 'octo-org', type: 'Organization' },
          permissions: { admin: false, maintain: false, push: true, triage: true, pull: true },
        },
        {
          'x-oauth-scopes': 'repo, workflow',
          'github-authentication-token-expiration': '2026-12-01 10:00:00 UTC',
        },
      );
    expect(await new GitHubForge('o', 'r', 'tok').repoAccess()).toEqual({
      private: true,
      defaultBranch: 'trunk',
      permissions: { admin: false, maintain: false, push: true, triage: true, pull: true },
      scopes: ['repo', 'workflow'],
      tokenExpiresAt: '2026-12-01T10:00:00.000Z',
      ownerType: 'Organization',
    });
  });

  test('repoAccess without scope or expiry headers (fine-grained, no expiry) reports null', async () => {
    nock(api).get('/repos/o/r').reply(200, { private: false, default_branch: 'main' });
    expect(await new GitHubForge('o', 'r', 'tok').repoAccess()).toEqual({
      private: false,
      defaultBranch: 'main',
      permissions: { admin: false, maintain: false, push: false, triage: false, pull: false },
      scopes: null,
      tokenExpiresAt: null,
      ownerType: 'User',
    });
  });

  describe('repoAccess on an app forge (issue #305, spec §4.3)', () => {
    const EXPIRES = '2026-12-01T10:00:00.000Z';
    // Built at runtime so no token-shaped literal sits in the tracked file.
    const ghs = ['ghs', 'LEAKEDTOKEN0001'.repeat(3)].join('_');
    const jwt = ['eyJhbGciOiJSUzI1NiJ9', 'eyJpc3MiOiIxMDAifQ', 'c2lnbmF0dXJlc2ln'].join('.');
    type Grant = () => Promise<{
      permissions: Record<string, string>;
      tokenExpiresAt: string | null;
    }>;
    const appForge = (grant?: Grant) =>
      new GitHubForge('o', 'r', 'tok', {
        identity: { kind: 'app', slug: 'jm-author', appId: '100', ...(grant ? { grant } : {}) },
      });
    /** `GET /repos` as an installation token sees it: every flag false, no scope or expiry header. */
    const allFalseRepo = () =>
      nock(api)
        .get('/repos/o/r')
        .reply(200, {
          private: true,
          default_branch: 'trunk',
          owner: { login: 'o', type: 'Organization' },
          permissions: { admin: false, maintain: false, push: false, triage: false, pull: false },
        });
    const grantOf =
      (permissions: Record<string, string>, tokenExpiresAt: string | null = EXPIRES): Grant =>
      async () => ({ permissions, tokenExpiresAt });

    test("reports the installation's permissions, scopes null and the grant's expiry", async () => {
      const order: string[] = [];
      nock(api)
        .get('/repos/o/r')
        .reply(() => {
          order.push('GET /repos');
          return [
            200,
            {
              private: true,
              default_branch: 'trunk',
              owner: { login: 'o', type: 'Organization' },
              permissions: {
                admin: false,
                maintain: false,
                push: false,
                triage: false,
                pull: false,
              },
            },
          ];
        });
      const inner = grantOf({ contents: 'write', pull_requests: 'write', metadata: 'read' });
      const grant: Grant = () => {
        order.push('grant');
        return inner();
      };
      expect(await appForge(grant).repoAccess()).toEqual({
        private: true,
        defaultBranch: 'trunk',
        permissions: { admin: false, maintain: false, push: true, triage: true, pull: true },
        scopes: null,
        tokenExpiresAt: EXPIRES,
        ownerType: 'Organization',
        // The raw grant, for the doctor's forbidden-permission check (issue #447).
        grantedPermissions: { contents: 'write', pull_requests: 'write', metadata: 'read' },
      });
      // The forge's own token is fetched (and cached) before the grant reads its expiry.
      expect(order).toEqual(['GET /repos', 'grant']);
    });

    test('contents: read gives pull alone; a null expiry stays null', async () => {
      allFalseRepo();
      const a = await appForge(grantOf({ contents: 'read' }, null)).repoAccess();
      expect(a.permissions).toEqual({
        admin: false,
        maintain: false,
        push: false,
        triage: false,
        pull: true,
      });
      expect(a.scopes).toBeNull();
      expect(a.tokenExpiresAt).toBeNull();
    });

    test('issues: write gives triage; administration: write gives admin; maintain is never true', async () => {
      allFalseRepo();
      const a = await appForge(
        grantOf({ issues: 'write', administration: 'write', contents: 'none' }),
      ).repoAccess();
      expect(a.permissions).toEqual({
        admin: true,
        maintain: false,
        push: false,
        triage: true,
        pull: false,
      });
    });

    test('an app forge without a grant rejects with the fixed message', async () => {
      allFalseRepo();
      const e = await appForge()
        .repoAccess()
        .then(
          () => undefined,
          (err: unknown) => err as Error,
        );
      expect(e).toBeInstanceOf(Error);
      expect(e!.message).toBe("repoAccess needs the GitHub App's installation grant");
      expect(e!.cause).toBeUndefined();
      nock.cleanAll();
    });

    test("a failing grant rejects with the forge's own message: no token, JWT or cause", async () => {
      allFalseRepo();
      const grant: Grant = async () => {
        throw new Error(`installation lookup failed for ${ghs} with Bearer ${jwt}`, {
          cause: new Error(ghs),
        });
      };
      const e = await appForge(grant)
        .repoAccess()
        .then(
          () => undefined,
          (err: unknown) => err as Error,
        );
      expect(e).toBeInstanceOf(Error);
      expect(e!.message).toContain('o/r');
      expect(e!.message).toContain('jm-author');
      expect(e!.cause).toBeUndefined();
      const text = [String(e), e!.message, e!.stack ?? '', JSON.stringify(e)].join('\n');
      expect(text).not.toContain(ghs);
      expect(text).not.toContain(jwt);
      expect(text).not.toMatch(/ghs_|eyJ/);
    });

    test("a PAT forge's repoAccess is unchanged by the app path", async () => {
      nock(api)
        .get('/repos/o/r')
        .reply(
          200,
          {
            private: false,
            default_branch: 'main',
            owner: { login: 'o', type: 'User' },
            permissions: { admin: true, maintain: true, push: true, triage: true, pull: true },
          },
          {
            'x-oauth-scopes': 'repo',
            'github-authentication-token-expiration': '2026-12-01 10:00:00 UTC',
          },
        );
      expect(await new GitHubForge('o', 'r', 'tok').repoAccess()).toEqual({
        private: false,
        defaultBranch: 'main',
        permissions: { admin: true, maintain: true, push: true, triage: true, pull: true },
        scopes: ['repo'],
        tokenExpiresAt: EXPIRES,
        ownerType: 'User',
      });
    });
  });

  test('ownerType reads the owner account, with no token at all for a forge without one', async () => {
    nock(api, { badheaders: ['authorization'] })
      .get('/users/octo-org')
      .reply(200, { login: 'octo-org', type: 'Organization' });
    expect(await new GitHubForge('octo-org', 'r', '').ownerType()).toBe('Organization');
    nock(api).get('/users/octo').reply(200, { login: 'octo', type: 'User' });
    expect(await new GitHubForge('octo', 'r', 'tok').ownerType()).toBe('User');
  });

  test('createLabel posts the name, colour and description, and an existing name (422) is no error', async () => {
    let body: unknown;
    nock(api)
      .post('/repos/o/r/labels', (b) => {
        body = b;
        return true;
      })
      .reply(201, { name: 'agent-ready' });
    const f = new GitHubForge('o', 'r', 'tok');
    expect(await f.createLabel('agent-ready', '0e8a16', 'Ready for an agent')).toEqual({
      created: true,
    });
    expect(body).toEqual({
      name: 'agent-ready',
      color: '0e8a16',
      description: 'Ready for an agent',
    });
    nock(api)
      .post('/repos/o/r/labels')
      .reply(422, {
        message: 'Validation Failed',
        errors: [{ resource: 'Label', code: 'already_exists', field: 'name' }],
      });
    expect(await f.createLabel('agent-ready', '0e8a16', 'Ready')).toEqual({ created: false });
    nock(api).post('/repos/o/r/labels').reply(403, { message: 'Resource not accessible' });
    await expect(f.createLabel('x', '000000', 'd')).rejects.toMatchObject({ status: 403 });
  });

  test('listLabels pages past 100', async () => {
    const page1 = Array.from({ length: 100 }, (_, i) => ({ name: `l${i}` }));
    nock(api)
      .get('/repos/o/r/labels')
      .query({ per_page: '100' })
      .reply(200, page1, { Link: `<${api}/repositories/1/labels?page=2>; rel="next"` });
    nock(api)
      .get('/repositories/1/labels')
      .query({ page: '2' })
      .reply(200, [{ name: 'agent-ready' }]);
    const labels = await new GitHubForge('o', 'r', 'tok').listLabels();
    expect(labels).toHaveLength(101);
    expect(labels.at(-1)).toBe('agent-ready');
  });

  test('listDir names the entries of a directory, and is null for a missing path or a file', async () => {
    const f = new GitHubForge('o', 'r', 'tok');
    nock(api)
      .get('/repos/o/r/contents/.github/workflows')
      .query({ ref: 'main' })
      .reply(200, [
        { name: 'ci.yml', type: 'file' },
        { name: 'x', type: 'dir' },
      ]);
    expect(await f.listDir('main', '.github/workflows')).toEqual(['ci.yml', 'x']);
    nock(api).get('/repos/o/r/contents/nope').query({ ref: 'main' }).reply(404, {});
    expect(await f.listDir('main', 'nope')).toBeNull();
    nock(api)
      .get('/repos/o/r/contents/README.md')
      .query({ ref: 'main' })
      .reply(200, { name: 'README.md', type: 'file' });
    expect(await f.listDir('main', 'README.md')).toBeNull();
    nock(api)
      .get('/repos/o/r/contents')
      .query({ ref: 'main' })
      .reply(200, [{ name: 'a' }]);
    expect(await f.listDir('main', '')).toEqual(['a']);
  });

  test('probeReads reports each read the server relies on, with the permission GitHub asks for', async () => {
    const r = nock(api);
    r.get('/repos/o/r/commits').query({ per_page: '1' }).reply(200, []);
    r.get('/repos/o/r/issues').query({ per_page: '1', state: 'all' }).reply(200, []);
    r.get('/repos/o/r/pulls').query({ per_page: '1', state: 'all' }).reply(200, []);
    r.get('/repos/o/r/commits/abc/check-runs')
      .query({ per_page: '1' })
      .reply(403, { message: 'Resource not accessible by personal access token' });
    r.get('/repos/o/r/actions/runs')
      .query({ per_page: '1' })
      .reply(
        403,
        { message: 'Resource not accessible by personal access token' },
        { 'x-accepted-github-permissions': 'actions=read' },
      );
    r.get('/repos/o/r/commits/abc/status').reply(200, { statuses: [] });
    expect(await new GitHubForge('o', 'r', 'tok').probeReads('abc')).toEqual([
      { permission: 'Contents: read', status: 200, accepted: null },
      { permission: 'Issues: read', status: 200, accepted: null },
      { permission: 'Pull requests: read', status: 200, accepted: null },
      { permission: 'Checks: read', status: 403, accepted: null },
      { permission: 'Actions: read', status: 403, accepted: 'actions=read' },
      { permission: 'Commit statuses: read', status: 200, accepted: null },
    ]);
  });

  test('probeAdministration tries an admin-only read: 403 means the token lacks Administration', async () => {
    nock(api)
      .get('/repos/o/r/actions/permissions')
      .reply(
        403,
        { message: 'Resource not accessible by personal access token' },
        { 'x-accepted-github-permissions': 'administration=read' },
      );
    expect(await new GitHubForge('o', 'r', 'tok').probeAdministration()).toEqual({
      permission: 'Administration: read',
      status: 403,
      accepted: 'administration=read',
    });
    nock(api).get('/repos/o/r/actions/permissions').reply(200, { enabled: true });
    expect(await new GitHubForge('o', 'r', 'tok').probeAdministration()).toEqual({
      permission: 'Administration: read',
      status: 200,
      accepted: null,
    });
    nock(api)
      .get('/repos/o/r/actions/permissions')
      .reply(403, { message: 'API rate limit exceeded' }, { 'x-ratelimit-remaining': '0' });
    expect(await new GitHubForge('o', 'r', 'tok').probeAdministration()).toMatchObject({
      status: 403,
      rateLimited: true,
    });
  });

  test('probeReads marks a rate-limited read as such, and a network failure as status null', async () => {
    const r = nock(api);
    r.get('/repos/o/r/commits').query(true).replyWithError('socket hang up');
    r.get('/repos/o/r/issues')
      .query(true)
      .reply(403, { message: 'API rate limit exceeded' }, { 'x-ratelimit-remaining': '0' });
    r.get('/repos/o/r/pulls').query(true).reply(200, []);
    r.get('/repos/o/r/commits/abc/check-runs').query(true).reply(200, { check_runs: [] });
    r.get('/repos/o/r/actions/runs').query(true).reply(200, { workflow_runs: [] });
    r.get('/repos/o/r/commits/abc/status').reply(200, { statuses: [] });
    const probes = await new GitHubForge('o', 'r', 'tok').probeReads('abc');
    expect(probes[0]).toEqual({ permission: 'Contents: read', status: null, accepted: null });
    expect(probes[1]).toEqual({
      permission: 'Issues: read',
      status: 403,
      accepted: null,
      rateLimited: true,
    });
  });
});

describe('constructor names', () => {
  const alnum = (n: number) => 'aB3'.repeat(Math.ceil(n / 3)).slice(0, n);
  const tokens = [`ghp_${alnum(36)}`, `github_pat_${alnum(82)}`];

  test.each(tokens)('refuses a token as owner without echoing it (%#)', (token) => {
    let error: unknown;
    try {
      new GitHubForge(token, 'r', 'tok');
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(Error);
    expect(String((error as Error).message)).not.toContain(token);
    expect(String((error as Error).stack)).not.toContain(token);
  });

  test.each(tokens)('refuses a token as repo without echoing it (%#)', (token) => {
    let error: unknown;
    try {
      new GitHubForge('o', token, 'tok');
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(Error);
    expect(String((error as Error).message)).not.toContain(token);
    expect(String((error as Error).stack)).not.toContain(token);
  });

  test.each(['', '-octo', 'octo-', 'oc--to', 'o/r', 'a'.repeat(40), 'oc_to'])(
    'refuses owner %j',
    (owner) => {
      expect(() => new GitHubForge(owner, 'r', 'tok')).toThrow(/owner/);
    },
  );

  test.each(['', '.', '..', 'a/b', 'a b', 'a'.repeat(101)])('refuses repo %j', (repo) => {
    expect(() => new GitHubForge('o', repo, 'tok')).toThrow(/repository/);
  });

  test('constructs with a valid owner and repository', () => {
    expect(() => new GitHubForge('octo-org', 'my_repo.js-2', 'tok')).not.toThrow();
    expect(() => new GitHubForge('a'.repeat(39), 'b'.repeat(100), '')).not.toThrow();
  });
});

describe('token providers', () => {
  const alnum = (n: number) => 'aB3'.repeat(Math.ceil(n / 3)).slice(0, n);
  const pat = `ghp_${alnum(36)}`;

  beforeAll(() => {
    nock.disableNetConnect();
  });
  afterEach(() => {
    expect(nock.pendingMocks()).toEqual([]);
    nock.cleanAll();
  });

  /** A provider that hands out the given tokens in turn, repeating the last one. */
  function sequence(...tokens: string[]) {
    let i = 0;
    const invalidate = vi.fn();
    const provider: TokenProvider = {
      token: vi.fn(async () => tokens[Math.min(i++, tokens.length - 1)]!),
      invalidate,
    };
    return { provider, invalidate };
  }

  test('a string token sends it as `authorization: token <value>`, as before', async () => {
    nock(api)
      .matchHeader('authorization', `token ${pat}`)
      .get('/repos/o/r')
      .reply(200, { default_branch: 'main' });
    expect(await new GitHubForge('o', 'r', pat).getDefaultBranch()).toBe('main');
  });

  test('an empty string token sends no authorization header', async () => {
    nock(api, { badheaders: ['authorization'] })
      .get('/repos/o/r')
      .reply(200, { default_branch: 'main' });
    expect(await new GitHubForge('o', 'r', '').getDefaultBranch()).toBe('main');
  });

  test('staticTokenProvider returns the same token every time and has no invalidate', async () => {
    const p = staticTokenProvider(pat);
    expect(await p.token()).toBe(pat);
    expect(await p.token()).toBe(pat);
    expect(p.invalidate).toBeUndefined();
    nock(api)
      .matchHeader('authorization', `token ${pat}`)
      .get('/repos/o/r')
      .reply(200, { default_branch: 'main' });
    expect(await new GitHubForge('o', 'r', p).getDefaultBranch()).toBe('main');
  });

  test('a provider is read on every request', async () => {
    const { provider } = sequence('t1', 't2');
    const forge = new GitHubForge('o', 'r', provider);
    nock(api)
      .matchHeader('authorization', 'token t1')
      .get('/repos/o/r')
      .reply(200, { default_branch: 'one' });
    expect(await forge.getDefaultBranch()).toBe('one');
    nock(api)
      .matchHeader('authorization', 'token t2')
      .get('/repos/o/r')
      .reply(200, { default_branch: 'two' });
    expect(await forge.getDefaultBranch()).toBe('two');
  });

  test('a provider token is sent on GraphQL and on each page of a paginated list', async () => {
    const { provider } = sequence('t1', 't2', 't3');
    const forge = new GitHubForge('o', 'r', provider);
    nock(api)
      .matchHeader('authorization', 'token t1')
      .get('/repos/o/r/issues')
      .query(true)
      .reply(200, [issue(1)], {
        link: `<${api}/repos/o/r/issues?page=2>; rel="next"`,
      });
    nock(api)
      .matchHeader('authorization', 'token t2')
      .get('/repos/o/r/issues')
      .query({ page: '2' })
      .reply(200, [issue(2)]);
    nock(api)
      .matchHeader('authorization', 'token t3')
      .post('/graphql')
      .reply(200, async (request: Request) => ({
        data: {
          repository: Object.fromEntries(
            aliasesOf(await request.json()).map((a) => [a, blockerEntry(0, [])]),
          ),
        },
      }));
    const issues = await forge.listReadyIssues('agent-ready');
    expect(issues.map((i) => i.number)).toEqual([1, 2]);
    expect(provider.token).toHaveBeenCalledTimes(3);
  });

  test('a 401 invalidates the provider once and rethrows; the next request uses a new token', async () => {
    const { provider, invalidate } = sequence('old', 'new');
    const forge = new GitHubForge('o', 'r', provider);
    nock(api)
      .matchHeader('authorization', 'token old')
      .get('/repos/o/r')
      .reply(401, { message: 'Bad credentials' });
    await expect(forge.getDefaultBranch()).rejects.toMatchObject({ status: 401 });
    expect(invalidate).toHaveBeenCalledTimes(1);
    nock(api)
      .matchHeader('authorization', 'token new')
      .get('/repos/o/r')
      .reply(200, { default_branch: 'main' });
    expect(await forge.getDefaultBranch()).toBe('main');
    expect(invalidate).toHaveBeenCalledTimes(1);
  });

  test('a non-401 failure does not invalidate the provider', async () => {
    const { provider, invalidate } = sequence('t1');
    nock(api).get('/repos/o/r').reply(404, { message: 'Not Found' });
    await expect(new GitHubForge('o', 'r', provider).getDefaultBranch()).rejects.toMatchObject({
      status: 404,
    });
    expect(invalidate).not.toHaveBeenCalled();
  });

  test('a rejecting provider fails the request with an error that holds no secret', async () => {
    const pem = [
      '-----BEGIN RSA PRIVATE KEY-----',
      alnum(64),
      '-----END RSA PRIVATE KEY-----',
    ].join('\n');
    const inner = new Error(`mint failed for ${pat} with key ${pem}`);
    const forge = new GitHubForge('o', 'r', { token: () => Promise.reject(inner) });
    let error: unknown;
    try {
      await forge.getDefaultBranch();
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(Error);
    const err = error as Error;
    expect(err.message).toContain('o/r');
    const texts: string[] = [];
    const seen = new Set<unknown>();
    for (let e: unknown = err; e !== undefined && e !== null && !seen.has(e); ) {
      seen.add(e);
      expect(e).not.toBe(inner);
      texts.push(String(e), String((e as Error).message), String((e as Error).stack));
      e = (e as { cause?: unknown }).cause;
    }
    for (const text of texts) {
      expect(text).not.toContain(pat);
      expect(text).not.toContain('PRIVATE KEY');
      expect(text).not.toContain(alnum(64));
      expect(text).not.toContain('mint failed');
    }
    expect(Object.values(err)).not.toContain(inner);
  });
});

describe('GitHubForge with an app identity (spec §4.3)', () => {
  const identity = { kind: 'app' as const, slug: 'acme-author', appId: '12345' };
  const bot = 'acme-author[bot]';
  const appForge = () => new GitHubForge('o', 'r', 'ghs_tok', { identity });
  const userCalls: string[] = [];
  const recordUser = () => {
    userCalls.length = 0;
    nock.emitter.on('no match', (req: { path?: string }) => userCalls.push(String(req.path)));
  };

  beforeAll(() => {
    nock.disableNetConnect();
  });
  afterEach(() => {
    expect(nock.pendingMocks()).toEqual([]);
    nock.emitter.removeAllListeners('no match');
    nock.cleanAll();
  });

  test('viewerLogin resolves to <slug>[bot] and sends no request', async () => {
    recordUser();
    // An installation token gets 403 from GET /user: a call would fail this test.
    const user = nock(api).get('/user').reply(403, { message: 'nope' });
    expect(await appForge().viewerLogin()).toBe(bot);
    expect(user.isDone()).toBe(false);
    expect(userCalls).toEqual([]);
    nock.cleanAll();
  });

  test('appIdentity() returns the identity for an app forge and null without one', () => {
    expect(appForge().appIdentity()).toEqual({ slug: 'acme-author', appId: '12345' });
    expect(new GitHubForge('o', 'r', 'tok').appIdentity()).toBeNull();
  });

  test('the identity it returns cannot change the forge', async () => {
    const f = appForge();
    const seen = f.appIdentity() as { slug: string };
    try {
      seen.slug = 'other';
    } catch {
      // frozen
    }
    expect(f.appIdentity()).toEqual({ slug: 'acme-author', appId: '12345' });
    expect(await f.viewerLogin()).toBe(bot);
  });

  test('getBranchRules reports viewerIsAdmin false with no collaborator-permission read', async () => {
    recordUser();
    nock(api)
      .get('/repos/o/r/rules/branches/main')
      .query(true)
      .reply(200, [
        {
          type: 'pull_request',
          ruleset_id: 1,
          parameters: { required_approving_review_count: 1, dismiss_stale_reviews_on_push: true },
        },
      ]);
    nock(api)
      .get('/repos/o/r/rulesets/1')
      .query({ includes_parents: 'true' })
      .reply(200, { enforcement: 'active', current_user_can_bypass: 'never' });
    const res = await appForge().getBranchRules('main');
    expect(res).toMatchObject({ kind: 'ok', rules: { viewerIsAdmin: false } });
    expect(userCalls).toEqual([]);
  });

  test('findIssueByMarker queries creator=<slug>[bot] and never reads /user', async () => {
    recordUser();
    const marker = '<!-- jm:op:k1 -->';
    nock(api)
      .get('/repos/o/r/issues')
      .query((q) => q.creator === bot)
      .reply(200, [
        { number: 1, body: `x\n${marker}`, user: { login: 'someone' } },
        { number: 2, body: `x\n${marker}`, user: { login: bot } },
      ]);
    expect(await appForge().findIssueByMarker(marker, '2026-01-01T00:00:00Z')).toEqual({
      number: 2,
    });
    expect(userCalls).toEqual([]);
  });

  test('the creator filter is sent percent-encoded', async () => {
    let path = '';
    nock(api)
      .get((uri) => {
        path = uri;
        return uri.startsWith('/repos/o/r/issues?');
      })
      .reply(200, []);
    await appForge().findIssueByMarker('<!-- m -->', '2026-01-01T00:00:00Z');
    expect(path).toContain('creator=acme-author%5Bbot%5D');
  });

  test('findReviewByMarker matches only a review by <slug>[bot]', async () => {
    recordUser();
    const marker = '<!-- jm:op:k1 -->';
    const rv = (id: number, login: string) => ({
      id,
      user: { login },
      state: 'APPROVED',
      commit_id: 'c1',
      body: `text\n${marker}`,
      submitted_at: '2026-01-01T00:00:00Z',
    });
    nock(api)
      .get('/repos/o/r/pulls/5/reviews')
      .query(true)
      .reply(200, [rv(1, 'acme-author'), rv(2, bot)]);
    nock(api)
      .get('/repos/o/r/pulls/5/reviews')
      .query(true)
      .reply(200, [rv(1, 'other[bot]')]);
    const f = appForge();
    expect(await f.findReviewByMarker(5, marker)).toEqual({ id: 2 });
    expect(await f.findReviewByMarker(5, marker)).toBeNull();
    expect(userCalls).toEqual([]);
  });

  test('findIssueCommentByMarker matches only a comment by <slug>[bot]', async () => {
    recordUser();
    const marker = '<!-- jm:op:k1 -->';
    const c = (id: number, login: string) => ({ id, user: { login }, body: `t\n${marker}` });
    nock(api)
      .get('/repos/o/r/issues/7/comments')
      .query(true)
      .reply(200, [c(1, bot), c(2, 'someone')]);
    nock(api)
      .get('/repos/o/r/issues/7/comments')
      .query(true)
      .reply(200, [c(3, 'someone')]);
    const f = appForge();
    expect(await f.findIssueCommentByMarker(7, marker)).toEqual({ id: 1 });
    expect(await f.findIssueCommentByMarker(7, marker)).toBeNull();
    expect(userCalls).toEqual([]);
  });

  test('checksFor reads check-runs and never takes the Actions-jobs fallback', async () => {
    recordUser();
    nock(api)
      .get('/repos/o/r/commits/sha1/check-runs')
      .query(true)
      .reply(200, {
        total_count: 1,
        check_runs: [{ name: 'build', status: 'completed', conclusion: 'success' }],
      });
    nock(api)
      .get('/repos/o/r/commits/sha1/status')
      .query(true)
      .reply(200, { state: 'success', statuses: [] });
    const runs = nock(api).get('/repos/o/r/actions/runs').query(true).reply(200, {});
    expect(await appForge().checksFor('sha1')).toMatchObject({
      state: 'success',
      names: ['build'],
    });
    expect(runs.isDone()).toBe(false);
    expect(userCalls).toEqual([]);
    nock.cleanAll();
  });

  describe('checksFor on an app forge (spec §6, §13 Task 6)', () => {
    const appIdentity = { kind: 'app' as const, slug: 'acme-author', appId: '1' };
    const answer = () => {
      nock(api)
        .get('/repos/o/r/commits/sha1/check-runs')
        .query(true)
        .reply(200, {
          total_count: 3,
          check_runs: [
            { name: 'build', status: 'completed', conclusion: 'failure' },
            { name: 'lint', status: 'queued', conclusion: null },
            { name: 'other-app', status: 'completed', conclusion: 'success' },
          ],
        });
      nock(api)
        .get('/repos/o/r/commits/sha1/status')
        .query(true)
        .reply(200, { state: 'pending', statuses: [{ context: 'ci/x', state: 'success' }] });
    };

    test('computes the same facts a PAT forge does for the same answers', async () => {
      answer();
      const app = await new GitHubForge('o', 'r', 'ghs_tok', {
        identity: appIdentity,
      }).checksFor('sha1');
      answer();
      const pat = await new GitHubForge('o', 'r', 'tok').checksFor('sha1');
      expect(app).toEqual(pat);
      expect(app).toEqual({
        state: 'failure',
        names: ['build', 'lint', 'other-app', 'ci/x'],
        failed: [{ name: 'build', conclusion: 'failure' }],
        queued: ['lint'],
      });
    });

    test('a 403 on check runs rejects, names the grant, and takes no Actions fallback', async () => {
      const body = 'Resource not accessible by integration SECRET-BODY-TEXT';
      nock(api).get('/repos/o/r/commits/sha1/check-runs').query(true).reply(403, { message: body });
      const runs = nock(api)
        .get('/repos/o/r/actions/runs')
        .query(true)
        .reply(200, { total_count: 1, workflow_runs: [{ id: 11 }] });
      const jobs = nock(api)
        .get('/repos/o/r/actions/runs/11/jobs')
        .query(true)
        .reply(200, { total_count: 0, jobs: [] });
      const forge = new GitHubForge('o', 'r', 'ghs_secrettoken123', { identity: appIdentity });
      const err = (await forge.checksFor('sha1').then(
        () => {
          throw new Error('expected a rejection');
        },
        (e: unknown) => e,
      )) as Error;
      expect(err).toBeInstanceOf(Error);
      expect(err.message).toContain('o/r');
      expect(err.message).toContain('Checks: read');
      expect(err.message).toContain('403');
      expect(err.cause).toBeUndefined();
      const text = `${err.message} ${err.stack ?? ''} ${JSON.stringify(err)}`;
      expect(text).not.toContain('ghs_secrettoken123');
      expect(text).not.toContain('SECRET-BODY-TEXT');
      expect(text).not.toContain('Resource not accessible');
      expect(runs.isDone()).toBe(false);
      expect(jobs.isDone()).toBe(false);
      nock.cleanAll();
    });
  });

  test('a PAT forge still reads /user and the collaborator permission', async () => {
    const user = nock(api).get('/user').reply(200, { login: 'jm-bot' });
    nock(api)
      .get('/repos/o/r/rules/branches/main')
      .query(true)
      .reply(200, [
        {
          type: 'pull_request',
          ruleset_id: 1,
          parameters: { required_approving_review_count: 1, dismiss_stale_reviews_on_push: true },
        },
      ]);
    nock(api)
      .get('/repos/o/r/rulesets/1')
      .query({ includes_parents: 'true' })
      .reply(200, { enforcement: 'active', current_user_can_bypass: 'never' });
    const perm = nock(api)
      .get('/repos/o/r/collaborators/jm-bot/permission')
      .reply(200, { permission: 'admin', role_name: 'admin' });
    nock(api)
      .get('/repos/o/r/issues')
      .query((q) => q.creator === 'jm-bot')
      .reply(200, []);
    const f = new GitHubForge('o', 'r', 'tok');
    expect(await f.getBranchRules('main')).toMatchObject({
      kind: 'ok',
      rules: { viewerIsAdmin: true },
    });
    expect(await f.findIssueByMarker('<!-- m -->', '2026-01-01T00:00:00Z')).toBeNull();
    expect(user.isDone()).toBe(true);
    expect(perm.isDone()).toBe(true);
  });

  test.each([['Acme_App'], ['../x'], [''], [`ghp_${'abcdefghijklmnopqrstuvwxyzabcdefghij'}`]])(
    'a bad slug %j is refused without being echoed',
    (slug) => {
      let message = '';
      expect(() => {
        try {
          new GitHubForge('o', 'r', 'tok', { identity: { kind: 'app', slug, appId: '1' } });
        } catch (e) {
          message = (e as Error).message;
          throw e;
        }
      }).toThrow();
      expect(message).not.toBe('');
      if (slug) expect(message).not.toContain(slug);
    },
  );
});

describe('getBranchRules reads bypass per ruleset (spec §4.3, §5.2)', () => {
  const identity = { kind: 'app' as const, slug: 'acme-author', appId: '12345' };
  const rulesUrl = '/repos/o/r/rules/branches/main';
  const prRule = (id: number) => ({
    type: 'pull_request',
    ruleset_id: id,
    parameters: { required_approving_review_count: 1, dismiss_stale_reviews_on_push: true },
  });
  const updateRule = (id: number) => ({ type: 'update', ruleset_id: id, parameters: {} });
  const mockRuleset = (id: number, body: Record<string, unknown>) =>
    nock(api)
      .get(`/repos/o/r/rulesets/${id}`)
      .query({ includes_parents: 'true' })
      .reply(200, { id, enforcement: 'active', ...body });
  const mockViewer = () => {
    nock(api).get('/user').reply(200, { login: 'jm-bot' });
    nock(api)
      .get('/repos/o/r/collaborators/jm-bot/permission')
      .reply(200, { permission: 'write', role_name: 'write' });
  };
  const make = (mode: 'pat' | 'app') =>
    mode === 'app'
      ? new GitHubForge('o', 'r', 'ghs_tok', { identity })
      : new GitHubForge('o', 'r', 'tok');

  beforeAll(() => {
    nock.disableNetConnect();
  });
  afterEach(() => {
    expect(nock.pendingMocks()).toEqual([]);
    nock.cleanAll();
  });

  const fields = ['never', 'always', 'absent'] as const;
  const actorSets = {
    absent: undefined,
    'this app': [{ actor_id: 12345, actor_type: 'Integration', bypass_mode: 'always' }],
    'another app': [{ actor_id: 999, actor_type: 'Integration', bypass_mode: 'always' }],
    'a RepositoryRole only': [
      { actor_id: 12345, actor_type: 'RepositoryRole', bypass_mode: 'always' },
    ],
  } as const;
  const expected = (
    mode: 'pat' | 'app',
    field: (typeof fields)[number],
    actors: keyof typeof actorSets,
  ): 'yes' | 'no' | 'unknown' => {
    if (field === 'never') return 'no';
    if (field === 'always') return 'yes';
    if (mode === 'pat') return 'yes';
    if (actors === 'absent') return 'unknown';
    return actors === 'this app' ? 'yes' : 'no';
  };
  const cases = (['pat', 'app'] as const).flatMap((mode) =>
    fields.flatMap((field) =>
      (Object.keys(actorSets) as (keyof typeof actorSets)[]).map(
        (actors) => [mode, field, actors, expected(mode, field, actors)] as const,
      ),
    ),
  );

  test.each(cases)(
    '%s forge, field %s, bypass_actors %s → %s',
    async (mode, field, actors, can) => {
      nock(api)
        .get(rulesUrl)
        .query(true)
        .reply(200, [prRule(7)]);
      const a = actorSets[actors];
      mockRuleset(7, {
        name: 'jumpmaster',
        ...(field === 'absent' ? {} : { current_user_can_bypass: field }),
        ...(a ? { bypass_actors: a } : {}),
      });
      if (mode === 'pat') mockViewer();
      const res = await make(mode).getBranchRules('main');
      expect(res.kind).toBe('ok');
      if (res.kind !== 'ok') return;
      expect(res.rules.bypass).toEqual([
        { rulesetId: 7, name: 'jumpmaster', restrictUpdatesOnly: false, can },
      ]);
      expect(res.rules.viewerCanBypass).toBe(can === 'yes');
      expect(res.rules.asApp).toBe(mode === 'app' ? true : undefined);
    },
  );

  test('two rulesets with different answers give two entries', async () => {
    nock(api)
      .get(rulesUrl)
      .query(true)
      .reply(200, [prRule(1), updateRule(2)]);
    mockRuleset(1, { name: 'jumpmaster', current_user_can_bypass: 'never' });
    mockRuleset(2, { name: 'jumpmaster-merge', current_user_can_bypass: 'always' });
    const res = await make('app').getBranchRules('main');
    expect(res).toMatchObject({
      kind: 'ok',
      rules: {
        viewerCanBypass: true,
        asApp: true,
        bypass: [
          { rulesetId: 1, name: 'jumpmaster', restrictUpdatesOnly: false, can: 'no' },
          { rulesetId: 2, name: 'jumpmaster-merge', restrictUpdatesOnly: true, can: 'yes' },
        ],
      },
    });
  });

  test('restrictUpdatesOnly is false when the ruleset also has a pull_request rule', async () => {
    nock(api)
      .get(rulesUrl)
      .query(true)
      .reply(200, [updateRule(2), prRule(2)]);
    mockRuleset(2, { name: 'jumpmaster-merge', current_user_can_bypass: 'always' });
    const res = await make('app').getBranchRules('main');
    expect(res.kind === 'ok' && res.rules.bypass).toEqual([
      { rulesetId: 2, name: 'jumpmaster-merge', restrictUpdatesOnly: false, can: 'yes' },
    ]);
  });

  test('PAT regression: a ruleset without the field still reads viewerCanBypass true', async () => {
    nock(api)
      .get(rulesUrl)
      .query(true)
      .reply(200, [prRule(1)]);
    mockRuleset(1, { name: 'jumpmaster' });
    mockViewer();
    const res = await make('pat').getBranchRules('main');
    expect(res).toMatchObject({ kind: 'ok', rules: { viewerCanBypass: true } });
    expect(res.kind === 'ok' && 'asApp' in res.rules).toBe(false);
  });
});

describe('runnerOs (#990)', () => {
  test.each([
    [['macOS'], 'macOS'],
    [['macos-14'], 'macOS'],
    [['windows-latest'], 'Windows'],
    [['Windows'], 'Windows'],
    [['ubuntu-24.04'], 'Linux'],
    [['linux'], 'Linux'],
    [['self-hosted', 'Linux', 'X64'], 'Linux'],
    [['self-hosted', 'ARM64'], 'unknown'],
    [[], 'unknown'],
    // Not an OS label: a prefix alone, without the dash, is not enough.
    [['macosx', 'windowsy', 'ubuntu'], 'unknown'],
  ])('%j is %s', (labels, os) => {
    expect(runnerOs(labels)).toBe(os);
  });

  test('order matters: a set naming both macOS and Linux is macOS, and Windows beats Linux', () => {
    expect(runnerOs(['Linux', 'macOS'])).toBe('macOS');
    expect(runnerOs(['ubuntu-latest', 'windows-2022'])).toBe('Windows');
    expect(runnerOs(['windows-2022', 'macos-14'])).toBe('macOS');
  });
});

describe('digestCompareFiles (#1008): only the changed lines', () => {
  const one = (patch: string, o: Partial<CompareFile> = {}): CompareFile[] => [
    { filename: 'docs/log.md', status: 'modified', patch, ...o },
  ];
  const digest = (patch: string, o: Partial<CompareFile> = {}) => {
    const d = digestCompareFiles(one(patch, o));
    expect(d.complete).toBe(true);
    return d.digest;
  };
  const hunk = (header: string, ctx = ' a', plus = ['+x', '+y'], minus = ['-old']) =>
    [header, ctx, ...minus, ...plus, ' b'].join('\n');

  test('the base inserting 10 lines above the hunk (only the hunk header moves) carries', () => {
    expect(digest(hunk('@@ -50,6 +50,8 @@'))).toBe(digest(hunk('@@ -40,6 +40,8 @@')));
  });

  test('the base editing a context line next to the added line carries', () => {
    expect(digest(hunk('@@ -1,3 +1,4 @@', ' edited'))).toBe(digest(hunk('@@ -1,3 +1,4 @@')));
  });

  test('a context-only difference does not change it, nor does a hunk header', () => {
    const base = digest('@@ -1,2 +1,3 @@\n a\n+x\n b');
    expect(digest('@@ -7,2 +7,3 @@\n c\n+x\n d')).toBe(base);
    expect(digest('@@ -7,2 +7,3 @@\n+x')).toBe(base);
  });

  test("a hunk header's trailing function text changing does not change it", () => {
    expect(digest('@@ -1,2 +1,3 @@ function foo\n a\n+x')).toBe(
      digest('@@ -1,2 +1,3 @@ function bar\n a\n+x'),
    );
  });

  test("a conflict resolution changing one of the pull request's added lines is reviewed", () => {
    expect(digest(hunk('@@ -1 +1 @@', ' a', ['+x', '+z']))).not.toBe(digest(hunk('@@ -1 +1 @@')));
  });

  test("the pull request's removed line differing is reviewed", () => {
    expect(digest(hunk('@@ -1 +1 @@', ' a', ['+x', '+y'], ['-base version']))).not.toBe(
      digest(hunk('@@ -1 +1 @@')),
    );
  });

  test('the same added lines in a different order change it', () => {
    expect(digest(hunk('@@ -1 +1 @@', ' a', ['+y', '+x']))).not.toBe(digest(hunk('@@ -1 +1 @@')));
  });

  test('a file status change, or a rename changing its previous name, changes it', () => {
    const p = '@@ -1 +1 @@\n+x';
    const plain = digest(p);
    const added = digest(p, { status: 'added' });
    const renamedA = digest(p, { status: 'renamed', previous_filename: 'a.md' });
    const renamedB = digest(p, { status: 'renamed', previous_filename: 'b.md' });
    expect(new Set([plain, added, renamedA, renamedB]).size).toBe(4);
  });

  test('a no-newline marker added or removed changes it', () => {
    const marker = '\\ No newline at end of file';
    const without = digest('@@ -1 +1 @@\n-a\n+b');
    const after = digest(`@@ -1 +1 @@\n-a\n+b\n${marker}`);
    const between = digest(`@@ -1 +1 @@\n-a\n${marker}\n+b`);
    expect(new Set([without, after, between]).size).toBe(3);
  });

  test('a changed line cannot pass for a context line or a marker', () => {
    expect(digest('@@ -1 +1 @@\n+x')).not.toBe(digest('@@ -1 +1 @@\n-x'));
    expect(digest('@@ -1 +1 @@\n+x\n+y')).not.toBe(digest('@@ -1 +1 @@\n+x\n+y\n+'));
  });

  test('the incompleteness rules are unchanged, for both comparisons', () => {
    const incomplete = { digest: '', strict: '', complete: false };
    const f = (i: number): CompareFile => ({ filename: `f${i}`, status: 'modified', patch: '+x' });
    expect(digestCompareFiles(undefined)).toEqual(incomplete);
    expect(digestCompareFiles(Array.from({ length: 300 }, (_, i) => f(i)))).toEqual(incomplete);
    expect(digestCompareFiles(Array.from({ length: 299 }, (_, i) => f(i))).complete).toBe(true);
    expect(digestCompareFiles([f(1), { filename: 'logo.png', status: 'modified' }])).toEqual(
      incomplete,
    );
    // A NUL anywhere in a field, even a context line the digest no longer reads.
    expect(digestCompareFiles(one('@@ -1 +1 @@\n a\0b\n+x'))).toEqual(incomplete);
    expect(digestCompareFiles(one('+x\0'))).toEqual(incomplete);
    expect(digestCompareFiles(one('+x', { filename: 'a\0b' }))).toEqual(incomplete);
    expect(digestCompareFiles(one('+x', { status: 'renamed', previous_filename: '\0' }))).toEqual(
      incomplete,
    );
  });
});

describe('the strict comparison (#1037): the whole diff but hunk line numbers', () => {
  const both = (a: CompareFile[], b: CompareFile[]) => {
    const [x, y] = [digestCompareFiles(a), digestCompareFiles(b)];
    expect(x.complete && y.complete).toBe(true);
    expect(x.strict).toMatch(/^[0-9a-f]{64}$/);
    return { lenient: x.digest === y.digest, strict: x.strict === y.strict };
  };

  test('two hunks and one merged hunk with the same lines are not equal', () => {
    expect(both(MOVED_LINE.twoHunks, MOVED_LINE.oneHunk)).toEqual({ lenient: true, strict: false });
  });

  test('the same line under different context (another function) is not equal', () => {
    expect(both(MOVED_LINE.inA, MOVED_LINE.inB)).toEqual({ lenient: true, strict: false });
    expect(both(BASE_MOVE.before, BASE_MOVE.shifted)).toEqual({ lenient: true, strict: false });
  });

  test('a diff that differs only in hunk-header line numbers is equal', () => {
    expect(both(MOVED_LINE.inA, MOVED_LINE.renumbered)).toEqual({ lenient: true, strict: true });
  });

  test("a hunk header's section text still counts", () => {
    const patch = (section: string) => [
      { filename: 'a', status: 'modified', patch: `@@ -1,2 +1,3 @@${section}\n a\n+x` },
    ];
    expect(both(patch(' function foo'), patch(' function bar')).strict).toBe(false);
  });

  test('sameChange compares lenient or strict, in full and non-empty only', () => {
    const d = (digest: string, strict: string, complete = true) => ({ digest, strict, complete });
    expect(sameChange(d('l', 's1'), d('l', 's2'), true)).toBe(true);
    expect(sameChange(d('l', 's1'), d('l', 's2'), false)).toBe(false);
    expect(sameChange(d('l1', 's'), d('l2', 's'), false)).toBe(true);
    expect(sameChange(d('l', 's'), d('l', 's', false), true)).toBe(false);
    expect(sameChange(d('l', 's', false), d('l', 's'), false)).toBe(false);
    expect(sameChange(d('', ''), d('', ''), true)).toBe(false);
    expect(sameChange(d('', ''), d('', ''), false)).toBe(false);
  });
});

describe('isForgeMerge (#1037)', () => {
  const c = {
    parents: ['from', 'base1'],
    committer: { name: 'GitHub', email: 'noreply@github.com' },
    verified: true,
  };
  test('parents [from, a recorded base], GitHub as committer and a verified signature', () => {
    expect(isForgeMerge(c, 'from', ['base0', 'base1'])).toBe(true);
    expect(isForgeMerge(c, 'from', ['base2'])).toBe(false);
    expect(isForgeMerge(c, 'other', ['base1'])).toBe(false);
    expect(isForgeMerge({ ...c, verified: false }, 'from', ['base1'])).toBe(false);
    expect(isForgeMerge({ ...c, committer: null }, 'from', ['base1'])).toBe(false);
    expect(isForgeMerge({ ...c, parents: ['from'] }, 'from', ['base1'])).toBe(false);
  });
});
