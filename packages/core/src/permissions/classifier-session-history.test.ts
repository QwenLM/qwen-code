/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { runWithAgentContext } from '../agents/runtime/agent-context.js';
import { callIdInSessionHistory } from './classifier-session-history.js';

describe('callIdInSessionHistory', () => {
  it('keeps the ID of a call the session chat issued', () => {
    expect(callIdInSessionHistory('call-1')).toBe('call-1');
  });

  it('drops the ID of a call issued inside an agent frame', async () => {
    const inAgent = await runWithAgentContext('agent-1', async () =>
      callIdInSessionHistory('call-1'),
    );

    expect(inAgent).toBeUndefined();
  });
});
