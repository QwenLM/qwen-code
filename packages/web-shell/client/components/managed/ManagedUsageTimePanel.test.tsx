// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { ManagedUsageTimePanel } from './ManagedUsageTimePanel';
import { activityStatistics } from './managed-activity.test-fixtures';
import { diagnosticStats } from './managed-diagnostics.test-fixtures';
import type { ManagedDiagnosticsProvider } from './managed-agent-provider';

describe('ManagedUsageTimePanel', () => {
  let root: Root;
  let container: HTMLDivElement;
  let diagnostics: ManagedDiagnosticsProvider;
  const onClose = vi.fn();
  const restoreFocus = vi.fn();
  beforeEach(() => {
    vi.clearAllMocks();
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    diagnostics = {
      getStatistics: vi.fn().mockResolvedValue(diagnosticStats),
      getActivityStatistics: vi.fn().mockResolvedValue(activityStatistics),
      getContextUsage: vi.fn(),
      getResources: vi.fn(),
      listAgentTrace: vi.fn(),
    };
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });
  async function render(wide = true, sessionId = 's1', refreshSignal = '1') {
    await act(async () =>
      root.render(
        <I18nProvider language="en">
          <ManagedUsageTimePanel
            wide={wide}
            sessionId={sessionId}
            diagnostics={diagnostics}
            clientId="client"
            running={false}
            refreshSignal={refreshSignal}
            onClose={onClose}
            restoreFocus={restoreFocus}
          />
        </I18nProvider>,
      ),
    );
  }
  it('renders model data in the dock, refreshes both reads on idle revision change and restores focus on close', async () => {
    await render();
    const panel = container.querySelector('aside')!;
    expect(panel.textContent).toContain('model-a');
    await render(true, 's1', '2');
    for (const read of [
      diagnostics.getStatistics,
      diagnostics.getActivityStatistics,
    ]) {
      expect(read).toHaveBeenCalledTimes(2);
      expect(read).toHaveBeenLastCalledWith(
        's1',
        expect.objectContaining({ clientId: 'client', includeChildren: true }),
      );
    }
    await act(async () =>
      panel.querySelector<HTMLButtonElement>('header button')!.click(),
    );
    expect(onClose).toHaveBeenCalledOnce();
    expect(restoreFocus).toHaveBeenCalledOnce();
  });
  it('consumes Escape only inside the dock and restores focus', async () => {
    await render();
    const panel = container.querySelector('aside')!;
    const close = panel.querySelector<HTMLButtonElement>('header button')!;
    const outside = document.createElement('button');
    container.append(outside);
    const escape = (target: HTMLElement, isComposing = false) => {
      target.focus();
      const event = new KeyboardEvent('keydown', {
        key: 'Escape',
        bubbles: true,
        cancelable: true,
        isComposing,
      });
      target.dispatchEvent(event);
      return event.defaultPrevented;
    };
    expect(escape(outside)).toBe(false);
    const dialog = document.createElement('div');
    dialog.setAttribute('role', 'dialog');
    dialog.tabIndex = -1;
    panel.append(dialog);
    expect(escape(dialog)).toBe(false);
    expect(escape(close, true)).toBe(false);
    expect(onClose).not.toHaveBeenCalled();
    expect(restoreFocus).not.toHaveBeenCalled();
    restoreFocus.mockImplementationOnce(() => outside.focus());
    expect(escape(close)).toBe(true);
    expect(onClose).toHaveBeenCalledOnce();
    expect(restoreFocus).toHaveBeenCalledOnce();
    expect(document.activeElement).toBe(outside);
  });
  it.each(['model', 'activity'])(
    'aborts the pending sibling when the %s read rejects',
    async (kind) => {
      const model = vi.mocked(diagnostics.getStatistics);
      const activity = vi.mocked(diagnostics.getActivityStatistics!);
      const [failed, pending] =
        kind === 'model' ? [model, activity] : [activity, model];
      failed.mockRejectedValue(new Error('read failed'));
      pending.mockImplementation(() => new Promise<never>(() => {}));
      await render();
      expect(container.querySelector('[role="alert"]')?.textContent).toContain(
        'read failed',
      );
      expect(pending.mock.calls[0][1].signal?.aborted).toBe(true);
    },
  );
  it('starts reads together and cancels both on switch and unmount', async () => {
    const getStatistics = vi
      .mocked(diagnostics.getStatistics)
      .mockImplementation(() => new Promise(() => {}));
    const getActivity = vi
      .mocked(diagnostics.getActivityStatistics!)
      .mockImplementation(() => new Promise(() => {}));
    await render();
    const first = getStatistics.mock.calls[0][1].signal!;
    expect(first.aborted).toBe(false);
    expect(getActivity.mock.calls[0][1].signal).toBe(first);
    await render(true, 's2');
    expect(first.aborted).toBe(true);
    const second = getActivity.mock.calls[1][1].signal!;
    expect(second.aborted).toBe(false);
    expect(getStatistics.mock.calls[1][1].signal).toBe(second);
    await act(async () => root.render(null));
    expect(second.aborted).toBe(true);
  });
  it('restores focus when the narrow dialog closes', async () => {
    await render(false);
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
      'Usage & Time',
    );
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    });
    expect(onClose).toHaveBeenCalledOnce();
    await act(async () => root.render(null));
    await vi.waitFor(() => expect(restoreFocus).toHaveBeenCalledOnce());
  });
  it.each(['model', 'activity'])(
    'rejects foreign %s responses from custom providers',
    async (kind) => {
      if (kind === 'model')
        vi.mocked(diagnostics.getStatistics).mockResolvedValue({
          ...diagnosticStats,
          sessionId: 'other',
        });
      else
        vi.mocked(diagnostics.getActivityStatistics!).mockResolvedValue({
          ...activityStatistics,
          sessionId: 'other',
        });
      await render();
      expect(container.querySelector('[role="alert"]')).not.toBeNull();
      expect(container.textContent).not.toContain('model-a');
    },
  );
});
