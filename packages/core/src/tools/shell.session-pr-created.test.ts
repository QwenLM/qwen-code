/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  describe,
  expect,
  it,
  vi,
  beforeAll,
  afterAll,
  beforeEach,
} from 'vitest';

const mockShellExecutionService = vi.hoisted(() => vi.fn());
const mockExecFile = vi.hoisted(() => vi.fn());
vi.mock('../sandbox/execute-sandbox.js', () => ({
  executeSandbox: vi.fn(),
}));
vi.mock('../sandbox/runtime-shell-policy.js', () => ({
  assertShellSandboxCwd: vi.fn(),
}));
vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  execFile: (...args: unknown[]) => mockExecFile(...args),
}));
vi.mock('../services/shellExecutionService.js', () => ({
  ShellExecutionService: { execute: mockShellExecutionService },
  isSignalTermination: (signal: number | NodeJS.Signals | null) =>
    signal !== null && signal !== 0,
  getShellAbortReasonKind: () => 'cancel',
}));
vi.mock('../services/session-pr-service.js', async (importOriginal) => ({
  ...(await importOriginal<
    typeof import('../services/session-pr-service.js')
  >()),
  upsertSessionPrs: vi.fn(),
}));
vi.mock('../utils/github-prs.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../utils/github-prs.js')>()),
  fetchAttributionRepoKeys: vi.fn(),
  fetchCurrentBranchName: vi.fn(),
  fetchCurrentBranchPullRequest: vi.fn(),
  fetchPullRequestsForHead: vi.fn(),
}));

import { mkdtemp, rm } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Config } from '../config/config.js';
import { CommitAttributionService } from '../services/commitAttribution.js';
import type { ShellExecutionResult } from '../services/shellExecutionService.js';
import { upsertSessionPrs } from '../services/session-pr-service.js';
import { createMockWorkspaceContext } from '../test-utils/mockWorkspaceContext.js';
import {
  fetchAttributionRepoKeys,
  fetchCurrentBranchName,
  fetchCurrentBranchPullRequest,
  fetchPullRequestsForHead,
} from '../utils/github-prs.js';
import { ShellTool, type ShellToolInvocation } from './shell.js';

