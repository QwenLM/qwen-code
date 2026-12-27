/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  handleSessionSupportedCommands,
  type SessionSupportedCommandsHost,
} from './session-supported-commands.js';

const ID = '11111111-1111-4111-8111-11111111111a';

describe('handleSessionSupportedCommands', () => {
  it('returns cached ACP availableCommands and session skills', async () => {
    const host: SessionSupportedCommandsHost = {
      isLive: (id) => id === ID,
      getCachedCommands: () => [
        { name: 'rewind', description: 'Rewind', input: { hint: '<id>' } },
        { name: 'review', description: 'Run review' },
      ],
      getSkills: () => [{ name: 'review', description: 'Run review' }],
    };

    expect(
      await handleSessionSupportedCommands(
        { sessionId: ID.toUpperCase() },
        host,
      ),
    ).toEqual({
      v: 1,
      sessionId: ID,
      availableCommands: [
        { name: 'rewind', description: 'Rewind', input: { hint: '<id>' } },
        { name: 'review', description: 'Run review' },
      ],
      availableSkills: ['review'],
      workflowsEnabled: false,
      workflowToolFeatures: {
        sourceRef: false,
        agentStepId: false,
        workflowStepId: false,
        runSavedArgs: false,
        runScript: false,
        nameOnly: false,
        retryHistorical: false,
      },
      savedWorkflows: [],
    });
  });

  it('builds fallback commands when available_commands_update has not arrived yet', async () => {
    const host: SessionSupportedCommandsHost = {
      isLive: (id) => id === ID,
      getCachedCommands: () => undefined,
      getSkills: () => [
        { name: 'commit', description: 'Create a commit' },
        { name: 'rename', description: 'Duplicate builtin ignored' },
      ],
    };

    const res = await handleSessionSupportedCommands({ sessionId: ID }, host);
    expect(res['availableCommands']).toEqual([
      {
        name: 'rewind',
        description:
          'Rewind conversation and checkpointed files to before a user message by id',
        input: { hint: '<message-id>' },
      },
      {
        name: 'rename',
        description: 'Rename the current session',
        input: { hint: '<title>' },
      },
      {
        name: 'goal',
        description: 'Manage the current session goal',
      },
      { name: 'commit', description: 'Create a commit' },
    ]);
    expect(res['availableSkills']).toEqual(['commit', 'rename']);
  });

  it('includes workflowsEnabled and savedWorkflows when provided by getWorkflowCatalog', async () => {
    const host: SessionSupportedCommandsHost = {
      isLive: (id) => id === ID,
      getCachedCommands: () => [],
      getSkills: () => [],
      getWorkflowCatalog: async () => ({
        workflowsEnabled: true,
        savedWorkflows: [{ name: 'deploy-check', source: 'project' }],
      }),
    };

    const res = await handleSessionSupportedCommands({ sessionId: ID }, host);
    expect(res['workflowsEnabled']).toBe(true);
    expect(res['savedWorkflows']).toEqual([
      { name: 'deploy-check', source: 'project' },
    ]);
  });

  it('rejects missing or unknown sessionId', async () => {
    const host: SessionSupportedCommandsHost = {
      isLive: () => false,
      getCachedCommands: () => undefined,
      getSkills: () => [],
    };
    await expect(
      handleSessionSupportedCommands({}, host),
    ).rejects.toMatchObject({
      code: -32602,
    });
    await expect(
      handleSessionSupportedCommands({ sessionId: ID }, host),
    ).rejects.toMatchObject({ code: -32602 });
  });
});
