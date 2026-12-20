// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  DaemonClient,
  DaemonInboxAuditEntry,
  DaemonInboxAutopilotStatus,
} from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../../i18n';
import { ThemeProvider } from '../../themeContext';
import { InboxAgent } from './InboxAgent';

afterEach(cleanup);

function mkAutopilot(
  over: Partial<DaemonInboxAutopilotStatus> = {},
): DaemonInboxAutopilotStatus {
  return {
    enabled: false,
    running: false,
    intervalMs: 60_000,
    settleMs: 120_000,
    maxActionsPerTick: 10,
    autoArchivedCount: 0,
    ...over,
  };
}

function mkAudit(
  over: Partial<DaemonInboxAuditEntry> = {},
): DaemonInboxAuditEntry {
  return {
    executionId: 'ex-auto-1',
    actionId: 'act-auto-1',
    kind: 'archive_session',
    workspaceId: 'ws-1',
    sessionId: 's-1',
    eventId: 'ev-1',
    eventVersion: 'v1',
    title: 'Auto-archive merged session',
    status: 'succeeded',
    executedAt: 1_700_000_000_000,
    canUndo: true,
    source: 'autopilot',
    ...over,
  };
}

function wrap(ui: React.ReactNode) {
  return (
    <ThemeProvider>
      <I18nProvider initialLanguage="en">{ui}</I18nProvider>
    </ThemeProvider>
  );
}

describe('InboxAgent Autopilot UI', () => {
  it('toggles autopilot with double-submit guard, displays error on failure, and renders Auto badge with Undo on audit entries', async () => {
    let resolveToggle!: (v: { autopilot: DaemonInboxAutopilotStatus }) => void;
    const setInboxAutopilot = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<{ autopilot: DaemonInboxAutopilotStatus }>((r) => {
            resolveToggle = r;
          }),
      )
      .mockRejectedValueOnce(new Error('500'));
    const undoInboxAction = vi.fn().mockResolvedValueOnce({
      entry: mkAudit({
        status: 'undone',
        canUndo: false,
        undoneAt: 1_700_000_005_000,
      }),
    });
    const client = {
      setInboxAutopilot,
      undoInboxAction,
      analyzeInbox: vi.fn(),
      executeInboxActions: vi.fn(),
    } as unknown as DaemonClient;
    const setAutopilot = vi.fn();
    render(
      wrap(
        <InboxAgent
          client={client}
          narrow={false}
          onClose={vi.fn()}
          initial={{
            models: [{ id: 'm1', label: 'Model 1' }],
            messages: [],
            defaultModelId: 'm1',
            audit: [mkAudit()],
            autopilot: mkAutopilot({ enabled: false, autoArchivedCount: 4 }),
            append: vi.fn(),
            replace: vi.fn(),
            mergeAudit: vi.fn(),
            setAutopilot,
          }}
        />,
      ),
    );

    const toggle = screen.getByTestId('inbox-autopilot-toggle');
    expect(toggle.textContent).toBe('Autopilot: Off');
    expect(toggle.getAttribute('aria-pressed')).toBe('false');
    expect(screen.getByTestId('inbox-autopilot-count').textContent).toBe(
      '4 auto-archived',
    );
    expect(screen.getByTestId('inbox-audit-source-ex-auto-1').textContent).toBe(
      'Auto',
    );

    // Double-click while saving only fires one PATCH
    fireEvent.click(toggle);
    fireEvent.click(toggle);
    expect(setInboxAutopilot).toHaveBeenCalledTimes(1);
    expect(setInboxAutopilot).toHaveBeenCalledWith(
      { enabled: true },
      expect.any(AbortSignal),
    );
    expect((toggle as HTMLButtonElement).disabled).toBe(true);

    resolveToggle({
      autopilot: mkAutopilot({ enabled: true, autoArchivedCount: 4 }),
    });
    await waitFor(() => expect(toggle.textContent).toBe('Autopilot: On'));
    expect(toggle.getAttribute('aria-pressed')).toBe('true');
    expect(setAutopilot).toHaveBeenCalledWith(
      expect.objectContaining({ enabled: true }),
    );

    // Second toggle fails -> inline alert and stays On
    fireEvent.click(toggle);
    await screen.findByTestId('inbox-autopilot-error');
    expect(toggle.getAttribute('aria-pressed')).toBe('true');

    // Existing Undo still works on autopilot audit entry and decrements header count immediately
    fireEvent.click(screen.getByTestId('inbox-audit-undo-ex-auto-1'));
    await waitFor(() =>
      expect(
        screen.getByTestId('inbox-audit-status-ex-auto-1').textContent,
      ).toBe('Undone'),
    );
    expect(screen.getByTestId('inbox-autopilot-count').textContent).toBe(
      '3 auto-archived',
    );
    expect(undoInboxAction).toHaveBeenCalledWith(
      { executionId: 'ex-auto-1' },
      expect.any(AbortSignal),
    );
  });

  it('omits autopilot toggle cleanly when older daemon omits autopilot state', () => {
    const client = {
      analyzeInbox: vi.fn(),
    } as unknown as DaemonClient;
    render(
      wrap(
        <InboxAgent
          client={client}
          narrow={false}
          onClose={vi.fn()}
          initial={{
            models: [{ id: 'm1', label: 'Model 1' }],
            messages: [],
            defaultModelId: 'm1',
            audit: [mkAudit({ executionId: 'ex-man', source: 'manual' })],
            append: vi.fn(),
            replace: vi.fn(),
          }}
        />,
      ),
    );
    expect(screen.queryByTestId('inbox-autopilot-toggle')).toBeNull();
    expect(screen.queryByTestId('inbox-audit-source-ex-man')).toBeNull();
  });
});
