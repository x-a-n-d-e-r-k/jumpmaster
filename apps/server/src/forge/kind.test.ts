import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';
import { GITLAB_NO_GITHUB_GUIDANCE, gitlabNoAuthorToken } from './kind.js';

describe('gitlabNoAuthorToken (issue #1005)', () => {
  test('with an id it names the vault entry to set', () => {
    expect(gitlabNoAuthorToken('lab')).toBe(
      'this GitLab project has no author token: set gitlab-pat/lab/author',
    );
  });

  test('without an id it names the entry with a <zone> placeholder', () => {
    expect(gitlabNoAuthorToken()).toBe(
      'this GitLab project has no author token: set gitlab-pat/<zone>/author',
    );
  });
});

describe('GITLAB_NO_GITHUB_GUIDANCE', () => {
  test('says GitHub guidance does not apply to a GitLab project', () => {
    expect(GITLAB_NO_GITHUB_GUIDANCE).toMatch(/GitHub/);
    expect(GITLAB_NO_GITHUB_GUIDANCE).toMatch(/GitLab project/);
    expect(GITLAB_NO_GITHUB_GUIDANCE).toMatch(/does not apply/);
  });
});

describe('the old "not supported yet" refusal is gone', () => {
  const OLD = ['GitLab zones are', 'not supported yet'].join(' ');
  const src = join(dirname(fileURLToPath(import.meta.url)), '..');

  function sources(dir: string): string[] {
    const out: string[] = [];
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) out.push(...sources(path));
      else if (name.endsWith('.ts') && !name.endsWith('.test.ts')) out.push(path);
    }
    return out;
  }

  test('no non-test source file under apps/server/src contains it', () => {
    const files = sources(src);
    expect(files.length).toBeGreaterThan(10);
    expect(files.filter((f) => readFileSync(f, 'utf8').includes(OLD))).toEqual([]);
  });
});
