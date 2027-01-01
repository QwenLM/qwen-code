// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { ManagedSessionProgress } from './ManagedSessionProgress';
import type {
  ManagedAgentSessionEvent,
  ManagedAgentSessionSummary,
} from './managed-agent-provider';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
it('times the current mount wait separately from the turn', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(20000);
  const host = document.createElement('div');
  const root = createRoot(host);
  const summary = {
    sessionId: 's',
    activeTurnId: 't',
    phase: 'agent_running',
    admittedAt: 1000,
  } as ManagedAgentSessionSummary;
  const wait: ManagedAgentSessionEvent = {
    id: 1,
    sessionId: 's',
    turnId: 't',
    type: 'workspace_wait',
    at: 17000,
    data: {},
  };
  const show = async (events: ManagedAgentSessionEvent[]) =>
    act(async () => {
      root.render(
        <I18nProvider language="zh-CN">
          <ManagedSessionProgress
            summary={summary}
            events={events}
            loading={false}
            submitting={false}
          />
        </I18nProvider>,
      );
    });
  try {
    await show([wait]);
    expect(host.textContent).toContain('已等待 3 秒');
    await show([
      wait,
      {
        ...wait,
        id: 2,
        at: 18000,
        turnId: 'other',
        type: 'workspace_wait_ended',
      },
      { ...wait, id: 3, at: 19000 },
      { ...wait, id: 4, at: 19500, turnId: 'other' },
    ]);
    expect(host.textContent).toContain('已等待 3 秒');
    await show([
      wait,
      { ...wait, id: 2, type: 'workspace_wait_ended' },
      { ...wait, id: 3, at: 19000 },
    ]);
    expect(host.textContent).toContain('已等待 1 秒');
    await show([{ ...wait, sessionId: 'other' }]);
    expect(host.textContent).not.toContain('已等待');
    await show([{ ...wait, assembledFromItem: true }]);
    expect(host.textContent).toContain('工作区正忙');
    expect(host.textContent).toContain('已用时 19 秒');
    await show([{ ...wait, at: 0 }]);
    expect(host.textContent).toContain('已用时 19 秒');
    await show([wait, { ...wait, id: 2, type: 'workspace_wait_ended' }]);
    expect(host.textContent).toContain('已用时 19 秒');
  } finally {
    act(() => root.unmount());
    vi.useRealTimers();
  }
});
