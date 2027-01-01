/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { CreateSubSessionTool } from './create-sub-session.js';
import { ApprovalMode } from '../config/approval-mode.js';
import type { Config, SubSessionSpawner } from '../config/config.js';

function makeConfig(
  spawner?: SubSessionSpawner,
  approvalMode = ApprovalMode.DEFAULT,
  sameWorkspace = false,
): Config {
  return {
    getApprovalMode: () => approvalMode,
    getSubSessionSpawner: () => spawner,
    getSubSessionWorkspaceResolver: () => async () => ({
      workspaceId: 'repo-b',
      workspaceCwd: '/canonical/other repo',
      workspaceGeneration: 'generation-b',
      sameWorkspace,
    }),
  } as unknown as Config;
}

describe('CreateSubSessionTool stacked worktrees', () => {
  const isolated = { prompt: 'edit', isolation: 'worktree' as const };

  it('requires worktree isolation for every stack parameter', () => {
    const tool = new CreateSubSessionTool(makeConfig());
    for (const extra of [
      { baseSessionId: 'upstream' },
      { baseRef: 'main' },
      { dependsOnSessionIds: ['upstream'] },
    ]) {
      expect(() => tool.build({ prompt: 'edit', ...extra })).toThrow(
        /require isolation: "worktree"/,
      );
    }
  });

  it('rejects baseSessionId and baseRef together', () => {
    const tool = new CreateSubSessionTool(makeConfig());
    expect(() =>
      tool.build({ ...isolated, baseSessionId: 'upstream', baseRef: 'main' }),
    ).toThrow(/mutually exclusive/);
  });

  it('keeps the isolation exclusions when a base is named', () => {
    const tool = new CreateSubSessionTool(makeConfig());
    for (const extra of [
      { workspace: '/other' },
      { sessionId: 'existing' },
      { daemon: 'devbox', workspace: 'w' },
    ]) {
      expect(() =>
        tool.build({ ...isolated, baseRef: 'main', ...extra }),
      ).toThrow(/without workspace, daemon or sessionId/);
    }
  });

  it('validates baseSessionId like sessionId', () => {
    const tool = new CreateSubSessionTool(makeConfig());
    for (const baseSessionId of ['', 'bad\nid', 'x'.repeat(257)]) {
      expect(() => tool.build({ ...isolated, baseSessionId })).toThrow(
        /at most 256 characters/,
      );
    }
    expect(() =>
      tool.build({ ...isolated, baseSessionId: 'upstream' }),
    ).not.toThrow();
  });

  it.each([
    '',
    '-flag',
    '--upload-pack=touch /tmp/pwn',
    'main branch',
    'main\tbranch',
    'a..b',
    'main@{1}',
    'refs\\heads\\main',
    'main.',
    'main.lock',
    '/main',
    'x'.repeat(4097),
  ])('rejects the unsafe baseRef %j', (baseRef) => {
    const tool = new CreateSubSessionTool(makeConfig());
    expect(() => tool.build({ ...isolated, baseRef })).toThrow(
      /single Git ref or commit SHA/,
    );
  });

  it.each(['main', 'refs/heads/main', 'origin/main', 'v1.2.3', 'a'.repeat(40)])(
    'accepts the ref form %j',
    (baseRef) => {
      const tool = new CreateSubSessionTool(makeConfig());
      expect(() => tool.build({ ...isolated, baseRef })).not.toThrow();
    },
  );

  it('rejects a dependency list that is empty, oversized or malformed', () => {
    const tool = new CreateSubSessionTool(makeConfig());
    for (const dependsOnSessionIds of [
      [],
      ['ok', 'bad\nid'],
      ['ok', ''],
      ['ok', 'x'.repeat(257)],
    ]) {
      expect(() => tool.build({ ...isolated, dependsOnSessionIds })).toThrow(
        /non-empty array of at most 16 session ids/,
      );
    }
    // The schema shape and ceiling fire before the cross-parameter check.
    expect(() =>
      tool.build({
        ...isolated,
        dependsOnSessionIds: 'not-an-array' as unknown as string[],
      }),
    ).toThrow(/must be array/);
    expect(() =>
      tool.build({
        ...isolated,
        dependsOnSessionIds: Array.from({ length: 17 }, (_, i) => `s-${i}`),
      }),
    ).toThrow(/more than 16 items/);
  });

  it('counts baseSessionId against the dependency limit after deduplication', () => {
    const tool = new CreateSubSessionTool(makeConfig());
    const sixteen = Array.from({ length: 16 }, (_, i) => `s-${i}`);
    expect(() =>
      tool.build({
        ...isolated,
        dependsOnSessionIds: sixteen,
        baseSessionId: 'upstream',
      }),
    ).toThrow(/exceeds the 16-dependency limit/);
    // Already listed: the merge adds nothing, so the boundary is accepted.
    expect(() =>
      tool.build({
        ...isolated,
        dependsOnSessionIds: sixteen,
        baseSessionId: 's-0',
      }),
    ).not.toThrow();
  });

  it('forwards the stack parameters to the spawner and the classifier', async () => {
    const spawner = vi.fn(async () => ({ sessionId: 'child' }));
    const tool = new CreateSubSessionTool(makeConfig(spawner));
    const params = {
      ...isolated,
      baseSessionId: 'upstream',
      dependsOnSessionIds: ['upstream', 'other'],
    };
    expect(tool.toAutoClassifierInput(params)).toMatchObject({
      isolation: 'worktree',
      baseSessionId: 'upstream',
      dependsOnSessionIds: ['upstream', 'other'],
    });
    await tool.build(params).execute(new AbortController().signal);
    expect(spawner).toHaveBeenCalledWith({
      ...params,
      completion: 'first-turn',
    });
  });

  it('omits unset stack parameters from the spawn request', async () => {
    const spawner = vi.fn(async () => ({ sessionId: 'child' }));
    const tool = new CreateSubSessionTool(makeConfig(spawner));
    await tool.build(isolated).execute(new AbortController().signal);
    expect(spawner).toHaveBeenCalledWith({
      ...isolated,
      completion: 'first-turn',
    });
    expect(tool.toAutoClassifierInput(isolated)).not.toHaveProperty(
      'baseSessionId',
    );
  });
});
