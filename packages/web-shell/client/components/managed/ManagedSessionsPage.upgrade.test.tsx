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

  it.each([undefined, null])(
    'only probes upgrades after host opt-in (navigation: %s)',
    async (navigationTarget) => {
      const show = (enableDeploymentUpgrade?: boolean, interactive = true) =>
        render({ navigationTarget, enableDeploymentUpgrade, interactive });
      await show();
      await show(false);
      // Untyped JS hosts can supply a truthy non-boolean.
      await show('true' as unknown as boolean);
      await show(true, false);
      expect(fetch).not.toHaveBeenCalled();
      await show(true);
      expect(fetch).toHaveBeenCalledExactlyOnceWith(
        '/managed-upgrade/v1/status',
        expect.anything(),
      );
      expect(container.textContent).toContain('Managed upgrade');
      await act(() => vi.advanceTimersByTimeAsync(2000));
      expect(fetch).toHaveBeenCalledTimes(2);
      await show(false);
      expect(container.textContent).not.toContain('Managed upgrade');
      await act(() => vi.advanceTimersByTimeAsync(4000));
      expect(fetch).toHaveBeenCalledTimes(2);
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
});
