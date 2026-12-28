/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import express from 'express';
import request from 'supertest';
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
import {
  backfillWorkspaceSessionPrs,
  bindSessionPrsFromPromptCommand,
  registerSessionPrBackfillRoutes,
} from './session-pr-backfill.js';
import { sendBridgeError } from '../server/error-response.js';
import { createWorkspaceRuntimeSessionService } from '../workspace-runtime-storage.js';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../workspace-registry.js';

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

  const writeTranscript = async (records: unknown[]) => {
    const dir = path.dirname(
      sessionService.getWorktreeSessionPathForArchiveState(SESSION_A, 'active'),
    );
    await fsp.mkdir(dir, { recursive: true });
    const transcriptPath = path.join(dir, `${SESSION_A}.jsonl`);
    await fsp.writeFile(
      transcriptPath,
      `${records.map((record) => JSON.stringify(record)).join('\n')}\n`,
      'utf8',
    );
    return transcriptPath;
  };

  it.each([
    [
      'user record',
      () => ({
        uuid: `${SESSION_A}-autofix-user-88`,
        parentUuid: null,
        sessionId: SESSION_A,
        timestamp: '2026-08-02T00:00:00.000Z',
        type: 'user',
        message: { parts: [{ text: '/autofix-pr 88' }] },
        cwd: workspaceCwd,
      }),
    ],
    [
      'slash-command record',
      () => ({
        uuid: `${SESSION_A}-autofix-slash-88`,
        parentUuid: null,
        sessionId: SESSION_A,
        timestamp: '2026-08-02T00:00:00.000Z',
        type: 'system',
        subtype: 'slash_command',
        systemPayload: { phase: 'invocation', rawCommand: '/autofix-pr 88' },
        cwd: workspaceCwd,
      }),
    ],
  ])(
    'binds /autofix-pr from a %s in the default scanner sweep',
    async (_label, makeRecord) => {
      await writeTranscript([makeRecord()]);

      const result = await backfillWorkspaceSessionPrs(runtime);

      expect(result).toMatchObject({ scanned: 1, bound: 1 });
      expect(
        await readSessionPrs(
          sessionService.getPrSessionPathForArchiveState(SESSION_A, 'active'),
        ),
      ).toMatchObject([{ number: 88, source: 'review', role: 'fix' }]);
    },
  );

  it('binds /autofix-pr from a transcript sweep with the JS fallback scanner', async () => {
    await writeTranscript([
      {
        uuid: `${SESSION_A}-autofix-77`,
        parentUuid: null,
        sessionId: SESSION_A,
        timestamp: '2026-08-02T00:00:01.000Z',
        type: 'user',
        message: { parts: [{ text: '/autofix-pr resume 77' }] },
        cwd: workspaceCwd,
      },
    ]);
    const previous = process.env['QWEN_DISABLE_RUST_PR_COMMAND_SCAN'];
    process.env['QWEN_DISABLE_RUST_PR_COMMAND_SCAN'] = '1';
    try {
      const result = await backfillWorkspaceSessionPrs(runtime);
      expect(result).toMatchObject({ scanned: 1, bound: 1 });
      expect(
        await readSessionPrs(
          sessionService.getPrSessionPathForArchiveState(SESSION_A, 'active'),
        ),
      ).toMatchObject([{ number: 77, source: 'review', role: 'fix' }]);
    } finally {
      if (previous === undefined) {
        delete process.env['QWEN_DISABLE_RUST_PR_COMMAND_SCAN'];
      } else {
        process.env['QWEN_DISABLE_RUST_PR_COMMAND_SCAN'] = previous;
      }
    }
  });

  it('does not bind a hostile /autofix-pr status transcript record', async () => {
    await writeTranscript([
      {
        uuid: `${SESSION_A}-autofix-status`,
        parentUuid: null,
        sessionId: SESSION_A,
        timestamp: '2026-08-02T00:00:02.000Z',
        type: 'user',
        message: {
          parts: [
            { text: '/autofix-pr status https://github.com/o/r/pull/77' },
          ],
        },
        cwd: workspaceCwd,
      },
    ]);

    const result = await backfillWorkspaceSessionPrs(runtime);
    expect(result).toMatchObject({ scanned: 1, bound: 0 });
    expect(
      await readSessionPrs(
        sessionService.getPrSessionPathForArchiveState(SESSION_A, 'active'),
      ),
    ).toBeNull();
  });

  it('binds /autofix-pr through the real HTTP backfill route', async () => {
    await writeTranscript([
      {
        uuid: `${SESSION_A}-autofix-http`,
        parentUuid: null,
        sessionId: SESSION_A,
        timestamp: '2026-08-02T00:00:03.000Z',
        type: 'user',
        message: { parts: [{ text: '/autofix-pr 77' }] },
        cwd: workspaceCwd,
      },
    ]);
    const app = express();
    registerSessionPrBackfillRoutes(app, {
      workspaceRegistry: {
        listAll: () => [runtime],
      } as unknown as WorkspaceRegistry,
      sendBridgeError,
      mutate: () => (_req, _res, next) => next(),
    });

    const response = await request(app).post('/sessions/backfill-prs');

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ v: 1, scanned: 1, bound: 1 });
    expect(
      await readSessionPrs(
        sessionService.getPrSessionPathForArchiveState(SESSION_A, 'active'),
      ),
    ).toMatchObject([{ number: 77, source: 'review', role: 'fix' }]);
  });
});
