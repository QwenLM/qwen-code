/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execSync, spawn } from 'node:child_process';
import { hydrateSessionPrsForStatus } from '../routes/session-pr-bindings.js';
import {
  SESSION_PR_ISSUE_LIST_LIMIT,
  fetchGitHubPullRequestIssues,
} from '@qwen-code/qwen-code-core/utils/github-pr-issues.js';
import { existsSync } from 'node:fs';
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
import { fetchGitHubPullRequests } from '@qwen-code/qwen-code-core/utils/github-prs.js';
import {
  AONE_MAX_MR_VIEW_CALLS_PER_RUN,
  AoneCommandError,
  type AoneMrBackend,
} from './aone-mrs.js';
import { createWorkspaceRuntimeSessionService } from '../workspace-runtime-storage.js';
import {
  WorkspaceGenerationClosedError,
  createWorkspaceGenerationGuard,
  createWorkspaceRegistry,
  type WorkspaceGenerationGuard,
  type WorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import {
  DaemonDrainingError,
  SessionArchiveCoordinator,
} from './session-archive.js';
import * as sessionListModule from './session-list.js';
import { PathMutexRegistry } from '../fs/path-mutex-registry.js';
import {
  prWatchOwnerPath,
  buildPrWatchOwnerRecord,
  prWatchFilePath,
  readPrWatchState,
  writePrWatchState,
  PR_WATCH_PENDING_CAP,
} from './pr-watch-store.js';
import { readPidfileProcessToken } from '../support/commands/channel/pidfile.js';
import {
  installSessionPrRefreshLocals,
  refreshWorkspaceSessionPrStates,
  resolveSessionPrRefreshIntervalMs,
  startSessionPrRefreshTimer,
} from './session-pr-refresh.js';
import { arePermissionBitsEnforced } from '../support/test-utils/permission-bits.js';
import {
  isSlowTestHost,
  slowHostBudgetMs,
} from '../support/test-utils/slow-test-host.js';

// The timer ceiling above is derived, so the waits under it have to be too:
// a 15s fast ceiling cannot contain a hardcoded 10s + 10s + 30s chain, or
// vitest truncates the case before the last wait reports its own assertion.
// An idle host keeps vi.waitFor's 1s default; a saturated one gets the
// contended budget.
const OBSERVE_WAIT_MS = slowHostBudgetMs(1_000, 10_000);
const SETTLE_WAIT_MS = slowHostBudgetMs(1_000, 30_000);

// Captured at module load, before any case installs fake timers: the
// rotation loop has to give the refresh tail REAL wall time, and inside a
// fake-timer case `setTimeout` is the faked one. Vitest fakes `setImmediate`
// as well (it excludes only nextTick/queueMicrotask), so the setImmediate
// settle idiom used by the real-timer cases below cannot serve here.
const realSetTimeout = globalThis.setTimeout;

// dispose() stops the next tick but does not await the sweep already in
// flight, so a sweep can still be writing under the temp tree while teardown
// walks it — recursive rm then fails with ENOTEMPTY when a file lands between
// its readdir and rmdir. Retry so cleanup waits the writer out instead of
// failing a test that already passed.
const removeTempTree = (dir: string) =>
  fsp.rm(dir, {
    recursive: true,
    force: true,
    maxRetries: 10,
    retryDelay: 50,
  });

// Delegating spy: the Aone tests seed a real repository, so resolution must
// really run — the spy only makes its per-sweep cost observable. The probe
// budget is test-generous: on a saturated host the production spawn can time
// out and degrade resolution to undefined, trading the case's value
// assertion for a host artifact. A single attempt with headroom keeps the
// assertion reading "resolution succeeded" instead of "the second attempt
// succeeded".
const aoneMocks = vi.hoisted(() => ({
  resolveAoneWorkspaceRepo: vi.fn(),
}));
vi.mock('./aone-mrs.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./aone-mrs.js')>();
  aoneMocks.resolveAoneWorkspaceRepo.mockImplementation(
    (cwd: string, env?: Readonly<Record<string, string | undefined>>) =>
      // Derived, not copied: a hand-written literal would drop below the
      // production budget if GIT_ORIGIN_TIMEOUT_MS ever rose, and resolution
      // would degrade to undefined again on a saturated host.
      actual.resolveAoneWorkspaceRepo(
        cwd,
        env,
        actual.GIT_ORIGIN_TIMEOUT_MS * 3,
      ),
  );
  return {
    ...actual,
    resolveAoneWorkspaceRepo: aoneMocks.resolveAoneWorkspaceRepo,
  };
});

const attributionMocks = vi.hoisted(() => ({
  fetchAttributionRepoKeys: vi.fn(),
}));

// The sweep attests retirement with the repo gh itself resolves, which is the
// PARENT in a fork checkout — never the origin remote.
vi.mock(
  '@qwen-code/qwen-code-core/utils/github-prs.js',
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import('@qwen-code/qwen-code-core/utils/github-prs.js')
    >()),
    fetchAttributionRepoKeys: attributionMocks.fetchAttributionRepoKeys,
    fetchGitHubPullRequests: vi.fn(),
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

const fsMocks = vi.hoisted(() => ({
  readFile: vi.fn<typeof import('node:fs/promises').readFile>(),
  realReadFile: undefined as
    | undefined
    | typeof import('node:fs/promises').readFile,
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  fsMocks.realReadFile = actual.readFile;
  fsMocks.readFile.mockImplementation(actual.readFile);
  return { ...actual, readFile: fsMocks.readFile };
});

const fetchGitHubPullRequestsMock = vi.mocked(fetchGitHubPullRequests);
const fetchGitHubPullRequestIssuesMock = vi.mocked(
  fetchGitHubPullRequestIssues,
);

function closingIssue(number: number, state: 'open' | 'completed' = 'open') {
  return { number, url: `https://github.com/o/r/issues/${number}`, state };
}

function prIssues(
  entries: Array<[number, Array<ReturnType<typeof closingIssue>>]>,
): Awaited<ReturnType<typeof fetchGitHubPullRequestIssues>> {
  return {
    kind: 'ok',
    pullRequests: new Map(
      entries.map(([number, issues]) => [
        number,
        { url: `https://github.com/o/r/pull/${number}`, issues },
      ]),
    ),
  };
}

const SESSION_A = '00000000-0000-4000-8000-000000000001';
const SESSION_B = '00000000-0000-4000-8000-000000000002';
const SESSION_C = '00000000-0000-4000-8000-000000000003';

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

/**
 * Stamps the head ref the listing will report, so the sweep under test has
 * nothing new to learn and `updated` counts only the change the case is about.
 * Without it the first sweep after a binding also persists branch refs, which
 * is a real rewrite but not the one these cases measure.
 */
async function seedListedRefs(prPath: string, ...numbers: number[]) {
  await updateSessionPrStates(
    prPath,
    new Map(
      numbers.map((n) => [
        n,
        { url: `https://github.com/o/r/pull/${n}`, headRefName: `fix/${n}` },
      ]),
    ),
  );
}

describe('resolveSessionPrRefreshIntervalMs', () => {
  it('defaults to five minutes', () => {
    expect(resolveSessionPrRefreshIntervalMs({})).toBe(300_000);
  });

  it('disables on 0 and honors a custom interval', () => {
    expect(
      resolveSessionPrRefreshIntervalMs({
        QWEN_SESSION_PR_REFRESH_MINUTES: '0',
      }),
    ).toBeUndefined();
    expect(
      resolveSessionPrRefreshIntervalMs({
        QWEN_SESSION_PR_REFRESH_MINUTES: '2',
      }),
    ).toBe(120_000);
  });

  it('falls back to the default on garbage', () => {
    expect(
      resolveSessionPrRefreshIntervalMs({
        QWEN_SESSION_PR_REFRESH_MINUTES: 'later',
      }),
    ).toBe(300_000);
  });

  it('treats a blank value as unset, not as a disable', () => {
    expect(
      resolveSessionPrRefreshIntervalMs({
        QWEN_SESSION_PR_REFRESH_MINUTES: '',
      }),
    ).toBe(300_000);
    expect(
      resolveSessionPrRefreshIntervalMs({
        QWEN_SESSION_PR_REFRESH_MINUTES: '   ',
      }),
    ).toBe(300_000);
  });

  it('falls back to the default below one minute', () => {
    expect(
      resolveSessionPrRefreshIntervalMs({
        QWEN_SESSION_PR_REFRESH_MINUTES: '0.0001',
      }),
    ).toBe(300_000);
    expect(
      resolveSessionPrRefreshIntervalMs({
        QWEN_SESSION_PR_REFRESH_MINUTES: '1',
      }),
    ).toBe(60_000);
  });

  it('falls back to the default when the converted ms overflows the 32-bit timer max', () => {
    // setInterval clamps out-of-range delays to 1 ms; without the fallback a
    // "monthly" interval would become a continuous sweep hot loop.
    expect(
      resolveSessionPrRefreshIntervalMs({
        QWEN_SESSION_PR_REFRESH_MINUTES: '43200',
      }),
    ).toBe(300_000);
    expect(
      resolveSessionPrRefreshIntervalMs({
        QWEN_SESSION_PR_REFRESH_MINUTES: '1e308',
      }),
    ).toBe(300_000);
    expect(
      resolveSessionPrRefreshIntervalMs({
        QWEN_SESSION_PR_REFRESH_MINUTES: '35792',
      }),
    ).toBe(300_000);
    expect(
      resolveSessionPrRefreshIntervalMs({
        QWEN_SESSION_PR_REFRESH_MINUTES: '35791',
      }),
    ).toBe(2_147_460_000);
  });
});

describe('refreshWorkspaceSessionPrStates', () => {
  let runtimeDir: string;
  let workspaceCwd: string;
  let runtime: WorkspaceRuntime;
  let sessionService: SessionService;
  let markSessionCatalogChanged: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    vi.clearAllMocks();
    runtimeDir = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-pr-refresh-runtime-'),
    );
    workspaceCwd = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-pr-refresh-work-'),
    );
    process.env['QWEN_RUNTIME_DIR'] = runtimeDir;
    fetchGitHubPullRequestIssuesMock.mockResolvedValue(prIssues([]));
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
    fsMocks.readFile.mockImplementation(fsMocks.realReadFile!);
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
        timestamp: '2026-08-01T00:00:00.000Z',
        type: 'user',
        message: { role: 'user', parts: [{ text: 'hello' }] },
        cwd: workspaceCwd,
      })}\n`,
      'utf8',
    );
  }

  it('rewrites open bindings to merged, preserving createdAt', async () => {
    await seedSession(SESSION_A);
    const prPath = sessionService.getPrSessionPathForArchiveState(
      SESSION_A,
      'active',
    );
    const seeded = await upsertSessionPr(prPath, {
      number: 42,
      url: 'https://github.com/o/r/pull/42',
      state: 'open',
    });
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(42, 'merged')],
    });

    const result = await refreshWorkspaceSessionPrStates(runtime);

    expect(result).toEqual({ scanned: 1, updated: 1 });
    const persisted = await readSessionPrs(prPath);
    expect(persisted?.[0]?.state).toBe('merged');
    expect(persisted?.[0]?.createdAt).toBe(seeded[0]?.createdAt);
    expect(fetchGitHubPullRequestsMock).toHaveBeenCalledWith(
      workspaceCwd,
      { GH_TOKEN: 'x' },
      { state: 'all', limit: 500, slim: true },
    );
  });

  // The real-git origin probe runs under the test-generous budget above
  // (GIT_ORIGIN_TIMEOUT_MS * 3 = 15s); the ceiling keeps probe + seeded git +
  // refresh tail inside the lane budget on contended hosts. The arm is raised
  // to a flat 60s — never below the probe budget on an idle host, and never
  // below the 60s the autofix verification gate grants via --testTimeout
  // (a lower per-file ceiling would outrank that flag; see R4-1).
  const AONE_CEILING_MS = 60_000;
  describe('on an Aone workspace', { timeout: AONE_CEILING_MS }, () => {
    const AONE_URL =
      'https://code.alibaba-inc.com/jspt/agentic_coding/codereview/26430560';

    beforeEach(() => {
      execSync('git init', { cwd: workspaceCwd, stdio: 'pipe' });
      execSync(
        'git remote add origin git@gitlab.alibaba-inc.com:jspt/agentic_coding.git',
        { cwd: workspaceCwd, stdio: 'pipe' },
      );
    });

    function fakeAoneBackend(
      overrides: Partial<AoneMrBackend> = {},
    ): AoneMrBackend {
      return {
        view: vi.fn(async (_repoPath: string, id: number) => ({
          number: id,
          url: AONE_URL,
          state: 'merged' as const,
        })),
        ...overrides,
      };
    }

    it('still retires a marked merged binding: Aone has no closing-issues lookup', async () => {
      // The marker veto is GitHub-only. On Aone no branch ever fetches an
      // issue snapshot, so vetoing here would leave the entry inconvergeable
      // and re-open the per-tick origin resolution this branch prevents.
      await seedSession(SESSION_A);
      const prPath = sessionService.getPrSessionPathForArchiveState(
        SESSION_A,
        'active',
      );
      await fsp.mkdir(path.dirname(prPath), { recursive: true });
      await fsp.writeFile(
        prPath,
        JSON.stringify({
          prs: [
            {
              number: 26430560,
              url: AONE_URL,
              createdAt: '2026-08-20T00:00:00.000Z',
              state: 'merged',
              issues: [19110],
            },
          ],
        }),
        'utf-8',
      );

      await refreshWorkspaceSessionPrStates(runtime, undefined, {
        aoneBackend: fakeAoneBackend(),
      });

      expect((await readSessionPrs(prPath))?.[0]?.issues).toEqual([]);
    });

    it('refreshes a binding state through mr view', async () => {
      await seedSession(SESSION_A);
      const prPath = sessionService.getPrSessionPathForArchiveState(
        SESSION_A,
        'active',
      );
      const seeded = await upsertSessionPr(prPath, {
        number: 26430560,
        url: AONE_URL,
      });
      const backend = fakeAoneBackend();

      const result = await refreshWorkspaceSessionPrStates(runtime, undefined, {
        aoneBackend: backend,
      });

      expect(result).toEqual({ scanned: 1, updated: 1, aoneConsumed: 1 });
      expect(fetchGitHubPullRequestsMock).not.toHaveBeenCalled();
      expect(backend.view).toHaveBeenCalledWith(
        'jspt/agentic_coding',
        26430560,
      );
      const persisted = await readSessionPrs(prPath);
      expect(persisted?.[0]?.state).toBe('merged');
      expect(persisted?.[0]?.createdAt).toBe(seeded[0]?.createdAt);
    });

    it('converges merged bindings without a snapshot and then costs nothing', async () => {
      // Closing references are GitHub-only, so a merged Aone binding
      // would otherwise keep the workspace pending forever — one origin
      // resolution per sweep for nothing.
      await seedSession(SESSION_A);
      const prPath = sessionService.getPrSessionPathForArchiveState(
        SESSION_A,
        'active',
      );
      await upsertSessionPr(prPath, {
        number: 26430560,
        url: AONE_URL,
        state: 'merged',
      });
      const backend = fakeAoneBackend();

      const first = await refreshWorkspaceSessionPrStates(runtime, undefined, {
        aoneBackend: backend,
      });

      expect(first).toEqual({ scanned: 1, updated: 1, aoneConsumed: 0 });
      expect(backend.view).not.toHaveBeenCalled();
      expect(fetchGitHubPullRequestIssuesMock).not.toHaveBeenCalled();
      expect((await readSessionPrs(prPath))?.[0]?.issues).toEqual([]);
      expect(aoneMocks.resolveAoneWorkspaceRepo).toHaveBeenCalledTimes(1);

      const second = await refreshWorkspaceSessionPrStates(runtime, undefined, {
        aoneBackend: backend,
      });

      // No pending target at all: the sweep returns before it even
      // resolves the workspace repository (no `aoneConsumed`, no origin
      // spawn).
      expect(second).toEqual({ scanned: 1, updated: 0 });
      expect(backend.view).not.toHaveBeenCalled();
      expect(fetchGitHubPullRequestIssuesMock).not.toHaveBeenCalled();
      expect(aoneMocks.resolveAoneWorkspaceRepo).toHaveBeenCalledTimes(1);
    });

    it('dedupes one mr view across sessions binding the same MR', async () => {
      await seedSession(SESSION_A);
      await seedSession(SESSION_B);
      const prPathA = sessionService.getPrSessionPathForArchiveState(
        SESSION_A,
        'active',
      );
      const prPathB = sessionService.getPrSessionPathForArchiveState(
        SESSION_B,
        'active',
      );
      await upsertSessionPr(prPathA, { number: 26430560, url: AONE_URL });
      await upsertSessionPr(prPathB, { number: 26430560, url: AONE_URL });
      const backend = fakeAoneBackend();

      const result = await refreshWorkspaceSessionPrStates(runtime, undefined, {
        aoneBackend: backend,
      });

      expect(result).toEqual({ scanned: 2, updated: 2, aoneConsumed: 1 });
      expect(backend.view).toHaveBeenCalledTimes(1);
      expect((await readSessionPrs(prPathA))?.[0]?.state).toBe('merged');
      expect((await readSessionPrs(prPathB))?.[0]?.state).toBe('merged');
    });

    it('applies a non-terminal view state (open beats stale closed)', async () => {
      await seedSession(SESSION_A);
      const prPath = sessionService.getPrSessionPathForArchiveState(
        SESSION_A,
        'active',
      );
      // 'closed' stays in the pending set (only merged is terminal), so a
      // reopened MR's fresh 'open' must reach the sidecar — pinning the
      // view.state passthrough against a hardcoded-state mutation.
      await upsertSessionPr(prPath, {
        number: 26430560,
        url: AONE_URL,
        state: 'closed',
      });
      const backend = fakeAoneBackend({
        view: vi.fn(async (_repoPath: string, id: number) => ({
          number: id,
          url: AONE_URL,
          state: 'open' as const,
        })),
      });

      const result = await refreshWorkspaceSessionPrStates(runtime, undefined, {
        aoneBackend: backend,
      });

      expect(result).toEqual({ scanned: 1, updated: 1, aoneConsumed: 1 });
      expect((await readSessionPrs(prPath))?.[0]?.state).toBe('open');
    });

    it('leaves the binding untouched when mr view fails', async () => {
      await seedSession(SESSION_A);
      const prPath = sessionService.getPrSessionPathForArchiveState(
        SESSION_A,
        'active',
      );
      await upsertSessionPr(prPath, { number: 26430560, url: AONE_URL });
      const backend = fakeAoneBackend({
        view: vi.fn(async () => {
          throw new AoneCommandError('403 Forbidden');
        }),
      });

      const result = await refreshWorkspaceSessionPrStates(runtime, undefined, {
        aoneBackend: backend,
      });

      // consumed counts views STARTED (one was, and failed), not updates.
      expect(result).toEqual({ scanned: 1, updated: 0, aoneConsumed: 1 });
      expect((await readSessionPrs(prPath))?.[0]?.state).toBeUndefined();
    });

    it('caps mr view calls per sweep', async () => {
      // Spread AONE_MAX_MR_VIEW_CALLS_PER_RUN + 2 unique numbers over
      // several sessions (one sidecar caps at 10 entries) so the sweep
      // collects more pending numbers than the per-sweep view budget.
      const sessionIds = [SESSION_A, SESSION_B, SESSION_C];
      let number = 1;
      for (const sessionId of sessionIds) {
        await seedSession(sessionId);
        const prPath = sessionService.getPrSessionPathForArchiveState(
          sessionId,
          'active',
        );
        for (let i = 0; i < 9; i++, number++) {
          await upsertSessionPr(prPath, {
            number,
            url: `https://code.alibaba-inc.com/jspt/agentic_coding/codereview/${number}`,
          });
        }
      }
      const view = vi.fn(async (_repoPath: string, id: number) => ({
        number: id,
        url: `https://code.alibaba-inc.com/jspt/agentic_coding/codereview/${id}`,
        state: 'merged' as const,
      }));
      const backend = fakeAoneBackend({ view });

      const result = await refreshWorkspaceSessionPrStates(runtime, undefined, {
        aoneBackend: backend,
      });

      expect(view).toHaveBeenCalledTimes(AONE_MAX_MR_VIEW_CALLS_PER_RUN);
      expect(result).toEqual({
        scanned: 3,
        updated: AONE_MAX_MR_VIEW_CALLS_PER_RUN,
        aoneConsumed: AONE_MAX_MR_VIEW_CALLS_PER_RUN,
      });
    });

    it('never views numbers whose only binding is off the detailUrl shape', async () => {
      // Manual binding is platform-neutral: a foreign URL can never match
      // an attested detailUrl, so viewing its number (a global id — one
      // usually exists) would only burn a capped slot every sweep.
      await seedSession(SESSION_A);
      const prPath = sessionService.getPrSessionPathForArchiveState(
        SESSION_A,
        'active',
      );
      await upsertSessionPr(prPath, { number: 26430560, url: AONE_URL });
      await upsertSessionPr(prPath, {
        number: 12345,
        url: 'https://github.com/elsewhere/other/pull/12345',
      });
      const view = vi.fn(async (_repoPath: string, id: number) => ({
        number: id,
        url: AONE_URL,
        state: 'merged' as const,
      }));
      const backend = fakeAoneBackend({ view });

      const result = await refreshWorkspaceSessionPrStates(runtime, undefined, {
        aoneBackend: backend,
      });

      expect(view).toHaveBeenCalledTimes(1);
      expect(view).toHaveBeenCalledWith('jspt/agentic_coding', 26430560);
      expect(result).toEqual({ scanned: 1, updated: 1, aoneConsumed: 1 });
    });

    it('never views a number whose only binding is git-host spelled', async () => {
      // The identity check must agree with the write path's exact canonical
      // equality: a detailUrl spelled with the GIT host can never match the
      // web-host detailUrl a1 attests, so viewing it would spend a capped
      // slot (and part of the sweep budget) on a state that can never land.
      // The filter excludes it entirely — no view, no wasted slot.
      await seedSession(SESSION_A);
      const prPath = sessionService.getPrSessionPathForArchiveState(
        SESSION_A,
        'active',
      );
      await upsertSessionPr(prPath, {
        number: 26430560,
        url: 'https://gitlab.alibaba-inc.com/jspt/agentic_coding/codereview/26430560',
      });
      const view = vi.fn(async (_repoPath: string, id: number) => ({
        number: id,
        url: AONE_URL,
        state: 'merged' as const,
      }));
      const backend = fakeAoneBackend({ view });

      const result = await refreshWorkspaceSessionPrStates(runtime, undefined, {
        aoneBackend: backend,
      });

      expect(view).not.toHaveBeenCalled();
      expect(result).toEqual({ scanned: 1, updated: 0, aoneConsumed: 0 });
      expect((await readSessionPrs(prPath))?.[0]?.state).toBeUndefined();
    });

    it('rotates the capped window across sweeps', async () => {
      // With more permanently pending numbers than the cap, a fixed prefix
      // would starve the tail; the timer rotates sweepStart per sweep.
      // View returns a NON-terminal state so nothing leaves the pending
      // set between the two sweeps.
      const sessionIds = [SESSION_A, SESSION_B, SESSION_C];
      let number = 1;
      for (const sessionId of sessionIds) {
        await seedSession(sessionId);
        const prPath = sessionService.getPrSessionPathForArchiveState(
          sessionId,
          'active',
        );
        for (let i = 0; i < 9; i++, number++) {
          await upsertSessionPr(prPath, {
            number,
            url: `https://code.alibaba-inc.com/jspt/agentic_coding/codereview/${number}`,
          });
        }
      }
      const seen = new Set<number>();
      const view = vi.fn(async (_repoPath: string, id: number) => {
        seen.add(id);
        return {
          number: id,
          url: `https://code.alibaba-inc.com/jspt/agentic_coding/codereview/${id}`,
          state: 'open' as const,
        };
      });
      const backend = fakeAoneBackend({ view });

      await refreshWorkspaceSessionPrStates(runtime, undefined, {
        aoneBackend: backend,
        sweepStart: 0,
      });
      expect(view).toHaveBeenCalledTimes(AONE_MAX_MR_VIEW_CALLS_PER_RUN);
      await refreshWorkspaceSessionPrStates(runtime, undefined, {
        aoneBackend: backend,
        sweepStart: AONE_MAX_MR_VIEW_CALLS_PER_RUN,
      });
      expect(view).toHaveBeenCalledTimes(2 * AONE_MAX_MR_VIEW_CALLS_PER_RUN);
      // Two rotated windows cover all 27 numbers; a fixed prefix repeats
      // the first 25 and never reaches 26/27.
      expect(seen.size).toBe(27);
    });

    it('stops starting views once the aggregate sweep budget is spent', async () => {
      // Per-call timeouts bound one view; the aggregate budget bounds the
      // loop, or a hung a1 could stall the whole timer past its interval.
      await seedSession(SESSION_A);
      const prPath = sessionService.getPrSessionPathForArchiveState(
        SESSION_A,
        'active',
      );
      for (let i = 1; i <= 5; i++) {
        await upsertSessionPr(prPath, {
          number: i,
          url: `https://code.alibaba-inc.com/jspt/agentic_coding/codereview/${i}`,
        });
      }
      // Each view "hangs" for the full per-call timeout; the 60s budget
      // admits four of five before the loop stops starting new views.
      let clock = 0;
      const view = vi.fn(async (_repoPath: string, id: number) => {
        clock += 20_000;
        return {
          number: id,
          url: `https://code.alibaba-inc.com/jspt/agentic_coding/codereview/${id}`,
          state: 'merged' as const,
        };
      });
      const backend = fakeAoneBackend({ view });

      const result = await refreshWorkspaceSessionPrStates(runtime, undefined, {
        aoneBackend: backend,
        now: () => clock,
      });

      expect(view).toHaveBeenCalledTimes(4);
      expect(result).toEqual({ scanned: 1, updated: 4, aoneConsumed: 4 });
    });

    it('reports consumed so a truncated window tiles contiguously', async () => {
      // Under the aggregate budget the timer must advance the rotation by
      // how far the window actually GOT (aoneConsumed), not the fixed cap —
      // else the truncated tail falls in the gap between windows. Five
      // pending numbers, a clock advancing a full per-call timeout per view,
      // admit four; consumed must report 4, not the cap of 25.
      await seedSession(SESSION_A);
      const prPath = sessionService.getPrSessionPathForArchiveState(
        SESSION_A,
        'active',
      );
      for (let i = 1; i <= 5; i++) {
        await upsertSessionPr(prPath, {
          number: i,
          url: `https://code.alibaba-inc.com/jspt/agentic_coding/codereview/${i}`,
        });
      }
      let clock = 0;
      const view = vi.fn(async (_repoPath: string, id: number) => {
        clock += 20_000;
        return {
          number: id,
          url: `https://code.alibaba-inc.com/jspt/agentic_coding/codereview/${id}`,
          state: 'merged' as const,
        };
      });
      const backend = fakeAoneBackend({ view });

      const result = await refreshWorkspaceSessionPrStates(runtime, undefined, {
        aoneBackend: backend,
        now: () => clock,
      });

      expect(result.aoneConsumed).toBe(4);
      expect(result.aoneConsumed).toBeLessThan(AONE_MAX_MR_VIEW_CALLS_PER_RUN);
    });
  });

  it("never applies this workspace's state to a binding pointing at another repository", async () => {
    // The metadata route accepts any http(s) pr.url, so a client can bind a
    // foreign-repo PR whose number collides with this workspace's own; the
    // workspace's same-numbered PR state must not leak onto it (a wrong
    // 'merged' would also be permanent — merged entries leave the sweep).
    await seedSession(SESSION_A);
    const prPath = sessionService.getPrSessionPathForArchiveState(
      SESSION_A,
      'active',
    );
    await upsertSessionPr(prPath, {
      number: 42,
      url: 'https://github.com/other-org/other-repo/pull/42',
      state: 'open',
    });
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(42, 'merged')],
    });

    const result = await refreshWorkspaceSessionPrStates(runtime);

    expect(result).toEqual({ scanned: 1, updated: 0 });
    expect((await readSessionPrs(prPath))?.[0]?.state).toBe('open');
  });

  it('does not resurrect a sidecar whose session is deleted mid-sweep', async () => {
    // Session deletion unlinks the transcript and sidecar outside the
    // mutation queue. Land the deletion the moment the queued refresh read
    // resolves; without the commit-step guard the write recreates the
    // sidecar at the stale path and it haunts every future sweep.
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
      pullRequests: [pr(42, 'merged')],
    });
    const chatsDir = path.join(
      new Storage(workspaceCwd).getProjectDir(),
      'chats',
    );
    const transcriptPath = path.join(chatsDir, `${SESSION_A}.jsonl`);
    let prPathReads = 0;
    fsMocks.readFile.mockImplementation(async (...args) => {
      const content = await fsMocks.realReadFile!(...args);
      if (args[0] === prPath) {
        prPathReads += 1;
        // Second read is the queued refresh write's own read — the
        // deletion lands right after it captured the contents.
        if (prPathReads === 2) {
          await fsp.unlink(transcriptPath);
          await fsp.unlink(prPath);
        }
      }
      return content;
    });

    const result = await refreshWorkspaceSessionPrStates(runtime);

    expect(result).toEqual({ scanned: 1, updated: 0 });
    expect(existsSync(prPath)).toBe(false);
    expect(markSessionCatalogChanged).not.toHaveBeenCalled();
  });

  function attachGuard(target: WorkspaceRuntime): WorkspaceGenerationGuard {
    const guard = createWorkspaceGenerationGuard();
    (target as { generationGuard?: WorkspaceGenerationGuard }).generationGuard =
      guard;
    return guard;
  }

  async function seedOpenBinding(sessionId: string): Promise<string> {
    await seedSession(sessionId);
    const prPath = sessionService.getPrSessionPathForArchiveState(
      sessionId,
      'active',
    );
    await upsertSessionPr(prPath, {
      number: 42,
      url: 'https://github.com/o/r/pull/42',
      state: 'open',
    });
    return prPath;
  }

  it('never runs gh for a retired runtime generation', async () => {
    const prPath = await seedOpenBinding(SESSION_A);
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(42, 'merged')],
    });
    // The timer snapshots the runtime from the registry; a trust/env
    // replacement that lands while the sidecar scan awaits closes its guard,
    // and `gh` must not run with the retired generation's env.
    attachGuard(runtime).close();

    await expect(
      refreshWorkspaceSessionPrStates(runtime),
    ).rejects.toBeInstanceOf(WorkspaceGenerationClosedError);

    expect(fetchGitHubPullRequestsMock).not.toHaveBeenCalled();
    expect(fetchGitHubPullRequestIssuesMock).not.toHaveBeenCalled();
    expect((await readSessionPrs(prPath))?.[0]?.state).toBe('open');
    expect(markSessionCatalogChanged).not.toHaveBeenCalled();
  });

  it('commits nothing and notifies nobody once the generation closes mid-sweep', async () => {
    const prPath = await seedOpenBinding(SESSION_A);
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(42, 'merged')],
    });
    const guard = attachGuard(runtime);
    let prPathReads = 0;
    fsMocks.readFile.mockImplementation(async (...args) => {
      const content = await fsMocks.realReadFile!(...args);
      if (args[0] === prPath) {
        prPathReads += 1;
        // Second read is the queued write's own read: the replacement lands
        // after the sweep already fetched from gh and planned the rewrite.
        if (prPathReads === 2) guard.close();
      }
      return content;
    });

    const result = await refreshWorkspaceSessionPrStates(runtime);

    expect(result).toEqual({ scanned: 1, updated: 0 });
    expect((await readSessionPrs(prPath))?.[0]?.state).toBe('open');
    expect(markSessionCatalogChanged).not.toHaveBeenCalled();
  });

  it('defers a sidecar held by an archive lane to the next sweep', async () => {
    const prPath = await seedOpenBinding(SESSION_A);
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(42, 'merged')],
    });
    const archiveCoordinator = new SessionArchiveCoordinator();
    let release!: () => void;
    // An archive/delete in flight holds the session's exclusive lane across
    // its renames; the commit must not race it.
    const archiving = archiveCoordinator.runExclusiveMany(
      [SESSION_A],
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );

    const held = await refreshWorkspaceSessionPrStates(runtime, undefined, {
      archiveCoordinator,
    });
    expect(held).toEqual({ scanned: 1, updated: 0 });
    expect((await readSessionPrs(prPath))?.[0]?.state).toBe('open');
    expect(markSessionCatalogChanged).not.toHaveBeenCalled();

    release();
    await archiving;
    const retried = await refreshWorkspaceSessionPrStates(runtime, undefined, {
      archiveCoordinator,
    });
    expect(retried).toEqual({ scanned: 1, updated: 1 });
    expect((await readSessionPrs(prPath))?.[0]?.state).toBe('merged');
    expect(markSessionCatalogChanged).toHaveBeenCalledTimes(1);
  });

  it('stops the sweep once the daemon seals session maintenance', async () => {
    const prPath = await seedOpenBinding(SESSION_A);
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(42, 'merged')],
    });
    const archiveCoordinator = new SessionArchiveCoordinator();
    await archiveCoordinator.sealMaintenanceAndWait();

    await expect(
      refreshWorkspaceSessionPrStates(runtime, undefined, {
        archiveCoordinator,
      }),
    ).rejects.toBeInstanceOf(DaemonDrainingError);

    expect((await readSessionPrs(prPath))?.[0]?.state).toBe('open');
    expect(markSessionCatalogChanged).not.toHaveBeenCalled();
  });

  it('counts only the bindings whose state was rewritten', async () => {
    await seedSession(SESSION_A);
    const prPath = sessionService.getPrSessionPathForArchiveState(
      SESSION_A,
      'active',
    );
    // 42 changes, 43 stays open: counting every pending binding present in
    // the gh page would report two rewrites for one actual change.
    await upsertSessionPr(prPath, {
      number: 42,
      url: 'https://github.com/o/r/pull/42',
      state: 'open',
    });
    await upsertSessionPr(prPath, {
      number: 43,
      url: 'https://github.com/o/r/pull/43',
      state: 'open',
    });
    await seedListedRefs(prPath, 42, 43);
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(42, 'merged'), pr(43, 'open')],
    });

    const result = await refreshWorkspaceSessionPrStates(runtime);

    expect(result).toEqual({ scanned: 1, updated: 1 });
    expect(
      (await readSessionPrs(prPath))?.map((p) => [p.number, p.state]),
    ).toEqual([
      [42, 'merged'],
      [43, 'open'],
    ]);
  });

  it('invalidates the session-list cache and marks the catalog when a binding changed', async () => {
    // The sidebar refetch is catalog-version-gated and the live-state
    // payload carries no `prs`; a rewrite without this pairing leaves the
    // stale badge on an otherwise-idle workspace indefinitely.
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
      pullRequests: [pr(42, 'merged')],
    });
    const invalidateSpy = vi.spyOn(
      sessionListModule,
      'invalidateWorkspaceSessionListCache',
    );

    try {
      const result = await refreshWorkspaceSessionPrStates(runtime);

      expect(result).toEqual({ scanned: 1, updated: 1 });
      expect(invalidateSpy).toHaveBeenCalledWith({
        runtimeBaseDir: runtimeDir,
        workspaceCwd,
        archiveStates: ['active', 'archived'],
      });
      expect(markSessionCatalogChanged).toHaveBeenCalledTimes(1);
    } finally {
      invalidateSpy.mockRestore();
    }
  });

  it('leaves the cache and catalog untouched when no binding changed', async () => {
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
    await seedListedRefs(prPath, 42);
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(42, 'open')],
    });
    const invalidateSpy = vi.spyOn(
      sessionListModule,
      'invalidateWorkspaceSessionListCache',
    );

    try {
      const result = await refreshWorkspaceSessionPrStates(runtime);

      expect(result).toEqual({ scanned: 1, updated: 0 });
      expect(invalidateSpy).not.toHaveBeenCalled();
      expect(markSessionCatalogChanged).not.toHaveBeenCalled();
    } finally {
      invalidateSpy.mockRestore();
    }
  });

  it('skips the list query when every binding is merged, and every query once their issues are snapshotted', async () => {
    await seedSession(SESSION_A);
    const prPathA = sessionService.getPrSessionPathForArchiveState(
      SESSION_A,
      'active',
    );
    await upsertSessionPr(prPathA, {
      number: 42,
      url: 'https://github.com/o/r/pull/42',
      state: 'merged',
    });
    await seedSession(SESSION_B);
    const prPathB = sessionService.getPrSessionPathForArchiveState(
      SESSION_B,
      'active',
    );
    await upsertSessionPr(prPathB, {
      number: 43,
      url: 'https://github.com/o/r/pull/43',
      state: 'merged',
    });
    fetchGitHubPullRequestIssuesMock.mockResolvedValue(
      prIssues([
        [42, [closingIssue(7, 'completed')]],
        [43, []],
      ]),
    );

    // Merged bindings that predate the issue snapshot get one by-number
    // lookup (legacy sidecars), never the list query.
    const first = await refreshWorkspaceSessionPrStates(runtime);

    expect(first).toEqual({ scanned: 2, updated: 2 });
    expect(fetchGitHubPullRequestsMock).not.toHaveBeenCalled();
    expect(fetchGitHubPullRequestIssuesMock).toHaveBeenCalledWith(
      workspaceCwd,
      { GH_TOKEN: 'x' },
      [42, 43],
    );
    expect((await readSessionPrs(prPathA))?.[0]?.issues).toEqual([
      closingIssue(7, 'completed'),
    ]);
    expect((await readSessionPrs(prPathB))?.[0]?.issues).toEqual([]);

    fetchGitHubPullRequestIssuesMock.mockClear();
    const second = await refreshWorkspaceSessionPrStates(runtime);

    expect(second).toEqual({ scanned: 2, updated: 0 });
    expect(fetchGitHubPullRequestsMock).not.toHaveBeenCalled();
    expect(fetchGitHubPullRequestIssuesMock).not.toHaveBeenCalled();
  });

  it('snapshots the closing issues of an open binding alongside its state', async () => {
    await seedSession(SESSION_A);
    const prPath = sessionService.getPrSessionPathForArchiveState(
      SESSION_A,
      'active',
    );
    const seeded = await upsertSessionPr(prPath, {
      number: 42,
      url: 'https://github.com/o/r/pull/42',
      state: 'open',
    });
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(42, 'merged')],
    });
    fetchGitHubPullRequestIssuesMock.mockResolvedValue(
      prIssues([[42, [closingIssue(7)]]]),
    );

    const result = await refreshWorkspaceSessionPrStates(runtime);

    expect(result).toEqual({ scanned: 1, updated: 1 });
    const persisted = await readSessionPrs(prPath);
    expect(persisted?.[0]).toMatchObject({
      state: 'merged',
      issues: [closingIssue(7)],
      createdAt: seeded[0]?.createdAt,
    });
    expect(markSessionCatalogChanged).toHaveBeenCalledTimes(1);

    // Closing references change while a PR is open: the next sweep tracks
    // an issue added to the body, and a closed issue's state.
    await updateSessionPrStates(
      prPath,
      new Map([[42, { state: 'open' as const, url: persisted![0]!.url }]]),
    );
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(42, 'open')],
    });
    fetchGitHubPullRequestIssuesMock.mockResolvedValue(
      prIssues([[42, [closingIssue(7, 'completed'), closingIssue(8)]]]),
    );

    expect(await refreshWorkspaceSessionPrStates(runtime)).toEqual({
      scanned: 1,
      updated: 1,
    });
    expect((await readSessionPrs(prPath))?.[0]?.issues).toEqual([
      closingIssue(7, 'completed'),
      closingIssue(8),
    ]);
  });

  it("never applies issues from this workspace's same-numbered PR to a foreign binding", async () => {
    await seedSession(SESSION_A);
    const prPath = sessionService.getPrSessionPathForArchiveState(
      SESSION_A,
      'active',
    );
    await upsertSessionPr(prPath, {
      number: 42,
      url: 'https://github.com/other-org/other-repo/pull/42',
      state: 'merged',
    });
    fetchGitHubPullRequestIssuesMock.mockResolvedValue(
      prIssues([[42, [closingIssue(7)]]]),
    );

    // The repository cannot resolve a foreign binding, so the lookup
    // converges it with an empty snapshot instead of re-querying it every
    // sweep forever.
    expect(await refreshWorkspaceSessionPrStates(runtime)).toEqual({
      scanned: 1,
      updated: 1,
    });
    expect((await readSessionPrs(prPath))?.[0]?.issues).toEqual([]);

    fetchGitHubPullRequestIssuesMock.mockClear();
    expect(await refreshWorkspaceSessionPrStates(runtime)).toEqual({
      scanned: 1,
      updated: 0,
    });
    expect(fetchGitHubPullRequestIssuesMock).not.toHaveBeenCalled();
    expect(fetchGitHubPullRequestsMock).not.toHaveBeenCalled();
  });

  it('converges a merged binding the lookup resolves to nothing', async () => {
    // Another repository's merged PR whose number this repository does not
    // have at all: the lookup succeeds with an empty result, and the
    // binding must leave the sweep on that success instead of being
    // re-queried every five minutes.
    await seedSession(SESSION_A);
    const prPath = sessionService.getPrSessionPathForArchiveState(
      SESSION_A,
      'active',
    );
    await upsertSessionPr(prPath, {
      number: 424242,
      url: 'https://github.com/other-org/other-repo/pull/424242',
      state: 'merged',
    });

    expect(await refreshWorkspaceSessionPrStates(runtime)).toEqual({
      scanned: 1,
      updated: 1,
    });
    expect((await readSessionPrs(prPath))?.[0]?.issues).toEqual([]);
    expect(fetchGitHubPullRequestsMock).not.toHaveBeenCalled();
    expect(fetchGitHubPullRequestIssuesMock).toHaveBeenCalledTimes(1);

    fetchGitHubPullRequestIssuesMock.mockClear();
    expect(await refreshWorkspaceSessionPrStates(runtime)).toEqual({
      scanned: 1,
      updated: 0,
    });
    expect(fetchGitHubPullRequestIssuesMock).not.toHaveBeenCalled();
  });

  it('keeps a foreign open binding out of the issue lookup', async () => {
    // The list query names this workspace's repository; an open binding to
    // another repository can never resolve here and must not cost the
    // lookup every sweep (the Aone branch filters the same way).
    await seedSession(SESSION_A);
    const prPath = sessionService.getPrSessionPathForArchiveState(
      SESSION_A,
      'active',
    );
    await upsertSessionPr(prPath, {
      number: 42,
      url: 'https://github.com/other-org/other-repo/pull/42',
      state: 'open',
    });
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(42, 'open')],
    });

    for (const round of [1, 2]) {
      expect(await refreshWorkspaceSessionPrStates(runtime)).toEqual({
        scanned: 1,
        updated: 0,
      });
      expect(fetchGitHubPullRequestsMock).toHaveBeenCalledTimes(round);
      expect(fetchGitHubPullRequestIssuesMock).not.toHaveBeenCalled();
    }
    expect((await readSessionPrs(prPath))?.[0]).toMatchObject({
      state: 'open',
    });
    expect((await readSessionPrs(prPath))?.[0]?.issues).toBeUndefined();
  });

  it('converges merged bindings locally when the lookup is structurally impossible', async () => {
    await seedSession(SESSION_A);
    const prPath = sessionService.getPrSessionPathForArchiveState(
      SESSION_A,
      'active',
    );
    await upsertSessionPr(prPath, {
      number: 42,
      url: 'https://github.com/o/r/pull/42',
      state: 'merged',
    });
    fetchGitHubPullRequestIssuesMock.mockResolvedValue({
      kind: 'cli_unavailable',
    });

    expect(await refreshWorkspaceSessionPrStates(runtime)).toEqual({
      scanned: 1,
      updated: 1,
    });
    expect((await readSessionPrs(prPath))?.[0]?.issues).toEqual([]);

    fetchGitHubPullRequestIssuesMock.mockClear();
    expect(await refreshWorkspaceSessionPrStates(runtime)).toEqual({
      scanned: 1,
      updated: 0,
    });
    expect(fetchGitHubPullRequestIssuesMock).not.toHaveBeenCalled();
  });

  it('keeps a merged binding pending when the named issue lookup itself fails', async () => {
    for (const kind of ['not_a_repo', 'repo_unresolved'] as const) {
      const sessionId = kind === 'not_a_repo' ? SESSION_A : SESSION_B;
      await seedSession(sessionId);
      const prPath = sessionService.getPrSessionPathForArchiveState(
        sessionId,
        'active',
      );
      await upsertSessionPr(prPath, {
        number: kind === 'not_a_repo' ? 42 : 43,
        url: `https://github.com/o/r/pull/${kind === 'not_a_repo' ? 42 : 43}`,
        state: 'merged',
      });
      fetchGitHubPullRequestIssuesMock.mockClear();
      fetchGitHubPullRequestIssuesMock.mockResolvedValue({ kind });

      expect(await refreshWorkspaceSessionPrStates(runtime)).toEqual({
        scanned: kind === 'not_a_repo' ? 1 : 2,
        updated: 0,
        fallbackRepoConsumed: 1,
        fallbackRepo: 'github.com/o/r',
        fallbackRepoFailed: [{ selector: 'github.com/o/r', leg: 'issues' }],
      });
      // Nothing pending, so the listing leg never ran: the structural failure
      // retries against the repository the binding itself names. That named
      // lookup failing too is REPORTED, not converged — an empty snapshot here
      // would be final, certifying "closes no issues" from a query that never
      // answered.
      expect(fetchGitHubPullRequestIssuesMock).toHaveBeenNthCalledWith(
        2,
        workspaceCwd,
        { GH_TOKEN: 'x' },
        // The previous iteration's binding is still pending too — that is the
        // point of the fix — so this lookup carries both numbers.
        expect.arrayContaining([kind === 'not_a_repo' ? 42 : 43]),
        'github.com/o/r',
      );
      expect((await readSessionPrs(prPath))?.[0]?.issues).toBeUndefined();

      // Still pending, so the next sweep queries it again.
      fetchGitHubPullRequestIssuesMock.mockClear();
      await refreshWorkspaceSessionPrStates(runtime);
      expect(fetchGitHubPullRequestIssuesMock).toHaveBeenCalled();
    }
  });

  it('skips terminal empty-list convergence for a merged binding carrying the dropped-issues marker, emits a deduped daemonLog warning, and still converges on authoritative NOT_FOUND', async () => {
    await seedSession(SESSION_A);
    const prPathA = sessionService.getPrSessionPathForArchiveState(
      SESSION_A,
      'active',
    );
    const overCapIssues = Array.from(
      { length: SESSION_PR_ISSUE_LIST_LIMIT + 1 },
      (_, index) => closingIssue(index + 1),
    );
    await fsp.mkdir(path.dirname(prPathA), { recursive: true });
    await fsp.writeFile(
      prPathA,
      JSON.stringify({
        prs: [
          {
            number: 44,
            url: 'https://github.com/o/r/pull/44',
            createdAt: '2026-08-20T00:00:00.000Z',
            state: 'merged',
            issues: overCapIssues,
          },
        ],
      }),
      'utf-8',
    );

    // Negative control: a genuinely never-fetched merged binding in another
    // session still converges to `issues: []` on cli_unavailable (and emits no
    // dropped-snapshot warning).
    await seedSession(SESSION_B);
    const prPathB = sessionService.getPrSessionPathForArchiveState(
      SESSION_B,
      'active',
    );
    await upsertSessionPr(prPathB, {
      number: 45,
      url: 'https://github.com/o/r/pull/45',
      state: 'merged',
    });

    const daemonLog = { warn: vi.fn() };
    const unavailableReplies = [
      { kind: 'cli_unavailable' as const },
      { kind: 'not_a_repo' as const },
      { kind: 'repo_unresolved' as const },
      {
        kind: 'failed' as const,
        message: 'transient error',
        gitRoot: runtime.workspaceCwd,
      },
    ];
    for (const reply of unavailableReplies) {
      fetchGitHubPullRequestIssuesMock.mockClear();
      fetchGitHubPullRequestIssuesMock.mockResolvedValue(reply);
      const res = await refreshWorkspaceSessionPrStates(runtime, undefined, {
        daemonLog: daemonLog as never,
      });
      // SESSION_B converges on the first iteration; SESSION_A must never gain `issues: []`.
      expect(res.scanned).toBe(2);
      expect(res.updated).toBe(reply.kind === 'cli_unavailable' ? 1 : 0);
      const rawA = JSON.parse(await fsp.readFile(prPathA, 'utf-8')) as {
        prs: Array<{ issues?: unknown }>;
      };
      expect(rawA.prs[0]?.issues).toEqual(overCapIssues);
      expect((await readSessionPrs(prPathB))?.[0]?.issues).toEqual([]);
    }
    // Deduped daemonLog warning fires once across all 4 sweeps for SESSION_A
    // and never for healthy SESSION_B.
    expect(daemonLog.warn).toHaveBeenCalledTimes(1);
    expect(daemonLog.warn).toHaveBeenCalledWith(
      'session PR sidecar dropped malformed field',
      { sessionId: SESSION_A, dropped: '#44 (issues)' },
    );

    // Foreign-repo merged entry with malformed issues is also not stamped `issues: []`,
    // even when a healthy same-repo lookup runs in the same sweep (`lookupAnswered = true`).
    await upsertSessionPr(prPathB, {
      number: 47,
      url: 'https://github.com/o/r/pull/47',
      state: 'open',
    });
    const foreignPrPath = sessionService.getPrSessionPathForArchiveState(
      SESSION_C,
      'active',
    );
    await seedSession(SESSION_C);
    await fsp.writeFile(
      foreignPrPath,
      JSON.stringify({
        prs: [
          {
            number: 46,
            url: 'https://github.com/other/repo/pull/46',
            createdAt: '2026-08-20T00:00:00.000Z',
            state: 'merged',
            issues: [19110],
          },
        ],
      }),
      'utf-8',
    );
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(47, 'open')],
    });
    fetchGitHubPullRequestIssuesMock.mockResolvedValue(
      prIssues([
        [44, [closingIssue(19110)]],
        [47, []],
      ]),
    );

    const healed = await refreshWorkspaceSessionPrStates(runtime, undefined, {
      daemonLog: daemonLog as never,
    });
    expect(healed.scanned).toBe(3);
    expect(healed.updated).toBe(2);
    // Healthy lookup heals SESSION_A's merged PR #44 with authoritative issues.
    expect((await readSessionPrs(prPathA))?.[0]?.issues).toEqual([
      closingIssue(19110),
    ]);
    // Foreign merged PR #46 was NOT permanently stamped `issues: []`.
    const rawForeign = JSON.parse(
      await fsp.readFile(foreignPrPath, 'utf-8'),
    ) as { prs: Array<{ number: number; issues?: unknown }> };
    expect(rawForeign.prs.find((p) => p.number === 46)?.issues).toEqual([
      19110,
    ]);
    expect(daemonLog.warn).toHaveBeenCalledTimes(2);
    expect(daemonLog.warn).toHaveBeenLastCalledWith(
      'session PR sidecar dropped malformed field',
      { sessionId: SESSION_C, dropped: '#46 (issues)' },
    );

    // Authoritative NOT_FOUND (`kind: 'ok'` with PR absent) MUST converge even
    // a dropped-issues merged entry so deleted/transferred PRs do not burn
    // GraphQL lookups every sweep forever.
    await fsp.writeFile(
      prPathA,
      JSON.stringify({
        prs: [
          {
            number: 48,
            url: 'https://github.com/o/r/pull/48',
            createdAt: '2026-08-20T00:00:00.000Z',
            state: 'merged',
            issues: overCapIssues,
          },
        ],
      }),
      'utf-8',
    );
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(47, 'open')],
    });
    fetchGitHubPullRequestIssuesMock.mockClear();
    fetchGitHubPullRequestIssuesMock.mockResolvedValue(prIssues([[47, []]]));
    const converged = await refreshWorkspaceSessionPrStates(runtime);
    expect(converged.updated).toBe(1);
    expect((await readSessionPrs(prPathA))?.[0]?.issues).toEqual([]);

    fetchGitHubPullRequestIssuesMock.mockClear();
    const afterConverged = await refreshWorkspaceSessionPrStates(runtime);
    expect(afterConverged.updated).toBe(0);
    // Only open PR #47 is re-queried on the next sweep; retired #48 is gone.
    expect(fetchGitHubPullRequestIssuesMock).toHaveBeenCalledTimes(1);
    expect(fetchGitHubPullRequestIssuesMock.mock.calls[0]?.[2]).toEqual([47]);
  });

  it('keeps the dropped-issues veto after a sibling entry rewrites the whole sidecar', async () => {
    // The veto must be durable: `updateSessionPrStates` re-reads the sanitized
    // list and writes it wholesale, so a refresh for the open sibling erases
    // the malformed `issues` from disk. Without a persisted marker the merged
    // entry would then look never-fetched and the next unavailable sweep would
    // retire it with a terminal `issues: []`.
    await seedSession(SESSION_A);
    const prPath = sessionService.getPrSessionPathForArchiveState(
      SESSION_A,
      'active',
    );
    const overCapIssues = Array.from(
      { length: SESSION_PR_ISSUE_LIST_LIMIT + 1 },
      (_, index) => closingIssue(index + 1),
    );
    await fsp.mkdir(path.dirname(prPath), { recursive: true });
    await fsp.writeFile(
      prPath,
      JSON.stringify({
        prs: [
          {
            number: 44,
            url: 'https://github.com/o/r/pull/44',
            createdAt: '2026-08-20T00:00:00.000Z',
            state: 'merged',
            issues: overCapIssues,
          },
          {
            number: 50,
            url: 'https://github.com/o/r/pull/50',
            createdAt: '2026-08-20T00:00:01.000Z',
            state: 'open',
          },
        ],
      }),
      'utf-8',
    );
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(50, 'closed')],
    });
    fetchGitHubPullRequestIssuesMock.mockResolvedValue({
      kind: 'cli_unavailable',
    });

    // Sweep 1 rewrites the sidecar for the sibling's state change.
    const first = await refreshWorkspaceSessionPrStates(runtime);
    expect(first.scanned).toBe(1);
    expect(first.updated).toBe(1);
    const afterWrite = JSON.parse(await fsp.readFile(prPath, 'utf-8')) as {
      prs: Array<{ number: number; issues?: unknown; issuesDropped?: unknown }>;
    };
    const mergedAfterWrite = afterWrite.prs.find((p) => p.number === 44);
    expect(mergedAfterWrite?.issues).toBeUndefined();
    expect(mergedAfterWrite?.issuesDropped).toBe(true);
    expect(afterWrite.prs.find((p) => p.number === 50)?.issues).toBeUndefined();

    // Sweep 2 still cannot reach GitHub: the merged entry must stay unknown.
    const second = await refreshWorkspaceSessionPrStates(runtime);
    expect(second.scanned).toBe(1);
    const final = JSON.parse(await fsp.readFile(prPath, 'utf-8')) as {
      prs: Array<{ number: number; issues?: unknown; issuesDropped?: unknown }>;
    };
    const mergedFinal = final.prs.find((p) => p.number === 44);
    expect(mergedFinal?.issues).toBeUndefined();
    expect(mergedFinal?.issuesDropped).toBe(true);

    // A healthy answer heals it and clears the marker.
    fetchGitHubPullRequestIssuesMock.mockResolvedValue(
      prIssues([[44, [closingIssue(19110)]]]),
    );
    await refreshWorkspaceSessionPrStates(runtime);
    const healed = JSON.parse(await fsp.readFile(prPath, 'utf-8')) as {
      prs: Array<{ number: number; issues?: unknown; issuesDropped?: unknown }>;
    };
    const mergedHealed = healed.prs.find((p) => p.number === 44);
    expect(mergedHealed?.issues).toEqual([closingIssue(19110)]);
    expect(mergedHealed?.issuesDropped).toBeUndefined();
  });

  it('never retires a marked foreign merged binding when no list query resolved the workspace repo', async () => {
    // All-merged workspace: `pendingNumbers` carries no open binding, so the
    // list query is skipped and `repoKey` stays unknown. `isForeign` then
    // reads every URL as same-repo, and an authoritative answer about the
    // workspace's own PRs must not be taken as an answer about this one.
    await seedSession(SESSION_A);
    const prPath = sessionService.getPrSessionPathForArchiveState(
      SESSION_A,
      'active',
    );
    const overCapIssues = Array.from(
      { length: SESSION_PR_ISSUE_LIST_LIMIT + 1 },
      (_, index) => closingIssue(index + 1),
    );
    await fsp.mkdir(path.dirname(prPath), { recursive: true });
    await fsp.writeFile(
      prPath,
      JSON.stringify({
        prs: [
          {
            number: 44,
            url: 'https://github.com/other/repo/pull/44',
            createdAt: '2026-08-20T00:00:00.000Z',
            state: 'merged',
            issues: overCapIssues,
          },
        ],
      }),
      'utf-8',
    );
    fetchGitHubPullRequestIssuesMock.mockResolvedValue(prIssues([]));

    const result = await refreshWorkspaceSessionPrStates(runtime);

    expect(fetchGitHubPullRequestsMock).not.toHaveBeenCalled();
    expect(result.updated).toBe(0);
    const raw = JSON.parse(await fsp.readFile(prPath, 'utf-8')) as {
      prs: Array<{ issues?: unknown }>;
    };
    expect(raw.prs[0]?.issues).toEqual(overCapIssues);
  });

  it('retires a same-repo marked merged binding in an all-merged workspace via the repo gh resolves', async () => {
    // No listing runs here either, but the lookup's own repo resolution
    // attests the binding, so an authoritative NOT_FOUND can retire a
    // deleted/transferred PR instead of re-querying it every sweep forever.
    await seedSession(SESSION_A);
    const prPath = sessionService.getPrSessionPathForArchiveState(
      SESSION_A,
      'active',
    );
    await fsp.mkdir(path.dirname(prPath), { recursive: true });
    await fsp.writeFile(
      prPath,
      JSON.stringify({
        prs: [
          {
            number: 44,
            url: 'https://github.com/o/r/pull/44',
            createdAt: '2026-08-20T00:00:00.000Z',
            state: 'merged',
            issues: Array.from(
              { length: SESSION_PR_ISSUE_LIST_LIMIT + 1 },
              (_, i) => closingIssue(i + 1),
            ),
          },
        ],
      }),
      'utf-8',
    );
    fetchGitHubPullRequestIssuesMock.mockResolvedValue(prIssues([]));

    await refreshWorkspaceSessionPrStates(runtime);

    expect(fetchGitHubPullRequestsMock).not.toHaveBeenCalled();
    expect((await readSessionPrs(prPath))?.[0]?.issues).toEqual([]);
  });

  it('never retires a foreign marked binding even when the lookup answers about the workspace repo', async () => {
    await seedSession(SESSION_A);
    const prPath = sessionService.getPrSessionPathForArchiveState(
      SESSION_A,
      'active',
    );
    const overCapIssues = Array.from(
      { length: SESSION_PR_ISSUE_LIST_LIMIT + 1 },
      (_, i) => closingIssue(i + 1),
    );
    await fsp.mkdir(path.dirname(prPath), { recursive: true });
    await fsp.writeFile(
      prPath,
      JSON.stringify({
        prs: [
          {
            number: 44,
            url: 'https://github.com/other/repo/pull/44',
            createdAt: '2026-08-20T00:00:00.000Z',
            state: 'merged',
            issues: overCapIssues,
          },
        ],
      }),
      'utf-8',
    );

    fetchGitHubPullRequestIssuesMock.mockResolvedValue(prIssues([]));
    const result = await refreshWorkspaceSessionPrStates(runtime);

    // Queried (no listing means nothing is filtered out), but the answer is
    // about github.com/o/r, so it cannot retire a github.com/other/repo binding.
    expect(fetchGitHubPullRequestIssuesMock).toHaveBeenCalled();
    expect(result.updated).toBe(0);
    const raw = JSON.parse(await fsp.readFile(prPath, 'utf-8')) as {
      prs: Array<{ issues?: unknown }>;
    };
    expect(raw.prs[0]?.issues).toEqual(overCapIssues);
  });

  it('heals a parent-repo binding in a fork+upstream checkout, where gh resolves the upstream', async () => {
    // origin is the fork; gh resolves the PARENT for PR operations, and that is
    // where the binding lives. An origin-derived key would read it as foreign.
    execSync('git init', { cwd: workspaceCwd, stdio: 'pipe' });
    execSync('git remote add origin git@github.com:me/fork.git', {
      cwd: workspaceCwd,
      stdio: 'pipe',
    });
    execSync('git remote add upstream git@github.com:org/r.git', {
      cwd: workspaceCwd,
      stdio: 'pipe',
    });
    // Measured gh shape for fork+upstream: gh prefers `upstream`, so it
    // resolves the parent and reports no `parent` key (the parent is not a fork).
    attributionMocks.fetchAttributionRepoKeys.mockResolvedValue({
      resolved: 'github.com/org/r',
    });
    await seedSession(SESSION_A);
    const prPath = sessionService.getPrSessionPathForArchiveState(
      SESSION_A,
      'active',
    );
    await fsp.mkdir(path.dirname(prPath), { recursive: true });
    await fsp.writeFile(
      prPath,
      JSON.stringify({
        prs: [
          {
            number: 44,
            url: 'https://github.com/org/r/pull/44',
            createdAt: '2026-08-20T00:00:00.000Z',
            state: 'merged',
            issues: Array.from(
              { length: SESSION_PR_ISSUE_LIST_LIMIT + 1 },
              (_, i) => closingIssue(i + 1),
            ),
          },
        ],
      }),
      'utf-8',
    );
    // The answer carries the PARENT url, matching the binding.
    fetchGitHubPullRequestIssuesMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: new Map([
        [
          44,
          {
            url: 'https://github.com/org/r/pull/44',
            issues: [closingIssue(19110)],
          },
        ],
      ]),
    });

    await refreshWorkspaceSessionPrStates(runtime);

    expect(fetchGitHubPullRequestIssuesMock.mock.calls[0]?.[2]).toEqual([44]);
    const healed = (await readSessionPrs(prPath))?.[0];
    expect(healed?.issues).toEqual([closingIssue(19110)]);
    expect(healed?.issuesDropped).toBeUndefined();
  });

  it('retires a parent-repo marked merged binding in a fork+upstream checkout when the answer omits it', async () => {
    // Retirement is the branch that consults attestation, so it is the one
    // that distinguishes gh's resolved repo from the origin remote.
    execSync('git init', { cwd: workspaceCwd, stdio: 'pipe' });
    execSync('git remote add origin git@github.com:me/fork.git', {
      cwd: workspaceCwd,
      stdio: 'pipe',
    });
    // Measured gh shape for fork+upstream: gh prefers `upstream`, so it
    // resolves the parent and reports no `parent` key (the parent is not a fork).
    attributionMocks.fetchAttributionRepoKeys.mockResolvedValue({
      resolved: 'github.com/org/r',
    });
    await seedSession(SESSION_A);
    const prPath = sessionService.getPrSessionPathForArchiveState(
      SESSION_A,
      'active',
    );
    await fsp.mkdir(path.dirname(prPath), { recursive: true });
    await fsp.writeFile(
      prPath,
      JSON.stringify({
        prs: [
          {
            number: 44,
            url: 'https://github.com/org/r/pull/44',
            createdAt: '2026-08-20T00:00:00.000Z',
            state: 'merged',
            issues: Array.from(
              { length: SESSION_PR_ISSUE_LIST_LIMIT + 1 },
              (_, i) => closingIssue(i + 1),
            ),
          },
        ],
      }),
      'utf-8',
    );
    fetchGitHubPullRequestIssuesMock.mockResolvedValue(prIssues([]));

    await refreshWorkspaceSessionPrStates(runtime);

    expect((await readSessionPrs(prPath))?.[0]?.issues).toEqual([]);
  });

  it('never stamps a fork-repo binding the lookup did not cover', async () => {
    // Mirror direction: the listing resolves the parent, so a binding in the
    // fork itself is filtered out of the query. The checkout's own key must
    // not attest it just because the checkout lives there.
    // Measured gh shape for fork+upstream: gh prefers `upstream`, so it
    // resolves the parent and reports no `parent` key (the parent is not a fork).
    attributionMocks.fetchAttributionRepoKeys.mockResolvedValue({
      resolved: 'github.com/org/r',
    });
    await seedSession(SESSION_A);
    const prPath = sessionService.getPrSessionPathForArchiveState(
      SESSION_A,
      'active',
    );
    const overCapIssues = Array.from(
      { length: SESSION_PR_ISSUE_LIST_LIMIT + 1 },
      (_, i) => closingIssue(i + 1),
    );
    await fsp.mkdir(path.dirname(prPath), { recursive: true });
    await fsp.writeFile(
      prPath,
      JSON.stringify({
        prs: [
          {
            number: 44,
            url: 'https://github.com/me/fork/pull/44',
            createdAt: '2026-08-20T00:00:00.000Z',
            state: 'merged',
            issues: overCapIssues,
          },
          {
            number: 47,
            url: 'https://github.com/org/r/pull/47',
            createdAt: '2026-08-20T00:00:01.000Z',
            state: 'open',
            // Already current, so this sweep writes nothing and the fork
            // entry's on-disk bytes are the ones under test. The head ref is
            // part of "current": the listing reports it, and a binding without
            // it would be rewritten on the first sweep.
            headRefName: 'fix/47',
            issues: [],
          },
        ],
      }),
      'utf-8',
    );
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [
        { ...pr(47, 'open'), url: 'https://github.com/org/r/pull/47' },
      ],
    });
    fetchGitHubPullRequestIssuesMock.mockResolvedValue(prIssues([[47, []]]));

    await refreshWorkspaceSessionPrStates(runtime);

    expect(fetchGitHubPullRequestIssuesMock.mock.calls[0]?.[2]).toEqual([47]);
    const raw = JSON.parse(await fsp.readFile(prPath, 'utf-8')) as {
      prs: Array<{ number: number; issues?: unknown }>;
    };
    expect(raw.prs.find((p) => p.number === 44)?.issues).toEqual(overCapIssues);
  });

  it('retires a marked merged fork binding in an origin-only fork checkout', async () => {
    // The ONLY layout where `resolved` and `parent` differ: with no upstream
    // remote gh resolves the fork itself, and the PR queries cover that fork
    // too (measured: `gh pr list` there returns the fork's own, empty, list).
    // Preferring `parent` attests the upstream repo the query never covered,
    // and this binding would re-enter the lookup every sweep forever.
    attributionMocks.fetchAttributionRepoKeys.mockResolvedValue({
      resolved: 'github.com/me/fork',
      parent: 'github.com/org/r',
    });
    await seedSession(SESSION_A);
    const prPath = sessionService.getPrSessionPathForArchiveState(
      SESSION_A,
      'active',
    );
    await fsp.mkdir(path.dirname(prPath), { recursive: true });
    await fsp.writeFile(
      prPath,
      JSON.stringify({
        prs: [
          {
            number: 44,
            url: 'https://github.com/me/fork/pull/44',
            createdAt: '2026-08-20T00:00:00.000Z',
            state: 'merged',
            issues: Array.from(
              { length: SESSION_PR_ISSUE_LIST_LIMIT + 1 },
              (_, i) => closingIssue(i + 1),
            ),
          },
        ],
      }),
      'utf-8',
    );
    fetchGitHubPullRequestIssuesMock.mockResolvedValue(prIssues([]));

    await refreshWorkspaceSessionPrStates(runtime);

    expect((await readSessionPrs(prPath))?.[0]?.issues).toEqual([]);
  });

  it('does not retire a marked merged binding when gh cannot resolve the repo', async () => {
    // Negative control for the attestation source: no resolution, no proof.
    attributionMocks.fetchAttributionRepoKeys.mockResolvedValue({});
    await seedSession(SESSION_A);
    const prPath = sessionService.getPrSessionPathForArchiveState(
      SESSION_A,
      'active',
    );
    const overCapIssues = Array.from(
      { length: SESSION_PR_ISSUE_LIST_LIMIT + 1 },
      (_, i) => closingIssue(i + 1),
    );
    await fsp.mkdir(path.dirname(prPath), { recursive: true });
    await fsp.writeFile(
      prPath,
      JSON.stringify({
        prs: [
          {
            number: 44,
            url: 'https://github.com/o/r/pull/44',
            createdAt: '2026-08-20T00:00:00.000Z',
            state: 'merged',
            issues: overCapIssues,
          },
        ],
      }),
      'utf-8',
    );
    fetchGitHubPullRequestIssuesMock.mockResolvedValue(prIssues([]));

    await refreshWorkspaceSessionPrStates(runtime);

    const raw = JSON.parse(await fsp.readFile(prPath, 'utf-8')) as {
      prs: Array<{ issues?: unknown }>;
    };
    expect(raw.prs[0]?.issues).toEqual(overCapIssues);
  });

  it('labels the archived half in the warning so the two files are distinguishable', async () => {
    await seedSession(SESSION_A);
    const malformed = JSON.stringify({
      prs: [
        {
          number: 44,
          url: 'https://github.com/o/r/pull/44',
          createdAt: '2026-08-20T00:00:00.000Z',
          state: 'open',
          issues: [19110],
        },
      ],
    });
    const activePath = sessionService.getPrSessionPathForArchiveState(
      SESSION_A,
      'active',
    );
    const archivedPath = sessionService.getPrSessionPathForArchiveState(
      SESSION_A,
      'archived',
    );
    await fsp.mkdir(path.dirname(archivedPath), { recursive: true });
    await fsp.writeFile(activePath, malformed, 'utf-8');
    await fsp.writeFile(archivedPath, malformed, 'utf-8');
    await fsp.copyFile(
      activePath.replace(/\.pr\.json$/, '.jsonl'),
      archivedPath.replace(/\.pr\.json$/, '.jsonl'),
    );
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(44, 'open')],
    });
    fetchGitHubPullRequestIssuesMock.mockResolvedValue(prIssues([[44, []]]));
    const daemonLog = { warn: vi.fn() };

    await refreshWorkspaceSessionPrStates(runtime, undefined, {
      daemonLog: daemonLog as never,
    });

    expect(daemonLog.warn).toHaveBeenCalledTimes(2);
    const payloads = daemonLog.warn.mock.calls.map((c) => c[1]);
    expect(payloads).toEqual([
      { sessionId: SESSION_A, dropped: '#44 (issues)' },
      {
        sessionId: SESSION_A,
        dropped: '#44 (issues)',
        archiveState: 'archived',
      },
    ]);
  });

  it('reports an archived-only malformed sidecar, and shares one warning with the status surface', async () => {
    await seedSession(SESSION_A);
    const archivedPath = sessionService.getPrSessionPathForArchiveState(
      SESSION_A,
      'archived',
    );
    const malformed = JSON.stringify({
      prs: [
        {
          number: 44,
          url: 'https://github.com/o/r/pull/44',
          createdAt: '2026-08-20T00:00:00.000Z',
          state: 'open',
          issues: [19110],
        },
      ],
    });
    await fsp.mkdir(path.dirname(archivedPath), { recursive: true });
    await fsp.writeFile(archivedPath, malformed, 'utf-8');
    await fsp.copyFile(
      sessionService
        .getPrSessionPathForArchiveState(SESSION_A, 'active')
        .replace(/\.pr\.json$/, '.jsonl'),
      archivedPath.replace(/\.pr\.json$/, '.jsonl'),
    );
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(44, 'open')],
    });
    fetchGitHubPullRequestIssuesMock.mockResolvedValue(prIssues([[44, []]]));
    const daemonLog = { warn: vi.fn() };

    await refreshWorkspaceSessionPrStates(runtime, undefined, {
      daemonLog: daemonLog as never,
    });
    // The archived half must be reported at all, and labelled as archived.
    expect(daemonLog.warn).toHaveBeenCalledTimes(1);
    expect(daemonLog.warn).toHaveBeenCalledWith(
      'session PR sidecar dropped malformed field',
      {
        sessionId: SESSION_A,
        dropped: '#44 (issues)',
        archiveState: 'archived',
      },
    );

    // A status poll reads the ACTIVE half. Give it the same malformed content
    // and the same logger: the two surfaces must not each emit a line for the
    // same file.
    const activePath = sessionService.getPrSessionPathForArchiveState(
      SESSION_A,
      'active',
    );
    await fsp.writeFile(activePath, malformed, 'utf-8');
    await refreshWorkspaceSessionPrStates(runtime, undefined, {
      daemonLog: daemonLog as never,
    });
    const afterSweep = daemonLog.warn.mock.calls.length;
    // The sweep heals the file, so restore the malformed content before the
    // status read: otherwise it reads a clean sidecar and never warns, which
    // would make this assertion hold for any identity at all.
    await fsp.writeFile(activePath, malformed, 'utf-8');
    await hydrateSessionPrsForStatus(
      activePath,
      SESSION_A,
      {},
      daemonLog as never,
    );
    expect(daemonLog.warn.mock.calls.length).toBe(afterSweep);
  });

  it('keeps one warning per sidecar when a session has a clean archived half', async () => {
    // The sweep reads both halves of a session. Keying the dedupe on the
    // session alone lets the clean half re-arm the corrupt half every sweep.
    await seedSession(SESSION_A);
    const activePath = sessionService.getPrSessionPathForArchiveState(
      SESSION_A,
      'active',
    );
    const archivedPath = sessionService.getPrSessionPathForArchiveState(
      SESSION_A,
      'archived',
    );
    await fsp.mkdir(path.dirname(activePath), { recursive: true });
    await fsp.writeFile(
      activePath,
      JSON.stringify({
        prs: [
          {
            number: 44,
            url: 'https://github.com/o/r/pull/44',
            createdAt: '2026-08-20T00:00:00.000Z',
            state: 'open',
            issues: [19110],
          },
        ],
      }),
      'utf-8',
    );
    await fsp.mkdir(path.dirname(archivedPath), { recursive: true });
    await fsp.writeFile(
      archivedPath,
      JSON.stringify({
        prs: [
          {
            number: 45,
            url: 'https://github.com/o/r/pull/45',
            createdAt: '2026-08-20T00:00:00.000Z',
            state: 'open',
          },
        ],
      }),
      'utf-8',
    );
    const archivedTranscript = archivedPath.replace(/\.pr\.json$/, '.jsonl');
    await fsp.copyFile(
      activePath.replace(/\.pr\.json$/, '.jsonl'),
      archivedTranscript,
    );
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(44, 'open'), pr(45, 'open')],
    });
    fetchGitHubPullRequestIssuesMock.mockResolvedValue(
      prIssues([
        [44, []],
        [45, []],
      ]),
    );
    const daemonLog = { warn: vi.fn() };

    await refreshWorkspaceSessionPrStates(runtime, undefined, {
      daemonLog: daemonLog as never,
    });
    // Re-corrupt the active half so a second sweep reads it malformed again.
    await fsp.writeFile(
      activePath,
      JSON.stringify({
        prs: [
          {
            number: 44,
            url: 'https://github.com/o/r/pull/44',
            createdAt: '2026-08-20T00:00:00.000Z',
            state: 'open',
            issues: [19110],
          },
        ],
      }),
      'utf-8',
    );
    await refreshWorkspaceSessionPrStates(runtime, undefined, {
      daemonLog: daemonLog as never,
    });

    expect(daemonLog.warn).toHaveBeenCalledTimes(1);
  });

  it('applies fetched issues to bindings spelled with non-canonical urls', async () => {
    // The bind path accepts any http(s) url: `/files`, `www.`, `http:`,
    // `.diff`, `.patch` all name the same PR and must receive its issues,
    // not a false empty snapshot (which would be permanent for a merged
    // binding).
    await seedSession(SESSION_A);
    const prPath = sessionService.getPrSessionPathForArchiveState(
      SESSION_A,
      'active',
    );
    const spellings: Array<[number, string]> = [
      [42, 'http://www.github.com/O/R/pull/42/files'],
      [43, 'https://github.com/o/r/pull/43.diff'],
      [44, 'https://github.com/o/r/pull/44.patch'],
    ];
    for (const [number, url] of spellings) {
      await upsertSessionPr(prPath, { number, url, state: 'merged' });
    }
    fetchGitHubPullRequestIssuesMock.mockResolvedValue(
      prIssues(spellings.map(([number]) => [number, [closingIssue(number)]])),
    );

    expect(await refreshWorkspaceSessionPrStates(runtime)).toEqual({
      scanned: 1,
      updated: 3,
    });
    const persisted = await readSessionPrs(prPath);
    for (const [number, url] of spellings) {
      expect(persisted?.find((entry) => entry.number === number)).toMatchObject(
        { url, issues: [closingIssue(number)] },
      );
    }
  });

  it('refreshes the state of a non-canonically spelled binding during a lookup outage', async () => {
    // The list query reports the canonical url; the write must still ride
    // the entry's own spelling or the sidecar's canonical gate drops it and
    // the badge stays open for as long as the lookup keeps failing.
    await seedSession(SESSION_A);
    const prPath = sessionService.getPrSessionPathForArchiveState(
      SESSION_A,
      'active',
    );
    const url = 'http://www.github.com/O/R/pull/42/files';
    await upsertSessionPr(prPath, { number: 42, url, state: 'open' });
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(42, 'merged')],
    });
    fetchGitHubPullRequestIssuesMock.mockResolvedValue({
      kind: 'failed',
      message: 'HTTP 502',
      gitRoot: workspaceCwd,
    });

    expect(await refreshWorkspaceSessionPrStates(runtime)).toEqual({
      scanned: 1,
      updated: 1,
    });
    expect((await readSessionPrs(prPath))?.[0]).toMatchObject({
      url,
      state: 'merged',
    });
    expect((await readSessionPrs(prPath))?.[0]?.issues).toBeUndefined();
  });

  it('converges a merged foreign binding during a lookup outage', async () => {
    // The list query (run for the open local binding) names the
    // repository; the merged foreign binding can never resolve here, so it
    // converges even while the lookup itself is failing.
    await seedSession(SESSION_A);
    const prPathA = sessionService.getPrSessionPathForArchiveState(
      SESSION_A,
      'active',
    );
    await upsertSessionPr(prPathA, {
      number: 42,
      url: 'https://github.com/other-org/other-repo/pull/42',
      state: 'merged',
    });
    await seedSession(SESSION_B);
    const prPathB = sessionService.getPrSessionPathForArchiveState(
      SESSION_B,
      'active',
    );
    await upsertSessionPr(prPathB, {
      number: 43,
      url: 'https://github.com/o/r/pull/43',
      state: 'open',
    });
    await seedListedRefs(prPathB, 43);
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(43, 'open')],
    });
    fetchGitHubPullRequestIssuesMock.mockResolvedValue({
      kind: 'failed',
      message: 'HTTP 502',
      gitRoot: workspaceCwd,
    });

    expect(await refreshWorkspaceSessionPrStates(runtime)).toEqual({
      scanned: 2,
      updated: 1,
    });
    expect(fetchGitHubPullRequestIssuesMock).toHaveBeenCalledWith(
      workspaceCwd,
      { GH_TOKEN: 'x' },
      [43],
    );
    expect((await readSessionPrs(prPathA))?.[0]?.issues).toEqual([]);
    expect((await readSessionPrs(prPathB))?.[0]?.issues).toBeUndefined();
  });

  it('keeps retrying a merged binding after a transient lookup failure', async () => {
    // A 5xx or rate limit says nothing about the PR's references; an
    // empty snapshot here would permanently record "fetched, none".
    await seedSession(SESSION_A);
    const prPath = sessionService.getPrSessionPathForArchiveState(
      SESSION_A,
      'active',
    );
    await upsertSessionPr(prPath, {
      number: 42,
      url: 'https://github.com/o/r/pull/42',
      state: 'merged',
    });
    fetchGitHubPullRequestIssuesMock.mockResolvedValue({
      kind: 'failed',
      message: 'HTTP 502',
      gitRoot: workspaceCwd,
    });

    for (const round of [1, 2]) {
      expect(await refreshWorkspaceSessionPrStates(runtime)).toEqual({
        scanned: 1,
        updated: 0,
      });
      expect(fetchGitHubPullRequestIssuesMock).toHaveBeenCalledTimes(round);
    }
    expect((await readSessionPrs(prPath))?.[0]?.issues).toBeUndefined();
  });

  it('runs the list query for a mixed workspace', async () => {
    // One legacy merged binding (issue catch-up only) next to one open
    // binding: the open one still needs its state refreshed.
    await seedSession(SESSION_A);
    const prPathA = sessionService.getPrSessionPathForArchiveState(
      SESSION_A,
      'active',
    );
    await upsertSessionPr(prPathA, {
      number: 42,
      url: 'https://github.com/o/r/pull/42',
      state: 'merged',
    });
    await seedSession(SESSION_B);
    const prPathB = sessionService.getPrSessionPathForArchiveState(
      SESSION_B,
      'active',
    );
    await upsertSessionPr(prPathB, {
      number: 43,
      url: 'https://github.com/o/r/pull/43',
      state: 'open',
    });
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(43, 'merged')],
    });

    expect(await refreshWorkspaceSessionPrStates(runtime)).toEqual({
      scanned: 2,
      updated: 2,
    });
    expect(fetchGitHubPullRequestsMock).toHaveBeenCalledTimes(1);
    expect((await readSessionPrs(prPathB))?.[0]?.state).toBe('merged');
    expect((await readSessionPrs(prPathA))?.[0]?.issues).toEqual([]);
  });

  it('never runs the issue lookup once the generation closes between the two queries', async () => {
    const prPath = await seedOpenBinding(SESSION_A);
    const guard = attachGuard(runtime);
    fetchGitHubPullRequestsMock.mockImplementation(async () => {
      // A trust/env replacement lands while the list query is in flight.
      guard.close();
      return { kind: 'ok', pullRequests: [pr(42, 'merged')] };
    });

    await expect(
      refreshWorkspaceSessionPrStates(runtime),
    ).rejects.toBeInstanceOf(WorkspaceGenerationClosedError);

    expect(fetchGitHubPullRequestIssuesMock).not.toHaveBeenCalled();
    expect((await readSessionPrs(prPath))?.[0]?.state).toBe('open');
    expect(markSessionCatalogChanged).not.toHaveBeenCalled();
  });

  it('still snapshots issues when the list query fails', async () => {
    const prPath = await seedOpenBinding(SESSION_A);
    fetchGitHubPullRequestsMock.mockResolvedValue({ kind: 'cli_unavailable' });
    fetchGitHubPullRequestIssuesMock.mockResolvedValue(
      prIssues([[42, [closingIssue(7)]]]),
    );

    expect(await refreshWorkspaceSessionPrStates(runtime)).toEqual({
      scanned: 1,
      updated: 1,
    });
    expect((await readSessionPrs(prPath))?.[0]).toMatchObject({
      state: 'open',
      issues: [closingIssue(7)],
    });
  });

  it('still refreshes states when the issue lookup fails', async () => {
    const prPath = await seedOpenBinding(SESSION_A);
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(42, 'merged')],
    });
    fetchGitHubPullRequestIssuesMock.mockResolvedValue({
      kind: 'failed',
      message: 'HTTP 502',
      gitRoot: workspaceCwd,
    });

    expect(await refreshWorkspaceSessionPrStates(runtime)).toEqual({
      scanned: 1,
      updated: 1,
    });
    expect((await readSessionPrs(prPath))?.[0]).toMatchObject({
      state: 'merged',
    });
    expect((await readSessionPrs(prPath))?.[0]?.issues).toBeUndefined();
  });

  it('tracks a reopened closed PR back to open', async () => {
    await seedSession(SESSION_A);
    const prPath = sessionService.getPrSessionPathForArchiveState(
      SESSION_A,
      'active',
    );
    await upsertSessionPr(prPath, {
      number: 42,
      url: 'https://github.com/o/r/pull/42',
      state: 'closed',
    });
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(42, 'open')],
    });

    const result = await refreshWorkspaceSessionPrStates(runtime);

    expect(result).toEqual({ scanned: 1, updated: 1 });
    expect((await readSessionPrs(prPath))?.[0]?.state).toBe('open');
  });

  it('swallows gh failures and updates nothing', async () => {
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
      kind: 'cli_unavailable',
    });

    const result = await refreshWorkspaceSessionPrStates(runtime);

    expect(result).toEqual({ scanned: 1, updated: 0 });
    expect((await readSessionPrs(prPath))?.[0]?.state).toBe('open');
  });

  async function seedArchivedSession(sessionId: string): Promise<void> {
    await seedSession(sessionId);
    const chatsDir = path.join(
      new Storage(workspaceCwd).getProjectDir(),
      'chats',
    );
    await fsp.mkdir(path.join(chatsDir, 'archive'), { recursive: true });
    await fsp.rename(
      path.join(chatsDir, `${sessionId}.jsonl`),
      path.join(chatsDir, 'archive', `${sessionId}.jsonl`),
    );
  }

  it('refreshes a sidecar written before the session flushed a transcript', async () => {
    // No transcript: the bind route persists the sidecar before the first
    // flush, and the sweep must still discover it.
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
      pullRequests: [pr(42, 'merged')],
    });

    const result = await refreshWorkspaceSessionPrStates(runtime);

    expect(result).toEqual({ scanned: 1, updated: 1 });
    expect((await readSessionPrs(prPath))?.[0]?.state).toBe('merged');
  });

  it('updates every pending session with one gh call per workspace', async () => {
    await seedSession(SESSION_A);
    const prPathA = sessionService.getPrSessionPathForArchiveState(
      SESSION_A,
      'active',
    );
    await upsertSessionPr(prPathA, {
      number: 42,
      url: 'https://github.com/o/r/pull/42',
      state: 'open',
    });
    await seedSession(SESSION_B);
    const prPathB = sessionService.getPrSessionPathForArchiveState(
      SESSION_B,
      'active',
    );
    await upsertSessionPr(prPathB, {
      number: 43,
      url: 'https://github.com/o/r/pull/43',
      state: 'closed',
    });
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(42, 'merged'), pr(43, 'merged')],
    });

    const result = await refreshWorkspaceSessionPrStates(runtime);

    expect(result).toEqual({ scanned: 2, updated: 2 });
    expect(fetchGitHubPullRequestsMock).toHaveBeenCalledTimes(1);
    expect(fetchGitHubPullRequestsMock).toHaveBeenCalledWith(
      workspaceCwd,
      { GH_TOKEN: 'x' },
      { state: 'all', limit: 500, slim: true },
    );
    expect((await readSessionPrs(prPathA))?.[0]?.state).toBe('merged');
    expect((await readSessionPrs(prPathB))?.[0]?.state).toBe('merged');
  });

  it.skipIf(!arePermissionBitsEnforced())(
    'keeps sweeping archived sessions when a sidecar write fails',
    async () => {
      await seedSession(SESSION_A);
      const prPathA = sessionService.getPrSessionPathForArchiveState(
        SESSION_A,
        'active',
      );
      await upsertSessionPr(prPathA, {
        number: 42,
        url: 'https://github.com/o/r/pull/42',
        state: 'open',
      });
      await seedArchivedSession(SESSION_B);
      const prPathB = sessionService.getPrSessionPathForArchiveState(
        SESSION_B,
        'archived',
      );
      await upsertSessionPr(prPathB, {
        number: 43,
        url: 'https://github.com/o/r/pull/43',
        state: 'open',
      });
      fetchGitHubPullRequestsMock.mockResolvedValue({
        kind: 'ok',
        pullRequests: [pr(42, 'merged'), pr(43, 'merged')],
      });

      const chatsDir = path.join(
        new Storage(workspaceCwd).getProjectDir(),
        'chats',
      );
      await fsp.chmod(chatsDir, 0o555);
      try {
        const result = await refreshWorkspaceSessionPrStates(runtime);

        expect(result).toEqual({ scanned: 2, updated: 1 });
        expect((await readSessionPrs(prPathA))?.[0]?.state).toBe('open');
        expect((await readSessionPrs(prPathB))?.[0]?.state).toBe('merged');
      } finally {
        await fsp.chmod(chatsDir, 0o755);
      }
    },
  );

  it('does not write back open for bindings missing from the gh page', async () => {
    await seedSession(SESSION_A);
    const prPath = sessionService.getPrSessionPathForArchiveState(
      SESSION_A,
      'active',
    );
    await upsertSessionPr(prPath, {
      number: 999,
      url: 'https://github.com/o/r/pull/999',
      state: 'open',
    });
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(42, 'merged')],
    });

    const result = await refreshWorkspaceSessionPrStates(runtime);

    expect(result).toEqual({ scanned: 1, updated: 0 });
    expect((await readSessionPrs(prPath))?.[0]?.state).toBe('open');
  });

  it('keeps a closed binding closed when its number is missing from the gh page', async () => {
    // The sibling case seeds 'open', so a regression defaulting gh-absent
    // numbers to 'open' would rewrite nothing and survive it; a 'closed'
    // seed turns red under the same mutation.
    await seedSession(SESSION_A);
    const prPath = sessionService.getPrSessionPathForArchiveState(
      SESSION_A,
      'active',
    );
    await upsertSessionPr(prPath, {
      number: 999,
      url: 'https://github.com/o/r/pull/999',
      state: 'closed',
    });
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(42, 'merged')],
    });

    const result = await refreshWorkspaceSessionPrStates(runtime);

    expect(result).toEqual({ scanned: 1, updated: 0 });
    expect((await readSessionPrs(prPath))?.[0]?.state).toBe('closed');
  });

  it('treats a draft PR as open for the state snapshot', async () => {
    // The sidecar snapshot has no 'draft' variant, and isValidSessionPr
    // rejects it — a persisted 'draft' would hide the session's bindings.
    // Seeded 'closed' so the normalization is an observable rewrite.
    await seedSession(SESSION_A);
    const prPath = sessionService.getPrSessionPathForArchiveState(
      SESSION_A,
      'active',
    );
    await upsertSessionPr(prPath, {
      number: 44,
      url: 'https://github.com/o/r/pull/44',
      state: 'closed',
    });
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(44, 'draft')],
    });

    const result = await refreshWorkspaceSessionPrStates(runtime);

    expect(result).toEqual({ scanned: 1, updated: 1 });
    expect((await readSessionPrs(prPath))?.[0]?.state).toBe('open');
  });

  it('keeps sweeping when a sidecar is corrupt or unreadable', async () => {
    await seedSession(SESSION_A);
    const prPathA = sessionService.getPrSessionPathForArchiveState(
      SESSION_A,
      'active',
    );
    await upsertSessionPr(prPathA, {
      number: 42,
      url: 'https://github.com/o/r/pull/42',
      state: 'open',
    });
    // Invalid JSON makes readSessionPrs return null...
    await seedSession(SESSION_B);
    const prPathB = sessionService.getPrSessionPathForArchiveState(
      SESSION_B,
      'active',
    );
    await fsp.writeFile(prPathB, '{invalid', 'utf8');
    // ...and a directory at the path makes it throw (EISDIR). Neither may
    // abort the sweep for the healthy sessions that follow.
    await seedSession(SESSION_C);
    const prPathC = sessionService.getPrSessionPathForArchiveState(
      SESSION_C,
      'active',
    );
    await fsp.mkdir(prPathC, { recursive: true });
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(42, 'merged')],
    });

    const result = await refreshWorkspaceSessionPrStates(runtime);

    expect(result).toEqual({ scanned: 1, updated: 1 });
    expect((await readSessionPrs(prPathA))?.[0]?.state).toBe('merged');
    expect(await fsp.readFile(prPathB, 'utf8')).toBe('{invalid');
  });

  it('keeps sweeping when a transcript head has no string cwd', async () => {
    await seedSession(SESSION_A);
    const prPathA = sessionService.getPrSessionPathForArchiveState(
      SESSION_A,
      'active',
    );
    await upsertSessionPr(prPathA, {
      number: 42,
      url: 'https://github.com/o/r/pull/42',
      state: 'open',
    });
    // A head that parses as an object but carries no string cwd is
    // inconclusive; it must not abort the whole workspace's sweep.
    const chatsDir = path.join(
      new Storage(workspaceCwd).getProjectDir(),
      'chats',
    );
    await fsp.writeFile(
      path.join(chatsDir, `${SESSION_B}.jsonl`),
      `${JSON.stringify({})}\n`,
      'utf8',
    );
    const prPathB = sessionService.getPrSessionPathForArchiveState(
      SESSION_B,
      'active',
    );
    await upsertSessionPr(prPathB, {
      number: 43,
      url: 'https://github.com/o/r/pull/43',
      state: 'open',
    });
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(42, 'merged'), pr(43, 'merged')],
    });

    const result = await refreshWorkspaceSessionPrStates(runtime);

    expect(result).toEqual({ scanned: 2, updated: 2 });
    expect((await readSessionPrs(prPathA))?.[0]?.state).toBe('merged');
    expect((await readSessionPrs(prPathB))?.[0]?.state).toBe('merged');
  });

  it('does not rewrite sidecars owned by a colliding project', async () => {
    // sanitizeCwd maps every non-alphanumeric to '-', so `my-app` and
    // `my.app` share one chats dir; the sweep must stay on its own side of
    // the collision.
    const parent = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-pr-collide-'),
    );
    try {
      const cwdA = path.join(parent, 'my-app');
      const cwdB = path.join(parent, 'my.app');
      await fsp.mkdir(cwdA, { recursive: true });
      await fsp.mkdir(cwdB, { recursive: true });
      const runtimeA = {
        workspaceId: 'collide-a',
        workspaceCwd: cwdA,
        sessionRuntimeBaseDir: runtimeDir,
        primary: true,
        trusted: true,
        env: { mode: 'parent-process', overlayKeys: [] },
      } as unknown as WorkspaceRuntime;
      const runtimeB = {
        ...runtimeA,
        workspaceId: 'collide-b',
        workspaceCwd: cwdB,
      } as unknown as WorkspaceRuntime;
      const serviceA = createWorkspaceRuntimeSessionService(runtimeA);
      const chatsDir = path.join(new Storage(cwdA).getProjectDir(), 'chats');
      await fsp.mkdir(chatsDir, { recursive: true });
      await fsp.writeFile(
        path.join(chatsDir, `${SESSION_A}.jsonl`),
        `${JSON.stringify({
          uuid: `${SESSION_A}-user-1`,
          parentUuid: null,
          sessionId: SESSION_A,
          timestamp: '2026-08-01T00:00:00.000Z',
          type: 'user',
          message: { role: 'user', parts: [{ text: 'hello' }] },
          cwd: cwdA,
        })}\n`,
        'utf8',
      );
      const prPathA = serviceA.getPrSessionPathForArchiveState(
        SESSION_A,
        'active',
      );
      await upsertSessionPr(prPathA, {
        number: 42,
        url: 'https://github.com/o/r/pull/42',
        state: 'open',
      });
      fetchGitHubPullRequestsMock.mockResolvedValue({
        kind: 'ok',
        pullRequests: [pr(42, 'merged')],
      });

      const result = await refreshWorkspaceSessionPrStates(runtimeB);

      expect(result).toEqual({ scanned: 0, updated: 0 });
      expect(fetchGitHubPullRequestsMock).not.toHaveBeenCalled();
      expect((await readSessionPrs(prPathA))?.[0]?.state).toBe('open');
    } finally {
      await fsp.rm(parent, { recursive: true, force: true });
    }
  });

  it('refreshes a pre-flush sidecar despite a cwd collision (accepted fail-open)', async () => {
    // Same collision as above, but the foreign session has no transcript
    // yet: the belongs-check is inconclusive and deliberately fails open so
    // pre-flush bindings stay refreshable. Harm is bounded — only `state`
    // is rewritten, and the owner's flush reasserts its own project.
    const parent = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-pr-collide-open-'),
    );
    try {
      const cwdA = path.join(parent, 'my-app');
      const cwdB = path.join(parent, 'my.app');
      await fsp.mkdir(cwdA, { recursive: true });
      await fsp.mkdir(cwdB, { recursive: true });
      const runtimeB = {
        workspaceId: 'collide-b',
        workspaceCwd: cwdB,
        sessionRuntimeBaseDir: runtimeDir,
        primary: true,
        trusted: true,
        env: { mode: 'parent-process', overlayKeys: [] },
        bridge: { markSessionCatalogChanged: vi.fn() },
      } as unknown as WorkspaceRuntime;
      const serviceA = createWorkspaceRuntimeSessionService({
        ...runtimeB,
        workspaceId: 'collide-a',
        workspaceCwd: cwdA,
      } as unknown as WorkspaceRuntime);
      const prPathA = serviceA.getPrSessionPathForArchiveState(
        SESSION_A,
        'active',
      );
      await upsertSessionPr(prPathA, {
        number: 42,
        url: 'https://github.com/o/r/pull/42',
        state: 'open',
      });
      fetchGitHubPullRequestsMock.mockResolvedValue({
        kind: 'ok',
        pullRequests: [pr(42, 'merged')],
      });

      const result = await refreshWorkspaceSessionPrStates(runtimeB);

      expect(result).toEqual({ scanned: 1, updated: 1 });
      expect((await readSessionPrs(prPathA))?.[0]?.state).toBe('merged');
    } finally {
      await fsp.rm(parent, { recursive: true, force: true });
    }
  });

  describe('PR watch listing write', () => {
    const identity42 = {
      host: 'github.com',
      repo: 'o/r',
      number: 42,
    } as const;

    const allowedHosts = new Set(['github.com']);

    async function seedHiddenCatalogSession(sessionId: string): Promise<void> {
      await seedSession(sessionId);
      const chatsDir = path.join(
        new Storage(workspaceCwd).getProjectDir(),
        'chats',
      );
      await fsp.appendFile(
        path.join(chatsDir, `${sessionId}.jsonl`),
        `${JSON.stringify({
          uuid: `${sessionId}-source`,
          parentUuid: `${sessionId}-user-1`,
          sessionId,
          timestamp: '2026-08-01T00:00:01.000Z',
          type: 'system',
          subtype: 'session_source',
          systemPayload: { sourceType: 'agent-host' },
          cwd: workspaceCwd,
        })}\n`,
        'utf8',
      );
    }

    async function withWatchDir(
      run: (watchDir: string) => Promise<void>,
    ): Promise<void> {
      const watchDir = await fsp.mkdtemp(
        path.join(os.tmpdir(), 'pr-watch-listing-'),
      );
      try {
        await run(watchDir);
      } finally {
        await removeTempTree(watchDir);
      }
    }

    async function seedBinding(...numbers: number[]): Promise<void> {
      await seedSession(SESSION_A);
      const prPath = sessionService.getPrSessionPathForArchiveState(
        SESSION_A,
        'active',
      );
      for (const number of numbers.length > 0 ? numbers : [42]) {
        await upsertSessionPr(prPath, {
          number,
          url: `https://github.com/o/r/pull/${number}`,
          state: 'open',
        });
      }
    }

    it('records each listed state and returns the keys it covered', async () => {
      await seedBinding(42, 43, 44);
      const watchDir = await fsp.mkdtemp(
        path.join(os.tmpdir(), 'pr-watch-listing-'),
      );
      fetchGitHubPullRequestsMock.mockResolvedValue({
        kind: 'ok',
        pullRequests: [
          pr(42, 'closed'),
          { ...pr(43, 'open'), state: 'draft' },
          pr(44, 'merged'),
        ],
      });
      try {
        const result = await refreshWorkspaceSessionPrStates(
          runtime,
          undefined,
          {
            prWatch: { watchDir, locks: new PathMutexRegistry(), allowedHosts },
            now: () => Date.parse('2026-11-10T00:00:00.000Z'),
          },
        );

        expect(result.listedKeys).toEqual(
          new Set([
            'github.com/o/r#42',
            'github.com/o/r#43',
            'github.com/o/r#44',
          ]),
        );
        const closed = await readPrWatchState(watchDir, identity42);
        expect(closed.kind).toBe('state');
        if (closed.kind !== 'state') throw new Error('unreachable');
        expect(closed.state.state).toBe('closed');
        expect(closed.state.observedAt).toBe('2026-11-10T00:00:00.000Z');
        // A draft is still open in the watch snapshot.
        const draft = await readPrWatchState(watchDir, {
          ...identity42,
          number: 43,
        });
        expect(draft.kind === 'state' && draft.state.state).toBe('open');
        const merged = await readPrWatchState(watchDir, {
          ...identity42,
          number: 44,
        });
        expect(merged.kind === 'state' && merged.state.state).toBe('merged');
      } finally {
        await removeTempTree(watchDir);
      }
    });

    it('projects full-detail activity without confusing listing and detail freshness', async () => {
      await seedBinding();
      await withWatchDir(async (watchDir) => {
        await writePrWatchState(watchDir, identity42, {
          pr: identity42,
          state: 'open',
          observedAt: '2026-11-09T00:00:00.000Z',
          detailObservedAt: '2026-11-09T00:00:00.000Z',
          headSha: 'a'.repeat(40),
          checks: 'failing',
          failingChecks: ['CI / unit'],
          pendingChecks: ['CI / e2e'],
          pendingChecksTotal: 3,
          mergeableObserved: 'unknown',
          latestComment: {
            id: 'PRRC_1',
            createdAt: '2026-11-08T00:00:00.000Z',
            author: 'octocat',
          },
        });
        fetchGitHubPullRequestsMock.mockResolvedValue({
          kind: 'ok',
          pullRequests: [pr(42, 'open')],
        });
        const prPath = sessionService.getPrSessionPathForArchiveState(
          SESSION_A,
          'active',
        );
        const result = await refreshWorkspaceSessionPrStates(
          runtime,
          undefined,
          {
            prWatch: { watchDir, locks: new PathMutexRegistry(), allowedHosts },
            now: () => Date.parse('2026-11-10T00:00:00.000Z'),
          },
        );
        expect(result.updated).toBe(1);
        expect((await readSessionPrs(prPath))?.[0]?.activity).toEqual({
          observedAt: '2026-11-09T00:00:00.000Z',
          headSha: 'a'.repeat(40),
          checks: 'failing',
          failingChecks: ['CI / unit'],
          pendingChecks: ['CI / e2e'],
          pendingChecksTotal: 3,
          mergeable: 'unknown',
          latestComment: {
            id: 'PRRC_1',
            createdAt: '2026-11-08T00:00:00.000Z',
            author: 'octocat',
          },
        });
        const listed = await readPrWatchState(watchDir, identity42);
        expect(listed.kind).toBe('state');
        if (listed.kind === 'state') {
          expect(listed.state.observedAt).toBe('2026-11-10T00:00:00.000Z');
          expect(listed.state.detailObservedAt).toBe(
            '2026-11-09T00:00:00.000Z',
          );
        }
        const unchanged = await refreshWorkspaceSessionPrStates(
          runtime,
          undefined,
          {
            prWatch: { watchDir, locks: new PathMutexRegistry(), allowedHosts },
            now: () => Date.parse('2026-11-11T00:00:00.000Z'),
          },
        );
        expect(unchanged.updated).toBe(0);
      });
    });

    it('projects watch activity even when the open PR is absent from gh pr list', async () => {
      await seedBinding();
      await withWatchDir(async (watchDir) => {
        await writePrWatchState(watchDir, identity42, {
          pr: identity42,
          state: 'open',
          observedAt: '2026-11-09T00:00:00.000Z',
          detailObservedAt: '2026-11-09T00:00:00.000Z',
          headSha: 'c'.repeat(40),
          checks: 'passing',
          mergeableObserved: 'conflicting',
          reviewDecision: 'approved',
        });
        fetchGitHubPullRequestsMock.mockResolvedValue({
          kind: 'ok',
          pullRequests: [],
        });
        const prPath = sessionService.getPrSessionPathForArchiveState(
          SESSION_A,
          'active',
        );
        const result = await refreshWorkspaceSessionPrStates(
          runtime,
          undefined,
          {
            prWatch: { watchDir, locks: new PathMutexRegistry(), allowedHosts },
            now: () => Date.parse('2026-11-10T00:00:00.000Z'),
          },
        );
        expect(result.updated).toBe(1);
        expect((await readSessionPrs(prPath))?.[0]?.activity).toEqual({
          observedAt: '2026-11-09T00:00:00.000Z',
          headSha: 'c'.repeat(40),
          checks: 'passing',
          mergeable: 'conflicting',
          reviewDecision: 'approved',
        });
      });
    });

    it('projects isDraft, mergeStateStatus, and unresolvedReviewThreads from watch state', async () => {
      await seedBinding();
      await withWatchDir(async (watchDir) => {
        await writePrWatchState(watchDir, identity42, {
          pr: identity42,
          state: 'open',
          observedAt: '2026-11-09T00:00:00.000Z',
          detailObservedAt: '2026-11-09T00:00:00.000Z',
          commentsObservedAt: '2026-11-09T00:00:00.000Z',
          headSha: 'd'.repeat(40),
          isDraft: true,
          checks: 'passing',
          mergeableObserved: 'mergeable',
          mergeStateStatus: 'draft',
          unresolvedReviewThreads: 3,
          unresolvedReviewThreadsTruncated: true,
        });
        fetchGitHubPullRequestsMock.mockResolvedValue({
          kind: 'ok',
          pullRequests: [],
        });
        const prPath = sessionService.getPrSessionPathForArchiveState(
          SESSION_A,
          'active',
        );
        const result = await refreshWorkspaceSessionPrStates(
          runtime,
          undefined,
          {
            prWatch: { watchDir, locks: new PathMutexRegistry(), allowedHosts },
            now: () => Date.parse('2026-11-10T00:00:00.000Z'),
          },
        );
        expect(result.updated).toBe(1);
        expect((await readSessionPrs(prPath))?.[0]?.activity).toEqual({
          observedAt: '2026-11-09T00:00:00.000Z',
          commentsObservedAt: '2026-11-09T00:00:00.000Z',
          headSha: 'd'.repeat(40),
          isDraft: true,
          checks: 'passing',
          mergeable: 'mergeable',
          mergeStateStatus: 'draft',
          unresolvedReviewThreads: 3,
          unresolvedReviewThreadsTruncated: true,
        });
      });
    });

    it('propagates merged watch state without attaching watch activity for unlisted PRs (R1-3 / R2-10)', async () => {
      await seedBinding();
      const prPath = sessionService.getPrSessionPathForArchiveState(
        SESSION_A,
        'active',
      );
      await withWatchDir(async (watchDir) => {
        await writePrWatchState(watchDir, identity42, {
          pr: identity42,
          state: 'merged',
          observedAt: '2026-11-09T00:00:00.000Z',
          detailObservedAt: '2026-11-09T00:00:00.000Z',
          headSha: 'c'.repeat(40),
          checks: 'failing',
          failingChecks: ['CI / unit'],
          mergeableObserved: 'conflicting',
        });
        fetchGitHubPullRequestsMock.mockResolvedValue({
          kind: 'ok',
          pullRequests: [],
        });
        const result = await refreshWorkspaceSessionPrStates(
          runtime,
          undefined,
          {
            prWatch: { watchDir, locks: new PathMutexRegistry(), allowedHosts },
            now: () => Date.parse('2026-11-10T00:00:00.000Z'),
          },
        );
        expect(result.updated).toBe(1);
        const saved = (await readSessionPrs(prPath))?.[0];
        expect(saved?.state).toBe('merged');
        expect(saved?.activity).toBeUndefined();
      });
    });

    it('propagates reopened open state and activity back into a closed unlisted binding (R1-3)', async () => {
      const foreignUrl = 'https://github.com/other/fork/pull/42';
      const foreignIdentity = {
        host: 'github.com',
        repo: 'other/fork',
        number: 42,
      };
      const prPath = sessionService.getPrSessionPathForArchiveState(
        SESSION_A,
        'active',
      );
      await upsertSessionPr(prPath, {
        number: 42,
        url: foreignUrl,
        state: 'closed',
      });
      await withWatchDir(async (watchDir) => {
        await writePrWatchState(watchDir, foreignIdentity, {
          pr: foreignIdentity,
          state: 'open',
          observedAt: '2026-11-10T00:00:00.000Z',
          detailObservedAt: '2026-11-10T00:00:00.000Z',
          headSha: 'e'.repeat(40),
          checks: 'failing',
          failingChecks: ['CI / reopened'],
        });
        fetchGitHubPullRequestsMock.mockResolvedValue({
          kind: 'ok',
          pullRequests: [],
        });
        const result = await refreshWorkspaceSessionPrStates(
          runtime,
          undefined,
          {
            prWatch: { watchDir, locks: new PathMutexRegistry(), allowedHosts },
            now: () => Date.parse('2026-11-10T00:05:00.000Z'),
          },
        );
        expect(result.updated).toBe(1);
        const saved = (await readSessionPrs(prPath))?.[0];
        expect(saved?.state).toBe('open');
        expect(saved?.activity?.checks).toBe('failing');
        expect(saved?.activity?.failingChecks).toEqual(['CI / reopened']);
      });
    });

    it('does not attach frozen watch activity when a lagging listing still reports open (activityFromWatchState gate)', async () => {
      await seedBinding();
      const prPath = sessionService.getPrSessionPathForArchiveState(
        SESSION_A,
        'active',
      );
      await withWatchDir(async (watchDir) => {
        await writePrWatchState(watchDir, identity42, {
          pr: identity42,
          state: 'merged',
          observedAt: '2026-11-09T00:00:00.000Z',
          detailObservedAt: '2026-11-09T00:00:00.000Z',
          headSha: 'c'.repeat(40),
          checks: 'failing',
          failingChecks: ['CI / stale'],
        });
        // Another host/owner holds the watch dir so recordListingState skips
        // overwriting the merged watch snapshot while watchProjectionForBinding
        // still reads it against the lagging `open` listing.
        await fsp.writeFile(
          path.join(watchDir, 'owner.pid'),
          JSON.stringify({
            pid: process.pid,
            procStart: 'other-boot:0',
            startedAt: '2026-11-09T00:00:00.000Z',
          }),
        );
        fetchGitHubPullRequestsMock.mockResolvedValue({
          kind: 'ok',
          pullRequests: [pr(42, 'open')],
        });
        await refreshWorkspaceSessionPrStates(runtime, undefined, {
          prWatch: { watchDir, locks: new PathMutexRegistry(), allowedHosts },
          now: () => Date.parse('2026-11-10T00:00:00.000Z'),
        });
        const saved = (await readSessionPrs(prPath))?.[0];
        expect(saved?.activity).toBeUndefined();
      });
    });

    it('keeps same-numbered workspace and foreign PRs isolated while projecting foreign watch activity (R1-1 / R2-17)', async () => {
      const foreignUrl = 'https://github.com/other/fork/pull/42';
      const foreignIdentity = {
        host: 'github.com',
        repo: 'other/fork',
        number: 42,
      };
      const prPathA = sessionService.getPrSessionPathForArchiveState(
        SESSION_A,
        'active',
      );
      const prPathB = sessionService.getPrSessionPathForArchiveState(
        SESSION_B,
        'active',
      );
      const localUrl = pr(42, 'open').url;
      await upsertSessionPr(prPathA, {
        number: 42,
        url: localUrl,
        state: 'open',
      });
      await upsertSessionPr(prPathB, {
        number: 42,
        url: foreignUrl,
        state: 'open',
      });
      await withWatchDir(async (watchDir) => {
        await writePrWatchState(watchDir, foreignIdentity, {
          pr: foreignIdentity,
          state: 'open',
          observedAt: '2026-11-09T00:00:00.000Z',
          detailObservedAt: '2026-11-09T00:00:00.000Z',
          headSha: 'd'.repeat(40),
          checks: 'failing',
          failingChecks: ['CI / foreign'],
        });
        // Workspace repo's own PR #42 is merged (SESSION_A), while SESSION_B bound other/fork#42 (open).
        fetchGitHubPullRequestsMock.mockResolvedValue({
          kind: 'ok',
          pullRequests: [pr(42, 'merged')],
        });
        await refreshWorkspaceSessionPrStates(runtime, undefined, {
          prWatch: { watchDir, locks: new PathMutexRegistry(), allowedHosts },
          now: () => Date.parse('2026-11-10T00:00:00.000Z'),
        });
        const localSaved = (await readSessionPrs(prPathA))?.[0];
        const foreignSaved = (await readSessionPrs(prPathB))?.[0];
        expect(localSaved?.url).toBe(localUrl);
        expect(localSaved?.state).toBe('merged');
        expect(foreignSaved?.url).toBe(foreignUrl);
        expect(foreignSaved?.state).toBe('open');
        expect(foreignSaved?.activity?.checks).toBe('failing');
        expect(foreignSaved?.activity?.failingChecks).toEqual(['CI / foreign']);
      });
    });

    it('preserves an existing watch file rather than replacing it', async () => {
      await seedBinding();
      const watchDir = await fsp.mkdtemp(
        path.join(os.tmpdir(), 'pr-watch-listing-'),
      );
      await writePrWatchState(watchDir, identity42, {
        pr: identity42,
        state: 'open',
        headSha: 'b'.repeat(40),
        delivered: ['ci_failure@old'],
        pending: [
          {
            type: 'ci_failure',
            key: 'ci_failure@queued',
            summary: 'CI failed',
            detectedAt: '2026-11-09T00:00:00.000Z',
          },
        ],
      });
      fetchGitHubPullRequestsMock.mockResolvedValue({
        kind: 'ok',
        pullRequests: [pr(42, 'closed')],
      });
      try {
        await refreshWorkspaceSessionPrStates(runtime, undefined, {
          prWatch: { watchDir, locks: new PathMutexRegistry(), allowedHosts },
        });
        const after = await readPrWatchState(watchDir, identity42);
        expect(after.kind).toBe('state');
        if (after.kind !== 'state') throw new Error('unreachable');
        expect(after.state.state).toBe('closed');
        // The listing observes state only; the view's own fields survive.
        expect(after.state.headSha).toBe('b'.repeat(40));
        expect(after.state.delivered).toEqual(['ci_failure@old']);
        // The undelivered queue survives, and the closure the listing just
        // observed is appended to it — the listing is an observer, so it must
        // fire the state_change the now-skipped view would have fired.
        expect(after.state.pending).toEqual([
          {
            type: 'ci_failure',
            key: 'ci_failure@queued',
            summary: 'CI failed',
            detectedAt: '2026-11-09T00:00:00.000Z',
          },
          expect.objectContaining({
            type: 'state_change',
            summary: 'PR closed',
          }),
        ]);
      } finally {
        await removeTempTree(watchDir);
      }
    });

    it('writes nothing while another daemon holds the owner record', async () => {
      await seedBinding();
      const watchDir = await fsp.mkdtemp(
        path.join(os.tmpdir(), 'pr-watch-listing-'),
      );
      // A record this machine cannot verify — a foreign PID namespace — blocks
      // the claim outright. A foreign pid alone would not: the claim only
      // treats a record as live when its process token matches, so a stale
      // pid with our own token is swept rather than honoured.
      const record = buildPrWatchOwnerRecord();
      await fsp.writeFile(
        prWatchOwnerPath(watchDir),
        JSON.stringify({ ...record, pidNs: (record.pidNs ?? 0) + 1 }),
        'utf8',
      );
      fetchGitHubPullRequestsMock.mockResolvedValue({
        kind: 'ok',
        pullRequests: [pr(42, 'closed')],
      });
      try {
        const result = await refreshWorkspaceSessionPrStates(
          runtime,
          undefined,
          {
            prWatch: { watchDir, locks: new PathMutexRegistry(), allowedHosts },
          },
        );
        // The keys are still reported: they describe what the listing saw,
        // not what this daemon was allowed to write.
        expect(result.listedKeys).toEqual(new Set(['github.com/o/r#42']));
        expect((await readPrWatchState(watchDir, identity42)).kind).toBe(
          'absent',
        );
      } finally {
        await removeTempTree(watchDir);
      }
    });

    it('takes the per-PR lock before writing', async () => {
      await seedBinding();
      const watchDir = await fsp.mkdtemp(
        path.join(os.tmpdir(), 'pr-watch-listing-lock-'),
      );
      const locks = new PathMutexRegistry();
      let openGate: () => void = () => {};
      const gate = new Promise<void>((resolve) => {
        openGate = resolve;
      });
      let holding = false;
      // Hold the lock the observation takes — the watch file path, not the
      // logical key. Holding the key would let a write that locks the key
      // proceed and this case would pass while serializing with nothing.
      const held = locks.runExclusive(
        prWatchFilePath(watchDir, identity42),
        async () => {
          holding = true;
          await gate;
        },
      );
      // Wait on the condition, not on a turn budget: the refresh does real
      // filesystem work before it reaches the lock, so any fixed number of
      // event-loop turns is a machine-speed verdict. A bare promise wait would
      // hang instead of reddening when the lock is never taken at all.
      await vi.waitFor(() => expect(holding).toBe(true), { timeout: 15_000 });
      fetchGitHubPullRequestsMock.mockResolvedValue({
        kind: 'ok',
        pullRequests: [pr(42, 'closed')],
      });
      let pending: Promise<unknown> | undefined;
      try {
        // Record the lock attempt itself, so the assertion is about a lock that
        // was actually taken rather than one that has not been reached yet.
        const attempts: string[] = [];
        const real = locks.runExclusive.bind(locks);
        locks.runExclusive = <T>(
          key: string,
          fn: () => Promise<T>,
          signal?: AbortSignal,
        ): Promise<T> => {
          attempts.push(key);
          return real(key, fn, signal);
        };
        pending = refreshWorkspaceSessionPrStates(runtime, undefined, {
          prWatch: { watchDir, locks, allowedHosts },
        });
        await vi.waitFor(() => expect(attempts).toHaveLength(1), {
          timeout: 15_000,
        });
        // The identity is the watch file path, not the logical key.
        expect(attempts).toEqual([prWatchFilePath(watchDir, identity42)]);
        // The lock is held by someone else, so the write must still be waiting.
        expect((await readPrWatchState(watchDir, identity42)).kind).toBe(
          'absent',
        );
        openGate();
        await held;
        await pending;
        expect((await readPrWatchState(watchDir, identity42)).kind).toBe(
          'state',
        );
      } finally {
        openGate();
        await held;
        // Settle the refresh before removing the tree: otherwise it writes into
        // a fixture that is already being torn down and removeTempTree throws
        // ENOTEMPTY, masking whatever the case actually asserted.
        await pending?.catch(() => {});
        await removeTempTree(watchDir);
      }
    });

    it('logs and re-initialises an invalid watch file', async () => {
      await seedBinding();
      const watchDir = await fsp.mkdtemp(
        path.join(os.tmpdir(), 'pr-watch-listing-invalid-'),
      );
      await fsp.writeFile(
        prWatchFilePath(watchDir, identity42),
        'not json at all',
        'utf8',
      );
      const logged: string[] = [];
      fetchGitHubPullRequestsMock.mockResolvedValue({
        kind: 'ok',
        pullRequests: [pr(42, 'closed')],
      });
      try {
        await refreshWorkspaceSessionPrStates(runtime, undefined, {
          prWatch: {
            watchDir,
            locks: new PathMutexRegistry(),
            allowedHosts,
            log: (m) => logged.push(m),
          },
        });
        const after = await readPrWatchState(watchDir, identity42);
        expect(after.kind).toBe('state');
        if (after.kind !== 'state') throw new Error('unreachable');
        expect(after.state.state).toBe('closed');
        // A lost baseline must not be silent on this path either.
        expect(logged.some((m) => m.includes('invalid watch file'))).toBe(true);
      } finally {
        await removeTempTree(watchDir);
      }
    });

    it('does not create a watch file for a listed PR with no binding', async () => {
      await seedBinding(42);
      const watchDir = await fsp.mkdtemp(
        path.join(os.tmpdir(), 'pr-watch-listing-unbound-'),
      );
      fetchGitHubPullRequestsMock.mockResolvedValue({
        kind: 'ok',
        pullRequests: [pr(42, 'closed'), pr(43, 'closed')],
      });
      try {
        const result = await refreshWorkspaceSessionPrStates(
          runtime,
          undefined,
          {
            prWatch: { watchDir, locks: new PathMutexRegistry(), allowedHosts },
          },
        );
        // The key is still reported — it describes what the listing covered.
        expect(result.listedKeys).toEqual(
          new Set(['github.com/o/r#42', 'github.com/o/r#43']),
        );
        expect((await readPrWatchState(watchDir, identity42)).kind).toBe(
          'state',
        );
        // But the unbound one gets no file: the drain deletes unbound files on
        // a complete scan, so writing it would churn every tick.
        expect(
          (await readPrWatchState(watchDir, { ...identity42, number: 43 }))
            .kind,
        ).toBe('absent');
      } finally {
        await removeTempTree(watchDir);
      }
    });

    it('does not create a watch file for a PR bound only to an archived session', async () => {
      await seedBinding(42);
      await seedArchivedSession(SESSION_B);
      await upsertSessionPr(
        sessionService.getPrSessionPathForArchiveState(SESSION_B, 'archived'),
        {
          number: 43,
          url: 'https://github.com/o/r/pull/43',
          state: 'open',
        },
      );
      const watchDir = await fsp.mkdtemp(
        path.join(os.tmpdir(), 'pr-watch-listing-archived-'),
      );
      fetchGitHubPullRequestsMock.mockResolvedValue({
        kind: 'ok',
        pullRequests: [pr(42, 'closed'), pr(43, 'closed')],
      });
      try {
        const result = await refreshWorkspaceSessionPrStates(
          runtime,
          undefined,
          {
            prWatch: { watchDir, locks: new PathMutexRegistry(), allowedHosts },
          },
        );
        expect(result.listedKeys).toEqual(
          new Set(['github.com/o/r#42', 'github.com/o/r#43']),
        );
        expect((await readPrWatchState(watchDir, identity42)).kind).toBe(
          'state',
        );
        // The binder scan the observation and drain share excludes archived
        // sessions, so this PR is unbound to them despite having a sidecar.
        expect(
          (await readPrWatchState(watchDir, { ...identity42, number: 43 }))
            .kind,
        ).toBe('absent');
      } finally {
        await removeTempTree(watchDir);
      }
    });

    it('fires the state_change the skipped view would have fired', async () => {
      await seedBinding();
      await withWatchDir(async (watchDir) => {
        await writePrWatchState(watchDir, identity42, {
          pr: identity42,
          state: 'open',
          headSha: 'c'.repeat(40),
          checks: 'passing',
        });
        fetchGitHubPullRequestsMock.mockResolvedValue({
          kind: 'ok',
          pullRequests: [pr(42, 'merged')],
        });
        await refreshWorkspaceSessionPrStates(runtime, undefined, {
          prWatch: {
            watchDir,
            locks: new PathMutexRegistry(),
            allowedHosts,
          },
          now: () => Date.parse('2026-11-10T00:00:00.000Z'),
        });
        const after = await readPrWatchState(watchDir, identity42);
        expect(after.kind).toBe('state');
        if (after.kind !== 'state') throw new Error('unreachable');
        expect(after.state.state).toBe('merged');
        // The view is the only other producer of transitions and the write
        // above makes the observation skip it, so without this entry the merge
        // would never be delivered.
        expect(after.state.pending).toEqual([
          {
            type: 'state_change',
            key: expect.stringContaining('state_change'),
            summary: 'PR merged',
            detectedAt: '2026-11-10T00:00:00.000Z',
          },
        ]);
      });
    });

    it('records no state_change the operator did not subscribe', async () => {
      // The mirror of the case above, and the only witness that the filter
      // reaches the SECOND producer. The listing write is a producer in its
      // own right: a filter applied at the view path alone would still queue
      // this state_change and deliver it to an operator who subscribed only
      // head_change. The state write itself is not filtered — only the
      // transition it implies.
      await seedBinding();
      await withWatchDir(async (watchDir) => {
        await writePrWatchState(watchDir, identity42, {
          pr: identity42,
          state: 'open',
          headSha: 'c'.repeat(40),
          checks: 'passing',
        });
        fetchGitHubPullRequestsMock.mockResolvedValue({
          kind: 'ok',
          pullRequests: [pr(42, 'merged')],
        });
        await refreshWorkspaceSessionPrStates(runtime, undefined, {
          prWatch: {
            watchDir,
            locks: new PathMutexRegistry(),
            allowedHosts,
            events: new Set(['head_change']),
          },
          now: () => Date.parse('2026-11-10T00:00:00.000Z'),
        });
        const after = await readPrWatchState(watchDir, identity42);
        expect(after.kind).toBe('state');
        if (after.kind !== 'state') throw new Error('unreachable');
        expect(after.state.state).toBe('merged');
        expect(after.state.pending).toBeUndefined();
      });
    });

    it('prefers the per-host subscription over the global set', async () => {
      // The alias path passes no global set; the listing must use the same
      // per-host one as the observation, or the second producer would queue a
      // transition the first one filtered.
      await seedBinding();
      await withWatchDir(async (watchDir) => {
        await writePrWatchState(watchDir, identity42, {
          pr: identity42,
          state: 'open',
          headSha: 'c'.repeat(40),
          checks: 'passing',
        });
        fetchGitHubPullRequestsMock.mockResolvedValue({
          kind: 'ok',
          pullRequests: [pr(42, 'merged')],
        });
        await refreshWorkspaceSessionPrStates(runtime, undefined, {
          prWatch: {
            watchDir,
            locks: new PathMutexRegistry(),
            allowedHosts,
            events: new Set(['state_change']),
            eventsForHost: () => new Set(['head_change']),
          },
          now: () => Date.parse('2026-11-10T00:00:00.000Z'),
        });
        const after = await readPrWatchState(watchDir, identity42);
        expect(after.kind).toBe('state');
        if (after.kind !== 'state') throw new Error('unreachable');
        expect(after.state.state).toBe('merged');
        expect(after.state.pending).toBeUndefined();
      });
    });

    it('writes a UI baseline without recording an unsubscribed transition', async () => {
      await seedBinding();
      await withWatchDir(async (watchDir) => {
        // Seed a baselined open watch file with headSha so an accidental
        // subscription would actually emit a state_change into `pending`.
        await writePrWatchState(watchDir, identity42, {
          pr: identity42,
          observedAt: '2026-11-09T00:00:00.000Z',
          state: 'open',
          headSha: 'a'.repeat(40),
          checks: 'passing',
        });
        fetchGitHubPullRequestsMock.mockResolvedValue({
          kind: 'ok',
          pullRequests: [pr(42, 'merged')],
        });
        await refreshWorkspaceSessionPrStates(runtime, undefined, {
          prWatch: {
            watchDir,
            locks: new PathMutexRegistry(),
            allowedHosts,
            eventsForHost: () => new Set(),
          },
          now: () => Date.parse('2026-11-10T00:00:00.000Z'),
        });
        const stored = await readPrWatchState(watchDir, identity42);
        expect(stored.kind).toBe('state');
        if (stored.kind === 'state') {
          expect(stored.state.state).toBe('merged');
          expect(stored.state.pending).toBeUndefined();
        }
      });
    });

    it('does not project activity from a legacy watch file lacking detailObservedAt', async () => {
      await seedBinding();
      const prPath = sessionService.getPrSessionPathForArchiveState(
        SESSION_A,
        'active',
      );
      await withWatchDir(async (watchDir) => {
        await writePrWatchState(watchDir, identity42, {
          pr: identity42,
          observedAt: '2026-11-09T00:00:00.000Z',
          state: 'open',
          headSha: 'a'.repeat(40),
          checks: 'failing',
        });
        fetchGitHubPullRequestsMock.mockResolvedValue({
          kind: 'ok',
          pullRequests: [pr(42, 'open')],
        });
        await refreshWorkspaceSessionPrStates(runtime, undefined, {
          prWatch: {
            watchDir,
            locks: new PathMutexRegistry(),
            allowedHosts,
          },
          now: () => Date.parse('2026-11-10T00:00:00.000Z'),
        });
        const saved = await readSessionPrs(prPath);
        expect(saved?.[0]?.activity).toBeUndefined();
      });
    });

    it('never projects a watch snapshot older than the sidecar activity (R7-1)', async () => {
      await seedBinding();
      const prPath = sessionService.getPrSessionPathForArchiveState(
        SESSION_A,
        'active',
      );
      // The sidecar already holds a newer detail snapshot than the watch file
      // this daemon is about to read (the shape a watch-dir switch produces).
      await updateSessionPrStates(
        prPath,
        new Map([
          [
            42,
            {
              url: 'https://github.com/o/r/pull/42',
              state: 'open' as const,
              activity: {
                observedAt: '2026-11-12T00:00:00.000Z',
                headSha: 'b'.repeat(40),
                checks: 'passing' as const,
                latestComment: {
                  id: 'IC_newer',
                  createdAt: '2026-11-11T00:00:00Z',
                  author: 'alice',
                },
              },
            },
          ],
        ]),
      );
      await withWatchDir(async (watchDir) => {
        await writePrWatchState(watchDir, identity42, {
          pr: identity42,
          observedAt: '2026-11-10T00:00:00.000Z',
          detailObservedAt: '2026-11-10T00:00:00.000Z',
          state: 'open',
          headSha: 'a'.repeat(40),
          checks: 'failing',
          latestComment: {
            id: 'IC_older',
            createdAt: '2026-11-09T00:00:00Z',
            author: 'bob',
          },
        });
        fetchGitHubPullRequestsMock.mockResolvedValue({
          kind: 'ok',
          pullRequests: [pr(42, 'open')],
        });
        await refreshWorkspaceSessionPrStates(runtime, undefined, {
          prWatch: {
            watchDir,
            locks: new PathMutexRegistry(),
            allowedHosts,
          },
          now: () => Date.parse('2026-11-13T00:00:00.000Z'),
        });
        const saved = await readSessionPrs(prPath);
        expect(saved?.[0]?.activity?.observedAt).toBe(
          '2026-11-12T00:00:00.000Z',
        );
        expect(saved?.[0]?.activity?.headSha).toBe('b'.repeat(40));
        expect(saved?.[0]?.activity?.latestComment?.id).toBe('IC_newer');

        // Contrastive arm: a newer watch snapshot IS projected.
        await writePrWatchState(watchDir, identity42, {
          pr: identity42,
          observedAt: '2026-11-14T00:00:00.000Z',
          detailObservedAt: '2026-11-14T00:00:00.000Z',
          state: 'open',
          headSha: 'c'.repeat(40),
          checks: 'passing',
        });
        await refreshWorkspaceSessionPrStates(runtime, undefined, {
          prWatch: {
            watchDir,
            locks: new PathMutexRegistry(),
            allowedHosts,
          },
          now: () => Date.parse('2026-11-14T00:00:00.000Z'),
        });
        const advanced = await readSessionPrs(prPath);
        expect(advanced?.[0]?.activity?.observedAt).toBe(
          '2026-11-14T00:00:00.000Z',
        );
        expect(advanced?.[0]?.activity?.headSha).toBe('c'.repeat(40));
      });
    });

    it('initialises silently when the watch file has no head baseline', async () => {
      await seedBinding();
      await withWatchDir(async (watchDir) => {
        // A slim file: state and observedAt only, exactly what a previous
        // listing write leaves. The view path initialises silently on it too.
        await writePrWatchState(watchDir, identity42, {
          pr: identity42,
          state: 'open',
          observedAt: '2026-11-09T00:00:00.000Z',
        });
        fetchGitHubPullRequestsMock.mockResolvedValue({
          kind: 'ok',
          pullRequests: [pr(42, 'closed')],
        });
        await refreshWorkspaceSessionPrStates(runtime, undefined, {
          prWatch: {
            watchDir,
            locks: new PathMutexRegistry(),
            allowedHosts,
          },
        });
        const after = await readPrWatchState(watchDir, identity42);
        expect(after.kind).toBe('state');
        if (after.kind !== 'state') throw new Error('unreachable');
        expect(after.state.state).toBe('closed');
        expect(after.state.pending).toBeUndefined();
      });
    });

    it('does not fire again for a PR already recorded as closed', async () => {
      await seedBinding();
      await withWatchDir(async (watchDir) => {
        await writePrWatchState(watchDir, identity42, {
          pr: identity42,
          state: 'closed',
          headSha: 'c'.repeat(40),
          checks: 'passing',
        });
        fetchGitHubPullRequestsMock.mockResolvedValue({
          kind: 'ok',
          pullRequests: [pr(42, 'closed')],
        });
        await refreshWorkspaceSessionPrStates(runtime, undefined, {
          prWatch: {
            watchDir,
            locks: new PathMutexRegistry(),
            allowedHosts,
          },
        });
        const after = await readPrWatchState(watchDir, identity42);
        expect(after.kind).toBe('state');
        if (after.kind !== 'state') throw new Error('unreachable');
        expect(after.state.pending).toBeUndefined();
      });
    });

    it('does not write for a PR bound only to a hidden-catalog session', async () => {
      await seedHiddenCatalogSession(SESSION_B);
      await upsertSessionPr(
        sessionService.getPrSessionPathForArchiveState(SESSION_B, 'active'),
        {
          number: 47,
          url: 'https://github.com/o/r/pull/47',
          state: 'open',
        },
      );
      await withWatchDir(async (watchDir) => {
        fetchGitHubPullRequestsMock.mockResolvedValue({
          kind: 'ok',
          pullRequests: [pr(47, 'closed')],
        });
        const result = await refreshWorkspaceSessionPrStates(
          runtime,
          undefined,
          {
            prWatch: {
              watchDir,
              locks: new PathMutexRegistry(),
              allowedHosts,
            },
          },
        );
        expect(result.listedKeys).toEqual(new Set(['github.com/o/r#47']));
        // The shared scan drops hidden-catalog sessions, so the drain would
        // delete this file on every complete scan.
        expect(
          (await readPrWatchState(watchDir, { ...identity42, number: 47 }))
            .kind,
        ).toBe('absent');
      });
    });

    it('does not write for a host outside the allowed set', async () => {
      await seedBinding();
      await withWatchDir(async (watchDir) => {
        fetchGitHubPullRequestsMock.mockResolvedValue({
          kind: 'ok',
          pullRequests: [pr(42, 'closed')],
        });
        const result = await refreshWorkspaceSessionPrStates(
          runtime,
          undefined,
          {
            prWatch: {
              watchDir,
              locks: new PathMutexRegistry(),
              allowedHosts: new Set(['github.example.com']),
            },
          },
        );
        // The key is still reported; only the write is gated. The drain
        // delivers pending with no host check, so writing here would deliver
        // an event for a host the observation refuses to view.
        expect(result.listedKeys).toEqual(new Set(['github.com/o/r#42']));
        expect((await readPrWatchState(watchDir, identity42)).kind).toBe(
          'absent',
        );
      });
    });

    it.skipIf(!arePermissionBitsEnforced())(
      'does not overwrite a watch file it could not read',
      async () => {
        await seedBinding();
        await withWatchDir(async (watchDir) => {
          const filePath = prWatchFilePath(watchDir, identity42);
          await fsp.writeFile(filePath, '{"pr":{}}', 'utf8');
          await fsp.chmod(filePath, 0o000);
          fetchGitHubPullRequestsMock.mockResolvedValue({
            kind: 'ok',
            pullRequests: [pr(42, 'closed')],
          });
          try {
            await refreshWorkspaceSessionPrStates(runtime, undefined, {
              prWatch: {
                watchDir,
                locks: new PathMutexRegistry(),
                allowedHosts,
              },
            });
            // Still unreadable: the write goes through temp-file-and-rename,
            // which succeeds over an unreadable target, so without the
            // fail-closed return this file would have been replaced.
            expect((await readPrWatchState(watchDir, identity42)).kind).toBe(
              'error',
            );
          } finally {
            await fsp.chmod(filePath, 0o600);
          }
        });
      },
    );

    it('logs when the listing write evicts an undelivered transition', async () => {
      await seedBinding();
      await withWatchDir(async (watchDir) => {
        const full = Array.from({ length: PR_WATCH_PENDING_CAP }, (_, i) => ({
          type: 'ci_failure' as const,
          key: `ci_failure@queued-${i}`,
          summary: 'CI failed',
          detectedAt: '2026-11-09T00:00:00.000Z',
        }));
        await writePrWatchState(watchDir, identity42, {
          pr: identity42,
          state: 'open',
          headSha: 'c'.repeat(40),
          checks: 'passing',
          pending: full,
        });
        const logged: string[] = [];
        fetchGitHubPullRequestsMock.mockResolvedValue({
          kind: 'ok',
          pullRequests: [pr(42, 'closed')],
        });
        await refreshWorkspaceSessionPrStates(runtime, undefined, {
          prWatch: {
            watchDir,
            locks: new PathMutexRegistry(),
            allowedHosts,
            log: (m) => logged.push(m),
          },
        });
        const after = await readPrWatchState(watchDir, identity42);
        expect(after.kind).toBe('state');
        if (after.kind !== 'state') throw new Error('unreachable');
        expect(after.state.pending).toHaveLength(PR_WATCH_PENDING_CAP);
        // The oldest entry was evicted, so the diagnostic must say so — the
        // view path logs the same overflow.
        expect(after.state.pending?.[0]?.key).toBe('ci_failure@queued-1');
        expect(logged.some((m) => m.includes('pending overflow'))).toBe(true);
      });
    });

    it('leaves the result shape untouched without the watch seam', async () => {
      await seedBinding();
      fetchGitHubPullRequestsMock.mockResolvedValue({
        kind: 'ok',
        pullRequests: [pr(42, 'closed')],
      });
      const result = await refreshWorkspaceSessionPrStates(runtime);
      expect(result).toEqual({ scanned: 1, updated: 1 });
      expect('listedKeys' in result).toBe(false);
    });
  });

  it('refreshes a workspace that resolves no repository from its bindings own urls', async () => {
    // An ops or docs directory is not a checkout: gh answers "no git remotes
    // found" and every binding would stay frozen at its bind-time state.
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
    fetchGitHubPullRequestsMock
      .mockResolvedValueOnce({
        kind: 'failed',
        message: 'no git remotes found',
        gitRoot: workspaceCwd,
      })
      .mockResolvedValueOnce({ kind: 'ok', pullRequests: [pr(42, 'merged')] });

    expect(await refreshWorkspaceSessionPrStates(runtime)).toEqual({
      scanned: 1,
      updated: 1,
      fallbackRepoConsumed: 1,
      fallbackRepo: 'github.com/o/r',
      fallbackRepoOk: [
        { selector: 'github.com/o/r', leg: 'list' },
        { selector: 'github.com/o/r', leg: 'issues' },
      ],
    });
    expect((await readSessionPrs(prPath))?.[0]?.state).toBe('merged');
    expect(fetchGitHubPullRequestsMock).toHaveBeenNthCalledWith(
      2,
      workspaceCwd,
      { GH_TOKEN: 'x' },
      { state: 'all', limit: 500, slim: true, repo: 'github.com/o/r' },
    );
  });

  it('derives the repository for every structural resolution failure', async () => {
    await seedSession(SESSION_A);
    const prPath = sessionService.getPrSessionPathForArchiveState(
      SESSION_A,
      'active',
    );
    const failures: Array<Awaited<ReturnType<typeof fetchGitHubPullRequests>>> =
      [
        { kind: 'not_a_repo' },
        {
          kind: 'failed',
          message: 'no git remotes found',
          gitRoot: workspaceCwd,
        },
        {
          kind: 'failed',
          message:
            'none of the git remotes configured for this repository point to a known GitHub host',
          gitRoot: workspaceCwd,
        },
      ];
    for (const failure of failures) {
      await upsertSessionPr(prPath, {
        number: 42,
        url: 'https://github.com/o/r/pull/42',
        state: 'open',
      });
      fetchGitHubPullRequestsMock.mockClear();
      fetchGitHubPullRequestsMock
        .mockResolvedValueOnce(failure)
        .mockResolvedValueOnce({
          kind: 'ok',
          pullRequests: [pr(42, 'merged')],
        });

      const result = await refreshWorkspaceSessionPrStates(runtime);

      expect(result.fallbackRepoConsumed).toBe(1);
      expect(fetchGitHubPullRequestsMock).toHaveBeenCalledTimes(2);
      expect(fetchGitHubPullRequestsMock.mock.calls[1]?.[2]).toEqual({
        state: 'all',
        limit: 500,
        slim: true,
        repo: 'github.com/o/r',
      });
      expect((await readSessionPrs(prPath))?.[0]?.state).toBe('merged');
    }
  });

  it('never derives a repository from a transient list failure', async () => {
    // A timeout or a platform hiccup must keep the last snapshot and retry
    // the workspace's own repository, not redirect the query elsewhere.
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
      kind: 'failed',
      message: 'HTTP 502: Bad Gateway',
      gitRoot: workspaceCwd,
    });

    const result = await refreshWorkspaceSessionPrStates(runtime);

    expect(fetchGitHubPullRequestsMock).toHaveBeenCalledTimes(1);
    expect(result.fallbackRepoConsumed).toBeUndefined();
    expect(result.repoUnresolved).toBeUndefined();
    expect((await readSessionPrs(prPath))?.[0]?.state).toBe('open');
  });

  it('rotates the fallback repository across the repositories the bindings name', async () => {
    await seedSession(SESSION_A);
    await seedSession(SESSION_B);
    await upsertSessionPr(
      sessionService.getPrSessionPathForArchiveState(SESSION_A, 'active'),
      { number: 42, url: 'https://github.com/a/one/pull/42', state: 'open' },
    );
    await upsertSessionPr(
      sessionService.getPrSessionPathForArchiveState(SESSION_B, 'active'),
      { number: 43, url: 'https://github.com/b/two/pull/43', state: 'open' },
    );
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'failed',
      message: 'no git remotes found',
      gitRoot: workspaceCwd,
    });

    // Sorted window: a/one then b/two. One repository per sweep, and the
    // offset the timer carries reaches the second instead of starving it.
    for (const [repoSweepStart, repo] of [
      [0, 'github.com/a/one'],
      [1, 'github.com/b/two'],
      [2, 'github.com/a/one'],
    ] as const) {
      fetchGitHubPullRequestsMock.mockClear();
      const result = await refreshWorkspaceSessionPrStates(runtime, undefined, {
        repoSweepStart,
      });
      expect(result.fallbackRepoConsumed).toBe(1);
      expect(fetchGitHubPullRequestsMock).toHaveBeenCalledTimes(2);
      expect(fetchGitHubPullRequestsMock.mock.calls[1]?.[2]).toEqual({
        state: 'all',
        limit: 500,
        slim: true,
        repo,
      });
    }
  });

  it('derives the repository for the issue lookup when no list query ran', async () => {
    await seedSession(SESSION_A);
    const prPath = sessionService.getPrSessionPathForArchiveState(
      SESSION_A,
      'active',
    );
    await upsertSessionPr(prPath, {
      number: 42,
      url: 'https://github.com/o/r/pull/42',
      state: 'merged',
    });
    fetchGitHubPullRequestIssuesMock
      .mockResolvedValueOnce({ kind: 'repo_unresolved' })
      .mockResolvedValueOnce(prIssues([[42, [closingIssue(7)]]]));

    const result = await refreshWorkspaceSessionPrStates(runtime);

    expect(result.fallbackRepoConsumed).toBe(1);
    expect(fetchGitHubPullRequestsMock).not.toHaveBeenCalled();
    expect(fetchGitHubPullRequestIssuesMock).toHaveBeenNthCalledWith(
      2,
      workspaceCwd,
      { GH_TOKEN: 'x' },
      [42],
      'github.com/o/r',
    );
    expect((await readSessionPrs(prPath))?.[0]?.issues).toEqual([
      closingIssue(7),
    ]);
  });

  it('retires a merged binding without clearing its observed activity', async () => {
    // The retirement write carries only `issues: []`, while the badge's
    // attention signals live in `activity`. Neither direction may leak: an
    // activity-bearing binding must still retire, and retiring it must not
    // drop the activity the watch observed.
    await seedSession(SESSION_A);
    const prPath = sessionService.getPrSessionPathForArchiveState(
      SESSION_A,
      'active',
    );
    const url = 'https://github.com/o/r/pull/42';
    await upsertSessionPr(prPath, { number: 42, url, state: 'merged' });
    const activity = {
      observedAt: '2026-11-09T00:00:00.000Z',
      checks: 'failing' as const,
      failingChecks: ['CI / build'],
      latestComment: {
        id: 'PRRC_1',
        createdAt: '2026-11-09T01:00:00.000Z',
        author: 'reviewer',
      },
    };
    await updateSessionPrStates(prPath, new Map([[42, { url, activity }]]));
    fetchGitHubPullRequestIssuesMock
      .mockResolvedValueOnce({ kind: 'repo_unresolved' })
      .mockResolvedValueOnce(prIssues([]));

    await refreshWorkspaceSessionPrStates(runtime);

    const saved = (await readSessionPrs(prPath))?.[0];
    expect(saved?.issues).toEqual([]);
    expect(saved?.activity).toEqual(activity);
  });

  it('reports a workspace whose bindings name no repository at all', async () => {
    // The bind url gate only requires http(s): a non-PR url persists, and
    // pullRequestKey cannot derive a repository from it. Nothing can refresh
    // this binding, and the timer must be able to say so once.
    await seedSession(SESSION_A);
    const prPath = sessionService.getPrSessionPathForArchiveState(
      SESSION_A,
      'active',
    );
    await upsertSessionPr(prPath, {
      number: 42,
      url: 'https://example.com/o/r/issues/42',
      state: 'open',
    });
    fetchGitHubPullRequestsMock.mockResolvedValue({ kind: 'not_a_repo' });

    const result = await refreshWorkspaceSessionPrStates(runtime);

    expect(result.repoUnresolved).toBe(true);
    expect(result.fallbackRepoConsumed).toBeUndefined();
    expect(fetchGitHubPullRequestsMock).toHaveBeenCalledTimes(1);
  });

  it('never addresses a host gh does not serve, however the binding spells it', async () => {
    // A binding URL is stored text and gh sends the credential it holds for
    // whatever host a selector names. A host outside github.com / GH_HOST /
    // gh's own configuration contributes no selector at all — not a retry,
    // not a credential.
    await seedSession(SESSION_A);
    const prPath = sessionService.getPrSessionPathForArchiveState(
      SESSION_A,
      'active',
    );
    await upsertSessionPr(prPath, {
      number: 42,
      url: 'https://gitea.internal/o/r/pull/42',
      state: 'open',
    });
    fetchGitHubPullRequestsMock.mockResolvedValue({ kind: 'not_a_repo' });

    const result = await refreshWorkspaceSessionPrStates(runtime);

    expect(fetchGitHubPullRequestsMock).toHaveBeenCalledTimes(1);
    expect(result.repoUnresolved).toBe(true);
    expect(result.fallbackRepoConsumed).toBeUndefined();
    expect((await readSessionPrs(prPath))?.[0]?.state).toBe('open');
  });

  it('does not trust the workspace remote host when deriving a repository', async () => {
    // A checkout whose remote names a non-GitHub host resolves no GitHub
    // repository. The sweep acts on stored text with no request in flight, so
    // it must not present gh's enterprise credential to that host every tick
    // — the resolve route's live-request trust source is dropped here.
    execSync('git init -q', { cwd: workspaceCwd, stdio: 'pipe' });
    execSync('git remote add origin git@gitlab.example.com:o/r.git', {
      cwd: workspaceCwd,
      stdio: 'pipe',
    });
    await seedSession(SESSION_A);
    const prPath = sessionService.getPrSessionPathForArchiveState(
      SESSION_A,
      'active',
    );
    await upsertSessionPr(prPath, {
      number: 42,
      url: 'https://gitlab.example.com/o/r/pull/42',
      state: 'open',
    });
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'failed',
      message: 'no git remotes found',
      gitRoot: workspaceCwd,
    });

    const result = await refreshWorkspaceSessionPrStates(runtime);

    expect(fetchGitHubPullRequestsMock).toHaveBeenCalledTimes(1);
    expect(result.repoUnresolved).toBe(true);
    expect(result.fallbackRepoConsumed).toBeUndefined();
    expect((await readSessionPrs(prPath))?.[0]?.state).toBe('open');
  });

  it('queries the www host the binding named when that exact www host is configured', async () => {
    // Both the trust gate and the query use the endpoint spelling, so
    // `www.ghe.corp.example` passes when GH_HOST names `www.ghe.corp.example`
    // and is queried under that exact host rather than its apex.
    const enterpriseRuntime = {
      ...runtime,
      env: {
        ...runtime.env,
        effectiveEnv: {
          GH_TOKEN: 'x',
          GH_HOST: 'www.ghe.corp.example',
          GH_ENTERPRISE_TOKEN: 'secret',
        },
      },
    } as unknown as WorkspaceRuntime;
    await seedSession(SESSION_A);
    await upsertSessionPr(
      sessionService.getPrSessionPathForArchiveState(SESSION_A, 'active'),
      {
        number: 42,
        url: 'https://www.ghe.corp.example/o/r/pull/42',
        state: 'open',
      },
    );
    fetchGitHubPullRequestsMock
      .mockResolvedValueOnce({ kind: 'not_a_repo' })
      .mockResolvedValueOnce({ kind: 'ok', pullRequests: [] });

    const result = await refreshWorkspaceSessionPrStates(enterpriseRuntime);

    expect(result.fallbackRepo).toBe('www.ghe.corp.example/o/r');
    expect(result.ignoredHosts).toBeUndefined();
    expect(fetchGitHubPullRequestsMock).toHaveBeenNthCalledWith(
      2,
      enterpriseRuntime.workspaceCwd,
      enterpriseRuntime.env.effectiveEnv,
      expect.objectContaining({ repo: 'www.ghe.corp.example/o/r' }),
    );
  });

  it('refuses a www-spelled enterprise binding when only the apex is trusted (GH_HOST and hosts.yml)', async () => {
    // Without endpoint-level matching in the gate, configuring the apex
    // `ghe.corp.example` would authorise a stored `www.ghe.corp.example` URL,
    // and the closing-issue leg (`gh api --hostname www.ghe.corp.example`,
    // which gh does NOT fold) would present GH_ENTERPRISE_TOKEN to an endpoint
    // no trust source named.
    await seedSession(SESSION_A);
    const prPath = sessionService.getPrSessionPathForArchiveState(
      SESSION_A,
      'active',
    );
    await upsertSessionPr(prPath, {
      number: 1,
      url: 'https://www.ghe.corp.example/o/r/pull/1',
      state: 'open',
    });
    await upsertSessionPr(prPath, {
      number: 2,
      url: 'https://www.ghe.corp.example/o/r/pull/2',
      state: 'merged',
    });

    const ghConfigDir = path.join(workspaceCwd, 'gh-apex-only');
    await fsp.mkdir(ghConfigDir, { recursive: true });
    await fsp.writeFile(
      path.join(ghConfigDir, 'hosts.yml'),
      'ghe.corp.example:\n  oauth_token: secret-token\n',
      'utf-8',
    );

    for (const effectiveEnv of [
      {
        GH_TOKEN: 'x',
        GH_HOST: 'ghe.corp.example',
        GH_ENTERPRISE_TOKEN: 'secret',
      },
      {
        GH_TOKEN: 'x',
        GH_CONFIG_DIR: ghConfigDir,
        GH_ENTERPRISE_TOKEN: 'secret',
      },
    ]) {
      fetchGitHubPullRequestsMock.mockReset();
      fetchGitHubPullRequestIssuesMock.mockReset();
      fetchGitHubPullRequestsMock.mockResolvedValue({ kind: 'not_a_repo' });
      fetchGitHubPullRequestIssuesMock.mockResolvedValue({
        kind: 'not_a_repo',
      });
      const apexRuntime = {
        ...runtime,
        env: { ...runtime.env, effectiveEnv },
      } as unknown as WorkspaceRuntime;

      const result = await refreshWorkspaceSessionPrStates(apexRuntime);

      expect(result.fallbackRepo).toBeUndefined();
      expect(result.repoUnresolved).toBe(true);
      expect(result.ignoredHosts).toEqual(['www.ghe.corp.example']);
      // Only the initial bare calls ran; no fallback call ever carried the
      // unconfigured www. enterprise selector.
      expect(fetchGitHubPullRequestsMock).toHaveBeenCalledTimes(1);
      expect(fetchGitHubPullRequestIssuesMock).toHaveBeenCalledTimes(1);
      expect(fetchGitHubPullRequestIssuesMock.mock.calls[0]).toHaveLength(3);
    }
  });

  it('refuses an apex enterprise binding when only the www. host is trusted', async () => {
    const wwwRuntime = {
      ...runtime,
      env: {
        ...runtime.env,
        effectiveEnv: {
          GH_TOKEN: 'x',
          GH_HOST: 'www.ghe.corp.example',
          GH_ENTERPRISE_TOKEN: 'secret',
        },
      },
    } as unknown as WorkspaceRuntime;
    await seedSession(SESSION_A);
    await upsertSessionPr(
      sessionService.getPrSessionPathForArchiveState(SESSION_A, 'active'),
      {
        number: 1,
        url: 'https://ghe.corp.example/o/r/pull/1',
        state: 'open',
      },
    );
    fetchGitHubPullRequestsMock.mockResolvedValue({ kind: 'not_a_repo' });

    const result = await refreshWorkspaceSessionPrStates(wwwRuntime);

    expect(result.fallbackRepo).toBeUndefined();
    expect(result.repoUnresolved).toBe(true);
    expect(result.ignoredHosts).toEqual(['ghe.corp.example']);
    expect(fetchGitHubPullRequestsMock).toHaveBeenCalledTimes(1);
  });

  it('forwards options.signal to the fallback listing and bails cleanly on abort', async () => {
    // On shutdown/drain, a fallback listing for a no-repo workspace must
    // receive the abort signal and must not record fallbackRepoFailed,
    // advance the rotation, or start a closing-issue fetch after abort.
    await seedSession(SESSION_A);
    await upsertSessionPr(
      sessionService.getPrSessionPathForArchiveState(SESSION_A, 'active'),
      {
        number: 42,
        url: 'https://github.com/o/r/pull/42',
        state: 'open',
      },
    );
    const controller = new AbortController();
    fetchGitHubPullRequestsMock
      .mockResolvedValueOnce({ kind: 'not_a_repo' })
      .mockImplementationOnce(async (_cwd, _env, opts) => {
        expect(opts?.signal).toBe(controller.signal);
        controller.abort();
        return { kind: 'failed', message: 'aborted', gitRoot: workspaceCwd };
      });

    const result = await refreshWorkspaceSessionPrStates(runtime, undefined, {
      signal: controller.signal,
    });

    expect(result).toEqual({ scanned: 1, updated: 0 });
    expect(fetchGitHubPullRequestsMock).toHaveBeenCalledTimes(2);
    expect(fetchGitHubPullRequestIssuesMock).not.toHaveBeenCalled();
  });

  it('bails cleanly without recording fallbackRepoFailed when the fallback issues lookup aborts', async () => {
    await seedSession(SESSION_A);
    const prPath = sessionService.getPrSessionPathForArchiveState(
      SESSION_A,
      'active',
    );
    await upsertSessionPr(prPath, {
      number: 42,
      url: 'https://github.com/o/r/pull/42',
      state: 'merged',
    });
    const controller = new AbortController();
    fetchGitHubPullRequestIssuesMock
      .mockResolvedValueOnce({ kind: 'not_a_repo' })
      .mockImplementationOnce(async (_cwd, _env, _numbers, repo, opts) => {
        expect(repo).toBe('github.com/o/r');
        expect(opts?.signal).toBe(controller.signal);
        controller.abort();
        return { kind: 'failed', message: 'aborted', gitRoot: workspaceCwd };
      });

    const result = await refreshWorkspaceSessionPrStates(runtime, undefined, {
      signal: controller.signal,
    });

    expect(result).toEqual({ scanned: 1, updated: 0 });
    expect((await readSessionPrs(prPath))?.[0]?.issues).toBeUndefined();
  });

  it('bails cleanly without recording fallbackRepoFailed when the known-repo closing-issue call aborts', async () => {
    // When the fallback listing already named `knownRepo`, an abort during the
    // known-repo closing-issue call must bail before recording
    // `fallbackRepoFailed` or `fallbackRepoConsumed`.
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
    const controller = new AbortController();
    fetchGitHubPullRequestsMock
      .mockResolvedValueOnce({ kind: 'not_a_repo' })
      .mockResolvedValueOnce({
        kind: 'ok',
        pullRequests: [pr(42, 'merged')],
      });
    fetchGitHubPullRequestIssuesMock.mockImplementationOnce(
      async (_cwd, _env, _numbers, repo, opts) => {
        expect(repo).toBe('github.com/o/r');
        expect(opts?.signal).toBe(controller.signal);
        controller.abort();
        return { kind: 'failed', message: 'aborted', gitRoot: workspaceCwd };
      },
    );

    const result = await refreshWorkspaceSessionPrStates(runtime, undefined, {
      signal: controller.signal,
    });

    expect(result).toEqual({ scanned: 1, updated: 0 });
    expect(fetchGitHubPullRequestIssuesMock).toHaveBeenCalledTimes(1);
    const saved = (await readSessionPrs(prPath))?.[0];
    expect(saved?.state).toBe('open');
    expect(saved?.issues).toBeUndefined();
  });

  it('skips merged-only fallback recovery when the initial bare issues call aborts', async () => {
    // If the initial bare issues lookup aborts with a structural-looking error,
    // the sweep must bail immediately — before even deriving the repo window
    // (reading hosts.yml / asserting generation) or spawning a fallback call.
    await seedSession(SESSION_A);
    const prPath = sessionService.getPrSessionPathForArchiveState(
      SESSION_A,
      'active',
    );
    await upsertSessionPr(prPath, {
      number: 42,
      url: 'https://github.com/o/r/pull/42',
      state: 'merged',
    });
    const assertOpen = vi.fn();
    const guardedRuntime = {
      ...runtime,
      generationGuard: { assertOpen },
    } as unknown as WorkspaceRuntime;
    const controller = new AbortController();
    let assertOpenBeforeAbort = 0;
    fetchGitHubPullRequestIssuesMock.mockImplementationOnce(
      async (_cwd, _env, _numbers, repo, opts) => {
        expect(repo).toBeUndefined();
        expect(opts?.signal).toBe(controller.signal);
        assertOpenBeforeAbort = assertOpen.mock.calls.length;
        controller.abort();
        return { kind: 'not_a_repo' };
      },
    );

    const result = await refreshWorkspaceSessionPrStates(
      guardedRuntime,
      undefined,
      { signal: controller.signal },
    );

    expect(result).toEqual({ scanned: 1, updated: 0 });
    expect(fetchGitHubPullRequestIssuesMock).toHaveBeenCalledTimes(1);
    expect(assertOpen).toHaveBeenCalledTimes(assertOpenBeforeAbort);
    expect((await readSessionPrs(prPath))?.[0]?.issues).toBeUndefined();
  });

  it('retires an issuesDropped merged binding on the fallback path in a no-repo workspace without touching workspace attribution', async () => {
    // In a no-repo workspace `fetchAttributionRepoKeys` returns `{}`. Without
    // selector-based attestation, a merged+issuesDropped binding whose PR is
    // absent from an authoritative `kind: 'ok'` fallback lookup would stay
    // pending and re-query forever. Multi-repo isolation must still hold.
    attributionMocks.fetchAttributionRepoKeys.mockReset();
    attributionMocks.fetchAttributionRepoKeys.mockResolvedValue({});
    await seedSession(SESSION_A);
    await seedSession(SESSION_B);
    const pathA = sessionService.getPrSessionPathForArchiveState(
      SESSION_A,
      'active',
    );
    const pathB = sessionService.getPrSessionPathForArchiveState(
      SESSION_B,
      'active',
    );
    await fsp.mkdir(path.dirname(pathA), { recursive: true });
    const oversizedIssues = Array.from(
      { length: SESSION_PR_ISSUE_LIST_LIMIT + 1 },
      (_, i) => closingIssue(i + 1),
    );
    await fsp.writeFile(
      pathA,
      JSON.stringify({
        prs: [
          {
            number: 42,
            url: 'https://github.com/a/one/pull/42',
            createdAt: '2026-08-20T00:00:00.000Z',
            state: 'merged',
            issues: oversizedIssues,
          },
        ],
      }),
      'utf-8',
    );
    await fsp.writeFile(
      pathB,
      JSON.stringify({
        prs: [
          {
            number: 43,
            url: 'https://github.com/b/two/pull/43',
            createdAt: '2026-08-20T00:00:00.000Z',
            state: 'merged',
            issues: oversizedIssues,
          },
        ],
      }),
      'utf-8',
    );

    // Sweep 1 addresses a/one and returns an authoritative empty map (deleted PR).
    fetchGitHubPullRequestIssuesMock
      .mockResolvedValueOnce({ kind: 'not_a_repo' })
      .mockResolvedValueOnce({ kind: 'ok', pullRequests: new Map() });
    const first = await refreshWorkspaceSessionPrStates(runtime, undefined, {
      repoSweepStart: 0,
    });

    expect(first.fallbackRepo).toBe('github.com/a/one');
    expect(first.updated).toBe(1);
    expect(attributionMocks.fetchAttributionRepoKeys).not.toHaveBeenCalled();
    // a/one#42 retired and cleared its dropped marker; b/two#43 was not
    // addressed and must keep its dropped marker pending.
    const savedA = (await readSessionPrs(pathA))?.[0];
    expect(savedA?.issues).toEqual([]);
    const rawA = JSON.parse(await fsp.readFile(pathA, 'utf-8')) as {
      prs: Array<{ issuesDropped?: unknown }>;
    };
    expect(rawA.prs[0]?.issuesDropped).toBeUndefined();
    const savedB = (await readSessionPrs(pathB))?.[0];
    expect(savedB?.issues).toBeUndefined();

    // Sweep 2 addresses b/two, but the lookup FAILS: b/two#43 must NOT retire.
    fetchGitHubPullRequestIssuesMock.mockReset();
    fetchGitHubPullRequestIssuesMock
      .mockResolvedValueOnce({ kind: 'not_a_repo' })
      .mockResolvedValueOnce({
        kind: 'failed',
        message: 'HTTP 502',
        gitRoot: workspaceCwd,
      });
    const second = await refreshWorkspaceSessionPrStates(runtime, undefined, {
      repoSweepStart: 1,
    });
    expect(second.fallbackRepo).toBe('github.com/b/two');
    expect(second.updated).toBe(0);
    expect((await readSessionPrs(pathB))?.[0]?.issues).toBeUndefined();

    // Sweep 3 addresses b/two and returns an authoritative empty map: now it
    // retires, and a fourth sweep issues zero lookups.
    fetchGitHubPullRequestIssuesMock.mockReset();
    fetchGitHubPullRequestIssuesMock
      .mockResolvedValueOnce({ kind: 'not_a_repo' })
      .mockResolvedValueOnce({ kind: 'ok', pullRequests: new Map() });
    const third = await refreshWorkspaceSessionPrStates(runtime, undefined, {
      repoSweepStart: 0,
    });
    expect(third.fallbackRepo).toBe('github.com/b/two');
    expect(third.updated).toBe(1);
    expect((await readSessionPrs(pathB))?.[0]?.issues).toEqual([]);
    expect(attributionMocks.fetchAttributionRepoKeys).not.toHaveBeenCalled();

    fetchGitHubPullRequestIssuesMock.mockClear();
    const fourth = await refreshWorkspaceSessionPrStates(runtime);
    expect(fourth.updated).toBe(0);
    expect(fetchGitHubPullRequestIssuesMock).not.toHaveBeenCalled();
  });

  it('keeps a non-default port on the listing selector and leaves the issue leg unaddressed', async () => {
    // gh api takes no --repo and --hostname rejects a port, so the issue leg
    // cannot serve this host; the listing leg still refreshes its state.
    const enterpriseRuntime = {
      ...runtime,
      env: {
        ...runtime.env,
        effectiveEnv: { GH_TOKEN: 'x', GH_HOST: 'ghe.corp.example:8443' },
      },
    } as unknown as WorkspaceRuntime;
    await seedSession(SESSION_A);
    const prPath = sessionService.getPrSessionPathForArchiveState(
      SESSION_A,
      'active',
    );
    await upsertSessionPr(prPath, {
      number: 42,
      url: 'https://ghe.corp.example:8443/o/r/pull/42',
      state: 'open',
    });
    fetchGitHubPullRequestsMock
      .mockResolvedValueOnce({ kind: 'not_a_repo' })
      .mockResolvedValueOnce({
        kind: 'ok',
        // gh answers with the host it was addressed on, port included.
        pullRequests: [
          {
            ...pr(42, 'merged'),
            url: 'https://ghe.corp.example:8443/o/r/pull/42',
          },
        ],
      });
    fetchGitHubPullRequestIssuesMock.mockResolvedValue({
      kind: 'repo_unresolved',
    });

    const result = await refreshWorkspaceSessionPrStates(enterpriseRuntime);

    expect(fetchGitHubPullRequestsMock).toHaveBeenNthCalledWith(
      2,
      workspaceCwd,
      { GH_TOKEN: 'x', GH_HOST: 'ghe.corp.example:8443' },
      {
        state: 'all',
        limit: 500,
        slim: true,
        repo: 'ghe.corp.example:8443/o/r',
      },
    );
    // The placeholder call is skipped as well: this workspace resolves no
    // repository, so `{owner}`/`{repo}` would fail exactly as the port-bearing
    // selector does. Spending a spawn on it every tick buys nothing.
    expect(fetchGitHubPullRequestIssuesMock).not.toHaveBeenCalled();
    // A port-bearing window is not "unresolvable": the listing serves it.
    expect(result.repoUnresolved).toBeUndefined();
    expect(result.fallbackRepoConsumed).toBe(1);
    expect((await readSessionPrs(prPath))?.[0]?.state).toBe('merged');
  });

  it('reports a derived repository that could not be queried', async () => {
    // Renamed, deleted or access-revoked: otherwise indistinguishable from a
    // rate limit — nothing written, nothing logged, rotation slot spent.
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
    fetchGitHubPullRequestsMock
      .mockResolvedValueOnce({ kind: 'not_a_repo' })
      .mockResolvedValueOnce({
        kind: 'failed',
        message: "Could not resolve to a Repository with the name 'o/r'.",
        gitRoot: workspaceCwd,
      });

    const result = await refreshWorkspaceSessionPrStates(runtime);

    expect(result.fallbackRepoFailed).toEqual([
      { selector: 'github.com/o/r', leg: 'list' },
    ]);
    // The issue leg answered on the same selector: a separate fact, carried
    // separately, and it must not re-arm the listing leg's latch.
    expect(result.fallbackRepoOk).toEqual([
      { selector: 'github.com/o/r', leg: 'issues' },
    ]);
    expect(result.fallbackRepoConsumed).toBe(1);
    expect((await readSessionPrs(prPath))?.[0]?.state).toBe('open');
  });

  it('never converges a merged binding of a repository this sweep did not address', async () => {
    // An empty snapshot is FINAL: the entry leaves issueEntries and the window
    // for good. Writing it for a repository the rotation has not reached yet
    // would record "closes no issues" forever and never fetch the real one.
    const issuesFor = (repo: string, pr: number, issue: number) => ({
      kind: 'ok' as const,
      pullRequests: new Map([
        [
          pr,
          {
            url: `https://github.com/${repo}/pull/${pr}`,
            issues: [
              {
                number: issue,
                url: `https://github.com/${repo}/issues/${issue}`,
                state: 'open' as const,
              },
            ],
          },
        ],
      ]),
    });
    await seedSession(SESSION_A);
    await seedSession(SESSION_B);
    const pathA = sessionService.getPrSessionPathForArchiveState(
      SESSION_A,
      'active',
    );
    const pathB = sessionService.getPrSessionPathForArchiveState(
      SESSION_B,
      'active',
    );
    await upsertSessionPr(pathA, {
      number: 42,
      url: 'https://github.com/a/one/pull/42',
      state: 'merged',
    });
    await upsertSessionPr(pathB, {
      number: 43,
      url: 'https://github.com/b/two/pull/43',
      state: 'merged',
    });
    fetchGitHubPullRequestIssuesMock.mockImplementation(
      async (_cwd, _env, _numbers, repo) => {
        if (repo === undefined) return { kind: 'repo_unresolved' as const };
        return repo === 'github.com/a/one'
          ? issuesFor('a/one', 42, 7)
          : issuesFor('b/two', 43, 8);
      },
    );

    const first = await refreshWorkspaceSessionPrStates(runtime, undefined, {
      repoSweepStart: 0,
    });

    expect(first.fallbackRepo).toBe('github.com/a/one');
    expect((await readSessionPrs(pathA))?.[0]?.issues).toEqual([
      { number: 7, url: 'https://github.com/a/one/issues/7', state: 'open' },
    ]);
    // b/two was not addressed this sweep: no snapshot at all, so its turn
    // still reaches it.
    expect((await readSessionPrs(pathB))?.[0]?.issues).toBeUndefined();

    const second = await refreshWorkspaceSessionPrStates(runtime, undefined, {
      repoSweepStart: 1,
    });

    expect(second.fallbackRepo).toBe('github.com/b/two');
    expect((await readSessionPrs(pathB))?.[0]?.issues).toEqual([
      { number: 8, url: 'https://github.com/b/two/issues/8', state: 'open' },
    ]);
  });

  it('advances the merged-only rotation offset when the first repository keeps failing', async () => {
    // The case above cannot pin the offset: once a/one is snapshotted its
    // merged binding leaves `issueEntries`, so the second window has length 1
    // and `1 % 1` equals a hardcoded 0. Keep a/one pending by failing its
    // lookup, so the second window still has both repositories and only a
    // real offset reaches b/two.
    await seedSession(SESSION_A);
    await seedSession(SESSION_B);
    const pathA = sessionService.getPrSessionPathForArchiveState(
      SESSION_A,
      'active',
    );
    const pathB = sessionService.getPrSessionPathForArchiveState(
      SESSION_B,
      'active',
    );
    await upsertSessionPr(pathA, {
      number: 42,
      url: 'https://github.com/a/one/pull/42',
      state: 'merged',
    });
    await upsertSessionPr(pathB, {
      number: 43,
      url: 'https://github.com/b/two/pull/43',
      state: 'merged',
    });
    fetchGitHubPullRequestIssuesMock.mockImplementation(
      async (_cwd, _env, _numbers, repo) => {
        if (repo === undefined) return { kind: 'repo_unresolved' as const };
        return repo === 'github.com/a/one'
          ? {
              kind: 'failed' as const,
              message: 'HTTP 502',
              gitRoot: workspaceCwd,
            }
          : {
              kind: 'ok' as const,
              pullRequests: new Map([
                [
                  43,
                  {
                    url: 'https://github.com/b/two/pull/43',
                    issues: [
                      {
                        number: 8,
                        url: 'https://github.com/b/two/issues/8',
                        state: 'open' as const,
                      },
                    ],
                  },
                ],
              ]),
            };
      },
    );

    const first = await refreshWorkspaceSessionPrStates(runtime, undefined, {
      repoSweepStart: 0,
    });
    expect(first.fallbackRepo).toBe('github.com/a/one');
    // a/one failed, so nothing was written and it stays pending.
    expect((await readSessionPrs(pathA))?.[0]?.issues).toBeUndefined();

    const second = await refreshWorkspaceSessionPrStates(runtime, undefined, {
      repoSweepStart: 1,
    });
    // `consumed` counts slots SCANNED, not the absolute index: the entry at
    // (1 + 0) % 2 is usable, so one slot was consumed. The offset is pinned by
    // `fallbackRepo` — a hardcoded 0 would pick a/one here.
    expect(second.fallbackRepo).toBe('github.com/b/two');
    expect(second.fallbackRepoConsumed).toBe(1);
    expect((await readSessionPrs(pathB))?.[0]?.issues).toEqual([
      { number: 8, url: 'https://github.com/b/two/issues/8', state: 'open' },
    ]);
  });

  it('reports a refused host even when another binding yields a selector', async () => {
    // Otherwise the refused binding freezes for the daemon's lifetime with no
    // query and no log line — the silent freeze this fallback exists to remove.
    await seedSession(SESSION_A);
    await seedSession(SESSION_B);
    const allowedPath = sessionService.getPrSessionPathForArchiveState(
      SESSION_A,
      'active',
    );
    const refusedPath = sessionService.getPrSessionPathForArchiveState(
      SESSION_B,
      'active',
    );
    await upsertSessionPr(allowedPath, {
      number: 7,
      url: 'https://github.com/o/r/pull/7',
      state: 'open',
    });
    await upsertSessionPr(refusedPath, {
      number: 9,
      url: 'https://gitea.internal/x/y/pull/9',
      state: 'open',
    });
    fetchGitHubPullRequestsMock
      .mockResolvedValueOnce({ kind: 'not_a_repo' })
      .mockResolvedValueOnce({ kind: 'ok', pullRequests: [pr(7, 'merged')] });

    const result = await refreshWorkspaceSessionPrStates(runtime);

    expect(result.fallbackRepo).toBe('github.com/o/r');
    expect(result.ignoredHosts).toEqual(['gitea.internal']);
    // "nothing to address" would be a false statement here: the fallback ran.
    expect(result.repoUnresolved).toBeUndefined();
    expect((await readSessionPrs(allowedPath))?.[0]?.state).toBe('merged');
    expect((await readSessionPrs(refusedPath))?.[0]?.state).toBe('open');
  });

  it('skips a port-bearing slot on the issue leg and counts it as consumed', async () => {
    // gh api --hostname rejects a port, so this leg cannot address that entry.
    // Picking it forever would starve every repository later in the window.
    const enterpriseRuntime = {
      ...runtime,
      env: {
        ...runtime.env,
        effectiveEnv: { GH_TOKEN: 'x', GH_HOST: 'ghe.corp.example:8443' },
      },
    } as unknown as WorkspaceRuntime;
    await seedSession(SESSION_A);
    await seedSession(SESSION_B);
    const portPath = sessionService.getPrSessionPathForArchiveState(
      SESSION_A,
      'active',
    );
    const plainPath = sessionService.getPrSessionPathForArchiveState(
      SESSION_B,
      'active',
    );
    await upsertSessionPr(portPath, {
      number: 42,
      url: 'https://ghe.corp.example:8443/o/r/pull/42',
      state: 'merged',
    });
    await upsertSessionPr(plainPath, {
      number: 43,
      url: 'https://github.com/a/one/pull/43',
      state: 'merged',
    });
    fetchGitHubPullRequestIssuesMock.mockImplementation(
      async (_cwd, _env, _numbers, repo) =>
        repo === undefined
          ? { kind: 'repo_unresolved' as const }
          : {
              kind: 'ok' as const,
              pullRequests: new Map([
                [
                  43,
                  {
                    url: 'https://github.com/a/one/pull/43',
                    issues: [
                      {
                        number: 8,
                        url: 'https://github.com/a/one/issues/8',
                        state: 'open' as const,
                      },
                    ],
                  },
                ],
              ]),
            },
    );

    const result = await refreshWorkspaceSessionPrStates(
      enterpriseRuntime,
      undefined,
      { repoSweepStart: 0 },
    );

    expect(result.fallbackRepo).toBe('github.com/a/one');
    // The skipped port slot counts, so the next sweep moves past it.
    expect(result.fallbackRepoConsumed).toBe(2);
    expect(fetchGitHubPullRequestIssuesMock).toHaveBeenLastCalledWith(
      workspaceCwd,
      { GH_TOKEN: 'x', GH_HOST: 'ghe.corp.example:8443' },
      [43],
      'github.com/a/one',
    );
    expect((await readSessionPrs(plainPath))?.[0]?.issues).toEqual([
      { number: 8, url: 'https://github.com/a/one/issues/8', state: 'open' },
    ]);
    // The port-bearing repository was not addressed: no false empty snapshot.
    expect((await readSessionPrs(portPath))?.[0]?.issues).toBeUndefined();
  });

  it('does not converge a port-bearing repository the listing served but no issue lookup reached', async () => {
    // The listing can address host:port; gh api --hostname cannot. An empty
    // snapshot is final, so a merged binding of that repository must keep
    // `issues` undefined rather than record "closes no issues" forever.
    const enterpriseRuntime = {
      ...runtime,
      env: {
        ...runtime.env,
        effectiveEnv: { GH_TOKEN: 'x', GH_HOST: 'ghe.corp.example:8443' },
      },
    } as unknown as WorkspaceRuntime;
    await seedSession(SESSION_A);
    const prPath = sessionService.getPrSessionPathForArchiveState(
      SESSION_A,
      'active',
    );
    await upsertSessionPr(prPath, {
      number: 42,
      url: 'https://ghe.corp.example:8443/o/r/pull/42',
      state: 'merged',
    });
    // An open binding on the same repository makes the listing leg run.
    await upsertSessionPr(prPath, {
      number: 43,
      url: 'https://ghe.corp.example:8443/o/r/pull/43',
      state: 'open',
    });
    fetchGitHubPullRequestsMock
      .mockResolvedValueOnce({ kind: 'not_a_repo' })
      .mockResolvedValueOnce({
        kind: 'ok',
        // #42 is deliberately absent from the listing (as one outside gh's
        // limit window would be): a fetched entry would take the write loop's
        // first branch and never reach the convergence guard under test.
        pullRequests: [
          {
            ...pr(43, 'open'),
            url: 'https://ghe.corp.example:8443/o/r/pull/43',
          },
        ],
      });
    fetchGitHubPullRequestIssuesMock.mockResolvedValue({
      kind: 'repo_unresolved',
    });

    const result = await refreshWorkspaceSessionPrStates(enterpriseRuntime);

    expect(result.fallbackRepo).toBe('ghe.corp.example:8443/o/r');
    const entries = (await readSessionPrs(prPath)) ?? [];
    const merged = entries.find((entry) => entry.number === 42);
    expect(merged?.state).toBe('merged');
    expect(merged?.issues).toBeUndefined();
    // Not even the placeholder call: this workspace resolves no repository, so
    // `{owner}`/`{repo}` would fail exactly as the port-bearing selector does,
    // and the recovery block cannot re-pick a slot the list leg consumed.
    expect(fetchGitHubPullRequestIssuesMock).not.toHaveBeenCalled();
  });

  it('never stamps a final empty snapshot from a named lookup that failed', async () => {
    // `convergeMerged` is also set for repo_unresolved / cli_unavailable. The
    // empty write is FINAL (issueEntries drops a merged entry once issues is
    // defined), so a repository that was merely ADDRESSED must not be certified
    // as closing no issues — a renamed or briefly unreadable repo would stay
    // wrong forever while the timer reports the snapshot as kept.
    await seedSession(SESSION_A);
    const prPath = sessionService.getPrSessionPathForArchiveState(
      SESSION_A,
      'active',
    );
    await upsertSessionPr(prPath, {
      number: 42,
      url: 'https://github.com/o/r/pull/42',
      state: 'merged',
    });
    fetchGitHubPullRequestsMock.mockResolvedValue({ kind: 'not_a_repo' });
    fetchGitHubPullRequestIssuesMock.mockResolvedValue({
      kind: 'repo_unresolved',
    });

    const first = await refreshWorkspaceSessionPrStates(runtime);

    expect(first.fallbackRepoFailed).toEqual([
      { selector: 'github.com/o/r', leg: 'issues' },
    ]);
    expect(first.updated).toBe(0);
    expect((await readSessionPrs(prPath))?.[0]?.issues).toBeUndefined();

    // The repository becomes readable again: the binding must still be queried
    // and must receive its real snapshot, not the retired empty one.
    fetchGitHubPullRequestIssuesMock.mockResolvedValue(
      prIssues([[42, [closingIssue(7)]]]),
    );
    const callsAfterFirst = fetchGitHubPullRequestIssuesMock.mock.calls.length;
    const second = await refreshWorkspaceSessionPrStates(runtime);

    expect(second.updated).toBe(1);
    expect(fetchGitHubPullRequestIssuesMock.mock.calls.length).toBeGreaterThan(
      callsAfterFirst,
    );
    expect((await readSessionPrs(prPath))?.[0]?.issues).toEqual([
      closingIssue(7),
    ]);
  });

  it('reports an unresolvable workspace on the merged-only issue path', async () => {
    // No pending state, so the listing leg never runs and never sets the flag:
    // the issues leg must report it, or this workspace loses its only
    // diagnostic.
    await seedSession(SESSION_A);
    const prPath = sessionService.getPrSessionPathForArchiveState(
      SESSION_A,
      'active',
    );
    await upsertSessionPr(prPath, {
      number: 42,
      url: 'https://example.com/o/r/issues/42',
      state: 'merged',
    });
    fetchGitHubPullRequestIssuesMock.mockResolvedValue({
      kind: 'repo_unresolved',
    });

    const result = await refreshWorkspaceSessionPrStates(runtime);

    expect(result.repoUnresolved).toBe(true);
    expect(result.fallbackRepoConsumed).toBeUndefined();
    expect(fetchGitHubPullRequestsMock).not.toHaveBeenCalled();
    for (const call of fetchGitHubPullRequestIssuesMock.mock.calls) {
      expect(call).toHaveLength(3);
    }
    // A URL that names no repository can never be addressed by any window
    // slot, so the terminal empty snapshot must still retire it — otherwise
    // every later tick pays another doomed lookup for a binding no future
    // event can make addressable.
    expect(result.updated).toBe(1);
    expect((await readSessionPrs(prPath))?.[0]?.issues).toEqual([]);

    // Second sweep: retired, so nothing is pending and nothing is queried.
    fetchGitHubPullRequestIssuesMock.mockClear();
    const second = await refreshWorkspaceSessionPrStates(runtime);
    expect(second.updated).toBe(0);
    expect(fetchGitHubPullRequestIssuesMock).not.toHaveBeenCalled();
  });

  it('never converges a merged binding when the window yielded nothing addressable', async () => {
    // Every host refused: no lookup answered for any repository, so writing a
    // final empty snapshot would retire the binding and contradict the
    // ignoredHosts line saying it stays at its last snapshot.
    await seedSession(SESSION_A);
    const prPath = sessionService.getPrSessionPathForArchiveState(
      SESSION_A,
      'active',
    );
    await upsertSessionPr(prPath, {
      number: 42,
      url: 'https://gitea.internal/o/r/pull/42',
      state: 'merged',
    });
    fetchGitHubPullRequestIssuesMock.mockResolvedValue({ kind: 'not_a_repo' });

    const result = await refreshWorkspaceSessionPrStates(runtime);

    expect(result.repoUnresolved).toBe(true);
    expect(result.ignoredHosts).toEqual(['gitea.internal']);
    expect((await readSessionPrs(prPath))?.[0]?.issues).toBeUndefined();
  });

  it('never converges a merged-only window made only of port-bearing selectors', async () => {
    // The listing leg never ran here, so nothing justified the silence: the
    // issue leg cannot address a port, and no lookup answered.
    const enterpriseRuntime = {
      ...runtime,
      env: {
        ...runtime.env,
        effectiveEnv: { GH_TOKEN: 'x', GH_HOST: 'ghe.corp.example:8443' },
      },
    } as unknown as WorkspaceRuntime;
    await seedSession(SESSION_A);
    const prPath = sessionService.getPrSessionPathForArchiveState(
      SESSION_A,
      'active',
    );
    await upsertSessionPr(prPath, {
      number: 42,
      url: 'https://ghe.corp.example:8443/o/r/pull/42',
      state: 'merged',
    });
    fetchGitHubPullRequestIssuesMock.mockResolvedValue({
      kind: 'repo_unresolved',
    });

    const result = await refreshWorkspaceSessionPrStates(enterpriseRuntime);

    // No listing leg ran and none ever will for an all-merged workspace, so
    // this window is permanently unaddressable by the issue leg. It must be
    // reported, or the doomed placeholder lookup repeats every tick in
    // silence. No slot is consumed and nothing is converged.
    expect(result.repoUnresolved).toBe(true);
    expect(result.fallbackRepoConsumed).toBeUndefined();
    expect((await readSessionPrs(prPath))?.[0]?.issues).toBeUndefined();
  });

  it('never lets one endpoint retire a merged binding naming another port of the same host', async () => {
    // `host/o/r` and `host:8443/o/r` are one repository for identity but two
    // endpoints for a query. The port-stripped key would let the 443 answer
    // write a FINAL empty snapshot for the :8443 binding nobody looked up.
    const ghConfig = await fsp.mkdtemp(path.join(os.tmpdir(), 'pr-gh-hosts-'));
    await fsp.writeFile(
      path.join(ghConfig, 'hosts.yml'),
      '"ghe.corp.example":\n    oauth_token: x\n"ghe.corp.example:8443":\n    oauth_token: x\n',
      'utf8',
    );
    const mixedRuntime = {
      ...runtime,
      env: {
        ...runtime.env,
        effectiveEnv: { GH_TOKEN: 'x', GH_CONFIG_DIR: ghConfig },
      },
    } as unknown as WorkspaceRuntime;
    await seedSession(SESSION_A);
    const prPath = sessionService.getPrSessionPathForArchiveState(
      SESSION_A,
      'active',
    );
    await upsertSessionPr(prPath, {
      number: 7,
      url: 'https://ghe.corp.example/o/r/pull/7',
      state: 'merged',
    });
    await upsertSessionPr(prPath, {
      number: 42,
      url: 'https://ghe.corp.example:8443/o/r/pull/42',
      state: 'merged',
    });
    fetchGitHubPullRequestIssuesMock.mockImplementation(
      async (_cwd, _env, numbers, repo) => {
        if (repo === undefined) return { kind: 'repo_unresolved' as const };
        // The addressed endpoint must only be asked about its own numbers.
        expect(numbers).toEqual([7]);
        expect(repo).toBe('ghe.corp.example/o/r');
        return {
          kind: 'ok' as const,
          pullRequests: new Map([
            [
              7,
              {
                url: 'https://ghe.corp.example/o/r/pull/7',
                issues: [
                  {
                    number: 9,
                    url: 'https://ghe.corp.example/o/r/issues/9',
                    state: 'open' as const,
                  },
                ],
              },
            ],
          ]),
        };
      },
    );

    const result = await refreshWorkspaceSessionPrStates(mixedRuntime);

    expect(result.fallbackRepo).toBe('ghe.corp.example/o/r');
    const entries = (await readSessionPrs(prPath)) ?? [];
    expect(entries.find((e) => e.number === 7)?.issues).toEqual([
      {
        number: 9,
        url: 'https://ghe.corp.example/o/r/issues/9',
        state: 'open',
      },
    ]);
    // The :8443 endpoint was never queried: no final snapshot for it.
    expect(entries.find((e) => e.number === 42)?.issues).toBeUndefined();
    await fsp.rm(ghConfig, { recursive: true, force: true });
  });

  it('addresses the issue lookup once when the listing already named the repository', async () => {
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
    fetchGitHubPullRequestsMock
      .mockResolvedValueOnce({ kind: 'not_a_repo' })
      .mockResolvedValueOnce({ kind: 'ok', pullRequests: [pr(42, 'merged')] });
    fetchGitHubPullRequestIssuesMock.mockResolvedValue(
      prIssues([[42, [closingIssue(7)]]]),
    );

    await refreshWorkspaceSessionPrStates(runtime);

    expect(fetchGitHubPullRequestIssuesMock).toHaveBeenCalledTimes(1);
    expect(fetchGitHubPullRequestIssuesMock).toHaveBeenCalledWith(
      workspaceCwd,
      { GH_TOKEN: 'x' },
      [42],
      'github.com/o/r',
    );
    expect((await readSessionPrs(prPath))?.[0]?.issues).toEqual([
      closingIssue(7),
    ]);
  });
});

// The timer cases chain real-clock vi.waitFor budgets (the rotation case
// declares waits plus up to 40 interval advances interleaved with real
// timer pauses for the refresh tail's real fs) and the Aone ones spawn the
// real-git origin probe; the 15s off-ECS default would let the runner decide
// the outcome before those waits on a contended host. vi.waitFor measures
// real time even under vi.useFakeTimers(), so the fake clock does not renew
// it. The waits are derived; the ceiling's fast arm is left undefined so it
// inherits whatever the lane grants (15s off-ECS, or the autofix gate's
// --testTimeout=60000) instead of outranking it with a lower per-file figure
// (R4-1); a saturated host gets 120s of headroom for the nightly load.
const TIMER_CEILING_MS = isSlowTestHost() ? 120_000 : undefined;
describe('startSessionPrRefreshTimer', { timeout: TIMER_CEILING_MS }, () => {
  let baseDir: string;
  let trustedCwd: string;
  let untrustedCwd: string;

  beforeEach(async () => {
    vi.clearAllMocks();
    fetchGitHubPullRequestIssuesMock.mockResolvedValue(prIssues([]));
    baseDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'qwen-pr-timer-base-'));
    trustedCwd = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-pr-timer-trusted-'),
    );
    untrustedCwd = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-pr-timer-untrusted-'),
    );
    process.env['QWEN_RUNTIME_DIR'] = baseDir;
  });

  afterEach(async () => {
    vi.useRealTimers();
    delete process.env['QWEN_RUNTIME_DIR'];
    for (const dir of [baseDir, trustedCwd, untrustedCwd]) {
      await removeTempTree(dir);
    }
  });

  function timerRuntime(
    workspaceId: string,
    workspaceCwd: string,
    trusted: boolean,
    primary: boolean = trusted,
  ): WorkspaceRuntime {
    return {
      workspaceId,
      workspaceCwd,
      sessionRuntimeBaseDir: baseDir,
      primary,
      trusted,
      env: { mode: 'parent-process', overlayKeys: [] },
      bridge: { markSessionCatalogChanged: vi.fn() },
    } as unknown as WorkspaceRuntime;
  }

  async function seedPendingBinding(
    runtime: WorkspaceRuntime,
    sessionId: string,
    prNumber = 42,
    options: {
      url?: string;
      state?: 'open' | 'merged' | 'closed';
    } = {},
  ): Promise<string> {
    const service = createWorkspaceRuntimeSessionService(runtime);
    const chatsDir = path.join(
      new Storage(runtime.workspaceCwd).getProjectDir(),
      'chats',
    );
    await fsp.mkdir(chatsDir, { recursive: true });
    await fsp.writeFile(
      path.join(chatsDir, `${sessionId}.jsonl`),
      `${JSON.stringify({
        uuid: `${sessionId}-user-1`,
        parentUuid: null,
        sessionId,
        timestamp: '2026-08-01T00:00:00.000Z',
        type: 'user',
        message: { role: 'user', parts: [{ text: 'hello' }] },
        cwd: runtime.workspaceCwd,
      })}\n`,
      'utf8',
    );
    const prPath = service.getPrSessionPathForArchiveState(sessionId, 'active');
    await upsertSessionPr(prPath, {
      number: prNumber,
      url: options.url ?? `https://github.com/o/r/pull/${prNumber}`,
      state: options.state ?? 'open',
    });
    return prPath;
  }

  it('returns undefined when disabled via QWEN_SESSION_PR_REFRESH_MINUTES=0', () => {
    const registry = createWorkspaceRegistry([
      timerRuntime('trusted', trustedCwd, true),
    ]);

    expect(
      startSessionPrRefreshTimer({
        workspaceRegistry: registry,
        env: { QWEN_SESSION_PR_REFRESH_MINUTES: '0' },
      }),
    ).toBeUndefined();
  });

  it('drainNow keeps watch files the single-workspace scan cannot see', async () => {
    const trustedRuntime = timerRuntime('trusted', trustedCwd, true);
    const registry = createWorkspaceRegistry([trustedRuntime]);
    await seedPendingBinding(trustedRuntime, SESSION_A, 42);
    const watchDir = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-pr-watch-drain-now-'),
    );
    // A watch file with no binder in this scan. A targeted drain scans one
    // workspace, so every other workspace's bindings are absent from the rows:
    // declaring the coverage complete would delete this file as unbound.
    const orphan = { host: 'github.com', repo: 'other/repo', number: 99 };
    await writePrWatchState(watchDir, orphan, {
      pr: orphan,
      state: 'open',
      headSha: 'a'.repeat(40),
      checks: 'passing',
    });
    const handle = startSessionPrRefreshTimer({
      workspaceRegistry: registry,
      env: {},
      observationEnabled: true,
      getPrDrainDeps: () => ({
        watchDir,
        locks: new PathMutexRegistry(),
        scanBindings: async () => ({
          bindings: [
            {
              sessionId: SESSION_A,
              workspaceCwd: trustedCwd,
              prs: [{ number: 42, url: 'https://github.com/o/r/pull/42' }],
            },
          ],
          partial: false,
        }),
        resolveRuntime: () => trustedRuntime,
        isSessionLive: () => false,
        wakeSession: async () => ({ kind: 'unavailable' as const }),
        admitPrompt: async () => ({ deduplicated: false }),
        readPushedHeads: async () => undefined,
      }),
    });
    try {
      await handle?.drainNow(trustedCwd);
      expect((await readPrWatchState(watchDir, orphan)).kind).toBe('state');
    } finally {
      handle?.dispose();
      await removeTempTree(watchDir);
    }
  });

  it('drainNow delivers nothing when no drain deps are provisioned', async () => {
    const trustedRuntime = timerRuntime('trusted', trustedCwd, true);
    const registry = createWorkspaceRegistry([trustedRuntime]);
    await seedPendingBinding(trustedRuntime, SESSION_A, 42);
    // The drain's watch directory has exactly one source — drainDeps.watchDir,
    // reached only after the deps gate — so a fixture cannot place a file where
    // a deps-less drain would look. Pin the effects instead, the way the tick's
    // sibling case does: no owner claim and no watch-file write. A drainNow
    // that fell back to a default directory and delivered a previous owner's
    // entry would have to claim and write, and this would redden.
    const getPrDrainDeps = vi.fn(() => undefined);
    const store = await import('./pr-watch-store.js');
    const claim = vi.spyOn(store, 'claimPrWatchOwnership');
    const write = vi.spyOn(store, 'writePrWatchState');
    const handle = startSessionPrRefreshTimer({
      workspaceRegistry: registry,
      env: {},
      getPrDrainDeps,
    });
    try {
      await handle?.drainNow(trustedCwd);
      expect(getPrDrainDeps).toHaveBeenCalled();
      expect(claim).not.toHaveBeenCalled();
      expect(write).not.toHaveBeenCalled();
    } finally {
      handle?.dispose();
      claim.mockRestore();
      write.mockRestore();
    }
  });

  it('drainNow skips an untrusted non-primary workspace', async () => {
    // The tick only watches trusted-or-primary workspaces. An on-demand drain
    // must apply the same filter: the ledger runs git in the checkout, and an
    // untrusted non-primary is never observed in the first place.
    const untrusted = timerRuntime('un', untrustedCwd, false, false);
    const primary = timerRuntime('trusted', trustedCwd, true);
    const registry = createWorkspaceRegistry([primary, untrusted]);
    const scanBindings = vi.fn(async () => ({
      bindings: [],
      partial: false,
    }));
    const handle = startSessionPrRefreshTimer({
      workspaceRegistry: registry,
      env: {},
      observationEnabled: true,
      getPrDrainDeps: () => ({
        watchDir: untrustedCwd,
        locks: new PathMutexRegistry(),
        scanBindings,
        resolveRuntime: () => untrusted,
        isSessionLive: () => false,
        wakeSession: async () => ({ kind: 'unavailable' as const }),
        admitPrompt: async () => ({ deduplicated: false }),
        readPushedHeads: async () => undefined,
      }),
    });
    try {
      await handle?.drainNow(untrustedCwd);
      expect(scanBindings).not.toHaveBeenCalled();
    } finally {
      handle?.dispose();
    }
  });

  it('drainNow is inert without drain deps or a registered workspace', async () => {
    const trustedRuntime = timerRuntime('trusted', trustedCwd, true);
    const registry = createWorkspaceRegistry([trustedRuntime]);
    const scanBindings = vi.fn(async () => ({
      bindings: [],
      partial: false,
    }));
    const handle = startSessionPrRefreshTimer({
      workspaceRegistry: registry,
      env: {},
      observationEnabled: true,
      getPrDrainDeps: () => undefined,
    });
    try {
      await handle?.drainNow(trustedCwd);
      expect(scanBindings).not.toHaveBeenCalled();
      const withDeps = startSessionPrRefreshTimer({
        workspaceRegistry: registry,
        env: {},
        observationEnabled: true,
        getPrDrainDeps: () => ({
          watchDir: trustedCwd,
          locks: new PathMutexRegistry(),
          scanBindings,
          resolveRuntime: () => trustedRuntime,
          isSessionLive: () => false,
          wakeSession: async () => ({ kind: 'unavailable' as const }),
          admitPrompt: async () => ({ deduplicated: false }),
          readPushedHeads: async () => undefined,
        }),
      });
      try {
        await withDeps?.drainNow('/not-registered');
        expect(scanBindings).not.toHaveBeenCalled();
      } finally {
        withDeps?.dispose();
      }
    } finally {
      handle?.dispose();
    }
  });

  it('stopWatch hands back the owner record an on-demand drain claimed', async () => {
    // The first tick is a minute away, so no observation has run and the
    // timer's active watch directory is still unset. The drain claims the
    // owner record regardless, so shutdown must learn about the claim from
    // drainNow: a leaked record reads as "held by a live pid" to a successor,
    // whose entire watch then stays inert until this process dies.
    const trustedRuntime = timerRuntime('trusted', trustedCwd, true);
    const registry = createWorkspaceRegistry([trustedRuntime]);
    const watchDir = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-pr-watch-drain-now-stop-'),
    );
    const handle = startSessionPrRefreshTimer({
      workspaceRegistry: registry,
      env: {},
      observationEnabled: true,
      getPrDrainDeps: () => ({
        watchDir,
        locks: new PathMutexRegistry(),
        scanBindings: async () => ({ bindings: [], partial: false }),
        resolveRuntime: () => trustedRuntime,
        isSessionLive: () => false,
        wakeSession: async () => ({ kind: 'unavailable' as const }),
        admitPrompt: async () => ({ deduplicated: false }),
        readPushedHeads: async () => undefined,
      }),
    });
    try {
      // No timer advance: the claim has to come from drainNow alone. Proving
      // it exists first keeps the release assertion below from passing just
      // because nothing ever claimed.
      await handle?.drainNow(trustedCwd);
      await expect(
        fsp.access(prWatchOwnerPath(watchDir)),
      ).resolves.toBeUndefined();
      await handle?.stopWatch();
      await expect(fsp.access(prWatchOwnerPath(watchDir))).rejects.toThrow();
      // A resume arriving after shutdown must not claim it back — nothing
      // would release that record again.
      await handle?.drainNow(trustedCwd);
      await expect(fsp.access(prWatchOwnerPath(watchDir))).rejects.toThrow();
    } finally {
      handle?.dispose();
      await removeTempTree(watchDir);
    }
  });

  it('drainNow serves a trusted non-primary workspace', async () => {
    // Every other positive case lets primary default to trusted, so the trusted
    // half of the filter was never exercised on its own. The scan call is the
    // positive evidence that the drain tick actually ran.
    const secondaryCwd = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-pr-watch-secondary-'),
    );
    const primary = timerRuntime('primary', trustedCwd, true);
    const secondary = timerRuntime('secondary', secondaryCwd, true, false);
    const registry = createWorkspaceRegistry([primary, secondary]);
    const watchDir = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-pr-watch-drain-now-secondary-'),
    );
    const scanBindings = vi.fn(async (_runtime: WorkspaceRuntime) => ({
      bindings: [],
      partial: false,
    }));
    const handle = startSessionPrRefreshTimer({
      workspaceRegistry: registry,
      env: {},
      observationEnabled: true,
      getPrDrainDeps: () => ({
        watchDir,
        locks: new PathMutexRegistry(),
        scanBindings,
        resolveRuntime: () => secondary,
        isSessionLive: () => false,
        wakeSession: async () => ({ kind: 'unavailable' as const }),
        admitPrompt: async () => ({ deduplicated: false }),
        readPushedHeads: async () => undefined,
      }),
    });
    try {
      await handle?.drainNow(secondaryCwd);
      // The trusted non-primary workspace is scanned. The drain now scans every
      // watched workspace, so assert this one was reached rather than a count.
      expect(
        scanBindings.mock.calls.some(
          ([runtime]) => runtime.workspaceCwd === secondaryCwd,
        ),
      ).toBe(true);
      await expect(
        fsp.access(prWatchOwnerPath(watchDir)),
      ).resolves.toBeUndefined();
    } finally {
      handle?.dispose();
      await removeTempTree(watchDir);
      await removeTempTree(secondaryCwd);
    }
  });

  it('drainNow clears the resumed session Gone mark only when given its id', async () => {
    // The reset this seam exists for. Without the clear, a session excluded by
    // an earlier archive or worktree loss stays filtered out for the whole
    // rejoin horizon even after the user resumes it.
    const trustedRuntime = timerRuntime('trusted', trustedCwd, true);
    const registry = createWorkspaceRegistry([trustedRuntime]);
    await seedPendingBinding(trustedRuntime, SESSION_A, 42);
    const watchDir = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-pr-watch-drain-now-gone-'),
    );
    const clock = Date.parse('2026-11-08T00:00:00.000Z');
    const identity = { host: 'github.com', repo: 'o/r', number: 42 };
    await writePrWatchState(watchDir, identity, {
      pr: identity,
      observedAt: new Date(clock).toISOString(),
      state: 'open',
      headSha: 'a'.repeat(40),
      checks: 'passing',
      pending: [
        {
          type: 'ci_failure',
          key: 'k-drain-now-gone',
          summary: 'CI failing',
          detectedAt: new Date(clock).toISOString(),
        },
      ],
    });
    let live = false;
    const wakeSession = vi.fn(async () => ({ kind: 'gone' as const }));
    const admitPrompt = vi.fn(async () => ({ deduplicated: false }));
    const handle = startSessionPrRefreshTimer({
      workspaceRegistry: registry,
      env: {},
      now: () => clock,
      observationEnabled: true,
      getPrDrainDeps: () => ({
        watchDir,
        locks: new PathMutexRegistry(),
        scanBindings: async () => ({
          bindings: [
            {
              sessionId: SESSION_A,
              workspaceCwd: trustedCwd,
              prs: [{ number: 42, url: 'https://github.com/o/r/pull/42' }],
            },
          ],
          partial: false,
        }),
        resolveRuntime: () => trustedRuntime,
        isSessionLive: () => live,
        wakeSession,
        admitPrompt,
        readPushedHeads: async () => undefined,
        // The drain reads its own `now ?? Date.now`. Without this the fixture's
        // literal detectedAt ages against the real wall clock and the case
        // starts failing seven days after that date.
        now: () => clock,
      }),
    });
    const settle = async (): Promise<void> => {
      for (let i = 0; i < 20; i++) {
        await new Promise((resolve) => setImmediate(resolve));
      }
    };
    try {
      // Dormant and the wake reports Gone: the recipient is marked, not admitted.
      await handle?.drainNow(trustedCwd);
      await vi.waitFor(() => expect(wakeSession).toHaveBeenCalledTimes(1));
      await settle();
      expect(admitPrompt).not.toHaveBeenCalled();

      // The session is live again, but a drain that does not name it must still
      // respect the mark. If the mark had never been set this arm would admit,
      // so the pair below is self-proving rather than vacuous.
      live = true;
      await handle?.drainNow(trustedCwd);
      await settle();
      expect(admitPrompt).not.toHaveBeenCalled();

      // Naming the restored session clears the mark and delivers.
      await handle?.drainNow(trustedCwd, SESSION_A);
      await settle();
      expect(admitPrompt).toHaveBeenCalledTimes(1);
    } finally {
      handle?.dispose();
      await removeTempTree(watchDir);
    }
  });

  it('drainNow keeps a leader in another workspace ahead of a live local binder', async () => {
    // Recipient choice and the persisted delivered ring are global, while
    // coveragePartial gates only delete/drop. Scanning just the resumed
    // workspace would hide the more recent binder, deliver to the local one,
    // and record the key — consuming the transition the leader is owed.
    const cwdA = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-pr-watch-leader-a-'),
    );
    const cwdB = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-pr-watch-leader-b-'),
    );
    const runtimeA = timerRuntime('ws-a', cwdA, true);
    const runtimeB = timerRuntime('ws-b', cwdB, true, false);
    const registry = createWorkspaceRegistry([runtimeA, runtimeB]);
    const watchDir = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-pr-watch-leader-dir-'),
    );
    const clock = Date.parse('2026-11-08T00:00:00.000Z');
    const identity = { host: 'github.com', repo: 'o/r', number: 42 };
    const key = 'k-leader-other-workspace';
    await writePrWatchState(watchDir, identity, {
      pr: identity,
      observedAt: new Date(clock).toISOString(),
      state: 'open',
      headSha: 'a'.repeat(40),
      checks: 'passing',
      pending: [
        {
          type: 'ci_failure',
          key,
          summary: 'CI failing',
          detectedAt: new Date(clock).toISOString(),
        },
      ],
    });
    const prs = [{ number: 42, url: 'https://github.com/o/r/pull/42' }];
    const wakeSession = vi.fn(async () => ({
      kind: 'restored' as const,
      release: async () => {},
    }));
    const admitPrompt = vi.fn(
      async (
        _runtime: WorkspaceRuntime,
        _sessionId: string,
        _text: string,
        _key: string,
      ) => ({ deduplicated: false }),
    );
    const handle = startSessionPrRefreshTimer({
      workspaceRegistry: registry,
      env: {},
      now: () => clock,
      observationEnabled: true,
      getPrDrainDeps: () => ({
        watchDir,
        locks: new PathMutexRegistry(),
        scanBindings: async (runtime: WorkspaceRuntime) => ({
          bindings:
            runtime.workspaceCwd === cwdA
              ? [
                  {
                    sessionId: 'S_alt',
                    workspaceCwd: cwdA,
                    updatedAt: new Date(clock - 60_000).toISOString(),
                    prs,
                  },
                ]
              : [
                  {
                    sessionId: 'S_leader',
                    workspaceCwd: cwdB,
                    updatedAt: new Date(clock).toISOString(),
                    prs,
                  },
                ],
          partial: false,
        }),
        resolveRuntime: (cwd: string) => (cwd === cwdA ? runtimeA : runtimeB),
        // The leader is dormant, the local binder is live: only the complete
        // row set keeps the drain from preferring the live one.
        isSessionLive: (_runtime: WorkspaceRuntime, sessionId: string) =>
          sessionId === 'S_alt',
        wakeSession,
        admitPrompt,
        readPushedHeads: async () => undefined,
        now: () => clock,
      }),
    });
    try {
      await handle?.drainNow(cwdA);
      // The transition goes to the leader, not to the live local binder. With
      // a one-workspace row set the leader is invisible and this admission
      // would name S_alt instead, consuming what the leader is owed.
      await vi.waitFor(async () => {
        expect(wakeSession).toHaveBeenCalledWith('S_leader', cwdB);
        expect(admitPrompt).toHaveBeenCalledTimes(1);
        expect(admitPrompt.mock.calls[0]?.[1]).toBe('S_leader');
        const after = await readPrWatchState(watchDir, identity);
        expect(after.kind).toBe('state');
        if (after.kind !== 'state') throw new Error('unreachable');
        expect(after.state.delivered ?? []).toContain(key);
      });
    } finally {
      handle?.dispose();
      await removeTempTree(watchDir);
      await removeTempTree(cwdA);
      await removeTempTree(cwdB);
    }
  });

  it('threads the language into the listing write producer', async () => {
    // The listing write is the second summary producer. Pin the hop directly:
    // the timer's watchSeam must carry watchDeps.language into prWatch.language
    // and from there into the detector. A lost hop persists an English
    // state_change while the view producer persists zh, and the drain passes
    // the persisted summary through verbatim.
    const trustedRuntime = timerRuntime('trusted', trustedCwd, true);
    const registry = createWorkspaceRegistry([trustedRuntime]);
    await seedPendingBinding(trustedRuntime, SESSION_A, 42);
    const watchDir = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-pr-watch-listing-lang-'),
    );
    const identity = { host: 'github.com', repo: 'o/r', number: 42 };
    const now = () => Date.parse('2026-11-08T00:00:00.000Z');
    await writePrWatchState(watchDir, identity, {
      pr: identity,
      state: 'open',
      headSha: 'a'.repeat(40),
      checks: 'passing',
      observedAt: '2026-11-07T00:00:00.000Z',
    });
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(42, 'closed')],
    });
    const observation = await import('./pr-watch-observation.js');
    const detect = vi.spyOn(observation, 'detectPrTransitions');
    vi.useFakeTimers();
    const handle = startSessionPrRefreshTimer({
      workspaceRegistry: registry,
      env: {},
      now,
      observationEnabled: true,
      getPrWatchDeps: () => ({
        watchDir,
        locks: new PathMutexRegistry(),
        allowedHosts: new Set(['github.com']),
        language: 'zh' as const,
        viewPullRequest: async (url: string) => ({
          kind: 'ok' as const,
          view: {
            url,
            title: 'PR 42',
            headSha: 'a'.repeat(40),
            state: 'open' as const,
            checks: 'passing' as const,
            failingChecks: [] as string[],
          },
        }),
        now,
      }),
    });
    try {
      await vi.advanceTimersByTimeAsync(60_000);
      await vi.waitFor(() => {
        expect(detect).toHaveBeenCalled();
      });
      // Each listing-write call carries the language. The filter keeps only
      // the closed-PR observations, which this fixture produces from the
      // listing alone; the view producer is pinned by
      // pr-watch-drain.scenario.test.ts.
      const listingCalls = detect.mock.calls.filter(
        (c) =>
          c[2] !== undefined && (c[2] as { state: string }).state === 'closed',
      );
      expect(listingCalls.length).toBeGreaterThan(0);
      for (const call of listingCalls) {
        expect(call[5]).toBe('zh');
      }
    } finally {
      handle?.dispose();
      detect.mockRestore();
      await removeTempTree(watchDir);
    }
  });

  it('threads the watch log into the listing write seam', async () => {
    const trustedRuntime = timerRuntime('trusted', trustedCwd, true);
    const registry = createWorkspaceRegistry([trustedRuntime]);
    await seedPendingBinding(trustedRuntime, SESSION_A, 42);
    const watchDir = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-pr-watch-log-seam-'),
    );
    // A directory where the watch file belongs makes every read fail. The
    // observation logs its own wording and skips; only the listing write says
    // "listing write skipped", so asserting that substring cannot be satisfied
    // by the observation's log alone.
    const identity = { host: 'github.com', repo: 'o/r', number: 42 };
    await fsp.mkdir(prWatchFilePath(watchDir, identity));
    const logged: string[] = [];
    const now = () => Date.parse('2026-11-08T00:00:00.000Z');
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(42, 'closed')],
    });
    vi.useFakeTimers();
    const handle = startSessionPrRefreshTimer({
      workspaceRegistry: registry,
      env: {},
      now,
      observationEnabled: true,
      getPrWatchDeps: () => ({
        watchDir,
        locks: new PathMutexRegistry(),
        allowedHosts: new Set(['github.com']),
        viewPullRequest: async (url: string) => ({
          kind: 'ok' as const,
          view: {
            url,
            title: 'PR 42',
            headSha: 'a'.repeat(40),
            state: 'open' as const,
            checks: 'passing' as const,
            failingChecks: [] as string[],
          },
        }),
        now,
        log: (m: string) => logged.push(m),
      }),
    });
    try {
      await vi.advanceTimersByTimeAsync(60_000);
      await vi.waitFor(() => {
        expect(logged.some((m) => m.includes('listing write skipped'))).toBe(
          true,
        );
      });
    } finally {
      handle?.dispose();
      await removeTempTree(watchDir);
    }
  });

  it('never watches when no PR-watch deps are provisioned', async () => {
    const trustedRuntime = timerRuntime('trusted', trustedCwd, true);
    const registry = createWorkspaceRegistry([trustedRuntime]);
    await seedPendingBinding(trustedRuntime, SESSION_A);
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(42, 'open')],
    });
    const getPrWatchDeps = vi.fn(() => undefined);
    const store = await import('./pr-watch-store.js');
    const claim = vi.spyOn(store, 'claimPrWatchOwnership');
    const write = vi.spyOn(store, 'writePrWatchState');
    vi.useFakeTimers();

    const handle = startSessionPrRefreshTimer({
      workspaceRegistry: registry,
      env: {},
      getPrWatchDeps,
    });
    try {
      await vi.advanceTimersByTimeAsync(60_000); // crosses the first-run delay
      await vi.waitFor(() => {
        expect(fetchGitHubPullRequestsMock).toHaveBeenCalled();
      });
      // Enablement is deps presence: the tick consults the seam, finds it
      // unprovisioned, and does nothing further. Pin each named effect, not
      // just the seam read — a claim or a write would otherwise pass silently.
      expect(getPrWatchDeps).toHaveBeenCalled();
      expect(claim).not.toHaveBeenCalled();
      expect(write).not.toHaveBeenCalled();
    } finally {
      handle?.dispose();
      claim.mockRestore();
      write.mockRestore();
    }
  });

  it('stopWatch reads no watch seam while no watch deps are provisioned', async () => {
    const trustedRuntime = timerRuntime('trusted', trustedCwd, true);
    const registry = createWorkspaceRegistry([trustedRuntime]);
    const getPrWatchDeps = vi.fn(() => undefined);
    const getPrDrainDeps = vi.fn(() => undefined);
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [],
    });
    vi.useFakeTimers();
    const handle = startSessionPrRefreshTimer({
      workspaceRegistry: registry,
      env: {},
      getPrWatchDeps,
      getPrDrainDeps,
    });
    try {
      await vi.advanceTimersByTimeAsync(60_000);
      getPrWatchDeps.mockClear();
      getPrDrainDeps.mockClear();
      const store = await import('./pr-watch-store.js');
      const release = vi.spyOn(store, 'releaseOwnedPrWatch');
      await handle?.stopWatch();
      // Shutdown must not read a seam the off state never reads, nor even
      // attempt to release an owner record this daemon never claimed.
      expect(getPrWatchDeps).not.toHaveBeenCalled();
      expect(getPrDrainDeps).not.toHaveBeenCalled();
      expect(release).not.toHaveBeenCalled();
      release.mockRestore();
    } finally {
      handle?.dispose();
    }
  });

  it('stopWatch stops the refresh timer while no watch deps are provisioned', async () => {
    // The off path's early return calls the same dispose(); pin it by effect.
    // Stop before any tick runs, like 'stops ticking after dispose' — once a
    // sweep is in flight its `running` guard skips later ticks under fake
    // timers, so a post-sweep count would not distinguish armed from stopped.
    const trustedRuntime = timerRuntime('trusted', trustedCwd, true);
    const registry = createWorkspaceRegistry([trustedRuntime]);
    await seedPendingBinding(trustedRuntime, SESSION_A);
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(42, 'merged')],
    });
    vi.useFakeTimers();
    const handle = startSessionPrRefreshTimer({
      workspaceRegistry: registry,
      env: {},
      getPrWatchDeps: () => undefined,
      getPrDrainDeps: () => undefined,
    });
    try {
      await handle?.stopWatch();
      // Far past the first-run delay and many default intervals: a still-armed
      // timer would have swept long before this point.
      await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000);
      expect(fetchGitHubPullRequestsMock).not.toHaveBeenCalled();
    } finally {
      handle?.dispose();
    }
  });

  it('stopWatch releases the owner record after the watch has run', async () => {
    const trustedRuntime = timerRuntime('trusted', trustedCwd, true);
    const registry = createWorkspaceRegistry([trustedRuntime]);
    await seedPendingBinding(trustedRuntime, SESSION_A, 42);
    const watchDir = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-pr-watch-stop-'),
    );
    const now = () => Date.parse('2026-11-08T00:00:00.000Z');
    const view = vi.fn(async (url: string) => ({
      kind: 'ok' as const,
      view: {
        url,
        title: 'PR 42',
        headSha: 'a'.repeat(40),
        state: 'open' as const,
        checks: 'passing' as const,
        failingChecks: [] as string[],
      },
    }));
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [],
    });
    vi.useFakeTimers();
    const handle = startSessionPrRefreshTimer({
      workspaceRegistry: registry,
      env: { QWEN_SESSION_PR_REFRESH_MINUTES: '1' },
      now,
      observationEnabled: true,
      getPrWatchDeps: () => ({
        watchDir,
        locks: new PathMutexRegistry(),
        allowedHosts: new Set(['github.com']),
        viewPullRequest: view,
        now,
      }),
    });
    try {
      await vi.advanceTimersByTimeAsync(60_000);
      // The observation claimed the watch; shutdown must hand it back.
      await vi.waitFor(async () => {
        expect(
          (
            await readPrWatchState(watchDir, {
              host: 'github.com',
              repo: 'o/r',
              number: 42,
            })
          ).kind,
        ).toBe('state');
      });
      await handle?.stopWatch();
      await expect(fsp.access(prWatchOwnerPath(watchDir))).rejects.toThrow();
      // Pin the stop-timer arm by its effect, not its mechanism: three more
      // intervals must produce no further view or listing, and must not
      // re-claim the record this daemon just handed back.
      const viewsAtStop = view.mock.calls.length;
      const listingsAtStop = fetchGitHubPullRequestsMock.mock.calls.length;
      expect(viewsAtStop).toBeGreaterThan(0);
      await vi.advanceTimersByTimeAsync(3 * 60_000);
      expect(view.mock.calls.length).toBe(viewsAtStop);
      expect(fetchGitHubPullRequestsMock.mock.calls.length).toBe(
        listingsAtStop,
      );
      await expect(fsp.access(prWatchOwnerPath(watchDir))).rejects.toThrow();
    } finally {
      handle?.dispose();
      await removeTempTree(watchDir);
    }
  });

  it('stopWatch keeps the owner record while an observation is in flight', async () => {
    // The observation holds the claim for the whole tick, but it is not drain
    // work: the drain state cannot see it. Releasing on drain-idle alone would
    // let a successor claim and deliver while this daemon is still viewing.
    const trustedRuntime = timerRuntime('trusted', trustedCwd, true);
    const registry = createWorkspaceRegistry([trustedRuntime]);
    await seedPendingBinding(trustedRuntime, SESSION_A, 42);
    const watchDir = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-pr-watch-stop-inflight-'),
    );
    const now = () => Date.parse('2026-11-08T00:00:00.000Z');
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [],
    });
    let openView: () => void = () => {};
    const viewGate = new Promise<void>((resolve) => {
      openView = resolve;
    });
    let viewStarted: () => void = () => {};
    const started = new Promise<void>((resolve) => {
      viewStarted = resolve;
    });
    vi.useFakeTimers();
    const handle = startSessionPrRefreshTimer({
      workspaceRegistry: registry,
      env: { QWEN_SESSION_PR_REFRESH_MINUTES: '1' },
      now,
      observationEnabled: true,
      getPrWatchDeps: () => ({
        watchDir,
        locks: new PathMutexRegistry(),
        allowedHosts: new Set(['github.com']),
        viewPullRequest: async (url: string) => {
          viewStarted();
          await viewGate;
          return {
            kind: 'ok' as const,
            view: {
              url,
              title: 'PR 42',
              headSha: 'a'.repeat(40),
              state: 'open' as const,
              checks: 'passing' as const,
              failingChecks: [] as string[],
            },
          };
        },
        now,
      }),
    });
    try {
      await vi.advanceTimersByTimeAsync(60_000);
      // Parked mid-view: the claim is held, no drain tick has started.
      await started;
      let stopped = false;
      const stopping = handle?.stopWatch().then(() => {
        stopped = true;
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(stopped).toBe(false);
      await expect(
        fsp.access(prWatchOwnerPath(watchDir)),
      ).resolves.toBeUndefined();
      openView();
      await vi.advanceTimersByTimeAsync(1_000);
      await stopping;
      await expect(fsp.access(prWatchOwnerPath(watchDir))).rejects.toThrow();
    } finally {
      handle?.dispose();
      await removeTempTree(watchDir);
    }
  });

  it('stopWatch waits for a restore the tick dispatches after shutdown began', async () => {
    // The full combination: shutdown lands mid-observation, the tick then
    // enters the drain and dispatches a dormant restore that outlives it.
    // Drain-idle sampled alongside the tick is already true, so the record
    // would be released while that restore is still admitting.
    const trustedRuntime = timerRuntime('trusted', trustedCwd, true);
    const registry = createWorkspaceRegistry([trustedRuntime]);
    await seedPendingBinding(trustedRuntime, SESSION_A, 42);
    const watchDir = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-pr-watch-stop-restore-'),
    );
    const clock = Date.parse('2026-11-08T00:00:00.000Z');
    const now = () => clock;
    const identity = { host: 'github.com', repo: 'o/r', number: 42 };
    await writePrWatchState(watchDir, identity, {
      pr: identity,
      observedAt: new Date(clock).toISOString(),
      state: 'open',
      headSha: 'a'.repeat(40),
      checks: 'passing',
      pending: [
        {
          type: 'ci_failure',
          key: 'k-stop-restore',
          summary: 'CI failing',
          detectedAt: new Date(clock).toISOString(),
        },
      ],
    });
    let openView: () => void = () => {};
    const viewGate = new Promise<void>((resolve) => {
      openView = resolve;
    });
    let viewStarted: () => void = () => {};
    const started = new Promise<void>((resolve) => {
      viewStarted = resolve;
    });
    let openWake: () => void = () => {};
    const wakeGate = new Promise<void>((resolve) => {
      openWake = resolve;
    });
    const wakeSession = vi.fn(() =>
      wakeGate.then(() => ({
        kind: 'restored' as const,
        release: async () => {},
      })),
    );
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [],
    });
    vi.useFakeTimers();
    const handle = startSessionPrRefreshTimer({
      workspaceRegistry: registry,
      env: { QWEN_SESSION_PR_REFRESH_MINUTES: '1' },
      now,
      observationEnabled: true,
      getPrWatchDeps: () => ({
        watchDir,
        locks: new PathMutexRegistry(),
        allowedHosts: new Set(['github.com']),
        viewPullRequest: async (url: string) => {
          viewStarted();
          await viewGate;
          return {
            kind: 'ok' as const,
            view: {
              url,
              title: 'PR 42',
              headSha: 'a'.repeat(40),
              state: 'open' as const,
              checks: 'passing' as const,
              failingChecks: [] as string[],
            },
          };
        },
        now,
      }),
      getPrDrainDeps: () => ({
        watchDir,
        locks: new PathMutexRegistry(),
        scanBindings: async () => ({
          bindings: [
            {
              sessionId: SESSION_A,
              workspaceCwd: trustedCwd,
              prs: [{ number: 42, url: 'https://github.com/o/r/pull/42' }],
            },
          ],
          partial: false,
        }),
        resolveRuntime: () => trustedRuntime,
        isSessionLive: () => false,
        wakeSession,
        admitPrompt: async () => ({ deduplicated: false }),
        readPushedHeads: async () => undefined,
        now,
      }),
    });
    try {
      await vi.advanceTimersByTimeAsync(60_000);
      await started;
      let stopped = false;
      const stopping = handle?.stopWatch().then(() => {
        stopped = true;
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(stopped).toBe(false);
      // Let the observation finish and the tick run on into the drain. The
      // state sweep below is only reached once the drain tick has returned.
      openView();
      await vi.waitFor(() => {
        expect(fetchGitHubPullRequestsMock).toHaveBeenCalled();
      });
      await vi.waitFor(() => expect(wakeSession).toHaveBeenCalledTimes(1));
      await vi.advanceTimersByTimeAsync(0);
      // The tick is over, its restore is not: the record must still be held.
      expect(stopped).toBe(false);
      await expect(
        fsp.access(prWatchOwnerPath(watchDir)),
      ).resolves.toBeUndefined();
      openWake();
      await vi.advanceTimersByTimeAsync(1_000);
      await stopping;
      await expect(fsp.access(prWatchOwnerPath(watchDir))).rejects.toThrow();
    } finally {
      handle?.dispose();
      await removeTempTree(watchDir);
    }
  });

  it('never reads the PR-drain deps while no watch deps are provisioned', async () => {
    const trustedRuntime = timerRuntime('trusted', trustedCwd, true);
    const registry = createWorkspaceRegistry([trustedRuntime]);
    await seedPendingBinding(trustedRuntime, SESSION_A);
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(42, 'open')],
    });
    const getPrDrainDeps = vi.fn(() => undefined);
    vi.useFakeTimers();

    const handle = startSessionPrRefreshTimer({
      workspaceRegistry: registry,
      env: {},
      getPrDrainDeps,
    });
    await vi.advanceTimersByTimeAsync(60_000); // crosses the first-run delay
    await vi.waitFor(() => {
      expect(fetchGitHubPullRequestsMock).toHaveBeenCalled();
    });
    // No deps are provisioned: the drain seam is never read (no drain, no
    // admission, no restore, no deletion), exactly like the observation seam.
    expect(getPrDrainDeps).not.toHaveBeenCalled();
    handle?.dispose();
  });

  it('drains the tick transitions behind the same gate, only for covered workspaces', async () => {
    const untrustedPrimary = timerRuntime('up', untrustedCwd, false, true);
    const trustedNonPrimary = timerRuntime('tn', trustedCwd, true, false);
    const unCwd = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-pr-timer-un-'),
    );
    const untrustedNonPrimary = timerRuntime('un', unCwd, false, false);
    const registry = createWorkspaceRegistry([
      untrustedPrimary,
      trustedNonPrimary,
      untrustedNonPrimary,
    ]);
    await seedPendingBinding(trustedNonPrimary, SESSION_A, 42);
    const watchDir = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-pr-watch-drain-timer-'),
    );
    const clock = Date.parse('2026-11-08T00:00:00.000Z');
    const now = () => clock;
    const identity = { host: 'github.com', repo: 'o/r', number: 42 };
    // The transition the observation queues; the view below reports the same
    // head, so the observation preserves it and the drain delivers it.
    await writePrWatchState(watchDir, identity, {
      pr: identity,
      observedAt: new Date(clock).toISOString(),
      state: 'open',
      headSha: 'a'.repeat(40),
      checks: 'passing',
      pending: [
        {
          type: 'ci_failure',
          key: 'k-timer-drain',
          summary: 'CI failing',
          detectedAt: new Date(clock).toISOString(),
        },
      ],
    });
    const locks = new PathMutexRegistry();
    const view = vi.fn(async (url: string) => ({
      kind: 'ok' as const,
      view: {
        url,
        title: 'PR 42',
        headSha: 'a'.repeat(40),
        state: 'open' as const,
        checks: 'passing' as const,
        failingChecks: [] as string[],
      },
    }));
    const scanBindings = vi.fn(async (runtime: WorkspaceRuntime) => ({
      bindings: runtime.trusted
        ? [
            {
              sessionId: SESSION_A,
              workspaceCwd: runtime.workspaceCwd,
              prs: [{ number: 42, url: 'https://github.com/o/r/pull/42' }],
            },
          ]
        : [],
      partial: false,
    }));
    const admitPrompt = vi.fn(
      async (
        _runtime: WorkspaceRuntime,
        _sessionId: string,
        _promptText: string,
        _idempotencyKey: string,
      ) => ({ deduplicated: false }),
    );
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [],
    });
    vi.useFakeTimers();

    const handle = startSessionPrRefreshTimer({
      workspaceRegistry: registry,
      env: { QWEN_SESSION_PR_REFRESH_MINUTES: '1' },
      now,
      observationEnabled: true,
      getPrWatchDeps: () => ({
        watchDir,
        locks,
        allowedHosts: new Set(['github.com']),
        viewPullRequest: view,
        now,
      }),
      getPrDrainDeps: () => ({
        watchDir,
        locks,
        scanBindings,
        resolveRuntime: (cwd: string) =>
          [untrustedPrimary, trustedNonPrimary].find(
            (r) => r.workspaceCwd === cwd,
          ),
        isSessionLive: () => true,
        wakeSession: async () => ({ kind: 'unavailable' as const }),
        admitPrompt,
        readPushedHeads: async () => undefined,
        now,
      }),
    });
    try {
      await vi.advanceTimersByTimeAsync(60_000);
      await vi.waitFor(() => {
        expect(admitPrompt).toHaveBeenCalledTimes(1);
      });
      await handle?.whenIdle();
      expect(admitPrompt.mock.calls[0][3]).toBe('k-timer-drain');
      // The drain sees the covered list (trusted plus primary), never the
      // untrusted non-primary workspace the timer filters out.
      const scannedCwds = scanBindings.mock.calls.map((c) => c[0].workspaceCwd);
      expect(scannedCwds).toContain(trustedCwd);
      expect(scannedCwds).toContain(untrustedCwd);
      expect(scannedCwds).not.toContain(unCwd);
      const stored = await readPrWatchState(watchDir, identity);
      expect(stored.kind).toBe('state');
      if (stored.kind === 'state') {
        expect(stored.state.pending).toBeUndefined();
        expect(stored.state.delivered).toContain('k-timer-drain');
      }
    } finally {
      handle?.dispose();
      await removeTempTree(watchDir);
      await removeTempTree(unCwd);
    }
  });

  it('observes before a slow refresh consumes the tick deadline', async () => {
    const trustedRuntime = timerRuntime('trusted', trustedCwd, true);
    const registry = createWorkspaceRegistry([trustedRuntime]);
    await seedPendingBinding(trustedRuntime, SESSION_A);
    const watchDir = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-pr-watch-timer-'),
    );
    let clock = 0;
    const now = () => clock;
    const view = vi.fn(async (url: string) => ({
      kind: 'ok' as const,
      view: {
        url,
        title: 'PR 42',
        headSha: 'a'.repeat(40),
        state: 'open' as const,
        checks: 'passing' as const,
        failingChecks: [] as string[],
      },
    }));
    // The old refresh's slim listing burns 40s, past the 30s observation
    // deadline (1-minute interval). Observation must run first to get views.
    fetchGitHubPullRequestsMock.mockImplementation(async () => {
      clock += 40_000;
      return { kind: 'ok', pullRequests: [] };
    });
    vi.useFakeTimers();

    const handle = startSessionPrRefreshTimer({
      workspaceRegistry: registry,
      env: { QWEN_SESSION_PR_REFRESH_MINUTES: '1' },
      now,
      observationEnabled: true,
      getPrWatchDeps: () => ({
        watchDir,
        locks: new PathMutexRegistry(),
        allowedHosts: new Set(['github.com']),
        viewPullRequest: view,
        now,
      }),
    });
    try {
      await vi.advanceTimersByTimeAsync(60_000); // crosses the first-run delay
      // Wait for BOTH: the refresh runs after the observation in the same tick,
      // so asserting it outside the wait races the awaits in between on a
      // saturated runner. The ordering is still pinned by the clock — were the
      // refresh first, its 40s would pass the 30s deadline and `view` would
      // never be called. The explicit timeout replaces waitFor's 1s default,
      // which also expired under load.
      await vi.waitFor(
        () => {
          expect(view).toHaveBeenCalled();
          expect(fetchGitHubPullRequestsMock).toHaveBeenCalled();
        },
        { timeout: OBSERVE_WAIT_MS },
      );
    } finally {
      handle?.dispose();
      await removeTempTree(watchDir);
    }
  });

  it('sweeps trusted workspaces and the untrusted primary, never the untrusted non-primary, and rotates the order each tick', async () => {
    // One primary (untrusted), a trusted non-primary, and an untrusted
    // non-primary. The filter `trusted || primary` must admit the first two
    // and exclude the third; each disjunct is load-bearing.
    const untrustedPrimary = timerRuntime('up', untrustedCwd, false, true);
    const trustedNonPrimary = timerRuntime('tn', trustedCwd, true, false);
    const unCwd = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-pr-timer-un-'),
    );
    const untrustedNonPrimary = timerRuntime('un', unCwd, false, false);
    const registry = createWorkspaceRegistry([
      untrustedPrimary,
      trustedNonPrimary,
      untrustedNonPrimary,
    ]);
    // Distinct PRs so the per-tick dedup does not collapse the workspaces.
    await seedPendingBinding(untrustedPrimary, SESSION_A, 42);
    await seedPendingBinding(trustedNonPrimary, SESSION_B, 43);
    await seedPendingBinding(untrustedNonPrimary, SESSION_A, 44);
    const watchDir = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-pr-watch-rotate-'),
    );
    let clock = 0;
    const now = () => clock;
    // Each view burns 40s, past the 30s half-interval deadline, so only the
    // FIRST workspace in the rotated order is viewed per tick. Rotation then
    // decides which workspace that is.
    const view = vi.fn(async (url: string) => {
      clock += 40_000;
      return {
        kind: 'ok' as const,
        view: {
          url,
          title: 'PR',
          headSha: 'a'.repeat(40),
          state: 'open' as const,
          checks: 'passing' as const,
          failingChecks: [] as string[],
        },
      };
    });
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [],
    });
    vi.useFakeTimers();

    const handle = startSessionPrRefreshTimer({
      workspaceRegistry: registry,
      env: { QWEN_SESSION_PR_REFRESH_MINUTES: '1' },
      now,
      observationEnabled: true,
      getPrWatchDeps: () => ({
        watchDir,
        locks: new PathMutexRegistry(),
        allowedHosts: new Set(['github.com']),
        viewPullRequest: view,
        now,
      }),
    });
    try {
      // Tick 1: rotation 0 → untrusted primary first, views PR 42.
      await vi.advanceTimersByTimeAsync(60_000);
      // The explicit timeout replaces waitFor's 1s default, which expires
      // under load on the contended macOS nightly hosts (same shape as the
      // sibling observation-order case above).
      await vi.waitFor(
        () => {
          expect(view).toHaveBeenCalledTimes(1);
        },
        { timeout: OBSERVE_WAIT_MS },
      );
      // Tick 1's refresh tail runs after the view and awaits real fs; the
      // re-entrancy guard silently skips the next interval while it is still
      // in flight (the race `sweepDone` documents). This tick commits no
      // sidecar, so the issue lookup that ends the tail is the signal.
      await vi.waitFor(
        () => {
          expect(fetchGitHubPullRequestIssuesMock).toHaveBeenCalledTimes(1);
        },
        { timeout: OBSERVE_WAIT_MS },
      );
      await vi.advanceTimersByTimeAsync(0);
      // Tick 2: rotation 1 → trusted non-primary first, views PR 43.
      // The re-entrancy guard skips an interval whose predecessor's refresh
      // tail is still in flight (real fs under load), and a skipped tick
      // does not advance the rotation counter — so keep advancing intervals
      // until the second view lands instead of assuming the very next one
      // runs; the executed tick's rotation is 1 either way, and the order
      // stays [42, 43]. advanceTimersByTimeAsync drains fake timers and
      // microtasks, so on its own every advance can run while tick()'s
      // `if (running) return` is still set and none of them advances the
      // rotation — dispatch 43599265724 (cli 1/3) ended at one view after
      // the full 30s. Yielding real macrotasks instead (MessageChannel, 10
      // per advance) is not enough either: measured on a host at load 14
      // and again at load 22, that variant still failed at ~30s, because
      // the tail's fs work needs wall time to finish, not just event-loop
      // turns. So pause on a real timer. The pause cannot itself start a
      // third tick: the fake clock is frozen while it runs, so no further
      // interval fires, and the guard skips the next advance's tick while
      // this one is still in flight. The loop reads the call count only
      // after the tick it just triggered has had real time to finish, and
      // exits on the second view.
      for (let i = 0; i < 40 && view.mock.calls.length < 2; i++) {
        await vi.advanceTimersByTimeAsync(60_000);
        await new Promise((resolve) => realSetTimeout(resolve, 200));
      }
      await vi.waitFor(
        () => {
          expect(view).toHaveBeenCalledTimes(2);
        },
        { timeout: SETTLE_WAIT_MS },
      );
      expect(view.mock.calls.map((call) => call[0])).toEqual([
        'https://github.com/o/r/pull/42',
        'https://github.com/o/r/pull/43',
      ]);
      // The untrusted non-primary's PR 44 is never viewed.
    } finally {
      handle?.dispose();
      await removeTempTree(watchDir);
      await removeTempTree(unCwd);
    }
  });

  it('sweeps only trusted workspaces after the first-run delay', async () => {
    const trustedRuntime = timerRuntime('trusted', trustedCwd, true);
    const untrustedRuntime = timerRuntime('untrusted', untrustedCwd, false);
    const registry = createWorkspaceRegistry([
      trustedRuntime,
      untrustedRuntime,
    ]);
    const trustedPrPath = await seedPendingBinding(trustedRuntime, SESSION_A);
    const untrustedPrPath = await seedPendingBinding(
      untrustedRuntime,
      SESSION_B,
    );
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(42, 'merged')],
    });
    vi.useFakeTimers();

    const handle = startSessionPrRefreshTimer({
      workspaceRegistry: registry,
      env: {},
    });
    expect(handle).toBeDefined();
    // The first sweep is delayed to stay out of boot's way.
    await vi.advanceTimersByTimeAsync(30_000);
    expect(fetchGitHubPullRequestsMock).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(30_000); // crosses the first-run delay
    await vi.waitFor(() => {
      expect(fetchGitHubPullRequestsMock).toHaveBeenCalledTimes(1);
    });
    expect(fetchGitHubPullRequestsMock).toHaveBeenCalledWith(
      trustedCwd,
      undefined,
      {
        state: 'all',
        limit: 500,
        slim: true,
        signal: expect.any(AbortSignal),
      },
    );
    await vi.waitFor(async () => {
      expect((await readSessionPrs(trustedPrPath))?.[0]?.state).toBe('merged');
    });
    // The untrusted workspace's sidecar must never be read or rewritten.
    expect((await readSessionPrs(untrustedPrPath))?.[0]?.state).toBe('open');

    handle?.dispose();
  });

  it('hands its daemonLog to the sweep so dropped snapshots are reported', async () => {
    // Pins the timer→sweep forward itself. The sweep's own suite passes a
    // logger directly, and the serve-entry assertion inspects a stubbed timer,
    // so neither covers this hop.
    const trustedRuntime = timerRuntime('trusted', trustedCwd, true);
    const registry = createWorkspaceRegistry([trustedRuntime]);
    const prPath = await seedPendingBinding(trustedRuntime, SESSION_A);
    await fsp.writeFile(
      prPath,
      JSON.stringify({
        prs: [
          {
            number: 42,
            url: 'https://github.com/o/r/pull/42',
            createdAt: '2026-08-20T00:00:00.000Z',
            state: 'open',
            issues: [19110],
          },
        ],
      }),
      'utf-8',
    );
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(42, 'open')],
    });
    const daemonLog = { warn: vi.fn() };
    vi.useFakeTimers();

    const handle = startSessionPrRefreshTimer({
      workspaceRegistry: registry,
      env: {},
      daemonLog: daemonLog as never,
    });
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.waitFor(() => {
      expect(daemonLog.warn).toHaveBeenCalledWith(
        'session PR sidecar dropped malformed field',
        { sessionId: SESSION_A, dropped: '#42 (issues)' },
      );
    });

    handle?.dispose();
  });

  it('skips an overlapping tick while a sweep is still running', async () => {
    const trustedRuntime = timerRuntime('trusted', trustedCwd, true);
    const registry = createWorkspaceRegistry([trustedRuntime]);
    const prPath = await seedPendingBinding(trustedRuntime, SESSION_A);
    let releaseFetch!: () => void;
    fetchGitHubPullRequestsMock.mockReturnValue(
      new Promise((resolve) => {
        releaseFetch = () =>
          resolve({ kind: 'ok', pullRequests: [pr(42, 'merged')] });
      }),
    );
    vi.useFakeTimers();

    const handle = startSessionPrRefreshTimer({
      workspaceRegistry: registry,
      env: { QWEN_SESSION_PR_REFRESH_MINUTES: '1' },
    });
    expect(handle).toBeDefined();

    // The first tick reaches the (hung) gh fetch and holds `running`; every
    // tick that lands while it is in flight must be skipped, not start a
    // second sweep.
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.waitFor(() => {
      expect(fetchGitHubPullRequestsMock).toHaveBeenCalledTimes(1);
    });
    await vi.advanceTimersByTimeAsync(3 * 60_000);
    expect(fetchGitHubPullRequestsMock).toHaveBeenCalledTimes(1);

    releaseFetch();
    await vi.waitFor(async () => {
      expect((await readSessionPrs(prPath))?.[0]?.state).toBe('merged');
    });
    handle?.dispose();
  });

  it('stops ticking after dispose', async () => {
    const trustedRuntime = timerRuntime('trusted', trustedCwd, true);
    const registry = createWorkspaceRegistry([trustedRuntime]);
    await seedPendingBinding(trustedRuntime, SESSION_A);
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(42, 'merged')],
    });
    vi.useFakeTimers();

    const handle = startSessionPrRefreshTimer({
      workspaceRegistry: registry,
      env: {},
    });
    expect(handle).toBeDefined();
    handle?.dispose();

    // Far past the first-run delay and several default intervals: a
    // still-armed timer would have swept long before this point.
    await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000);
    expect(fetchGitHubPullRequestsMock).not.toHaveBeenCalled();
  });

  it('commits every sweep under the archive lane resolved at tick time', async () => {
    const trustedRuntime = timerRuntime('trusted', trustedCwd, true);
    const registry = createWorkspaceRegistry([trustedRuntime]);
    const prPath = await seedPendingBinding(trustedRuntime, SESSION_A);
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(42, 'merged')],
    });
    // The daemon parks the coordinator on the serve app, which exists only
    // after the timer starts — so it is looked up per tick, not captured.
    const app: { archiveCoordinator?: SessionArchiveCoordinator } = {};
    const getArchiveCoordinator = vi.fn(() => app.archiveCoordinator);
    vi.useFakeTimers();

    const handle = startSessionPrRefreshTimer({
      workspaceRegistry: registry,
      env: {},
      getArchiveCoordinator,
    });
    app.archiveCoordinator = new SessionArchiveCoordinator();
    const runSharedMany = vi.spyOn(app.archiveCoordinator, 'runSharedMany');

    await vi.advanceTimersByTimeAsync(60_000);
    await vi.waitFor(async () => {
      expect((await readSessionPrs(prPath))?.[0]?.state).toBe('merged');
    });
    expect(getArchiveCoordinator).toHaveBeenCalled();
    expect(runSharedMany).toHaveBeenCalledWith(
      [SESSION_A],
      expect.any(Function),
    );

    handle?.dispose();
  });

  // Seeds `total` detailUrl-shaped pending bindings (all non-merged, so they
  // stay pending across sweeps) across ceil(total/10) sessions — one sidecar
  // caps at SESSION_PR_LIST_LIMIT — in a git repo whose origin is Aone, so
  // the sweep's platform detection keys on the a1 path.
  async function seedAoneTimerWorkspace(
    runtime: WorkspaceRuntime,
    total: number,
  ): Promise<void> {
    execSync('git init', { cwd: runtime.workspaceCwd, stdio: 'pipe' });
    execSync(
      'git remote add origin git@gitlab.alibaba-inc.com:jspt/agentic_coding.git',
      { cwd: runtime.workspaceCwd, stdio: 'pipe' },
    );
    const service = createWorkspaceRuntimeSessionService(runtime);
    const chatsDir = path.join(
      new Storage(runtime.workspaceCwd).getProjectDir(),
      'chats',
    );
    await fsp.mkdir(chatsDir, { recursive: true });
    let number = 1;
    let sessionIdx = 0;
    while (number <= total) {
      const sessionId = `00000000-0000-4000-8000-${String(300 + sessionIdx).padStart(12, '0')}`;
      sessionIdx += 1;
      await fsp.writeFile(
        path.join(chatsDir, `${sessionId}.jsonl`),
        `${JSON.stringify({
          uuid: `${sessionId}-user-1`,
          parentUuid: null,
          sessionId,
          timestamp: '2026-08-01T00:00:00.000Z',
          type: 'user',
          message: { role: 'user', parts: [{ text: 'hello' }] },
          cwd: runtime.workspaceCwd,
        })}\n`,
        'utf8',
      );
      const prPath = service.getPrSessionPathForArchiveState(
        sessionId,
        'active',
      );
      for (let i = 0; i < 10 && number <= total; i++, number++) {
        await upsertSessionPr(prPath, {
          number,
          url: `https://code.alibaba-inc.com/jspt/agentic_coding/codereview/${number}`,
        });
      }
    }
  }

  function attachTimerGuard(
    target: WorkspaceRuntime,
  ): WorkspaceGenerationGuard {
    const guard = createWorkspaceGenerationGuard();
    (target as { generationGuard?: WorkspaceGenerationGuard }).generationGuard =
      guard;
    return guard;
  }

  // The sweep's observable completion signal: the bridge notification fires
  // only after the LAST sidecar commit of the tick. Waiting on it before
  // crossing the next interval is what keeps these timer tests deterministic
  // under full-suite load — advancing the fake clock the instant the VIEW
  // count lands races the tick's real-fs commit tail, and the re-entrancy
  // guard then silently skips the next tick (intermittent red).
  const sweepDone = (runtime: WorkspaceRuntime, times: number): Promise<void> =>
    vi.waitFor(
      () => {
        expect(
          runtime.bridge.markSessionCatalogChanged as ReturnType<typeof vi.fn>,
        ).toHaveBeenCalledTimes(times);
      },
      { timeout: SETTLE_WAIT_MS },
    );

  it('rotates the Aone view window across timer ticks', async () => {
    // 30 pending (> the 25 cap): tick 1 must view the first window, tick 2
    // a DIFFERENT window — the timer advances sweepStart, so the union of
    // the two windows covers all 30. A dropped sweepStart passthrough (a
    // fixed prefix) would re-view the same first 25 both ticks.
    const total = 30;
    const runtime = timerRuntime('aone', trustedCwd, true);
    await seedAoneTimerWorkspace(runtime, total);
    const perTickViews: number[][] = [];
    let current: number[] = [];
    const view = vi.fn(async (_repoPath: string, id: number) => {
      current.push(id);
      return {
        number: id,
        url: `https://code.alibaba-inc.com/jspt/agentic_coding/codereview/${id}`,
        // Non-terminal: nothing leaves the pending set between ticks.
        state: 'open' as const,
      };
    });
    const backend: AoneMrBackend = { view };
    const registry = {
      listAll: () => [runtime],
    } as unknown as WorkspaceRegistry;
    vi.useFakeTimers();

    const handle = startSessionPrRefreshTimer({
      workspaceRegistry: registry,
      env: {},
      aoneBackend: backend,
    });

    await vi.advanceTimersByTimeAsync(60_000); // crosses the first-run delay
    await vi.waitFor(() => {
      expect(view).toHaveBeenCalledTimes(AONE_MAX_MR_VIEW_CALLS_PER_RUN);
    });
    await sweepDone(runtime, 1); // tick 1 fully committed before next tick
    perTickViews.push(current);
    current = [];

    await vi.advanceTimersByTimeAsync(5 * 60_000); // next interval
    await vi.waitFor(() => {
      expect(view).toHaveBeenCalledTimes(2 * AONE_MAX_MR_VIEW_CALLS_PER_RUN);
    });
    await sweepDone(runtime, 2);
    perTickViews.push(current);

    const union = new Set(perTickViews.flat());
    // Both windows together cover every pending number; a fixed prefix would
    // cap the union at the window size.
    expect(union.size).toBe(total);
    handle?.dispose();
  });

  it('prunes the sweep offset of a workspace removed from the registry', async () => {
    // If the offset survived removal, re-adding the workspace would resume the
    // stale window; pruning resets it to 0, so the re-added workspace's first
    // sweep re-views the first window (ids 21..25 included, which a stale
    // offset-25 window would skip).
    const total = 30;
    const runtime = timerRuntime('aone', trustedCwd, true);
    await seedAoneTimerWorkspace(runtime, total);
    const perTickViews: number[][] = [];
    let current: number[] = [];
    const view = vi.fn(async (_repoPath: string, id: number) => {
      current.push(id);
      return {
        number: id,
        url: `https://code.alibaba-inc.com/jspt/agentic_coding/codereview/${id}`,
        state: 'open' as const,
      };
    });
    const backend: AoneMrBackend = { view };
    const runtimes: WorkspaceRuntime[] = [runtime];
    const registry = {
      listAll: () => runtimes,
    } as unknown as WorkspaceRegistry;
    vi.useFakeTimers();

    const handle = startSessionPrRefreshTimer({
      workspaceRegistry: registry,
      env: {},
      aoneBackend: backend,
    });

    // Tick 1: workspace swept, offset advances past 0.
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.waitFor(() => {
      expect(view).toHaveBeenCalledTimes(AONE_MAX_MR_VIEW_CALLS_PER_RUN);
    });
    await sweepDone(runtime, 1); // tick 1 fully committed before removal
    perTickViews.push(current);
    current = [];

    // Tick 2: workspace removed → not swept, its offset must be pruned.
    runtimes.length = 0;
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    await vi.advanceTimersByTimeAsync(10);

    // Tick 3: workspace re-added → a pruned offset restarts at the first
    // window (ids 21..25 present); a stale offset would start mid-set.
    runtimes.push(runtime);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    await vi.waitFor(() => {
      expect(view).toHaveBeenCalledTimes(2 * AONE_MAX_MR_VIEW_CALLS_PER_RUN);
    });
    // Tick 3 re-views the first window, already 'open' from tick 1, so it
    // commits nothing and the catalog notification does not refire — wait on
    // the view count and let the tick's synchronous tail settle instead of
    // sweepDone.
    await vi.advanceTimersByTimeAsync(10);
    perTickViews.push(current);

    const readded = new Set(perTickViews[1]);
    expect(readded.size).toBe(AONE_MAX_MR_VIEW_CALLS_PER_RUN);
    for (const id of [21, 22, 23, 24, 25]) {
      expect(readded.has(id)).toBe(true);
    }
    handle?.dispose();
  });

  it('advances the rotation by the consumed count when the budget truncates', async () => {
    // R1-4 witness: the timer must advance the offset by however many views
    // the sweep actually STARTED (aoneConsumed), not the fixed cap. Each
    // fake view hangs for the full per-call timeout against the injected
    // clock, so the 60s budget truncates the window well below the cap; the
    // next sweep must then begin at the truncation point. Mutant
    // `sweepStart + AONE_MAX_MR_VIEW_CALLS_PER_RUN` would start the second
    // window cap positions ahead and leave the truncated tail unviewed.
    const total = 30;
    const runtime = timerRuntime('aone', trustedCwd, true);
    await seedAoneTimerWorkspace(runtime, total);
    const perTickViews: number[][] = [];
    let current: number[] = [];
    let clock = 0;
    const view = vi.fn(async (_repoPath: string, id: number) => {
      current.push(id);
      clock += 20_000; // each view burns the per-call timeout
      return {
        number: id,
        url: `https://code.alibaba-inc.com/jspt/agentic_coding/codereview/${id}`,
        state: 'open' as const,
      };
    });
    const backend: AoneMrBackend = { view };
    const registry = {
      listAll: () => [runtime],
    } as unknown as WorkspaceRegistry;
    vi.useFakeTimers();

    const handle = startSessionPrRefreshTimer({
      workspaceRegistry: registry,
      env: {},
      aoneBackend: backend,
      now: () => clock,
    });

    // Tick 1: budget admits far fewer views than the cap.
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.waitFor(() => {
      expect(view.mock.calls.length).toBeGreaterThan(0);
      expect(view.mock.calls.length).toBeLessThan(
        AONE_MAX_MR_VIEW_CALLS_PER_RUN,
      );
    });
    await sweepDone(runtime, 1);
    const consumed = current.length;
    expect(consumed).toBeLessThan(AONE_MAX_MR_VIEW_CALLS_PER_RUN);
    perTickViews.push(current);
    current = [];

    // Tick 2: must begin at the truncation point, not cap positions ahead.
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    await vi.waitFor(() => {
      expect(view.mock.calls.length).toBeGreaterThan(consumed);
    });
    await sweepDone(runtime, 2);
    perTickViews.push(current);

    // Pending numbers are the consecutive 1..30, so the window that begins
    // at the truncation offset picks up exactly where tick 1's window left
    // off. A cap-advance mutant would start the second window cap positions
    // ahead and leave a gap.
    expect(perTickViews[1][0]).toBe(
      perTickViews[0][perTickViews[0].length - 1] + 1,
    );
    handle?.dispose();
  });

  it('keeps the offset unmoved when a sweep throws, retrying the window', async () => {
    // R4-4 witness: a workspace whose sweep throws (non-draining) must keep
    // its offset so the next tick retries the same window. Mutant "advance
    // the offset in the catch / move the write into finally" would skip the
    // failed window. Tick 1 views window 1; tick 2 throws (generation guard
    // closed); tick 3 must start where tick 1 left off (offset 25), not cap
    // positions further ahead.
    const total = 30;
    const runtime = timerRuntime('aone', trustedCwd, true);
    await seedAoneTimerWorkspace(runtime, total);
    const perTickViews: number[][] = [];
    let current: number[] = [];
    const view = vi.fn(async (_repoPath: string, id: number) => {
      current.push(id);
      return {
        number: id,
        url: `https://code.alibaba-inc.com/jspt/agentic_coding/codereview/${id}`,
        state: 'open' as const,
      };
    });
    const backend: AoneMrBackend = { view };
    const registry = {
      listAll: () => [runtime],
    } as unknown as WorkspaceRegistry;
    vi.useFakeTimers();

    const handle = startSessionPrRefreshTimer({
      workspaceRegistry: registry,
      env: {},
      aoneBackend: backend,
    });

    // Tick 1: window 1 viewed, offset advances to 25.
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.waitFor(() => {
      expect(view).toHaveBeenCalledTimes(AONE_MAX_MR_VIEW_CALLS_PER_RUN);
    });
    await sweepDone(runtime, 1);
    perTickViews.push(current);
    current = [];

    // Tick 2: guard closed → sweep throws non-draining → offset must NOT
    // advance. No new views fire. The guard assert sits AFTER the sweep's
    // real-fs sidecar scan, so wait on the assert itself — a spy on the
    // test-owned closed guard — before concluding the tick threw: asserting
    // the view count alone races the scan, and the guard can be re-opened
    // before the sweep reaches the assert, so no throw ever happens.
    const closedGuard = attachTimerGuard(runtime);
    closedGuard.close();
    const assertOpen = vi.spyOn(closedGuard, 'assertOpen');
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    await vi.waitFor(
      () => {
        expect(assertOpen).toHaveBeenCalled();
      },
      { timeout: SETTLE_WAIT_MS },
    );
    expect(view).toHaveBeenCalledTimes(AONE_MAX_MR_VIEW_CALLS_PER_RUN);

    // Tick 3: guard re-opened → sweep retries the window tick 1 left off at
    // (offset 25), not the window a cap-advance would have jumped to.
    attachTimerGuard(runtime);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    await vi.waitFor(() => {
      expect(view).toHaveBeenCalledTimes(2 * AONE_MAX_MR_VIEW_CALLS_PER_RUN);
    });
    await sweepDone(runtime, 2);
    perTickViews.push(current);

    // Offset stayed put across the thrown tick: tick 3's window picks up
    // exactly where tick 1's left off (pending numbers are the consecutive
    // 1..30). A cap-advance mutant would have jumped the window cap
    // positions ahead on the thrown tick.
    expect(perTickViews[1][0]).toBe(
      perTickViews[0][perTickViews[0].length - 1] + 1,
    );
    handle?.dispose();
  });

  it('releases the previous watchDir owner when getPrWatchDeps switches directories and passes coveragePartial to observation ticks (R3-3, R3-4 & R4-3)', async () => {
    const trustedRuntime = timerRuntime('trusted', trustedCwd, true);
    // Provide listWorkspaceSessions so scanWorkspaceBindings succeeds with
    // partial=false, making `coveragePartial` the SOLE arm blocking pruning (R4-3).
    trustedRuntime.bridge.listWorkspaceSessions = vi.fn(() => []);
    await seedPendingBinding(trustedRuntime, SESSION_A, 99);
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(99, 'merged')],
    });
    let drainingPresent = true;
    const registry = {
      listAll: () => [trustedRuntime],
      listAllEntries: () =>
        drainingPresent
          ? [
              { state: 'active', current: { runtime: trustedRuntime } },
              { state: 'draining', current: undefined },
            ]
          : [{ state: 'active', current: { runtime: trustedRuntime } }],
    } as unknown as WorkspaceRegistry;
    const watchDirA = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-pr-watch-switch-a-'),
    );
    const watchDirB = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-pr-watch-switch-b-'),
    );
    // Seed an existing watch file in watchDirA for an unrelated PR #42:
    // because registry coverage is partial (draining entry), an
    // observation-only tick must NOT prune it.
    const watchIdentity = { host: 'github.com', repo: 'o/r', number: 42 };
    await writePrWatchState(watchDirA, watchIdentity, {
      pr: watchIdentity,
      observedAt: '2026-11-10T00:00:00.000Z',
      state: 'open',
      headSha: 'a'.repeat(40),
      checks: 'passing',
    });
    let currentDir = watchDirA;
    const locks = new PathMutexRegistry();
    const getPrDrainDeps = vi.fn(() => undefined);
    vi.useFakeTimers();
    const handle = startSessionPrRefreshTimer({
      workspaceRegistry: registry,
      env: {},
      observationEnabled: true,
      getPrWatchDeps: () => ({
        watchDir: currentDir,
        locks,
        allowedHosts: new Set(['github.com']),
        drainEnabled: false,
        viewPullRequest: async (url: string) => ({
          kind: 'ok' as const,
          view: {
            url,
            title: 'PR',
            headSha: 'a'.repeat(40),
            state: 'open' as const,
            checks: 'passing' as const,
            failingChecks: [] as string[],
          },
        }),
      }),
      getPrDrainDeps,
    });
    try {
      await vi.advanceTimersByTimeAsync(60_000);
      await sweepDone(trustedRuntime, 1);
      await handle?.whenIdle();
      expect(existsSync(path.join(watchDirA, 'owner.pid'))).toBe(true);
      // Coverage is partial (only because of the draining entry) -> watch file preserved (R3-3 & R4-3).
      expect((await readPrWatchState(watchDirA, watchIdentity)).kind).toBe(
        'state',
      );

      // Contrastive check: once the draining entry finishes (full coverage),
      // the very next tick prunes the unbound watch file in watchDirA.
      drainingPresent = false;
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      await vi.waitFor(
        () => {
          expect(getPrDrainDeps).toHaveBeenCalledTimes(2);
        },
        { timeout: SETTLE_WAIT_MS },
      );
      await handle?.whenIdle();
      expect((await readPrWatchState(watchDirA, watchIdentity)).kind).toBe(
        'absent',
      );

      // Switch watchDir to watchDirB -> next tick releases watchDirA/owner.pid (R3-4).
      currentDir = watchDirB;
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      await vi.waitFor(
        () => {
          expect(getPrDrainDeps).toHaveBeenCalledTimes(3);
        },
        { timeout: SETTLE_WAIT_MS },
      );
      await handle?.whenIdle();
      expect(existsSync(path.join(watchDirB, 'owner.pid'))).toBe(true);
      expect(existsSync(path.join(watchDirA, 'owner.pid'))).toBe(false);
    } finally {
      await handle?.stopWatch();
      handle?.dispose();
      await removeTempTree(watchDirA);
      await removeTempTree(watchDirB);
    }
  });

  it('suppresses gap transition replay on the first tick after switching back to a watchDir (R4-8)', async () => {
    const trustedRuntime = timerRuntime('trusted', trustedCwd, true);
    trustedRuntime.bridge.listWorkspaceSessions = vi.fn(() => []);
    await seedPendingBinding(trustedRuntime, SESSION_A, 42);
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(42, 'open')],
    });
    const registry = {
      listAll: () => [trustedRuntime],
      listAllEntries: () => [
        { state: 'active', current: { runtime: trustedRuntime } },
      ],
    } as unknown as WorkspaceRegistry;
    const watchDirA = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-pr-watch-gap-a-'),
    );
    const watchDirB = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-pr-watch-gap-b-'),
    );
    const pr42 = { host: 'github.com', repo: 'o/r', number: 42 };
    // Seed a frozen baselined file in watchDirA (open, head 'a', passing).
    await writePrWatchState(watchDirA, pr42, {
      pr: pr42,
      observedAt: '2026-11-10T00:00:00.000Z',
      state: 'open',
      headSha: 'a'.repeat(40),
      checks: 'passing',
    });
    let currentDir = watchDirA;
    let currentHead = 'a'.repeat(40);
    let currentChecks: 'passing' | 'failing' = 'passing';
    const locks = new PathMutexRegistry();
    const getPrDrainDeps = vi.fn(() => undefined);
    vi.useFakeTimers();
    const handle = startSessionPrRefreshTimer({
      workspaceRegistry: registry,
      env: {},
      observationEnabled: true,
      getPrWatchDeps: () => ({
        watchDir: currentDir,
        locks,
        allowedHosts: new Set(['github.com']),
        eventsForHost: () =>
          currentDir === watchDirA
            ? new Set(['head_change', 'ci_failure'] as const)
            : new Set(),
        drainEnabled: currentDir === watchDirA,
        viewPullRequest: async (url: string) => ({
          kind: 'ok' as const,
          view: {
            url,
            title: 'PR 42',
            headSha: currentHead,
            state: 'open' as const,
            checks: currentChecks,
            failingChecks: currentChecks === 'failing' ? ['CI / unit'] : [],
          },
        }),
      }),
      getPrDrainDeps,
    });
    try {
      // Tick 1 on watchDirA: baseline open/head-a/passing.
      await vi.advanceTimersByTimeAsync(60_000);
      await vi.waitFor(
        () => {
          expect(getPrDrainDeps).toHaveBeenCalledTimes(1);
        },
        { timeout: SETTLE_WAIT_MS },
      );
      await handle?.whenIdle();

      // Switch to watchDirB (unsubscribed) while PR #42 advances head to 'b' and fails CI.
      currentDir = watchDirB;
      currentHead = 'b'.repeat(40);
      currentChecks = 'failing';
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      await vi.waitFor(
        () => {
          expect(getPrDrainDeps).toHaveBeenCalledTimes(2);
        },
        { timeout: SETTLE_WAIT_MS },
      );
      await handle?.whenIdle();

      // Switch back to watchDirA (subscribed): first tick refreshes watchDirA
      // to head-b/failing WITHOUT queuing stale gap transitions into pending.
      currentDir = watchDirA;
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      await vi.waitFor(
        () => {
          expect(getPrDrainDeps).toHaveBeenCalledTimes(3);
        },
        { timeout: SETTLE_WAIT_MS },
      );
      await handle?.whenIdle();
      const afterSwitchBack = await readPrWatchState(watchDirA, pr42);
      expect(afterSwitchBack.kind).toBe('state');
      if (afterSwitchBack.kind === 'state') {
        expect(afterSwitchBack.state.headSha).toBe('b'.repeat(40));
        expect(afterSwitchBack.state.checks).toBe('failing');
        expect(afterSwitchBack.state.pending ?? []).toEqual([]);
      }

      // Contrastive check: the NEXT tick in watchDirA detects genuine new
      // changes normally (suppression applies only to the first switch tick).
      currentHead = 'c'.repeat(40);
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      await vi.waitFor(
        () => {
          expect(getPrDrainDeps).toHaveBeenCalledTimes(4);
        },
        { timeout: SETTLE_WAIT_MS },
      );
      await handle?.whenIdle();
      const afterNextTick = await readPrWatchState(watchDirA, pr42);
      expect(afterNextTick.kind).toBe('state');
      if (afterNextTick.kind === 'state') {
        expect(afterNextTick.state.headSha).toBe('c'.repeat(40));
        expect(
          (afterNextTick.state.pending ?? []).some(
            (entry) => entry.type === 'head_change',
          ),
        ).toBe(true);
      }
    } finally {
      await handle?.stopWatch();
      handle?.dispose();
      await removeTempTree(watchDirA);
      await removeTempTree(watchDirB);
    }
  });

  it('does not record activeWatchDir when drainNow is blocked by a live foreign owner (C2 / F3)', async () => {
    const trustedRuntime = timerRuntime('trusted', trustedCwd, true);
    const registry = {
      listAll: () => [trustedRuntime],
      listAllEntries: () => [
        { state: 'active', current: { runtime: trustedRuntime } },
      ],
    } as unknown as WorkspaceRegistry;
    const watchDir = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-pr-watch-c2-blocked-'),
    );
    const sleeper = spawn(
      process.execPath,
      ['-e', 'setTimeout(() => {}, 30000)'],
      { stdio: 'ignore' },
    );
    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const scanBindings = vi.fn(async () => ({
      bindings: [],
      partial: false,
    }));
    const locks = new PathMutexRegistry();
    vi.useFakeTimers();
    const makeHandle = () =>
      startSessionPrRefreshTimer({
        workspaceRegistry: registry,
        env: {},
        observationEnabled: true,
        getPrDrainDeps: () => ({
          watchDir,
          locks,
          wakeDormant: false,
          scanBindings,
          resolveRuntime: () => trustedRuntime,
          isSessionLive: () => false,
          wakeSession: async () => ({ kind: 'unavailable' as const }),
          admitPrompt: async () => ({ deduplicated: false }),
          readPushedHeads: async () => undefined,
        }),
      });
    try {
      const childPid = sleeper.pid!;
      const childToken = readPidfileProcessToken(childPid);
      const foreignRecord = JSON.stringify({
        ...buildPrWatchOwnerRecord(),
        pid: childPid,
        procStart: childToken,
      });

      // Control arm (R6-3): this process legitimately claims the directory,
      // then a live foreign record appears before shutdown, so stopWatch DOES
      // attempt a release and DOES log the refusal. Without this arm the
      // negative assertion below would silently disarm if the log line were
      // ever reworded, because `releaseOwnedPrWatch` refuses to remove a
      // live foreign record either way.
      const owning = makeHandle();
      await owning?.drainNow(trustedCwd);
      expect(scanBindings).toHaveBeenCalled();
      await fsp.writeFile(prWatchOwnerPath(watchDir), foreignRecord);
      stderrSpy.mockClear();
      await owning?.stopWatch();
      const controlLogged = stderrSpy.mock.calls
        .map((c) => String(c[0]))
        .join('');
      expect(controlLogged).toContain('kept the owner record');
      owning?.dispose();

      // Blocked arm: the foreign record is already held, so the claim is
      // refused, activeWatchDir stays undefined and stopWatch takes the inert
      // path without attempting any release.
      scanBindings.mockClear();
      const blocked = makeHandle();
      await blocked?.drainNow(trustedCwd);
      expect(scanBindings).not.toHaveBeenCalled();

      stderrSpy.mockClear();
      await blocked?.stopWatch();
      const logged = stderrSpy.mock.calls.map((c) => String(c[0])).join('');
      expect(logged).not.toContain('kept the owner record');
      expect(existsSync(prWatchOwnerPath(watchDir))).toBe(true);
      expect(
        JSON.parse(await fsp.readFile(prWatchOwnerPath(watchDir), 'utf8')).pid,
      ).toBe(childPid);
      blocked?.dispose();
    } finally {
      sleeper.kill('SIGTERM');
      stderrSpy.mockRestore();
      await removeTempTree(watchDir);
    }
  });

  it('also suppresses gap state_change replay in recordListedPrStates when observation misses a PR on switch-back (R5-1)', async () => {
    const trustedRuntime = timerRuntime('trusted', trustedCwd, true);
    trustedRuntime.bridge.listWorkspaceSessions = vi.fn(() => []);
    await seedPendingBinding(trustedRuntime, SESSION_A, 42);
    let listedState: 'open' | 'closed' = 'open';
    fetchGitHubPullRequestsMock.mockImplementation(async () => ({
      kind: 'ok' as const,
      pullRequests: [pr(42, listedState)],
    }));
    const registry = {
      listAll: () => [trustedRuntime],
      listAllEntries: () => [
        { state: 'active', current: { runtime: trustedRuntime } },
      ],
    } as unknown as WorkspaceRegistry;
    const watchDirA = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-pr-watch-r51-a-'),
    );
    const watchDirB = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-pr-watch-r51-b-'),
    );
    const pr42 = { host: 'github.com', repo: 'o/r', number: 42 };
    await writePrWatchState(watchDirA, pr42, {
      pr: pr42,
      observedAt: '2026-11-10T00:00:00.000Z',
      state: 'open',
      headSha: 'a'.repeat(40),
      checks: 'passing',
    });
    let currentDir = watchDirA;
    let failView = false;
    const locks = new PathMutexRegistry();
    const getPrDrainDeps = vi.fn(() => undefined);
    vi.useFakeTimers();
    const handle = startSessionPrRefreshTimer({
      workspaceRegistry: registry,
      env: {},
      observationEnabled: true,
      getPrWatchDeps: () => ({
        watchDir: currentDir,
        locks,
        allowedHosts: new Set(['github.com']),
        eventsForHost: () =>
          currentDir === watchDirA
            ? new Set(['state_change'] as const)
            : new Set(),
        drainEnabled: currentDir === watchDirA,
        viewPullRequest: async (url: string) =>
          failView
            ? {
                kind: 'failed' as const,
                reason: 'gh_failed' as const,
                message: 'transient error',
              }
            : {
                kind: 'ok' as const,
                view: {
                  url,
                  title: 'PR 42',
                  headSha: 'a'.repeat(40),
                  state: 'open' as const,
                  checks: 'passing' as const,
                  failingChecks: [] as string[],
                },
              },
      }),
      getPrDrainDeps,
    });
    try {
      // Tick 1 on watchDirA: baseline open.
      await vi.advanceTimersByTimeAsync(60_000);
      await vi.waitFor(
        () => {
          expect(getPrDrainDeps).toHaveBeenCalledTimes(1);
        },
        { timeout: SETTLE_WAIT_MS },
      );
      await handle?.whenIdle();

      // Tick 2 on watchDirB (unsubscribed): PR remains open during tick 2,
      // then closes before tick 3 switches back to watchDirA.
      currentDir = watchDirB;
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      await vi.waitFor(
        () => {
          expect(getPrDrainDeps).toHaveBeenCalledTimes(2);
        },
        { timeout: SETTLE_WAIT_MS },
      );
      await handle?.whenIdle();

      // Tick 3 switches back to watchDirA: viewPullRequest fails so observation
      // skips PR #42, leaving recordListedPrStates to observe `closed` from
      // the listing. Suppression must also cover recordListedPrStates (R5-1).
      currentDir = watchDirA;
      failView = true;
      listedState = 'closed';
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      await vi.waitFor(
        () => {
          expect(getPrDrainDeps).toHaveBeenCalledTimes(3);
        },
        { timeout: SETTLE_WAIT_MS },
      );
      await handle?.whenIdle();

      const afterSwitchBack = await readPrWatchState(watchDirA, pr42);
      expect(afterSwitchBack.kind).toBe('state');
      if (afterSwitchBack.kind === 'state') {
        expect(afterSwitchBack.state.state).toBe('closed');
        expect(afterSwitchBack.state.pending ?? []).toEqual([]);
      }
    } finally {
      await handle?.stopWatch();
      handle?.dispose();
      await removeTempTree(watchDirA);
      await removeTempTree(watchDirB);
    }
  });

  it('keeps a key suppressed across ticks until its own first post-switch refresh (R6-1)', async () => {
    const trustedRuntime = timerRuntime('trusted', trustedCwd, true);
    trustedRuntime.bridge.listWorkspaceSessions = vi.fn(() => []);
    await seedPendingBinding(trustedRuntime, SESSION_A, 42);
    await seedPendingBinding(trustedRuntime, SESSION_A, 43);
    // The listing covers only #42, so #43 can only be refreshed by a view.
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(42, 'open')],
    });
    const registry = {
      listAll: () => [trustedRuntime],
      listAllEntries: () => [
        { state: 'active', current: { runtime: trustedRuntime } },
      ],
    } as unknown as WorkspaceRegistry;
    const watchDirA = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-pr-watch-r61-a-'),
    );
    const watchDirB = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-pr-watch-r61-b-'),
    );
    const pr42 = { host: 'github.com', repo: 'o/r', number: 42 };
    const pr43 = { host: 'github.com', repo: 'o/r', number: 43 };
    for (const identity of [pr42, pr43]) {
      await writePrWatchState(watchDirA, identity, {
        pr: identity,
        observedAt: '2026-11-10T00:00:00.000Z',
        state: 'open',
        headSha: 'a'.repeat(40),
        checks: 'passing',
      });
    }
    let currentDir = watchDirA;
    let currentHead = 'a'.repeat(40);
    // #43's view fails on the switch-back tick only, so its pre-switch baseline
    // survives that tick — the case a one-tick global flag would leak.
    let failViewFor43 = false;
    const locks = new PathMutexRegistry();
    const getPrDrainDeps = vi.fn(() => undefined);
    vi.useFakeTimers();
    const handle = startSessionPrRefreshTimer({
      workspaceRegistry: registry,
      env: {},
      observationEnabled: true,
      getPrWatchDeps: () => ({
        watchDir: currentDir,
        locks,
        allowedHosts: new Set(['github.com']),
        eventsForHost: () =>
          currentDir === watchDirA
            ? new Set(['head_change'] as const)
            : new Set(),
        drainEnabled: currentDir === watchDirA,
        viewPullRequest: async (url: string) => {
          if (failViewFor43 && url.endsWith('/43')) {
            return {
              kind: 'failed' as const,
              reason: 'gh_failed' as const,
              message: 'transient error',
            };
          }
          return {
            kind: 'ok' as const,
            view: {
              url,
              title: 'PR',
              headSha: currentHead,
              state: 'open' as const,
              checks: 'passing' as const,
              failingChecks: [] as string[],
            },
          };
        },
      }),
      getPrDrainDeps,
    });
    const advanceTick = async (expectedCalls: number): Promise<void> => {
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      await vi.waitFor(
        () => {
          expect(getPrDrainDeps).toHaveBeenCalledTimes(expectedCalls);
        },
        { timeout: SETTLE_WAIT_MS },
      );
      await handle?.whenIdle();
    };
    try {
      // Tick 1 on watchDirA: both keys baselined at head 'a'.
      await vi.advanceTimersByTimeAsync(60_000);
      await vi.waitFor(
        () => {
          expect(getPrDrainDeps).toHaveBeenCalledTimes(1);
        },
        { timeout: SETTLE_WAIT_MS },
      );
      await handle?.whenIdle();

      // Tick 2 on watchDirB (unsubscribed) while both PRs advance to head 'b'.
      currentDir = watchDirB;
      currentHead = 'b'.repeat(40);
      await advanceTick(2);

      // Tick 3 switches back to watchDirA: #42 refreshes silently, #43's view
      // fails and the listing does not cover it, so its baseline stays frozen.
      currentDir = watchDirA;
      failViewFor43 = true;
      await advanceTick(3);
      const refreshed42 = await readPrWatchState(watchDirA, pr42);
      expect(refreshed42.kind).toBe('state');
      if (refreshed42.kind === 'state') {
        expect(refreshed42.state.headSha).toBe('b'.repeat(40));
        expect(refreshed42.state.pending ?? []).toEqual([]);
      }
      const stillFrozen43 = await readPrWatchState(watchDirA, pr43);
      expect(stillFrozen43.kind).toBe('state');
      if (stillFrozen43.kind === 'state') {
        expect(stillFrozen43.state.headSha).toBe('a'.repeat(40));
      }

      // Tick 4: #43's view succeeds at last. Its first post-switch refresh must
      // still be silent — a one-tick flag would replay the gap's head_change.
      failViewFor43 = false;
      await advanceTick(4);
      const lateRefresh43 = await readPrWatchState(watchDirA, pr43);
      expect(lateRefresh43.kind).toBe('state');
      if (lateRefresh43.kind === 'state') {
        expect(lateRefresh43.state.headSha).toBe('b'.repeat(40));
        expect(lateRefresh43.state.pending ?? []).toEqual([]);
      }

      // Contrastive arm: the NEXT genuine change on #43 is detected normally,
      // so suppression ended with that key's own refresh rather than never.
      currentHead = 'c'.repeat(40);
      await advanceTick(5);
      const afterNewChange = await readPrWatchState(watchDirA, pr43);
      expect(afterNewChange.kind).toBe('state');
      if (afterNewChange.kind === 'state') {
        expect(afterNewChange.state.headSha).toBe('c'.repeat(40));
        expect(
          (afterNewChange.state.pending ?? []).some(
            (entry) => entry.type === 'head_change',
          ),
        ).toBe(true);
      }
    } finally {
      await handle?.stopWatch();
      handle?.dispose();
      await removeTempTree(watchDirA);
      await removeTempTree(watchDirB);
    }
  });

  it('survives an unlistable watch dir on switch, stays fail-closed and re-enumerates later', async () => {
    const trustedRuntime = timerRuntime('trusted', trustedCwd, true);
    trustedRuntime.bridge.listWorkspaceSessions = vi.fn(() => []);
    await seedPendingBinding(trustedRuntime, SESSION_A, 42);
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(42, 'open')],
    });
    const registry = {
      listAll: () => [trustedRuntime],
      listAllEntries: () => [
        { state: 'active', current: { runtime: trustedRuntime } },
      ],
    } as unknown as WorkspaceRegistry;
    const root = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-pr-watch-unlistable-'),
    );
    const watchDirA = path.join(root, 'a');
    const watchDirB = path.join(root, 'b');
    await fsp.mkdir(watchDirA, { recursive: true });
    await fsp.mkdir(watchDirB, { recursive: true });
    // A regular file in the parent path makes readdirSync throw ENOTDIR, which
    // `listPrWatchStateFiles` rethrows (only ENOENT is swallowed).
    const blocker = path.join(root, 'blocker');
    await fsp.writeFile(blocker, 'not a directory', 'utf8');
    const unlistableDir = path.join(blocker, 'sub');
    const pr42 = { host: 'github.com', repo: 'o/r', number: 42 };
    await writePrWatchState(watchDirA, pr42, {
      pr: pr42,
      observedAt: '2026-11-10T00:00:00.000Z',
      state: 'open',
      headSha: 'a'.repeat(40),
      checks: 'passing',
    });
    let currentDir = watchDirA;
    let currentHead = 'a'.repeat(40);
    const locks = new PathMutexRegistry();
    const getPrDrainDeps = vi.fn(() => undefined);
    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    vi.useFakeTimers();
    const handle = startSessionPrRefreshTimer({
      workspaceRegistry: registry,
      env: {},
      observationEnabled: true,
      getPrWatchDeps: () => ({
        watchDir: currentDir,
        locks,
        allowedHosts: new Set(['github.com']),
        eventsForHost: () =>
          currentDir === watchDirA
            ? new Set(['head_change'] as const)
            : new Set(),
        drainEnabled: currentDir === watchDirA,
        viewPullRequest: async (url: string) => ({
          kind: 'ok' as const,
          view: {
            url,
            title: 'PR 42',
            headSha: currentHead,
            state: 'open' as const,
            checks: 'passing' as const,
            failingChecks: [] as string[],
          },
        }),
      }),
      getPrDrainDeps,
    });
    const advanceTick = async (expectedCalls: number): Promise<void> => {
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      await vi.waitFor(
        () => {
          expect(getPrDrainDeps).toHaveBeenCalledTimes(expectedCalls);
        },
        { timeout: SETTLE_WAIT_MS },
      );
      await handle?.whenIdle();
    };
    try {
      await vi.advanceTimersByTimeAsync(60_000);
      await vi.waitFor(
        () => {
          expect(getPrDrainDeps).toHaveBeenCalledTimes(1);
        },
        { timeout: SETTLE_WAIT_MS },
      );
      await handle?.whenIdle();

      currentDir = watchDirB;
      currentHead = 'b'.repeat(40);
      await advanceTick(2);

      // The switch target cannot be listed. The tick must not reject, must log
      // the refusal, and must leave the frozen baseline untouched.
      currentDir = unlistableDir;
      stderrSpy.mockClear();
      await advanceTick(3);
      const logged = stderrSpy.mock.calls.map((c) => String(c[0])).join('');
      expect(logged).toContain('failed to list');
      const untouched = await readPrWatchState(watchDirA, pr42);
      expect(untouched.kind).toBe('state');
      if (untouched.kind === 'state') {
        expect(untouched.state.headSha).toBe('a'.repeat(40));
        expect(untouched.state.pending ?? []).toEqual([]);
      }

      // Back on a listable directory the enumeration succeeds again, so the
      // gap's head change is absorbed silently rather than replayed.
      currentDir = watchDirA;
      await advanceTick(4);
      const recovered = await readPrWatchState(watchDirA, pr42);
      expect(recovered.kind).toBe('state');
      if (recovered.kind === 'state') {
        expect(recovered.state.headSha).toBe('b'.repeat(40));
        expect(recovered.state.pending ?? []).toEqual([]);
      }

      // Contrastive arm: a later genuine change is detected normally.
      currentHead = 'c'.repeat(40);
      await advanceTick(5);
      const afterNewChange = await readPrWatchState(watchDirA, pr42);
      expect(afterNewChange.kind).toBe('state');
      if (afterNewChange.kind === 'state') {
        expect(
          (afterNewChange.state.pending ?? []).some(
            (entry) => entry.type === 'head_change',
          ),
        ).toBe(true);
      }
    } finally {
      await handle?.stopWatch();
      handle?.dispose();
      stderrSpy.mockRestore();
      await removeTempTree(root);
    }
  });
  it('keeps a listed key suppressed when the listing only carried its baseline forward (R5-1)', async () => {
    const trustedRuntime = timerRuntime('trusted', trustedCwd, true);
    trustedRuntime.bridge.listWorkspaceSessions = vi.fn(() => []);
    await seedPendingBinding(trustedRuntime, SESSION_A, 42);
    // The listing covers #42 on every tick, so it writes the file even when
    // the view fails — but a listing carries headSha/checks forward.
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(42, 'open')],
    });
    const registry = {
      listAll: () => [trustedRuntime],
      listAllEntries: () => [
        { state: 'active', current: { runtime: trustedRuntime } },
      ],
    } as unknown as WorkspaceRegistry;
    const watchDirA = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-pr-watch-r51-a-'),
    );
    const watchDirB = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-pr-watch-r51-b-'),
    );
    const pr42 = { host: 'github.com', repo: 'o/r', number: 42 };
    await writePrWatchState(watchDirA, pr42, {
      pr: pr42,
      observedAt: '2026-11-10T00:00:00.000Z',
      state: 'open',
      headSha: 'a'.repeat(40),
      checks: 'passing',
    });
    let currentDir = watchDirA;
    let currentHead = 'a'.repeat(40);
    let failView = false;
    const locks = new PathMutexRegistry();
    const getPrDrainDeps = vi.fn(() => undefined);
    vi.useFakeTimers();
    const handle = startSessionPrRefreshTimer({
      workspaceRegistry: registry,
      env: {},
      observationEnabled: true,
      getPrWatchDeps: () => ({
        watchDir: currentDir,
        locks,
        allowedHosts: new Set(['github.com']),
        eventsForHost: () =>
          currentDir === watchDirA
            ? new Set(['head_change', 'ci_failure'] as const)
            : new Set(),
        drainEnabled: currentDir === watchDirA,
        viewPullRequest: async (url: string) =>
          failView
            ? {
                kind: 'failed' as const,
                reason: 'gh_failed' as const,
                message: 'transient error',
              }
            : {
                kind: 'ok' as const,
                view: {
                  url,
                  title: 'PR 42',
                  headSha: currentHead,
                  state: 'open' as const,
                  checks: 'passing' as const,
                  failingChecks: [] as string[],
                },
              },
      }),
      getPrDrainDeps,
    });
    const advanceTick = async (expectedCalls: number): Promise<void> => {
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      await vi.waitFor(
        () => {
          expect(getPrDrainDeps).toHaveBeenCalledTimes(expectedCalls);
        },
        { timeout: SETTLE_WAIT_MS },
      );
      await handle?.whenIdle();
    };
    try {
      await vi.advanceTimersByTimeAsync(60_000);
      await vi.waitFor(
        () => {
          expect(getPrDrainDeps).toHaveBeenCalledTimes(1);
        },
        { timeout: SETTLE_WAIT_MS },
      );
      await handle?.whenIdle();

      // Gap: unsubscribed directory, head advances to 'b'.
      currentDir = watchDirB;
      currentHead = 'b'.repeat(40);
      await advanceTick(2);

      // Switch back with the view failing: only the listing writes #42, and it
      // carries the pre-switch head forward, so the key must stay suppressed.
      currentDir = watchDirA;
      failView = true;
      await advanceTick(3);
      const carried = await readPrWatchState(watchDirA, pr42);
      expect(carried.kind).toBe('state');
      if (carried.kind === 'state') {
        expect(carried.state.headSha).toBe('a'.repeat(40));
        expect(carried.state.pending ?? []).toEqual([]);
      }

      // The first successful view after the switch must still be silent.
      failView = false;
      await advanceTick(4);
      const refreshed = await readPrWatchState(watchDirA, pr42);
      expect(refreshed.kind).toBe('state');
      if (refreshed.kind === 'state') {
        expect(refreshed.state.headSha).toBe('b'.repeat(40));
        expect(refreshed.state.pending ?? []).toEqual([]);
      }

      // Contrastive arm: a later genuine change is detected normally.
      currentHead = 'c'.repeat(40);
      await advanceTick(5);
      const afterNewChange = await readPrWatchState(watchDirA, pr42);
      expect(afterNewChange.kind).toBe('state');
      if (afterNewChange.kind === 'state') {
        expect(
          (afterNewChange.state.pending ?? []).some(
            (entry) => entry.type === 'head_change',
          ),
        ).toBe(true);
      }
    } finally {
      await handle?.stopWatch();
      handle?.dispose();
      await removeTempTree(watchDirA);
      await removeTempTree(watchDirB);
    }
  });
  it('rebinds the suppression set when switching back after a failed enumeration (F2)', async () => {
    const trustedRuntime = timerRuntime('trusted', trustedCwd, true);
    trustedRuntime.bridge.listWorkspaceSessions = vi.fn(() => []);
    await seedPendingBinding(trustedRuntime, SESSION_A, 42);
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(42, 'open')],
    });
    const registry = {
      listAll: () => [trustedRuntime],
      listAllEntries: () => [
        { state: 'active', current: { runtime: trustedRuntime } },
      ],
    } as unknown as WorkspaceRegistry;
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'qwen-pr-watch-f2-'));
    const watchDirA = path.join(root, 'a');
    await fsp.mkdir(watchDirA, { recursive: true });
    // A regular file where a directory is expected: readdirSync throws ENOTDIR.
    const blocker = path.join(root, 'blocker');
    await fsp.writeFile(blocker, 'not a directory', 'utf8');
    const unlistableDir = path.join(blocker, 'sub');
    const pr42 = { host: 'github.com', repo: 'o/r', number: 42 };
    await writePrWatchState(watchDirA, pr42, {
      pr: pr42,
      observedAt: '2026-11-10T00:00:00.000Z',
      state: 'open',
      headSha: 'a'.repeat(40),
      checks: 'passing',
    });
    let currentDir = watchDirA;
    let currentHead = 'a'.repeat(40);
    const locks = new PathMutexRegistry();
    const getPrDrainDeps = vi.fn(() => undefined);
    vi.useFakeTimers();
    const handle = startSessionPrRefreshTimer({
      workspaceRegistry: registry,
      env: {},
      observationEnabled: true,
      getPrWatchDeps: () => ({
        watchDir: currentDir,
        locks,
        allowedHosts: new Set(['github.com']),
        eventsForHost: () =>
          currentDir === watchDirA
            ? new Set(['head_change'] as const)
            : new Set(),
        drainEnabled: currentDir === watchDirA,
        viewPullRequest: async (url: string) => ({
          kind: 'ok' as const,
          view: {
            url,
            title: 'PR 42',
            headSha: currentHead,
            state: 'open' as const,
            checks: 'passing' as const,
            failingChecks: [] as string[],
          },
        }),
      }),
      getPrDrainDeps,
    });
    const advanceTick = async (n: number): Promise<void> => {
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      await vi.waitFor(
        () => {
          expect(getPrDrainDeps).toHaveBeenCalledTimes(n);
        },
        { timeout: SETTLE_WAIT_MS },
      );
      await handle?.whenIdle();
    };
    try {
      await vi.advanceTimersByTimeAsync(60_000);
      await vi.waitFor(
        () => {
          expect(getPrDrainDeps).toHaveBeenCalledTimes(1);
        },
        { timeout: SETTLE_WAIT_MS },
      );
      await handle?.whenIdle();

      // Tick 2 selects the unlistable directory: the wildcard is computed for
      // IT, and lastWatchDir stays on A because the enumeration failed.
      currentDir = unlistableDir;
      currentHead = 'b'.repeat(40);
      await advanceTick(2);

      // Tick 3 switches BACK to A. The wildcard must not survive into A.
      currentDir = watchDirA;
      await advanceTick(3);
      const refreshed = await readPrWatchState(watchDirA, pr42);
      expect(refreshed.kind).toBe('state');
      if (refreshed.kind === 'state') {
        expect(refreshed.state.headSha).toBe('b'.repeat(40));
        expect(refreshed.state.pending ?? []).toEqual([]);
      }

      // Tick 4: a genuine later change in A must be detected again — the
      // unscoped wildcard used to swallow every one of them forever.
      currentHead = 'c'.repeat(40);
      await advanceTick(4);
      const after = await readPrWatchState(watchDirA, pr42);
      expect(after.kind).toBe('state');
      if (after.kind === 'state') {
        expect(after.state.headSha).toBe('c'.repeat(40));
        expect(
          (after.state.pending ?? []).some((e) => e.type === 'head_change'),
        ).toBe(true);
      }
    } finally {
      await handle?.stopWatch();
      handle?.dispose();
      await removeTempTree(root);
    }
  });

  it('advances the fallback-repository window so the next tick reaches the other repository', async () => {
    const trustedRuntime = timerRuntime('trusted', trustedCwd, true);
    const registry = createWorkspaceRegistry([trustedRuntime]);
    const prPath = await seedPendingBinding(trustedRuntime, SESSION_A, 42);
    await upsertSessionPr(prPath, {
      number: 43,
      url: 'https://github.com/b/two/pull/43',
      state: 'open',
    });
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'failed',
      message: 'no git remotes found',
      gitRoot: trustedCwd,
    });
    vi.useFakeTimers();

    const handle = startSessionPrRefreshTimer({
      workspaceRegistry: registry,
      env: {},
    });
    try {
      await vi.advanceTimersByTimeAsync(60_000);
      await vi.waitFor(() => {
        expect(fetchGitHubPullRequestsMock).toHaveBeenCalledTimes(2);
      });
      expect(fetchGitHubPullRequestsMock.mock.calls[1]?.[2]).toEqual({
        state: 'all',
        limit: 500,
        slim: true,
        repo: 'github.com/b/two',
        signal: expect.any(AbortSignal),
      });

      fetchGitHubPullRequestsMock.mockClear();
      await vi.advanceTimersByTimeAsync(300_000);
      await vi.waitFor(() => {
        expect(fetchGitHubPullRequestsMock).toHaveBeenCalledTimes(2);
      });
      // A fixed prefix would query b/two forever and starve o/r.
      expect(fetchGitHubPullRequestsMock.mock.calls[1]?.[2]).toEqual({
        state: 'all',
        limit: 500,
        slim: true,
        repo: 'github.com/o/r',
        signal: expect.any(AbortSignal),
      });
    } finally {
      handle?.dispose();
    }
  });

  it('warns once about a workspace no repository can be derived for', async () => {
    const trustedRuntime = timerRuntime('trusted', trustedCwd, true);
    const registry = createWorkspaceRegistry([trustedRuntime]);
    const prPath = await seedPendingBinding(trustedRuntime, SESSION_A, 42);
    await upsertSessionPr(prPath, {
      number: 42,
      url: 'https://example.com/o/r/issues/42',
      state: 'open',
    });
    fetchGitHubPullRequestsMock.mockResolvedValue({ kind: 'not_a_repo' });
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    vi.useFakeTimers();

    const handle = startSessionPrRefreshTimer({
      workspaceRegistry: registry,
      env: {},
    });
    try {
      await vi.advanceTimersByTimeAsync(60_000);
      await vi.waitFor(() => {
        expect(fetchGitHubPullRequestsMock).toHaveBeenCalled();
      });
      await vi.advanceTimersByTimeAsync(300_000);
      await vi.waitFor(() => {
        expect(fetchGitHubPullRequestsMock).toHaveBeenCalledTimes(2);
      });
      const warnings = stderr.mock.calls
        .map((call) => String(call[0]))
        .filter((line) => line.includes('PR state refresh'));
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain(trustedCwd);
    } finally {
      handle?.dispose();
      stderr.mockRestore();
    }
  });

  it('prunes the fallback-repository offset of a workspace removed from the registry', async () => {
    // A surviving offset would resume the rotation mid-window on re-add, so
    // the re-added workspace's first bound repository waits an extra rotation.
    const runtime = timerRuntime('trusted', trustedCwd, true);
    const prPath = await seedPendingBinding(runtime, SESSION_A, 42);
    await upsertSessionPr(prPath, {
      number: 43,
      url: 'https://github.com/b/two/pull/43',
      state: 'open',
    });
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'failed',
      message: 'no git remotes found',
      gitRoot: trustedCwd,
    });
    const runtimes: WorkspaceRuntime[] = [runtime];
    const registry = {
      listAll: () => runtimes,
    } as unknown as WorkspaceRegistry;
    vi.useFakeTimers();

    const handle = startSessionPrRefreshTimer({
      workspaceRegistry: registry,
      env: {},
    });
    try {
      await vi.advanceTimersByTimeAsync(60_000);
      await vi.waitFor(() => {
        expect(fetchGitHubPullRequestsMock).toHaveBeenCalledTimes(2);
      });
      expect(fetchGitHubPullRequestsMock.mock.calls[1]?.[2]).toEqual({
        state: 'all',
        limit: 500,
        slim: true,
        repo: 'github.com/b/two',
        signal: expect.any(AbortSignal),
      });

      fetchGitHubPullRequestsMock.mockClear();
      runtimes.length = 0;
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      await vi.advanceTimersByTimeAsync(10);

      runtimes.push(runtime);
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      await vi.waitFor(() => {
        expect(fetchGitHubPullRequestsMock).toHaveBeenCalledTimes(2);
      });
      // Pruned → offset 0 → the first window entry again, not the second.
      expect(fetchGitHubPullRequestsMock.mock.calls[1]?.[2]).toEqual({
        state: 'all',
        limit: 500,
        slim: true,
        repo: 'github.com/b/two',
        signal: expect.any(AbortSignal),
      });
    } finally {
      handle?.dispose();
    }
  });

  it('re-arms the unresolvable warning when a workspace regains and loses its repository', async () => {
    const runtime = timerRuntime('trusted', trustedCwd, true);
    const registry = createWorkspaceRegistry([runtime]);
    const prPath = await seedPendingBinding(runtime, SESSION_A, 42);
    await upsertSessionPr(prPath, {
      number: 42,
      url: 'https://example.com/o/r/issues/42',
      state: 'open',
    });
    fetchGitHubPullRequestsMock.mockResolvedValue({ kind: 'not_a_repo' });
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    vi.useFakeTimers();

    const handle = startSessionPrRefreshTimer({
      workspaceRegistry: registry,
      env: {},
    });
    try {
      await vi.advanceTimersByTimeAsync(60_000);
      await vi.waitFor(() => {
        expect(fetchGitHubPullRequestsMock).toHaveBeenCalledTimes(1);
      });
      // A sweep that resolves a repository clears the warn-once latch.
      fetchGitHubPullRequestsMock.mockResolvedValue({
        kind: 'ok',
        pullRequests: [],
      });
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      await vi.waitFor(() => {
        expect(fetchGitHubPullRequestsMock).toHaveBeenCalledTimes(2);
      });
      fetchGitHubPullRequestsMock.mockResolvedValue({ kind: 'not_a_repo' });
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      await vi.waitFor(() => {
        expect(fetchGitHubPullRequestsMock).toHaveBeenCalledTimes(3);
      });
      const warnings = stderr.mock.calls
        .map((call) => String(call[0]))
        .filter((line) => line.includes('resolves no GitHub repository'));
      expect(warnings).toHaveLength(2);
    } finally {
      handle?.dispose();
      stderr.mockRestore();
    }
  });

  it('warns once when the derived repository itself could not be queried', async () => {
    const runtime = timerRuntime('trusted', trustedCwd, true);
    const registry = createWorkspaceRegistry([runtime]);
    await seedPendingBinding(runtime, SESSION_A, 42);
    fetchGitHubPullRequestsMock.mockImplementation(async (_cwd, _env, opts) =>
      opts?.repo === undefined
        ? { kind: 'not_a_repo' as const }
        : {
            kind: 'failed' as const,
            message: "Could not resolve to a Repository with the name 'o/r'.",
            gitRoot: trustedCwd,
          },
    );
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    vi.useFakeTimers();

    const handle = startSessionPrRefreshTimer({
      workspaceRegistry: registry,
      env: {},
    });
    try {
      await vi.advanceTimersByTimeAsync(60_000);
      await vi.waitFor(() => {
        expect(fetchGitHubPullRequestsMock).toHaveBeenCalledTimes(2);
      });
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      await vi.waitFor(() => {
        expect(fetchGitHubPullRequestsMock).toHaveBeenCalledTimes(4);
      });
      const warnings = stderr.mock.calls
        .map((call) => String(call[0]))
        .filter((line) => line.includes('could not be queried'));
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain(trustedCwd);
    } finally {
      handle?.dispose();
      stderr.mockRestore();
    }
  });

  it('does not re-log a dead repository when the rotation succeeds elsewhere', async () => {
    // The latch is per selector: a sweep that queried a DIFFERENT repository
    // of the window says nothing about this one, so it must not re-arm it.
    const runtime = timerRuntime('trusted', trustedCwd, true);
    const registry = createWorkspaceRegistry([runtime]);
    const prPath = await seedPendingBinding(runtime, SESSION_A, 42);
    await upsertSessionPr(prPath, {
      number: 43,
      url: 'https://github.com/b/two/pull/43',
      state: 'open',
    });
    fetchGitHubPullRequestsMock.mockImplementation(async (_cwd, _env, opts) => {
      if (opts?.repo === undefined) return { kind: 'not_a_repo' as const };
      if (opts.repo === 'github.com/b/two') {
        return {
          kind: 'failed' as const,
          message: "Could not resolve to a Repository with the name 'b/two'.",
          gitRoot: trustedCwd,
        };
      }
      return {
        kind: 'ok' as const,
        pullRequests: [
          { ...pr(42, 'open'), url: 'https://github.com/a/one/pull/42' },
        ],
      };
    });
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    vi.useFakeTimers();

    const handle = startSessionPrRefreshTimer({
      workspaceRegistry: registry,
      env: {},
    });
    try {
      await vi.advanceTimersByTimeAsync(60_000);
      await vi.waitFor(() => {
        expect(fetchGitHubPullRequestsMock).toHaveBeenCalledTimes(2);
      });
      // Three more ticks: b/two dead, a/one ok, b/two dead again.
      for (let tick = 0; tick < 3; tick++) {
        fetchGitHubPullRequestsMock.mockClear();
        await vi.advanceTimersByTimeAsync(5 * 60_000);
        await vi.waitFor(() => {
          expect(fetchGitHubPullRequestsMock).toHaveBeenCalledTimes(2);
        });
      }
      const warnings = stderr.mock.calls
        .map((call) => String(call[0]))
        .filter((line) => line.includes('could not be queried'));
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain('github.com/b/two');
    } finally {
      handle?.dispose();
      stderr.mockRestore();
    }
  });

  it('re-arms the dead-repository warning when that repository recovers and dies again', async () => {
    const runtime = timerRuntime('trusted', trustedCwd, true);
    const registry = createWorkspaceRegistry([runtime]);
    await seedPendingBinding(runtime, SESSION_A, 42);
    let healthy = false;
    fetchGitHubPullRequestsMock.mockImplementation(async (_cwd, _env, opts) => {
      if (opts?.repo === undefined) return { kind: 'not_a_repo' as const };
      return healthy
        ? { kind: 'ok' as const, pullRequests: [pr(42, 'open')] }
        : {
            kind: 'failed' as const,
            message: "Could not resolve to a Repository with the name 'o/r'.",
            gitRoot: trustedCwd,
          };
    });
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    vi.useFakeTimers();

    const handle = startSessionPrRefreshTimer({
      workspaceRegistry: registry,
      env: {},
    });
    try {
      await vi.advanceTimersByTimeAsync(60_000);
      await vi.waitFor(() => {
        expect(fetchGitHubPullRequestsMock).toHaveBeenCalledTimes(2);
      });
      await handle!.whenIdle();
      healthy = true;
      fetchGitHubPullRequestsMock.mockClear();
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      await vi.waitFor(() => {
        expect(fetchGitHubPullRequestsMock).toHaveBeenCalledTimes(2);
      });
      await handle!.whenIdle();
      healthy = false;
      fetchGitHubPullRequestsMock.mockClear();
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      await vi.waitFor(() => {
        expect(fetchGitHubPullRequestsMock).toHaveBeenCalledTimes(2);
      });
      await handle!.whenIdle();
      const warnings = stderr.mock.calls
        .map((call) => String(call[0]))
        .filter((line) => line.includes('could not be queried'));
      expect(warnings).toHaveLength(2);
    } finally {
      handle?.dispose();
      stderr.mockRestore();
    }
  });

  it('names a refused host once while another binding keeps refreshing', async () => {
    const runtime = timerRuntime('trusted', trustedCwd, true);
    const registry = createWorkspaceRegistry([runtime]);
    const prPath = await seedPendingBinding(runtime, SESSION_A, 42);
    await upsertSessionPr(prPath, {
      number: 9,
      url: 'https://gitea.internal/x/y/pull/9',
      state: 'open',
    });
    fetchGitHubPullRequestsMock.mockImplementation(async (_cwd, _env, opts) =>
      opts?.repo === undefined
        ? { kind: 'not_a_repo' as const }
        : { kind: 'ok' as const, pullRequests: [pr(42, 'open')] },
    );
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    vi.useFakeTimers();

    const handle = startSessionPrRefreshTimer({
      workspaceRegistry: registry,
      env: {},
    });
    try {
      await vi.advanceTimersByTimeAsync(60_000);
      await vi.waitFor(() => {
        expect(fetchGitHubPullRequestsMock).toHaveBeenCalledTimes(2);
      });
      await handle!.whenIdle();
      fetchGitHubPullRequestsMock.mockClear();
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      await vi.waitFor(() => {
        expect(fetchGitHubPullRequestsMock).toHaveBeenCalledTimes(2);
      });
      await handle!.whenIdle();
      const warnings = stderr.mock.calls
        .map((call) => String(call[0]))
        .filter((line) => line.includes('not configured to serve'));
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain('gitea.internal');
    } finally {
      handle?.dispose();
      stderr.mockRestore();
    }
  });

  it('re-arms the refused-host warning when the refused set changes and reverts', async () => {
    const runtime = timerRuntime('trusted', trustedCwd, true);
    const registry = createWorkspaceRegistry([runtime]);
    const prPath = await seedPendingBinding(runtime, SESSION_A, 42);
    const setRefused = (url: string) =>
      upsertSessionPr(prPath, { number: 9, url, state: 'open' });
    await setRefused('https://gitea.internal/x/y/pull/9');
    fetchGitHubPullRequestsMock.mockImplementation(async (_cwd, _env, opts) =>
      opts?.repo === undefined
        ? { kind: 'not_a_repo' as const }
        : { kind: 'ok' as const, pullRequests: [pr(42, 'open')] },
    );
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    vi.useFakeTimers();

    const handle = startSessionPrRefreshTimer({
      workspaceRegistry: registry,
      env: {},
    });
    try {
      const tick = async () => {
        fetchGitHubPullRequestsMock.mockClear();
        await vi.advanceTimersByTimeAsync(5 * 60_000);
        await vi.waitFor(() => {
          expect(fetchGitHubPullRequestsMock).toHaveBeenCalledTimes(2);
        });
        await handle!.whenIdle();
      };
      await vi.advanceTimersByTimeAsync(60_000);
      await vi.waitFor(() => {
        expect(fetchGitHubPullRequestsMock).toHaveBeenCalledTimes(2);
      });
      await handle!.whenIdle();
      await setRefused('https://another.internal/x/y/pull/9');
      await tick();
      await setRefused('https://gitea.internal/x/y/pull/9');
      await tick();
      const warnings = stderr.mock.calls
        .map((call) => String(call[0]))
        .filter((line) => line.includes('not configured to serve'));
      // Each change of set is a new fact, including a revert to a set already
      // warned about: the stale key must have been dropped.
      expect(warnings).toHaveLength(3);
      expect(warnings[0]).toContain('gitea.internal');
      expect(warnings[1]).toContain('another.internal');
      expect(warnings[2]).toContain('gitea.internal');
    } finally {
      handle?.dispose();
      stderr.mockRestore();
    }
  });

  it('does not let an issue-leg success re-arm the listing leg latch on one selector', async () => {
    const runtime = timerRuntime('trusted', trustedCwd, true);
    const registry = createWorkspaceRegistry([runtime]);
    await seedPendingBinding(runtime, SESSION_A, 42);
    fetchGitHubPullRequestsMock.mockImplementation(async (_cwd, _env, opts) =>
      opts?.repo === undefined
        ? { kind: 'not_a_repo' as const }
        : {
            kind: 'failed' as const,
            message: "Could not resolve to a Repository with the name 'o/r'.",
            gitRoot: trustedCwd,
          },
    );
    // The issue leg answers on the very selector whose listing keeps failing.
    fetchGitHubPullRequestIssuesMock.mockResolvedValue(prIssues([]));
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    vi.useFakeTimers();

    const handle = startSessionPrRefreshTimer({
      workspaceRegistry: registry,
      env: {},
    });
    try {
      await vi.advanceTimersByTimeAsync(60_000);
      await vi.waitFor(() => {
        expect(fetchGitHubPullRequestsMock).toHaveBeenCalledTimes(2);
      });
      await handle!.whenIdle();
      for (let tick = 0; tick < 3; tick++) {
        fetchGitHubPullRequestsMock.mockClear();
        await vi.advanceTimersByTimeAsync(5 * 60_000);
        await vi.waitFor(() => {
          expect(fetchGitHubPullRequestsMock).toHaveBeenCalledTimes(2);
        });
        await handle!.whenIdle();
      }
      const warnings = stderr.mock.calls
        .map((call) => String(call[0]))
        .filter((line) => line.includes('could not be queried'));
      expect(warnings).toHaveLength(1);
    } finally {
      handle?.dispose();
      stderr.mockRestore();
    }
  });

  it('names the closing-issue snapshot, not the PR states, when only the issue leg failed', async () => {
    const runtime = timerRuntime('trusted', trustedCwd, true);
    const registry = createWorkspaceRegistry([runtime]);
    await seedPendingBinding(runtime, SESSION_A, 42);
    fetchGitHubPullRequestsMock.mockImplementation(async (_cwd, _env, opts) =>
      opts?.repo === undefined
        ? { kind: 'not_a_repo' as const }
        : { kind: 'ok' as const, pullRequests: [pr(42, 'merged')] },
    );
    fetchGitHubPullRequestIssuesMock.mockImplementation(
      async (_cwd, _env, _numbers, repo) =>
        repo === undefined
          ? { kind: 'repo_unresolved' as const }
          : {
              kind: 'failed' as const,
              message: 'HTTP 502: Bad Gateway',
              gitRoot: trustedCwd,
            },
    );
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    vi.useFakeTimers();

    const handle = startSessionPrRefreshTimer({
      workspaceRegistry: registry,
      env: {},
    });
    try {
      await vi.advanceTimersByTimeAsync(60_000);
      await vi.waitFor(() => {
        expect(fetchGitHubPullRequestsMock).toHaveBeenCalledTimes(2);
      });
      const lines = stderr.mock.calls.map((call) => String(call[0]));
      const issueLines = lines.filter((line) =>
        line.includes('closing-issue snapshot'),
      );
      expect(issueLines).toHaveLength(1);
      expect(issueLines[0]).toContain('github.com/o/r');
      // The listing succeeded, so no line may claim the states are stale.
      expect(lines.filter((l) => l.includes('could not be queried'))).toEqual(
        [],
      );
    } finally {
      handle?.dispose();
      stderr.mockRestore();
    }
  });

  it('prunes the diagnostic latches of a workspace removed from the registry', async () => {
    const runtime = timerRuntime('trusted', trustedCwd, true);
    const prPath = await seedPendingBinding(runtime, SESSION_A, 42);
    await upsertSessionPr(prPath, {
      number: 9,
      url: 'https://gitea.internal/x/y/pull/9',
      state: 'open',
    });
    fetchGitHubPullRequestsMock.mockImplementation(async (_cwd, _env, opts) =>
      opts?.repo === undefined
        ? { kind: 'not_a_repo' as const }
        : {
            kind: 'failed' as const,
            message: "Could not resolve to a Repository with the name 'o/r'.",
            gitRoot: trustedCwd,
          },
    );
    const runtimes: WorkspaceRuntime[] = [runtime];
    const registry = {
      listAll: () => runtimes,
    } as unknown as WorkspaceRegistry;
    const stderr = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    vi.useFakeTimers();

    const handle = startSessionPrRefreshTimer({
      workspaceRegistry: registry,
      env: {},
    });
    try {
      await vi.advanceTimersByTimeAsync(60_000);
      await vi.waitFor(() => {
        expect(fetchGitHubPullRequestsMock).toHaveBeenCalledTimes(2);
      });
      const count = (needle: string) =>
        stderr.mock.calls
          .map((call) => String(call[0]))
          .filter((line) => line.includes(needle)).length;
      expect(count('could not be queried')).toBe(1);
      expect(count('not configured to serve')).toBe(1);

      // A tick with the workspace still registered must NOT drop the latch:
      // a composite key matched as a whole cwd would be pruned every tick.
      fetchGitHubPullRequestsMock.mockClear();
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      await vi.waitFor(() => {
        expect(fetchGitHubPullRequestsMock).toHaveBeenCalledTimes(2);
      });
      expect(count('could not be queried')).toBe(1);
      expect(count('not configured to serve')).toBe(1);

      // Remove the workspace for a tick so the prune runs, then re-add it: an
      // unpruned latch would stay silent for a condition that never changed.
      runtimes.length = 0;
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      await vi.advanceTimersByTimeAsync(10);
      runtimes.push(runtime);
      fetchGitHubPullRequestsMock.mockClear();
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      await vi.waitFor(() => {
        expect(fetchGitHubPullRequestsMock).toHaveBeenCalledTimes(2);
      });
      expect(count('could not be queried')).toBe(2);
      expect(count('not configured to serve')).toBe(2);
    } finally {
      handle?.dispose();
      stderr.mockRestore();
    }
  });

  it('stopWatch waits for an in-flight drainNow claim via isBusy and releases owner.pid (R1-8)', async () => {
    const store = await import('./pr-watch-store.js');
    const watchDir = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-pr-watch-isbusy-'),
    );
    const trustedRuntime = timerRuntime('trusted', trustedCwd, true);
    const registry = createWorkspaceRegistry([trustedRuntime]);
    let releaseClaimGate: (() => void) | undefined;
    let enteredClaim: (() => void) | undefined;
    const claimEntered = new Promise<void>((resolve) => {
      enteredClaim = resolve;
    });
    const claimGate = new Promise<void>((resolve) => {
      releaseClaimGate = resolve;
    });
    const realClaim = store.claimPrWatchOwnership;
    const claimSpy = vi
      .spyOn(store, 'claimPrWatchOwnership')
      .mockImplementationOnce(async (dir, log) => {
        enteredClaim?.();
        await claimGate;
        return realClaim(dir, log);
      });
    const handle = startSessionPrRefreshTimer({
      workspaceRegistry: registry,
      env: {},
      observationEnabled: true,
      getPrDrainDeps: () => ({
        watchDir,
        locks: new PathMutexRegistry(),
        scanBindings: async () => ({ bindings: [], partial: false }),
        actionTemplatesForHost: () => undefined,
        resolveRuntime: (cwd: string) => registry.getByWorkspaceCwd(cwd),
        isSessionLive: () => false,
        wakeSession: async () => ({ kind: 'unavailable' as const }),
        admitPrompt: async () => ({ deduplicated: false }),
        readPushedHeads: async () => undefined,
      }),
    });
    try {
      // Start drainNow and pause it inside the async claim before onClaimed
      // has set activeWatchDir. `running` is false, so `isBusy` is the only
      // signal stopping stopWatch from returning early without releasing.
      const drainPromise = handle!.drainNow(trustedCwd);
      await claimEntered;
      const stopPromise = handle!.stopWatch();
      releaseClaimGate?.();
      await Promise.all([drainPromise, stopPromise]);
      expect(existsSync(path.join(watchDir, 'owner.pid'))).toBe(false);
    } finally {
      claimSpy.mockRestore();
      handle?.dispose();
      await removeTempTree(watchDir);
    }
  });

  it('tracks pr-refresh-tick and pr-watch-drain mid-flight and releases after completion (R1-9)', async () => {
    const store = await import('./pr-watch-store.js');
    const watchDir = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-pr-watch-track-'),
    );
    const trustedRuntime = timerRuntime('trusted', trustedCwd, true);
    const registry = createWorkspaceRegistry([trustedRuntime]);
    const active = new Map<string, number>();
    const started: string[] = [];
    const released: string[] = [];
    const trackBackgroundTask = vi.fn((name: string) => {
      started.push(name);
      active.set(name, (active.get(name) ?? 0) + 1);
      return () => {
        released.push(name);
        const next = (active.get(name) ?? 1) - 1;
        if (next <= 0) active.delete(name);
        else active.set(name, next);
      };
    });

    // Gate both the periodic tick's claim and drainNow's claim so we assert
    // mid-flight visibility (not just post-completion cleanup).
    const makeGate = () => {
      let entered!: () => void;
      let release!: () => void;
      const enteredPromise = new Promise<void>((r) => {
        entered = r;
      });
      const gatePromise = new Promise<void>((r) => {
        release = r;
      });
      return { entered, release, enteredPromise, gatePromise };
    };
    const drainGate = makeGate();
    const tickGate = makeGate();
    const realClaim = store.claimPrWatchOwnership;
    const claimSpy = vi
      .spyOn(store, 'claimPrWatchOwnership')
      .mockImplementationOnce(async (dir, log) => {
        drainGate.entered();
        await drainGate.gatePromise;
        return realClaim(dir, log);
      })
      .mockImplementationOnce(async (dir, log) => {
        tickGate.entered();
        await tickGate.gatePromise;
        return realClaim(dir, log);
      });

    vi.useFakeTimers();
    const handle = startSessionPrRefreshTimer({
      workspaceRegistry: registry,
      env: {},
      observationEnabled: true,
      trackBackgroundTask,
      getPrWatchDeps: () => ({
        watchDir,
        locks: new PathMutexRegistry(),
        allowedHosts: new Set(['github.com']),
        drainEnabled: false,
      }),
      getPrDrainDeps: () => ({
        watchDir,
        locks: new PathMutexRegistry(),
        scanBindings: async () => ({ bindings: [], partial: false }),
        actionTemplatesForHost: () => undefined,
        resolveRuntime: (cwd: string) => registry.getByWorkspaceCwd(cwd),
        isSessionLive: () => false,
        wakeSession: async () => ({ kind: 'unavailable' as const }),
        admitPrompt: async () => ({ deduplicated: false }),
        readPushedHeads: async () => undefined,
      }),
    });
    try {
      // 1. Mid-flight visibility for pr-watch-drain.
      const drainPromise = handle!.drainNow(trustedCwd);
      await drainGate.enteredPromise;
      expect(active.get('pr-watch-drain')).toBe(1);
      expect(released).not.toContain('pr-watch-drain');
      drainGate.release();
      await drainPromise;
      expect(started).toContain('pr-watch-drain');
      expect(released).toContain('pr-watch-drain');
      expect(active.size).toBe(0);

      // 2. Mid-flight visibility for pr-refresh-tick.
      const tickAdvance = vi.advanceTimersByTimeAsync(60_000);
      await tickGate.enteredPromise;
      expect(active.get('pr-refresh-tick')).toBe(1);
      expect(released).not.toContain('pr-refresh-tick');
      tickGate.release();
      await tickAdvance;
      await handle?.whenIdle();
      expect(started).toContain('pr-refresh-tick');
      expect(released).toContain('pr-refresh-tick');
      expect(active.size).toBe(0);
    } finally {
      claimSpy.mockRestore();
      vi.useRealTimers();
      await handle?.stopWatch();
      handle?.dispose();
      await removeTempTree(watchDir);
    }
  });

  it('aborts dir-switch release when getPrWatchDeps switches back to the directory mid-release', async () => {
    const store = await import('./pr-watch-store.js');
    const dirA = await fsp.mkdtemp(path.join(os.tmpdir(), 'qwen-switch-a-'));
    const dirB = await fsp.mkdtemp(path.join(os.tmpdir(), 'qwen-switch-b-'));
    const trustedRuntime = timerRuntime('trusted', trustedCwd, true);
    const registry = createWorkspaceRegistry([trustedRuntime]);
    let selectedDir = dirA;
    const makeWatchDeps = (dir: string) => ({
      watchDir: dir,
      locks: new PathMutexRegistry(),
      allowedHosts: new Set(['github.com']),
      drainEnabled: false,
    });

    const realRelease = store.releaseOwnedPrWatch;
    let releaseCalls = 0;
    const releaseSpy = vi
      .spyOn(store, 'releaseOwnedPrWatch')
      .mockImplementation(async (dir, shouldRelease) => {
        releaseCalls += 1;
        // Simulate the user/settings switching back to dirA while the tick is
        // releasing dirA: the guard passed by session-pr-refresh must abort.
        selectedDir = dirA;
        return realRelease(dir, shouldRelease);
      });

    vi.useFakeTimers();
    const handle = startSessionPrRefreshTimer({
      workspaceRegistry: registry,
      env: {},
      observationEnabled: true,
      getPrWatchDeps: () => makeWatchDeps(selectedDir),
    });
    try {
      // Tick 1: claims dirA.
      await vi.advanceTimersByTimeAsync(60_000);
      await handle?.whenIdle();
      expect(existsSync(path.join(dirA, 'owner.pid'))).toBe(true);

      // Tick 2: starts with dirB selected (triggering dir-switch release of
      // dirA), then selectedDir flips back to dirA during releaseOwnedPrWatch.
      selectedDir = dirB;
      await vi.advanceTimersByTimeAsync(300_000);
      await handle?.whenIdle();
      expect(releaseCalls).toBeGreaterThanOrEqual(1);
      expect(existsSync(path.join(dirA, 'owner.pid'))).toBe(true);
    } finally {
      releaseSpy.mockRestore();
      vi.useRealTimers();
      await handle?.stopWatch();
      handle?.dispose();
      await removeTempTree(dirA);
      await removeTempTree(dirB);
    }
  });

  it('aborts dir-switch release when a concurrent drainNow retains activeWatchDir while getPrWatchDeps stays on dirB (R1-1)', async () => {
    const store = await import('./pr-watch-store.js');
    const dirA = await fsp.mkdtemp(path.join(os.tmpdir(), 'qwen-drain-a-'));
    const dirB = await fsp.mkdtemp(path.join(os.tmpdir(), 'qwen-drain-b-'));
    const trustedRuntime = timerRuntime('trusted', trustedCwd, true);
    const registry = createWorkspaceRegistry([trustedRuntime]);
    let selectedWatchDir = dirA;
    const makeWatchDeps = (dir: string) => ({
      watchDir: dir,
      locks: new PathMutexRegistry(),
      allowedHosts: new Set(['github.com']),
      drainEnabled: false,
    });

    let drainDepsEnabled = false;
    vi.useFakeTimers();
    const handle = startSessionPrRefreshTimer({
      workspaceRegistry: registry,
      env: {},
      observationEnabled: true,
      getPrWatchDeps: () => makeWatchDeps(selectedWatchDir),
      getPrDrainDeps: () =>
        drainDepsEnabled
          ? {
              watchDir: dirA,
              locks: new PathMutexRegistry(),
              scanBindings: async () => ({ bindings: [], partial: false }),
              actionTemplatesForHost: () => undefined,
              resolveRuntime: (cwd: string) => registry.getByWorkspaceCwd(cwd),
              isSessionLive: () => false,
              wakeSession: async () => ({ kind: 'unavailable' as const }),
              admitPrompt: async () => ({ deduplicated: false }),
              readPushedHeads: async () => undefined,
            }
          : undefined,
    });
    const realRelease = store.releaseOwnedPrWatch;
    let releaseCalls = 0;
    let releaseOutcome: Awaited<ReturnType<typeof realRelease>> | undefined;
    let existsRightAfterRelease: boolean | undefined;
    const releaseSpy = vi
      .spyOn(store, 'releaseOwnedPrWatch')
      .mockImplementation(async (dir, shouldRelease) => {
        releaseCalls += 1;
        // getPrWatchDeps still returns dirB; a concurrent drainNow re-claims
        // dirA (retain-claim, keeping the same owner record) and sets
        // activeWatchDir = dirA via onClaimed before the release proceeds.
        drainDepsEnabled = true;
        await handle!.drainNow(trustedCwd);
        drainDepsEnabled = false;
        releaseOutcome = await realRelease(dir, shouldRelease);
        existsRightAfterRelease = existsSync(path.join(dirA, 'owner.pid'));
        return releaseOutcome;
      });
    try {
      // Tick 1: claims dirA.
      await vi.advanceTimersByTimeAsync(60_000);
      await handle?.whenIdle();
      expect(existsSync(path.join(dirA, 'owner.pid'))).toBe(true);

      // Tick 2: getPrWatchDeps switches to dirB and stays on dirB, while
      // drainNow retains dirA during releaseOwnedPrWatch(dirA). Only the
      // `activeWatchDir !== dirToRelease` conjunct protects dirA/owner.pid.
      selectedWatchDir = dirB;
      await vi.advanceTimersByTimeAsync(300_000);
      await handle?.whenIdle();
      expect(releaseCalls).toBeGreaterThanOrEqual(1);
      expect(releaseOutcome).toBe('absent');
      expect(existsRightAfterRelease).toBe(true);
      expect(existsSync(path.join(dirA, 'owner.pid'))).toBe(true);
    } finally {
      releaseSpy.mockRestore();
      vi.useRealTimers();
      await handle?.stopWatch();
      handle?.dispose();
      await removeTempTree(dirA);
      await removeTempTree(dirB);
    }
  });

  it('stopWatch aborts and awaits an in-flight refresh tick even when no PR watch was claimed', async () => {
    const trustedRuntime = timerRuntime('trusted', trustedCwd, true);
    const registry = createWorkspaceRegistry([trustedRuntime]);
    await seedPendingBinding(trustedRuntime, SESSION_A, 42);

    let capturedSignal: AbortSignal | undefined;
    let releaseFetch!: () => void;
    const fetchStarted = new Promise<void>((resolve) => {
      fetchGitHubPullRequestsMock.mockImplementation(
        async (_cwd, _env, opts) => {
          capturedSignal = opts?.signal;
          resolve();
          await new Promise<void>((done) => {
            releaseFetch = done;
          });
          return { kind: 'failed', message: 'aborted', gitRoot: trustedCwd };
        },
      );
    });

    vi.useFakeTimers();
    const handle = startSessionPrRefreshTimer({
      workspaceRegistry: registry,
      env: { QWEN_SESSION_PR_REFRESH_MINUTES: '1' },
      observationEnabled: false,
    });
    try {
      await vi.advanceTimersByTimeAsync(60_000);
      await fetchStarted;
      expect(capturedSignal).toBeDefined();
      expect(capturedSignal?.aborted).toBe(false);

      let stopSettled = false;
      const stopping = handle!.stopWatch().then(() => {
        stopSettled = true;
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(capturedSignal?.aborted).toBe(true);
      expect(stopSettled).toBe(false);

      releaseFetch();
      await stopping;
      expect(stopSettled).toBe(true);
    } finally {
      handle?.dispose();
    }
  });

  it('stopWatch aborts an in-flight Aone MR sweep mid-view with no further views and no sidecar writes', async () => {
    const runtime = timerRuntime('aone', trustedCwd, true);
    await seedAoneTimerWorkspace(runtime, 3);
    const chatsDir = path.join(
      new Storage(runtime.workspaceCwd).getProjectDir(),
      'chats',
    );
    const sidecarsBefore = new Map<string, string>();
    for (const file of (await fsp.readdir(chatsDir)).filter((f) =>
      f.endsWith('.pr.json'),
    )) {
      sidecarsBefore.set(
        file,
        await fsp.readFile(path.join(chatsDir, file), 'utf8'),
      );
    }

    let viewEntered!: () => void;
    const entered = new Promise<void>((resolve) => {
      viewEntered = resolve;
    });
    let releaseView!: () => void;
    const viewGate = new Promise<void>((resolve) => {
      releaseView = resolve;
    });
    const view = vi.fn(async (_repoPath: string, id: number) => {
      viewEntered();
      await viewGate;
      return {
        number: id,
        url: `https://code.alibaba-inc.com/jspt/agentic_coding/codereview/${id}`,
        state: 'merged' as const,
      };
    });
    const backend: AoneMrBackend = { view };
    const registry = createWorkspaceRegistry([runtime]);

    vi.useFakeTimers();
    const handle = startSessionPrRefreshTimer({
      workspaceRegistry: registry,
      env: {},
      aoneBackend: backend,
      observationEnabled: false,
    });
    try {
      await vi.advanceTimersByTimeAsync(60_000);
      await entered;
      expect(view).toHaveBeenCalledTimes(1);

      const stopping = handle!.stopWatch();
      await vi.advanceTimersByTimeAsync(0);
      releaseView();
      await stopping;

      expect(view).toHaveBeenCalledTimes(1);
      for (const [file, before] of sidecarsBefore) {
        const after = await fsp.readFile(path.join(chatsDir, file), 'utf8');
        expect(after).toBe(before);
      }
    } finally {
      handle?.dispose();
    }
  });

  it('stopWatch aborts an in-flight watch observation after its shutdown wait times out', async () => {
    const trustedRuntime = timerRuntime('trusted', trustedCwd, true);
    const registry = createWorkspaceRegistry([trustedRuntime]);
    await seedPendingBinding(trustedRuntime, SESSION_A, 42);
    const watchDir = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-pr-watch-stop-timeout-'),
    );
    const now = () => Date.parse('2026-11-08T00:00:00.000Z');
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [],
    });

    let capturedSignal: AbortSignal | undefined;
    let viewStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      viewStarted = resolve;
    });
    let releaseView!: () => void;
    const viewGate = new Promise<void>((resolve) => {
      releaseView = resolve;
    });

    vi.useFakeTimers();
    const handle = startSessionPrRefreshTimer({
      workspaceRegistry: registry,
      env: { QWEN_SESSION_PR_REFRESH_MINUTES: '1' },
      now,
      observationEnabled: true,
      getPrWatchDeps: () => ({
        watchDir,
        locks: new PathMutexRegistry(),
        allowedHosts: new Set(['github.com']),
        viewPullRequest: async (_url, _cwd, _env, options) => {
          capturedSignal = options?.signal;
          viewStarted();
          await viewGate;
          return {
            kind: 'failed' as const,
            reason: 'gh_failed' as const,
            message: 'aborted',
          };
        },
        now,
      }),
    });
    try {
      await vi.advanceTimersByTimeAsync(60_000);
      await started;
      expect(capturedSignal).toBeDefined();
      expect(capturedSignal?.aborted).toBe(false);

      const stopping = handle!.stopWatch();
      // Still within the graceful PR_WATCH_SHUTDOWN_WAIT_MS window: not aborted yet.
      await vi.advanceTimersByTimeAsync(2_000);
      expect(capturedSignal?.aborted).toBe(false);

      // Once the graceful shutdown window expires, the signal aborts and no
      // subsequent refresh sweep runs.
      await vi.advanceTimersByTimeAsync(3_500);
      expect(capturedSignal?.aborted).toBe(true);

      releaseView();
      await stopping;
      expect(fetchGitHubPullRequestsMock).not.toHaveBeenCalled();
    } finally {
      handle?.dispose();
      await removeTempTree(watchDir);
    }
  });

  it('refreshNow coalesces one binding, persists both check lists, and leaves other bindings untouched', async () => {
    const trustedRuntime = timerRuntime('trusted', trustedCwd, true);
    const registry = createWorkspaceRegistry([trustedRuntime]);
    const prPath = await seedPendingBinding(trustedRuntime, SESSION_A, 42);
    const otherPrPath = await seedPendingBinding(trustedRuntime, SESSION_B, 43);
    const otherBefore = await fsp.readFile(otherPrPath, 'utf8');
    const watchDir = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-pr-refresh-now-success-'),
    );
    const now = () => Date.parse('2026-12-10T00:00:00.000Z');
    let releaseView!: () => void;
    const viewGate = new Promise<void>((resolve) => {
      releaseView = resolve;
    });
    const view = vi.fn(async () => {
      await viewGate;
      return {
        kind: 'ok' as const,
        view: {
          url: 'https://github.com/o/r/pull/42',
          title: 'PR 42',
          state: 'open' as const,
          headSha: 'b'.repeat(40),
          checks: 'failing' as const,
          failingChecks: ['CI / unit'],
          pendingChecks: ['CI / e2e'],
          pendingChecksTotal: 2,
        },
      };
    });
    const handle = startSessionPrRefreshTimer({
      workspaceRegistry: registry,
      env: {},
      observationEnabled: true,
      now,
      getPrWatchDeps: () => ({
        watchDir,
        locks: new PathMutexRegistry(),
        allowedHosts: new Set(['github.com']),
        viewPullRequest: view,
        now,
      }),
    });
    try {
      const first = handle!.refreshNow(trustedRuntime, SESSION_A, 42);
      const second = handle!.refreshNow(trustedRuntime, SESSION_A, 42);
      await vi.waitFor(() => expect(view).toHaveBeenCalledTimes(1));
      releaseView();
      const [one, two] = await Promise.all([first, second]);
      expect(one).toEqual(two);
      expect(one.kind).toBe('ok');
      if (one.kind !== 'ok') throw new Error('refresh did not succeed');
      expect(one.pr.activity).toMatchObject({
        observedAt: '2026-12-10T00:00:00.000Z',
        headSha: 'b'.repeat(40),
        checks: 'failing',
        failingChecks: ['CI / unit'],
        pendingChecks: ['CI / e2e'],
        pendingChecksTotal: 2,
      });
      expect((await readSessionPrs(prPath))?.[0]?.activity).toEqual(
        one.pr.activity,
      );
      expect(await fsp.readFile(otherPrPath, 'utf8')).toBe(otherBefore);
      expect(
        trustedRuntime.bridge.markSessionCatalogChanged,
      ).toHaveBeenCalledTimes(1);
    } finally {
      handle?.dispose();
      await handle?.stopWatch();
      releaseView();
      await removeTempTree(watchDir);
    }
  });

  it('refreshNow keeps concurrent refreshes of distinct PRs and distinct sessions independent', async () => {
    const trustedRuntime = timerRuntime('trusted', trustedCwd, true);
    const registry = createWorkspaceRegistry([trustedRuntime]);
    const prPathA = await seedPendingBinding(trustedRuntime, SESSION_A, 42);
    await upsertSessionPr(prPathA, {
      number: 43,
      url: 'https://github.com/o/r/pull/43',
      state: 'open',
    });
    const prPathB = await seedPendingBinding(trustedRuntime, SESSION_B, 42);
    const watchDir = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-pr-refresh-now-independent-'),
    );
    let tickMs = Date.parse('2026-12-10T01:00:00.000Z');
    const now = () => {
      tickMs += 1_000;
      return tickMs;
    };
    let releaseGate!: () => void;
    let gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    let shaChar = 'a';
    const view = vi.fn(async (url: string) => {
      await gate;
      const number = url.endsWith('/43') ? 43 : 42;
      const head =
        number === 43
          ? 'b'.repeat(40)
          : (shaChar = String.fromCharCode(shaChar.charCodeAt(0) + 1)).repeat(
              40,
            );
      return {
        kind: 'ok' as const,
        view: {
          url,
          title: `PR ${number}`,
          state: 'open' as const,
          headSha: head,
          checks: 'passing' as const,
          failingChecks: [],
        },
      };
    });
    const handle = startSessionPrRefreshTimer({
      workspaceRegistry: registry,
      env: {},
      observationEnabled: true,
      now,
      getPrWatchDeps: () => ({
        watchDir,
        locks: new PathMutexRegistry(),
        allowedHosts: new Set(['github.com']),
        viewPullRequest: view,
        now,
      }),
    });
    try {
      // Pair 1: same session, distinct PR numbers must not coalesce while pair1A
      // is in flight.
      const pair1A = handle!.refreshNow(trustedRuntime, SESSION_A, 42);
      await vi.waitFor(() => expect(view).toHaveBeenCalledTimes(1));
      const pair1B = handle!.refreshNow(trustedRuntime, SESSION_A, 43);
      releaseGate();
      const [res42, res43] = await Promise.all([pair1A, pair1B]);
      expect(view).toHaveBeenCalledTimes(2);
      expect(res42.kind).toBe('ok');
      expect(res43.kind).toBe('ok');
      if (res42.kind !== 'ok' || res43.kind !== 'ok') {
        throw new Error('pair 1 failed');
      }
      expect(res42.pr.number).toBe(42);
      expect(res43.pr.number).toBe(43);
      expect(res43.pr.activity?.headSha).toBe('b'.repeat(40));
      const savedA1 = await readSessionPrs(prPathA);
      expect(savedA1?.find((entry) => entry.number === 42)?.activity).toEqual(
        res42.pr.activity,
      );
      expect(savedA1?.find((entry) => entry.number === 43)?.activity).toEqual(
        res43.pr.activity,
      );

      // Pair 2: distinct sessions bound to the same PR number must not coalesce
      // into a single session's commit (both sidecars must receive fresh data).
      gate = new Promise<void>((resolve) => {
        releaseGate = resolve;
      });
      const pair2A = handle!.refreshNow(trustedRuntime, SESSION_A, 42);
      await vi.waitFor(() => expect(view).toHaveBeenCalledTimes(3));
      const pair2B = handle!.refreshNow(trustedRuntime, SESSION_B, 42);
      releaseGate();
      const [resSessionA, resSessionB] = await Promise.all([pair2A, pair2B]);
      expect(view).toHaveBeenCalledTimes(4);
      expect(resSessionA.kind).toBe('ok');
      expect(resSessionB.kind).toBe('ok');
      if (resSessionA.kind !== 'ok' || resSessionB.kind !== 'ok') {
        throw new Error('pair 2 failed');
      }
      const savedA2 = (await readSessionPrs(prPathA))?.find(
        (entry) => entry.number === 42,
      );
      const savedB2 = (await readSessionPrs(prPathB))?.find(
        (entry) => entry.number === 42,
      );
      expect(savedA2?.activity).toEqual(resSessionA.pr.activity);
      expect(savedB2?.activity).toEqual(resSessionB.pr.activity);
      expect(savedB2?.activity?.headSha).toBeDefined();
    } finally {
      handle?.dispose();
      await handle?.stopWatch();
      releaseGate();
      await removeTempTree(watchDir);
    }
  });

  it('refreshNow waits for the in-flight periodic view before observing a PR', async () => {
    const trustedRuntime = timerRuntime('trusted', trustedCwd, true);
    const registry = createWorkspaceRegistry([trustedRuntime]);
    await seedPendingBinding(trustedRuntime, SESSION_A, 42);
    const prPathB = await seedPendingBinding(trustedRuntime, SESSION_B, 43);
    const watchDir = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-pr-refresh-now-periodic-'),
    );
    let releasePeriodic!: () => void;
    const periodicGate = new Promise<void>((resolve) => {
      releasePeriodic = resolve;
    });
    let viewStarted!: () => void;
    const periodicStarted = new Promise<void>((resolve) => {
      viewStarted = resolve;
    });
    let activeViews = 0;
    let maxConcurrentViews = 0;
    const view = vi.fn(async (url: string) => {
      activeViews += 1;
      maxConcurrentViews = Math.max(maxConcurrentViews, activeViews);
      try {
        if (url.endsWith('/42')) {
          viewStarted();
          await periodicGate;
        }
        const is43 = url.endsWith('/43');
        return {
          kind: 'ok' as const,
          view: {
            url,
            title: is43 ? 'PR 43' : 'PR 42',
            state: 'open' as const,
            headSha: (is43 ? 'b' : 'a').repeat(40),
            checks: 'passing' as const,
            failingChecks: [],
          },
        };
      } finally {
        activeViews -= 1;
      }
    });
    let clockMs = Date.parse('2026-12-10T10:00:00.000Z');
    const now = () => ++clockMs;
    vi.useFakeTimers();
    const handle = startSessionPrRefreshTimer({
      workspaceRegistry: registry,
      env: {},
      observationEnabled: true,
      now,
      getPrWatchDeps: () => ({
        watchDir,
        locks: new PathMutexRegistry(),
        allowedHosts: new Set(['github.com']),
        viewPullRequest: view,
        now,
      }),
    });
    try {
      const periodic = vi.advanceTimersByTimeAsync(60_000);
      await periodicStarted;
      // Switch to real timers so real async fs I/O inside refreshBoundSessionPr
      // would reach viewPullRequest if `while (running) await tickIdle()` were
      // missing; #43 sits in a distinct session and PR lock from #42.
      vi.useRealTimers();
      const manual = handle!.refreshNow(trustedRuntime, SESSION_B, 43);
      await new Promise((resolve) => setTimeout(resolve, 120));
      expect(view).toHaveBeenCalledTimes(1);
      expect(maxConcurrentViews).toBe(1);
      releasePeriodic();
      await periodic;
      await handle!.whenIdle();
      const manualResult = await manual;
      expect(manualResult).toMatchObject({
        kind: 'ok',
        pr: { number: 43, activity: { headSha: 'b'.repeat(40) } },
      });
      expect((await readSessionPrs(prPathB))?.[0]?.activity?.headSha).toBe(
        'b'.repeat(40),
      );
      expect(maxConcurrentViews).toBe(1);
    } finally {
      releasePeriodic();
      vi.useRealTimers();
      handle?.dispose();
      await handle?.stopWatch();
      await removeTempTree(watchDir);
    }
  });

  it('refreshNow refuses unbound, disallowed, terminal, and unsupported targets without a view', async () => {
    const trustedRuntime = timerRuntime('trusted', trustedCwd, true);
    const registry = createWorkspaceRegistry([trustedRuntime]);
    const prPath = await seedPendingBinding(trustedRuntime, SESSION_A, 42, {
      url: 'https://github.invalid/o/r/pull/42',
    });
    await upsertSessionPr(prPath, {
      number: 43,
      url: 'https://github.com/o/r/pull/43',
      state: 'merged',
    });
    await upsertSessionPr(prPath, {
      number: 44,
      url: 'https://code.alibaba-inc.com/x/y/codereview/44',
      state: 'open',
    });
    const watchDir = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-pr-refresh-now-refused-'),
    );
    const view = vi.fn();
    const handle = startSessionPrRefreshTimer({
      workspaceRegistry: registry,
      env: {},
      observationEnabled: true,
      getPrWatchDeps: () => ({
        watchDir,
        locks: new PathMutexRegistry(),
        allowedHosts: new Set(['github.com']),
        viewPullRequest: view,
      }),
    });
    try {
      for (const [number, status, code] of [
        [99, 404, 'pr_not_bound'],
        [42, 403, 'pr_host_not_allowed'],
        [43, 409, 'pr_terminal'],
        [44, 400, 'pr_refresh_unsupported'],
      ] as const) {
        const result = await handle!.refreshNow(
          trustedRuntime,
          SESSION_A,
          number,
        );
        expect(result).toMatchObject({ kind: 'error', status, code });
      }
      await fsp.rm(prPath);
      const absent = await handle!.refreshNow(trustedRuntime, SESSION_A, 42);
      expect(absent).toMatchObject({
        kind: 'error',
        status: 404,
        code: 'pr_not_bound',
        retryable: false,
      });
      await expect(fsp.stat(prPath)).rejects.toMatchObject({ code: 'ENOENT' });
      expect(view).not.toHaveBeenCalled();
      expect(
        trustedRuntime.bridge.markSessionCatalogChanged,
      ).not.toHaveBeenCalled();
    } finally {
      handle?.dispose();
      await handle?.stopWatch();
      await removeTempTree(watchDir);
    }
  });

  it('refreshNow respects a live foreign watch owner without spawning a view', async () => {
    const trustedRuntime = timerRuntime('trusted', trustedCwd, true);
    const registry = createWorkspaceRegistry([trustedRuntime]);
    const prPath = await seedPendingBinding(trustedRuntime, SESSION_A, 42);
    const before = await fsp.readFile(prPath, 'utf8');
    const watchDir = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-pr-refresh-now-blocked-'),
    );
    const sleeper = spawn(
      process.execPath,
      ['-e', 'setTimeout(() => {}, 30000)'],
      { stdio: 'ignore' },
    );
    const childPid = sleeper.pid!;
    await fsp.writeFile(
      prWatchOwnerPath(watchDir),
      JSON.stringify({
        ...buildPrWatchOwnerRecord(),
        pid: childPid,
        procStart: readPidfileProcessToken(childPid),
      }),
    );
    const view = vi.fn();
    const handle = startSessionPrRefreshTimer({
      workspaceRegistry: registry,
      env: {},
      observationEnabled: true,
      getPrWatchDeps: () => ({
        watchDir,
        locks: new PathMutexRegistry(),
        allowedHosts: new Set(['github.com']),
        viewPullRequest: view,
        log: () => {},
      }),
    });
    try {
      const result = await handle!.refreshNow(trustedRuntime, SESSION_A, 42);
      expect(result).toMatchObject({
        kind: 'error',
        status: 503,
        code: 'pr_watch_owner_blocked',
        retryable: true,
      });
      expect(view).not.toHaveBeenCalled();
      expect(await fsp.readFile(prPath, 'utf8')).toBe(before);
      expect(
        JSON.parse(await fsp.readFile(prWatchOwnerPath(watchDir), 'utf8')).pid,
      ).toBe(childPid);
    } finally {
      handle?.dispose();
      await handle?.stopWatch();
      sleeper.kill('SIGTERM');
      await removeTempTree(watchDir);
    }
  });

  it('refreshNow publishes a terminal lifecycle without requiring activity', async () => {
    const trustedRuntime = timerRuntime('trusted', trustedCwd, true);
    const registry = createWorkspaceRegistry([trustedRuntime]);
    const prPath = await seedPendingBinding(trustedRuntime, SESSION_A, 42);
    const watchDir = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-pr-refresh-now-terminal-'),
    );
    const handle = startSessionPrRefreshTimer({
      workspaceRegistry: registry,
      env: {},
      observationEnabled: true,
      getPrWatchDeps: () => ({
        watchDir,
        locks: new PathMutexRegistry(),
        allowedHosts: new Set(['github.com']),
        viewPullRequest: async () => ({
          kind: 'ok' as const,
          view: {
            url: 'https://github.com/o/r/pull/42',
            title: 'PR 42',
            state: 'merged' as const,
            headSha: 'b'.repeat(40),
            checks: 'passing' as const,
            failingChecks: [],
          },
        }),
      }),
    });
    try {
      const result = await handle!.refreshNow(trustedRuntime, SESSION_A, 42);
      expect(result.kind).toBe('ok');
      if (result.kind !== 'ok') throw new Error('refresh did not succeed');
      expect(result.pr.state).toBe('merged');
      expect(result.pr.activity).toBeUndefined();
      expect((await readSessionPrs(prPath))?.[0]?.state).toBe('merged');
    } finally {
      handle?.dispose();
      await handle?.stopWatch();
      await removeTempTree(watchDir);
    }
  });

  it('refreshNow treats an identical closed PR as a committed no-op', async () => {
    const trustedRuntime = timerRuntime('trusted', trustedCwd, true);
    const registry = createWorkspaceRegistry([trustedRuntime]);
    const prPath = await seedPendingBinding(trustedRuntime, SESSION_A, 42, {
      state: 'closed',
    });
    const before = await fsp.readFile(prPath, 'utf8');
    const watchDir = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-pr-refresh-now-closed-noop-'),
    );
    const view = vi.fn(async () => ({
      kind: 'ok' as const,
      view: {
        url: 'https://github.com/o/r/pull/42',
        title: 'Closed PR 42',
        state: 'closed' as const,
        headSha: 'a'.repeat(40),
        checks: 'passing' as const,
        failingChecks: [],
      },
    }));
    const handle = startSessionPrRefreshTimer({
      workspaceRegistry: registry,
      env: {},
      observationEnabled: true,
      getPrWatchDeps: () => ({
        watchDir,
        locks: new PathMutexRegistry(),
        allowedHosts: new Set(['github.com']),
        viewPullRequest: view,
      }),
    });
    try {
      const result = await handle!.refreshNow(trustedRuntime, SESSION_A, 42);
      expect(result.kind).toBe('ok');
      if (result.kind !== 'ok') throw new Error('refresh did not succeed');
      expect(result.pr.state).toBe('closed');
      expect(result.pr.activity).toBeUndefined();
      expect(await fsp.readFile(prPath, 'utf8')).toBe(before);
      expect(view).toHaveBeenCalledTimes(1);
      expect(
        trustedRuntime.bridge.markSessionCatalogChanged,
      ).not.toHaveBeenCalled();
    } finally {
      handle?.dispose();
      await handle?.stopWatch();
      await removeTempTree(watchDir);
    }
  });

  it('refreshNow preserves unobserved comments, not the old CI/pending fields', async () => {
    const trustedRuntime = timerRuntime('trusted', trustedCwd, true);
    const registry = createWorkspaceRegistry([trustedRuntime]);
    const prPath = await seedPendingBinding(trustedRuntime, SESSION_A, 42);
    await updateSessionPrStates(
      prPath,
      new Map([
        [
          42,
          {
            url: 'https://github.com/o/r/pull/42',
            state: 'open',
            activity: {
              observedAt: '2026-12-01T00:00:00.000Z',
              commentsObservedAt: '2026-12-01T00:00:00.000Z',
              headSha: 'a'.repeat(40),
              checks: 'pending',
              pendingChecks: ['CI / old'],
              latestComment: {
                id: 'legacy-comment',
                createdAt: '2026-12-01T00:00:00.000Z',
                author: 'reviewer',
              },
              unresolvedReviewThreads: 2,
              unresolvedReviewThreadsTruncated: true,
            },
          },
        ],
      ]),
    );
    const watchDir = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-pr-refresh-now-preserve-comment-'),
    );
    const handle = startSessionPrRefreshTimer({
      workspaceRegistry: registry,
      env: {},
      observationEnabled: true,
      getPrWatchDeps: () => ({
        watchDir,
        locks: new PathMutexRegistry(),
        allowedHosts: new Set(['github.com']),
        viewPullRequest: async () => ({
          kind: 'ok' as const,
          view: {
            url: 'https://github.com/o/r/pull/42',
            title: 'New CI result',
            state: 'open' as const,
            headSha: 'b'.repeat(40),
            checks: 'passing' as const,
            failingChecks: [],
          },
        }),
        viewCommentActivity: async () => ({
          kind: 'failed' as const,
          reason: 'graphql_failed' as const,
          message: 'comment read failed',
        }),
      }),
    });
    try {
      const result = await handle!.refreshNow(trustedRuntime, SESSION_A, 42);
      expect(result.kind).toBe('ok');
      if (result.kind !== 'ok') throw new Error('refresh did not succeed');
      expect(result.pr.activity).toMatchObject({
        headSha: 'b'.repeat(40),
        commentsObservedAt: '2026-12-01T00:00:00.000Z',
        latestComment: { id: 'legacy-comment', author: 'reviewer' },
        unresolvedReviewThreads: 2,
        unresolvedReviewThreadsTruncated: true,
        checks: 'passing',
      });
      expect(result.pr.activity?.pendingChecks).toBeUndefined();
      expect((await readSessionPrs(prPath))?.[0]?.activity).toEqual(
        result.pr.activity,
      );
    } finally {
      handle?.dispose();
      await handle?.stopWatch();
      await removeTempTree(watchDir);
    }
  });

  it('refreshNow clears comments replaced by an authoritative empty observation', async () => {
    const trustedRuntime = timerRuntime('trusted', trustedCwd, true);
    const registry = createWorkspaceRegistry([trustedRuntime]);
    const prPath = await seedPendingBinding(trustedRuntime, SESSION_A, 42);
    await updateSessionPrStates(
      prPath,
      new Map([
        [
          42,
          {
            url: 'https://github.com/o/r/pull/42',
            state: 'open',
            activity: {
              observedAt: '2026-12-01T00:00:00.000Z',
              commentsObservedAt: '2026-12-01T00:00:00.000Z',
              headSha: 'a'.repeat(40),
              checks: 'pending',
              latestComment: {
                id: 'legacy-comment',
                createdAt: '2026-12-01T00:00:00.000Z',
                author: 'reviewer',
              },
              unresolvedReviewThreads: 2,
              unresolvedReviewThreadsTruncated: true,
            },
          },
        ],
      ]),
    );
    const watchDir = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-pr-refresh-now-empty-comments-'),
    );
    const handle = startSessionPrRefreshTimer({
      workspaceRegistry: registry,
      env: {},
      observationEnabled: true,
      getPrWatchDeps: () => ({
        watchDir,
        locks: new PathMutexRegistry(),
        allowedHosts: new Set(['github.com']),
        viewPullRequest: async () => ({
          kind: 'ok' as const,
          view: {
            url: 'https://github.com/o/r/pull/42',
            title: 'Resolved PR',
            state: 'open' as const,
            headSha: 'b'.repeat(40),
            checks: 'passing' as const,
            failingChecks: [],
          },
        }),
        viewCommentActivity: async () => ({
          kind: 'ok' as const,
          unresolvedReviewThreads: 0,
        }),
      }),
    });
    try {
      const result = await handle!.refreshNow(trustedRuntime, SESSION_A, 42);
      expect(result.kind).toBe('ok');
      if (result.kind !== 'ok') throw new Error('refresh did not succeed');
      expect(result.pr.activity?.latestComment).toBeUndefined();
      expect(result.pr.activity?.unresolvedReviewThreads).toBeUndefined();
      expect(
        result.pr.activity?.unresolvedReviewThreadsTruncated,
      ).toBeUndefined();
      expect(result.pr.activity?.commentsObservedAt).not.toBe(
        '2026-12-01T00:00:00.000Z',
      );
      expect((await readSessionPrs(prPath))?.[0]?.activity).toEqual(
        result.pr.activity,
      );
    } finally {
      handle?.dispose();
      await handle?.stopWatch();
      await removeTempTree(watchDir);
    }
  });

  it('refreshNow preserves the old sidecar when the new observation is unavailable', async () => {
    const trustedRuntime = timerRuntime('trusted', trustedCwd, true);
    const registry = createWorkspaceRegistry([trustedRuntime]);
    const prPath = await seedPendingBinding(trustedRuntime, SESSION_A, 42);
    await updateSessionPrStates(
      prPath,
      new Map([
        [
          42,
          {
            url: 'https://github.com/o/r/pull/42',
            state: 'open',
            activity: {
              observedAt: '2026-12-01T00:00:00.000Z',
              commentsObservedAt: '2026-12-01T00:00:00.000Z',
              headSha: 'a'.repeat(40),
              checks: 'pending',
              pendingChecks: ['CI / old'],
            },
          },
        ],
      ]),
    );
    const before = await fsp.readFile(prPath, 'utf8');
    const watchDir = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-pr-refresh-now-failure-'),
    );
    const now = () => Date.parse('2026-12-10T00:00:00.000Z');
    const view = vi.fn(async () => ({
      kind: 'failed' as const,
      reason: 'gh_failed' as const,
      message: 'unavailable',
    }));
    const handle = startSessionPrRefreshTimer({
      workspaceRegistry: registry,
      env: {},
      observationEnabled: true,
      now,
      getPrWatchDeps: () => ({
        watchDir,
        locks: new PathMutexRegistry(),
        allowedHosts: new Set(['github.com']),
        viewPullRequest: view,
        now,
      }),
    });
    try {
      const result = await handle!.refreshNow(trustedRuntime, SESSION_A, 42);
      expect(result).toMatchObject({
        kind: 'error',
        status: 503,
        code: 'pr_view_unavailable',
      });
      expect(await fsp.readFile(prPath, 'utf8')).toBe(before);
      expect(
        trustedRuntime.bridge.markSessionCatalogChanged,
      ).not.toHaveBeenCalled();
    } finally {
      handle?.dispose();
      await handle?.stopWatch();
      await removeTempTree(watchDir);
    }
  });

  it('refreshNow fails closed after the timer is disposed', async () => {
    const trustedRuntime = timerRuntime('trusted', trustedCwd, true);
    const registry = createWorkspaceRegistry([trustedRuntime]);
    await seedPendingBinding(trustedRuntime, SESSION_A, 42);
    const watchDir = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-pr-refresh-now-disposed-'),
    );
    const view = vi.fn();
    const handle = startSessionPrRefreshTimer({
      workspaceRegistry: registry,
      env: {},
      observationEnabled: true,
      getPrWatchDeps: () => ({
        watchDir,
        locks: new PathMutexRegistry(),
        allowedHosts: new Set(['github.com']),
        viewPullRequest: view,
      }),
    })!;
    handle.dispose();
    try {
      expect(handle.isRefreshAvailable()).toBe(false);
      const result = await handle.refreshNow(trustedRuntime, SESSION_A, 42);
      expect(result).toMatchObject({
        kind: 'error',
        status: 503,
        code: 'pr_refresh_disabled',
        retryable: true,
      });
      expect(view).not.toHaveBeenCalled();
    } finally {
      handle.dispose();
      await handle.stopWatch();
      await removeTempTree(watchDir);
    }
  });

  it('isRefreshAvailable reflects observationEnabled and watch deps availability, and refreshNow accepts an identical-timestamp committed open snapshot as idempotent', async () => {
    const trustedRuntime = timerRuntime('trusted', trustedCwd, true);
    const registry = createWorkspaceRegistry([trustedRuntime]);
    await seedPendingBinding(trustedRuntime, SESSION_A, 42);
    const watchDir = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-pr-refresh-now-idempotent-open-'),
    );
    const fixedNow = () => Date.parse('2026-12-10T10:00:00.000Z');
    let watchAvailable = false;
    const handle = startSessionPrRefreshTimer({
      workspaceRegistry: registry,
      env: {},
      observationEnabled: true,
      now: fixedNow,
      getPrWatchDeps: () =>
        watchAvailable
          ? {
              watchDir,
              locks: new PathMutexRegistry(),
              allowedHosts: new Set(['github.com']),
              viewPullRequest: async () => ({
                kind: 'ok' as const,
                view: {
                  url: 'https://github.com/o/r/pull/42',
                  title: 'PR 42',
                  state: 'open' as const,
                  headSha: 'a'.repeat(40),
                  checks: 'passing' as const,
                  failingChecks: [],
                },
              }),
              now: fixedNow,
            }
          : undefined,
    })!;
    const disabledObs = startSessionPrRefreshTimer({
      workspaceRegistry: registry,
      env: {},
      observationEnabled: false,
      getPrWatchDeps: () => ({
        watchDir,
        locks: new PathMutexRegistry(),
        allowedHosts: new Set(['github.com']),
      }),
    })!;
    try {
      expect(handle.isRefreshAvailable()).toBe(false);
      expect(disabledObs.isRefreshAvailable()).toBe(false);

      watchAvailable = true;
      expect(handle.isRefreshAvailable()).toBe(true);

      const first = await handle.refreshNow(trustedRuntime, SESSION_A, 42);
      expect(first.kind).toBe('ok');
      // Same frozen timestamp & identical open observation must succeed
      // idempotently instead of reporting pr_refresh_not_committed.
      const second = await handle.refreshNow(trustedRuntime, SESSION_A, 42);
      expect(second).toEqual(first);
    } finally {
      handle.dispose();
      disabledObs.dispose();
      await handle.stopWatch();
      await disabledObs.stopWatch();
      await removeTempTree(watchDir);
    }
  });

  it('refreshNow bypasses periodic failure backoff and clears the streak when upstream recovers', async () => {
    const trustedRuntime = timerRuntime('trusted', trustedCwd, true);
    const registry = createWorkspaceRegistry([trustedRuntime]);
    await seedPendingBinding(trustedRuntime, SESSION_A, 42);
    const watchDir = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-pr-refresh-now-backoff-'),
    );
    let nowMs = Date.parse('2026-12-10T10:00:00.000Z');
    const now = () => nowMs;
    let mode: 'rate_limit' | 'ok' = 'rate_limit';
    const view = vi.fn(async () => {
      if (mode === 'rate_limit') {
        return {
          kind: 'failed' as const,
          reason: 'gh_failed' as const,
          message: 'HTTP 429 Too Many Requests',
        };
      }
      return {
        kind: 'ok' as const,
        view: {
          url: 'https://github.com/o/r/pull/42',
          title: 'Recovered PR',
          state: 'open' as const,
          headSha: 'f'.repeat(40),
          mergeable: 'mergeable' as const,
          checks: 'passing' as const,
          failingChecks: [],
        },
      };
    });
    vi.useFakeTimers();
    const handle = startSessionPrRefreshTimer({
      workspaceRegistry: registry,
      env: { QWEN_SESSION_PR_REFRESH_MINUTES: '1' },
      observationEnabled: true,
      now,
      getPrWatchDeps: () => ({
        watchDir,
        locks: new PathMutexRegistry(),
        allowedHosts: new Set(['github.com']),
        viewPullRequest: view,
        now,
      }),
    })!;
    try {
      // Periodic tick hits HTTP 429 and arms a 15-minute backoff in prWatchViewFailures.
      await vi.advanceTimersByTimeAsync(60_000);
      await handle.whenIdle();
      expect(view).toHaveBeenCalledTimes(1);

      // Next periodic tick 1 minute later is suppressed by the 15-minute backoff.
      nowMs += 60_000;
      await vi.advanceTimersByTimeAsync(60_000);
      await handle.whenIdle();
      expect(view).toHaveBeenCalledTimes(1);

      handle.scheduleBindRefresh?.(trustedRuntime, SESSION_A, 42);
      await vi.advanceTimersByTimeAsync(6_000);
      await handle.whenIdle();
      expect(view).toHaveBeenCalledTimes(1);

      // Upstream recovers while still inside the 15-minute backoff window;
      // explicit manual refresh MUST still invoke gh and succeed.
      mode = 'ok';
      nowMs += 5_000;
      const manual = await handle.refreshNow(trustedRuntime, SESSION_A, 42);
      expect(manual).toMatchObject({
        kind: 'ok',
        pr: { activity: { headSha: 'f'.repeat(40) } },
      });
      expect(view).toHaveBeenCalledTimes(2);

      // Clearing the streak lets the next periodic tick observe again too.
      nowMs += 60_000;
      await vi.advanceTimersByTimeAsync(60_000);
      await handle.whenIdle();
      expect(view).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
      handle.dispose();
      await handle.stopWatch();
      await removeTempTree(watchDir);
    }
  });

  it('refreshNow clears legacy comments on an authoritative empty observation even within the exact same millisecond', async () => {
    const trustedRuntime = timerRuntime('trusted', trustedCwd, true);
    const registry = createWorkspaceRegistry([trustedRuntime]);
    const prPath = await seedPendingBinding(trustedRuntime, SESSION_A, 42);
    const sameTs = '2026-12-01T00:00:00.000Z';
    const frozenNow = () => Date.parse(sameTs);
    await updateSessionPrStates(
      prPath,
      new Map([
        [
          42,
          {
            url: 'https://github.com/o/r/pull/42',
            state: 'open',
            activity: {
              observedAt: sameTs,
              commentsObservedAt: sameTs,
              headSha: 'a'.repeat(40),
              checks: 'pending',
              latestComment: {
                id: 'same-ms-comment',
                createdAt: sameTs,
                author: 'reviewer',
              },
              unresolvedReviewThreads: 3,
              unresolvedReviewThreadsTruncated: true,
            },
          },
        ],
      ]),
    );
    const watchDir = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-pr-refresh-now-same-ms-empty-'),
    );
    const handle = startSessionPrRefreshTimer({
      workspaceRegistry: registry,
      env: {},
      observationEnabled: true,
      now: frozenNow,
      getPrWatchDeps: () => ({
        watchDir,
        locks: new PathMutexRegistry(),
        allowedHosts: new Set(['github.com']),
        now: frozenNow,
        viewPullRequest: async () => ({
          kind: 'ok' as const,
          view: {
            url: 'https://github.com/o/r/pull/42',
            title: 'Same-ms cleared PR',
            state: 'open' as const,
            headSha: 'b'.repeat(40),
            checks: 'passing' as const,
            failingChecks: [],
          },
        }),
        viewCommentActivity: async () => ({
          kind: 'ok' as const,
          unresolvedReviewThreads: 0,
        }),
      }),
    })!;
    try {
      const result = await handle.refreshNow(trustedRuntime, SESSION_A, 42);
      expect(result.kind).toBe('ok');
      if (result.kind !== 'ok') throw new Error('expected ok');
      expect(result.pr.activity?.latestComment).toBeUndefined();
      expect(result.pr.activity?.unresolvedReviewThreads).toBeUndefined();
      expect(
        result.pr.activity?.unresolvedReviewThreadsTruncated,
      ).toBeUndefined();
    } finally {
      handle.dispose();
      await handle.stopWatch();
      await removeTempTree(watchDir);
    }
  });

  it('installSessionPrRefreshLocals holds sessionPrRefreshBoot until depsReady settles and guards stale generations', async () => {
    let resolveDeps!: () => void;
    const depsReady = new Promise<void>((resolve) => {
      resolveDeps = resolve;
    });
    let available = false;
    const fakeHandle = {
      isRefreshAvailable: () => available,
      refreshNow: vi.fn(),
      drainNow: vi.fn().mockResolvedValue(undefined),
      dispose: vi.fn(),
      stopWatch: vi.fn().mockResolvedValue(undefined),
      whenIdle: vi.fn().mockResolvedValue(undefined),
    } as unknown as NonNullable<ReturnType<typeof startSessionPrRefreshTimer>>;

    const locals: Record<string, unknown> = {};
    const boot = installSessionPrRefreshLocals(locals, {
      getTimer: () => fakeHandle,
      handle: fakeHandle,
      depsReady,
      isCurrentGeneration: () => true,
    });
    locals['sessionPrRefreshBoot'] = boot;

    // While depsReady is still in flight, boot stays non-undefined and bound
    // stays unset so /capabilities advertises readiness via the boot guard and
    // POST awaits boot instead of seeing isAvailable() === false.
    expect(locals['sessionPrRefreshBoot']).toBe(boot);
    expect(locals['sessionPrRefreshBound']).toBeUndefined();
    expect(typeof locals['prWatchDrainNow']).toBe('function');

    available = true;
    resolveDeps();
    await boot;

    expect(locals['sessionPrRefreshBoot']).toBeUndefined();
    const bound = locals['sessionPrRefreshBound'] as {
      isAvailable: () => boolean;
    };
    expect(typeof bound).toBe('function');
    expect(bound.isAvailable()).toBe(true);

    // Stale generation must not overwrite newer boot/bound locals.
    const newerBoot = Promise.resolve();
    const staleLocals: Record<string, unknown> = {
      sessionPrRefreshBoot: newerBoot,
    };
    await installSessionPrRefreshLocals(staleLocals, {
      getTimer: () => fakeHandle,
      handle: fakeHandle,
      depsReady: Promise.resolve(),
      isCurrentGeneration: () => false,
    });
    expect(staleLocals['sessionPrRefreshBoot']).toBe(newerBoot);
    expect(staleLocals['sessionPrRefreshBound']).toBeUndefined();
  });

  it('refreshNow projects an already-merged watch state onto a stale open sidecar while failing closed on corrupt watch files', async () => {
    const trustedRuntime = timerRuntime('trusted', trustedCwd, true);
    const registry = createWorkspaceRegistry([trustedRuntime]);
    const pr42Url = 'https://github.com/acme/repo/pull/42';
    const pr43Url = 'https://github.com/acme/repo/pull/43';
    const prPath = await seedPendingBinding(trustedRuntime, SESSION_A, 42, {
      url: pr42Url,
    });
    await fsp.writeFile(
      prPath,
      JSON.stringify({
        prs: [
          {
            number: 42,
            url: pr42Url,
            state: 'open',
            createdAt: '2026-11-08T00:00:00.000Z',
            activity: {
              observedAt: '2026-11-08T00:00:00.000Z',
              headSha: 'a'.repeat(40),
              checks: 'pending',
              pendingChecks: ['CI / unit'],
            },
          },
          {
            number: 43,
            url: pr43Url,
            state: 'open',
            createdAt: '2026-11-08T00:00:00.000Z',
            activity: {
              observedAt: '2026-11-08T00:00:00.000Z',
              headSha: 'b'.repeat(40),
              checks: 'pending',
            },
          },
        ],
      }),
    );

    const watchDir = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-pr-watch-terminal-proj-'),
    );
    const id42 = { host: 'github.com', repo: 'acme/repo', number: 42 };
    const id43 = { host: 'github.com', repo: 'acme/repo', number: 43 };
    await writePrWatchState(watchDir, id42, {
      pr: id42,
      state: 'merged',
      observedAt: '2026-11-08T00:05:00.000Z',
    });
    await fsp.mkdir(prWatchFilePath(watchDir, id43), { recursive: true });

    const viewPullRequest = vi.fn();
    const handle = startSessionPrRefreshTimer({
      workspaceRegistry: registry,
      env: { QWEN_SESSION_PR_REFRESH_MINUTES: '60' },
      observationEnabled: true,
      getPrWatchDeps: () => ({
        watchDir,
        locks: new PathMutexRegistry(),
        allowedHosts: new Set(['github.com']),
        viewPullRequest,
        now: () => Date.parse('2026-11-08T00:10:00.000Z'),
      }),
    })!;
    try {
      const mergedResult = await handle.refreshNow(
        trustedRuntime,
        SESSION_A,
        42,
      );
      expect(mergedResult.kind).toBe('ok');
      if (mergedResult.kind !== 'ok') throw new Error('expected ok');
      expect(mergedResult.pr.state).toBe('merged');
      expect(mergedResult.pr.activity).toBeUndefined();
      expect(viewPullRequest).not.toHaveBeenCalled();

      const corruptResult = await handle.refreshNow(
        trustedRuntime,
        SESSION_A,
        43,
      );
      expect(corruptResult).toMatchObject({
        kind: 'error',
        status: 503,
        code: 'pr_view_unavailable',
      });
    } finally {
      handle.dispose();
      await handle.stopWatch();
      await removeTempTree(watchDir);
    }
  });

  it('keeps the graceful stopPrWatch window when dispose() runs before stopWatch() and deduplicates concurrent stopWatch()', async () => {
    const trustedRuntime = timerRuntime('trusted', trustedCwd, true);
    const registry = createWorkspaceRegistry([trustedRuntime]);
    await seedPendingBinding(trustedRuntime, SESSION_A, 42);
    const watchDir = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-pr-watch-dispose-before-stop-'),
    );
    const now = () => Date.parse('2026-11-08T00:00:00.000Z');
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [],
    });

    let capturedSignal: AbortSignal | undefined;
    let viewStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      viewStarted = resolve;
    });
    let releaseView!: () => void;
    const viewGate = new Promise<void>((resolve) => {
      releaseView = resolve;
    });

    vi.useFakeTimers();
    const handle = startSessionPrRefreshTimer({
      workspaceRegistry: registry,
      env: { QWEN_SESSION_PR_REFRESH_MINUTES: '1' },
      now,
      observationEnabled: true,
      getPrWatchDeps: () => ({
        watchDir,
        locks: new PathMutexRegistry(),
        allowedHosts: new Set(['github.com']),
        viewPullRequest: async (_url, _cwd, _env, options) => {
          capturedSignal = options?.signal;
          viewStarted();
          await viewGate;
          return {
            kind: 'ok' as const,
            view: {
              number: 42,
              url: 'https://github.com/acme/repo/pull/42',
              title: 'PR 42',
              state: 'open' as const,
              headSha: 'a'.repeat(40),
              mergeable: 'mergeable' as const,
              checks: 'passing' as const,
              failingChecks: [],
            },
          };
        },
        now,
      }),
    });
    try {
      await vi.advanceTimersByTimeAsync(60_000);
      await started;
      expect(capturedSignal?.aborted).toBe(false);

      // Mirrors run-qwen-serve.ts where hostDrain invokes dispose() before
      // appDrains invokes stopWatch().
      handle!.dispose();
      expect(capturedSignal?.aborted).toBe(false);

      const p1 = handle!.stopWatch();
      const p2 = handle!.stopWatch();
      expect(p1).toBe(p2);

      // Still inside the graceful shutdown window — observation may complete cleanly.
      await vi.advanceTimersByTimeAsync(1_000);
      expect(capturedSignal?.aborted).toBe(false);

      releaseView();
      await p1;
      expect(capturedSignal?.aborted).toBe(true);
    } finally {
      handle?.dispose();
      await removeTempTree(watchDir);
    }
  });

  it('periodic tick waits for an in-flight manual refresh instead of skipping the sweep', async () => {
    const trustedRuntime = timerRuntime('trusted', trustedCwd, true);
    const registry = createWorkspaceRegistry([trustedRuntime]);
    await seedPendingBinding(trustedRuntime, SESSION_A, 42);
    await seedPendingBinding(trustedRuntime, SESSION_B, 43);
    const watchDir = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-pr-refresh-tick-waits-manual-'),
    );
    let releaseManual!: () => void;
    const manualGate = new Promise<void>((resolve) => {
      releaseManual = resolve;
    });
    let manualStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      manualStarted = resolve;
    });
    const view = vi.fn(async (url: string) => {
      if (url.endsWith('/42')) {
        manualStarted();
        await manualGate;
      }
      const is43 = url.endsWith('/43');
      return {
        kind: 'ok' as const,
        view: {
          url,
          title: is43 ? 'PR 43' : 'PR 42',
          state: 'open' as const,
          headSha: (is43 ? 'b' : 'a').repeat(40),
          checks: 'passing' as const,
          failingChecks: [],
        },
      };
    });
    let clockMs = Date.parse('2026-12-10T11:00:00.000Z');
    const now = () => ++clockMs;
    vi.useFakeTimers();
    const handle = startSessionPrRefreshTimer({
      workspaceRegistry: registry,
      env: {},
      observationEnabled: true,
      now,
      getPrWatchDeps: () => ({
        watchDir,
        locks: new PathMutexRegistry(),
        allowedHosts: new Set(['github.com']),
        viewPullRequest: view,
        now,
      }),
    });
    try {
      const manual = handle!.refreshNow(trustedRuntime, SESSION_A, 42);
      await started;
      expect(view).toHaveBeenCalledTimes(1);
      const timerAdvance = vi.advanceTimersByTimeAsync(60_000);
      releaseManual();
      await manual;
      await timerAdvance;
      await handle!.whenIdle();
      expect(view.mock.calls.some(([url]) => String(url).endsWith('/43'))).toBe(
        true,
      );
    } finally {
      releaseManual();
      vi.useRealTimers();
      handle?.dispose();
      await handle?.stopWatch();
      await removeTempTree(watchDir);
    }
  });

  it('does not coalesce an explicit refresh onto an in-flight automatic fast refresh', async () => {
    const trustedRuntime = timerRuntime('trusted', trustedCwd, true);
    const registry = createWorkspaceRegistry([trustedRuntime]);
    await seedPendingBinding(trustedRuntime, SESSION_A, 42);
    const watchDir = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-pr-refresh-manual-vs-auto-'),
    );
    let releaseAuto!: () => void;
    const autoGate = new Promise<void>((resolve) => {
      releaseAuto = resolve;
    });
    let autoStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      autoStarted = resolve;
    });
    let callNumber = 0;
    const view = vi.fn(async (url: string) => {
      callNumber += 1;
      if (callNumber === 1) {
        autoStarted();
        await autoGate;
      }
      return {
        kind: 'ok' as const,
        view: {
          url,
          title: 'PR 42',
          state: 'open' as const,
          headSha: 'b'.repeat(40),
          checks: 'passing' as const,
          failingChecks: [],
        },
      };
    });
    let clockMs = Date.parse('2026-12-10T12:00:00.000Z');
    const now = () => ++clockMs;
    vi.useFakeTimers();
    const handle = startSessionPrRefreshTimer({
      workspaceRegistry: registry,
      env: {},
      observationEnabled: true,
      now,
      getPrWatchDeps: () => ({
        watchDir,
        locks: new PathMutexRegistry(),
        allowedHosts: new Set(['github.com']),
        viewPullRequest: view,
        now,
      }),
    });
    try {
      expect(handle?.scheduleBindRefresh).toBeDefined();
      handle?.scheduleBindRefresh?.(trustedRuntime, SESSION_A, 42);
      const advance = vi.advanceTimersByTimeAsync(6_000);
      await started;
      expect(view).toHaveBeenCalledTimes(1);
      const manual = handle!.refreshNow(trustedRuntime, SESSION_A, 42);
      releaseAuto();
      const manualResult = await manual;
      await advance;
      await handle!.whenIdle();
      expect(manualResult.kind).toBe('ok');
      expect(view).toHaveBeenCalledTimes(2);
    } finally {
      releaseAuto();
      vi.useRealTimers();
      handle?.dispose();
      await handle?.stopWatch();
      await removeTempTree(watchDir);
    }
  });
});
