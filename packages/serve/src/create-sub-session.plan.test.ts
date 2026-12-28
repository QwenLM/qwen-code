/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { ApprovalMode } from '@qwen-code/qwen-code-core/config/approval-mode.js';
import {
  makeFakeBridge,
  turnComplete,
} from './__tests__/create-sub-session-fakes.js';
import { createSubSessionLauncher } from './create-sub-session.js';

const cwd = '/tmp/ws/active-worktree';
const approved = {
  callerSessionId: 'parent',
  prompt: 'Implement the plan',
  completion: 'sent' as const,
  approvedPlan: { cwd, mode: ApprovalMode.AUTO_EDIT, assertCurrent() {} },
};

function setup(opts: Parameters<typeof makeFakeBridge>[0] = {}) {
  const fake = makeFakeBridge({
    defaultMode: 'auto-edit',
    parentSessionPersisted: true,
    sessionExecution: {
      'sub-1': { workspaceCwd: '/tmp/ws', effectiveCwd: cwd },
    },
    events: (id) => [turnComplete(id)],
    ...opts,
  });
  const launcher = createSubSessionLauncher({
    boundWorkspace: '/tmp/ws',
    getBridge: () => fake.bridge,
    notifySentCompletion: true,
  });
  return { fake, launcher };
}

describe('local plan implementation', () => {
  it('uses the approved directory and permission, waits for dispatch and never wakes the planner', async () => {
    const { fake, launcher } = setup();
    try {
      const { sessionId } = await launcher.launch(approved);
      expect(fake.spawns).toMatchObject([
        {
          workspaceCwd: '/tmp/ws',
          initialCwd: { path: cwd, allowedRoots: [cwd] },
          approvalMode: 'auto-edit',
          parentSessionId: 'parent',
          sessionScope: 'thread',
          startupConfig: {
            modelServiceId: 'parent(openai)',
            reasoningEffort: 'high',
          },
        },
      ]);
      expect(fake.prompts).toMatchObject([
        { sessionId, expectedApprovalMode: 'auto-edit', text: approved.prompt },
      ]);
      await vi.waitFor(() =>
        expect(launcher.listOutgoing('parent')[0]?.status).toBe('completed'),
      );
      expect(fake.notifications).toEqual([]);
    } finally {
      launcher.stop();
    }
  });

  it.each([
    { defaultMode: 'yolo' },
    { parentSessionPersisted: false },
    { sessionExecution: {} },
  ])(
    'refuses mismatched launch state %j before writing any prompt',
    async (opts) => {
      const { fake, launcher } = setup(opts);
      try {
        await expect(launcher.launch(approved)).rejects.toThrow();
        expect(fake.prompts).toEqual([]);
        expect(fake.notifications).toEqual([]);
      } finally {
        launcher.stop();
      }
    },
  );

  it('rechecks the parent on the final write and propagates a refused dispatch', async () => {
    let cancelled = false;
    const { fake, launcher } = setup({
      beforePromptDispatch: () => {
        cancelled = true;
      },
    });
    try {
      await expect(
        launcher.launch({
          ...approved,
          approvedPlan: {
            ...approved.approvedPlan,
            assertCurrent() {
              if (cancelled) throw new Error('cancelled');
            },
          },
        }),
      ).rejects.toThrow('cancelled');
      expect(fake.prompts).toEqual([]);
    } finally {
      launcher.stop();
    }
  });
});
