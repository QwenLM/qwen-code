/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  SessionArtifactStore,
  type SessionArtifactInput,
} from './sessionArtifacts.js';

describe('SessionArtifactStore unmatched workspace update drop log throttling', () => {
  let tmpDir: string;
  let workspaceDir: string;
  let runtimeDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'session-artifacts-drop-throttle-'),
    );
    workspaceDir = path.join(tmpDir, 'workspace');
    runtimeDir = path.join(tmpDir, 'runtime');
    await fs.mkdir(workspaceDir, { recursive: true });
    await fs.mkdir(runtimeDir, { recursive: true });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  function createStore(sessionId: string): SessionArtifactStore {
    return new SessionArtifactStore({
      sessionId,
      workspaceCwd: workspaceDir,
      runtimeBaseDir: runtimeDir,
    });
  }

  function updateOnlyWrite(
    workspacePath: string,
    toolCallId: string,
  ): SessionArtifactInput {
    return {
      title: path.basename(workspacePath),
      storage: 'workspace',
      workspacePath,
      source: 'tool',
      toolName: 'edit',
      toolCallId,
      updateOnly: true,
    };
  }

  it('logs the first unmatched drop verbatim and collapses repeated drops within the same child worktree slug', async () => {
    const store = createStore('sess-throttle-wt');
    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);

    await store.upsertMany([
      updateOnlyWrite('.qwen/worktrees/bold-pine-e7c34d/src/a.ts', 'call-1'),
      updateOnlyWrite(
        '.qwen/worktrees/bold-pine-e7c34d/packages/cli/b.ts',
        'call-2',
      ),
      updateOnlyWrite('.qwen/worktrees/bold-pine-e7c34d/src/c.ts', 'call-3'),
    ]);

    const dropLines = stderrSpy.mock.calls
      .map(([chunk]) => String(chunk))
      .filter((line) => line.includes('reason="unmatched workspace update"'));
    expect(dropLines).toHaveLength(1);
    expect(dropLines[0]).toBe(
      '[artifacts] session=sess-throttle-wt action=dropped reason="unmatched workspace update" workspacePath=".qwen/worktrees/bold-pine-e7c34d/src/a.ts"\n',
    );

    // A different child worktree slug still gets its own initial log line.
    await store.upsertMany([
      updateOnlyWrite('.qwen/worktrees/swift-sky-814ab4/src/d.ts', 'call-4'),
      updateOnlyWrite('.qwen/worktrees/swift-sky-814ab4/src/e.ts', 'call-5'),
    ]);

    const afterSecondSlug = stderrSpy.mock.calls
      .map(([chunk]) => String(chunk))
      .filter((line) => line.includes('reason="unmatched workspace update"'));
    expect(afterSecondSlug).toHaveLength(2);
    expect(afterSecondSlug[1]).toContain(
      'workspacePath=".qwen/worktrees/swift-sky-814ab4/src/d.ts"',
    );
  });

  it('emits a summary line with suppressed count after the 60s cooldown expires', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-21T08:00:00.000Z'));

    const store = createStore('sess-throttle-window');
    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);

    await store.upsertMany([
      updateOnlyWrite('.qwen/worktrees/bold-pine-e7c34d/src/a.ts', 'call-1'),
      updateOnlyWrite('.qwen/worktrees/bold-pine-e7c34d/src/b.ts', 'call-2'),
      updateOnlyWrite('.qwen/worktrees/bold-pine-e7c34d/src/c.ts', 'call-3'),
      updateOnlyWrite('.qwen/worktrees/bold-pine-e7c34d/src/d.ts', 'call-4'),
    ]);

    const getDropLines = () =>
      stderrSpy.mock.calls
        .map(([chunk]) => String(chunk))
        .filter((line) => line.includes('reason="unmatched workspace update"'));

    expect(getDropLines()).toHaveLength(1);

    // Still inside 60s window -> suppressed.
    vi.advanceTimersByTime(59_000);
    await store.upsertMany([
      updateOnlyWrite('.qwen/worktrees/bold-pine-e7c34d/src/e.ts', 'call-5'),
    ]);
    expect(getDropLines()).toHaveLength(1);

    // After 60s window expires -> logs once with suppressed=4 and resets.
    vi.advanceTimersByTime(1_000);
    await store.upsertMany([
      updateOnlyWrite('.qwen/worktrees/bold-pine-e7c34d/src/f.ts', 'call-6'),
    ]);
    const lines = getDropLines();
    expect(lines).toHaveLength(2);
    expect(lines[1]).toContain('suppressed=4');

    // Immediate next drop inside the new 60s window is throttled again.
    await store.upsertMany([
      updateOnlyWrite('.qwen/worktrees/bold-pine-e7c34d/src/g.ts', 'call-7'),
    ]);
    expect(getDropLines()).toHaveLength(2);
  });

  it('normalizes Windows separators and leading ./ for non-worktree unmatched paths', async () => {
    const store = createStore('sess-throttle-norm');
    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);

    await store.upsertMany([
      updateOnlyWrite('./src/foo.ts', 'call-1'),
      updateOnlyWrite('src/foo.ts', 'call-2'),
      updateOnlyWrite('src\\foo.ts', 'call-3'),
      updateOnlyWrite('src/bar.ts', 'call-4'),
    ]);

    const dropLines = stderrSpy.mock.calls
      .map(([chunk]) => String(chunk))
      .filter((line) => line.includes('reason="unmatched workspace update"'));
    expect(dropLines).toHaveLength(2);
    expect(dropLines[0]).toContain('workspacePath="./src/foo.ts"');
    expect(dropLines[1]).toContain('workspacePath="src/bar.ts"');
  });

  it('bounds the throttle key map so an evicted target logs again inside the window', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-22T08:00:00.000Z'));

    const store = createStore('sess-throttle-bound');
    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const lines = () =>
      stderrSpy.mock.calls
        .map(([chunk]) => String(chunk))
        .filter((line) => line.includes('reason="unmatched workspace update"'));

    // 257 distinct targets overflow the 256-key bound and evict the oldest.
    for (let i = 0; i <= 256; i += 1) {
      await store.upsertMany([
        updateOnlyWrite(`src/f${i}.ts`, `call-bound-${i}`),
      ]);
    }
    expect(lines()).toHaveLength(257);

    // The evicted first target is no longer suppressed within the same window.
    await store.upsertMany([updateOnlyWrite('src/f0.ts', 'call-bound-again')]);
    const after = lines();
    expect(after).toHaveLength(258);
    expect(after[257]).toContain('workspacePath="src/f0.ts"');
    expect(after[257]).not.toContain('suppressed=');
  });
});
