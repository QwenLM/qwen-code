/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as indexer from '../memory/indexer.js';
import {
  getAutoMemoryIndexPath,
  getAutoMemoryRoot,
  getLegacyWorkspaceProjectMemoryRoot,
  getMemoryBaseDir,
  type ProjectMemoryOwner,
} from '../memory/paths.js';
import { createLegacyProjectMemoryNoticeSlot } from '../memory/store.js';
import {
  readAutoMemoryIndicesWithWorkspaceCache,
  type WorkspaceAutoMemoryIndexSnapshot,
  type WorkspaceSessionCache,
} from './workspace-session-cache.js';

describe('workspace auto-memory index cache', () => {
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
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-mem-cache-'));
    qwenHome = path.join(root, 'qwen-home');
    workspace = path.join(root, 'ws');
    fs.mkdirSync(qwenHome, { recursive: true });
    fs.mkdirSync(workspace, { recursive: true });
    process.env['QWEN_HOME'] = qwenHome;
    process.env['QWEN_RUNTIME_DIR'] = qwenHome;
    delete process.env['QWEN_CODE_MEMORY_BASE_DIR'];
    delete process.env['QWEN_CODE_MEMORY_LOCAL'];
  });

  afterEach(() => {
    for (const [key, value] of Object.entries(prevEnv)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('caches, invalidates on index/cursor/legacy changes, and fails closed while legacy memory exists', async () => {
    const owner: ProjectMemoryOwner = {
      cwd: path.resolve(workspace),
      memoryBaseDir: getMemoryBaseDir(),
    };
    const projectRoot = workspace;
    const memoryRoot = getAutoMemoryRoot(projectRoot, owner);
    const indexPath = getAutoMemoryIndexPath(projectRoot, owner);
    const stateDir = path.dirname(memoryRoot);
    const oldIso = new Date(Date.now() - 60_000).toISOString();
    fs.mkdirSync(memoryRoot, { recursive: true });
    fs.writeFileSync(indexPath, '- [Fact](fact.md) — initial\n');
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

    const snapshots = new Map<string, WorkspaceAutoMemoryIndexSnapshot>();
    let setCalls = 0;
    const cache: WorkspaceSessionCache = {
      getExtensionSnapshot: () => undefined,
      setExtensionSnapshot: () => undefined,
      getAutoMemoryIndexSnapshot: (key) => snapshots.get(key),
      setAutoMemoryIndexSnapshot: (key, snapshot) => {
        setCalls += 1;
        snapshots.set(key, snapshot);
      },
    };

    const read = () => {
      const legacyNotice = createLegacyProjectMemoryNoticeSlot();
      return readAutoMemoryIndicesWithWorkspaceCache({
        projectRoot,
        owner,
        runtimeBaseDir: qwenHome,
        loadReason: 'session_start',
        legacyNotice,
        workspaceSessionCache: cache,
        onProjectReadError: (error) => {
          throw error;
        },
      }).then((result) => ({ result, legacyNotice }));
    };

    const first = await read();
    expect(first.result.managedAutoMemoryIndexRead?.content).toContain(
      'initial',
    );
    expect(setCalls).toBe(1);

    // Second read hits the cached snapshot without re-storing.
    const second = await read();
    expect(second.result.managedAutoMemoryIndexRead?.content).toContain(
      'initial',
    );
    expect(setCalls).toBe(1);

    // Rewriting the extract cursor invalidates the cached snapshot.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15);
    fs.writeFileSync(
      path.join(stateDir, 'extract-cursor.json'),
      JSON.stringify({ updatedAt: new Date().toISOString() }),
    );
    const third = await read();
    expect(third.result.managedAutoMemoryIndexRead?.content).toContain(
      'initial',
    );
    expect(setCalls).toBe(2);

    // A newly appearing legacy directory invalidates the cached snapshot and
    // surfaces the divergence warning; it must not be cached while present.
    const legacyRoot = getLegacyWorkspaceProjectMemoryRoot(
      owner.cwd,
      owner.memoryBaseDir,
    );
    expect(legacyRoot).not.toBeNull();
    fs.mkdirSync(legacyRoot!, { recursive: true });
    expect((await read()).legacyNotice.warnings).toEqual([]);
    expect(setCalls).toBe(2);
    fs.writeFileSync(path.join(legacyRoot!, 'topic.md'), '# legacy topic\n');
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15);
    fs.utimesSync(
      path.join(legacyRoot!, 'topic.md'),
      new Date(),
      new Date(Date.now() + 5_000),
    );
    const fourth = await read();
    expect(fourth.legacyNotice.warnings.length).toBeGreaterThan(0);
    expect(fourth.legacyNotice.warnings[0]).toContain('diverged');
    expect(setCalls).toBe(2);
  });

  it('does not cache a still-readable index when pending repair fails', async () => {
    const owner = { cwd: workspace, memoryBaseDir: getMemoryBaseDir() };
    const memoryRoot = getAutoMemoryRoot(workspace, owner);
    const stateDir = path.dirname(memoryRoot);
    fs.mkdirSync(memoryRoot, { recursive: true });
    fs.writeFileSync(getAutoMemoryIndexPath(workspace, owner), 'stale\n');
    const updatedAt = new Date().toISOString();
    fs.writeFileSync(
      path.join(stateDir, 'meta.json'),
      JSON.stringify({
        version: 1,
        createdAt: updatedAt,
        updatedAt,
        legacyMemoryImport: 'empty',
      }),
    );
    const cursor = path.join(stateDir, 'extract-cursor.json');
    fs.writeFileSync(
      cursor,
      JSON.stringify({ updatedAt, projectIndexRebuildPending: true }),
    );
    const publish = vi.fn();
    const read = () =>
      readAutoMemoryIndicesWithWorkspaceCache({
        projectRoot: workspace,
        owner,
        runtimeBaseDir: qwenHome,
        loadReason: 'session_start',
        legacyNotice: createLegacyProjectMemoryNoticeSlot(),
        workspaceSessionCache: {
          getExtensionSnapshot: () => undefined,
          setExtensionSnapshot: vi.fn(),
          setAutoMemoryIndexSnapshot: publish,
        },
        onProjectReadError: (error) => {
          throw error;
        },
      });
    const repair = vi
      .spyOn(indexer, 'recoverProjectMemoryIndex')
      .mockRejectedValueOnce(new Error('busy'));
    try {
      expect((await read()).managedAutoMemoryIndexRead?.content).toBe(
        'stale\n',
      );
      expect(repair).toHaveBeenCalled();
      expect(publish).not.toHaveBeenCalled();
    } finally {
      repair.mockRestore();
    }
    fs.writeFileSync(cursor, JSON.stringify({ updatedAt }));
    await read();
    expect(publish).toHaveBeenCalledTimes(1);
  });

  it('does not cache when a valid-JSON invalid cursor needs repair and repair fails', async () => {
    const owner = { cwd: workspace, memoryBaseDir: getMemoryBaseDir() };
    const memoryRoot = getAutoMemoryRoot(workspace, owner);
    const stateDir = path.dirname(memoryRoot);
    fs.mkdirSync(memoryRoot, { recursive: true });
    fs.writeFileSync(getAutoMemoryIndexPath(workspace, owner), 'stale\n');
    const updatedAt = new Date().toISOString();
    fs.writeFileSync(
      path.join(stateDir, 'meta.json'),
      JSON.stringify({
        version: 1,
        createdAt: updatedAt,
        updatedAt,
        legacyMemoryImport: 'empty',
      }),
    );
    const cursor = path.join(stateDir, 'extract-cursor.json');
    for (const raw of [
      JSON.stringify({}),
      JSON.stringify({ updatedAt: 123 }),
    ]) {
      fs.writeFileSync(cursor, raw);
      const publish = vi.fn();
      const repair = vi
        .spyOn(indexer, 'recoverProjectMemoryIndex')
        .mockRejectedValueOnce(new Error('busy'));
      try {
        const result = await readAutoMemoryIndicesWithWorkspaceCache({
          projectRoot: workspace,
          owner,
          runtimeBaseDir: qwenHome,
          loadReason: 'session_start',
          legacyNotice: createLegacyProjectMemoryNoticeSlot(),
          workspaceSessionCache: {
            getExtensionSnapshot: () => undefined,
            setExtensionSnapshot: vi.fn(),
            setAutoMemoryIndexSnapshot: publish,
          },
          onProjectReadError: (error) => {
            throw error;
          },
        });
        expect(result.managedAutoMemoryIndexRead?.content).toBe('stale\n');
        expect(repair).toHaveBeenCalled();
        expect(publish).not.toHaveBeenCalled();
      } finally {
        repair.mockRestore();
      }
    }
  });
});
