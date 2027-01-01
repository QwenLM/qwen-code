/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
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

function rawView(
  index: number,
  size: number,
  prefix = 'raw',
  uri = 'memory://big',
): ManagedMcpOperationView {
  return {
    operationId: `${prefix}-${index}`,
    state: 'settled',
    response: {
      contents: [{ uri, text: 'x'.repeat(size) }],
    },
  };
}

function largeRawView(index: number): ManagedMcpOperationView {
  return rawView(index, 59000);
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

  it('caps synchronous spill attempts when one insertion needs multiple victims', async () => {
    const state = runtime as unknown as ReplayState;
    const smallView = (index: number) => rawView(index, 7900, 'small');
    const smallBytes = Buffer.byteLength(JSON.stringify(smallView(0)));
    const smallCount = Math.floor((8 * 1024 * 1024) / smallBytes) - 1;
    for (let i = 0; i < smallCount; i += 1) {
      state.rememberEvictedReplay(
        `small-${i}`,
        runtimeSessionId,
        'f'.repeat(64),
        smallView(i),
      );
    }
    expect(fsMock.writeAttempts).toBe(0);

    state.rememberEvictedReplay(
      'large-0',
      runtimeSessionId,
      'f'.repeat(64),
      largeRawView(0),
    );
    expect(fsMock.writeAttempts).toBe(1);
    expect(state.evictedReplayBytes).toBeLessThanOrEqual(8 * 1024 * 1024);
    expect(state.replaySpoolDirectory).toBeTruthy();
    expect(readdirSync(state.replaySpoolDirectory!)).toEqual([]);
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
    const spoolDirectory = state.replaySpoolDirectory!;
    await runtime?.close();
    runtime = undefined;
    expect(existsSync(spoolDirectory)).toBe(false);
  });
});
