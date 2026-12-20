// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { describe, expect, it, vi } from 'vitest';
import type { DaemonSessionShellTaskStatus } from '@qwen-code/sdk/daemon';
import type { UseShellDetailsValueOptions } from './shellDetailsContext';
import {
  flush,
  mockSessionActions,
  renderApp,
  testState,
} from './test/app-fixture';

const captured = vi.hoisted(() => ({
  onOpenShell: null as UseShellDetailsValueOptions['onOpenShell'] | null,
}));

vi.mock('./components/SessionDetailsHost', () => ({
  SessionDetailsHost: (props: {
    children?: React.ReactNode;
    onOpenShell?: UseShellDetailsValueOptions['onOpenShell'];
  }) => {
    captured.onOpenShell = props.onOpenShell ?? null;
    return <>{props.children}</>;
  },
}));

describe('App transcript shell-details opener identity', () => {
  it('pins the shell tab to the opener session instead of an ambient tab id', async () => {
    renderApp();
    await flush();
    const opener = captured.onOpenShell;
    expect(opener).toBeTypeOf('function');

    const task: DaemonSessionShellTaskStatus = {
      kind: 'shell',
      id: 'bg_watch',
      label: 'gh-pr-watch',
      description: 'Watch PR #20454 CI',
      command: 'node ~/.qwen/scripts/gh-pr-watch.mjs 20454',
      cwd: '/tmp/repo',
      status: 'running',
      startTime: 10_000,
      runtimeMs: 0,
    };

    await act(async () => {
      opener!(task, 'sess-42', mockSessionActions);
    });
    await flush();

    const tabs = testState.latestArtifactPanelProps?.tabs ?? [];
    const shellTab = tabs.find((tab) => tab.kind === 'shell');
    expect(shellTab?.id).toBe('shell:sess-42:bg_watch');
    expect(shellTab?.sessionId).toBe('sess-42');
    expect(shellTab?.sessionActions).toBe(mockSessionActions);
    expect(testState.latestArtifactPanelProps?.activeTabId).toBe(
      'shell:sess-42:bg_watch',
    );
  });
});
