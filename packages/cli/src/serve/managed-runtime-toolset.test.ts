/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ApprovalMode } from '@qwen-code/qwen-code-core/config/approval-mode.js';
import { WorkspaceContext } from '@qwen-code/qwen-code-core/utils/workspaceContext.js';
import {
  ManagedWorkerToolConfig,
  createManagedToolSet,
} from './managed-runtime-toolset.js';
import { createLazyManagedMcpRuntime } from './managed-mcp-lazy.js';
import { createLazyManagedHookRuntime } from './managed-hook-lazy.js';
import type { ManagedContextBoot } from './managed-context-envelope.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('ManagedWorkerToolConfig and createManagedToolSet', () => {
  it('provides the expected worker defaults without importing full Config', () => {
    const dir = makeTempDir('managed-worker-config-');
    const config = new ManagedWorkerToolConfig(dir, 'session-1', dir);

    expect(config.getTargetDir()).toBe(dir);
    expect(config.getProjectRoot()).toBe(dir);
    expect(config.getSessionId()).toBe('session-1');
    expect(config.getModel()).toBe('managed-runtime-worker');
    expect(config.getApprovalMode()).toBe(ApprovalMode.YOLO);
    expect(config.getUsageStatisticsEnabled()).toBe(false);
    expect(config.getFileReadCacheDisabled()).toBe(true);
    expect(config.isRecordArtifactEnabled()).toBe(false);
    expect(config.getChatCompression()).toBeUndefined();
    expect(config.getDisabledTools().size).toBe(0);
    expect(config.getWorkspaceContext().isPathWithinWorkspace(dir)).toBe(true);
    expect(config.getFileService()).toBe(config.getFileService());
    expect(config.getFileReadCache()).toBe(config.getFileReadCache());
    expect(config.getBackgroundShellRegistry()).toBe(
      config.getBackgroundShellRegistry(),
    );
    expect(config.getCommitAttributionService()).toBe(
      config.getCommitAttributionService(),
    );
  });

  it('constructs all 9 admitted tools and executes write/read/edit/glob/shell cleanly', async () => {
    const dir = makeTempDir('managed-worker-tools-');
    const toolSet = createManagedToolSet(dir, 'session-tools', dir);

    expect([...toolSet.tools.keys()].sort()).toEqual([
      'edit',
      'glob',
      'managed_automation_gate',
      'read_file',
      'record_artifact',
      'run_shell_command',
      'todo_write',
      'web_fetch',
      'write_file',
    ]);

    const signal = new AbortController().signal;
    const targetFile = path.join(dir, 'hello.txt');

    const writeRes = await toolSet.tools
      .get('write_file')!
      .build({ file_path: targetFile, content: 'hello world\n' })
      .execute(signal);
    expect(writeRes.error).toBeUndefined();

    const readRes = await toolSet.tools
      .get('read_file')!
      .build({ file_path: targetFile })
      .execute(signal);
    expect(readRes.error).toBeUndefined();
    expect(JSON.stringify(readRes.llmContent)).toContain('hello world');

    const editRes = await toolSet.tools
      .get('edit')!
      .build({
        file_path: targetFile,
        old_string: 'world',
        new_string: 'worker',
      })
      .execute(signal);
    expect(editRes.error).toBeUndefined();
    expect(fs.readFileSync(targetFile, 'utf8')).toBe('hello worker\n');

    const globRes = await toolSet.tools
      .get('glob')!
      .build({ pattern: '*.txt' })
      .execute(signal);
    expect(globRes.error).toBeUndefined();
    expect(JSON.stringify(globRes.llmContent)).toContain('hello.txt');

    const shellRes = await toolSet.tools
      .get('run_shell_command')!
      .build({ command: 'printf ok' })
      .execute(signal);
    expect(shellRes.error).toBeUndefined();
    expect(JSON.stringify(shellRes.llmContent)).toContain('ok');
  });

  it('preserves a startup-snapshotted WorkspaceContext when a missing directory is created later', () => {
    const parent = makeTempDir('managed-worker-snapshot-');
    const missing = path.join(parent, 'created-later');
    const snapshot = new WorkspaceContext(missing, [missing]);
    fs.mkdirSync(missing, { recursive: true });

    const toolSet = createManagedToolSet(
      missing,
      'session-snap',
      missing,
      snapshot,
    );
    expect(toolSet.admitsDirectory(missing)).toBe(false);
  });
});

