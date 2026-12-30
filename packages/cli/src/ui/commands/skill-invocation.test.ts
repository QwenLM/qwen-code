/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { slashInvocationSentToModel } from './types.js';

describe('slashInvocationSentToModel', () => {
  const invocation = {
    displayText: '/probe sample',
    skillActivation: { trigger: 'manual' as const },
  };

  it('defers only a skill invocation paired with a prompt ID', () => {
    expect(slashInvocationSentToModel(true, invocation, 'p1')).toBe(false);
    expect(slashInvocationSentToModel(true, invocation, undefined)).toBe(true);
    expect(slashInvocationSentToModel(true, undefined, 'p1')).toBe(true);
    expect(slashInvocationSentToModel(true, undefined, undefined)).toBe(true);
    expect(slashInvocationSentToModel(false, invocation, 'p1')).toBe(false);
  });
});
