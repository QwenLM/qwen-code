/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockSwarmStore = vi.hoisted(() => ({ readSwarmSnapshot: vi.fn() }));
const mockSwarmActivation = vi.hoisted(() => ({
  activate: vi.fn(),
  deactivate: vi.fn(),
}));

vi.mock('@qwen-code/qwen-code-core/agents/swarm/swarm-store.js', () => ({
  readSwarmSnapshot: mockSwarmStore.readSwarmSnapshot,
}));
vi.mock('@qwen-code/qwen-code-core/tools/swarm-activation.js', () => ({
  SwarmActivation: mockSwarmActivation,
}));

import { parseSwarmCommand, swarmCommand } from './swarm-command.js';
import type { CommandContext } from './types.js';

function makeContext(
  overrides: {
    swarmEnabled?: boolean;
    liveSetting?: boolean;
    executionMode?: 'interactive' | 'non_interactive' | 'acp';
    manager?: Record<string, unknown> | null;
    skill?: { name: string; body: string; filePath: string } | null;
  } = {},
): CommandContext {
  let enabled = overrides.swarmEnabled ?? true;
  const config = {
    isSwarmEnabled: vi.fn(() => enabled),
    setSwarmEnabled: vi.fn((next: boolean) => {
      enabled = next;
    }),
    getSessionId: vi.fn(() => 'sess-1'),
    getSwarmManager: vi.fn(() => overrides.manager ?? null),
    getSkillManager: vi.fn(() => ({
      loadSkill: vi.fn(async () => overrides.skill ?? null),
    })),
  };
  const settings =
    overrides.liveSetting !== undefined
      ? {
          reloadScopesFromDiskAtomically: vi.fn(() => true),
          merged: { experimental: { swarm: overrides.liveSetting } },
        }
      : {};
  return {
    executionMode: overrides.executionMode ?? 'interactive',
    services: {
      config: config as unknown as CommandContext['services']['config'],
      settings: settings as unknown as CommandContext['services']['settings'],
      logger: null,
    },
    ui: {} as CommandContext['ui'],
    session: {} as CommandContext['session'],
  };
}

describe('swarmCommand', () => {
  beforeEach(() => vi.clearAllMocks());

  it('parses subcommands and rejects when experimental.swarm is disabled', async () => {
    expect(swarmCommand.supportedModes).toContain('acp');
    expect(parseSwarmCommand('')).toEqual({ kind: 'help' });
    expect(parseSwarmCommand('status')).toEqual({ kind: 'status' });
    expect(parseSwarmCommand('/swarm board')).toEqual({ kind: 'board' });
    expect(parseSwarmCommand('stop')).toEqual({ kind: 'stop' });
    expect(parseSwarmCommand('Fix flaky CI')).toEqual({
      kind: 'start',
      goal: 'Fix flaky CI',
    });

    const res = await swarmCommand.action!(
      makeContext({ swarmEnabled: false }),
      'investigate perf',
    );
    expect(res).toMatchObject({ type: 'message', messageType: 'error' });
    expect((res as { content: string }).content).toContain(
      'experimental.swarm',
    );
    expect(mockSwarmActivation.activate).not.toHaveBeenCalled();

    // Toggling experimental.swarm on in settings takes effect in the current session without restart.
    mockSwarmActivation.activate.mockResolvedValueOnce({
      activated: true,
      manager: {},
      toolsRegistered: ['swarm'],
    });
    const liveCtx = makeContext({ swarmEnabled: false, liveSetting: true });
    const liveRes = await swarmCommand.action!(liveCtx, 'hot enable');
    expect(liveRes).toMatchObject({ type: 'submit_prompt' });
    expect(mockSwarmActivation.activate).toHaveBeenCalledTimes(1);
  });

  it('handles start, status, board, and stop subcommands', async () => {
    mockSwarmActivation.activate.mockResolvedValue({
      activated: true,
      manager: {},
      toolsRegistered: [
        'swarm',
        'swarm_plan',
        'post_message',
        'read_board',
        'swarm_wait',
      ],
    });
    const startCtx = makeContext({
      skill: {
        name: 'swarm',
        body: '# Swarm Coordinator\nDecompose cleanly.',
        filePath: '/repo/packages/core/src/skills/bundled/swarm/SKILL.md',
      },
    });
    const startRes = await swarmCommand.action!(startCtx, 'Audit memory leaks');
    expect(mockSwarmActivation.activate).toHaveBeenCalledWith(
      startCtx.services.config,
      { title: 'Audit memory leaks', refreshClient: true },
    );
    expect(startRes).toMatchObject({ type: 'submit_prompt' });
    const startText = JSON.stringify(
      (startRes as { content: unknown }).content,
    );
    expect(startText).toContain('Swarm Coordinator');
    expect(startText).toContain('Audit memory leaks');

    const liveRes = await swarmCommand.action!(
      makeContext({
        manager: {
          status: vi.fn(async () => ({
            swarmId: 'sw-1',
            title: 'Perf audit',
            head: 5,
            members: [
              {
                name: 'coordinator',
                role: 'coordinator',
                state: 'waiting',
                workspaceMode: 'inherit',
                awaitingApproval: false,
                postsCount: 2,
                unread: 0,
              },
              {
                name: 'worker-1',
                role: 'worker',
                state: 'working',
                model: 'qwen3-coder',
                workspaceMode: 'share',
                awaitingApproval: true,
                postsCount: 3,
                unread: 1,
              },
            ],
          })),
        },
      }),
      'status',
    );
    expect(liveRes).toMatchObject({ type: 'message', messageType: 'info' });
    const content = (liveRes as { content: string }).content;
    expect(content).toContain('Perf audit');
    expect(content).toContain('head #5');
    expect(content).toContain('awaiting approval');

    mockSwarmStore.readSwarmSnapshot.mockResolvedValueOnce({
      state: 'not_found',
      unchanged: false,
      swarm: null,
    });
    expect(
      (
        (await swarmCommand.action!(makeContext(), 'status')) as {
          content: string;
        }
      ).content,
    ).toContain('No active Swarm');

    expect(
      await swarmCommand.action!(
        makeContext({ executionMode: 'interactive' }),
        'board',
      ),
    ).toEqual({ type: 'dialog', dialog: 'swarm_board' });
    expect(
      await swarmCommand.action!(
        makeContext({ executionMode: 'acp' }),
        'board',
      ),
    ).toMatchObject({ type: 'message', messageType: 'info' });

    mockSwarmActivation.deactivate.mockResolvedValueOnce(true);
    const stopRes = await swarmCommand.action!(makeContext(), 'stop');
    expect(mockSwarmActivation.deactivate).toHaveBeenCalledTimes(1);
    expect((stopRes as { content: string }).content).toContain('Swarm stopped');
  });

  it('keeps stop and status reachable after experimental.swarm is turned off mid-session', async () => {
    mockSwarmActivation.deactivate.mockResolvedValueOnce(true);
    const stopRes = await swarmCommand.action!(
      makeContext({ swarmEnabled: false }),
      'stop',
    );
    expect(mockSwarmActivation.deactivate).toHaveBeenCalledTimes(1);
    expect((stopRes as { content: string }).content).toContain('Swarm stopped');

    const statusRes = (await swarmCommand.action!(
      makeContext({
        swarmEnabled: false,
        manager: {
          status: vi.fn(async () => ({
            swarmId: 'sw-1',
            title: 'Perf audit',
            head: 3,
            members: [],
          })),
        },
      }),
      'status',
    )) as { content: string };
    expect(statusRes.content).toContain('Perf audit');
  });
});
