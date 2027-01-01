/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { isGoalHumanInput } from './isHumanCommand.js';
import type { QueuedCommand } from './types.js';

describe('Goal 只接受真正用户 prompt 清零', () => {
  it.each([
    [{}, true],
    [{ origin: { kind: 'human' } }, true],
    [{ isMeta: true }, false],
    [{ shouldQuery: false }, false],
    [{ commandMode: 'bash' }, false],
    [{ commandMode: 'task-notification' }, false],
    [{ targetAgentId: 'child' }, false],
    [{ origin: { kind: 'task-notification' } }, false],
    [{ origin: { kind: 'peer', from: 'peer', transport: 'uds' } }, false],
    [{ bridgeOrigin: true }, false],
  ] as const)('%j → %s', (fields, expected) => {
    const command = {
      prompt: 'test',
      commandMode: 'prompt',
      ...fields,
    } as QueuedCommand;
    expect(isGoalHumanInput(command, command.origin)).toBe(expected);
  });
});
