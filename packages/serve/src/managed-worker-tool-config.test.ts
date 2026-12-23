/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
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
});
