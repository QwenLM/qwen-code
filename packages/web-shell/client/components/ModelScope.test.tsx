// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, it, expect, vi } from 'vitest';
import { I18nProvider } from '../i18n';
import {
  isQueuedModelSwitch,
  modelScopeProps,
  useModelScope,
} from './ModelScope';
import {
  buildModelTriggerTooltip,
  ModelTriggerButton,
} from './ModelHealthBadge';
import { readModelBoundary } from '../daemon/session/model-selection';
import { normalizeDaemonEvent } from '@qwen-code/sdk/daemon';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

describe('model selection scope and turn boundary', () => {
  it('renders nothing in idle picker state and shows busy hint or pending cancel row inside the picker', () => {
    const onSelect = vi.fn();
    function Picker({
      busy,
      pending,
    }: {
      busy: boolean;
      pending?: {
        sessionId: string;
        revision: number;
        id?: string;
        modelId?: string;
      };
    }) {
      const { scopeControl, selectModel, pendingLabel, pendingNotice } =
        useModelScope(
          { busy, pending },
          onSelect,
          [{ id: 'b', label: 'Beta' }],
          false,
        );
      return (
        <>
          {scopeControl ?? <span data-no-scope />}
          <span data-pending-label>{pendingLabel ?? ''}</span>
          <span data-pending-notice>{pendingNotice ?? ''}</span>
          <button data-pick onClick={() => selectModel('x')}>
            X
          </button>
        </>
      );
    }
    const container = document.createElement('div');
    const root = createRoot(container);
    const render = (
      busy: boolean,
      pending?: {
        sessionId: string;
        revision: number;
        id?: string;
        modelId?: string;
      },
    ) =>
      act(() => {
        root.render(
          <I18nProvider language="zh-CN">
            <Picker busy={busy} pending={pending} />
          </I18nProvider>,
        );
      });
    const click = (query: string) =>
      act(() => container.querySelector<HTMLButtonElement>(query)!.click());
    try {
      // Idle with boundary support: zero extra UI inside the picker.
      render(false, { sessionId: 'a', revision: 0 });
      expect(
        container.querySelector('[data-web-shell-model-scope]'),
      ).toBeNull();
      expect(container.querySelector('[data-no-scope]')).not.toBeNull();
      expect(container.querySelector('[role=checkbox]')).toBeNull();

      // Busy without boundary support (legacy daemon): no misleading hint.
      render(true, undefined);
      expect(
        container.querySelector('[data-web-shell-model-scope]'),
      ).toBeNull();

      // Busy with boundary support and no pending intent: single-line hint.
      render(true, { sessionId: 'a', revision: 0 });
      expect(container.textContent).toContain('本轮结束后切换');
      expect(
        container.querySelector('[data-web-shell-model-pending]'),
      ).toBeNull();

      // Pending intent: compact status + cancel action inside picker, plus trigger label.
      render(true, { sessionId: 'a', revision: 1, id: 'token', modelId: 'b' });
      expect(container.textContent).toContain('下轮生效：Beta');
      expect(container.textContent).toContain('撤销切换');
      expect(container.querySelector('[data-pending-label]')?.textContent).toBe(
        'Beta',
      );
      expect(
        container.querySelector('[data-pending-notice]')?.textContent,
      ).toBe('下轮生效：Beta');

      click('[data-pick]');
      click('[data-web-shell-model-pending] button');
      expect(onSelect.mock.calls).toEqual([
        ['x'],
        ['b', { cancelPending: 'token' }],
      ]);
    } finally {
      act(() => root.unmount());
    }
  });

  it('tracks in-flight pending cancellation via scopeBusy so the popover stays open until settlement', async () => {
    let finish!: () => void;
    const onSelect = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          finish = () => resolve(true);
        }),
    );
    function Picker() {
      const { scopeControl, scopeBusy } = useModelScope(
        {
          busy: true,
          pending: { sessionId: 'a', revision: 1, id: 'token', modelId: 'b' },
        },
        onSelect,
        [{ id: 'b', label: 'Beta' }],
        false,
      );
      return (
        <>
          {scopeControl}
          <span data-scope-busy>{String(scopeBusy)}</span>
        </>
      );
    }
    const container = document.createElement('div');
    const root = createRoot(container);
    try {
      act(() => {
        root.render(
          <I18nProvider language="en">
            <Picker />
          </I18nProvider>,
        );
      });
      expect(container.querySelector('[data-scope-busy]')?.textContent).toBe(
        'false',
      );
      act(() =>
        container
          .querySelector<HTMLButtonElement>(
            '[data-web-shell-model-pending] button',
          )!
          .click(),
      );
      expect(container.querySelector('[data-scope-busy]')?.textContent).toBe(
        'true',
      );
      expect(
        container.querySelector<HTMLButtonElement>(
          '[data-web-shell-model-pending] button',
        )!.disabled,
      ).toBe(true);
      await act(async () => {
        finish();
        await Promise.resolve();
      });
      expect(container.querySelector('[data-scope-busy]')?.textContent).toBe(
        'false',
      );
    } finally {
      act(() => root.unmount());
    }
  });

  it('shows inline pending target on desktop trigger and compact dot on icon-only mobile trigger', () => {
    const container = document.createElement('div');
    const root = createRoot(container);
    try {
      act(() => {
        root.render(
          <ModelTriggerButton
            ariaLabel="Select Model: Alpha"
            chipLabel="Alpha"
            displayText="Alpha"
            pendingLabel="Beta"
            pendingNotice="Next turn: Beta"
            showModelLabel
            icon={<span />}
            health={undefined}
            language="en"
          />,
        );
      });
      const desktopBtn = container.querySelector<HTMLButtonElement>(
        '[data-web-shell-model-button]',
      )!;
      expect(
        desktopBtn.hasAttribute('data-web-shell-model-pending-trigger'),
      ).toBe(true);
      expect(desktopBtn.getAttribute('aria-label')).toBe(
        'Select Model: Alpha · Next turn: Beta',
      );
      expect(desktopBtn.getAttribute('title')).toBe('Alpha · Next turn: Beta');
      expect(
        buildModelTriggerTooltip('Alpha', undefined, 'en', 'Next turn: Beta'),
      ).toBe('Alpha · Next turn: Beta');
      expect(
        desktopBtn.querySelector('[data-web-shell-model-pending-indicator]')
          ?.textContent,
      ).toBe('Beta');
      const arrow = Array.from(desktopBtn.querySelectorAll('span')).find(
        (span) => span.textContent === '→',
      );
      expect(arrow?.className).toContain('ms-1');
      expect(arrow?.className).toContain('rtl:rotate-180');

      act(() => {
        root.render(
          <ModelTriggerButton
            ariaLabel="Select Model: Alpha"
            chipLabel="Alpha"
            displayText="Alpha"
            pendingLabel="Beta"
            pendingNotice="Next turn: Beta"
            showModelLabel={false}
            icon={<span />}
            health={undefined}
            language="en"
          />,
        );
      });
      const mobileBtn = container.querySelector<HTMLButtonElement>(
        '[data-web-shell-model-button]',
      )!;
      const dot = mobileBtn.querySelector(
        '[data-web-shell-model-pending-indicator]',
      );
      expect(dot).not.toBeNull();
      expect(dot?.textContent).toBe('');
    } finally {
      act(() => root.unmount());
    }
  });

  it('reports queued switches only when the daemon returned a pending intent', () => {
    expect(
      isQueuedModelSwitch({
        _meta: { modelBoundary: { revision: 1, id: 'token', modelId: 'b' } },
      }),
    ).toBe(true);
    expect(
      isQueuedModelSwitch({ _meta: { modelBoundary: { revision: 2 } } }),
    ).toBe(false);
    expect(isQueuedModelSwitch({ _meta: { qwenModelSwitch: {} } })).toBe(false);
    expect(isQueuedModelSwitch(undefined)).toBe(false);
  });

  it('normalizes pending model events into a typed event without transcript debug output', () => {
    expect(
      normalizeDaemonEvent({
        v: 1,
        type: 'model_pending_changed',
        data: {
          sessionId: 'session',
          epoch: 'epoch',
          revision: 1,
          id: 'intent',
          modelId: 'next-model',
        },
      } as Parameters<typeof normalizeDaemonEvent>[0]),
    ).toMatchObject([
      {
        type: 'model.pending',
        sessionId: 'session',
        epoch: 'epoch',
        revision: 1,
        id: 'intent',
        modelId: 'next-model',
      },
    ]);
  });

  it('rejects stale pending snapshots and binds boundary state to the active session', () => {
    const cleared = { sessionId: 'a', epoch: 'old', revision: 2 };
    expect(
      readModelBoundary(
        'a',
        { epoch: 'old', revision: 1, id: 'late' },
        cleared,
      ),
    ).toBe(cleared);
    expect(
      readModelBoundary('a', { epoch: 'new', revision: 0 }, cleared)?.revision,
    ).toBe(0);
    const connection = {
      status: 'connected' as const,
      sessionId: 'a',
      workspaceCwd: '/w',
    };
    expect(modelScopeProps(connection, true).modelControlsDisabled).toBeFalsy();
    expect(modelScopeProps(connection, true, true).modelControlsDisabled).toBe(
      true,
    );
    expect(
      modelScopeProps({ ...connection, modelBoundary: cleared }, false)
        .modelScope?.pending,
    ).toEqual(cleared);
    expect(
      modelScopeProps(
        {
          ...connection,
          modelBoundary: { sessionId: 'other', epoch: 'old', revision: 3 },
        },
        false,
      ).modelScope?.pending,
    ).toBeUndefined();
  });
});
