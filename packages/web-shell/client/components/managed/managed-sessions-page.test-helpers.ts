/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import type {
  ManagedAgentSessionSummary,
  ManagedAgentSessionTranscript,
} from './managed-agent-provider';

export function makeManagedSessionSummary(
  sessionId = 's1',
  extra: Partial<ManagedAgentSessionSummary> = {},
): ManagedAgentSessionSummary {
  return {
    sessionId,
    activeTurnId: 'p1',
    title: `Task ${sessionId}`,
    createdAt: 10,
    updatedAt: 20,
    admittedAt: 10,
    phase: 'completed',
    runtimeReady: true,
    runtimeState: 'ready',
    capabilities: {
      canSend: true,
      canCancel: false,
      artifacts: true,
      tasks: true,
    },
    ...extra,
  };
}

export function makeManagedSessionTranscript(
  sessionId?: string,
): ManagedAgentSessionTranscript {
  return {
    ...(sessionId
      ? { sessionId, hasOlder: false, nextBeforeEventId: undefined }
      : {}),
    events: [],
    lastEventId: 0,
  };
}

export async function* emptyManagedEventStream(): AsyncGenerator<never> {}

export async function openManagedHeaderMenu(
  container: HTMLElement,
  flush: () => Promise<void>,
): Promise<HTMLButtonElement> {
  const trigger = container.querySelector<HTMLButtonElement>(
    'button[data-managed-header-actions-trigger]',
  );
  if (!trigger) throw new Error('Managed header actions trigger not found');
  await act(async () => {
    trigger.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }),
    );
    await flush();
  });
  return trigger;
}

export async function clickManagedHeaderMenuItem(
  container: HTMLElement,
  label: string,
  flush: () => Promise<void>,
  root: ParentNode = document,
): Promise<void> {
  await openManagedHeaderMenu(container, flush);
  const item = [
    ...root.querySelectorAll<HTMLElement>('[role="menuitem"]'),
  ].find((entry) => entry.textContent?.trim() === label);
  if (!item) throw new Error(`Menu item "${label}" not found`);
  await act(async () => {
    item.click();
    await flush();
  });
}

export async function openManagedCapabilitiesDialog(
  container: HTMLElement,
  hasSession: boolean,
  flush: () => Promise<void>,
): Promise<void> {
  if (hasSession) {
    await clickManagedHeaderMenuItem(container, 'Managed capabilities', flush);
    return;
  }
  const trigger = container.querySelector<HTMLElement>(
    '[data-managed-surface-decisions-trigger]',
  );
  if (!trigger) throw new Error('Managed capabilities trigger not found');
  await act(async () => {
    trigger.click();
    await flush();
  });
}

export function managedHeaderWorkspaceLabel(container: HTMLElement): string {
  return (
    container
      .querySelector('[data-testid="chat-header-workspace"]')
      ?.getAttribute('aria-label') ?? ''
  );
}
