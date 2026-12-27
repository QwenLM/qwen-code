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

describe('useManagedGitDialog lifecycle', () => {
  let container: HTMLDivElement;
  let root: Root;

  const makeProvider = () =>
    ({
      workspaceGit: {
        readWorkspaceGit: vi.fn().mockRejectedValue(new Error('Unavailable')),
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
          onClick={(event) => openGit?.({ sessionId }, event.currentTarget)}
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
    const dialog = document.querySelector<HTMLElement>('[role=dialog]')!;
    expect(dialog.contains(document.activeElement)).toBe(true);
    await act(async () =>
      dialog
        .querySelector<HTMLButtonElement>('[data-slot=dialog-close]')!
        .click(),
    );
    expect(dialog.isConnected).toBe(false);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(document.activeElement).toBe(trigger);

    await act(async () => trigger.click());
    expect(document.querySelector('[role=dialog]')).toBeTruthy();
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <Probe provider={provider} sessionId="s2" />
        </I18nProvider>,
      );
    });
    expect(document.querySelector('[role=dialog]')).toBeNull();
  });
});
