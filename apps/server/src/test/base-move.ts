import type { CompareFile } from '../forge/github.js';

/**
 * One pull request's change, read before and after the base branch moved (#1008). The base added
 * ten lines above the pull request's hunk in a shared log and edited a context line next to it,
 * so the hunk header's line numbers and the context differ while the `+`/`-` lines don't.
 */
const LOG = 'docs/decisions.md';
const added = [
  '+- 2026-12-01: keep an approval when the base moves',
  '+- 2026-12-02: digest lines',
];

const logPatch = (start: number, ctx: string, plus: readonly string[] = added) =>
  [
    `@@ -${start},6 +${start},8 @@ ## Decisions`,
    ` - ${ctx}`,
    ' - two',
    ' - three',
    ...plus,
    ' - four',
    ' - five',
    ' - six',
  ].join('\n');

const codePatch = (start: number) =>
  [
    `@@ -${start},3 +${start},3 @@ export function f() {`,
    '   const x = 1;',
    '-  return x;',
    '+  return x + 1;',
    ' }',
  ].join('\n');

/** The compare file list at the approved head, and after a base move. */
export const BASE_MOVE = {
  /** At the approved head. */
  before: [
    { filename: LOG, status: 'modified', patch: logPatch(40, 'one') },
    { filename: 'src/f.ts', status: 'modified', patch: codePatch(3) },
  ] as CompareFile[],
  /** After the base moved: line numbers shifted, one context line edited, same changed lines. */
  shifted: [
    { filename: LOG, status: 'modified', patch: logPatch(50, 'one, edited on the base') },
    { filename: 'src/f.ts', status: 'modified', patch: codePatch(13) },
  ] as CompareFile[],
  /** The same move, with one of the pull request's `+` lines different. */
  changedLine: [
    {
      filename: LOG,
      status: 'modified',
      patch: logPatch(50, 'one, edited on the base', [added[0] as string, '+- 2026-12-02: other']),
    },
    { filename: 'src/f.ts', status: 'modified', patch: codePatch(13) },
  ] as CompareFile[],
};

/** A GitHub `compareCommitsWithBasehead` body for `files`. */
export const githubCompare = (files: readonly CompareFile[]) => ({
  ahead_by: 1,
  behind_by: 0,
  base_commit: { sha: 'b1' },
  merge_base_commit: { sha: 'mb' },
  files,
});

/** A GitLab `/repository/compare` body for the same files (GitLab diffs end with a newline). */
export const gitlabCompare = (files: readonly CompareFile[]) => ({
  commits: [],
  compare_timeout: false,
  diffs: files.map((f) => ({
    old_path: f.previous_filename ?? f.filename,
    new_path: f.filename,
    new_file: f.status === 'added',
    renamed_file: f.status === 'renamed',
    deleted_file: f.status === 'removed',
    diff: `${f.patch ?? ''}\n`,
  })),
});
