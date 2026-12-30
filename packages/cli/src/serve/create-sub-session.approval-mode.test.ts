/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApprovalMode } from '@qwen-code/qwen-code-core/config/approval-mode.js';
import { SessionArchiveCoordinator } from './server/session-archive.js';
import {
  chunk,
  makeFakeBridge,
  turnComplete,
} from './__tests__/create-sub-session-fakes.js';

const { stderrLines, updateSessionOrganization } = vi.hoisted(() => ({
  stderrLines: [] as string[],
  updateSessionOrganization: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('@qwen-code/serve/support/utils/stdioHelpers.js', () => ({
  writeStderrLine: (line: string) => stderrLines.push(line),
}));
vi.mock('./session-organization-helpers.js', () => ({
  createSessionOrganizationService: () => ({ updateSessionOrganization }),
}));

const { createSubSessionLauncher } = await import('./create-sub-session.js');

describe('sub-session launcher approval mode', () => {
  const WS = '/tmp/ws';
  const WS_A = '/tmp/ws-a';
  const WS_B = '/tmp/ws-b';

  beforeEach(() => {
    stderrLines.length = 0;
    updateSessionOrganization.mockClear();
  });

  function twoWorkspaces(opts?: { callerMode?: string; childMode?: string }) {
    const archiveCoordinator = new SessionArchiveCoordinator();
    const a = makeFakeBridge({
      approvalModes: { caller: opts?.callerMode ?? 'default' },
    });
    const b = makeFakeBridge({
      defaultMode: opts?.childMode ?? 'yolo',
      events: (pid) => [chunk('from b'), turnComplete(pid)],
    });
    const launcherB = createSubSessionLauncher({
      getBridge: () => b.bridge,
      getArchiveCoordinator: () => archiveCoordinator,
      isTrusted: () => true,
      boundWorkspace: WS_B,
    });
    const launcherA = createSubSessionLauncher({
      getBridge: () => a.bridge,
      getArchiveCoordinator: () => archiveCoordinator,
      boundWorkspace: WS_A,
      isTrusted: () => true,
      resolveWorkspace: (selector) =>
        selector === WS_B
          ? {
              kind: 'found',
              launcher: launcherB,
              workspaceId: 'ws-b',
              workspaceCwd: WS_B,
              workspaceGeneration: 'generation-b',
              assertCurrent: () => {},
            }
          : {
              kind: 'refused',
              code: 'workspace_not_found',
              reason: `No registered workspace matches "${selector}".`,
            },
    });
    return { a, b, launcherA, launcherB };
  }

  it('forwards approvalMode into spawnOrAttach', async () => {
    const fake = makeFakeBridge();
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      boundWorkspace: WS,
    });

    await launcher.launch({
      prompt: 'do the thing',
      completion: 'sent',
      approvalMode: ApprovalMode.AUTO,
      callerSessionId: 'caller-1',
    });

    expect(fake.spawns[0]).toMatchObject({
      parentSessionId: 'caller-1',
      approvalMode: ApprovalMode.AUTO,
    });
  });

  it('forwards approvalMode into standalone createChildWithInitialPrompt', async () => {
    const fake = makeFakeBridge({
      callerSourceTypes: { 'caller-standalone': 'standalone' },
    });
    const createChildWithInitialPrompt = vi.fn(
      async (
        request: {
          sessionId: string;
          parentSessionId: string;
          promptId: string;
          modelServiceId?: string;
          approvalMode?: string;
        },
        prompt: string,
      ) => ({
        session: {
          sessionId: request.sessionId,
          workspaceCwd: WS,
          attached: false,
          sourceType: 'standalone',
          sourcePersisted: true,
          parentSessionPersisted: true,
          modelApplied: false,
        },
        projectlessOutputDirectory: `${WS}/conversation-${request.sessionId}`,
        workingDirectory: { state: 'ready' as const },
        initialPrompt: {
          promptId: request.promptId,
          lastEventId: 37,
          turn: new Promise<never>(() => {}),
        },
        prompt,
      }),
    );
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      getStandaloneSessionService: () => ({
        createChildWithInitialPrompt,
        resume: vi.fn(),
        continueSession: vi.fn(async (_sessionId, dispatch) =>
          dispatch({ bridge: fake.bridge } as never, 'caller-standalone'),
        ),
      }),
      boundWorkspace: WS,
    });

    await launcher.launch({
      prompt: 'standalone child task',
      completion: 'sent',
      approvalMode: ApprovalMode.AUTO,
      callerSessionId: 'caller-standalone',
    });

    expect(createChildWithInitialPrompt).toHaveBeenCalledWith(
      expect.objectContaining({
        parentSessionId: 'caller-standalone',
        approvalMode: ApprovalMode.AUTO,
        promptId: expect.any(String),
      }),
      'standalone child task',
    );
    expect(fake.spawns).toEqual([]);
  });

  it('does not forward the caller-resolved mode into another workspace', async () => {
    // The caller resolved `auto` for its OWN workspace (the implicit ACP
    // ask-permissions default elevated for an unattended child). Forwarding it
    // makes the target boot `auto` and report that straight back, so the join
    // compares `default` against `auto` and refuses a launch the caller could
    // otherwise make — for every ACP parent, which this PR makes the default
    // (R1-1).
    const { b, launcherA } = twoWorkspaces({
      callerMode: 'default',
      childMode: 'default',
    });
    const res = await launcherA.launch({
      prompt: 'p',
      completion: 'first-turn',
      approvalMode: ApprovalMode.AUTO,
      workspace: WS_B,
      workspaceGeneration: 'generation-b',
      callerSessionId: 'caller',
    });
    expect(res).toMatchObject({ sessionId: 'sub-1' });
    expect(b.spawns[0]).not.toHaveProperty('approvalMode');
    expect(b.modeChanges).toEqual([]);
    expect(b.prompts).toEqual([
      expect.objectContaining({ expectedApprovalMode: ApprovalMode.DEFAULT }),
    ]);
  });

  it('keeps a target pinning default when the caller resolved auto', async () => {
    // The mirror case: a permissive caller must not override the target
    // workspace's own pin. Forwarding the caller's `auto` makes both sides
    // equal, so the join returns early and the child runs elevated in a
    // workspace that pinned `default` (R1-1).
    const { b, launcherA } = twoWorkspaces({
      callerMode: 'auto',
      childMode: 'default',
    });
    await launcherA.launch({
      prompt: 'p',
      completion: 'first-turn',
      approvalMode: ApprovalMode.AUTO,
      workspace: WS_B,
      workspaceGeneration: 'generation-b',
      callerSessionId: 'caller',
    });
    expect(b.spawns[0]).not.toHaveProperty('approvalMode');
    expect(b.modeChanges).toEqual([]);
    expect(b.prompts).toEqual([
      expect.objectContaining({ expectedApprovalMode: ApprovalMode.DEFAULT }),
    ]);
  });
});
