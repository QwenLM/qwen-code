/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execSync } from 'node:child_process';
import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  readSessionPrs,
  writeSessionPrs,
} from '@qwen-code/qwen-code-core/services/session-pr-service.js';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import { readWorktreeSession } from '@qwen-code/qwen-code-core/services/worktreeSessionService.js';
import {
  fetchAttributionRepoKeys,
  fetchGitHubPullRequests,
  fetchRemoteWebUrl,
} from '@qwen-code/qwen-code-core/utils/github-prs.js';
import type { AcpSessionBridge } from '../acp-session-bridge.js';
import type { WorkspaceRuntime } from '../workspace-registry.js';
import { bindSessionPrsFromPromptCommand } from './session-pr-backfill.js';

vi.mock(
  '@qwen-code/qwen-code-core/utils/github-prs.js',
  async (importOriginal) => {
    const original =
      await importOriginal<
        typeof import('@qwen-code/qwen-code-core/utils/github-prs.js')
      >();
    return {
      ...original,
      fetchAttributionRepoKeys: vi.fn(),
      fetchGitHubPullRequests: vi.fn(),
      fetchRemoteWebUrl: vi.fn(),
    };
  },
);

const SESSION_A = '11111111-1111-4111-8111-111111111111';

describe('bindSessionPrsFromPromptCommand — worktree convention after unbind (R1-3)', () => {
  let tmpRoot: string;
  let repoDir: string;
  let runtimeBaseDir: string;

  beforeEach(async () => {
    vi.clearAllMocks();
    tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'qwen-pr-backfill-'));
    repoDir = path.join(tmpRoot, 'repo');
    runtimeBaseDir = path.join(tmpRoot, 'runtime');
    await fsp.mkdir(repoDir, { recursive: true });
    await fsp.mkdir(runtimeBaseDir, { recursive: true });
    execSync('git init -b main', { cwd: repoDir, stdio: 'ignore' });
    execSync('git remote add origin https://github.com/o/r.git', {
      cwd: repoDir,
      stdio: 'ignore',
    });
    vi.mocked(fetchRemoteWebUrl).mockResolvedValue('https://github.com/o/r');
    vi.mocked(fetchAttributionRepoKeys).mockResolvedValue(['o/r'] as never);
  });

  afterEach(async () => {
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  });

  it('does not resurrect an unbound pr-<N> worktree convention PR on /review <other>', async () => {
    const sessionService = new SessionService(repoDir, { runtimeBaseDir });
    const wtSidecar = sessionService.getWorktreeSessionPathForArchiveState(
      SESSION_A,
      'active',
    );
    await fsp.mkdir(path.dirname(wtSidecar), { recursive: true });
    await fsp.writeFile(
      wtSidecar,
      JSON.stringify({
        slug: 'pr-42',
        worktreePath: repoDir,
        worktreeBranch: 'pr-42',
        originalCwd: repoDir,
        originalBranch: 'main',
        originalHeadCommit: '0000000000000000000000000000000000000000',
      }),
      'utf8',
    );
    // Guard against vacuous fixture: readWorktreeSession must accept the file.
    expect(await readWorktreeSession(wtSidecar)).toMatchObject({
      slug: 'pr-42',
      worktreeBranch: 'pr-42',
    });
    const prSidecar = sessionService.getPrSessionPathForArchiveState(
      SESSION_A,
      'active',
    );
    // Explicitly unbound PR #42 leaves an empty tombstone.
    await writeSessionPrs(prSidecar, []);

    vi.mocked(fetchGitHubPullRequests).mockResolvedValue({
      kind: 'ok',
      pullRequests: [
        {
          number: 42,
          title: 'Convention PR',
          url: 'https://github.com/o/r/pull/42',
          headRefName: 'pr-42',
          state: 'open',
          author: 'alice',
          reviewDecision: null,
          checks: 'none',
          updatedAt: Date.parse('2026-12-15T00:00:00.000Z'),
        },
        {
          number: 77,
          title: 'Reviewed PR',
          url: 'https://github.com/o/r/pull/77',
          headRefName: 'fix/77',
          state: 'open',
          author: 'alice',
          reviewDecision: null,
          checks: 'none',
          updatedAt: Date.parse('2026-12-15T00:00:00.000Z'),
        },
      ],
    });

    const bridge = {
      markSessionCatalogChanged: vi.fn(),
      setSessionPrs: vi.fn(),
      getSessionSummary: vi.fn(),
    } as unknown as AcpSessionBridge;
    const runtime = {
      workspaceId: 'ws-1',
      workspaceCwd: repoDir,
      sessionRuntimeBaseDir: runtimeBaseDir,
      trusted: true,
      primary: true,
      env: {
        mode: 'parent-process',
        overlayKeys: [],
        effectiveEnv: process.env,
      },
      bridge,
    } as unknown as WorkspaceRuntime;

    await bindSessionPrsFromPromptCommand(runtime, SESSION_A, '/review 77');
    const persisted = await readSessionPrs(prSidecar);
    expect(persisted?.map((p) => p.number)).toEqual([77]);
  });
});
