/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Split out of run-qwen-serve.test.ts to keep that file under the diff-scoped
// test size gate. Pins the R6-2 fix: the daemon must carry each workspace's MCP
// env provenance on the env handed to the channel factory, because the child
// env is snapshotted before the daemon can mark process.env and the child never
// relaunches.

import * as os from 'node:os';
import * as path from 'node:path';
import * as fs from 'node:fs';
import { describe, it, expect, vi, afterEach } from 'vitest';
import express from 'express';
import { runQwenServe } from './run-qwen-serve.js';
import { canonicalizeWorkspace } from '@qwen-code/acp-bridge/workspacePaths';
import * as coreTel from '@qwen-code/qwen-code-core/telemetry/config.js';
import * as serverModule from './server.js';
import * as sharedEnvKeysModule from '@qwen-code/settings/config/shared-env-keys.js';
import * as settingsRuntime from '@qwen-code/settings/config/settings.js';
import * as trustPolicyRuntime from '../config/daemon-trust-policy.js';
import type { WorkspaceRegistry } from './workspace-registry.js';

const isolatedTestRuntimeDir = fs.realpathSync(
  fs.mkdtempSync(path.join(os.tmpdir(), 'qws-mcp-prov-tests-')),
);
process.env['QWEN_RUNTIME_DIR'] = isolatedTestRuntimeDir;

vi.mock('./remote-quickstart.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('./remote-quickstart.js')>();
  return { ...actual, printRemoteQuickstart: vi.fn() };
});

describe('runQwenServe per-workspace MCP env provenance', () => {
  let tmpDir: string;

  afterEach(() => {
    vi.restoreAllMocks();
    if (tmpDir) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('carries per-workspace MCP provenance on the channel-factory env (R6-2)', async () => {
    tmpDir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'qws-mcp-prov-')),
    );
    const primary = path.join(tmpDir, 'primary');
    const secondary = path.join(tmpDir, 'secondary');
    fs.mkdirSync(primary);
    fs.mkdirSync(secondary);
    // Repo-committed workspace .env only in the primary workspace.
    fs.writeFileSync(path.join(primary, '.env'), 'MCP_WS_PROBE=repo-value\n');
    const originalProbe = process.env['MCP_WS_PROBE'];
    delete process.env['MCP_WS_PROBE'];
    vi.spyOn(coreTel, 'resolveTelemetrySettings').mockResolvedValue({
      enabled: false,
      sensitiveSpanAttributeMaxLength: 1024 * 1024,
    });
    vi.spyOn(settingsRuntime, 'loadSettings').mockReturnValue({
      merged: {},
    } as ReturnType<typeof settingsRuntime.loadSettings>);
    // Folder trust disabled makes both workspaces trusted, so the workspace
    // .env is admitted and its keys marked workspace-sourced.
    vi.spyOn(
      trustPolicyRuntime,
      'readDaemonTrustPolicySnapshot',
    ).mockResolvedValue({
      revision: 'mcp-prov',
      folderTrustEnabled: false,
      ideTrust: undefined,
      trustedFolders: {},
    });
    let workspaceRegistry: WorkspaceRegistry | undefined;
    vi.spyOn(serverModule, 'createServeApp').mockImplementation(
      (_opts, _getPort, deps) => {
        workspaceRegistry = deps?.workspaceRegistry;
        return express();
      },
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
      { resolveOnListen: true },
    );
    try {
      await handle.runtimeReady;
      const runtimes = workspaceRegistry?.list() ?? [];
      expect(runtimes).toHaveLength(2);
      const workspaceMarksOf = (
        runtime: import('./workspace-registry.js').WorkspaceRuntime,
      ): string[] => {
        const raw =
          runtime.env.effectiveEnv?.[
            sharedEnvKeysModule.PRIVATE_RELAUNCH_ENV_PROVENANCE
          ];
        return raw
          ? ((JSON.parse(raw) as { workspace?: string[] }).workspace ?? [])
          : [];
      };
      const primaryRuntime = runtimes.find(
        (r) =>
          canonicalizeWorkspace(r.workspaceCwd) ===
          canonicalizeWorkspace(primary),
      );
      const secondaryRuntime = runtimes.find(
        (r) =>
          canonicalizeWorkspace(r.workspaceCwd) ===
          canonicalizeWorkspace(secondary),
      );
      expect(primaryRuntime).toBeDefined();
      expect(secondaryRuntime).toBeDefined();
      // The bound workspace's child can refuse the repo value; the second
      // workspace's child must not inherit the first workspace's marks.
      expect(workspaceMarksOf(primaryRuntime!)).toContain('MCP_WS_PROBE');
      expect(workspaceMarksOf(secondaryRuntime!)).not.toContain('MCP_WS_PROBE');
    } finally {
      if (originalProbe === undefined) delete process.env['MCP_WS_PROBE'];
      else process.env['MCP_WS_PROBE'] = originalProbe;
      await handle.close();
    }
  });
});
