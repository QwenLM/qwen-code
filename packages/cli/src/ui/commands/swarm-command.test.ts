/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockSwarmStore = vi.hoisted(() => ({
  readSwarmSnapshot: vi.fn(),
}));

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
    executionMode?: 'interactive' | 'non_interactive' | 'acp';
    manager?: Record<string, unknown> | null;
    skill?: { name: string; body: string; filePath: string } | null;
  } = {},
): CommandContext {
  const config = {
    isSwarmEnabled: vi.fn(() => overrides.swarmEnabled ?? true),
    getSessionId: vi.fn(() => 'sess-1'),
    getSwarmManager: vi.fn(() => overrides.manager ?? null),
    getSkillManager: vi.fn(() => ({
      loadSkill: vi.fn(async () => overrides.skill ?? null),
    })),
  };
  return {
    executionMode: overrides.executionMode ?? 'interactive',
    services: {
      config: config as unknown as CommandContext['services']['config'],
      settings: {} as CommandContext['services']['settings'],
      logger: null,
    },
    ui: {} as CommandContext['ui'],
    session: {} as CommandContext['session'],
  };
}

describe('parseSwarmCommand', () => {
  it('parses subcommands and goals accurately', () => {
    expect(parseSwarmCommand('')).toEqual({ kind: 'help' });
    expect(parseSwarmCommand('status')).toEqual({ kind: 'status' });
    expect(parseSwarmCommand('/swarm board')).toEqual({ kind: 'board' });
    expect(parseSwarmCommand('stop')).toEqual({ kind: 'stop' });
    expect(parseSwarmCommand('Fix flaky CI across core and cli')).toEqual({
      kind: 'start',
      goal: 'Fix flaky CI across core and cli',
    });
  });
});

describe('swarmCommand', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('rejects when experimental.swarm is disabled', async () => {
    const ctx = makeContext({ swarmEnabled: false });
    const res = await swarmCommand.action!(ctx, 'investigate perf');
    expect(res).toMatchObject({
      type: 'message',
      messageType: 'error',
    });
    expect((res as { content: string }).content).toContain(
      'experimental.swarm',
    );
    expect(mockSwarmActivation.activate).not.toHaveBeenCalled();
  });

  it('/swarm <goal> activates Swarm, refreshes tools, and injects bundled skill + goal', async () => {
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
    const ctx = makeContext({
      skill: {
        name: 'swarm',
        body: '# Swarm Coordinator\nDecompose cleanly.',
        filePath: '/repo/packages/core/src/skills/bundled/swarm/SKILL.md',
      },
    });

    const res = await swarmCommand.action!(ctx, 'Audit memory leaks');
    expect(mockSwarmActivation.activate).toHaveBeenCalledWith(
      ctx.services.config,
      {
        title: 'Audit memory leaks',
        refreshClient: true,
      },
    );
    expect(res).toMatchObject({ type: 'submit_prompt' });
    const text = JSON.stringify((res as { content: unknown }).content);
    expect(text).toContain('Swarm Coordinator');
    expect(text).toContain('Audit memory leaks');
  });

  it('/swarm status prints live roster or falls back to persisted snapshot', async () => {
    const liveCtx = makeContext({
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
    });
    const liveRes = await swarmCommand.action!(liveCtx, 'status');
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
    const emptyRes = await swarmCommand.action!(makeContext(), 'status');
    expect((emptyRes as { content: string }).content).toContain(
      'No active Swarm',
    );
  });

  it('/swarm board opens dialog in interactive mode and informs in ACP/non-interactive', async () => {
    const interactiveRes = await swarmCommand.action!(
      makeContext({ executionMode: 'interactive' }),
      'board',
    );
    expect(interactiveRes).toEqual({ type: 'dialog', dialog: 'swarm_board' });

    const acpRes = await swarmCommand.action!(
      makeContext({ executionMode: 'acp' }),
      'board',
    );
    expect(acpRes).toMatchObject({ type: 'message', messageType: 'info' });
  });

  it('/swarm stop calls SwarmActivation.deactivate cleanly', async () => {
    mockSwarmActivation.deactivate.mockResolvedValueOnce(true);
    const res = await swarmCommand.action!(makeContext(), 'stop');
    expect(mockSwarmActivation.deactivate).toHaveBeenCalledTimes(1);
    expect((res as { content: string }).content).toContain('Swarm stopped');
  });
});
