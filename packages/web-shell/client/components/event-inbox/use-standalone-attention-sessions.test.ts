// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import { useStandaloneAttentionSessions } from './use-standalone-attention-sessions';

afterEach(cleanup);

const summary = (sessionId: string): DaemonSessionSummary =>
  ({ sessionId }) as DaemonSessionSummary;

it('reports standalone summaries and dedups unchanged re-reports', () => {
  const { result } = renderHook(() => useStandaloneAttentionSessions());
  expect(result.current.standaloneAttentionSessions).toEqual([]);
  const callback = result.current.handleStandaloneAttentionSessions;

  const first = [summary('a')];
  act(() => callback(first));
  expect(result.current.standaloneAttentionSessions).toBe(first);

  // An equal-but-new array must not replace the stored reference, or the
  // badge would recompute on every unrelated Recent-list re-render.
  act(() => callback([summary('a')]));
  expect(result.current.standaloneAttentionSessions).toBe(first);

  const second = [summary('a'), summary('b')];
  act(() => callback(second));
  expect(result.current.standaloneAttentionSessions).toBe(second);

  // Resetting to an empty set clears the feed.
  act(() => callback([]));
  expect(result.current.standaloneAttentionSessions).toEqual([]);

  // The callback identity stays stable so the Recent list's load effect is
  // not torn down and restarted by a changing prop.
  expect(result.current.handleStandaloneAttentionSessions).toBe(callback);
});
