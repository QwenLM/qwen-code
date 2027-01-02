/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import express from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as acpBridge from '@qwen-code/acp-bridge/bridge';
import type {
  BridgeDaemonStatusSnapshot,
  HttpAcpBridge,
} from '@qwen-code/acp-bridge/bridgeTypes';
import { canonicalizeWorkspace } from '@qwen-code/acp-bridge/workspacePaths';
import * as telemetryConfig from '@qwen-code/qwen-code-core/telemetry/config.js';
import { runQwenServe } from './run-qwen-serve.js';
import * as createSubSessionModule from './create-sub-session.js';
import type { SubSessionLauncher } from './create-sub-session.js';
import * as sessionReferences from './workspace-session-reference.js';
import * as serverModule from './server.js';
import { INVALID_WORKTREE_ROOT_SENTINEL } from './server/worktree-root.js';
import * as settingsRuntime from '@qwen-code/settings/config/settings.js';
import * as trustedFoldersRuntime from '@qwen-code/settings/config/trustedFolders.js';
import { resetServeFastPathHomeEnvBootstrapForTesting } from './fast-path-settings.js';

// Topic sibling of run-qwen-serve.test.ts: pins all three onQuerySubSessions
// wirings (boot primary, boot secondary, dynamic POST /workspaces runtime) to
// the launcher bound to that same workspace. At the dynamic site the primary
// `subSessionLauncher` is still in lexical scope, so a cross-wire compiles —
// only a per-workspace identity assertion catches it.

const BASE_BRIDGE_SNAPSHOT: BridgeDaemonStatusSnapshot = {
  limits: {
    maxSessions: 20,
    maxPendingPromptsPerSession: 5,
    eventRingSize: 8_000,
    eventRingMaxBytes: 8 * 1024 * 1024,
    compactedReplayMaxBytes: 4 * 1024 * 1024,
    maxJournalEvents: 10_000,
    maxJournalBytes: 8 * 1024 * 1024,
    journalGrowth: null,
    channelIdleTimeoutMs: 0,
    sessionIdleTimeoutMs: 1_800_000,
    sessionPromptSettledCloseGraceMs: 0,
  },
  sessionCount: 0,
  pendingPermissionCount: 0,
  channelLive: true,
  permissionPolicy: 'first-responder',
  sessions: [],
};

function makeFakeBridge(): HttpAcpBridge {
  return {
    mandatoryLeaseAttested: true,
    spawnOrAttach: vi.fn(),
    shutdown: vi.fn().mockResolvedValue(undefined),
    killAllSync: vi.fn(),
    getSession: vi.fn(),
    getAllSessions: vi.fn().mockReturnValue([]),
    publishWorkspaceEvent: vi.fn(),
    getEventRing: vi.fn().mockReturnValue({ getAll: () => [] }),
    resume: vi.fn(),
    preheat: vi.fn().mockResolvedValue(undefined),
    getDaemonStatusSnapshot: vi.fn().mockReturnValue(BASE_BRIDGE_SNAPSHOT),
    isChannelLive: vi.fn().mockReturnValue(true),
  } as unknown as HttpAcpBridge;
}

