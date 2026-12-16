/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import { getProjectHash } from '@qwen-code/qwen-code-core/utils/paths.js';
import type {
  AcpSessionBridge,
  BridgeSessionSummary,
} from '../acp-session-bridge.js';
import { resetDetachedWorkProbeCache } from './detached-work-liveness.js';
import {
  listWorkspaceSessionsForResponse,
  searchWorkspaceSessionsForResponse,
} from './session-list.js';

// Detached-shell probe harness: keeps the real resolver (real sidecar
// reads, TTL cache) but injects the pid verdict so tests are deterministic
// across platforms.
const detachedHarness = vi.hoisted(() => ({
  inspector: undefined as
    | import('./detached-work-liveness.js').ProcessInspector
    | undefined,
}));

vi.mock('./detached-work-liveness.js', async (importOriginal) => {
  const mod =
    await importOriginal<typeof import('./detached-work-liveness.js')>();
  return {
    ...mod,
    resolveDetachedBackgroundWork: async (
      options: Parameters<typeof mod.resolveDetachedBackgroundWork>[0],
    ) =>
      mod.resolveDetachedBackgroundWork({
        ...options,
        ...(detachedHarness.inspector
          ? { inspector: detachedHarness.inspector }
          : {}),
      }),
  };
});

describe('detached background-shell enrichment (#17819)', () => {
  let directory: string;
  let workspaceCwd: string;
  let runtimeBaseDir: string;

  beforeEach(async () => {
    directory = await fs.mkdtemp(path.join(os.tmpdir(), 'session-detached-'));
    workspaceCwd = path.join(directory, 'workspace');
    runtimeBaseDir = path.join(directory, 'runtime');
    await fs.mkdir(workspaceCwd);
  });

  afterEach(async () => {
    detachedHarness.inspector = undefined;
    resetDetachedWorkProbeCache();
    await fs.rm(directory, { recursive: true, force: true });
  });

  const sessionIdFor = (index: number) =>
    `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`;

  async function persistSession(sessionId: string): Promise<void> {
    const chats = path.join(
      new Storage(workspaceCwd, runtimeBaseDir).getProjectDir(),
      'chats',
    );
    await fs.mkdir(chats, { recursive: true });
    const file = path.join(chats, `${sessionId}.jsonl`);
    await fs.writeFile(
      file,
      `${JSON.stringify({
        uuid: `${sessionId}-user`,
        parentUuid: null,
        sessionId,
        timestamp: new Date(Date.UTC(2026, 0, 1)).toISOString(),
        type: 'user',
        message: { role: 'user', parts: [{ text: 'stored prompt' }] },
        cwd: workspaceCwd,
      })}\n`,
    );
  }

  async function writeShellSidecar(
    sessionId: string,
    payload: Record<string, unknown>,
  ): Promise<void> {
    // Mirrors projectTempDirFor, pinned to this test's runtime root: the
    // helper runs OUTSIDE the resolved-runtime scope the list call uses.
    const shellDir = path.join(
      runtimeBaseDir,
      'tmp',
      getProjectHash(workspaceCwd),
      'background-shells',
      sessionId,
    );
    await fs.mkdir(shellDir, { recursive: true });
    await fs.writeFile(
      path.join(shellDir, 'shell-bg_01.status'),
      JSON.stringify(payload),
    );
  }

  // A factory, not a constant: describe-level evaluation would read
  // workspaceCwd before beforeEach assigns it.
  const runningSidecar = () => ({
    id: 'bg_01',
    status: 'running',
    command: 'npm run dev',
    cwd: workspaceCwd,
    pid: 4321,
    startTime: new Date(Date.UTC(2026, 0, 1)).toISOString(),
    updatedAt: new Date(Date.UTC(2026, 0, 1)).toISOString(),
  });

  it('marks a persisted-only session whose shell pid is alive', async () => {
    const sessionId = sessionIdFor(1);
    await persistSession(sessionId);
    await writeShellSidecar(sessionId, runningSidecar());
    detachedHarness.inspector = () => 'alive-verified';
    const bridge = {
      listWorkspaceSessions: vi.fn(() => []),
    } as unknown as AcpSessionBridge;

    const result = await listWorkspaceSessionsForResponse(
      bridge,
      workspaceCwd,
      {},
      { runtimeBaseDir },
    );

    const row = result.sessions.find((s) => s.sessionId === sessionId);
    expect(row?.detachedBackgroundWork).toBe('running');
  });

  it('keeps detached work on the truncated catalog fallback page', async () => {
    const sessionId = sessionIdFor(1);
    await persistSession(sessionId);
    await writeShellSidecar(sessionId, runningSidecar());
    detachedHarness.inspector = () => 'alive-verified';
    const filler = {
      sessionId: sessionIdFor(2),
      cwd: workspaceCwd,
      startTime: '2026-01-01T00:00:00Z',
      mtime: Date.UTC(2026, 0, 1),
      prompt: 'filler',
      filePath: path.join(directory, 'filler.jsonl'),
    };
    const list = vi
      .spyOn(SessionService.prototype, 'listSessions')
      .mockResolvedValueOnce({
        items: Array.from({ length: 50_001 }, () => filler),
        hasMore: true,
      });
    try {
      const page = await listWorkspaceSessionsForResponse(
        { listWorkspaceSessions: () => [] } as unknown as AcpSessionBridge,
        workspaceCwd,
        {},
        { runtimeBaseDir },
      );
      expect(list).toHaveBeenCalledTimes(2);
      expect(page.sessions).toMatchObject([
        { sessionId, detachedBackgroundWork: 'running' },
      ]);
    } finally {
      list.mockRestore();
    }
  });

  it('does not report a shell started by the live session as detached', async () => {
    const sessionId = sessionIdFor(1);
    await persistSession(sessionId);
    await writeShellSidecar(sessionId, {
      ...runningSidecar(),
      startTime: '2026-01-02T00:00:01.000Z',
    });
    detachedHarness.inspector = () => 'alive-verified';
    const bridge = {
      listWorkspaceSessions: vi.fn(() => [
        {
          sessionId,
          workspaceCwd,
          createdAt: '2026-01-02T00:00:00.000Z',
          clientCount: 1,
          hasActivePrompt: false,
          hasRunningBackgroundTasks: true,
        } as BridgeSessionSummary,
      ]),
    } as unknown as AcpSessionBridge;

    const result = await listWorkspaceSessionsForResponse(
      bridge,
      workspaceCwd,
      {},
      { runtimeBaseDir },
    );

    const row = result.sessions.find((s) => s.sessionId === sessionId);
    expect(row?.detachedBackgroundWork).toBeUndefined();
    expect(row?.hasRunningBackgroundTasks).toBe(true);
  });

  it.each([undefined, 'organized'] as const)(
    'keeps an older shell observable across new live tasks (view %s)',
    async (view) => {
      const sessionId = sessionIdFor(1);
      await persistSession(sessionId);
      await writeShellSidecar(sessionId, runningSidecar());
      detachedHarness.inspector = () => 'alive-verified';
      let hasRunningBackgroundTasks = true;
      const bridge = {
        listWorkspaceSessions: vi.fn(() => [
          {
            sessionId,
            workspaceCwd,
            createdAt: '2026-01-02T00:00:00.000Z',
            clientCount: 1,
            hasActivePrompt: false,
            hasRunningBackgroundTasks,
          } as BridgeSessionSummary,
        ]),
      } as unknown as AcpSessionBridge;

      const list = () =>
        listWorkspaceSessionsForResponse(
          bridge,
          workspaceCwd,
          { view },
          { runtimeBaseDir },
        );
      expect(
        (await list()).sessions.find((s) => s.sessionId === sessionId),
      ).toMatchObject({
        detachedBackgroundWork: 'running',
        hasRunningBackgroundTasks: true,
      });

      hasRunningBackgroundTasks = false;
      expect(
        (await list()).sessions.find((s) => s.sessionId === sessionId),
      ).toMatchObject({
        detachedBackgroundWork: 'running',
        hasRunningBackgroundTasks: false,
      });

      resetDetachedWorkProbeCache();
      detachedHarness.inspector = () => 'dead';
      const row = (await list()).sessions.find(
        (s) => s.sessionId === sessionId,
      );
      expect(row).toBeDefined();
      expect(row?.detachedBackgroundWork).toBeUndefined();
    },
  );

  it('stays silent when every running pid is provably dead', async () => {
    const sessionId = sessionIdFor(1);
    await persistSession(sessionId);
    await writeShellSidecar(sessionId, runningSidecar());
    detachedHarness.inspector = () => 'dead';
    const bridge = {
      listWorkspaceSessions: vi.fn(() => []),
    } as unknown as AcpSessionBridge;

    const result = await listWorkspaceSessionsForResponse(
      bridge,
      workspaceCwd,
      {},
      { runtimeBaseDir },
    );

    const row = result.sessions.find((s) => s.sessionId === sessionId);
    expect(row).toBeDefined();
    expect(row?.detachedBackgroundWork).toBeUndefined();
  });

  it('projects the unknown grade for an unverifiable pid', async () => {
    const sessionId = sessionIdFor(1);
    await persistSession(sessionId);
    await writeShellSidecar(sessionId, runningSidecar());
    detachedHarness.inspector = () => 'alive-unverified';
    const bridge = {
      listWorkspaceSessions: vi.fn(() => []),
    } as unknown as AcpSessionBridge;

    const result = await listWorkspaceSessionsForResponse(
      bridge,
      workspaceCwd,
      {},
      { runtimeBaseDir },
    );

    const row = result.sessions.find((s) => s.sessionId === sessionId);
    expect(row?.detachedBackgroundWork).toBe('unknown');
  });

  it('enriches the organized view page as well', async () => {
    const sessionId = sessionIdFor(1);
    await persistSession(sessionId);
    await writeShellSidecar(sessionId, runningSidecar());
    detachedHarness.inspector = () => 'alive-verified';
    const bridge = {
      listWorkspaceSessions: vi.fn(() => []),
    } as unknown as AcpSessionBridge;

    const result = await listWorkspaceSessionsForResponse(
      bridge,
      workspaceCwd,
      { view: 'organized', group: 'all' },
      { runtimeBaseDir },
    );

    const row = result.sessions.find((s) => s.sessionId === sessionId);
    expect(row?.detachedBackgroundWork).toBe('running');
  });

  it('enriches a search hit with the detached verdict', async () => {
    // Search hits fall back to the captured summary at delete-confirm time,
    // so an unenriched hit lets an orphaned shell stay invisible to the
    // delete guard (R1-8).
    const sessionId = sessionIdFor(1);
    await persistSession(sessionId);
    await writeShellSidecar(sessionId, runningSidecar());
    detachedHarness.inspector = () => 'alive-verified';

    const onHit = vi.fn();
    const result = await searchWorkspaceSessionsForResponse(
      workspaceCwd,
      'stored prompt',
      { onHit },
      { runtimeBaseDir, liveRows: [] },
    );

    const hit = result.results.find((r) => r.session.sessionId === sessionId);
    expect(hit?.session.detachedBackgroundWork).toBe('running');
    expect(onHit).toHaveBeenCalledExactlyOnceWith(hit);
  });

  it('scopes the search-path probe by the supplied live rows', async () => {
    // A shell started by the live session is registry-owned: without the
    // liveSince cutoff the probe would report its own shells as detached.
    const sessionId = sessionIdFor(1);
    await persistSession(sessionId);
    await writeShellSidecar(sessionId, {
      ...runningSidecar(),
      startTime: '2026-01-02T00:00:01.000Z',
    });
    detachedHarness.inspector = () => 'alive-verified';

    const result = await searchWorkspaceSessionsForResponse(
      workspaceCwd,
      'stored prompt',
      {},
      {
        runtimeBaseDir,
        liveRows: [
          {
            sessionId,
            workspaceCwd,
            createdAt: '2026-01-02T00:00:00.000Z',
            clientCount: 1,
            hasActivePrompt: false,
            hasRunningBackgroundTasks: true,
          } as BridgeSessionSummary,
        ],
      },
    );

    const hit = result.results.find((r) => r.session.sessionId === sessionId);
    expect(hit).toBeDefined();
    expect(hit?.session.detachedBackgroundWork).toBeUndefined();
  });
});
