/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from './i18n';

const mocks = vi.hoisted(() => ({
  connection: {
    sessionId: 'parent-1',
    workspaceCwd: '/ws/a',
    status: 'connected',
  } as {
    sessionId: string;
    workspaceCwd: string;
    status: string;
  },
  ownerCurrent: true,
}));

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useConnection: () => mocks.connection,
  useDaemonSessionOwnerGuard: () => ({
    capture: () => ({ isCurrent: () => mocks.ownerCurrent }),
  }),
}));

vi.mock('./components/LazyPages', () => ({
  SessionOverviewPanel: (props: {
    onOpenSessionInPanel?: (
      target: { sessionId: string; workspaceCwd: string; label: string },
      options?: { onOpened?: () => void; isCurrent?: () => boolean },
    ) => void;
  }) => (
    <div data-testid="overview-body">
      Overview
      <button
        data-testid="mock-open-panel"
        type="button"
        onClick={() =>
          props.onOpenSessionInPanel?.({
            sessionId: 'child-a1',
            workspaceCwd: '/ws/a',
            label: 'Child A1',
          })
        }
      >
        Open child
      </button>
    </div>
  ),
}));

const { ParentSubSessionOverview, useParentSubSessionOverview } = await import(
  './App-parent-sub-session-overview'
);

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

describe('useParentSubSessionOverview', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    mocks.connection = {
      sessionId: 'parent-1',
      workspaceCwd: '/ws/a',
      status: 'connected',
    };
    mocks.ownerCurrent = true;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it('stays open across a transient disconnect and closes on identity change', () => {
    let latest: ReturnType<typeof useParentSubSessionOverview> | undefined;
    function Probe({ locked }: { locked?: string }) {
      latest = useParentSubSessionOverview(false, locked);
      return null;
    }
    const trigger = document.createElement('button');
    act(() => root.render(<Probe />));
    expect(latest?.open).toBeTypeOf('function');
    act(() => latest!.open!(trigger));
    expect(latest?.dialog).toBeDefined();

    mocks.connection = { ...mocks.connection, status: 'disconnected' };
    act(() => root.render(<Probe />));
    expect(latest?.open).toBeUndefined();
    expect(latest?.dialog).toBeDefined();

    mocks.connection = { ...mocks.connection, status: 'connected' };
    act(() => root.render(<Probe />));
    expect(latest?.dialog).toBeDefined();

    act(() => root.render(<Probe locked="/ws/b" />));
    expect(latest?.dialog).toBeUndefined();

    act(() => root.render(<Probe locked="/ws/a" />));
    const reopened = document.createElement('button');
    act(() => latest!.open!(reopened));
    expect(latest?.dialog).toBeDefined();
    mocks.connection = { ...mocks.connection, sessionId: 'parent-2' };
    act(() => root.render(<Probe />));
    expect(latest?.dialog).toBeUndefined();
  });

  it('closes for a stale owner or a changed workspace', () => {
    let latest: ReturnType<typeof useParentSubSessionOverview> | undefined;
    function Probe() {
      latest = useParentSubSessionOverview(false);
      return null;
    }
    const trigger = document.createElement('button');
    act(() => root.render(<Probe />));
    act(() => latest!.open!(trigger));
    expect(latest?.dialog).toBeDefined();
    mocks.connection = { ...mocks.connection, workspaceCwd: '/ws/b' };
    act(() => root.render(<Probe />));
    expect(latest?.dialog).toBeUndefined();

    mocks.connection = { ...mocks.connection, workspaceCwd: '/ws/a' };
    act(() => root.render(<Probe />));
    expect(latest?.dialog).toBeUndefined();
    const reopened = document.createElement('button');
    act(() => latest!.open!(reopened));
    expect(latest?.dialog).toBeDefined();
    act(() => root.render(<Probe />));
    expect(latest?.dialog).toBeDefined();
    mocks.ownerCurrent = false;
    act(() => root.render(<Probe />));
    expect(latest?.dialog).toBeUndefined();
  });
});

describe('ParentSubSessionOverview focus', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    mocks.ownerCurrent = true;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it('defers closing until the side-panel open succeeds', () => {
    const close = vi.fn();
    const onOpenSessionInPanel = vi.fn();
    act(() =>
      root.render(
        <I18nProvider language="en">
          <ParentSubSessionOverview
            parent={{
              owner: { isCurrent: () => true },
              sessionId: 'parent-1',
              workspaceCwd: '/ws/a',
              trigger: document.createElement('button'),
            }}
            close={close}
            tasks={[]}
            refresh={vi.fn()}
            workspaceCwd={undefined}
            onOpenSession={vi.fn()}
            onOpenSessionInPanel={onOpenSessionInPanel}
            onReturnFocus={vi.fn()}
          />
        </I18nProvider>,
      ),
    );
    const open = document.querySelector<HTMLButtonElement>(
      '[data-testid="mock-open-panel"]',
    )!;
    act(() => open.click());
    expect(onOpenSessionInPanel).toHaveBeenCalledTimes(1);
    expect(close).not.toHaveBeenCalled();
    const options = onOpenSessionInPanel.mock.calls[0]![1] as {
      onOpened: () => void;
      isCurrent: () => boolean;
    };
    expect(options.isCurrent()).toBe(true);
    act(() => options.onOpened());
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('returns focus to the fallback when the owner is stale on close', async () => {
    const trigger = document.createElement('button');
    document.body.appendChild(trigger);
    const onReturnFocus = vi.fn();
    function Harness() {
      const [open, setOpen] = useState(true);
      if (!open) return <button data-testid="closed">closed</button>;
      return (
        <I18nProvider language="en">
          <ParentSubSessionOverview
            parent={{
              owner: { isCurrent: () => mocks.ownerCurrent },
              sessionId: 'parent-1',
              workspaceCwd: '/ws/a',
              trigger,
            }}
            close={() => setOpen(false)}
            tasks={[]}
            refresh={vi.fn()}
            workspaceCwd={undefined}
            onOpenSession={vi.fn()}
            onOpenSessionInPanel={vi.fn()}
            onReturnFocus={onReturnFocus}
          />
        </I18nProvider>
      );
    }
    act(() => root.render(<Harness />));
    expect(
      document.querySelector('[data-testid="overview-body"]'),
    ).not.toBeNull();
    mocks.ownerCurrent = false;
    const back = Array.from(document.querySelectorAll('button')).find(
      (button) => button.textContent?.toLowerCase() === 'back',
    );
    expect(back).toBeDefined();
    back!.focus();
    act(() => back!.click());
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(onReturnFocus).toHaveBeenCalledTimes(1);
    trigger.remove();
  });
});
