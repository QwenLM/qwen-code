/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as acpBridge from '@qwen-code/acp-bridge/bridge';
import type {
  BridgeDaemonStatusSnapshot,
  HttpAcpBridge,
} from '@qwen-code/acp-bridge/bridgeTypes';
import * as telemetryConfig from '@qwen-code/qwen-code-core/telemetry/config.js';
import * as settingsRuntime from '@qwen-code/settings/config/settings.js';
import * as trustedFoldersRuntime from '@qwen-code/settings/config/trustedFolders.js';
import { resetHomeEnvBootstrapForTesting } from '@qwen-code/settings/config/environment.js';
import { readDaemonDiscoveries } from './daemon-discovery.js';
import { resetServeFastPathHomeEnvBootstrapForTesting } from './fast-path-settings.js';
// Pre-warm lazy server module graph during collect so cold transform does not
// consume the test body timeout under high CI load.
import './server.js';
import { runQwenServe } from './run-qwen-serve.js';
import {
  WorkspaceRegistrationStore,
  workspaceRegistrationId,
} from './workspace-registration-store.js';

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
  channelLive: false,
  permissionPolicy: 'first-responder',
  sessions: [],
};

function makeFakeBridge(): HttpAcpBridge {
  return {
    sessionCount: 0,
    activePromptCount: 0,
    pendingPromptTotal: 0,
    lastActivityAt: null,
    spawnOrAttach: vi.fn(),
    shutdown: vi.fn().mockResolvedValue(undefined),
    killAllSync: vi.fn(),
    getSession: vi.fn(),
    getSessionSummary: vi.fn(() => {
      throw new Error('not found');
    }),
    getAllSessions: vi.fn().mockReturnValue([]),
    publishWorkspaceEvent: vi.fn(),
    getEventRing: vi.fn().mockReturnValue({ getAll: () => [] }),
    resume: vi.fn(),
    preheat: vi.fn().mockResolvedValue(undefined),
    getDaemonStatusSnapshot: vi.fn().mockReturnValue(BASE_BRIDGE_SNAPSHOT),
  } as unknown as HttpAcpBridge;
}

