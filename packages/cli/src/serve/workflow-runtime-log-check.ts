/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { expect, vi } from 'vitest';

interface RuntimeBridgeOptions {
  boundWorkspace?: string;
  artifactSnapshotRuntimeBaseDir?: string;
  readLocalWorkflowHistory?: (request: {
    workspaceCwd: string;
    effectiveCwd: string;
    anchor: 'effective' | 'workspace';
  }) => Promise<unknown>;
}

/**
 * Focused check extracted from the oversized paired-execution suite: every
 * runtime bridge (primary, secondary, added, scratch) must report its own
 * workflow-directory read failure through the daemon logger. Returns the
 * temporary root so the caller's afterEach can clean it up.
 */
export async function expectWorkflowRuntimeLoggerPropagation(deps: {
  bootWorkspaceRuntimes: (
    root: string,
    workspaces: { primary: string; secondary: string; added: string },
    paired: boolean,
  ) => Promise<{ options: RuntimeBridgeOptions[]; scratchCwd: string }>;
  canonicalizeWorkspace: (workspace: string) => string;
  trustedFoldersRuntime: typeof import('../config/trustedFolders.js');
  qwenCore: typeof import('@qwen-code/qwen-code-core');
  daemonLoggerModule: typeof import('./daemon-logger.js');
}): Promise<string> {
  const {
    bootWorkspaceRuntimes,
    canonicalizeWorkspace,
    trustedFoldersRuntime,
    qwenCore,
    daemonLoggerModule,
  } = deps;
  const tmpDir = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), 'qws-workflow-runtime-log-')),
  );
  const workspaces = {
    primary: path.join(tmpDir, 'primary'),
    secondary: path.join(tmpDir, 'secondary'),
    added: path.join(tmpDir, 'added'),
  };
  delete process.env['QWEN_RUNTIME_DIR'];
  vi.stubEnv('QWEN_HOME', path.join(tmpDir, 'qwen-home'));
  const storageOf = (dir: string) => `${dir}-sessions`;
  for (const dir of Object.values(workspaces)) {
    fs.mkdirSync(path.join(dir, '.qwen'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, '.qwen', 'settings.json'),
      JSON.stringify({ advanced: { runtimeOutputDir: storageOf(dir) } }),
    );
  }
  vi.spyOn(qwenCore, 'resolveTelemetrySettings').mockResolvedValue({
    enabled: false,
    sensitiveSpanAttributeMaxLength: 1024 * 1024,
  });
  vi.spyOn(trustedFoldersRuntime, 'getWorkspaceTrustStatus').mockReturnValue({
    effective: { state: 'trusted' },
  } as ReturnType<typeof trustedFoldersRuntime.getWorkspaceTrustStatus>);

  const warnings: Array<{ directory?: unknown; errno?: unknown }> = [];
  const originalInit = daemonLoggerModule.initDaemonLogger;
  vi.spyOn(daemonLoggerModule, 'initDaemonLogger').mockImplementation(
    async (options) => {
      const logger = await originalInit(options);
      const warn = logger.warn.bind(logger);
      return {
        ...logger,
        warn: vi.fn((message: string, ctx?: Record<string, unknown>) => {
          if (message === 'skipping unreadable workflow dir') {
            warnings.push({
              directory: ctx?.['directory'],
              errno: ctx?.['errno'],
            });
          }
          warn(message, ctx);
        }),
      };
    },
  );
  const { options, scratchCwd } = await bootWorkspaceRuntimes(
    tmpDir,
    workspaces,
    false,
  );
  for (const option of options) {
    const workflowDir = new qwenCore.Storage(
      option.boundWorkspace!,
      option.artifactSnapshotRuntimeBaseDir,
    ).getWorkflowRunsDir();
    fs.mkdirSync(path.dirname(workflowDir), { recursive: true });
    fs.symlinkSync(workflowDir, workflowDir, 'dir');
    await expect(
      option.readLocalWorkflowHistory!({
        workspaceCwd: option.boundWorkspace!,
        effectiveCwd: option.boundWorkspace!,
        anchor: 'workspace',
      }),
    ).resolves.toEqual([]);
    expect(warnings).toContainEqual({
      directory: workflowDir,
      errno: 'ELOOP',
    });
  }
  expect(warnings).toHaveLength(options.length);
  expect(options.map((option) => option.boundWorkspace)).toEqual(
    [
      workspaces.primary,
      workspaces.secondary,
      workspaces.added,
      scratchCwd,
    ].map(canonicalizeWorkspace),
  );
  return tmpDir;
}
