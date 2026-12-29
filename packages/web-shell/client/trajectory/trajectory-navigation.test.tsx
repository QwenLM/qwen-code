// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { afterEach, expect, it } from 'vitest';
import { createRoot } from 'react-dom/client';
import { useTrajectoryNavigation } from './trajectory-navigation';
import type { TrajectoryPageLoader } from './useTrajectoryWindow';

const mounted: Array<{ unmount: () => void }> = [];
afterEach(() => {
  for (const entry of mounted.splice(0)) entry.unmount();
});

it('keeps the jump callback stable when session inputs have not changed', async () => {
  const loader: TrajectoryPageLoader = async () => ({
    events: [],
    hasMore: false,
  });
  const onOpenTrajectory = () => {};
  const messages = () => [];
  const transcript = () => null;
  const currentSessionId = () => 'session';
  let previous: unknown;
  let next: unknown;
  const host = document.createElement('div');
  const root = createRoot(host);
  mounted.push({ unmount: () => act(() => root.unmount()) });
  function Probe() {
    const navigation = useTrajectoryNavigation({
      sessionId: 'session',
      loader,
      open: true,
      activeTabId: 'trajectory:session',
      currentSessionId,
      messages,
      transcript,
      floating: false,
      onClosePanel: () => {},
      onRestoreLayout: () => {},
      onOpenTrajectory,
    });
    previous = next;
    next = navigation.openFromChat;
    return null;
  }
  await act(async () => root.render(<Probe />));
  await act(async () => root.render(<Probe />));
  expect(next).toBe(previous);
});
