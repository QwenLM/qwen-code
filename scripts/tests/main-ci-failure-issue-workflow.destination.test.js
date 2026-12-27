/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

describe('main CI failure issue workflow — failure destination', () => {
  const workflow = readFileSync(
    '.github/workflows/main-ci-failure-issue.yml',
    'utf8',
  );
  const { jobs } = parse(workflow);
  const destination = jobs.analyze.steps.find(
    (step) => step.id === 'destination',
  );

  const toGraphqlNode = (entry) => ({
    number: entry.number,
    state: entry.merged_at
      ? 'MERGED'
      : entry.state === 'closed'
        ? 'CLOSED'
        : 'OPEN',
    mergedAt: entry.merged_at ?? null,
    headRefOid: entry.head?.sha ?? null,
    baseRefName: entry.base?.ref ?? null,
    baseRepository: entry.base?.repo
      ? { nameWithOwner: entry.base.repo.full_name }
      : null,
  });

  const resolve = (
    prs,
    overrides = {},
    ghScript,
    { expectStatus = 0 } = {},
  ) => {
    const tmp = mkdtempSync(join(tmpdir(), 'java-ci-destination-'));
    try {
      writeFileSync(join(tmp, 'pulls.json'), JSON.stringify(prs));
      writeFileSync(
        join(tmp, 'graphql.json'),
        JSON.stringify({
          data: { search: { nodes: prs.map(toGraphqlNode) } },
        }),
      );
      writeFileSync(
        join(tmp, 'gh'),
        ghScript ??
          `#!/usr/bin/env bash
printf '%s\\n' "$@" >> "\${RUNNER_TEMP}/lookup-args"
printf '%s\\n' "$*" >> "\${RUNNER_TEMP}/calls.log"
if [[ "\${1:-}" == 'api' && "\${2:-}" == 'graphql' ]]; then
  cat "\${RUNNER_TEMP}/graphql.json"
else
  cat "\${RUNNER_TEMP}/pulls.json"
fi
`,
      );
      chmodSync(join(tmp, 'gh'), 0o755);
      const output = join(tmp, 'output');
      const result = spawnSync('bash', ['-e', '-c', destination.run], {
        encoding: 'utf8',
        env: {
          ...process.env,
          PATH: `${tmp}:${process.env.PATH}`,
          RUNNER_TEMP: tmp,
          GITHUB_OUTPUT: output,
          REPO: 'QwenLM/qwen-code',
          EVENT_NAME: 'pull_request_review',
          HEAD_BRANCH: 'ci/java',
          // An approval run records the BASE repository here even when
          // the PR head lives in a fork; the step no longer consults it,
          // and the fork cases below keep passing it to document that.
          HEAD_REPO: 'QwenLM/qwen-code',
          HEAD_SHA: 'tested-head',
          // A fresh approval run, which is what the guard keeps filing.
          RUN_ATTEMPT: '1',
          ...overrides,
        },
      });
      expect(result.status, result.stderr).toBe(expectStatus);
      return {
        output: existsSync(output) ? readFileSync(output, 'utf8') : '',
        stdout: result.stdout,
        args: existsSync(join(tmp, 'lookup-args'))
          ? readFileSync(join(tmp, 'lookup-args'), 'utf8')
          : '',
        calls: existsSync(join(tmp, 'calls.log'))
          ? readFileSync(join(tmp, 'calls.log'), 'utf8')
              .trim()
              .split('\n')
              .filter(Boolean)
          : [],
      };
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  };

  const pr = (extra = {}) => ({
    number: 14472,
    head: { sha: 'tested-head', repo: { full_name: 'QwenLM/qwen-code' } },
    base: { ref: 'main', repo: { full_name: 'QwenLM/qwen-code' } },
    merged_at: null,
    ...extra,
  });

  it('reports an approval failure with no workflow_run pull_requests association in one GraphQL lookup', () => {
    const resolved = resolve([pr()]);
    expect(resolved.output).toBe('pr_number=14472\nfile_issue=false\n');
    expect(resolved.stdout).not.toContain('::warning::');
    expect(resolved.calls).toHaveLength(1);
    expect(resolved.calls[0]).toContain('api graphql');
    expect(resolved.args).toContain(
      'q=repo:QwenLM/qwen-code is:pr base:main tested-head',
    );
    expect(resolved.args).not.toContain('state=all');
    expect(resolved.args).not.toContain('--paginate');
  });

  it('falls back to commits/{sha}/pulls when GraphQL search lags or fails and stops before listing open PRs', () => {
    for (const gqlMode of ['empty', 'error', 'null-data', 'gql-errors']) {
      const gh = `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "\${RUNNER_TEMP}/calls.log"
if [[ "\${2:-}" == 'graphql' ]]; then
  case '${gqlMode}' in
    error)
      echo '{"message":"API rate limit exceeded"}'
      exit 1
      ;;
    null-data)
      echo '{"data":null}'
      ;;
    gql-errors)
      echo '{"errors":[{"message":"API rate limit already exceeded"}]}'
      ;;
    *)
      echo '{"data":{"search":{"nodes":[null,"bad",{}]}}}'
      ;;
  esac
elif [[ "$*" == *commits/tested-head/pulls* ]]; then
  cat "\${RUNNER_TEMP}/pulls.json"
else
  echo '[]'
fi
`;
      const resolved = resolve(
        [pr({ merged_at: '2026-10-17T16:15:57Z' })],
        {},
        gh,
      );
      expect(resolved.output).toBe('pr_number=14472\nfile_issue=true\n');
      expect(resolved.stdout).not.toContain('::error::');
      expect(resolved.calls).toHaveLength(2);
      expect(resolved.calls[0]).toContain('api graphql');
      expect(resolved.calls[1]).toContain(
        'repos/QwenLM/qwen-code/commits/tested-head/pulls?per_page=100',
      );
      expect(resolved.calls.join('\n')).not.toContain('--paginate');
    }
  });

  it('falls back to a single page of recent open PRs for an unindexed open fork PR', () => {
    const gh = `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "\${RUNNER_TEMP}/calls.log"
if [[ "\${2:-}" == 'graphql' ]]; then
  echo '{"data":{"search":{"nodes":[]}}}'
elif [[ "$*" == *commits/tested-head/pulls* ]]; then
  echo '[]'
elif [[ "$*" == *'pulls?state=open&sort=updated&direction=desc&per_page=100'* ]]; then
  cat "\${RUNNER_TEMP}/pulls.json"
else
  exit 1
fi
`;
    const resolved = resolve(
      [
        pr({
          head: {
            sha: 'tested-head',
            repo: { full_name: 'CanReader/qwen-code' },
          },
        }),
      ],
      {},
      gh,
    );
    expect(resolved.output).toBe('pr_number=14472\nfile_issue=false\n');
    expect(resolved.calls).toHaveLength(3);
    expect(resolved.calls[2]).toContain(
      'repos/QwenLM/qwen-code/pulls?state=open&sort=updated&direction=desc&per_page=100',
    );
    expect(resolved.calls.join('\n')).not.toContain('state=all');
    expect(resolved.calls.join('\n')).not.toContain('--paginate');
  });

  it('makes no API calls when HEAD_SHA is empty', () => {
    const resolved = resolve([pr()], { HEAD_SHA: '' });
    expect(resolved.output).toBe('pr_number=\nfile_issue=false\n');
    expect(resolved.calls).toEqual([]);
    expect(resolved.stdout).toContain('::warning::');
  });

  it('keeps file_issue boolean and fails loudly when gh exits zero with empty stdout', () => {
    const gh = `#!/usr/bin/env bash\nexit 0\n`;
    const resolved = resolve([], {}, gh, { expectStatus: 1 });
    expect(resolved.output).toBe('pr_number=\nfile_issue=false\n');
    expect(resolved.stdout).toContain('::error::');
    expect(resolved.stdout).not.toContain('::warning::');
  });

  it('rejects decoy PRs targeting a different base branch or repository', () => {
    const resolved = resolve([
      pr({
        base: { ref: 'release/v1', repo: { full_name: 'QwenLM/qwen-code' } },
      }),
      pr({ base: { ref: 'main', repo: { full_name: 'OtherOrg/qwen-code' } } }),
    ]);
    expect(resolved.output).toBe('pr_number=\nfile_issue=false\n');
    expect(resolved.stdout).toContain('::warning::');
  });

  it('resolves a fork approval run, which records the base repository as its head repository', () => {
    // On a pull_request_review run head_repository is the BASE repository
    // even when the PR head lives in a fork, so a listing filter derived
    // from it finds nothing; the exact head SHA qualifies the PR instead.
    // Measured against the live API on 2026-10-17: 21 of the 60 most
    // recent Managed Agent gate approval runs are fork PRs.
    const resolved = resolve([
      pr({
        head: {
          sha: 'tested-head',
          repo: { full_name: 'CanReader/qwen-code' },
        },
      }),
    ]);
    expect(resolved.output).toBe('pr_number=14472\nfile_issue=false\n');
  });

  it('passes the attempt to the destination guard', () => {
    // Without this wiring the guard reads an empty attempt and every
    // rerun files exactly as before.
    expect(destination.env.RUN_ATTEMPT).toBe(
      '${{ github.event.workflow_run.run_attempt }}',
    );
  });

  it('wires the filed issue URL into the PR commenter', () => {
    // A renamed output renders ISSUE_URL empty, which now selects the
    // recovery branch instead of linking a first comment to its issue.
    expect(jobs.report_pr.steps[0].env.ISSUE_URL).toBe(
      '${{ needs.file_issue.outputs.issue_url }}',
    );
    expect(jobs.file_issue.outputs.issue_url).toBe(
      '${{ steps.issue.outputs.issue_url }}',
    );
  });

  it('also files an issue when the failed PR already merged', () => {
    expect(resolve([pr({ merged_at: '2026-10-17T16:15:57Z' })]).output).toBe(
      'pr_number=14472\nfile_issue=true\n',
    );
  });

  it.each(['pull_request', 'pull_request_review'])(
    'does not file for a %s rerun of a merged PR workflow',
    (eventName) => {
      // Run 39768204855's attempt 2 re-ran the PR's pre-merge workflow; the
      // lock timeout it hit could not describe main, and filing it created
      // #15239. Main's own push and nightly runs carry that signal. That
      // rerun carried `pull_request`; a rerun of an approval run carries
      // the harness's default. Both are the PR's pre-merge workflow.
      const resolved = resolve([pr({ merged_at: '2026-10-17T16:15:57Z' })], {
        EVENT_NAME: eventName,
        RUN_ATTEMPT: '2',
      });
      expect(resolved.output).toBe('pr_number=14472\nfile_issue=false\n');
      expect(resolved.stdout).toContain(
        "Attempt 2 of the PR's pre-merge workflow",
      );
    },
  );

  it('files a fresh dispatch on a merged PR branch', () => {
    // A maintainer's manual run is attempt 1 even when it starts long
    // after the merge; only reruns are stale.
    expect(
      resolve([pr({ merged_at: '2026-10-17T16:15:57Z' })], {
        EVENT_NAME: 'workflow_dispatch',
        HEAD_BRANCH: 'ci/java',
      }).output,
    ).toBe('pr_number=14472\nfile_issue=true\n');
  });

  it('files a rerun of a fresh dispatch on a merged PR branch', () => {
    // A dispatch's attempt counts its own manual runs, not a rerun of the
    // PR's pre-merge workflow; suppressing it would drop a real failure of
    // the tree the merged branch now carries.
    expect(
      resolve([pr({ merged_at: '2026-10-17T16:15:57Z' })], {
        EVENT_NAME: 'workflow_dispatch',
        HEAD_BRANCH: 'ci/java',
        RUN_ATTEMPT: '2',
      }).output,
    ).toBe('pr_number=14472\nfile_issue=true\n');
  });

  it('falls back to filing when the attempt is unreadable', () => {
    // The guard must not turn a missing payload field into silence: before
    // this change every merged-PR failure filed, and an unreadable attempt
    // keeps that direction — and says so.
    const resolved = resolve([pr({ merged_at: '2026-10-17T16:15:57Z' })], {
      RUN_ATTEMPT: '',
    });
    expect(resolved.output).toBe('pr_number=14472\nfile_issue=true\n');
    expect(resolved.stdout).toContain(
      'No run_attempt in the workflow_run payload',
    );
  });

  it('does not report a superseded head, wherever the same-named branch lives', () => {
    // The exact head SHA qualifies the PR: a branch whose head is another
    // commit must not attract the comment meant for this run's commit —
    // including a same-named branch on an unrelated fork.
    for (const repo of ['QwenLM/qwen-code', 'someone/qwen-code']) {
      const resolved = resolve([
        pr({ head: { sha: 'new-head', repo: { full_name: repo } } }),
      ]);
      expect(resolved.output).toBe('pr_number=\nfile_issue=false\n');
      expect(resolved.stdout).toContain('::warning::');
    }
  });

  it('does not report a PR closed without merging', () => {
    // A closed-unmerged PR satisfies every other term (including exact head
    // SHA) but must not be handed a permanent bot comment.
    const closed = resolve([pr({ state: 'closed' })]);
    expect(closed.output).toBe('pr_number=\nfile_issue=false\n');
    expect(closed.stdout).toContain('::warning::');
    expect(
      resolve([pr({ state: 'closed', merged_at: '2026-10-17T16:15:57Z' })])
        .output,
    ).toBe('pr_number=14472\nfile_issue=true\n');
  });

  it('never files an issue for a contributor-triggered run, even on a main-named branch', () => {
    // A fork PR can be opened from the contributor's own main branch
    // (managed-agent-gate.yml accepts it); the event allow-list in the
    // first arm is the only thing routing such a run to the PR instead of
    // to a main-regression issue for unmerged code.
    const resolved = resolve(
      [
        pr({
          head: {
            sha: 'tested-head',
            repo: { full_name: 'someone/qwen-code' },
          },
        }),
      ],
      {
        EVENT_NAME: 'pull_request',
        HEAD_BRANCH: 'main',
        HEAD_REPO: 'someone/qwen-code',
      },
    );
    expect(resolved.output).toBe('pr_number=14472\nfile_issue=false\n');
  });

  it.each(['workflow_dispatch', 'schedule'])(
    'files a main %s failure without a PR',
    (event) => {
      const resolved = resolve([], {
        EVENT_NAME: event,
        HEAD_BRANCH: 'main',
      });
      expect(resolved.output).toBe('pr_number=\nfile_issue=true\n');
      expect(resolved.args).toBe('');
      expect(resolved.stdout).not.toContain('::warning::');
    },
  );

  it('still files for a later attempt of a main run', () => {
    // The attempt guard lives in the PR-lookup else branch, so a main run
    // files at every attempt; hoisting it below the `fi` would silently
    // delete main's attempt-2 recovery path.
    expect(
      resolve([], {
        EVENT_NAME: 'push',
        HEAD_BRANCH: 'main',
        RUN_ATTEMPT: '2',
      }).output,
    ).toBe('pr_number=\nfile_issue=true\n');
  });

  it('warns and reports nothing when the run resolves to no destination', () => {
    // A manual dispatch on a branch with no open PR is admitted and then
    // dropped; the warning keeps the miss distinguishable from "correctly
    // nothing to report".
    const resolved = resolve([], {
      EVENT_NAME: 'workflow_dispatch',
      HEAD_BRANCH: 'ci/java-experiment',
    });
    expect(resolved.output).toBe('pr_number=\nfile_issue=false\n');
    expect(resolved.stdout).toContain('::warning::');
  });

  it('treats commits/{sha}/pulls HTTP 422 missing-commit as a clean miss when other tiers succeed', () => {
    const gh = `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "\${RUNNER_TEMP}/calls.log"
if [[ "\${2:-}" == 'graphql' ]]; then
  echo '{"data":{"search":{"nodes":[]}}}'
elif [[ "$*" == *commits/tested-head/pulls* ]]; then
  echo '{"message":"No commit found for SHA: tested-head","status":"422"}'
  echo 'gh: No commit found for SHA: tested-head (HTTP 422)' >&2
  exit 1
else
  cat "\${RUNNER_TEMP}/pulls.json"
fi
`;
    const miss = resolve([], {}, gh);
    expect(miss.output).toBe('pr_number=\nfile_issue=false\n');
    expect(miss.stdout).toContain('::warning::');
    expect(miss.stdout).not.toContain('::error::');
    expect(miss.calls).toHaveLength(3);

    const matched = resolve(
      [
        pr({
          head: {
            sha: 'tested-head',
            repo: { full_name: 'CanReader/qwen-code' },
          },
        }),
      ],
      {},
      gh,
    );
    expect(matched.output).toBe('pr_number=14472\nfile_issue=false\n');
    expect(matched.stdout).not.toContain('::warning::');
    expect(matched.stdout).not.toContain('::error::');
  });

  it('fails loudly with ::error:: when the PR lookup fails due to API errors or rate limits', () => {
    // When no destination is resolved because GitHub API lookups errored
    // (for example HTTP 403 rate limits or bad credentials), exiting green
    // with a warning silently drops both the PR comment and any merged-PR
    // issue. Emit an error annotation and exit non-zero so the missed report
    // is observable.
    for (const body of [
      '{"message":"API rate limit exceeded for installation"}',
      '{"message":"Bad credentials"}',
      '',
    ]) {
      const gh = `#!/usr/bin/env bash\nprintf '%s' '${body}'\nexit 1\n`;
      const resolved = resolve([], {}, gh, { expectStatus: 1 });
      expect(resolved.output).toBe('pr_number=\nfile_issue=false\n');
      expect(resolved.stdout).toContain('::error::');
      expect(resolved.stdout).not.toContain('::warning::');
    }
  });

  it('fails loudly when any lookup tier errors and no fallback matches a PR', () => {
    const cases = [
      // GraphQL returns rate-limit errors with exit 0 while REST returns 403.
      `#!/usr/bin/env bash
if [[ "\${2:-}" == 'graphql' ]]; then
  echo '{"errors":[{"message":"API rate limit already exceeded"}]}'
else
  echo '{"message":"API rate limit exceeded"}'
  exit 1
fi
`,
      // GraphQL returns rate-limit errors with exit 0 while REST returns empty
      // arrays — cannot certify a clean miss (for example a merged fork PR).
      `#!/usr/bin/env bash
if [[ "\${2:-}" == 'graphql' ]]; then
  echo '{"errors":[{"message":"API rate limit already exceeded"}]}'
else
  echo '[]'
fi
`,
      // GraphQL succeeds empty, commits/{sha}/pulls fails with 500, open PRs
      // returns empty — cannot certify a clean miss.
      `#!/usr/bin/env bash
if [[ "\${2:-}" == 'graphql' ]]; then
  echo '{"data":{"search":{"nodes":[]}}}'
elif [[ "$*" == *commits/tested-head/pulls* ]]; then
  echo '{"message":"Internal Server Error"}'
  exit 1
else
  echo '[]'
fi
`,
      // GraphQL and commits/{sha}/pulls succeed empty, open PRs fails with 403
      // — cannot certify a clean miss for an unindexed open fork PR.
      `#!/usr/bin/env bash
if [[ "\${2:-}" == 'graphql' ]]; then
  echo '{"data":{"search":{"nodes":[]}}}'
elif [[ "$*" == *commits/tested-head/pulls* ]]; then
  echo '[]'
else
  echo '{"message":"API rate limit exceeded"}'
  exit 1
fi
`,
    ];
    for (const gh of cases) {
      const resolved = resolve([], {}, gh, { expectStatus: 1 });
      expect(resolved.output).toBe('pr_number=\nfile_issue=false\n');
      expect(resolved.stdout).toContain('::error::');
      expect(resolved.stdout).not.toContain('::warning::');
    }
  });
});
