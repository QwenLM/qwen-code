/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@qwen-code/qwen-code-core/utils/github-prs.js', async (actual) => {
  const mod =
    await actual<
      typeof import('@qwen-code/qwen-code-core/utils/github-prs.js')
    >();
  return {
    ...mod,
    fetchAttributionRepoKeys: vi.fn(),
    fetchGitHubPullRequests: vi.fn(),
    fetchPullRequestByReference: vi.fn(),
    fetchRemoteWebUrl: vi.fn(),
  };
});

import {
  fetchAttributionRepoKeys,
  fetchGitHubPullRequests,
  fetchPullRequestByReference,
  fetchRemoteWebUrl,
} from '@qwen-code/qwen-code-core/utils/github-prs.js';
import { readSessionPrs } from '@qwen-code/qwen-code-core/services/session-pr-service.js';
import type { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import { bindSessionPrsFromPromptCommand } from './session-pr-backfill.js';
import { createWorkspaceRuntimeSessionService } from '../workspace-runtime-storage.js';
import type { WorkspaceRuntime } from '../workspace-registry.js';

const fetchAttributionRepoKeysMock = vi.mocked(fetchAttributionRepoKeys);
const fetchGitHubPullRequestsMock = vi.mocked(fetchGitHubPullRequests);
const fetchPullRequestByReferenceMock = vi.mocked(fetchPullRequestByReference);
const fetchRemoteWebUrlMock = vi.mocked(fetchRemoteWebUrl);

const SESSION_A = '11111111-1111-4111-8111-111111111111';

function pr(
  number: number,
  headRefName: string,
  state: 'open' | 'merged' | 'closed' | 'draft' = 'open',
) {
  return {
    number,
    title: `PR #${number}`,
    url: `https://github.com/o/r/pull/${number}`,
    author: 'alice',
    headRefName,
    state,
    reviewDecision: null,
    checks: 'passing' as const,
    updatedAt: 1_800_000_000,
  };
}

describe('bindSessionPrsFromPromptCommand (/autofix-pr)', () => {
  let runtimeDir: string;
  let workspaceCwd: string;
  let sessionService: SessionService;
  let runtime: WorkspaceRuntime;

  beforeEach(async () => {
    vi.clearAllMocks();
    runtimeDir = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-pr-backfill-autofix-rt-'),
    );
    workspaceCwd = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-pr-backfill-autofix-'),
    );
    process.env['QWEN_RUNTIME_DIR'] = runtimeDir;
    runtime = {
      workspaceId: 'primary',
      workspaceCwd,
      sessionRuntimeBaseDir: runtimeDir,
      primary: true,
      trusted: true,
      env: {
        mode: 'parent-process',
        overlayKeys: [],
        effectiveEnv: { GH_TOKEN: 'x' },
      },
      bridge: {
        markSessionCatalogChanged: vi.fn(),
        getSessionSummary: vi.fn(() => ({ sessionId: 'live' })),
      },
    } as unknown as WorkspaceRuntime;
    sessionService = createWorkspaceRuntimeSessionService(runtime);
    fetchRemoteWebUrlMock.mockResolvedValue('https://github.com/o/r');
    fetchAttributionRepoKeysMock.mockResolvedValue({
      resolved: 'github.com/o/r',
    });
    fetchPullRequestByReferenceMock.mockResolvedValue({
      status: 'error',
      reason: 'failed',
    });
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(77, 'fix/77'), pr(88, 'fix/88')],
    });
  });

  afterEach(async () => {
    delete process.env['QWEN_RUNTIME_DIR'];
    await fsp.rm(runtimeDir, { recursive: true, force: true });
    await fsp.rm(workspaceCwd, { recursive: true, force: true });
  });

  it.each([
    ['/autofix-pr 77', 77],
    ['/autofix-pr #77 --once', 77],
    ['/autofix-pr https://github.com/o/r/pull/77', 77],
    ['/autofix-pr resume 88', 88],
    ['/autofix-pr resume #88', 88],
    ['/autofix-pr resume https://github.com/o/r/pull/88', 88],
  ])('binds live %s with the fix role', async (command, expectedNumber) => {
    const result = await bindSessionPrsFromPromptCommand(
      runtime,
      SESSION_A,
      command,
    );

    expect(result).toMatchObject({ scanned: 1, bound: 1 });
    expect(
      await readSessionPrs(
        sessionService.getPrSessionPathForArchiveState(SESSION_A, 'active'),
      ),
    ).toMatchObject([
      {
        number: expectedNumber,
        url: `https://github.com/o/r/pull/${expectedNumber}`,
        source: 'review',
        role: 'fix',
      },
    ]);
  });

  it.each([
    '/autofix-pr status 77',
    '/autofix-pr status https://github.com/o/r/pull/77',
    '/autofix-pr stop 77',
    '/autofix-pr tick o/r#77',
    '/autofix-pr after-fix o/r#77',
    '/autofix-pr-other 77',
    '/review resume 77',
  ])('does not bind non-fixing command %s', async (command) => {
    const result = await bindSessionPrsFromPromptCommand(
      runtime,
      SESSION_A,
      command,
    );

    expect(result).toBeUndefined();
    expect(
      await readSessionPrs(
        sessionService.getPrSessionPathForArchiveState(SESSION_A, 'active'),
      ),
    ).toBeNull();
  });

  it('declines an /autofix-pr bare number scoped to another --repo', async () => {
    const result = await bindSessionPrsFromPromptCommand(
      runtime,
      SESSION_A,
      '/autofix-pr 77 --repo other/repo',
    );

    expect(result).toMatchObject({ scanned: 1, bound: 0, repoDeclined: 1 });
    expect(
      await readSessionPrs(
        sessionService.getPrSessionPathForArchiveState(SESSION_A, 'active'),
      ),
    ).toBeNull();
  });
});
