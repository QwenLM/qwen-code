// @vitest-environment jsdom

import { act, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { ManagedSessionsPage } from './ManagedSessionsPage';
import type { ManagedAgentProvider } from './managed-agent-provider';

vi.mock('../ChatEditor', () => ({ ChatEditor: () => null }));
vi.mock('../MessageList', () => ({ MessageList: () => null }));

describe('ManagedSessionsPage deployment upgrade', () => {
  let root: Root;
  let container: HTMLDivElement;
  const onSelectSession = vi.fn();
  const fetch = vi.fn(async () =>
    Response.json({
      current: '1',
      available: null,
      target: '2',
      phase: 'backup',
    }),
  );
  const provider: ManagedAgentProvider = {
    storageKey: 'managed-upgrade',
    canCancel: true,
    listSessions: vi.fn().mockResolvedValue({ sessions: [] }),
    getSession: vi.fn().mockResolvedValue({
      sessionId: 's1',
      phase: 'completed',
      capabilities: { canSend: true, canCancel: false },
    }),
    getTranscript: vi.fn().mockResolvedValue({ events: [], lastEventId: 0 }),
    subscribeEvents: vi.fn(),
    createSession: vi.fn(),
    submitPrompt: vi.fn(),
    cancel: vi.fn(),
    queryCancelOperation: vi.fn(),
  };

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', fetch.mockClear());
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  async function render(
    props: Partial<ComponentProps<typeof ManagedSessionsPage>>,
  ) {
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <ManagedSessionsPage
            managedAgentProvider={provider}
            onSelectSession={onSelectSession}
            {...props}
          />
        </I18nProvider>,
      );
    });
  }

  const upgradeTrigger = () =>
    Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.startsWith('Managed upgrade'),
    );
  const dialogButton = (label: string) =>
    Array.from(document.body.querySelectorAll('button')).find(
      (b) => b.textContent === label,
    );

  it.each([undefined, null])(
    'probes upgrades after host opt-in regardless of interactivity (navigation: %s)',
    async (navigationTarget) => {
      const show = (enableDeploymentUpgrade?: boolean, interactive = true) =>
        render({ navigationTarget, enableDeploymentUpgrade, interactive });
      await show();
      await show(false);
      // Untyped JS hosts can supply a truthy non-boolean.
      await show('true' as unknown as boolean);
      expect(fetch).not.toHaveBeenCalled();
      // Non-interactive hosts still mount the probe and keep polling; only the
      // action buttons are disabled.
      await show(true, false);
      expect(fetch).toHaveBeenCalledExactlyOnceWith(
        '/managed-upgrade/v1/status',
        expect.anything(),
      );
      expect(container.textContent).toContain('Managed upgrade');
      await act(() => vi.advanceTimersByTimeAsync(2000));
      expect(fetch).toHaveBeenCalledTimes(2);
      await show(true);
      expect(container.textContent).toContain('Managed upgrade');
      await act(() => vi.advanceTimersByTimeAsync(2000));
      expect(fetch).toHaveBeenCalledTimes(3);
      await show(false);
      expect(container.textContent).not.toContain('Managed upgrade');
      await act(() => vi.advanceTimersByTimeAsync(4000));
      expect(fetch).toHaveBeenCalledTimes(3);
    },
  );

  it('suppresses upgrades even with a selected session on session-only hosts', async () => {
    const props = {
      sessionId: 's1',
      navigationTarget: null,
      interactive: true,
      enableDeploymentUpgrade: true,
    };
    await render({ ...props, hostSessionOnly: true });
    expect(fetch).not.toHaveBeenCalled();
    expect(container.textContent).not.toContain('Managed upgrade');
    await render({ ...props, hostSessionOnly: false });
    expect(container.textContent).toContain('Managed upgrade');
  });

  it('disables upgrade actions while non-interactive and enables them when interactive', async () => {
    // Each mount reads the status once; a shared Response body would be
    // consumed by the first read and hide the second mount's control.
    fetch.mockImplementation(async () =>
      Response.json({
        current: '1',
        available: '2',
        phase: 'idle',
        target: null,
      }),
    );
    const props = {
      navigationTarget: null,
      enableDeploymentUpgrade: true,
      interactive: false,
    };
    await render(props);
    await act(async () => upgradeTrigger()!.click());
    expect(dialogButton('Check for updates')!.disabled).toBe(true);
    expect(dialogButton('Confirm downtime and upgrade')!.disabled).toBe(true);
    await render({ ...props, interactive: true });
    expect(dialogButton('Check for updates')!.disabled).toBe(false);
    expect(dialogButton('Confirm downtime and upgrade')!.disabled).toBe(false);
    // The session layout's mount site must bind actionsEnabled the same way.
    await render({
      navigationTarget: undefined,
      sessionId: 's1',
      enableDeploymentUpgrade: true,
      interactive: false,
    });
    await act(async () => {});
    await act(async () => upgradeTrigger()!.click());
    expect(dialogButton('Check for updates')!.disabled).toBe(true);
    expect(dialogButton('Confirm downtime and upgrade')!.disabled).toBe(true);
  });

  it('reports upgrade success even if interactive turns false mid-upgrade', async () => {
    const responses = [
      Response.json({
        current: '1',
        available: '2',
        phase: 'idle',
        target: null,
      }),
      new Response(null, { status: 202 }),
      Response.json({
        current: '1',
        available: null,
        phase: 'install',
        target: '2',
      }),
      Response.json({
        current: '2',
        available: null,
        phase: 'succeeded',
        target: '2',
      }),
    ];
    fetch.mockImplementation(
      async () =>
        responses.shift() ??
        Response.json({
          current: '2',
          available: null,
          phase: 'succeeded',
          target: '2',
        }),
    );
    const props = {
      navigationTarget: null,
      enableDeploymentUpgrade: true,
      interactive: true,
    };
    await render(props);
    await act(async () => upgradeTrigger()!.click());
    await act(async () =>
      dialogButton('Confirm downtime and upgrade')!.click(),
    );
    expect(document.body.textContent).toContain('install');
    await render({ ...props, interactive: false });
    await act(() => vi.advanceTimersByTimeAsync(2000));
    expect(document.body.textContent).toContain('Refresh the page');
  });
});
