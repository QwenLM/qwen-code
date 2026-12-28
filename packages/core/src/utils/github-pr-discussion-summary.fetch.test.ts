/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchGitHubPullRequestDiscussionSummary } from './github-pr-discussion-summary.js';

const mockState = vi.hoisted(() => ({
  overrideGhBinary: undefined as string | undefined,
}));

vi.mock('./github-prs.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./github-prs.js')>();
  return {
    ...actual,
    resolveGhBinary: (
      env: Readonly<Record<string, string | undefined>>,
      cwd: string,
    ) => mockState.overrideGhBinary ?? actual.resolveGhBinary(env, cwd),
  };
});

function makeGraphqlPayload(prOverrides: Record<string, unknown> = {}) {
  return JSON.stringify({
    data: {
      repository: {
        pullRequest: {
          number: 42,
          title: 'Add PR discussion sheet',
          url: 'https://github.com/QwenLM/qwen-code/pull/42',
          state: 'OPEN',
          headRefOid: '16cf5e301053abcdef1234567890abcdef123456',
          reviewDecision: 'CHANGES_REQUESTED',
          comments: {
            pageInfo: { hasPreviousPage: false },
            nodes: [],
          },
          reviews: {
            pageInfo: { hasPreviousPage: false },
            nodes: [],
          },
          reviewThreads: {
            pageInfo: { hasPreviousPage: false },
            nodes: [],
          },
          ...prOverrides,
        },
      },
    },
  });
}

