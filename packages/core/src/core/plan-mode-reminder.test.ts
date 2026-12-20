/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { describe, expect, it } from 'vitest';
import { runWithTeammateIdentity } from '../agents/team/identity.js';
import { ToolNames } from '../tools/tool-names.js';
import { getPlanModeReminderFor } from './prompts.js';

describe('plan reminder tool declarations', () => {
  const config = {
    isSessionWorkflowTodoContextActive: () => true,
    isTodoWriteEnabled: () => true,
    getPromptToolSnapshot: () => new Set([ToolNames.TODO_WRITE]),
  };

  it('requires a declared tool and an enabled workflow', () => {
    expect(getPlanModeReminderFor(config, false)).toContain('todo_write');
    expect(
      getPlanModeReminderFor(
        {
          ...config,
          getPromptToolSnapshot: () => new Set<string>(),
        },
        false,
      ),
    ).not.toContain('todo_write');
    expect(
      getPlanModeReminderFor(
        {
          ...config,
          isSessionWorkflowTodoContextActive: () => false,
        },
        false,
      ),
    ).not.toContain('todo_write');
  });

  it('excludes a plan-required teammate even with a declared tool', async () => {
    await runWithTeammateIdentity(
      {
        agentId: 'planner@demo',
        agentName: 'planner',
        teamName: 'demo',
        isTeamLead: false,
        planModeRequired: true,
      },
      async () => {
        expect(getPlanModeReminderFor(config, false)).not.toContain(
          'todo_write',
        );
      },
    );
  });
});
