/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { writeFile } from 'node:fs/promises';
import { describe, expect, it, vi } from 'vitest';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import {
  baseOpts,
  createServeApp,
  fakeBridge,
  makeWorkspaceRuntimeForTest,
  request,
  WS_BOUND as targetCwd,
  WS_DIFFERENT as cwd,
} from './__tests__/server-test-fixture.js';
import {
  useSessionRuntime,
  writeStoredSession,
} from './__tests__/server-session-fixture.js';
import {
  SessionNotFoundError,
  type BridgeSessionSummary,
} from './acp-session-bridge.js';
import { createWorkspaceRegistry } from './workspace-registry.js';

const parent = '550e8400-e29b-41d4-a716-446655440201';
const child = '550e8400-e29b-41d4-a716-446655440202';
const sibling = '550e8400-e29b-41d4-a716-446655440203';
const leaf = '550e8400-e29b-41d4-a716-446655440204';
const archived = '550e8400-e29b-41d4-a716-446655440205';
const timestamp = '2026-11-30T00:00:00.000Z';

function write(sessionId: string, parentSessionId?: string) {
  return writeStoredSession({
    sessionId,
    cwd,
    timestamp,
    mtime: new Date(timestamp),
    prompt: 'move me',
    state: sessionId === archived ? 'archived' : 'active',
    ...(parentSessionId && { parentSessionId, sourceType: 'sub_session' }),
  });
}

async function writeTree() {
  await write(parent);
  await write(child, parent.toUpperCase());
  await write(sibling, parent);
  await write(leaf, child);
  await write(archived, parent);
}

function harness(
  live?: Pick<
    BridgeSessionSummary,
    'sessionId' | 'workspaceCwd' | 'parentSessionId' | 'activeWorkState'
  >,
) {
  const summary = live && {
    createdAt: timestamp,
    clientCount: 1,
    hasActivePrompt: false,
    ...live,
  };
  function bridge(workspaceCwd: string) {
    return fakeBridge({
      listImpl: () => (summary?.workspaceCwd === workspaceCwd ? [summary] : []),
      summaryImpl: (id) => {
        if (summary?.sessionId === id && summary.workspaceCwd === workspaceCwd)
          return summary;
        throw new SessionNotFoundError(id);
      },
    });
  }
  const source = bridge(cwd);
  const target = bridge(targetCwd);
  const app = createServeApp({ ...baseOpts, workspace: targetCwd }, undefined, {
    workspaceRegistry: createWorkspaceRegistry([
      makeWorkspaceRuntimeForTest({
        workspaceId: 'primary-id',
        workspaceCwd: targetCwd,
        primary: true,
        bridge: target,
      }),
      makeWorkspaceRuntimeForTest({
        workspaceId: 'secondary-id',
        workspaceCwd: cwd,
        primary: false,
        bridge: source,
      }),
    ]),
  });
  const move = (id = parent) =>
    request(app)
      .post(`/session/${id}/move`)
      .set('Host', `127.0.0.1:${baseOpts.port}`)
      .send({ cwd, targetCwd });
  return { move, source, target };
}

describe('session move between workspaces with children', () => {
  useSessionRuntime('qwen-move-tree-');

  it.each([
    { root: parent, moved: [parent, child, sibling, leaf] },
    { root: child, moved: [child, leaf] },
  ])(
    'moves only the active subtree rooted at $root',
    async ({ root, moved }) => {
      await writeTree();
      const { move } = harness();
      const response = await move(root).expect(200);
      expect(response.body.movedSessionIds.sort()).toEqual(moved);
      const source = new SessionService(cwd);
      const target = new SessionService(targetCwd);
      for (const id of [parent, child, sibling, leaf]) {
        expect(await target.getSessionLocation(id)).toBe(
          moved.includes(id) ? 'active' : undefined,
        );
        expect(await source.getSessionLocation(id)).toBe(
          moved.includes(id) ? undefined : 'active',
        );
      }
      expect(await source.getSessionLocation(archived)).toBe('archived');
      expect(await target.readParentSessionId(leaf)).toBe(child);
    },
  );

  it.each(['active', 'unknown', 'worktree'] as const)(
    'keeps the tree in place for a %s descendant',
    async (blocker) => {
      await writeTree();
      const service = new SessionService(cwd);
      if (blocker === 'worktree')
        await writeFile(service.getWorktreeSessionPath(leaf), '{}');
      const { source, move } = harness(
        blocker === 'worktree'
          ? undefined
          : {
              sessionId: leaf,
              workspaceCwd: cwd,
              parentSessionId: child,
              activeWorkState: blocker,
            },
      );
      const response = await move().expect(409);
      expect(response.body.code).toBe(
        blocker === 'worktree' ? 'session_move_unsupported' : 'session_busy',
      );
      expect(source.closeCalls).toEqual([]);
      for (const id of [parent, child, sibling, leaf]) {
        expect(await service.getSessionLocation(id)).toBe('active');
        expect(
          await new SessionService(targetCwd).getSessionLocation(id),
        ).toBeUndefined();
      }
    },
  );

  it('does not close a child on a stale request for its missing parent', async () => {
    await write(child, parent);
    const { source, move } = harness({
      sessionId: child,
      workspaceCwd: cwd,
      parentSessionId: parent,
    });
    await move().expect(404);
    expect(source.closeCalls).toEqual([]);
  });

  it('refuses to skip an unreadable descendant', async () => {
    await writeTree();
    const { source, move } = harness();
    const read = SessionService.prototype.readCatalogSessionItem;
    const spy = vi
      .spyOn(SessionService.prototype, 'readCatalogSessionItem')
      .mockImplementation(function (this: SessionService, id, ...args) {
        return id === child
          ? Promise.resolve(undefined)
          : read.call(this, id, ...args);
      });
    try {
      const response = await move().expect(409);
      expect(response.body.reason).toBe('unreadable_session');
      expect(source.closeCalls).toEqual([]);
    } finally {
      spy.mockRestore();
    }
  });

  it('refuses a descendant owned by another live runtime before closing anything', async () => {
    await writeTree();
    const { source, target, move } = harness({
      sessionId: leaf,
      workspaceCwd: targetCwd,
    });
    const response = await move().expect(409);
    expect(response.body.code).toBe('session_workspace_conflict');
    expect(source.closeCalls).toEqual([]);
    expect(target.closeCalls).toEqual([]);
  });

  it('does not split a tree if a child appears during close', async () => {
    await write(parent);
    const { source, move } = harness();
    vi.spyOn(source, 'closeSession').mockImplementationOnce(() =>
      write(child, parent),
    );
    const response = await move().expect(409);
    expect(response.body.code).toBe('session_busy');
    const service = new SessionService(cwd);
    expect(await service.getSessionLocation(parent)).toBe('active');
    expect(await service.getSessionLocation(child)).toBe('active');
  });
});
