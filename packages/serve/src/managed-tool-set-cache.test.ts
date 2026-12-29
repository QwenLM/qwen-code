/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { ReadFileTool } from '@qwen-code/qwen-code-core/tools/read-file.js';
import { EditTool } from '@qwen-code/qwen-code-core/tools/edit.js';
import { GlobTool } from '@qwen-code/qwen-code-core/tools/glob.js';
import { RecordArtifactTool } from '@qwen-code/qwen-code-core/tools/record-artifact.js';
import { ShellTool } from '@qwen-code/qwen-code-core/tools/shell.js';
import { TodoWriteTool } from '@qwen-code/qwen-code-core/tools/todoWrite.js';
import { WebFetchTool } from '@qwen-code/qwen-code-core/tools/web-fetch.js';
import { WriteFileTool } from '@qwen-code/qwen-code-core/tools/write-file.js';
import { promptIdContext } from '@qwen-code/qwen-code-core/utils/promptIdContext.js';
import {
  getSessionModel,
  getSessionProjectDir,
  sessionIdContext,
} from '@qwen-code/qwen-code-core/utils/sessionIdContext.js';
import {
  ManagedAutomationGateTool,
  parseManagedAutomationGateResult,
} from './managed-automation-gate-tool.js';
import {
  startManagedRuntimeAttestationWorker,
  type ManagedRuntimeAttestationWorkerHandle,
  type ManagedRuntimeWorkerBoot,
} from './managed-runtime-attestation-worker.js';
import express from 'express';
import {
  createManagedToolSet,
  ManagedToolExecutor,
} from './managed-runtime-tool-executor.js';
import { ManagedWorkerToolConfig } from './managed-runtime-toolset.js';
import {
  parseProcStatPgrp,
  readCurrentProcessGroupId,
} from './managed-process-group.js';
import {
  ManagedToolSetCache,
  pickManagedToolMap,
  pickManagedToolSet,
  RESIDENT_MANAGED_TOOL_NAMES,
  restrictManagedToolMapToResident,
  restrictManagedToolSetToResident,
} from './managed-tool-set-cache.js';
import {
  ManagedContextInstallations,
  type ManagedContextBoot,
} from './managed-context-envelope.js';
import { computeManagedContextDigest } from './managed-workspace-binding.js';
import {
  WORKSPACE_ACTIVATION_ROUTE,
  WORKSPACE_CAPABILITY_DIGEST,
  WORKSPACE_CONTEXT_CONFIG_REF,
  WORKSPACE_EXECUTION_PROFILE,
  WorkspaceActivations,
} from './managed-workspace-activation.js';