describe('runQwenServe startup workspace runtime removal', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qws-startup-rm-'));
    vi.stubEnv('QWEN_HOME', path.join(tmpDir, 'home'));
    vi.stubEnv('QWEN_RUNTIME_DIR', path.join(tmpDir, 'runtime'));
    vi.stubEnv('QWEN_SERVER_TOKEN', '');
    resetHomeEnvBootstrapForTesting();
    resetServeFastPathHomeEnvBootstrapForTesting();
    vi.spyOn(telemetryConfig, 'resolveTelemetrySettings').mockResolvedValue({
      enabled: false,
      sensitiveSpanAttributeMaxLength: 1024 * 1024,
    });
    vi.spyOn(settingsRuntime, 'loadSettings').mockReturnValue({
      merged: {},
    } as ReturnType<typeof settingsRuntime.loadSettings>);
    vi.spyOn(trustedFoldersRuntime, 'getWorkspaceTrustStatus').mockReturnValue({
      effective: { state: 'trusted' },
    } as ReturnType<typeof trustedFoldersRuntime.getWorkspaceTrustStatus>);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    resetHomeEnvBootstrapForTesting();
    resetServeFastPathHomeEnvBootstrapForTesting();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('removes a secondary --workspace startup runtime, cleans shadowed persistence, and syncs discovery startupWorkspaces', async () => {
    const primary = path.join(tmpDir, 'primary');
    const secondary = path.join(tmpDir, 'secondary');
    const dynamic = path.join(tmpDir, 'dynamic');
    fs.mkdirSync(primary, { recursive: true });
    fs.mkdirSync(secondary, { recursive: true });
    fs.mkdirSync(dynamic, { recursive: true });
    const canonicalPrimary = fs.realpathSync.native(primary);
    const canonicalSecondary = fs.realpathSync.native(secondary);
    const canonicalDynamic = fs.realpathSync.native(dynamic);

    const store = new WorkspaceRegistrationStore(
      canonicalPrimary,
      path.join(tmpDir, 'store'),
    );
    await store.add(canonicalSecondary, 'Shadowed Startup', 24);

    vi.spyOn(acpBridge, 'createAcpSessionBridge').mockImplementation(() =>
      makeFakeBridge(),
    );

    const handle = await runQwenServe(
      {
        port: 0,
        hostname: '127.0.0.1',
        mode: 'http-bridge',
        workspace: [primary, secondary],
        maxSessions: 1,
        serveWebShell: false,
      },
      {
        preheatBridge: false,
        workspaceRegistrationStore: store,
        daemonLogBaseDir: path.join(tmpDir, 'debug'),
      },
    );

    try {
      const capsBefore = (await (
        await fetch(`${handle.url}/capabilities`)
      ).json()) as {
        workspaces: Array<{
          id: string;
          cwd: string;
          primary: boolean;
          removable?: boolean;
          startup?: boolean;
        }>;
      };
      const primaryCap = capsBefore.workspaces.find(
        (w) => w.cwd === canonicalPrimary,
      );
      const secondaryCap = capsBefore.workspaces.find(
        (w) => w.cwd === canonicalSecondary,
      );
      expect(primaryCap).toMatchObject({
        primary: true,
        removable: false,
        startup: true,
      });
      expect(secondaryCap).toMatchObject({
        primary: false,
        removable: true,
        startup: true,
      });

      const discoveryBefore = readDaemonDiscoveries().entries.find(
        (entry) => entry.record.primaryWorkspace === canonicalPrimary,
      )?.record;
      expect(discoveryBefore?.workspaces).toEqual([
        canonicalPrimary,
        canonicalSecondary,
      ]);
      expect(discoveryBefore?.startupWorkspaces).toEqual([
        canonicalPrimary,
        canonicalSecondary,
      ]);

      // Primary remains protected.
      const primaryDelete = await fetch(
        `${handle.url}/workspaces/${encodeURIComponent(primaryCap!.id)}`,
        {
          method: 'DELETE',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ force: false }),
        },
      );
      expect(primaryDelete.status).toBe(409);
      await expect(primaryDelete.json()).resolves.toMatchObject({
        code: 'primary_workspace_removal_forbidden',
      });

      // Secondary startup workspace can be removed at runtime.
      const secondaryDelete = await fetch(
        `${handle.url}/workspaces/${encodeURIComponent(secondaryCap!.id)}`,
        {
          method: 'DELETE',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ force: false }),
        },
      );
      expect(secondaryDelete.status).toBe(200);
      await expect(secondaryDelete.json()).resolves.toMatchObject({
        removed: true,
        workspaceId: secondaryCap!.id,
        workspaceCwd: canonicalSecondary,
        startup: true,
        persistedRegistrationRemoved: true,
      });

      // Shadowed persisted registration was deleted too.
      const persistedAfter = await store.read();
      expect(persistedAfter.workspaces).not.toContain(canonicalSecondary);
      expect(
        persistedAfter.displayNames?.[
          workspaceRegistrationId(canonicalSecondary)
        ],
      ).toBeUndefined();

      // Discovery record drops the removed startup workspace from both lists.
      const discoveryAfterRemove = readDaemonDiscoveries().entries.find(
        (entry) => entry.record.primaryWorkspace === canonicalPrimary,
      )?.record;
      expect(discoveryAfterRemove?.workspaces).toEqual([canonicalPrimary]);
      expect(discoveryAfterRemove?.startupWorkspaces).toEqual([
        canonicalPrimary,
      ]);

      // Dynamically adding a workspace updates `workspaces` but never pins it
      // into `startupWorkspaces`.
      const addRes = await fetch(`${handle.url}/workspaces`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cwd: dynamic, persist: false }),
      });
      expect(addRes.status).toBe(201);

      const capsAfterAdd = (await (
        await fetch(`${handle.url}/capabilities`)
      ).json()) as {
        workspaces: Array<{
          cwd: string;
          removable?: boolean;
          startup?: boolean;
        }>;
      };
      const dynamicCap = capsAfterAdd.workspaces.find(
        (w) => w.cwd === canonicalDynamic,
      );
      expect(dynamicCap).toMatchObject({ removable: true });
      expect(dynamicCap).not.toHaveProperty('startup');

      const discoveryAfterAdd = readDaemonDiscoveries().entries.find(
        (entry) => entry.record.primaryWorkspace === canonicalPrimary,
      )?.record;
      expect(discoveryAfterAdd?.workspaces).toEqual([
        canonicalPrimary,
        canonicalDynamic,
      ]);
      expect(discoveryAfterAdd?.startupWorkspaces).toEqual([canonicalPrimary]);
    } finally {
      await handle.close();
    }
  });

  it('reports discoveryRecordWarning when the live record cannot be rewritten after the removal commits', async () => {
    const primary = path.join(tmpDir, 'primary');
    const secondary = path.join(tmpDir, 'secondary');
    fs.mkdirSync(primary, { recursive: true });
    fs.mkdirSync(secondary, { recursive: true });
    const canonicalPrimary = fs.realpathSync.native(primary);
    const canonicalSecondary = fs.realpathSync.native(secondary);

    vi.spyOn(acpBridge, 'createAcpSessionBridge').mockImplementation(() =>
      makeFakeBridge(),
    );

    const handle = await runQwenServe(
      {
        port: 0,
        hostname: '127.0.0.1',
        mode: 'http-bridge',
        workspace: [primary, secondary],
        maxSessions: 1,
        serveWebShell: false,
      },
      {
        preheatBridge: false,
        daemonLogBaseDir: path.join(tmpDir, 'debug'),
      },
    );

    try {
      const caps = (await (
        await fetch(`${handle.url}/capabilities`)
      ).json()) as {
        workspaces: Array<{ id: string; cwd: string }>;
      };
      const secondaryCap = caps.workspaces.find(
        (w) => w.cwd === canonicalSecondary,
      );
      const recordPath = readDaemonDiscoveries().entries.find(
        (entry) => entry.record.primaryWorkspace === canonicalPrimary,
      )?.path;
      expect(recordPath).toBeDefined();

      // Occupying the record path with a directory defeats the atomic rename
      // on both attempts, which is the post-commit write failure the route
      // must disclose rather than swallow.
      fs.rmSync(recordPath!);
      fs.mkdirSync(recordPath!);

      const res = await fetch(
        `${handle.url}/workspaces/${encodeURIComponent(secondaryCap!.id)}`,
        {
          method: 'DELETE',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ force: false }),
        },
      );

      expect(res.status).toBe(200);
      await expect(res.json()).resolves.toMatchObject({
        removed: true,
        startup: true,
        discoveryRecordWarning: true,
      });
    } finally {
      await handle.close();
    }
  });
});
