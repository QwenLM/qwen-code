/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import {
  createWorkspaceGenerationGuard,
  type WorkspaceEntry,
  type WorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import {
  AutofixCentralDriver,
  resolveStrictWorkspaceRuntime,
} from './autofix-central-driver.js';
import { DEFAULT_AUTOFIX_PR_AUDIT_CONFIG } from './pr-watch-config.js';
import type { PrWatchState } from './pr-watch-store.js';

describe('AutofixCentralDriver preCompressSession call site', () => {
  function makeDriverHarness(options: {
    preCompressSession: (input: {
      runtime: WorkspaceRuntime;
      sessionId: string;
      workspaceCwd: string;
      prKey: string;
    }) => Promise<unknown>;
    deliverPrompt?: () => Promise<{ deduplicated: boolean }>;
  }) {
    const guard = createWorkspaceGenerationGuard();
    const runtime = {
      workspaceId: 'ws-trusted',
      workspaceCwd: '/ws/trusted',
      sessionRuntimeBaseDir: '/ws/trusted/.qwen-runtime',
      primary: true,
      trusted: true,
      env: { mode: 'parent-process', overlayKeys: [], effectiveEnv: {} },
      bridge: { markSessionCatalogChanged: vi.fn() },
      generationGuard: guard,
    } as unknown as WorkspaceRuntime;

    const entry: WorkspaceEntry = {
      workspaceId: 'ws-trusted',
      workspaceCwd: '/ws/trusted',
      primary: true,
      removable: false,
      internal: false,
      registrationIds: [],
      lastGenerationId: 1,
      state: 'active',
      current: {
        generationId: 1,
        policyRevision: 'rev-1',
        runtime,
        guard,
      },
      configuredRevision: 'rev-1',
      appliedRevision: 'rev-1',
    };
    const registry = {
      primary: runtime,
      getEntryByWorkspaceCwd: (cwd: string) =>
        cwd === '/ws/trusted' ? entry : undefined,
      listAll: () => [runtime],
    } as unknown as WorkspaceRegistry;

    const deliverPrompt = vi.fn(
      options.deliverPrompt ?? (async () => ({ deduplicated: false })),
    );
    const driver = new AutofixCentralDriver({
      config: {
        maxConcurrentRounds: 2,
        centralDriver: true,
        onMerged: 'notify_only',
        deleteMergedBranch: false,
        audit: DEFAULT_AUTOFIX_PR_AUDIT_CONFIG,
        configured: true,
      },
      resolveWorkspaceRuntime: (cwd) =>
        resolveStrictWorkspaceRuntime(registry, cwd),
      wakeDormant: false,
      isSessionLive: () => true,
      wakeSession: vi.fn(async () => ({ kind: 'unavailable' as const })),
      preCompressSession: options.preCompressSession,
      deliverPrompt,
    });

    const state: PrWatchState = {
      pr: {
        host: 'github.com',
        repo: 'org/repo',
        number: 99,
      },
      observedAt: '2026-12-19T00:00:00.000Z',
      state: 'open',
      headSha: 'sha-99',
      headRefName: 'feat/pr-99',
      baseRefName: 'main',
      checks: 'failing',
    };

    const recipient = {
      sessionId: 'sess-99',
      workspaceCwd: '/ws/trusted',
      url: 'https://github.com/org/repo/pull/99',
    };
    const pending = [
      {
        type: 'ci_failure' as const,
        key: 'ci:sha-99',
        summary: 'unit test failed',
        detectedAt: '2026-12-19T00:00:00.000Z',
        headSha: 'sha-99',
      },
    ];

    return { driver, guard, deliverPrompt, state, recipient, pending };
  }

  it('invokes preCompressSession before deliverPrompt and fails open on rejection', async () => {
    const order: string[] = [];
    const h1 = makeDriverHarness({
      preCompressSession: async () => {
        order.push('precompress');
      },
      deliverPrompt: async () => {
        order.push('deliver');
        return { deduplicated: false };
      },
    });
    const out1 = await h1.driver.handlePrWatchState({
      state: h1.state,
      recipient: h1.recipient,
      pending: h1.pending,
    });
    expect(out1.deferredPendingKeys.has('ci:sha-99')).toBe(true);
    await vi.waitFor(() => expect(order).toEqual(['precompress', 'deliver']));
    const afterDelivered = await h1.driver.handlePrWatchState({
      state: h1.state,
      recipient: h1.recipient,
      pending: h1.pending,
    });
    expect(afterDelivered.handledPendingKeys.has('ci:sha-99')).toBe(true);
    h1.driver.dispose();

    const h2 = makeDriverHarness({
      preCompressSession: async () => {
        throw new Error('precompress crashed');
      },
    });
    const out2 = await h2.driver.handlePrWatchState({
      state: h2.state,
      recipient: h2.recipient,
      pending: h2.pending,
    });
    expect(out2.deferredPendingKeys.has('ci:sha-99')).toBe(true);
    await vi.waitFor(() => expect(h2.deliverPrompt).toHaveBeenCalledTimes(1));
    h2.driver.dispose();
  });

  it('re-asserts runtime generationGuard after preCompressSession before calling deliverPrompt', async () => {
    let precompressCalled = false;
    const closeRef = { close: () => {} };
    const h = makeDriverHarness({
      preCompressSession: async () => {
        precompressCalled = true;
        closeRef.close();
      },
    });
    closeRef.close = () => h.guard.close();

    const out = await h.driver.handlePrWatchState({
      state: h.state,
      recipient: h.recipient,
      pending: h.pending,
    });
    expect(out.deferredPendingKeys.has('ci:sha-99')).toBe(true);
    await vi.waitFor(() => expect(precompressCalled).toBe(true));
    // Give the post-preCompressSession microtask a chance to settle; closed
    // generation guard must abort before deliverPrompt is ever called.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(h.deliverPrompt).not.toHaveBeenCalled();
    h.driver.dispose();
  });
});
