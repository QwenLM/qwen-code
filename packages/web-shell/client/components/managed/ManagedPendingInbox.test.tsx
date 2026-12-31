// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import type { ManagedAgentProvider } from './managed-agent-provider';
import { ManagedPendingInbox } from './ManagedPendingInbox';

const host = document.createElement('div');
let root: ReturnType<typeof createRoot>;
const onOpenSession = vi.fn();

async function render(provider: ManagedAgentProvider) {
  await act(async () =>
    root.render(
      <I18nProvider language="en">
        <ManagedPendingInbox
          provider={provider}
          clientId="client"
          onOpenSession={onOpenSession}
        />
      </I18nProvider>,
    ),
  );
}

async function click(selector = '[data-web-shell-pending-inbox]') {
  await act(async () =>
    document.querySelector<HTMLButtonElement>(selector)!.click(),
  );
}

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.clearAllMocks();
});

it('aborts on close, provider change and unmount and ignores late failures', async () => {
  document.body.append(host);
  root = createRoot(host);
  const signals: AbortSignal[] = [];
  const late = Promise.withResolvers<never>();
  const listSessions = vi.fn(({ signal }: { signal: AbortSignal }) => {
    signals.push(signal);
    return late.promise;
  });
  const provider = {
    storageKey: 'one',
    listSessions,
  } as unknown as ManagedAgentProvider;
  await render(provider);
  expect(listSessions).not.toHaveBeenCalled();
  await click();
  expect(signals[0]?.aborted).toBe(false);
  await click('[role="dialog"] button:last-child:not([aria-label])');
  expect(signals[0]?.aborted).toBe(true);
  await click();
  await render({
    ...provider,
    storageKey: 'two',
    listSessions: async () => ({ sessions: [] }),
  });
  expect(signals[1]?.aborted).toBe(true);
  await act(async () => late.reject(new Error('old identity')));
  expect(document.querySelector('[role="status"]')?.textContent).toContain(
    'No pending requests',
  );
  await render({
    ...provider,
    listSessions: ({ signal }) => {
      signals.push(signal!);
      return new Promise(() => {});
    },
  });
  expect(signals[2]?.aborted).toBe(false);
  await act(async () => root.render(null));
  expect(signals[2]?.aborted).toBe(true);
});

it('shows partial results without claiming an empty queue and refreshes on demand', async () => {
  document.body.append(host);
  root = createRoot(host);
  const listPending = vi
    .fn()
    .mockRejectedValueOnce(new Error('forbidden'))
    .mockResolvedValueOnce([
      {
        sessionId: 'child',
        actionId: 'same',
        toolName: 'edit',
        expiresAt: Date.now() + 60_000,
      },
    ]);
  await render({
    listSessions: async () => ({
      sessions: [
        {
          sessionId: 'parent',
          workspace: { workspaceId: 'A' },
          capabilities: { actions: true, childAgents: true },
        },
      ],
      nextCursor: 'older',
    }),
    actions: { listPending },
  } as unknown as ManagedAgentProvider);
  await click();
  expect(document.body.textContent).toContain('Older sessions');
  expect(document.body.textContent).not.toContain('No pending requests');
  expect(document.querySelector('[role="alert"]')?.textContent).toContain(
    'incomplete',
  );
  await click('[role="dialog"] [aria-label="Refresh"]');
  expect(listPending).toHaveBeenCalledTimes(2);
  expect(document.querySelector('[role="alert"]')).toBeNull();
  await click('[data-web-shell-managed-pending-open="parent"]');
  expect(onOpenSession).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      ownerSessionId: 'parent',
      actionSessionId: 'child',
      actionId: 'same',
    }),
  );
  expect(document.querySelector('[role="dialog"]')).toBeNull();
});