describe('runQwenServe onQuerySubSessions wiring', () => {
  let tmpDir: string | undefined;
  let previousQwenHome: string | undefined;
  let previousQwenRuntimeDir: string | undefined;

  beforeEach(() => {
    previousQwenHome = process.env['QWEN_HOME'];
    previousQwenRuntimeDir = process.env['QWEN_RUNTIME_DIR'];
    tmpDir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'qws-query-wiring-')),
    );
    process.env['QWEN_HOME'] = path.join(tmpDir, 'qwen-home');
    delete process.env['QWEN_RUNTIME_DIR'];
    resetServeFastPathHomeEnvBootstrapForTesting();
    settingsRuntime.resetHomeEnvBootstrapForTesting();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (tmpDir) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      tmpDir = undefined;
    }
    if (previousQwenHome === undefined) delete process.env['QWEN_HOME'];
    else process.env['QWEN_HOME'] = previousQwenHome;
    previousQwenHome = undefined;
    if (previousQwenRuntimeDir === undefined)
      delete process.env['QWEN_RUNTIME_DIR'];
    else process.env['QWEN_RUNTIME_DIR'] = previousQwenRuntimeDir;
    previousQwenRuntimeDir = undefined;
    resetServeFastPathHomeEnvBootstrapForTesting();
    settingsRuntime.resetHomeEnvBootstrapForTesting();
  });

  it.each(['plain', 'managed-only/team', 'missing credentials'])(
    'omits Managed send and binding for %s',
    async (mode) => {
      vi.spyOn(acpBridge, 'createAcpSessionBridge').mockImplementation(
        makeFakeBridge,
      );
      const handle = await runQwenServe(
        {
          port: 0,
          hostname: '127.0.0.1',
          mode: 'http-bridge',
          workspace: tmpDir!,
          token: 'query-wiring-token',
          requireAuth: true,
          serveWebShell: false,
        },
        {
          preheatBridge: false,
          daemonLogBaseDir: path.join(tmpDir!, 'debug'),
          managedLocalWeb:
            mode === 'plain'
              ? undefined
              : {
                  javaUrl: 'http://127.0.0.1:18080',
                  signingKey: mode === 'missing credentials' ? '' : 'test',
                  tenantId: 'tenant',
                  actorId: 'actor',
                  agentId: 'qwen-code',
                  productScope: 'local',
                  managedOnly: mode === 'managed-only/team',
                },
        },
      );
      try {
        const headers = { Authorization: 'Bearer query-wiring-token' };
        const caps = await fetch(`${handle.url}/capabilities`, { headers });
        expect(caps.status).toBe(200);
        const body = await caps.json();
        expect(body.features).not.toContain('session_sub_session_send_managed');
        expect(body).not.toHaveProperty('managedSubSessionBinding');
        if (mode !== 'plain') {
          const boot = await fetch(`${handle.url}/managed/boot`, { headers });
          expect(boot.status).toBe(200);
          expect(await boot.json()).not.toHaveProperty(
            'managedSubSessionBinding',
          );
        }
      } finally {
        await handle.close();
      }
    },
  );

  it('routes each workspace bridge to its own launcher querier', async () => {
    const root = tmpDir!;
    const primary = path.join(root, 'ws-primary');
    const secondary = path.join(root, 'ws-secondary');
    const tertiary = path.join(root, 'ws-tertiary');
    for (const cwd of [primary, secondary, tertiary]) {
      fs.mkdirSync(cwd, { recursive: true });
    }
    fs.mkdirSync(path.join(primary, '.qwen'), { recursive: true });
    fs.writeFileSync(
      path.join(primary, '.qwen', 'settings.json'),
      JSON.stringify({ worktree: { root: '../escape' } }),
    );
    vi.spyOn(telemetryConfig, 'resolveTelemetrySettings').mockResolvedValue({
      enabled: false,
      sensitiveSpanAttributeMaxLength: 1024 * 1024,
    });
    vi.spyOn(trustedFoldersRuntime, 'getWorkspaceTrustStatus').mockReturnValue({
      effective: { state: 'trusted' },
    } as ReturnType<typeof trustedFoldersRuntime.getWorkspaceTrustStatus>);
    const createBridge = vi
      .spyOn(acpBridge, 'createAcpSessionBridge')
      .mockImplementation(() => makeFakeBridge());
    // Wrap the real factory so each launcher keeps production behavior while
    // the test can match it to the bridge options by bound workspace.
    const launchers = new Map<string, SubSessionLauncher>();
    const launcherOptions = new Map<
      string,
      Parameters<typeof createSubSessionModule.createSubSessionLauncher>[0]
    >();
    const realCreateLauncher = createSubSessionModule.createSubSessionLauncher;
    vi.spyOn(
      createSubSessionModule,
      'createSubSessionLauncher',
    ).mockImplementation((options) => {
      const launcher = realCreateLauncher(options);
      launchers.set(options.boundWorkspace, launcher);
      launcherOptions.set(options.boundWorkspace, options);
      return launcher;
    });
    const querierFor = (cwd: string) => {
      const launcher = launchers.get(canonicalizeWorkspace(cwd));
      expect(launcher, `launcher bound to ${cwd}`).toBeDefined();
      return launcher!.queryOutgoing;
    };

    const handle = await runQwenServe(
      {
        port: 0,
        hostname: '127.0.0.1',
        mode: 'http-bridge',
        workspace: [primary, secondary],
        token: 'query-wiring-token',
        requireAuth: true,
        serveWebShell: false,
      },
      {
        preheatBridge: false,
        managedLocalWeb: {
          javaUrl: 'http://127.0.0.1:18080',
          signingKey: 'test',
          tenantId: 'tenant',
          actorId: 'actor',
          agentId: 'qwen-code',
          productScope: 'local',
        },
        daemonLogBaseDir: path.join(root, 'debug'),
      },
    );
    try {
      const headers = { Authorization: 'Bearer query-wiring-token' };
      const caps = await fetch(`${handle.url}/capabilities`, { headers });
      const boot = await fetch(`${handle.url}/managed/boot`, { headers });
      expect(caps.status).toBe(200);
      expect(boot.status).toBe(200);
      const { managedSubSessionBinding } = await boot.json();
      expect(managedSubSessionBinding).toMatch(/\S/);
      expect(await caps.json()).toMatchObject({
        features: expect.arrayContaining(['session_sub_session_send_managed']),
        managedSubSessionBinding,
      });
      // Boot wires the primary and the secondary runtime bridges.
      expect(createBridge).toHaveBeenCalledTimes(2);
      const [primaryOpts, secondaryOpts] = createBridge.mock.calls.map(
        ([options]) => options,
      );
      expect(primaryOpts!.boundWorkspace).toBe(canonicalizeWorkspace(primary));
      expect(secondaryOpts!.boundWorkspace).toBe(
        canonicalizeWorkspace(secondary),
      );
      expect(primaryOpts!.onQuerySubSessions).toBe(querierFor(primary));
      expect(secondaryOpts!.onQuerySubSessions).toBe(querierFor(secondary));
      expect(primaryOpts!.onQuerySubSessions).not.toBe(
        secondaryOpts!.onQuerySubSessions,
      );

      // A dynamically added workspace must query through its own launcher,
      // not the primary one that is still in lexical scope at that site.
      const added = await fetch(`${handle.url}/workspaces`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer query-wiring-token',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ cwd: tertiary, persist: false }),
      });
      expect(added.status).toBe(201);
      expect(createBridge).toHaveBeenCalledTimes(3);
      const dynamicOpts = createBridge.mock.calls[2]![0];
      expect(dynamicOpts.boundWorkspace).toBe(canonicalizeWorkspace(tertiary));
      expect(dynamicOpts.onQuerySubSessions).toBe(querierFor(tertiary));
      expect(dynamicOpts.onQuerySubSessions).not.toBe(
        primaryOpts!.onQuerySubSessions,
      );
      const readReference = vi
        .spyOn(sessionReferences, 'readWorkspaceSessionReference')
        .mockResolvedValue(undefined);
      for (const [options] of createBridge.mock.calls) {
        expect(options.canDelegateFromChild).toBe(
          launchers.get(options.boundWorkspace)!.canDelegateFromChild,
        );
        const target = canonicalizeWorkspace(
          options === dynamicOpts ? primary : tertiary,
        );
        expect(
          options.resolveSessionAccess!(
            options.boundWorkspace,
            path.join(target, 'docs'),
          ),
        ).toEqual({ root: target, generation: expect.stringMatching(/.+/) });
        const request = { sessionId: '1fdc767e-b05f-4035-94bb-bfbad07d45d1' };
        await options.onSessionReference!(request);
        expect(readReference).toHaveBeenLastCalledWith(
          expect.anything(),
          expect.objectContaining({
            workspaceCwd: options.boundWorkspace,
            crossWorkspaceSessionReferences: true,
          }),
          request,
        );
      }
      expect([...launchers.keys()].sort()).toEqual(
        [primary, secondary, tertiary].map(canonicalizeWorkspace).sort(),
      );
      for (const cwd of [primary, secondary, tertiary]) {
        const options = launcherOptions.get(canonicalizeWorkspace(cwd));
        expect(options?.managedLocal?.available).toBe(true);
        expect(options?.managedLocal).toBe(
          launcherOptions.get(canonicalizeWorkspace(primary))?.managedLocal,
        );
        expect(typeof options?.restoreColdWorktreeSession).toBe('function');
        expect(typeof options?.isRecoveryReady).toBe('function');
        expect(options?.isRecoveryReady?.()).toBe(true);
      }
      await expect(
        launcherOptions
          .get(canonicalizeWorkspace(primary))
          ?.getWorktreeRoot?.(),
      ).resolves.toBe(INVALID_WORKTREE_ROOT_SENTINEL);
    } finally {
      await handle.close();
    }
  }, 45_000);

  it('waits for runtime app disposal before close resolves', async () => {
    const root = tmpDir!;
    const primary = path.join(root, 'ws-primary');
    fs.mkdirSync(primary, { recursive: true });
    vi.spyOn(telemetryConfig, 'resolveTelemetrySettings').mockResolvedValue({
      enabled: false,
      sensitiveSpanAttributeMaxLength: 1024 * 1024,
    });
    vi.spyOn(trustedFoldersRuntime, 'getWorkspaceTrustStatus').mockReturnValue({
      effective: { state: 'trusted' },
    } as ReturnType<typeof trustedFoldersRuntime.getWorkspaceTrustStatus>);
    vi.spyOn(acpBridge, 'createAcpSessionBridge').mockImplementation(() =>
      makeFakeBridge(),
    );
    let runtimeApp: express.Express | undefined;
    vi.spyOn(serverModule, 'createServeApp').mockImplementation(() => {
      runtimeApp = express();
      return runtimeApp;
    });
    const handle = await runQwenServe(
      {
        port: 0,
        hostname: '127.0.0.1',
        mode: 'http-bridge',
        workspace: primary,
        token: 'shutdown-wiring-token',
        serveWebShell: false,
      },
      {
        preheatBridge: false,
        daemonLogBaseDir: path.join(root, 'debug'),
      },
    );
    let releaseStopper: (() => void) | undefined;
    try {
      expect(runtimeApp).toBeDefined();
      const stoppers = runtimeApp!.locals['subSessionStoppers'] as Array<
        () => void | Promise<void>
      >;
      expect(Array.isArray(stoppers)).toBe(true);
      stoppers.push(
        () =>
          new Promise<void>((resolve) => {
            releaseStopper = resolve;
          }),
      );
      let closed = false;
      const closePromise = handle.close().then(() => {
        closed = true;
      });
      await vi.waitFor(() => expect(releaseStopper).toBeDefined(), {
        timeout: 3000,
      });
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(closed).toBe(false);
      releaseStopper!();
      await closePromise;
      expect(closed).toBe(true);
    } finally {
      releaseStopper?.();
      await handle.close().catch(() => undefined);
    }
  }, 45_000);
});
