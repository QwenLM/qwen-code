/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { createEarlyPromptCommit } from './early-prompt-commit';

function createCommit(text: string, commit = vi.fn()) {
  return createEarlyPromptCommit({
    startedWithoutSession: true,
    deferred: false,
    commit,
    text,
    getText: () => text,
    getInputAnnotations: () => undefined,
    getEditor: () => null,
    owner: { sessionId: undefined, sourceVersion: 1 },
    getCurrentSessionId: () => undefined,
    getCurrentSourceVersion: () => 1,
    getAllocatedSessionId: () => 'allocated',
  });
}

describe('createEarlyPromptCommit', () => {
  it('commits prose when starting without a session', () => {
    const commit = vi.fn();
    expect(createCommit('hello', commit).committed).toBe(true);
    expect(commit).toHaveBeenCalledTimes(1);
  });

  it.each(['/help', '!pwd', '！pwd', ' ！pwd', '！git\nstatus'])(
    'defers the early commit for command %j',
    (text) => {
      const commit = vi.fn();
      expect(createCommit(text, commit).committed).toBe(false);
      expect(commit).not.toHaveBeenCalled();
    },
  );
});
