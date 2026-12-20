/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as acpBridge from '@qwen-code/acp-bridge/bridge';
import { runQwenServe } from './run-qwen-serve.js';
import * as serverModule from './server.js';
import * as recoveryTracker from './branch-worktree-recovery-tracker.js';
import { makeRuntimeBridge } from './runtime-bridge-test-fixture.js';
import { resetServeFastPathHomeEnvBootstrapForTesting } from './fast-path-settings.js';
import { evaluateDaemonWorkspaceTrust } from '@qwen-code/serve/support/config/daemon-trust-policy.js';
import { createWorkspaceGenerationGuard } from './workspace-registry.js';
import * as trustReconcilerModule from './workspace-trust-reconciler.js';

const originalEnv = { ...process.env };

describe('primary recovery after startup settles', () => {
  let tempDir: string;
  let primary: string;
  let handle: Awaited<ReturnType<typeof runQwenServe>> | undefined;

  beforeEach(() => {
    process.env = { ...originalEnv };
    for (const key of Object.keys(process.env)) {
      if (key.startsWith('QWEN_') || key === 'DEV') {
        delete process.env[key];
      }
    }
    tempDir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'qws-primary-recovery-')),
    );
    primary = path.join(tempDir, 'primary');
    fs.mkdirSync(primary);
    process.env['HOME'] = tempDir;
    process.env['USERPROFILE'] = tempDir;
    process.env['QWEN_RUNTIME_DIR'] = path.join(tempDir, 'runtime');
    resetServeFastPathHomeEnvBootstrapForTesting();
    handle = undefined;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.env = { ...originalEnv };
    resetServeFastPathHomeEnvBootstrapForTesting();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('starts recovery when a primary is built after startup settles', async () => {
    const actualCreator = recoveryTracker.createBranchWorktreeRecoveryTracker;
    let sharedTracker: { startPending: () => void } | undefined;
    const trackerFactory = vi
      .spyOn(recoveryTracker, 'createBranchWorktreeRecoveryTracker')
      .mockImplementation((options) => {
        const tracker = actualCreator(options);
        vi.spyOn(tracker, 'startPending');
        sharedTracker = tracker;
        return tracker;
      });
    vi.spyOn(acpBridge, 'createAcpSessionBridge').mockImplementation(() =>
      makeRuntimeBridge(),
    );
    let reconcilerOptions:
      | Parameters<
          typeof trustReconcilerModule.createWorkspaceTrustReconciler
        >[0]
      | undefined;
    const actualReconciler =
      trustReconcilerModule.createWorkspaceTrustReconciler;
    vi.spyOn(
      trustReconcilerModule,
      'createWorkspaceTrustReconciler',
    ).mockImplementation((options) => {
      reconcilerOptions = options;
      return actualReconciler(options);
    });
    vi.spyOn(serverModule, 'createServeApp').mockImplementation(() =>
      express(),
    );

    try {
      handle = await runQwenServe(
        {
          port: 0,
          hostname: '127.0.0.1',
          mode: 'http-bridge',
          workspace: primary,
          serveWebShell: false,
        },
        { resolveOnListen: true },
      );
      await handle.runtimeReady;
      expect(sharedTracker).toBeDefined();
      expect(reconcilerOptions).toBeDefined();
      const callsBeforeRebuild = vi.mocked(sharedTracker!.startPending).mock
        .calls.length;
      const entry = reconcilerOptions!.registry
        .listAllEntries()
        .find((candidate) => candidate.primary);
      expect(entry?.current?.runtime.primary).toBe(true);
      expect(entry?.state).toBe('active');
      const snapshot = await reconcilerOptions!.readLatestSnapshot();
      const decision = evaluateDaemonWorkspaceTrust(snapshot, primary);
      const recreated = await reconcilerOptions!.buildRuntime({
        entry: entry!,
        trusted: decision.targetTrusted,
        snapshot,
        decision,
        generationGuard: createWorkspaceGenerationGuard(),
      });
      expect(trackerFactory).toHaveBeenCalledTimes(1);
      expect(recreated.primary).toBe(true);
      expect(recreated.trusted).toBe(true);
      expect(recreated.generationGuard?.closed).toBe(false);
      expect(recreated.waitForBranchWorktreeRecovery).toBeTypeOf('function');
      await recreated.waitForBranchWorktreeRecovery!();
      expect(vi.mocked(sharedTracker!.startPending).mock.calls).toHaveLength(
        callsBeforeRebuild + 1,
      );
    } finally {
      await handle?.close();
    }
  });
});
