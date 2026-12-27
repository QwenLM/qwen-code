// @vitest-environment jsdom

/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import type { ManagedAgentProvider } from './managed-agent-provider';
import { useManagedGitDialog } from './use-managed-git-dialog';

vi.mock('./ManagedWorkspaceGitDialog', () => ({
  ManagedWorkspaceGitDialog: ({
    locator,
    onClose,
  }: {
    locator: unknown;
    onClose: () => void;
  }) => (
    <button
      type="button"
      role="dialog"
      data-locator={JSON.stringify(locator)}
      onClick={onClose}
    >
      close
    </button>
  ),
}));
vi.mock('./ManagedGitCredentialsDialog', () => ({
  ManagedGitCredentialsDialog: ({ workspaceId }: { workspaceId: string }) => (
    <div role="dialog" data-credentials={workspaceId} />
  ),
}));

describe('useManagedGitDialog lifecycle', () => {
  let container: HTMLDivElement;
  let root: Root;

  const makeProvider = () =>
    ({
      workspaceGit: {
        readWorkspaceGit: vi.fn(),
        getWorkspaceGitHubCredentialStatus: vi.fn(),
        setWorkspaceGitHubCredential: vi.fn(),
      },
    }) as unknown as ManagedAgentProvider;

  function Probe({
    provider,
    sessionId = 's1',
    interactive = true,
  }: {
    provider: ManagedAgentProvider;
    sessionId?: string;
    interactive?: boolean;
  }) {
    const { openGit, gitDialog } = useManagedGitDialog({
      provider,
      workspaceId: 'ws',
      sessionId,
      interactive,
    });
    return (
      <div>
        <button
          type="button"
          id="menu-trigger"
          onClick={() =>
            openGit?.(
              { sessionId: 's1' },
              document.getElementById('menu-trigger'),
            )
          }
        >
          menu
        </button>
        {gitDialog}
      </div>
    );
  }

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  it('opens synchronously, closes on scope changes, and restores unclaimed focus on close', async () => {
    const provider = makeProvider();
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <Probe provider={provider} />
        </I18nProvider>,
      );
    });
    const trigger =
      container.querySelector<HTMLButtonElement>('#menu-trigger')!;
    await act(async () => trigger.click());
    const dialog = container.querySelector<HTMLElement>('[role=dialog]')!;
    expect(dialog.getAttribute('data-locator')).toBe('{"sessionId":"s1"}');

    await act(async () => dialog.click());
    expect(container.querySelector('[role=dialog]')).toBeNull();
    await act(async () => {
      await new Promise(requestAnimationFrame);
    });
    expect(document.activeElement).toBe(trigger);

    await act(async () => trigger.click());
    expect(container.querySelector('[role=dialog]')).toBeTruthy();
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <Probe provider={provider} sessionId="s2" />
        </I18nProvider>,
      );
    });
    expect(container.querySelector('[role=dialog]')).toBeNull();
  });
});
