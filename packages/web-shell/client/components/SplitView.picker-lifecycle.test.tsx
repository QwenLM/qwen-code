// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as React from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nProvider } from '../i18n';
import {
  createChatPaneMock,
  createDaemonReactSdkMock,
  createSplitViewCreationState,
  createUseOtherWorkspaceSessionsMock,
  createUseScopedSessionsMock,
  makeSession,
  resetProviderAttachment,
  type SplitViewCreationWorkspaceClient,
} from '../test/split-view-creation-fixtures';
import { SplitView, type SplitViewProps } from './SplitView';
import { useSplitViewBridge } from '../hooks/useSplitViewBridge';
import type { SplitViewSessionPickerProps } from './SplitViewSessionPicker';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

/* eslint-disable @typescript-eslint/no-explicit-any */
let connectionState: any;
let sessionsState: any[];
let otherSessionsState: any[];
let workspaceClient: SplitViewCreationWorkspaceClient;
let reloadPrimaryMock: ReturnType<typeof vi.fn>;
let reloadOtherMock: ReturnType<typeof vi.fn>;
let pickerProps: SplitViewSessionPickerProps | undefined;
let terminalClosedId: string | undefined;

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () =>
  createDaemonReactSdkMock({
    getConnectionState: () => connectionState,
    getWorkspaceClient: () => workspaceClient,
    getPaneSessionConnection: (sessionId) =>
      sessionId !== undefined && sessionId === terminalClosedId
        ? { status: 'disconnected', sessionId: undefined, sessionClosed: true }
        : { status: 'connected', sessionId, error: undefined },
  }),
);
vi.mock('../hooks/useScopedSessions', () =>
  createUseScopedSessionsMock({
    getSessionsState: () => sessionsState,
    getReloadPrimaryMock: () => reloadPrimaryMock,
  }),
);
vi.mock('../hooks/useOtherWorkspaceSessions', () =>
  createUseOtherWorkspaceSessionsMock({
    getOtherSessionsState: () => otherSessionsState,
    getReloadOtherMock: () => reloadOtherMock,
  }),
);
vi.mock('./ChatPane', () => createChatPaneMock());
vi.mock('./SplitViewSessionPicker', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('./SplitViewSessionPicker')>();
  return {
    ...actual,
    SplitViewSessionPicker: React.forwardRef<
      HTMLDivElement,
      SplitViewSessionPickerProps
    >(function RecordedSessionPicker(props, ref) {
      pickerProps = props;
      return <actual.SplitViewSessionPicker {...props} ref={ref} />;
    }),
  };
});
/* eslint-enable @typescript-eslint/no-explicit-any */

