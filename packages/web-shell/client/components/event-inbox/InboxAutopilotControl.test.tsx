// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useState } from 'react';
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
import { InboxAgent, useInboxAgent } from './InboxAgent';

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
    expect(
      screen.getByTestId('inbox-audit-target-ex-auto-1').textContent,
    ).toContain('ws-1/s-1');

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

  it('retains autopilot controls with no models and syncs undo count plus refresh on reopen', async () => {
    const autoUndone = mkAudit({
      status: 'undone',
      canUndo: false,
      undoneAt: 1_700_000_005_000,
    });
    const backgroundEntry = mkAudit({
      executionId: 'ex-bg-new',
      actionId: 'act-bg-new',
      sessionId: 's-2',
      eventId: 'ev-2',
      title: 'Auto-archive merged session (#902)',
      status: 'succeeded',
      canUndo: true,
    });
    const getInboxAgent = vi
      .fn()
      .mockResolvedValueOnce({
        models: [],
        messages: [],
        audit: [mkAudit()],
        autopilot: mkAutopilot({ enabled: true, autoArchivedCount: 1 }),
      })
      .mockResolvedValueOnce({
        models: [],
        messages: [],
        audit: [autoUndone, backgroundEntry],
        autopilot: mkAutopilot({ enabled: true, autoArchivedCount: 1 }),
      });
    const undoInboxAction = vi
      .fn()
      .mockResolvedValueOnce({ entry: autoUndone });
    const client = {
      getInboxAgent,
      undoInboxAction,
      analyzeInbox: vi.fn(),
      executeInboxActions: vi.fn(),
    } as unknown as DaemonClient;

    function Harness() {
      const [open, setOpen] = useState(true);
      const agent = useInboxAgent(client, 'scope-1');
      return (
        <div>
          <button
            type="button"
            onClick={() => {
              void agent?.refresh();
              setOpen(true);
            }}
          >
            Open Agent
          </button>
          {open && agent && (
            <InboxAgent
              client={client}
              initial={agent}
              narrow={false}
              onClose={() => setOpen(false)}
            />
          )}
        </div>
      );
    }

    render(wrap(<Harness />));
    const toggle = await screen.findByTestId('inbox-autopilot-toggle');
    expect(toggle.textContent).toBe('Autopilot: On');
    expect(screen.getByTestId('inbox-autopilot-count').textContent).toBe(
      '1 auto-archived',
    );
    // Empty models keep model analysis hidden without hiding autopilot/audit controls
    expect(screen.queryByRole('combobox')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Analyze' })).toBeNull();

    fireEvent.click(screen.getByTestId('inbox-audit-undo-ex-auto-1'));
    await waitFor(() =>
      expect(
        screen.getByTestId('inbox-audit-status-ex-auto-1').textContent,
      ).toBe('Undone'),
    );
    expect(screen.queryByTestId('inbox-autopilot-count')).toBeNull();

    const region = screen.getByRole('region', { name: 'Inbox Agent' });
    fireEvent.keyDown(region, { key: 'Escape' });
    await waitFor(() =>
      expect(screen.queryByRole('region', { name: 'Inbox Agent' })).toBeNull(),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Open Agent' }));
    await waitFor(() => expect(getInboxAgent).toHaveBeenCalledTimes(2));
    expect(
      await screen.findByTestId('inbox-audit-entry-ex-bg-new'),
    ).toBeTruthy();
    await waitFor(() =>
      expect(screen.getByTestId('inbox-autopilot-count').textContent).toBe(
        '1 auto-archived',
      ),
    );
  });

  it('refresh preserves the local conversation while updating autopilot and audit', async () => {
    let resolveRefresh!: (v: unknown) => void;
    const getInboxAgent = vi
      .fn()
      .mockResolvedValueOnce({
        models: [{ id: 'm1', label: 'M1' }],
        messages: [{ role: 'assistant', text: 'Server earlier' }],
        audit: [],
        autopilot: mkAutopilot({ enabled: false, autoArchivedCount: 0 }),
      })
      .mockImplementationOnce(
        () =>
          new Promise((r) => {
            resolveRefresh = r;
          }),
      );
    const client = {
      getInboxAgent,
      analyzeInbox: vi.fn(),
      executeInboxActions: vi.fn(),
      undoInboxAction: vi.fn(),
    } as unknown as DaemonClient;
    function Harness() {
      const agent = useInboxAgent(client, 'scope-1');
      return (
        <div>
          <button
            type="button"
            onClick={() =>
              agent?.append([{ role: 'assistant', text: 'Local follow-up' }])
            }
          >
            Append
          </button>
          <button type="button" onClick={() => void agent?.refresh()}>
            Refresh
          </button>
          <span data-testid="msgs">
            {(agent?.messages ?? []).map((m) => m.text).join('|')}
          </span>
          <span data-testid="ap-count">
            {agent?.autopilot?.autoArchivedCount ?? 'none'}
          </span>
        </div>
      );
    }
    render(wrap(<Harness />));
    await waitFor(() =>
      expect(screen.getByTestId('msgs').textContent).toContain(
        'Server earlier',
      ),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Append' }));
    await waitFor(() =>
      expect(screen.getByTestId('msgs').textContent).toContain(
        'Local follow-up',
      ),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    resolveRefresh({
      models: [{ id: 'm1', label: 'M1' }],
      messages: [{ role: 'assistant', text: 'Server earlier' }],
      audit: [mkAudit()],
      autopilot: mkAutopilot({ enabled: true, autoArchivedCount: 5 }),
    });
    await waitFor(() =>
      expect(screen.getByTestId('ap-count').textContent).toBe('5'),
    );
    expect(screen.getByTestId('msgs').textContent).toContain('Local follow-up');
  });

  it('discards a stale refresh response after the workspace scope changes', async () => {
    let resolveOld!: (v: unknown) => void;
    const getInboxAgent = vi
      .fn()
      .mockResolvedValueOnce({
        models: [],
        messages: [],
        audit: [],
        autopilot: mkAutopilot({ enabled: true }),
      })
      .mockImplementationOnce(
        () =>
          new Promise((r) => {
            resolveOld = r;
          }),
      )
      .mockResolvedValueOnce({
        models: [],
        messages: [],
        audit: [],
        autopilot: mkAutopilot({ enabled: false }),
      });
    const client = {
      getInboxAgent,
      analyzeInbox: vi.fn(),
      executeInboxActions: vi.fn(),
      undoInboxAction: vi.fn(),
    } as unknown as DaemonClient;
    function Harness() {
      const [scope, setScope] = useState('A');
      const agent = useInboxAgent(client, scope);
      return (
        <div>
          <button type="button" onClick={() => setScope('B')}>
            Switch
          </button>
          <button type="button" onClick={() => void agent?.refresh()}>
            Refresh
          </button>
          <span data-testid="enabled">
            {agent ? String(agent.autopilot?.enabled) : 'none'}
          </span>
        </div>
      );
    }
    render(wrap(<Harness />));
    await waitFor(() =>
      expect(screen.getByTestId('enabled').textContent).toBe('true'),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    fireEvent.click(screen.getByRole('button', { name: 'Switch' }));
    await waitFor(() =>
      expect(screen.getByTestId('enabled').textContent).toBe('false'),
    );
    resolveOld({
      models: [],
      messages: [],
      audit: [],
      autopilot: mkAutopilot({ enabled: true }),
    });
    await new Promise((r) => setTimeout(r, 0));
    expect(screen.getByTestId('enabled').textContent).toBe('false');
  });

  it('shows the overridden hint when the toggle is rejected with 409', async () => {
    const setInboxAutopilot = vi
      .fn()
      .mockRejectedValueOnce(
        Object.assign(new Error('conflict'), { status: 409 }),
      );
    const client = {
      setInboxAutopilot,
      analyzeInbox: vi.fn(),
      executeInboxActions: vi.fn(),
      undoInboxAction: vi.fn(),
    } as unknown as DaemonClient;
    render(
      wrap(
        <InboxAgent
          client={client}
          narrow={false}
          onClose={vi.fn()}
          initial={{
            models: [{ id: 'm1', label: 'M1' }],
            messages: [],
            defaultModelId: 'm1',
            audit: [],
            autopilot: mkAutopilot({ enabled: false }),
            append: vi.fn(),
            replace: vi.fn(),
            mergeAudit: vi.fn(),
            setAutopilot: vi.fn(),
          }}
        />,
      ),
    );
    fireEvent.click(screen.getByTestId('inbox-autopilot-toggle'));
    await waitFor(() =>
      expect(screen.getByTestId('inbox-autopilot-error').textContent).toContain(
        'restricted by higher-priority',
      ),
    );
  });

  it('discards a stale refresh after the scope returns to a previous value (A→A+B→A)', async () => {
    let resolveOld!: (v: unknown) => void;
    const state = (enabled: boolean, count: number) => ({
      models: [],
      messages: [],
      audit: [],
      autopilot: mkAutopilot({ enabled, autoArchivedCount: count }),
    });
    const getInboxAgent = vi
      .fn()
      .mockResolvedValueOnce(state(false, 3))
      .mockImplementationOnce(
        () =>
          new Promise((r) => {
            resolveOld = r;
          }),
      )
      .mockResolvedValueOnce(state(false, 0))
      .mockResolvedValueOnce(state(false, 3));
    const client = {
      getInboxAgent,
      analyzeInbox: vi.fn(),
      executeInboxActions: vi.fn(),
      undoInboxAction: vi.fn(),
    } as unknown as DaemonClient;
    function Harness() {
      const [scope, setScope] = useState('A');
      const agent = useInboxAgent(client, scope);
      return (
        <div>
          <button type="button" onClick={() => setScope('A+B')}>
            SwitchB
          </button>
          <button type="button" onClick={() => setScope('A')}>
            SwitchA
          </button>
          <button type="button" onClick={() => void agent?.refresh()}>
            Refresh
          </button>
          <span data-testid="state">
            {agent
              ? `${agent.autopilot?.enabled}|${agent.autopilot?.autoArchivedCount}`
              : 'none'}
          </span>
        </div>
      );
    }
    render(wrap(<Harness />));
    await waitFor(() =>
      expect(screen.getByTestId('state').textContent).toBe('false|3'),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    fireEvent.click(screen.getByRole('button', { name: 'SwitchB' }));
    await waitFor(() =>
      expect(screen.getByTestId('state').textContent).toBe('false|0'),
    );
    fireEvent.click(screen.getByRole('button', { name: 'SwitchA' }));
    await waitFor(() =>
      expect(screen.getByTestId('state').textContent).toBe('false|3'),
    );
    resolveOld(state(true, 1));
    await new Promise((r) => setTimeout(r, 0));
    expect(screen.getByTestId('state').textContent).toBe('false|3');
  });
});
