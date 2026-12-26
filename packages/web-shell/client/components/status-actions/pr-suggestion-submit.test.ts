/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type { EditorHandle } from '../../hooks/useComposerCore';
import { createPrSubmit } from './pr-suggestion-submit';

type ChipEditor = Pick<EditorHandle, 'selectFollowupChip'>;

function setup(select: (prompt: string, commit: () => void) => boolean) {
  const deferredRef = { current: false };
  const editorRef: { current: ChipEditor | null } = {
    current: {
      selectFollowupChip: vi.fn(select),
    },
  };
  const submit = createPrSubmit(deferredRef, editorRef);
  return { deferredRef, editorRef, submit };
}

describe('createPrSubmit', () => {
  it('returns true when the composer accepts the prompt and commits', () => {
    const commit = vi.fn();
    const { submit, editorRef } = setup((prompt, onCommit) => {
      expect(prompt).toBe('fix');
      onCommit();
      return true;
    });
    expect(submit('fix', commit)).toBe(true);
    expect(editorRef.current?.selectFollowupChip).toHaveBeenCalledWith(
      'fix',
      commit,
    );
    expect(commit).toHaveBeenCalledTimes(1);
  });

  it("returns 'deferred' when admission is deferred and the commit later fires", () => {
    const deferredRef = { current: false };
    const editorRef: { current: ChipEditor | null } = {
      current: {
        selectFollowupChip: vi.fn(() => {
          deferredRef.current = true;
          return false;
        }),
      },
    };
    const submit = createPrSubmit(deferredRef, editorRef);
    const commit = vi.fn();
    expect(submit('fix', commit)).toBe('deferred');
    expect(commit).not.toHaveBeenCalled();
    expect(deferredRef.current).toBe(true);
  });

  it('returns false on rejection and clears a stale deferred marker', () => {
    const { submit, deferredRef, commit } = setup(() => false);
    deferredRef.current = true;
    expect(submit('fix', commit)).toBe(false);
    expect(deferredRef.current).toBe(false);
  });

  it('returns false when the editor is unavailable', () => {
    const deferredRef = { current: false };
    const submit = createPrSubmit<ChipEditor>(deferredRef, { current: null });
    expect(submit('fix', vi.fn())).toBe(false);
  });
});
