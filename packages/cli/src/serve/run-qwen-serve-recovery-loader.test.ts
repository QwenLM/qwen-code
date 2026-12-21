/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as coreTelemetryConfig from '@qwen-code/qwen-code-core/telemetry/config.js';
import type { HttpAcpBridge } from '@qwen-code/acp-bridge/bridgeTypes';
import { runQwenServe, type RunHandle } from './run-qwen-serve.js';

// Preload before vi.mock so loader failures stay confined to recovery imports.
const preloadedRuntime = await vi.hoisted(async () => {
  const server = await import('./server.js');
  const acpBridge = await import('@qwen-code/acp-bridge/bridge');
  await import('./create-sub-session.js');
  return { server, acpBridge };
});

vi.mock('./branch-worktree-preparation.js', () => {
  throw new Error('loader-missing-after-upgrade');
});

function makeFakeBridge(): HttpAcpBridge {
  return {
    listSessions: vi.fn(() => []),
    isChannelLive: vi.fn(() => false),
    queryWorkspaceStatus: vi.fn(async () => ({})),
    invokeWorkspaceCommand: vi.fn(async () => ({})),
    refreshExtensionsForAllSessions: vi.fn(async () => ({
      refreshed: 0,
      failed: 0,
    })),
    publishWorkspaceEvent: vi.fn(),
    shutdown: vi.fn(async () => {}),
    on: vi.fn(),
    off: vi.fn(),
  } as unknown as HttpAcpBridge;
}

function recoveryWarnings(logPath: string): string[] {
  return fs
    .readFileSync(logPath, 'utf8')
    .split('\n')
    .filter((line) => line.includes('branch worktree recovery sweep failed'));
}

describe('branch recovery dynamic-import failure handling', () => {
  let rootDir: string;
  let handle: RunHandle | undefined;

  afterEach(async () => {
    await handle?.close().catch(() => {});
    handle = undefined;
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  async function startDaemon(): Promise<{
    workspaceDir: string;
    logPath: string;
  }> {
    rootDir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-recovery-loader-')),
    );
    vi.stubEnv('HOME', rootDir);
    vi.stubEnv('QWEN_HOME', path.join(rootDir, 'qwen-home'));
    const workspaceDir = path.join(rootDir, 'workspace');
    const debugDir = path.join(rootDir, 'debug');
    fs.mkdirSync(workspaceDir, { recursive: true });
    fs.mkdirSync(debugDir, { recursive: true });
    execFileSync('git', ['init', '--quiet', workspaceDir]);
    execFileSync('git', [
      '-c',
      'user.name=Qwen Test',
      '-c',
      'user.email=qwen-test@example.invalid',
      '-C',
      workspaceDir,
      'commit',
      '--quiet',
      '--allow-empty',
      '-m',
      'init',
    ]);
    vi.stubEnv('QWEN_RUNTIME_DIR', path.join(rootDir, 'runtime'));
    vi.spyOn(coreTelemetryConfig, 'resolveTelemetrySettings').mockResolvedValue(
      {
        enabled: false,
        sensitiveSpanAttributeMaxLength: 1024 * 1024,
      },
    );
    handle = await runQwenServe(
      {
        port: 0,
        hostname: '127.0.0.1',
        mode: 'http-bridge',
        workspace: workspaceDir,
        serveWebShell: false,
      },
      {
        bridge: makeFakeBridge(),
        preheatBridge: false,
        trustedWorkspace: true,
        daemonLogBaseDir: debugDir,
      },
    );
    return {
      workspaceDir,
      logPath: path.join(debugDir, 'daemon', 'daemon.log'),
    };
  }

  it.skipIf(process.platform === 'win32')(
    'logs a rejected recovery import without failing daemon startup',
    async () => {
      const { logPath } = await startDaemon();
      await vi.waitFor(() => {
        const warnings = recoveryWarnings(logPath);
        expect(warnings).toHaveLength(1);
        expect(warnings[0]).toContain('loader-missing-after-upgrade');
      });
    },
  );

  it.skipIf(process.platform === 'win32')(
    'logs a rejected recovery import while rebuilding the primary runtime',
    async () => {
      const createServeApp = vi.spyOn(
        preloadedRuntime.server,
        'createServeApp',
      );
      const createBridge = vi
        .spyOn(preloadedRuntime.acpBridge, 'createAcpSessionBridge')
        .mockImplementation(
          () =>
            makeFakeBridge() as unknown as ReturnType<
              typeof preloadedRuntime.acpBridge.createAcpSessionBridge
            >,
        );
      const { workspaceDir, logPath } = await startDaemon();
      await vi.waitFor(() => {
        expect(recoveryWarnings(logPath)).toHaveLength(1);
      });
      const buildRuntime =
        createServeApp.mock.calls[0]?.[2]?.createWorkspaceRuntime;
      expect(buildRuntime).toBeTypeOf('function');
      const rebuildOptions = {
        provenance: 'existing' as const,
        primary: true,
        trusted: true,
      };
      const runtime = await buildRuntime!(workspaceDir, rebuildOptions);
      expect(runtime.primary).toBe(true);
      expect(runtime.trusted).toBe(true);
      expect(createBridge).toHaveBeenCalledTimes(1);
      await vi.waitFor(() => {
        const warnings = recoveryWarnings(logPath);
        expect(warnings).toHaveLength(2);
        for (const warning of warnings) {
          expect(warning).toContain('loader-missing-after-upgrade');
        }
      });
    },
  );
});