describe('lazy MCP and Hook runtime proxies', () => {
  const boot: ManagedContextBoot = {
    type: 'boot',
    version: 2,
    managedContext: 'managed-context/1',
    token: 'secret',
    runtimeInstanceId: 'rt-1',
    runtimeIncarnation: 'inc-1',
    leaseId: 'lease-1',
    epoch: 1,
    provisionRequestId: 'prov-1',
    tenantId: 'tenant-1',
    workspaceId: 'ws-1',
    workspaceGeneration: 'gen-1',
    storageId: 'storage-1',
    mountRoot: '/tmp',
    capabilityDigest: `sha256:${'a'.repeat(64)}`,
    isolationClass: 'workspace',
  };

  it('report idle state and close cleanly without loading underlying runtimes', async () => {
    const mcp = createLazyManagedMcpRuntime(boot, async () => undefined, {});
    const hooks = createLazyManagedHookRuntime(boot, async () => undefined, {});

    expect(mcp.getDrainInspection()).toEqual({
      pendingStarts: 0,
      pendingInvocations: 0,
      hasActivity: false,
    });
    expect(mcp.hasPendingWork('s1')).toBe(false);
    expect(mcp.hasHolds('s1')).toBe(false);
    expect(mcp.hasUnsettledExtensionOperations()).toBe(false);

    expect(hooks.getDrainInspection()).toEqual({
      hasActivity: false,
      pendingStarts: 0,
      pendingInvocations: 0,
    });
    expect(hooks.hasHolds('s1')).toBe(false);
    expect(hooks.hasUnsettledExtensionOperations()).toBe(false);

    mcp.setFileHistoryActive('s1', true);
    mcp.setFileHistoryActive('s1', false);
    mcp.sealAdmission();
    hooks.sealAdmission();
    await mcp.close();
    await hooks.close();
  });

  it('replays admission seal when lazily instantiated on first use', async () => {
    const mcp = createLazyManagedMcpRuntime(boot, async () => undefined, {});
    mcp.sealAdmission();
    const real = await mcp.ensureLoaded();
    await expect(real.control('s1', { kind: 'mcp-status' })).rejects.toThrow();
    await mcp.close();
  });

  it('answers outcome_unknown for toolStatus while unloaded instead of throwing', async () => {
    const mcp = createLazyManagedMcpRuntime(boot, async () => undefined, {});
    const statusInput = {
      kind: 'mcp-status',
      sessionKey: {
        tenantId: boot.tenantId,
        workspaceId: boot.workspaceId,
        sessionId: 's1',
      },
      operationId: 'op-1',
      targetOperationId: 'op-1',
    };
    expect(mcp.toolStatus('s1', statusInput)).toEqual({
      operationId: 'op-1',
      state: 'outcome_unknown',
    });
    mcp.cancelTool('s1', statusInput);
    await mcp.close();
  });

  it('recovers lazy loading after a transient manifest failure instead of caching the rejection', async () => {
    const dir = makeTempDir('managed-lazy-retry-');
    const mcpPath = path.join(dir, 'mcp.json');
    const hookPath = path.join(dir, 'hook.json');

    const mcp = createLazyManagedMcpRuntime(boot, async () => undefined, {
      manifestPath: mcpPath,
    });
    const hooks = createLazyManagedHookRuntime(boot, async () => undefined, {
      manifestPath: hookPath,
    });

    await expect(mcp.ensureLoaded('s1')).rejects.toThrow();
    await expect(hooks.ensureLoaded('s1')).rejects.toThrow();
    expect(mcp.hasHolds('s1')).toBe(false);
    expect(hooks.hasHolds('s1')).toBe(false);
    expect(mcp.getDrainInspection().hasActivity).toBe(false);
    expect(hooks.getDrainInspection().hasActivity).toBe(false);

    fs.writeFileSync(mcpPath, JSON.stringify({ version: 1, servers: [] }));
    fs.writeFileSync(hookPath, JSON.stringify({ version: 1, catalogs: [] }));

    const loadedMcp = await mcp.ensureLoaded('s1');
    const loadedHooks = await hooks.ensureLoaded('s1');
    expect(
      loadedMcp.publishedDefinitions(boot.tenantId, boot.workspaceId),
    ).toEqual([]);
    expect(loadedHooks.getDrainInspection().hasActivity).toBe(false);

    await mcp.close();
    await hooks.close();
  });

  it('tracks pending session holds and drain activity during concurrent lazy load and close', async () => {
    const mcp = createLazyManagedMcpRuntime(boot, async () => undefined, {});
    const hooks = createLazyManagedHookRuntime(boot, async () => undefined, {});

    const mcpLoad = mcp.ensureLoaded('s-in-flight');
    const hookLoad = hooks.ensureLoaded('s-in-flight');

    expect(mcp.hasHolds('s-in-flight')).toBe(true);
    expect(mcp.hasPendingWork('s-in-flight')).toBe(true);
    expect(mcp.getDrainInspection().hasActivity).toBe(true);
    expect(hooks.hasHolds('s-in-flight')).toBe(true);
    expect(hooks.getDrainInspection().hasActivity).toBe(true);

    const closeMcp = mcp.close();
    const closeHooks = hooks.close();
    await Promise.all([mcpLoad, hookLoad, closeMcp, closeHooks]);

    expect(mcp.hasHolds('s-in-flight')).toBe(false);
    expect(hooks.hasHolds('s-in-flight')).toBe(false);
    expect(mcp.getDrainInspection().hasActivity).toBe(false);
    expect(hooks.getDrainInspection().hasActivity).toBe(false);
  });
});