describe('fetchGitHubPullRequestDiscussionSummary subprocess integration', () => {
  const dirs: string[] = [];
  afterEach(() => {
    mockState.overrideGhBinary = undefined;
    for (const dir of dirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeRepoAndFakeGh(scriptBody: string): {
    repoDir: string;
    binDir: string;
  } {
    const root = mkdtempSync(path.join(tmpdir(), 'gh-pr-discussion-'));
    dirs.push(root);
    const repoDir = path.join(root, 'repo');
    const binDir = path.join(root, 'bin');
    mkdirSync(repoDir);
    mkdirSync(binDir);
    execFileSync('git', ['init', '-q'], { cwd: repoDir });
    const ghPath = path.join(binDir, 'gh');
    writeFileSync(ghPath, `#!/usr/bin/env bash\n${scriptBody}\n`, 'utf8');
    chmodSync(ghPath, 0o755);
    return { repoDir, binDir };
  }

  it('handles explicit hostname, hostless owner/repo, github.com with GH_HOST, and port-qualified GH_HOST without --hostname', async () => {
    const { repoDir, binDir } = makeRepoAndFakeGh('exit 0');
    const argsFile = path.join(repoDir, 'args.txt');
    const hostEnvFile = path.join(repoDir, 'gh-host.txt');
    const ghPath = path.join(binDir, 'gh');
    writeFileSync(
      ghPath,
      `#!/usr/bin/env bash\nprintf '%s\\n' "$@" > "${argsFile}"\nprintf '%s' "\${GH_HOST:-}" > "${hostEnvFile}"\ncat <<'EOF'\n${makeGraphqlPayload()}\nEOF\n`,
      'utf8',
    );
    chmodSync(ghPath, 0o755);

    const env = { PATH: `${binDir}:${process.env['PATH'] ?? ''}` };

    const res = await fetchGitHubPullRequestDiscussionSummary(
      repoDir,
      42,
      env,
      'ghe.example.com/QwenLM/qwen-code',
    );
    expect(res.kind).toBe('ok');
    const recorded = readFileSync(argsFile, 'utf8');
    expect(recorded).toContain('--hostname\nghe.example.com');
    expect(recorded).toContain('-f\nowner=QwenLM');
    expect(recorded).toContain('-f\nname=qwen-code');
    expect(recorded).toContain('-F\nnumber=42');

    const hostlessRes = await fetchGitHubPullRequestDiscussionSummary(
      repoDir,
      42,
      env,
      'QwenLM/qwen-code',
    );
    expect(hostlessRes.kind).toBe('ok');
    expect(readFileSync(argsFile, 'utf8')).not.toContain('--hostname');

    const portRes = await fetchGitHubPullRequestDiscussionSummary(
      repoDir,
      42,
      env,
      'ghe.example.com:8443/QwenLM/qwen-code',
    );
    expect(portRes.kind).toBe('ok');
    expect(readFileSync(argsFile, 'utf8')).not.toContain('--hostname');
    expect(readFileSync(hostEnvFile, 'utf8')).toBe('ghe.example.com:8443');

    const dotComRes = await fetchGitHubPullRequestDiscussionSummary(
      repoDir,
      42,
      { ...env, GH_HOST: 'ghe.example.com' },
      'github.com/QwenLM/qwen-code',
    );
    expect(dotComRes.kind).toBe('ok');
    expect(readFileSync(argsFile, 'utf8')).toContain('--hostname\ngithub.com');
  });

  it('omits binary field when gh is resolved via PATH as bare "gh" and includes it for absolute fallback paths', async () => {
    const { repoDir, binDir } = makeRepoAndFakeGh(
      'echo "gh: API rate limit exceeded" >&2; exit 1',
    );
    const viaPath = await fetchGitHubPullRequestDiscussionSummary(repoDir, 42, {
      PATH: `${binDir}:${process.env['PATH'] ?? ''}`,
    });
    expect(viaPath.kind).toBe('failed');
    if (viaPath.kind === 'failed') {
      expect(viaPath.binary).toBeUndefined();
      expect(viaPath.message).toContain('gh: API rate limit exceeded');
    }

    const absGh = path.join(binDir, 'gh');
    mockState.overrideGhBinary = absGh;
    const viaFallback = await fetchGitHubPullRequestDiscussionSummary(
      repoDir,
      42,
      {
        PATH: '/nonexistent-dir-only',
      },
    );
    expect(viaFallback.kind).toBe('failed');
    if (viaFallback.kind === 'failed') {
      expect(viaFallback.binary).toBe(absGh);
    }
  });

  it('returns not_found when GraphQL returns null pullRequest', async () => {
    const { repoDir, binDir } = makeRepoAndFakeGh(
      `echo '{"data":{"repository":{"pullRequest":null}}}'`,
    );
    const res = await fetchGitHubPullRequestDiscussionSummary(repoDir, 99999, {
      PATH: `${binDir}:${process.env['PATH'] ?? ''}`,
    });
    expect(res).toEqual({ kind: 'not_found' });
  });

  it('returns not_a_repo outside a git directory when no repo arg is passed', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'gh-pr-discussion-norepo-'));
    dirs.push(dir);
    const res = await fetchGitHubPullRequestDiscussionSummary(dir, 42);
    expect(res).toEqual({ kind: 'not_a_repo' });
  });

  it('hermetically returns cli_unavailable when resolved gh binary is missing', async () => {
    const { repoDir } = makeRepoAndFakeGh('exit 0');
    mockState.overrideGhBinary = path.join(
      repoDir,
      'definitely-missing-gh-binary',
    );
    const res = await fetchGitHubPullRequestDiscussionSummary(repoDir, 42, {
      PATH: '/nonexistent-dir-only',
    });
    expect(res).toEqual({ kind: 'cli_unavailable' });
  });

  it('rejects unsafe repo arguments with reason invalid_repo without spawning gh', async () => {
    const { repoDir, binDir } = makeRepoAndFakeGh('exit 99');
    const sentinel = path.join(repoDir, 'gh-was-spawned');
    const ghPath = path.join(binDir, 'gh');
    writeFileSync(
      ghPath,
      `#!/usr/bin/env bash\ntouch "${sentinel}"\nexit 99\n`,
      'utf8',
    );
    chmodSync(ghPath, 0o755);
    const env = { PATH: `${binDir}:${process.env['PATH'] ?? ''}` };

    const unsafe = await fetchGitHubPullRequestDiscussionSummary(
      repoDir,
      42,
      env,
      '--flag/repo',
    );
    expect(unsafe).toMatchObject({
      kind: 'failed',
      reason: 'invalid_repo',
    });
    expect(existsSync(sentinel)).toBe(false);
  });
});
