/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { createEarlyPromptCommit } from './early-prompt-commit';

function createCommit(
  text: string,
  commit = vi.fn(),
  overrides: Partial<Parameters<typeof createEarlyPromptCommit>[0]> = {},
) {
  return createEarlyPromptCommit({
    startedWithoutSession: true,
    deferred: false,
    commit,
    shellCommandEnabled: true,
    text,
    getText: () => text,
    getInputAnnotations: () => undefined,
    getEditor: () => null,
    owner: { sessionId: undefined, sourceVersion: 1 },
    getCurrentSessionId: () => undefined,
    getCurrentSourceVersion: () => 1,
    getAllocatedSessionId: () => 'allocated',
    ...overrides,
  });
}

describe('createEarlyPromptCommit', () => {
  it('commits prose when starting without a session', () => {
    const commit = vi.fn();
    expect(createCommit('hello', commit).committed).toBe(true);
    expect(commit).toHaveBeenCalledTimes(1);
  });

  it.each(['/help', '!pwd', '！pwd', ' ！pwd'])(
    'defers the early commit for command %j',
    (text) => {
      const commit = vi.fn();
      expect(createCommit(text, commit).committed).toBe(false);
      expect(commit).not.toHaveBeenCalled();
    },
  );

  it('treats full-width bang prose as prose for early commit', () => {
    const multiline = vi.fn();
    expect(createCommit('！quoted\nsecond line', multiline).committed).toBe(
      true,
    );
    expect(multiline).toHaveBeenCalledTimes(1);
    const disabled = vi.fn();
    expect(
      createCommit('！pwd', disabled, { shellCommandEnabled: false }).committed,
    ).toBe(true);
    expect(disabled).toHaveBeenCalledTimes(1);
    const shellMode = vi.fn();
    expect(
      createCommit('！git\nstatus', shellMode, { shellMode: true }).committed,
    ).toBe(false);
    expect(shellMode).not.toHaveBeenCalled();
  });
});
