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

it('dedups unchanged re-reports and keeps callback identities stable', () => {
  const { result } = renderHook(() => useStandaloneAttentionSessions());
  expect(result.current.sessions).toEqual([]);
  const recentCb = result.current.onRecent;
  const standaloneCb = result.current.onStandalone;

  const first = [summary('a')];
  act(() => recentCb(first));
  expect(result.current.sessions).toBe(first);

  act(() => recentCb([summary('a')]));
  expect(result.current.sessions).toBe(first);

  const second = [summary('a'), summary('b')];
  act(() => standaloneCb(second));
  expect(result.current.sessions).toBe(second);

  expect(result.current.onRecent).toBe(recentCb);
  expect(result.current.onStandalone).toBe(standaloneCb);
});

it('falls back to the remaining active source when one resets or unmounts, and clears when both are null', () => {
  const { result } = renderHook(() => useStandaloneAttentionSessions());
  const fromStandalone = [summary('s1')];
  const fromRecent = [summary('s1'), summary('s2')];

  act(() => result.current.onStandalone(fromStandalone));
  expect(result.current.sessions).toBe(fromStandalone);

  act(() => result.current.onRecent(fromRecent));
  expect(result.current.sessions).toBe(fromRecent);

  // Recent resets/unmounts -> falls back to StandaloneRecents instead of flickering to [].
  act(() => result.current.onRecent(null));
  expect(result.current.sessions).toBe(fromStandalone);

  // StandaloneRecents unmounts too -> clears to [].
  act(() => result.current.onStandalone(null));
  expect(result.current.sessions).toEqual([]);
});