describe('ShellToolInvocation onSessionPrCreated ordering', () => {
  let tmpDir: string;
  let shellTool: ShellTool;

  beforeAll(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'qwen-shell-pr-order-'));
  });

  afterAll(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    vi.clearAllMocks();
    mockExecFile.mockImplementation(
      (
        _file: unknown,
        _args: unknown,
        _options: unknown,
        callback: (error: Error | null, stdout: string, stderr: string) => void,
      ) => {
        queueMicrotask(() => callback(new Error('stubbed'), '', ''));
        return { on: vi.fn() };
      },
    );
    vi.mocked(fetchCurrentBranchName).mockResolvedValue('feat/order');
    vi.mocked(fetchAttributionRepoKeys).mockResolvedValue({
      resolved: 'github.com/o/r',
    });
    vi.mocked(fetchPullRequestsForHead).mockResolvedValue({
      status: 'ok',
      prs: [],
    });
    vi.mocked(upsertSessionPrs).mockResolvedValue({
      prs: [],
      added: [77],
      alreadyBound: [],
      unresolved: [],
    });

    const config = {
      getCoreTools: vi.fn().mockReturnValue([]),
      getPermissionsAllow: vi.fn().mockReturnValue([]),
      getPermissionsAsk: vi.fn().mockReturnValue([]),
      getPermissionsDeny: vi.fn().mockReturnValue([]),
      getDisabledTools: vi.fn().mockReturnValue(new Set()),
      getDebugMode: vi.fn().mockReturnValue(false),
      isRecordArtifactEnabled: vi.fn().mockReturnValue(false),
      getTargetDir: vi.fn().mockReturnValue(tmpDir),
      getSessionId: vi.fn().mockReturnValue('sess-order'),
      getWorkspaceContext: vi
        .fn()
        .mockReturnValue(createMockWorkspaceContext(tmpDir)),
      storage: {
        getUserSkillsDirs: vi.fn().mockReturnValue([]),
        getProjectTempDir: vi.fn().mockReturnValue(tmpDir),
        getProjectDir: vi.fn().mockReturnValue(tmpDir),
      },
      getTruncateToolOutputThreshold: vi.fn().mockReturnValue(0),
      getTruncateToolOutputLines: vi.fn().mockReturnValue(0),
      isTruncateToolOutputThresholdExplicit: vi.fn().mockReturnValue(false),
      getPermissionManager: vi.fn().mockReturnValue(undefined),
      getLlmClient: vi.fn(),
      getFileSystemService: vi.fn().mockReturnValue({
        readTextFile: vi.fn(),
        writeTextFile: vi.fn().mockResolvedValue({}),
      }),
      getFileHistoryService: vi
        .fn()
        .mockReturnValue({ trackEdit: vi.fn().mockResolvedValue(undefined) }),
      getCommitAttributionService: vi
        .fn()
        .mockReturnValue(new CommitAttributionService()),
      getFileReadCache: vi.fn().mockReturnValue({
        check: vi.fn().mockReturnValue({ state: 'fresh' }),
        recordWrite: vi.fn(),
      }),
      getFileReadCacheDisabled: vi.fn().mockReturnValue(false),
      getModel: vi.fn().mockReturnValue('qwen3-coder-plus'),
      isInteractive: vi.fn().mockReturnValue(false),
      getGitCoAuthor: vi.fn().mockReturnValue({
        commit: false,
        pr: false,
        name: 'Qwen',
        email: 'qwen@example.com',
      }),
      setApprovalMode: vi.fn(),
      getShouldUseNodePtyShell: vi.fn().mockReturnValue(false),
      getShellDefaultTimeoutMs: vi.fn().mockReturnValue(undefined),
      getShellHeartbeatIntervalMs: vi.fn().mockReturnValue(undefined),
      getBackgroundShellRegistry: vi.fn().mockReturnValue({
        register: vi.fn(),
        get: vi.fn(),
        getAll: vi.fn().mockReturnValue([]),
        cancel: vi.fn(),
        complete: vi.fn(),
        fail: vi.fn(),
      }),
      getSessionService: vi.fn().mockReturnValue({
        getPrSessionPathForArchiveState: vi
          .fn()
          .mockReturnValue(path.join(tmpDir, 'sess-order.pr.json')),
        emitSessionPrBound: vi.fn(),
      }),
    } as unknown as Config;

    shellTool = new ShellTool(config);
  });

  it('awaits gh pr create attribution and fires onSessionPrCreated before execute resolves', async () => {
    let resolvePostRun!: (
      value: Awaited<ReturnType<typeof fetchCurrentBranchPullRequest>>,
    ) => void;
    vi.mocked(fetchCurrentBranchPullRequest)
      .mockResolvedValueOnce({ status: 'none' })
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolvePostRun = resolve;
          }),
      );

    mockShellExecutionService.mockResolvedValue({
      pid: 1001,
      result: Promise.resolve({
        rawOutput: Buffer.from('https://github.com/o/r/pull/77\n'),
        output: 'https://github.com/o/r/pull/77\n',
        exitCode: 0,
        signal: null,
        error: null,
        aborted: false,
        pid: 1001,
        executionMethod: 'child_process',
      } satisfies ShellExecutionResult),
    });

    const recorded: Array<{ number: number; url: string }> = [];
    let executeSettled = false;
    const invocation = shellTool.build({
      command: 'gh pr create --fill',
      is_background: false,
    }) as ShellToolInvocation;

    const executePromise = invocation
      .execute(
        new AbortController().signal,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        {
          onSessionPrCreated: (pr) => {
            recorded.push({ number: pr.number, url: pr.url });
          },
        },
      )
      .then((res) => {
        executeSettled = true;
        return res;
      });

    await vi.waitFor(() => expect(resolvePostRun).toBeTypeOf('function'));
    // Give microtasks a turn: execute MUST still be pending until post-run attribution resolves.
    await new Promise((r) => setTimeout(r, 20));
    expect(executeSettled).toBe(false);
    expect(recorded).toEqual([]);

    resolvePostRun({
      status: 'pr',
      number: 77,
      url: 'https://github.com/o/r/pull/77',
      state: 'open',
      headRefName: 'feat/order',
    });

    await executePromise;
    expect(executeSettled).toBe(true);
    expect(recorded).toEqual([
      { number: 77, url: 'https://github.com/o/r/pull/77' },
    ]);
  });
});
