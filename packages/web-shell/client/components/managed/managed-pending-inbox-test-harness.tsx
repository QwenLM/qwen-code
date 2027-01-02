/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { ManagedPendingInbox } from './ManagedPendingInbox';
import type {
  ManagedAgentPendingPermissionAction,
  ManagedAgentProvider,
} from './managed-agent-provider';

export const text = JSON.stringify({
  toolName: 'write_file',
  input: { file_path: 'example', content: 'synthetic' },
});
export const action: ManagedAgentPendingPermissionAction = {
  sessionId: 'owner',
  actionId: 'a',
  functionCallId: 'call',
  toolName: 'write_file',
  inputRevision: 1,
  policyRevision: 'hosted-tool-approval/1',
  expiresAt: Date.now() + 600000,
  options: [
    { id: 'allow', label: 'Allow' },
    { id: 'deny', label: 'Deny' },
  ],
  inboxResponseEligible: true,
  inputPreview: { text, truncated: false, byteLength: text.length },
};
export type Actions = NonNullable<ManagedAgentProvider['actions']>;
export const op = { sessionId: 'owner', operationId: 'op' };
export const decided = {
  ...op,
  status: 'completed' as const,
  actionResolution: {
    actionId: 'a',
    outcome: 'decided' as const,
    receiptId: 'r',
    decisionReceiptId: 'd',
  },
};
export const host = document.createElement('div');
export let root!: ReturnType<typeof createRoot>;
export function setup() {
  document.body.append(host);
  root = createRoot(host);
  const respond = vi.fn<Actions['respond']>();
  const confirmResponse = vi.fn<NonNullable<Actions['confirmResponse']>>();
  const listPending = vi
    .fn<Actions['listPending']>()
    .mockImplementation(async () => [structuredClone(action)]);
  const listSessions = vi.fn(async () => ({
    sessions: [
      {
        sessionId: 'owner',
        workspace: { workspaceId: 'A' },
        capabilities: { actions: true },
      },
    ],
  }));
  const provider = {
    storageKey: 'test',
    listSessions,
    actions: { listPending, respond, confirmResponse },
  } as unknown as ManagedAgentProvider;
  const jump = vi.fn();
  async function render(clientId = 'client') {
    await act(async () =>
      root.render(
        <I18nProvider language="en">
          <ManagedPendingInbox
            provider={provider}
            clientId={clientId}
            onOpenSession={jump}
          />
        </I18nProvider>,
      ),
    );
  }
  async function open() {
    await render();
    await click('[data-web-shell-pending-inbox]');
    await click('[data-web-shell-managed-pending-open]');
  }
  return {
    open,
    render,
    provider,
    listSessions,
    listPending,
    respond,
    confirmResponse,
    jump,
  };
}
export function button(label: string) {
  return [...document.querySelectorAll('button')].find((el) =>
    el.textContent?.includes(label),
  )!;
}
export async function click(selector: string) {
  await act(async () =>
    document.querySelector<HTMLButtonElement>(selector)!.click(),
  );
}
export async function press(label = 'Yes, allow once') {
  await act(async () => button(label).click());
}
export function cleanup() {
  if (root) act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
}
