/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getAutoMemoryIndexPath,
  getAutoMemoryRoot,
  getMemoryBaseDir,
  type ProjectMemoryOwner,
} from '../memory/paths.js';
import { createLegacyProjectMemoryNoticeSlot } from '../memory/store.js';

// Lets a test replace the index file while the read is in flight, which is the
// window the pre-read stamp capture has to close.
const inFlight = vi.hoisted(() => ({
  afterRead: undefined as undefined | (() => void),
}));

vi.mock('../memory/store.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../memory/store.js')>();
  return {
    ...actual,
    readAutoMemoryIndexWithStats: async (
      ...args: Parameters<typeof actual.readAutoMemoryIndexWithStats>
    ) => {
      const result = await actual.readAutoMemoryIndexWithStats(...args);
      inFlight.afterRead?.();
      return result;
    },
  };
});

const { readAutoMemoryIndicesWithWorkspaceCache } = await import(
  './workspace-session-cache.js'
);

describe('auto-memory index cache read/stamp race', () => {
  let root: string;
  let qwenHome: string;
  let workspace: string;
  let prevEnv: Record<string, string | undefined>;

  beforeEach(() => {
    prevEnv = {
      QWEN_HOME: process.env['QWEN_HOME'],
      QWEN_RUNTIME_DIR: process.env['QWEN_RUNTIME_DIR'],
      QWEN_CODE_MEMORY_BASE_DIR: process.env['QWEN_CODE_MEMORY_BASE_DIR'],
      QWEN_CODE_MEMORY_LOCAL: process.env['QWEN_CODE_MEMORY_LOCAL'],
    };
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'mem-race-'));
    qwenHome = path.join(root, 'qwen-home');
    workspace = path.join(root, 'ws');
    fs.mkdirSync(qwenHome, { recursive: true });
    fs.mkdirSync(workspace, { recursive: true });
    process.env['QWEN_HOME'] = qwenHome;
    process.env['QWEN_RUNTIME_DIR'] = qwenHome;
    delete process.env['QWEN_CODE_MEMORY_BASE_DIR'];
    delete process.env['QWEN_CODE_MEMORY_LOCAL'];
    inFlight.afterRead = undefined;
  });

  afterEach(() => {
    for (const [key, value] of Object.entries(prevEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    inFlight.afterRead = undefined;
    vi.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('does not publish a read whose file was replaced mid-read', async () => {
    const owner: ProjectMemoryOwner = {
      cwd: path.resolve(workspace),
      memoryBaseDir: getMemoryBaseDir(),
    };
    const memoryRoot = getAutoMemoryRoot(workspace, owner);
    const indexPath = getAutoMemoryIndexPath(workspace, owner);
    const stateDir = path.dirname(memoryRoot);
    const oldIso = new Date(Date.now() - 60_000).toISOString();
    fs.mkdirSync(memoryRoot, { recursive: true });
    fs.writeFileSync(indexPath, '- [Fact](f.md) — V1\n');
    fs.writeFileSync(
      path.join(stateDir, 'meta.json'),
      JSON.stringify({
        version: 1,
        createdAt: oldIso,
        updatedAt: oldIso,
        legacyMemoryImport: 'empty',
        legacyMemoryImportedAt: oldIso,
      }),
    );
    fs.writeFileSync(
      path.join(stateDir, 'extract-cursor.json'),
      JSON.stringify({ updatedAt: oldIso }),
    );

    const snapshots = new Map<string, unknown>();
    let setCalls = 0;
    const cache = {
      getExtensionSnapshot: () => undefined,
      setExtensionSnapshot: () => undefined,
      getAutoMemoryIndexSnapshot: (key: string) => snapshots.get(key) as never,
      setAutoMemoryIndexSnapshot: (key: string, value: unknown) => {
        setCalls += 1;
        snapshots.set(key, value);
      },
    };

    const read = () =>
      readAutoMemoryIndicesWithWorkspaceCache({
        projectRoot: workspace,
        owner,
        runtimeBaseDir: qwenHome,
        loadReason: 'session_start',
        legacyNotice: createLegacyProjectMemoryNoticeSlot(),
        workspaceSessionCache: cache,
        onProjectReadError: (error) => {
          throw error;
        },
      });

    // Atomically replace the index after the read resolved but before the
    // helper collects its stamps.
    inFlight.afterRead = () => {
      const tmp = `${indexPath}.tmp`;
      fs.writeFileSync(tmp, '- [Fact](f.md) — V2\n');
      fs.renameSync(tmp, indexPath);
    };

    const first = await read();
    expect(first.managedAutoMemoryIndexRead?.content).toContain('V1');
    expect(setCalls).toBe(0);

    inFlight.afterRead = undefined;
    const second = await read();
    expect(second.managedAutoMemoryIndexRead?.content).toContain('V2');
    expect(setCalls).toBe(1);
  });
});
