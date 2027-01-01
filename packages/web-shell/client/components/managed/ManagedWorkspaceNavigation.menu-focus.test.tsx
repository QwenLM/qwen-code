/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import type { ManagedAgentProvider } from './managed-agent-provider';
import { ManagedWorkspaceNavigation } from './ManagedWorkspaceNavigation';

const provider = {
  storageKey: 'fixture',
  workspaceBinding: {
    list: async () => ({
      supported: true,
      data: [{ workspaceId: 'a', state: 'active' }],
    }),
  },
  extensions: {
    list: async () => ({ supported: true, extensions: [] }),
  },
} as unknown as ManagedAgentProvider;
let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

async function render() {
  await act(async () =>
    root.render(
      <I18nProvider language="en">
        <ManagedWorkspaceNavigation
          provider={provider}
          clientId="client"
          active
          revision={0}
          search=""
          sessions={[
            {
              sessionId: 'a1',
              title: 'a1',
              workspace: { workspaceId: 'a', cwdRelative: '.' },
              createdAt: 1,
              admittedAt: 1,
              updatedAt: 1,
              phase: 'completed',
              runtimeReady: true,
              runtimeState: 'ready',
              capabilities: { canSend: true, canCancel: false },
            },
          ]}
          sessionId="a1"
          workspaceId="a"
          onSelectWorkspace={vi.fn()}
          onSelectSession={vi.fn()}
          onOpenExtensions={vi.fn()}
        />
      </I18nProvider>,
    ),
  );
}

const wait = (ms: number) =>
  act(async () => new Promise<void>((resolve) => setTimeout(resolve, ms)));
const menu = () => document.querySelector('[role="menu"]');
const details = () =>
  document.querySelector('[data-web-shell-workspace-sessions]');

it('keeps focus on the actions trigger without reopening details', async () => {
  await render();
  const row = host.querySelector('[data-managed-workspace="a"]')!;
  const trigger = row.querySelector<HTMLButtonElement>(
    '[data-managed-workspace-menu]',
  )!;
  await act(async () => trigger.focus());
  await act(async () =>
    trigger.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
    ),
  );
  await vi.waitFor(() => expect(menu()).not.toBeNull());
  await act(async () => {
    document.activeElement!.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
    );
  });
  await vi.waitFor(() => expect(menu()).toBeNull());
  // Radix restores focus in a follow-up task.
  await vi.waitFor(() => expect(document.activeElement).toBe(trigger));
  await wait(400);
  expect(details()).toBeNull();

  // Positive control: the workspace title still opens the details on focus.
  await act(async () => row.querySelector('button')!.focus());
  await wait(400);
  expect(details()).not.toBeNull();
});
