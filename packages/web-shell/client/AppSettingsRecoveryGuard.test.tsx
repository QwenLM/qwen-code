// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { describe, expect, it } from 'vitest';
import { act } from 'react';
import {
  flush,
  mockConnection,
  mockSessionActions,
  renderApp,
  testState,
} from './test/app-fixture';
describe('App standalone recovery with the settings leave guard', () => {
  it('resets the recovery check when the settings discard guard cancels loading', async () => {
    mockConnection.sessionContext = { kind: 'standalone' };
    mockConnection.workspaceCwd = '';
    mockConnection.standaloneSession = {
      creationRecovery: { state: 'creating', sessionId: 'session-1' },
    };
    const { container } = renderApp();
    await flush();
    const click = (selector: string) =>
      container.querySelector<HTMLButtonElement>(selector)?.click();
    await act(async () => click('[data-testid="open-sidebar-settings"]'));
    let cancelGuard: (() => void) | undefined;
    act(() =>
      testState.latestSettingsRegisterCloseGuard?.((_action, onCancel) => {
        cancelGuard = onCancel;
      }),
    );
    const recovery = '[data-testid="standalone-creation-recovery"] button';
    await act(async () => click(recovery));
    await flush();
    const disabled = () =>
      container.querySelector<HTMLButtonElement>(recovery)?.disabled;
    expect(disabled()).toBe(true);
    expect(mockSessionActions.loadSession).not.toHaveBeenCalled();
    expect(cancelGuard).toBeDefined();
    await act(async () => cancelGuard?.());
    await flush();
    expect(disabled()).toBe(false);
    expect(mockSessionActions.loadSession).not.toHaveBeenCalled();
  });
});