describe('ManagedToolSetCache', () => {
  let rootDir: string;
  let workspaceA: string;
  let workspaceB: string;
  let outsideDir: string;
  let cache: ManagedToolSetCache;

  beforeEach(() => {
    rootDir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-tool-cache-')),
    );
    workspaceA = path.join(rootDir, 'ws-a');
    workspaceB = path.join(rootDir, 'ws-b');
    outsideDir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-tool-cache-outside-')),
    );
    fs.mkdirSync(workspaceA, { recursive: true });
    fs.mkdirSync(workspaceB, { recursive: true });
    cache = new ManagedToolSetCache();
  });

  afterEach(() => {
    cache.clear();
    vi.restoreAllMocks();
    fs.rmSync(rootDir, { recursive: true, force: true });
    fs.rmSync(outsideDir, { recursive: true, force: true });
  });

  it('matches createManagedToolSet admitted tool names and instantiates tools lazily', async () => {
    const reference = createManagedToolSet(workspaceA, 'ref-session-parity');
    const cached = cache.getOrCreate({
      sessionId: 'lazy-session-1',
      directory: workspaceA,
      workspaceRoot: workspaceA,
      resident: false,
    });

    expect([...cached.tools.keys()].sort()).toEqual(
      [...reference.tools.keys()].sort(),
    );
    expect(cached.sessionModel).toEqual({
      model: 'managed-runtime-worker',
      identity: 'managed-runtime-worker',
    });
    expect(cached.tools.size).toBe(reference.tools.size);
    expect(cached.tools.has(ReadFileTool.Name)).toBe(true);
    expect(cached.tools.has(ShellTool.Name)).toBe(true);
    expect(cached.tools.has('unknown_tool')).toBe(false);
    // Querying size/has/keys must not eagerly construct any tool.
    expect(cache.getInstantiatedToolNames('lazy-session-1')).toEqual([]);

    const readTool = await cached.resolveTool!(ReadFileTool.Name);
    expect(readTool).toBeInstanceOf(ReadFileTool);
    expect(cached.tools.get(ReadFileTool.Name)).toBe(readTool);
    expect(cache.getInstantiatedToolNames('lazy-session-1')).toEqual([
      ReadFileTool.Name,
    ]);
    // Re-fetching returns the same instance without touching other tools.
    expect(await cached.resolveTool!(ReadFileTool.Name)).toBe(readTool);
    expect(cache.getInstantiatedToolNames('lazy-session-1')).toEqual([
      ReadFileTool.Name,
    ]);
    expect(await cached.resolveTool!('unknown_tool')).toBeUndefined();
    expect(cache.getInstantiatedToolNames('lazy-session-1')).toEqual([
      ReadFileTool.Name,
    ]);

    const concurrent = cache.getOrCreate({
      sessionId: 'lazy-session-concurrent',
      directory: workspaceA,
      workspaceRoot: workspaceA,
      resident: false,
    });
    const [firstConcurrent, secondConcurrent] = await Promise.all([
      concurrent.resolveTool!(ReadFileTool.Name),
      concurrent.resolveTool!(ReadFileTool.Name),
    ]);
    expect(firstConcurrent).toBeDefined();
    expect(secondConcurrent).toBe(firstConcurrent);
  });

  it('reuses Config and tools on cache hits and rebuilds when directory, workspaceRoot, or resident changes', async () => {
    const contextRunSpy = vi.spyOn(sessionIdContext, 'run');

    const first = cache.getOrCreate({
      sessionId: 'reuse-session',
      directory: workspaceA,
      workspaceRoot: rootDir,
      resident: false,
    });
    // 1 call for Config build; 0 tools instantiated yet.
    expect(contextRunSpy).toHaveBeenCalledTimes(1);
    expect(cache.getInstantiatedToolNames('reuse-session')).toEqual([]);
    expect(getSessionProjectDir('reuse-session')).toBeDefined();

    const firstRead = await first.resolveTool!(ReadFileTool.Name);
    // +1 call for lazy ReadFileTool instantiation.
    expect(contextRunSpy).toHaveBeenCalledTimes(2);

    const second = cache.getOrCreate({
      sessionId: 'reuse-session',
      directory: workspaceA,
      workspaceRoot: rootDir,
      resident: false,
    });
    expect(second === first).toBe(true);
    expect(await second.resolveTool!(ReadFileTool.Name)).toBe(firstRead);
    expect(contextRunSpy).toHaveBeenCalledTimes(2);

    // Changing directory evicts the stale entry and rebuilds Config.
    const moved = cache.getOrCreate({
      sessionId: 'reuse-session',
      directory: workspaceB,
      workspaceRoot: rootDir,
      resident: false,
    });
    expect(moved === first).toBe(false);
    expect(moved.directory).toBe(workspaceB);
    expect(contextRunSpy).toHaveBeenCalledTimes(3);
    expect(cache.size).toBe(1);
    expect(cache.getInstantiatedToolNames('reuse-session')).toEqual([]);

    // Changing workspaceRoot rebuilds as well.
    const reRooted = cache.getOrCreate({
      sessionId: 'reuse-session',
      directory: workspaceB,
      workspaceRoot: workspaceB,
      resident: false,
    });
    expect(reRooted === moved).toBe(false);
    expect(reRooted.workspaceRoot).toBe(workspaceB);
    expect(contextRunSpy).toHaveBeenCalledTimes(4);
    expect(cache.getInstantiatedToolNames('reuse-session')).toEqual([]);

    // Changing resident rebuilds with only the resident tool subset.
    const residentSet = cache.getOrCreate({
      sessionId: 'reuse-session',
      directory: workspaceB,
      workspaceRoot: workspaceB,
      resident: true,
    });
    expect(residentSet === reRooted).toBe(false);
    expect(contextRunSpy).toHaveBeenCalledTimes(5);
    expect([...residentSet.tools.keys()]).toEqual(RESIDENT_MANAGED_TOOL_NAMES);
    expect(await residentSet.resolveTool!(ShellTool.Name)).toBeUndefined();
    expect(await residentSet.resolveTool!(GlobTool.Name)).toBeUndefined();
    expect(await residentSet.resolveTool!(ReadFileTool.Name)).toBeInstanceOf(
      ReadFileTool,
    );
    expect(contextRunSpy).toHaveBeenCalledTimes(6);
    expect(cache.getInstantiatedToolNames('reuse-session')).toEqual([
      ReadFileTool.Name,
    ]);
  });

  it('keeps pickManagedToolSet and restrictManagedToolSetToResident lazy', async () => {
    const full = cache.getOrCreate({
      sessionId: 'filter-session',
      directory: workspaceA,
      workspaceRoot: workspaceA,
      resident: false,
    });

    const pickedSet = pickManagedToolSet(full, GlobTool.Name);
    expect(pickedSet.tools.size).toBe(1);
    expect(pickedSet.tools.has(GlobTool.Name)).toBe(true);
    expect(pickedSet.tools.has(ReadFileTool.Name)).toBe(false);
    expect(await pickedSet.resolveTool!(ReadFileTool.Name)).toBeUndefined();
    expect(cache.getInstantiatedToolNames('filter-session')).toEqual([]);

    const restrictedSet = restrictManagedToolSetToResident(pickedSet);
    expect(restrictedSet.tools.size).toBe(0);
    expect(await restrictedSet.resolveTool!(GlobTool.Name)).toBeUndefined();
    expect(cache.getInstantiatedToolNames('filter-session')).toEqual([]);

    const residentSet = restrictManagedToolSetToResident(full);
    expect([...residentSet.tools.keys()]).toEqual(RESIDENT_MANAGED_TOOL_NAMES);
    expect(cache.getInstantiatedToolNames('filter-session')).toEqual([]);
    expect(await residentSet.resolveTool!(EditTool.Name)).toBeInstanceOf(
      EditTool,
    );
    expect(cache.getInstantiatedToolNames('filter-session')).toEqual([
      EditTool.Name,
    ]);

    // Resolve remaining resident tools, then verify ReadonlyMap views lazily reflect them.
    await residentSet.resolveTool!(ReadFileTool.Name);
    await residentSet.resolveTool!(WriteFileTool.Name);
    const residentView = restrictManagedToolMapToResident(
      pickManagedToolMap(full.tools, EditTool.Name),
    );
    expect(residentView.get(EditTool.Name)).toBeInstanceOf(EditTool);
    const seen: string[] = [];
    residentSet.tools.forEach((tool, name) => {
      seen.push(`${name}:${tool.name}`);
    });
    expect(seen).toEqual([
      'read_file:read_file',
      'write_file:write_file',
      'edit:edit',
    ]);
    expect([...residentSet.tools.values()].map((t) => t.name)).toEqual(
      RESIDENT_MANAGED_TOOL_NAMES,
    );
    expect([...residentSet.tools].map(([name]) => name)).toEqual(
      RESIDENT_MANAGED_TOOL_NAMES,
    );
    // Still did not instantiate non-resident tools such as run_shell_command.
    expect(cache.getInstantiatedToolNames('filter-session')).not.toContain(
      ShellTool.Name,
    );
  });

  it('evicts a cached session when WorkspaceActivations handles a real release request', async () => {
    const boot: ManagedContextBoot = {
      type: 'boot',
      version: 2,
      managedContext: 'managed-context/1',
      token: 'release-test-secret',
      runtimeInstanceId: 'runtime-rel-1',
      runtimeIncarnation: 'incarnation-rel-1',
      leaseId: 'lease-rel-1',
      epoch: 1,
      provisionRequestId: 'provision-rel-1',
      tenantId: 'tenant-rel-1',
      workspaceId: 'workspace-rel-1',
      workspaceGeneration: '1',
      storageId: 'storage://pvc/workspace-rel-1',
      mountRoot: workspaceA,
      capabilityDigest: WORKSPACE_CAPABILITY_DIGEST,
      isolationClass: 'workspace',
    };
    const installations = new ManagedContextInstallations(boot);
    const binding = {
      tenantId: boot.tenantId,
      workspaceId: boot.workspaceId,
      workspaceGeneration: boot.workspaceGeneration,
      storageId: boot.storageId,
      cwdRelative: '.',
      contextConfigRef: WORKSPACE_CONTEXT_CONFIG_REF,
      contextRevision: '1',
    };
    const contextDigest = computeManagedContextDigest(binding);
    const installOutcome = await installations.install(
      {
        protocolVersion: 3,
        managedContext: 'managed-context/1',
        operationId: 'op-rel-1',
        sessionId: 'release-session',
        contextDigest,
        binding,
      },
      async () => true,
      () => true,
    );
    expect(installOutcome.status).toBe(200);

    const executor = new ManagedToolExecutor(async (reference) =>
      cache.getOrCreate({
        sessionId: reference.sessionId,
        directory: workspaceA,
        workspaceRoot: workspaceA,
        resident: false,
      }),
    );
    const released: string[] = [];
    const activations = new WorkspaceActivations({
      onRelease: (sessionId) => {
        released.push(sessionId);
        cache.evict(sessionId);
      },
    });
    const app = express();
    activations.register(app, boot, installations, executor);
    const server = http.createServer(app);
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('Failed to bind test activation server.');
    }
    const baseUrl = `http://127.0.0.1:${address.port}`;
    const headers = {
      authorization: `Bearer ${boot.token}`,
      'cache-control': 'no-store',
      'content-type': 'application/json',
      'x-qwen-managed-lease-id': boot.leaseId,
      'x-qwen-managed-lease-epoch': String(boot.epoch),
    };

    try {
      const activateRes = await fetch(
        `${baseUrl}${WORKSPACE_ACTIVATION_ROUTE.path}`,
        {
          method: 'POST',
          headers,
          body: JSON.stringify({
            protocolVersion: 1,
            sessionId: 'release-session',
            operation: 'activate',
            profile: WORKSPACE_EXECUTION_PROFILE,
            contextConfigRef: WORKSPACE_CONTEXT_CONFIG_REF,
            contextDigest,
          }),
        },
      );
      expect(activateRes.status).toBe(200);
      expect(activations.isActive('release-session')).toBe(true);
      expect(released).toEqual([]);

      cache.getOrCreate({
        sessionId: 'release-session',
        directory: workspaceA,
        workspaceRoot: workspaceA,
        resident: false,
      });
      expect(cache.size).toBe(1);
      expect(getSessionProjectDir('release-session')).toBeDefined();

      const releaseRes = await fetch(
        `${baseUrl}${WORKSPACE_ACTIVATION_ROUTE.path}`,
        {
          method: 'POST',
          headers,
          body: JSON.stringify({
            protocolVersion: 1,
            sessionId: 'release-session',
            operation: 'release',
            profile: WORKSPACE_EXECUTION_PROFILE,
            contextConfigRef: WORKSPACE_CONTEXT_CONFIG_REF,
            contextDigest,
          }),
        },
      );
      expect(releaseRes.status).toBe(200);
      expect(activations.isActive('release-session')).toBe(false);
      expect(released).toEqual(['release-session']);
      expect(cache.size).toBe(0);
      expect(getSessionProjectDir('release-session')).toBeUndefined();
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await executor.close();
    }
  });

  it('enforces bounded LRU eviction and unregisters session context entries on evict/clear', () => {
    const bounded = new ManagedToolSetCache({ maxEntries: 2 });
    try {
      bounded.getOrCreate({
        sessionId: 'lru-s1',
        directory: workspaceA,
        workspaceRoot: workspaceA,
        resident: false,
      });
      bounded.getOrCreate({
        sessionId: 'lru-s2',
        directory: workspaceB,
        workspaceRoot: workspaceB,
        resident: false,
      });
      // Touch lru-s1 so lru-s2 becomes the least recently used entry.
      bounded.getOrCreate({
        sessionId: 'lru-s1',
        directory: workspaceA,
        workspaceRoot: workspaceA,
        resident: false,
      });
      bounded.getOrCreate({
        sessionId: 'lru-s3',
        directory: workspaceA,
        workspaceRoot: workspaceA,
        resident: false,
      });

      expect(bounded.size).toBe(2);
      expect(getSessionProjectDir('lru-s2')).toBeUndefined();
      expect(getSessionModel('lru-s2')).toBeUndefined();
      expect(getSessionProjectDir('lru-s1')).toBeDefined();
      expect(getSessionProjectDir('lru-s3')).toBeDefined();

      expect(bounded.evict('lru-s1')).toBe(true);
      expect(bounded.evict('lru-s1')).toBe(false);
      expect(getSessionProjectDir('lru-s1')).toBeUndefined();
      expect(bounded.size).toBe(1);

      bounded.clear();
      expect(bounded.size).toBe(0);
      expect(getSessionProjectDir('lru-s3')).toBeUndefined();
    } finally {
      bounded.clear();
    }
  });

  it('rejects non-positive or non-integer maxEntries', () => {
    expect(() => new ManagedToolSetCache({ maxEntries: 0 })).toThrow(
      RangeError,
    );
    expect(() => new ManagedToolSetCache({ maxEntries: -1 })).toThrow(
      RangeError,
    );
    expect(() => new ManagedToolSetCache({ maxEntries: 1.5 })).toThrow(
      RangeError,
    );
  });

  it.skipIf(process.platform === 'win32')(
    're-evaluates admitsDirectory live so a mid-session symlink replacement cannot escape the workspace',
    () => {
      const subDir = path.join(workspaceA, 'sub');
      fs.mkdirSync(subDir);
      const toolSet = cache.getOrCreate({
        sessionId: 'symlink-guard-session',
        directory: workspaceA,
        workspaceRoot: workspaceA,
        resident: false,
      });

      expect(toolSet.admitsDirectory(subDir)).toBe(true);
      expect(toolSet.admitsDirectory(outsideDir)).toBe(false);

      fs.rmSync(subDir, { recursive: true, force: true });
      fs.symlinkSync(outsideDir, subDir);

      expect(toolSet.admitsDirectory(subDir)).toBe(false);
    },
  );

  it('clears cache on ManagedToolExecutor.close() via onClose', async () => {
    const executor = new ManagedToolExecutor(
      async (reference) =>
        cache.getOrCreate({
          sessionId: reference.sessionId,
          directory: workspaceA,
          workspaceRoot: workspaceA,
          resident: false,
        }),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { onClose: () => cache.clear() },
    );

    const file = path.join(workspaceA, 'hello.txt');
    fs.writeFileSync(file, 'hi\n');
    const result = await executor.execute(
      {
        sessionId: 'close-session',
        promptId: 'prompt-1',
        callId: 'call-1',
        argsDigest: 'd1',
      },
      ReadFileTool.Name,
      { file_path: file },
    );
    expect(result.executionStatus).toBe('success');
    expect(cache.size).toBe(1);
    expect(cache.getInstantiatedToolNames('close-session')).toEqual([
      ReadFileTool.Name,
    ]);

    await executor.close();
    expect(cache.size).toBe(0);
    expect(getSessionProjectDir('close-session')).toBeUndefined();
  });

  it('keeps all 9 managed tools free of cross-call state contamination when reused', async () => {
    const sessionId = `stateless-check-${Date.now()}`;
    const toolSet = cache.getOrCreate({
      sessionId,
      directory: workspaceA,
      workspaceRoot: workspaceA,
      resident: false,
    });
    const controller = new AbortController();

    // 1. ReadFileTool: repeated reads observe fresh disk edits (fileReadCacheDisabled: true).
    const readTool = (await toolSet.resolveTool!(
      ReadFileTool.Name,
    )) as ReadFileTool;
    const fileA = path.join(workspaceA, 'a.txt');
    const fileB = path.join(workspaceA, 'b.txt');
    fs.writeFileSync(fileA, 'alpha-v1');
    fs.writeFileSync(fileB, 'beta-v1');
    const read1 = await readTool.buildAndExecute(
      { file_path: fileA },
      controller.signal,
    );
    expect(String(read1.llmContent)).toContain('alpha-v1');
    fs.writeFileSync(fileA, 'alpha-v2');
    const read2 = await readTool.buildAndExecute(
      { file_path: fileA },
      controller.signal,
    );
    expect(String(read2.llmContent)).toContain('alpha-v2');
    const read3 = await readTool.buildAndExecute(
      { file_path: fileB },
      controller.signal,
    );
    expect(String(read3.llmContent)).toContain('beta-v1');

    // 2. WriteFileTool: consecutive writes to different and existing files succeed without prior-read bleed.
    const writeTool = (await toolSet.resolveTool!(
      WriteFileTool.Name,
    )) as WriteFileTool;
    const written1 = path.join(workspaceA, 'w1.txt');
    const written2 = path.join(workspaceA, 'w2.txt');
    await writeTool.buildAndExecute(
      { file_path: written1, content: 'one' },
      controller.signal,
    );
    await writeTool.buildAndExecute(
      { file_path: written2, content: 'two' },
      controller.signal,
    );
    await writeTool.buildAndExecute(
      { file_path: written1, content: 'one-updated' },
      controller.signal,
    );
    expect(fs.readFileSync(written1, 'utf8')).toBe('one-updated');
    expect(fs.readFileSync(written2, 'utf8')).toBe('two');

    // 3. EditTool: consecutive edits on distinct files do not leak state.
    const editTool = (await toolSet.resolveTool!(EditTool.Name)) as EditTool;
    await editTool.buildAndExecute(
      { file_path: written1, old_string: 'one-updated', new_string: 'one-v3' },
      controller.signal,
    );
    await editTool.buildAndExecute(
      { file_path: written2, old_string: 'two', new_string: 'two-v2' },
      controller.signal,
    );
    expect(fs.readFileSync(written1, 'utf8')).toBe('one-v3');
    expect(fs.readFileSync(written2, 'utf8')).toBe('two-v2');

    // 4. GlobTool: repeated pattern queries reflect new files and stay contained.
    const globTool = (await toolSet.resolveTool!(GlobTool.Name)) as GlobTool;
    fs.writeFileSync(path.join(workspaceA, 'first.ts'), 'export {};\n');
    const glob1 = await globTool.buildAndExecute(
      { pattern: '*.ts' },
      controller.signal,
    );
    expect(String(glob1.llmContent)).toContain('first.ts');
    fs.writeFileSync(path.join(workspaceA, 'second.ts'), 'export {};\n');
    const glob2 = await globTool.buildAndExecute(
      { pattern: '*.ts' },
      controller.signal,
    );
    expect(String(glob2.llmContent)).toContain('first.ts');
    expect(String(glob2.llmContent)).toContain('second.ts');

    // 5. ShellTool: consecutive commands run independently with correct session env.
    const shellTool = (await toolSet.resolveTool!(ShellTool.Name)) as ShellTool;
    const shell1 = await sessionIdContext.run(sessionId, () =>
      shellTool.buildAndExecute(
        {
          command: `"${process.execPath}" -e "console.log('run1:' + process.env.QWEN_CODE_SESSION_ID)"`,
          is_background: false,
        },
        controller.signal,
      ),
    );
    const shell2 = await sessionIdContext.run(sessionId, () =>
      shellTool.buildAndExecute(
        {
          command: `"${process.execPath}" -e "console.log('run2:' + process.env.QWEN_CODE_SESSION_ID)"`,
          is_background: false,
        },
        controller.signal,
      ),
    );
    expect(String(shell1.llmContent)).toContain(`run1:${sessionId}`);
    expect(String(shell2.llmContent)).toContain(`run2:${sessionId}`);
    expect(String(shell2.llmContent)).not.toContain('run1:');

    // 6. TodoWriteTool: consecutive updates overwrite cleanly on disk without
    // accumulating per-prompt reminder maps on the cached worker Config.
    const todoTool = (await toolSet.resolveTool!(
      TodoWriteTool.Name,
    )) as TodoWriteTool;
    const sessionIdSpy = vi.spyOn(
      ManagedWorkerToolConfig.prototype,
      'getSessionId',
    );
    const todoFile = path.join(
      Storage.getRuntimeBaseDir(),
      'todos',
      `${sessionId}.json`,
    );
    try {
      for (let turn = 0; turn < 20; turn += 1) {
        const res = await sessionIdContext.run(sessionId, () =>
          promptIdContext.run(`prompt-turn-${turn}`, () =>
            todoTool.buildAndExecute(
              {
                todos: [
                  {
                    id: `t-${turn}`,
                    content: `task ${turn}`,
                    status: 'in_progress',
                  },
                ],
              },
              controller.signal,
            ),
          ),
        );
        expect(String(res.llmContent)).toContain(`task ${turn}`);
      }
      const observedConfig = sessionIdSpy.mock.contexts[0] as
        | ManagedWorkerToolConfig
        | undefined;
      expect(observedConfig).toBeDefined();
      const internal = observedConfig as unknown as {
        activeTodoReminders?: Map<string, string>;
        activeTodoReminderTurns?: Map<string, number>;
        activeTodoPlanWriterOwner?: string;
      };
      expect(internal.activeTodoReminders?.size ?? 0).toBe(0);
      expect(internal.activeTodoReminderTurns?.size ?? 0).toBe(0);
      expect(internal.activeTodoPlanWriterOwner).toBeUndefined();

      const todo2 = await sessionIdContext.run(sessionId, () =>
        promptIdContext.run('prompt-final', () =>
          todoTool.buildAndExecute(
            {
              todos: [
                { id: 't-done', content: 'final task', status: 'completed' },
              ],
            },
            controller.signal,
          ),
        ),
      );
      expect(String(todo2.llmContent)).toContain('final task');
      expect(String(todo2.llmContent)).not.toContain('task 19');
    } finally {
      sessionIdSpy.mockRestore();
      fs.rmSync(todoFile, { force: true });
    }

    // 7. WebFetchTool (managed mode): enforces HTTPS-only validation across repeated calls.
    const webFetchTool = (await toolSet.resolveTool!(
      WebFetchTool.Name,
    )) as WebFetchTool;
    expect(
      webFetchTool.validateToolParams({
        url: 'http://example.com/plain',
        prompt: 'read',
      }),
    ).toContain('HTTPS');
    expect(
      webFetchTool.validateToolParams({
        url: 'https://example.com/a',
        prompt: 'read a',
      }),
    ).toBeNull();
    expect(
      webFetchTool.validateToolParams({
        url: 'https://example.com/b',
        prompt: 'read b',
      }),
    ).toBeNull();
    const invA = webFetchTool.build({
      url: 'https://example.com/a',
      prompt: 'read a',
    });
    const invB = webFetchTool.build({
      url: 'https://example.com/b',
      prompt: 'read b',
    });
    expect(invA).not.toBe(invB);
    expect(invA.params).toEqual({
      url: 'https://example.com/a',
      prompt: 'read a',
    });
    expect(invB.params).toEqual({
      url: 'https://example.com/b',
      prompt: 'read b',
    });

    // 8. RecordArtifactTool: consecutive calls record distinct workspace files cleanly.
    const artifactTool = (await toolSet.resolveTool!(
      RecordArtifactTool.Name,
    )) as RecordArtifactTool;
    const art1 = await artifactTool.buildAndExecute(
      { title: 'Report A', workspacePath: 'a.txt' },
      controller.signal,
    );
    const art2 = await artifactTool.buildAndExecute(
      { title: 'Report B', workspacePath: 'b.txt' },
      controller.signal,
    );
    expect(art1.artifacts?.[0]?.workspacePath).toBe('a.txt');
    expect(art2.artifacts?.[0]?.workspacePath).toBe('b.txt');

    // 9. ManagedAutomationGateTool: consecutive gate commands return independent results.
    const gateTool = (await toolSet.resolveTool!(
      ManagedAutomationGateTool.Name,
    )) as ManagedAutomationGateTool;
    const gate1 = await gateTool.buildAndExecute(
      { gate: `"${process.execPath}" -e ""` },
      controller.signal,
    );
    const gate2 = await gateTool.buildAndExecute(
      { gate: `"${process.execPath}" -e "process.stdout.write('ready')"` },
      controller.signal,
    );
    expect(
      parseManagedAutomationGateResult([{ text: gate1.llmContent }]),
    ).toMatchObject({
      kind: 'quiet',
    });
    expect(
      parseManagedAutomationGateResult([{ text: gate2.llmContent }]),
    ).toMatchObject({
      kind: 'output',
      stdout: 'ready',
    });
  });

  it('dramatically outperforms repeated cold createManagedToolSet calls on hot hits', async () => {
    const iterations = 150;
    // Warm up one call on each path to avoid first-call JIT skew.
    createManagedToolSet(workspaceA, 'bench-cold-warmup');
    await cache.getOrCreate({
      sessionId: 'bench-hot',
      directory: workspaceA,
      workspaceRoot: workspaceA,
      resident: false,
    }).resolveTool!(ReadFileTool.Name);

    const coldStart = performance.now();
    for (let i = 0; i < iterations; i += 1) {
      const set = createManagedToolSet(workspaceA, 'bench-cold');
      expect(set.tools.get(ReadFileTool.Name)).toBeInstanceOf(ReadFileTool);
    }
    const coldMs = performance.now() - coldStart;

    const hotStart = performance.now();
    for (let i = 0; i < iterations; i += 1) {
      const set = cache.getOrCreate({
        sessionId: 'bench-hot',
        directory: workspaceA,
        workspaceRoot: workspaceA,
        resident: false,
      });
      expect(await set.resolveTool!(ReadFileTool.Name)).toBeInstanceOf(
        ReadFileTool,
      );
    }
    const hotMs = performance.now() - hotStart;

    expect(hotMs).toBeLessThan(coldMs);
  });
});

