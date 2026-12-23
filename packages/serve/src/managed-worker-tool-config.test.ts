/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { ToolNames } from '@qwen-code/qwen-code-core/tools/tool-names.js';
import {
  unregisterSessionModel,
  unregisterSessionProjectDir,
} from '@qwen-code/qwen-code-core/utils/sessionIdContext.js';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ManagedToolConflictError,
  ManagedToolExecutor,
  ManagedToolInvalidError,
  type ManagedToolSet,
} from './managed-runtime-tool-executor.js';
import {
  pickManagedToolSet,
  restrictManagedToolSetToResident,
} from './managed-tool-set-cache.js';
import {
  ALL_MANAGED_TOOL_NAMES,
  createLazyManagedToolSet,
  LazyManagedToolMap,
  RESIDENT_MANAGED_TOOL_NAMES,
} from './managed-worker-tool-config.js';

const execFileAsync = promisify(execFile);
const serveDistDir = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../dist',
);

const tempDirs: string[] = [];
const sessionIds: string[] = [];

function createWorkspace(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mw-tool-cfg-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (sessionIds.length > 0) {
    const id = sessionIds.pop()!;
    unregisterSessionProjectDir(id);
    unregisterSessionModel(id);
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('managed-worker-tool-config', () => {
  it('exposes admitted tool names synchronously on createLazyManagedToolSet while loading tools on demand', async () => {
    const ws = createWorkspace();
    const sid = 'lazy-boot-v1-session';
    sessionIds.push(sid);
    const toolSet = createLazyManagedToolSet(ws, sid);

    expect(toolSet.tools.size).toBe(ALL_MANAGED_TOOL_NAMES.length);
    expect([...toolSet.tools.keys()]).toEqual([...ALL_MANAGED_TOOL_NAMES]);
    expect(toolSet.tools.has(ToolNames.READ_FILE)).toBe(true);
    expect(toolSet.tools.has(ToolNames.SHELL)).toBe(true);
    expect(toolSet.tools.get(ToolNames.READ_FILE)).toBeUndefined();

    const resident = restrictManagedToolSetToResident(toolSet);
    expect([...resident.tools.keys()]).toEqual([
      ...RESIDENT_MANAGED_TOOL_NAMES,
    ]);
    expect(await resident.resolveTool!(ToolNames.SHELL)).toBeUndefined();

    const picked = pickManagedToolSet(resident, ToolNames.READ_FILE);
    const readTool = await picked.resolveTool!(ToolNames.READ_FILE);
    expect(readTool?.name).toBe(ToolNames.READ_FILE);
    expect(toolSet.tools.get(ToolNames.READ_FILE)).toBe(readTool);
    expect(toolSet.tools.get(ToolNames.SHELL)).toBeUndefined();
  });

  it('re-checks session closure after async resolveTool and rejects deeply nested inputs deterministically', async () => {
    const ws = createWorkspace();
    let releaseResolve!: () => void;
    const resolveGate = new Promise<void>((resolve) => {
      releaseResolve = resolve;
    });

    const toolSet: ManagedToolSet = {
      sessionId: 'race-session',
      directory: ws,
      workspaceRoot: ws,
      admitsDirectory: () => true,
      tools: new LazyManagedToolMap([ToolNames.READ_FILE], () => undefined),
      resolveTool: async () => {
        await resolveGate;
        return undefined;
      },
    };
    const executor = new ManagedToolExecutor(async () => toolSet);

    const pending = executor.execute(
      {
        sessionId: 'race-session',
        promptId: 'prompt-race-1',
        callId: 'call-race-1',
        argsDigest: `sha256:${'a'.repeat(64)}`,
      },
      ToolNames.READ_FILE,
      { file_path: path.join(ws, 'missing.txt') },
    );

    // Wait a tick so execute() suspends at await tools.resolveTool(), then
    // close session admission before releasing the loader.
    await new Promise((resolve) => setTimeout(resolve, 10));
    executor.closeConfinedSessionAdmission('race-session');
    releaseResolve();

    await expect(pending).rejects.toBeInstanceOf(ManagedToolConflictError);

    // Deterministic iterative depth limit rejects >512 nesting levels regardless
    // of surrounding HTTP stack depth.
    let deep: unknown = 0;
    for (let i = 0; i < 600; i += 1) {
      deep = [deep];
    }
    await expect(
      executor.execute(
        {
          sessionId: 'other-session',
          promptId: 'prompt-deep-1',
          callId: 'call-deep-1',
          argsDigest: `sha256:${'b'.repeat(64)}`,
        },
        ToolNames.READ_FILE,
        { nested: deep },
      ),
    ).rejects.toBeInstanceOf(ManagedToolInvalidError);
  });

  it('rejects V2 execute when Provider claims the session or closeSessionAdmission runs during delayed resolveTool', async () => {
    const ws = createWorkspace();

    for (const mode of ['provider-takeover', 'close-admission'] as const) {
      let releaseResolve!: () => void;
      const resolveGate = new Promise<void>((resolve) => {
        releaseResolve = resolve;
      });
      const sid = `session-${mode}`;
      sessionIds.push(sid);
      const baseSet = createLazyManagedToolSet(ws, sid);
      const delayedSet: ManagedToolSet = {
        ...baseSet,
        resolveTool: async (name) => {
          await resolveGate;
          return baseSet.resolveTool!(name);
        },
      };
      const executor = new ManagedToolExecutor(async () => delayedSet);
      const reference = {
        sessionId: sid,
        promptId: `prompt-${mode}`,
        callId: `call-${mode}`,
        argsDigest: `sha256:${'c'.repeat(64)}`,
      };

      const pending = executor.execute(reference, ToolNames.READ_FILE, {
        file_path: path.join(ws, 'missing.txt'),
      });
      await new Promise((resolve) => setTimeout(resolve, 10));

      if (mode === 'provider-takeover') {
        executor.claimProviderSession(sid);
      } else {
        executor.closeSessionAdmission(sid);
      }
      releaseResolve();

      await expect(pending).rejects.toBeInstanceOf(ManagedToolConflictError);
      expect(executor.status(reference)).toBeNull();
    }
  });

  it('keeps worker CLI --max-old-space-size=512 isolated from foreground Shell Node children', async () => {
    const ws = createWorkspace();
    const childProbeFile = path.join(ws, 'child-probe.cjs');
    const resultFile = path.join(ws, 'child-result.json');
    writeFileSync(
      childProbeFile,
      `const fs = require('node:fs');
const v8 = require('node:v8');
fs.writeFileSync(${JSON.stringify(resultFile)}, JSON.stringify({
  childLimitMB: Math.round(v8.getHeapStatistics().heap_size_limit / 1048576),
  childNodeOptions: process.env.NODE_OPTIONS ?? null,
}));
`,
    );
    const env = { ...process.env };
    delete env['NODE_OPTIONS'];
    const executorModuleUrl = pathToFileURL(
      path.join(serveDistDir, 'managed-runtime-tool-executor.js'),
    ).href;
    const probeScript = `
      import fs from 'node:fs';
      import v8 from 'node:v8';
      const { ManagedToolExecutor } = await import(${JSON.stringify(executorModuleUrl)});
      const workerLimitMB = Math.round(v8.getHeapStatistics().heap_size_limit / 1048576);
      const executor = ManagedToolExecutor.forWorkspace(${JSON.stringify(ws)}, 'rt-heap-iso');
      const command = ${JSON.stringify(`"${process.execPath}" "${childProbeFile}"`)};
      const res = await executor.execute(
        {
          sessionId: 'sess-heap-iso',
          promptId: 'prompt-heap-iso',
          callId: 'call-heap-iso',
          argsDigest: 'sha256:' + 'd'.repeat(64),
        },
        'run_shell_command',
        { command },
      );
      await executor.close();
      const child = JSON.parse(fs.readFileSync(${JSON.stringify(resultFile)}, 'utf8'));
      console.log(JSON.stringify({ workerLimitMB, status: res.executionStatus, child }));
    `;
    const { stdout } = await execFileAsync(
      process.execPath,
      ['--max-old-space-size=512', '--input-type=module', '-e', probeScript],
      { cwd: ws, env },
    );
    const parsed = JSON.parse(stdout.trim()) as {
      workerLimitMB: number;
      status: string;
      child: { childLimitMB: number; childNodeOptions: string | null };
    };
    expect(parsed.status).toBe('success');
    expect(parsed.workerLimitMB).toBeLessThanOrEqual(700);
    expect(parsed.child.childLimitMB).toBeGreaterThan(1024);
    expect(parsed.child.childNodeOptions).toBeNull();
  }, 15_000);
});