describe('SplitView picker and locked-workspace lifecycle', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    const state = createSplitViewCreationState();
    connectionState = state.connectionState;
    sessionsState = state.sessionsState;
    otherSessionsState = state.otherSessionsState;
    workspaceClient = state.workspaceClient;
    reloadPrimaryMock = vi.fn();
    reloadOtherMock = vi.fn();
    pickerProps = undefined;
    terminalClosedId = undefined;
    sessionStorage.clear();
    resetProviderAttachment();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    resetProviderAttachment();
    vi.restoreAllMocks();
    sessionStorage.clear();
    container.remove();
  });

  function renderSplit(props: Partial<SplitViewProps> = {}) {
    act(() => {
      root.render(
        <I18nProvider language="en">
          <SplitView onExit={vi.fn()} {...props} />
        </I18nProvider>,
      );
    });
  }

  function openPicker() {
    const trigger = container.querySelector<HTMLButtonElement>(
      'button[aria-haspopup="listbox"]',
    )!;
    expect(trigger.disabled).toBe(false);
    act(() => trigger.click());
    expect(
      container.querySelector('[data-testid="split-session-picker"]'),
    ).not.toBeNull();
    return trigger;
  }

  it('closes the picker and preserves maximization after a direct controller becomes read-only', () => {
    const paneIds = ['s1', 's2'];
    const onPanesChange = vi.fn();
    renderSplit({ sessionIds: paneIds, onPanesChange });
    act(() => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="pane-maximize"]')!
        .click();
    });
    const secondPane = container.querySelector('[data-pane-session-id="s2"]')!;
    expect(secondPane.hasAttribute('data-pane-hidden')).toBe(true);
    const trigger = openPicker();

    renderSplit({ sessionIds: paneIds });

    expect(trigger.disabled).toBe(true);
    expect(pickerProps?.disabled).toBe(true);
    expect(
      container.querySelector('[data-testid="split-session-picker"]'),
    ).toBeNull();
    act(() => pickerProps!.onSelectSession('s3'));
    expect(onPanesChange).not.toHaveBeenCalled();
    expect(secondPane.hasAttribute('data-pane-hidden')).toBe(true);
  });

  it('rejects picker actions after a real bridge writer disappears', () => {
    const paneIds = ['s1', 's2'];
    const writer = vi.fn();
    const writerRef: { current: ((ids: string[]) => void) | undefined } = {
      current: writer,
    };
    let bridge!: ReturnType<typeof useSplitViewBridge>;
    let intentRef!: NonNullable<SplitViewProps['pendingIntentIdsRef']>;

    function Harness({ canWrite }: { canWrite: boolean }) {
      writerRef.current = canWrite ? writer : undefined;
      bridge = useSplitViewBridge({
        mainView: 'split',
        overloadPaused: false,
        sessionId: paneIds[0],
        closeUsageTabsRef: { current: vi.fn() },
        splitSessionIdsRef: { current: paneIds },
        externalSplitControlled: true,
        externalSplitRequestedIds: paneIds,
        setSplitSessionIds: vi.fn(),
        setOuterSplitPanePending: vi.fn(),
        reconcileExternalSplitIntentRef: { current: undefined },
        onSplitSessionIdsChangeRef: writerRef,
      });
      intentRef = bridge.paneProps.pendingIntentIdsRef!;
      return (
        <SplitView
          {...bridge.paneProps}
          sessionIds={paneIds}
          onPanesChange={bridge.onPanesChange}
          onExit={vi.fn()}
        />
      );
    }

    act(() => root.render(<Harness canWrite={true} />));
    const trigger = openPicker();
    expect(bridge.paneProps.canAcceptNewPanes).toBe(true);
    act(() => root.render(<Harness canWrite={false} />));

    expect(bridge.paneProps.canAcceptNewPanes).toBe(false);
    expect(trigger.disabled).toBe(true);
    expect(pickerProps?.disabled).toBe(true);
    expect(
      container.querySelector('[data-testid="split-session-picker"]'),
    ).toBeNull();
    act(() => pickerProps!.onSelectSession('s3'));
    expect(intentRef.current).toEqual(paneIds);
    expect(pickerProps?.onOpenChange).toBeDefined();
    act(() => pickerProps!.onOpenChange(true));
    expect(
      container.querySelector('[data-testid="split-session-picker"]'),
    ).toBeNull();
  });

  it('prunes a pane whose provider reports an authoritative terminal close', async () => {
    const onPanesChange = vi.fn();
    renderSplit({ sessionIds: ['s1', 's2'], onPanesChange });
    await act(async () => Promise.resolve());
    terminalClosedId = 's2';
    renderSplit({ sessionIds: ['s1', 's2'], onPanesChange });
    await act(async () => Promise.resolve());
    expect(onPanesChange).toHaveBeenLastCalledWith(['s1']);
  });

  it('keeps provider identity when the known locked cwd arrives for its pane', async () => {
    const onPaneWorkspacesChange = vi.fn();
    renderSplit({
      sessionIds: ['s-locked-other'],
      workspaceCwd: '/repo/backend',
      includeOtherWorkspaces: false,
      onPaneWorkspacesChange,
    });
    const initial = container.querySelector<HTMLElement>(
      '[data-provider-session="s-locked-other"]',
    );
    expect(initial).not.toBeNull();
    expect(initial!.getAttribute('data-workspace')).toBe('/repo/backend');

    otherSessionsState = [
      makeSession('s-locked-other', 'Backend', '/repo/backend'),
    ];
    renderSplit({
      sessionIds: ['s-locked-other'],
      workspaceCwd: '/repo/backend',
      includeOtherWorkspaces: false,
      onPaneWorkspacesChange,
    });
    await act(async () => Promise.resolve());

    const resolved = container.querySelector(
      '[data-provider-session="s-locked-other"]',
    );
    expect(resolved).toBe(initial);
    expect(resolved?.getAttribute('data-workspace')).toBe('/repo/backend');
    expect(onPaneWorkspacesChange).toHaveBeenLastCalledWith(
      ['/repo/backend'],
      new Map([['s-locked-other', '/repo/backend']]),
    );
  });
});
