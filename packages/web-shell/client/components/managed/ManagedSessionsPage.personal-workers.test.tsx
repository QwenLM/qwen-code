/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 *
 * @vitest-environment jsdom
 */

import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { ManagedGatewayContext } from './ManagedStandaloneSidebar';
import { ManagedSessionsPage } from './ManagedSessionsPage';
import type { ManagedAgentProvider } from './managed-agent-provider';
import type { PersonalWorkerClient } from './personal-worker-client';

function stubPersonalWorkerClient(): PersonalWorkerClient {
  return {
    listNodes: vi.fn().mockResolvedValue({ nodes: [] }),
    approvePairing: vi.fn(),
    denyPairing: vi.fn(),
    createEnrollmentToken: vi.fn(),
    renameNode: vi.fn(),
    revokeNode: vi.fn(),
    checkDirectory: vi.fn(),
    registerWorkspace: vi.fn(),
  };
}

function makeProvider(withPersonalWorkers: boolean): ManagedAgentProvider {
  const session = {
    sessionId: 'sess-pw-gate-1',
    agentId: 'default',
    phase: 'ready' as const,
    runtimeState: 'idle' as const,
    canSend: true,
    createdAt: 1000,
    updatedAt: 1000,
    capabilities: {
      workspaceTurns: true,
      workspaceFiles: false,
      webTerminal: false,
    },
  };
  return {
    storageKey: 'pw-gate-test',
    canCancel: false,
    listSessions: vi.fn().mockResolvedValue({ sessions: [session] }),
    getSession: vi.fn().mockResolvedValue(session),
    createSession: vi.fn().mockResolvedValue(session),
    listMessages: vi.fn().mockResolvedValue({ messages: [] }),
    sendMessage: vi.fn(),
    openEvents: vi.fn().mockReturnValue({
      close: vi.fn(),
    }),
    ...(withPersonalWorkers
      ? {
          personalWorkers: {
            client: stubPersonalWorkerClient(),
            serverOrigin: 'https://cloud.example.com',
          },
        }
      : {}),
  } as unknown as ManagedAgentProvider;
}

describe('ManagedSessionsPage personal worker trigger gating', () => {
  afterEach(() => {
    cleanup();
  });

  it('hides PersonalWorkersTrigger when provider omits personalWorkers or hostSessionOnly is true', async () => {
    const { rerender } = render(
      <I18nProvider>
        <ManagedSessionsPage managedAgentProvider={makeProvider(false)} />
      </I18nProvider>,
    );
    await waitFor(() => {
      expect(
        screen.queryByTestId('managed-personal-workers-trigger'),
      ).toBeNull();
    });

    rerender(
      <I18nProvider>
        <ManagedSessionsPage
          managedAgentProvider={makeProvider(true)}
          hostSessionOnly={true}
        />
      </I18nProvider>,
    );
    await waitFor(() => {
      expect(
        screen.queryByTestId('managed-personal-workers-trigger'),
      ).toBeNull();
    });
  });

  it('renders PersonalWorkersTrigger disabled when non-interactive and keeps it visible in gateway session view', async () => {
    const provider = makeProvider(true);
    const { rerender } = render(
      <I18nProvider>
        <ManagedSessionsPage
          managedAgentProvider={provider}
          interactive={false}
        />
      </I18nProvider>,
    );
    const trigger = await screen.findByTestId(
      'managed-personal-workers-trigger',
    );
    expect((trigger as HTMLButtonElement).disabled).toBe(true);

    rerender(
      <I18nProvider>
        <ManagedGatewayContext.Provider value={true}>
          <ManagedSessionsPage
            managedAgentProvider={provider}
            sessionId="sess-pw-gate-1"
            interactive={true}
          />
        </ManagedGatewayContext.Provider>
      </I18nProvider>,
    );
    await waitFor(() => {
      const gatewayTrigger = screen.getByTestId(
        'managed-personal-workers-trigger',
      ) as HTMLButtonElement;
      expect(gatewayTrigger.disabled).toBe(false);
    });
  });
});
