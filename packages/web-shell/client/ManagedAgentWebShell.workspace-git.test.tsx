// @vitest-environment jsdom

/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ManagedAgentProvider } from './components/managed/managed-agent-provider';

const observed = vi.hoisted(() => ({
  providers: [] as ManagedAgentProvider[],
}));

vi.mock('./components/managed/ManagedSessionsPage', () => ({
  ManagedSessionsPage: ({
    managedAgentProvider,
  }: {
    managedAgentProvider: ManagedAgentProvider;
  }) => {
    observed.providers.push(managedAgentProvider);
    return <div data-workspace-git-probe />;
  },
}));

import { ManagedAgentWebShell } from './ManagedAgentWebShell';

describe('ManagedAgentWebShell enableWorkspaceGit forwarding', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    observed.providers = [];
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  it('keeps workspaceGit absent by default and forwards enableWorkspaceGit changes', async () => {
    await act(async () => {
      root.render(<ManagedAgentWebShell baseUrl="" />);
    });
    expect(observed.providers.at(-1)?.workspaceGit).toBeUndefined();
    expect(observed.providers.at(-1)?.gitDiscovery).toBeUndefined();
    await act(async () => {
      root.render(<ManagedAgentWebShell baseUrl="" discoverWorkspaceGit />);
    });
    expect(observed.providers.at(-1)?.gitDiscovery?.capabilities).toBeTypeOf(
      'function',
    );
    expect(observed.providers.at(-1)?.workspaceGit).toBeUndefined();

    await act(async () => {
      root.render(<ManagedAgentWebShell baseUrl="" enableWorkspaceGit />);
    });
    const enabled = observed.providers.at(-1);
    expect(enabled?.workspaceGit?.readWorkspaceGit).toBeTypeOf('function');
    expect(
      enabled?.workspaceGit?.getWorkspaceGitHubCredentialStatus,
    ).toBeTypeOf('function');

    await act(async () => {
      root.render(
        <ManagedAgentWebShell
          baseUrl=""
          enableWorkspaceGit
          discoverWorkspaceGit
        />,
      );
    });
    expect(observed.providers.at(-1)?.gitDiscovery?.capabilities).toBeTypeOf(
      'function',
    );
    expect(observed.providers.at(-1)?.workspaceGit).toBeUndefined();

    await act(async () => {
      root.render(
        <ManagedAgentWebShell baseUrl="" enableWorkspaceGit={false} />,
      );
    });
    expect(observed.providers.at(-1)).not.toBe(enabled);
    expect(observed.providers.at(-1)?.workspaceGit).toBeUndefined();
  });
});
