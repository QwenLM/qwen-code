/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import type { Root } from 'react-dom/client';
import { expect, vi } from 'vitest';
import type {
  DaemonClient,
  DaemonRestartRecoveryBatchResult,
} from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../i18n';
import { RestartRecoveryPanel } from '../components/RestartRecoveryPanel';

export const RECOVERY_SESSION_A = '11111111-1111-4111-8111-111111111111';
export const RECOVERY_SESSION_B = '22222222-2222-4222-8222-222222222222';

export type RecoveryPanelClient = Pick<
  DaemonClient,
  'getRestartRecoveries' | 'continueRestartRecoveries'
> &
  Partial<Pick<DaemonClient, 'dismissRestartRecoveries'>>;

/** Shared mock client so both panel suites exercise the same surface. */
export function createRecoveryClient() {
  return {
    getRestartRecoveries: vi.fn(),
    continueRestartRecoveries: vi.fn(),
    dismissRestartRecoveries: vi.fn(),
  };
}

export function resetRecoveryClient(
  client: ReturnType<typeof createRecoveryClient>,
) {
  client.getRestartRecoveries.mockReset();
  client.continueRestartRecoveries.mockReset();
  client.dismissRestartRecoveries.mockReset();
}

export function recoveryResult(
  items: Array<{
    sessionId: string;
    interruption: string;
    lastActivityAt?: string;
    autoContinueCircuitBroken?: boolean;
    unplannedRecoveryCount?: number;
  }>,
  truncated = false,
): DaemonRestartRecoveryBatchResult {
  return {
    workspaces: [
      {
        workspace: '/ws',
        workspaceId: 'workspace-1',
        cwd: '/ws',
        v: 1,
        items: items.map((item) => ({
          sessionId: item.sessionId,
          lastActivityAt: item.lastActivityAt ?? '2026-11-17T09:12:31.000Z',
          interruption: item.interruption,
          ...(item.autoContinueCircuitBroken
            ? {
                autoContinueCircuitBroken: true,
                ...(item.unplannedRecoveryCount !== undefined
                  ? { unplannedRecoveryCount: item.unplannedRecoveryCount }
                  : {}),
              }
            : {}),
        })),
        truncated,
      },
    ],
  };
}

export interface RenderRecoveryPanelOptions {
  client: RecoveryPanelClient;
  available?: boolean;
  supported?: boolean;
  dismissSupported?: boolean;
  workspaceCwds?: string[];
  language?: 'en' | 'zh-CN';
}

export function renderRecoveryPanel(
  root: Root,
  options: RenderRecoveryPanelOptions,
) {
  const {
    client,
    available = true,
    supported = true,
    dismissSupported = false,
    workspaceCwds = ['/ws'],
    language = 'en',
  } = options;
  act(() => {
    root.render(
      <I18nProvider language={language}>
        <RestartRecoveryPanel
          client={client}
          available={available}
          supported={supported}
          dismissSupported={dismissSupported}
          workspaceCwds={workspaceCwds}
          workspaceLabels={new Map([['/ws', 'workspace-one']])}
        />
      </I18nProvider>,
    );
  });
}

export async function waitForRecovery(check: () => void) {
  let lastError: unknown;
  for (let attempt = 0; attempt < 20; attempt += 1) {
    await act(async () => {
      await Promise.resolve();
    });
    try {
      check();
      return;
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError;
}

export function recoveryButtonByText(
  container: HTMLElement,
  text: string,
): HTMLButtonElement {
  const button = [...container.querySelectorAll('button')].find(
    (candidate) => candidate.textContent === text,
  );
  expect(button, `button "${text}"`).toBeTruthy();
  return button as HTMLButtonElement;
}
