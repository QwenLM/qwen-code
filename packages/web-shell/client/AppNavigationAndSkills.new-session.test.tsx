// @vitest-environment jsdom
import {
  flush,
  mockConnection,
  mockSessionActions,
  mockWorkspace,
  renderApp,
  testState,
} from './test/app-fixture';
import { describe, expect, it } from 'vitest';
import { act } from 'react';

describe('App session callbacks', () => {
  it('starts a new session when receiving qwen:new-session', async () => {
    mockConnection.sessionContext = { kind: 'live' };
    mockWorkspace.capabilities = {
      features: [],
      workspaces: [
        { id: 'primary', cwd: '/workspace', primary: false, trusted: true },
      ],
    } as typeof mockWorkspace.capabilities;
    const { container } = renderApp();
    await flush();
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="open-sidebar-settings"]',
        )
        ?.click();
    });
    expect(
      container.querySelector('[data-testid="settings-message"]'),
    ).not.toBeNull();
    mockSessionActions.clearSession.mockClear();

    await act(async () => {
      window.dispatchEvent(new CustomEvent('qwen:new-session'));
      await Promise.resolve();
    });

    expect(mockSessionActions.clearSession).toHaveBeenCalledOnce();
    expect(mockSessionActions.clearSession).toHaveBeenCalledWith({
      dropSessionContext: true,
      preserveFirstPrompt: true,
    });
    expect(testState.latestSidebarSelectedWorkspaceCwd).toBeUndefined();
    expect(
      container.querySelector('[data-testid="settings-message"]'),
    ).toBeNull();
  });

  it('drops Live context when qwen:new-session falls back to a trusted primary workspace', async () => {
    mockConnection.sessionContext = { kind: 'live' };
    mockWorkspace.capabilities = {
      features: [],
      workspaces: [
        { id: 'primary', cwd: '/workspace', primary: true, trusted: true },
      ],
    } as typeof mockWorkspace.capabilities;
    renderApp();
    await flush();
    mockSessionActions.clearSession.mockClear();

    await act(async () => {
      window.dispatchEvent(new CustomEvent('qwen:new-session'));
      await Promise.resolve();
    });

    expect(mockSessionActions.clearSession).toHaveBeenCalledOnce();
    expect(mockSessionActions.clearSession).toHaveBeenCalledWith({
      dropSessionContext: true,
      preserveFirstPrompt: true,
    });
    expect(testState.latestSidebarSelectedWorkspaceCwd).toBe('/workspace');
  });

  it('keeps workspace session context when receiving qwen:new-session', async () => {
    mockConnection.sessionContext = { kind: 'workspace', cwd: '/workspace' };
    mockWorkspace.capabilities = {
      features: [],
      workspaces: [
        { id: 'primary', cwd: '/workspace', primary: false, trusted: true },
      ],
    } as typeof mockWorkspace.capabilities;
    renderApp();
    await flush();
    mockSessionActions.clearSession.mockClear();

    await act(async () => {
      window.dispatchEvent(new CustomEvent('qwen:new-session'));
      await Promise.resolve();
    });

    expect(mockSessionActions.clearSession).toHaveBeenCalledOnce();
    expect(mockSessionActions.clearSession).toHaveBeenCalledWith({
      preserveFirstPrompt: true,
    });
    expect(testState.latestSidebarSelectedWorkspaceCwd).toBe('/workspace');
  });

  it('keeps standalone session context when receiving qwen:new-session', async () => {
    mockConnection.sessionContext = { kind: 'standalone' };
    mockWorkspace.capabilities = {
      features: [],
      workspaces: [],
    } as typeof mockWorkspace.capabilities;
    renderApp();
    await flush();
    mockSessionActions.clearSession.mockClear();

    await act(async () => {
      window.dispatchEvent(new CustomEvent('qwen:new-session'));
      await Promise.resolve();
    });

    expect(mockSessionActions.clearSession).toHaveBeenCalledOnce();
    expect(mockSessionActions.clearSession).toHaveBeenCalledWith({
      preserveFirstPrompt: true,
    });
    expect(testState.latestSidebarSelectedWorkspaceCwd).toBeUndefined();
  });

  it('keeps the default context when sessionContext is unset', async () => {
    mockConnection.sessionContext = undefined;
    mockWorkspace.capabilities = {
      features: [],
      workspaces: [
        { id: 'primary', cwd: '/workspace', primary: true, trusted: true },
      ],
    } as typeof mockWorkspace.capabilities;
    renderApp();
    await flush();
    mockSessionActions.clearSession.mockClear();

    await act(async () => {
      window.dispatchEvent(new CustomEvent('qwen:new-session'));
      await Promise.resolve();
    });

    expect(mockSessionActions.clearSession).toHaveBeenCalledOnce();
    expect(mockSessionActions.clearSession).toHaveBeenCalledWith({
      preserveFirstPrompt: true,
    });
    expect(testState.latestSidebarSelectedWorkspaceCwd).toBeUndefined();
  });

  it('drops Live context when qwen:new-session falls back to standalone', async () => {
    mockConnection.sessionContext = { kind: 'live' };
    mockWorkspace.capabilities = {
      features: ['standalone_sessions_v1'],
      workspaces: [],
    } as typeof mockWorkspace.capabilities;
    renderApp();
    await flush();
    mockSessionActions.clearSession.mockClear();

    await act(async () => {
      window.dispatchEvent(new CustomEvent('qwen:new-session'));
      await Promise.resolve();
    });

    expect(mockSessionActions.clearSession).toHaveBeenCalledOnce();
    expect(mockSessionActions.clearSession).toHaveBeenCalledWith({
      dropSessionContext: true,
      preserveFirstPrompt: true,
    });
    expect(testState.latestSidebarSelectedWorkspaceCwd).toBeUndefined();
  });
});
