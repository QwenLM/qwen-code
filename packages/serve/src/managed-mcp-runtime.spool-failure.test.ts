/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ManagedMcpOperationView } from '@qwen-code/qwen-code-core/managed-runtime/managed-mcp-protocol.js';
import {
  ManagedMcpRuntime,
  type ManagedMcpManifest,
} from './managed-mcp-runtime.js';

const fsMock = vi.hoisted(() => ({
  failAfterBytes: null as number | null,
  writeAttempts: 0,
}));

vi.mock('node:fs', async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import('node:fs');
  return {
    ...actual,
    writeFileSync: vi.fn(
      (
        filePath: Parameters<typeof actual.writeFileSync>[0],
        data: Parameters<typeof actual.writeFileSync>[1],
        options?: Parameters<typeof actual.writeFileSync>[2],
      ) => {
        fsMock.writeAttempts += 1;
        if (fsMock.failAfterBytes !== null) {
          const buffer =
            typeof data === 'string'
              ? Buffer.from(data)
              : Buffer.from(data as Uint8Array);
          actual.writeFileSync(
            filePath,
            buffer.subarray(0, fsMock.failAfterBytes),
            options,
          );
          const error = new Error(
            'ENOSPC: no space left on device',
          ) as NodeJS.ErrnoException;
          error.code = 'ENOSPC';
          throw error;
        }
        return actual.writeFileSync(filePath, data, options);
      },
    ),
  };
});

const sessionKey = {
  tenantId: 'tenant-spool',
  workspaceId: 'workspace-spool',
  sessionId: 'session-spool',
};
const runtimeSessionId = 'mcp:session-spool';

interface ReplayState {
  evictedReplayBytes: number;
  spooledReplayBytes: number;
  replaySpoolDirectory?: string;
  evictedReplays: Map<
    string,
    { view?: ManagedMcpOperationView; path?: string; bytes: number }
  >;
  rememberEvictedReplay(
    opKey: string,
    runtimeSessionId: string,
    fingerprint: string,
    view: ManagedMcpOperationView,
  ): void;
  removeEvictedReplay(opKey: string): void;
}

function largeRawView(index: number): ManagedMcpOperationView {
  return {
    operationId: `raw-${index}`,
    state: 'settled',
    response: {
      contents: [{ uri: 'memory://big', text: 'x'.repeat(59000) }],
    },
  };
}

describe('ManagedMcpRuntime replay spool write failure', () => {
  let directory: string;
  let runtime: ManagedMcpRuntime | undefined;

  beforeEach(() => {
    directory = mkdtempSync(path.join(os.tmpdir(), 'qwen-mcp-partial-'));
    fsMock.failAfterBytes = 4096;
    fsMock.writeAttempts = 0;
    runtime = new ManagedMcpRuntime(
      { ...sessionKey, workspaceGeneration: '1' },
      async (id) => (id === runtimeSessionId ? directory : undefined),
      { version: 1, servers: [] } satisfies ManagedMcpManifest,
    );
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await runtime?.close();
    rmSync(directory, { recursive: true, force: true });
  });

  it('cleans partial files and bounds synchronous spill attempts per insertion', async () => {
    const state = runtime as unknown as ReplayState;
    for (let i = 0; i < 162; i += 1) {
      state.rememberEvictedReplay(
        `raw-${i}`,
        runtimeSessionId,
        'f'.repeat(64),
        largeRawView(i),
      );
    }
    expect(fsMock.writeAttempts).toBeGreaterThan(0);
    expect(fsMock.writeAttempts).toBeLessThanOrEqual(30);
    expect(state.evictedReplayBytes).toBeLessThanOrEqual(8 * 1024 * 1024);
    expect(state.spooledReplayBytes).toBe(0);
    expect(state.replaySpoolDirectory).toBeTruthy();
    expect(readdirSync(state.replaySpoolDirectory!)).toEqual([]);

    for (const key of [...state.evictedReplays.keys()]) {
      state.removeEvictedReplay(key);
    }
    expect(state.evictedReplays.size).toBe(0);
    expect(state.evictedReplayBytes).toBe(0);
    expect(readdirSync(state.replaySpoolDirectory!)).toEqual([]);
  });
});
