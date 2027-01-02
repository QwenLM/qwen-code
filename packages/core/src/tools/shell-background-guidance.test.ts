/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { Config } from '../config/config.js';
import { runWithAgentContext } from '../agents/runtime/agent-context.js';
import { goalTurnContext } from '../goals/goal-turn-context.js';
import type { GoalTurnPermit } from '../goals/goal-protocol.js';
import { runningMonitorGuidance } from './shell-background-guidance.js';

const guidance = (waitsForExit: boolean, jsonSchema?: object) =>
  runningMonitorGuidance(
    {
      getBackgroundShellRegistry: () => ({ waitsForExit }),
      getJsonSchema: () => jsonSchema,
    } as unknown as Config,
    'mon_1',
  );

describe('runningMonitorGuidance', () => {
  it('points to the task list in a session', () => {
    expect(guidance(false)).toContain('/tasks');
    expect(guidance(false)).not.toContain('This run');
  });

  it('says how a one-shot run waits for a monitor', () => {
    const text = guidance(true);
    expect(text).toContain('To wait for events, end your turn');
    expect(text).toContain('up to 10 minutes');
    expect(text).toContain("task_stop({ task_id: 'mon_1' })");
    expect(text).not.toContain('/tasks');
  });

  it('says that structured output stops a monitor', () => {
    const text = guidance(true, {});
    expect(text).toContain('To wait for events, end your turn');
    expect(text).toContain('`structured_output` call ends the run');
    expect(text).not.toContain('10 minutes');
  });

  it('does not tell a Goal turn to end', () => {
    goalTurnContext.run({} as GoalTurnPermit, () => {
      const text = guidance(true, {});
      expect(text).toContain('with the results of your next tools');
      expect(text).not.toMatch(/end your turn|structured_output/);
    });
  });

  it('leaves out the end of the run for a subagent', async () => {
    await runWithAgentContext('agent-1', async () =>
      expect(guidance(true)).toBe(''),
    );
  });
});
