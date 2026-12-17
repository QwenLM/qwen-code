/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import { renderHook } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import type { WebShellComposerTag } from '../customization';
import {
  useComposerContinuation,
  type ContinuationDraft,
} from './useComposerContinuation';

it('clears the suggested text only when the source reference is removed', () => {
  const reference: WebShellComposerTag = {
    id: '@session:source',
    kind: 'session',
    label: 'Source session',
  };
  const draft: ContinuationDraft = {
    sessionId: 'source',
    cwd: '/workspace',
    text: 'Continue the task',
    reference,
    files: [],
    prefilled: true,
  };
  const setTags = vi.fn();
  const getText = () => draft.text;
  const setText = vi.fn();
  const { rerender } = renderHook(
    ({ tags }) =>
      useComposerContinuation(draft, tags, setTags, getText, setText),
    { initialProps: { tags: [reference] } },
  );
  setText.mockClear();

  rerender({ tags: [{ ...reference }] });
  expect(setText).not.toHaveBeenCalled();

  rerender({ tags: [] });
  expect(setText).toHaveBeenCalledExactlyOnceWith('');
});