describe('parseProcStatPgrp & readCurrentProcessGroupId', () => {
  it('parses pgrp from standard /proc/self/stat lines', () => {
    expect(
      parseProcStatPgrp('12345 (node) S 100 54321 54321 0 -1 4194304'),
    ).toBe(54321);
  });

  it('handles spaces, nested parentheses, and newlines in process comm', () => {
    expect(
      parseProcStatPgrp('12345 (node (worker)) R 999 67890 999 0 -1 4194304'),
    ).toBe(67890);
    expect(
      parseProcStatPgrp('12345 (my (worker)\nname (v2)) S 999 77777 999 0 -1'),
    ).toBe(77777);
  });

  it.each([
    ['missing opening paren', '12345 node) S 100 54321'],
    ['missing closing paren', '12345 (node S 100 54321'],
    ['truncated fields', '12345 (node) S 100'],
    ['non-numeric pgrp', '12345 (node) S 100 abc'],
    ['zero pgrp', '12345 (node) S 100 0'],
    ['negative pgrp', '12345 (node) S 100 -5'],
    ['empty string', ''],
  ])('returns undefined for malformed stat (%s)', (_label, input) => {
    expect(parseProcStatPgrp(input)).toBeUndefined();
  });

  it('prefers /proc/self/stat on Linux without invoking /bin/ps', () => {
    const readViaPs = vi.fn(() => '99999\n');
    const pgid = readCurrentProcessGroupId({
      platform: 'linux',
      pid: 42,
      readProcStat: () => '42 (node (worker)) S 1 4242 1 0 -1',
      readViaPs,
    });
    expect(pgid).toBe(4242);
    expect(readViaPs).not.toHaveBeenCalled();
  });

  it('falls back to /bin/ps when /proc/self/stat throws or fails to parse', () => {
    const readViaPs = vi.fn(() => '  8888 \n');
    expect(
      readCurrentProcessGroupId({
        platform: 'linux',
        pid: 42,
        readProcStat: () => {
          throw new Error('EACCES');
        },
        readViaPs,
      }),
    ).toBe(8888);
    expect(readViaPs).toHaveBeenCalledWith(42);

    readViaPs.mockClear();
    expect(
      readCurrentProcessGroupId({
        platform: 'linux',
        pid: 42,
        readProcStat: () => 'corrupt stat',
        readViaPs,
      }),
    ).toBe(8888);
    expect(readViaPs).toHaveBeenCalledWith(42);
  });

  it('uses /bin/ps directly on non-Linux platforms', () => {
    const readProcStat = vi.fn(() => '42 (node) S 1 4242 1');
    const readViaPs = vi.fn(() => '5555\n');
    expect(
      readCurrentProcessGroupId({
        platform: 'darwin',
        pid: 42,
        readProcStat,
        readViaPs,
      }),
    ).toBe(5555);
    expect(readProcStat).not.toHaveBeenCalled();
    expect(readViaPs).toHaveBeenCalledWith(42);
  });

  it.skipIf(process.platform !== 'linux')(
    'matches /bin/ps output on real Linux',
    () => {
      const expected = Number(
        execFileSync('/bin/ps', ['-o', 'pgid=', '-p', String(process.pid)], {
          encoding: 'utf8',
        }).trim(),
      );
      expect(readCurrentProcessGroupId()).toBe(expected);
    },
  );
});

