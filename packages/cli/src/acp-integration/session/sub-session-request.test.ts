/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { SubSessionSpawnRequest } from '@qwen-code/qwen-code-core/config/config.js';
import { subSessionCreateParams } from './sub-session-request.js';

const base: SubSessionSpawnRequest = { prompt: 'edit', completion: 'sent' };

describe('subSessionCreateParams', () => {
  it('passes a plan approval without a client-selected mode or model', () => {
    const approved = { ...base, planApprovalId: 'req' };
    expect(subSessionCreateParams(approved)).toEqual(approved);
  });

  it('forwards the request for a completion notice', () => {
    const asked = { ...base, notifyOnCompletion: true } as const;
    expect(subSessionCreateParams(asked)).toEqual(asked);
  });

  it('omits the stack parameters when unset', () => {
    expect(subSessionCreateParams(base)).toEqual({
      prompt: 'edit',
      completion: 'sent',
    });
  });

  it('forwards baseSessionId and the dependency list', () => {
    expect(
      subSessionCreateParams({
        ...base,
        isolation: 'worktree',
        baseSessionId: 'upstream',
        dependsOnSessionIds: ['upstream', 'sibling'],
      }),
    ).toEqual({
      prompt: 'edit',
      completion: 'sent',
      isolation: 'worktree',
      baseSessionId: 'upstream',
      dependsOnSessionIds: ['upstream', 'sibling'],
    });
  });

  it('forwards reasoningEffort with the model', () => {
    expect(
      subSessionCreateParams({
        ...base,
        model: 'm1',
        reasoningEffort: 'low',
      }),
    ).toEqual({
      prompt: 'edit',
      completion: 'sent',
      model: 'm1',
      reasoningEffort: 'low',
    });
  });

  it('forwards baseRef without a dependency list', () => {
    expect(
      subSessionCreateParams({
        ...base,
        isolation: 'worktree',
        baseRef: 'main',
      }),
    ).toEqual({
      prompt: 'edit',
      completion: 'sent',
      isolation: 'worktree',
      baseRef: 'main',
    });
  });
});
