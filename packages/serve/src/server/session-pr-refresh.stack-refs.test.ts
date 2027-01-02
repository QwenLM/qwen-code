/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionService } from '@qwen-code/qwen-code-core';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import {
  readSessionPrs,
  updateSessionPrStates,
  upsertSessionPr,
} from '@qwen-code/qwen-code-core/services/session-pr-service.js';
import { fetchGitHubPullRequestIssues } from '@qwen-code/qwen-code-core/utils/github-pr-issues.js';
import { fetchGitHubPullRequests } from '@qwen-code/qwen-code-core/utils/github-prs.js';
import { createWorkspaceRuntimeSessionService } from '../workspace-runtime-storage.js';
import type { WorkspaceRuntime } from '../workspace-registry.js';
import { refreshWorkspaceSessionPrStates } from './session-pr-refresh.js';

const attributionMocks = vi.hoisted(() => ({
  fetchAttributionRepoKeys: vi.fn(),
}));

vi.mock(
  '@qwen-code/qwen-code-core/utils/github-prs.js',
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import('@qwen-code/qwen-code-core/utils/github-prs.js')
    >()),
    fetchGitHubPullRequests: vi.fn(),
    fetchAttributionRepoKeys: attributionMocks.fetchAttributionRepoKeys,
  }),
);

vi.mock(
  '@qwen-code/qwen-code-core/utils/github-pr-issues.js',
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import('@qwen-code/qwen-code-core/utils/github-pr-issues.js')
    >()),
    fetchGitHubPullRequestIssues: vi.fn(),
  }),
);

const fetchGitHubPullRequestsMock = vi.mocked(fetchGitHubPullRequests);
const fetchGitHubPullRequestIssuesMock = vi.mocked(
  fetchGitHubPullRequestIssues,
);

const SESSION_A = '11111111-1111-4111-8111-111111111111';

function pr(number: number, state: string) {
  return {
    number,
    title: `PR ${number}`,
    url: `https://github.com/o/r/pull/${number}`,
    author: 'octocat',
    headRefName: `fix/${number}`,
    state: state as 'open' | 'merged' | 'closed',
    reviewDecision: null,
    checks: 'passing' as const,
    updatedAt: 1_800_000_000,
  };
}

describe('refreshWorkspaceSessionPrStates branch refs', () => {
  let runtimeDir: string;
  let workspaceCwd: string;
  let runtime: WorkspaceRuntime;
  let sessionService: SessionService;
  let markSessionCatalogChanged: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    vi.clearAllMocks();
    runtimeDir = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-pr-refresh-refs-runtime-'),
    );
    workspaceCwd = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-pr-refresh-refs-work-'),
    );
    process.env['QWEN_RUNTIME_DIR'] = runtimeDir;
    fetchGitHubPullRequestIssuesMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: new Map(),
    });
    attributionMocks.fetchAttributionRepoKeys.mockResolvedValue({
      resolved: 'github.com/o/r',
    });
    markSessionCatalogChanged = vi.fn();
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
      bridge: { markSessionCatalogChanged },
    } as unknown as WorkspaceRuntime;
    sessionService = createWorkspaceRuntimeSessionService(runtime);
  });

  afterEach(async () => {
    delete process.env['QWEN_RUNTIME_DIR'];
    await fsp.rm(runtimeDir, { recursive: true, force: true });
    await fsp.rm(workspaceCwd, { recursive: true, force: true });
  });

  async function seedSession(sessionId: string): Promise<void> {
    const chatsDir = path.join(
      new Storage(workspaceCwd).getProjectDir(),
      'chats',
    );
    await fsp.mkdir(chatsDir, { recursive: true });
    await fsp.writeFile(
      path.join(chatsDir, `${sessionId}.jsonl`),
      `${JSON.stringify({
        uuid: `${sessionId}-user-1`,
        parentUuid: null,
        sessionId,
        timestamp: '2026-08-20T00:00:00.000Z',
        type: 'user',
        message: { role: 'user', parts: [{ text: 'hello' }] },
        cwd: workspaceCwd,
      })}\n`,
    );
  }

  it('persists both branch refs from the listing without a state change', async () => {
    await seedSession(SESSION_A);
    const prPath = sessionService.getPrSessionPathForArchiveState(
      SESSION_A,
      'active',
    );
    await upsertSessionPr(prPath, {
      number: 42,
      url: 'https://github.com/o/r/pull/42',
      state: 'open',
    });
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [
        { ...pr(42, 'open'), headRefName: 'feat/b', baseRefName: 'feat/a' },
      ],
    });

    const result = await refreshWorkspaceSessionPrStates(runtime);

    expect(result).toEqual({ scanned: 1, updated: 1 });
    const persisted = await readSessionPrs(prPath);
    expect(persisted?.[0]).toMatchObject({
      state: 'open',
      headRefName: 'feat/b',
      baseRefName: 'feat/a',
    });
  });

  it('keeps stored branch refs when the listing omits them', async () => {
    await seedSession(SESSION_A);
    const prPath = sessionService.getPrSessionPathForArchiveState(
      SESSION_A,
      'active',
    );
    await upsertSessionPr(prPath, {
      number: 42,
      url: 'https://github.com/o/r/pull/42',
      state: 'open',
    });
    await updateSessionPrStates(
      prPath,
      new Map([
        [
          42,
          {
            url: 'https://github.com/o/r/pull/42',
            headRefName: 'fix/42',
            baseRefName: 'feat/a',
          },
        ],
      ]),
    );
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(42, 'open')],
    });

    const result = await refreshWorkspaceSessionPrStates(runtime);

    expect(result).toEqual({ scanned: 1, updated: 0 });
    expect((await readSessionPrs(prPath))?.[0]).toMatchObject({
      headRefName: 'fix/42',
      baseRefName: 'feat/a',
    });
  });
});