describe('Managed Runtime worker HTTP keepAliveTimeout', () => {
  let worker: ManagedRuntimeAttestationWorkerHandle | undefined;

  afterEach(async () => {
    await worker?.close();
    worker = undefined;
  });

  it('reuses a keep-alive connection after >1s idle and closes promptly on shutdown', async () => {
    const boot: ManagedRuntimeWorkerBoot = {
      type: 'boot',
      version: 1,
      token: 'keepalive-secret',
      runtimeInstanceId: 'runtime-ka-1',
      runtimeIncarnation: 'incarnation-ka-1',
      leaseId: 'lease-ka-1',
      epoch: 1,
      provisionRequestId: 'provision-ka-1',
      tenantId: 'tenant-ka-1',
      workspaceId: 'workspace-ka-1',
      workspaceGeneration: 'gen-ka-1',
      workspaceCwd: os.tmpdir(),
      capabilityDigest: `sha256:${'b'.repeat(64)}`,
      isolationClass: 'workspace',
    };
    worker = await startManagedRuntimeAttestationWorker(boot);
    const url = new URL(worker.ready.url);
    const body = JSON.stringify({
      protocolVersion: 2,
      provisionRequestId: boot.provisionRequestId,
      tenantId: boot.tenantId,
      workspaceId: boot.workspaceId,
      workspaceGeneration: boot.workspaceGeneration,
      workspaceCwd: boot.workspaceCwd,
      capabilityDigest: boot.capabilityDigest,
      isolationClass: boot.isolationClass,
    });
    const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });

    const sendAttest = () =>
      new Promise<{
        status: number | undefined;
        reusedSocket: boolean;
        keepAliveHeader: string | undefined;
      }>((resolve, reject) => {
        const req = http.request(
          {
            hostname: url.hostname,
            port: Number(url.port),
            path: '/internal/managed-runtime/v2/attest',
            method: 'POST',
            agent,
            headers: {
              authorization: `Bearer ${boot.token}`,
              'cache-control': 'no-store',
              'content-type': 'application/json',
              'content-length': Buffer.byteLength(body),
              'x-qwen-managed-lease-id': boot.leaseId,
              'x-qwen-managed-lease-epoch': String(boot.epoch),
            },
          },
          (res) => {
            res.resume();
            res.on('end', () => {
              resolve({
                status: res.statusCode,
                reusedSocket: req.reusedSocket,
                keepAliveHeader:
                  typeof res.headers['keep-alive'] === 'string'
                    ? res.headers['keep-alive']
                    : undefined,
              });
            });
          },
        );
        req.on('error', reject);
        req.end(body);
      });

    try {
      const first = await sendAttest();
      expect(first.status).toBe(200);
      expect(first.reusedSocket).toBe(false);
      expect(first.keepAliveHeader).toBe('timeout=60');

      // Pause >1s (beyond the previous 1_000ms keepAliveTimeout) to prove the
      // pooled socket remains alive across LLM turn gaps.
      await new Promise((resolve) => setTimeout(resolve, 1_500));

      const second = await sendAttest();
      expect(second.status).toBe(200);
      expect(second.reusedSocket).toBe(true);
      expect(second.keepAliveHeader).toBe('timeout=60');

      // With an idle keep-alive socket still open in the agent, worker.close()
      // must terminate connections promptly instead of waiting 60 seconds.
      const closeStart = performance.now();
      await worker.close();
      worker = undefined;
      expect(performance.now() - closeStart).toBeLessThan(2_000);
    } finally {
      agent.destroy();
    }
  }, 15_000);
});
