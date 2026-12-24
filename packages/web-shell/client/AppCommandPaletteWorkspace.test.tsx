// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import {
  mockConnection,
  mockSessionActions,
  mockWorkspace,
  testState,
  renderApp,
  flush,
} from './test/app-fixture';

const WORKSPACES = [
  { id: 'primary', cwd: '/tmp/project', primary: true, trusted: true },
  {
    id: 'secondary',
    cwd: '/work/secondary',
    primary: false,
    trusted: true,
  },
  {
    id: 'untrusted',
    cwd: '/work/untrusted',
    primary: false,
    trusted: false,
  },
];

describe('App command palette workspace wiring', () => {
  it('routes palette workspace switching through composer switchWorkspace and marks the active session workspace', async () => {
    mockConnection.sessionId = 'session-1';
    mockConnection.workspaceCwd = '/tmp/project';
    mockConnection.sessionContext = { kind: 'workspace', cwd: '/tmp/project' };
    mockWorkspace.capabilities = {
      workspaces: WORKSPACES,
    } as typeof mockWorkspace.capabilities;
    renderApp();
    await flush();

    const palette = testState.latestCommandPalette;
    expect(palette).not.toBeNull();
    expect(palette?.selectedWorkspaceCwd).toBe('/tmp/project');

    mockSessionActions.clearSession.mockClear();
    await act(async () => {
      palette?.onSelectWorkspace?.('/work/secondary');
      await vi.waitFor(() => {
        expect(mockSessionActions.clearSession).toHaveBeenCalledTimes(1);
      });
    });
    expect(mockSessionActions.clearSession).toHaveBeenCalledTimes(1);

    mockSessionActions.clearSession.mockClear();
    await act(async () => {
      palette?.onSelectWorkspace?.('/work/untrusted');
      await Promise.resolve();
    });
    expect(mockSessionActions.clearSession).not.toHaveBeenCalled();
  });

  it('updates the palette current workspace marker from the draft context after switching', async () => {
    mockConnection.sessionId = undefined;
    mockConnection.workspaceCwd = '/tmp/project';
    mockConnection.sessionContext = { kind: 'workspace', cwd: '/tmp/project' };
    mockWorkspace.capabilities = {
      workspaces: WORKSPACES,
    } as typeof mockWorkspace.capabilities;
    renderApp();
    await flush();

    expect(testState.latestCommandPalette?.selectedWorkspaceCwd).toBe(
      '/tmp/project',
    );
    await act(async () => {
      testState.latestCommandPalette?.onSelectWorkspace?.('/work/secondary');
      await flush();
    });
    expect(testState.latestCommandPalette?.selectedWorkspaceCwd).toBe(
      '/work/secondary',
    );
  });

  it('passes null when a standalone session has no active workspace context', async () => {
    mockConnection.sessionId = 'standalone-1';
    mockConnection.workspaceCwd = '/tmp/project';
    mockConnection.sessionContext = { kind: 'standalone' };
    mockWorkspace.capabilities = {
      workspaces: WORKSPACES,
    } as typeof mockWorkspace.capabilities;
    renderApp();
    await flush();

    expect(testState.latestCommandPalette?.selectedWorkspaceCwd).toBeNull();
  });
});
