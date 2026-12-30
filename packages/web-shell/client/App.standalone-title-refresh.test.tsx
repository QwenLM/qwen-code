// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SESSION_CATALOG_TRAILING_REFRESH_MS } from './session-catalog/session-catalog-store';
import {
  flush,
  mockConnection,
  mockWorkspace,
  renderApp,
  testState,
} from './test/app-fixture';

describe('App standalone turn-complete title refresh', () => {
  afterEach(() => {
    vi.useRealTimers();
    Object.defineProperty(document, 'hidden', {
      configurable: true,
      get: () => false,
    });
  });

  function setupStandaloneSession(sessionId: string, displayName?: string) {
    mockWorkspace.capabilities = {
      ...mockWorkspace.capabilities,
      features: ['standalone_sessions_v1'],
    } as typeof mockWorkspace.capabilities;
    mockConnection.capabilities = mockWorkspace.capabilities;
    mockConnection.sessionId = sessionId;
    mockConnection.workspaceCwd = undefined as unknown as string;
    mockConnection.sessionContext = { kind: 'standalone' };
    mockConnection.displayName = displayName;
    testState.streamingState = 'streaming';
    mockWorkspace.client.getStandaloneSession.mockResolvedValue({
      sessionId,
      displayName: displayName ?? '',
      sourceType: 'standalone',
    });
  }

  it('refreshes the standalone title on turn completion when no title is known', async () => {
    const sessionId = 'standalone-turn-immediate';
    setupStandaloneSession(sessionId, undefined);

    const onSessionInfoChange = vi.fn();
    const { rerender } = renderApp({ onSessionInfoChange });
    await flush();
    mockWorkspace.client.getStandaloneSession.mockClear();
    mockWorkspace.client.getStandaloneSession.mockResolvedValue({
      sessionId,
      displayName: 'Generated standalone title',
      sourceType: 'standalone',
    });

    testState.streamingState = 'idle';
    rerender({ onSessionInfoChange });
    await flush();

    expect(mockWorkspace.client.getStandaloneSession).toHaveBeenCalledTimes(1);
    expect(mockWorkspace.client.getStandaloneSession).toHaveBeenCalledWith(
      sessionId,
    );
    expect(onSessionInfoChange).toHaveBeenLastCalledWith({
      sessionId,
      sessionName: 'Generated standalone title',
      showStatusInTitle: true,
    });
  });

  it('skips standalone turn-complete title refresh when a display name is already present', async () => {
    vi.useFakeTimers();
    const sessionId = 'standalone-turn-existing';
    setupStandaloneSession(sessionId, 'Existing standalone title');

    const { rerender } = renderApp();
    await act(async () => {
      await Promise.resolve();
    });
    mockWorkspace.client.getStandaloneSession.mockClear();
    mockWorkspace.client.getStandaloneSession.mockResolvedValue({
      sessionId,
      displayName: 'Overwritten title',
      sourceType: 'standalone',
    });

    testState.streamingState = 'idle';
    rerender();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(
        SESSION_CATALOG_TRAILING_REFRESH_MS + 100,
      );
    });

    expect(mockWorkspace.client.getStandaloneSession).not.toHaveBeenCalled();
  });

  it('defers standalone turn-complete title refresh while document.hidden is true and flushes on return to visible', async () => {
    vi.useFakeTimers();
    let hidden = true;
    Object.defineProperty(document, 'hidden', {
      configurable: true,
      get: () => hidden,
    });

    const sessionId = 'standalone-turn-hidden';
    setupStandaloneSession(sessionId, undefined);

    const onSessionInfoChange = vi.fn();
    const { rerender } = renderApp({ onSessionInfoChange });
    await act(async () => {
      await Promise.resolve();
    });
    mockWorkspace.client.getStandaloneSession.mockClear();
    mockWorkspace.client.getStandaloneSession.mockResolvedValue({
      sessionId,
      displayName: 'Deferred standalone title',
      sourceType: 'standalone',
    });

    testState.streamingState = 'idle';
    rerender({ onSessionInfoChange });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(
        SESSION_CATALOG_TRAILING_REFRESH_MS + 100,
      );
    });

    expect(mockWorkspace.client.getStandaloneSession).not.toHaveBeenCalled();

    hidden = false;
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(mockWorkspace.client.getStandaloneSession).toHaveBeenCalledTimes(1);
    expect(mockWorkspace.client.getStandaloneSession).toHaveBeenCalledWith(
      sessionId,
    );
    expect(onSessionInfoChange).toHaveBeenLastCalledWith({
      sessionId,
      sessionName: 'Deferred standalone title',
      showStatusInTitle: true,
    });
  });

  it('schedules a trailing delayed retry for standalone title refresh when the immediate lookup returns empty', async () => {
    vi.useFakeTimers();
    const sessionId = 'standalone-turn-trailing';
    setupStandaloneSession(sessionId, undefined);

    const onSessionInfoChange = vi.fn();
    const { rerender } = renderApp({ onSessionInfoChange });
    await act(async () => {
      await Promise.resolve();
    });
    mockWorkspace.client.getStandaloneSession.mockClear();
    mockWorkspace.client.getStandaloneSession
      .mockResolvedValueOnce({
        sessionId,
        displayName: '',
        sourceType: 'standalone',
      })
      .mockResolvedValueOnce({
        sessionId,
        displayName: 'Trailing standalone title',
        sourceType: 'standalone',
      });

    testState.streamingState = 'idle';
    rerender({ onSessionInfoChange });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(mockWorkspace.client.getStandaloneSession).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(SESSION_CATALOG_TRAILING_REFRESH_MS);
    });

    expect(mockWorkspace.client.getStandaloneSession).toHaveBeenCalledTimes(2);
    expect(onSessionInfoChange).toHaveBeenLastCalledWith({
      sessionId,
      sessionName: 'Trailing standalone title',
      showStatusInTitle: true,
    });
  });

  it('skips the trailing delayed retry when the immediate standalone lookup already resolved a title', async () => {
    vi.useFakeTimers();
    const sessionId = 'standalone-turn-skip-trailing';
    setupStandaloneSession(sessionId, undefined);

    const { rerender } = renderApp();
    await act(async () => {
      await Promise.resolve();
    });
    mockWorkspace.client.getStandaloneSession.mockClear();
    mockWorkspace.client.getStandaloneSession.mockResolvedValue({
      sessionId,
      displayName: 'Immediate standalone title',
      sourceType: 'standalone',
    });

    testState.streamingState = 'idle';
    rerender();
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mockWorkspace.client.getStandaloneSession).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(
        SESSION_CATALOG_TRAILING_REFRESH_MS + 100,
      );
    });

    expect(mockWorkspace.client.getStandaloneSession).toHaveBeenCalledTimes(1);
  });

  it('cancels the trailing standalone retry if the active session switches context before the timer fires', async () => {
    vi.useFakeTimers();
    const sessionId = 'standalone-turn-context-switch';
    setupStandaloneSession(sessionId, undefined);

    const { rerender } = renderApp();
    await act(async () => {
      await Promise.resolve();
    });
    mockWorkspace.client.getStandaloneSession.mockClear();
    mockWorkspace.client.getStandaloneSession.mockResolvedValue({
      sessionId,
      displayName: '',
      sourceType: 'standalone',
    });

    testState.streamingState = 'idle';
    rerender();
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mockWorkspace.client.getStandaloneSession).toHaveBeenCalledTimes(1);

    // Switch to a workspace session carrying the same sessionId before the trailing retry fires.
    mockConnection.sessionContext = { kind: 'workspace', cwd: '/tmp/project' };
    mockConnection.workspaceCwd = '/tmp/project';
    rerender();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(
        SESSION_CATALOG_TRAILING_REFRESH_MS + 100,
      );
    });

    expect(mockWorkspace.client.getStandaloneSession).toHaveBeenCalledTimes(1);
  });

  it('reports ui.showStatusInTitle and keeps the callback in step when it toggles', async () => {
    const sessionId = 'standalone-status-in-title';
    setupStandaloneSession(sessionId, 'Named session');
    const statusInTitleSetting = (effective: boolean) => ({
      key: 'ui.showStatusInTitle',
      type: 'boolean' as const,
      label: 'Show Status in Title',
      category: 'UI',
      requiresRestart: false,
      default: true,
      values: { effective },
    });
    testState.settings = [statusInTitleSetting(false)];
    const onSessionInfoChange = vi.fn();
    const { rerender } = renderApp({ onSessionInfoChange });
    await flush();

    expect(onSessionInfoChange).toHaveBeenLastCalledWith({
      sessionId,
      sessionName: 'Named session',
      showStatusInTitle: false,
    });

    testState.settings = [statusInTitleSetting(true)];
    rerender({ onSessionInfoChange });
    await flush();

    expect(onSessionInfoChange).toHaveBeenLastCalledWith({
      sessionId,
      sessionName: 'Named session',
      showStatusInTitle: true,
    });
  });
});
