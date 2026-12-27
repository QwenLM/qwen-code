// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, useRef, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import type { DaemonStreamingState } from '../daemon/session/selectors';
import type { DaemonConnectionState } from '../daemon/session/types';
import {
  useMobileComposerCollapseController,
  useMobileComposerCollapseState,
  type DefaultMobileComposerCollapsed,
  type MobileComposerCollapseControllerResult,
  type MobileComposerCollapseState,
  type WebShellMainView,
} from './useMobileComposerCollapse';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

interface HarnessProps {
  defaultMobileComposerCollapsed?: DefaultMobileComposerCollapsed;
  isTouchComposer?: boolean;
  compactShell?: boolean;
  mainView?: WebShellMainView;
  composerVariant?: 'default' | 'simple';
  connection?: DaemonConnectionState;
  materializedSessionId?: string;
  isChatEmptyState?: boolean;
  hasCollapsibleChatContent?: boolean;
  approvalOverlayActive?: boolean;
  projectHooksApprovalActive?: boolean;
  streamingState?: DaemonStreamingState;
  sessionHasActivePrompt?: boolean;
  standaloneWriterBlocked?: boolean;
  initialComposerText?: string;
  queuedShellCommandsCount?: number;
}

const mounted: Array<{ root: Root; container: HTMLElement }> = [];

afterEach(() => {
  while (mounted.length > 0) {
    const item = mounted.pop()!;
    act(() => item.root.unmount());
    item.container.remove();
  }
});

function renderCollapseHarness(initialProps: HarnessProps) {
  let latestState!: MobileComposerCollapseState;
  let latestResult!: MobileComposerCollapseControllerResult;

  function Harness(props: HarnessProps) {
    const defaultCollapsed = props.defaultMobileComposerCollapsed ?? false;
    const composerTextRef = useRef(props.initialComposerText ?? '');
    if (props.initialComposerText !== undefined) {
      composerTextRef.current = props.initialComposerText;
    }
    const [hasComposerText, setHasComposerText] = useState(false);
    const effectiveComposerCollapsedRef = useRef(false);
    const state = useMobileComposerCollapseState({
      defaultMobileComposerCollapsed: defaultCollapsed,
      composerTextRef,
      hasComposerText,
      setHasComposerText,
      effectiveComposerCollapsedRef,
    });
    const materializedSessionIdRef = useRef<string | undefined>(
      props.materializedSessionId,
    );
    const prevMaterializedPropRef = useRef<string | undefined>(
      props.materializedSessionId,
    );
    if (prevMaterializedPropRef.current !== props.materializedSessionId) {
      prevMaterializedPropRef.current = props.materializedSessionId;
      materializedSessionIdRef.current = props.materializedSessionId;
    }
    const bottomPanelsRef = useRef<HTMLDivElement | null>(null);
    const footerRef = useRef<HTMLDivElement | null>(null);

    const result = useMobileComposerCollapseController({
      state,
      defaultMobileComposerCollapsed: defaultCollapsed,
      isTouchComposer: props.isTouchComposer ?? true,
      compactShell: props.compactShell ?? true,
      mainView: props.mainView ?? 'chat',
      composerVariant: props.composerVariant ?? 'default',
      connection: props.connection ?? {
        status: 'connected',
        sessionId: 'sess-1',
      },
      materializedSessionIdRef,
      isChatEmptyState: props.isChatEmptyState ?? false,
      hasCollapsibleChatContent: props.hasCollapsibleChatContent ?? true,
      approvalOverlayActive: props.approvalOverlayActive ?? false,
      projectHooksApprovalActive: props.projectHooksApprovalActive ?? false,
      streamingState: props.streamingState ?? 'idle',
      sessionHasActivePrompt: props.sessionHasActivePrompt ?? false,
      standaloneWriterBlocked: props.standaloneWriterBlocked ?? false,
      standaloneCreationRecovery: undefined,
      standaloneDirectoryErrorCode: undefined,
      sessionLimitReached: false,
      workspaceContextActive: false,
      hasComposerAttachments: false,
      queuedPromptsCount: 0,
      queuedShellCommandsCount: props.queuedShellCommandsCount ?? 0,
      liveVoiceSlot: null,
      liveVoicePageSlot: null,
      showBottomPanels: false,
      hasBtwMessage: false,
      canScrollMessageListToBottom: false,
      bottomPanelsRef,
      footerRef,
    });

    latestState = state;
    latestResult = result;
    return null;
  }

  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  mounted.push({ root, container });

  let currentProps = initialProps;
  act(() => {
    root.render(<Harness {...currentProps} />);
  });

  return {
    get state() {
      return latestState;
    },
    get result() {
      return latestResult;
    },
    rerender(patch: Partial<HarnessProps>) {
      currentProps = { ...currentProps, ...patch };
      act(() => {
        root.render(<Harness {...currentProps} />);
      });
    },
  };
}

describe('useMobileComposerCollapse', () => {
  it('stays collapsed from first paint during connecting/loadingTranscript/catchingUp and settles expanded if empty', () => {
    const view = renderCollapseHarness({
      defaultMobileComposerCollapsed: true,
      connection: { status: 'connecting', sessionId: 'sess-async' },
      isChatEmptyState: false,
      hasCollapsibleChatContent: false,
    });

    // Frame 1 (connecting): collapsed immediately and still collapsible if the
    // user expands during load.
    expect(view.result.effectiveComposerCollapsed).toBe(true);
    expect(view.result.canCollapseMobileComposer).toBe(true);

    // Expanding during load exposes re-collapse cleanly before replay settles.
    act(() => {
      view.state.expandMobileComposerIfCollapsed();
    });
    expect(view.result.effectiveComposerCollapsed).toBe(false);
    expect(view.result.canCollapseMobileComposer).toBe(true);
    act(() => {
      view.state.collapseMobileComposer();
    });
    expect(view.result.effectiveComposerCollapsed).toBe(true);

    // Frame 2 (loadingTranscript): stays collapsed.
    view.rerender({
      connection: {
        status: 'connecting',
        sessionId: 'sess-async',
        loadingTranscript: true,
      },
    });
    expect(view.result.effectiveComposerCollapsed).toBe(true);

    // Frame 3 (catchingUp): stays collapsed.
    view.rerender({
      connection: {
        status: 'connected',
        sessionId: 'sess-async',
        loadingTranscript: false,
        catchingUp: true,
      },
    });
    expect(view.result.effectiveComposerCollapsed).toBe(true);

    // Frame 4 (settled empty): expands and clears mobileComposerCollapsed so a
    // subsequent first message from any path keeps the composer expanded.
    view.rerender({
      connection: {
        status: 'connected',
        sessionId: 'sess-async',
        loadingTranscript: false,
        catchingUp: false,
      },
      hasCollapsibleChatContent: false,
    });
    expect(view.result.effectiveComposerCollapsed).toBe(false);
    expect(view.state.mobileComposerCollapsed).toBe(false);

    view.rerender({ hasCollapsibleChatContent: true });
    expect(view.result.effectiveComposerCollapsed).toBe(false);
  });

  it('switches defaultMobileComposerCollapsed symmetrically in both directions at runtime', () => {
    const view = renderCollapseHarness({
      defaultMobileComposerCollapsed: true,
      connection: { status: 'connected', sessionId: 'sess-1' },
      hasCollapsibleChatContent: true,
    });
    expect(view.result.effectiveComposerCollapsed).toBe(true);

    view.rerender({ defaultMobileComposerCollapsed: false });
    expect(view.result.effectiveComposerCollapsed).toBe(false);

    view.rerender({ defaultMobileComposerCollapsed: true });
    expect(view.result.effectiveComposerCollapsed).toBe(true);

    // On an empty welcome view, 'always' -> true/false expands and -> 'always' collapses.
    view.rerender({
      defaultMobileComposerCollapsed: 'always',
      connection: { status: 'connected', sessionId: undefined },
      isChatEmptyState: true,
      hasCollapsibleChatContent: false,
    });
    expect(view.result.effectiveComposerCollapsed).toBe(true);

    view.rerender({ defaultMobileComposerCollapsed: true });
    expect(view.result.effectiveComposerCollapsed).toBe(false);

    view.rerender({ defaultMobileComposerCollapsed: 'always' });
    expect(view.result.effectiveComposerCollapsed).toBe(true);

    view.rerender({ defaultMobileComposerCollapsed: false });
    expect(view.result.effectiveComposerCollapsed).toBe(false);
  });

  it('expands on session switch when a blocking alert is already active and preserves /clear collapse under always', () => {
    const view = renderCollapseHarness({
      defaultMobileComposerCollapsed: 'always',
      connection: {
        status: 'connected',
        sessionId: 'sess-1',
        runtimeStopped: true,
      },
      hasCollapsibleChatContent: true,
    });
    // Initial active blocking alert expands on mount.
    expect(view.result.effectiveComposerCollapsed).toBe(false);

    // User manually re-collapses on sess-1, then switches to sess-2 which is
    // also stopped (no rising edge on runtimeStopped) -> still expands.
    act(() => {
      view.state.collapseMobileComposer();
    });
    expect(view.result.effectiveComposerCollapsed).toBe(true);

    view.rerender({
      connection: {
        status: 'connected',
        sessionId: 'sess-2',
        runtimeStopped: true,
      },
    });
    expect(view.result.effectiveComposerCollapsed).toBe(false);

    // Healthy session under 'always' stays collapsed through /clear.
    view.rerender({
      connection: {
        status: 'connected',
        sessionId: 'sess-3',
        runtimeStopped: false,
      },
      hasCollapsibleChatContent: true,
    });
    expect(view.result.effectiveComposerCollapsed).toBe(true);

    view.rerender({ hasCollapsibleChatContent: false });
    expect(view.result.effectiveComposerCollapsed).toBe(true);
  });

  it('keeps newly materialized draft sessions expanded across intervening renders and consumes the ref once', () => {
    const view = renderCollapseHarness({
      defaultMobileComposerCollapsed: true,
      connection: { status: 'connected', sessionId: undefined },
      isChatEmptyState: true,
      hasCollapsibleChatContent: false,
    });
    expect(view.result.effectiveComposerCollapsed).toBe(false);

    // Intervening session-less render after allocation must not clear the ref.
    view.rerender({
      connection: { status: 'connected', sessionId: undefined },
      materializedSessionId: 'sess-new',
      isChatEmptyState: false,
      hasCollapsibleChatContent: true,
    });
    expect(view.result.effectiveComposerCollapsed).toBe(false);

    view.rerender({
      connection: { status: 'connecting', sessionId: 'sess-new' },
      isChatEmptyState: false,
      hasCollapsibleChatContent: true,
    });
    expect(view.result.effectiveComposerCollapsed).toBe(false);

    view.rerender({
      connection: { status: 'connected', sessionId: 'sess-new' },
      hasCollapsibleChatContent: true,
    });
    expect(view.result.effectiveComposerCollapsed).toBe(false);

    // Navigating away and back to sess-new must collapse it as an existing
    // session because the materialization ref was consumed on entry.
    view.rerender({
      connection: { status: 'connected', sessionId: 'sess-other' },
      hasCollapsibleChatContent: true,
    });
    expect(view.result.effectiveComposerCollapsed).toBe(true);

    act(() => {
      view.state.expandMobileComposerIfCollapsed();
    });
    expect(view.result.effectiveComposerCollapsed).toBe(false);

    view.rerender({
      connection: { status: 'connected', sessionId: 'sess-new' },
      hasCollapsibleChatContent: true,
    });
    expect(view.result.effectiveComposerCollapsed).toBe(true);
  });

  it('re-collapses on same-mount switch to a still-loading session, disables outside main chat, resyncs draft text, and scopes welcome inset to compactShell', () => {
    // R4-12: same-mount switch under boolean `true` into a session that has no
    // content yet (hasCollapsibleChatContent: false) while loadingTranscript is
    // true must re-collapse immediately via `|| isLoadingSessionTranscript`.
    const view = renderCollapseHarness({
      defaultMobileComposerCollapsed: true,
      connection: { status: 'connected', sessionId: 'sess-a' },
      hasCollapsibleChatContent: true,
      compactShell: true,
    });
    expect(view.result.effectiveComposerCollapsed).toBe(true);
    expect(
      (view.result.mobileWelcomeContentStyle as Record<string, string>)[
        '--web-shell-bottom-panel-inset'
      ],
    ).toBe('0px');

    // R4-1: on wider touch shells (!compactShell), .mobileWelcomeGroup uses
    // display: contents so mobileWelcomeContentStyle must NOT zero out the
    // 56px bottom clearance consumed by MessageList.
    view.rerender({ compactShell: false });
    expect(
      (view.result.mobileWelcomeContentStyle as Record<string, string>)[
        '--web-shell-bottom-panel-inset'
      ],
    ).toBe('56px');

    act(() => {
      view.state.expandMobileComposerIfCollapsed();
    });
    expect(view.result.effectiveComposerCollapsed).toBe(false);

    // Switch to sess-b while transcript is still loading (no content yet).
    view.rerender({
      connection: {
        status: 'connecting',
        sessionId: 'sess-b',
        loadingTranscript: true,
      },
      hasCollapsibleChatContent: false,
      initialComposerText: 'unsent draft before switch',
    });
    expect(view.result.canCollapseMobileComposer).toBe(true);
    expect(view.result.effectiveComposerCollapsed).toBe(true);
    // Resync layout effect syncs hasComposerDraft from composerTextRef when
    // programmatic collapse runs without collapseMobileComposer().
    expect(view.result.hasComposerDraft).toBe(true);

    // Once sess-b replay populates, it remains collapsed.
    view.rerender({
      connection: {
        status: 'connected',
        sessionId: 'sess-b',
        loadingTranscript: false,
      },
      hasCollapsibleChatContent: true,
    });
    expect(view.result.effectiveComposerCollapsed).toBe(true);

    // R4-13: outside main chat (e.g. split view), collapse is completely disabled.
    view.rerender({
      defaultMobileComposerCollapsed: 'always',
      mainView: 'split',
    });
    expect(view.result.canCollapseMobileComposer).toBe(false);
    expect(view.result.effectiveComposerCollapsed).toBe(false);

    // Blocking alert active when entering empty state under 'always' expands.
    view.rerender({
      mainView: 'chat',
      connection: { status: 'connected', sessionId: undefined },
      isChatEmptyState: true,
      hasCollapsibleChatContent: false,
      standaloneWriterBlocked: true,
    });
    expect(view.result.effectiveComposerCollapsed).toBe(false);

    // R4-2: default hosts (defaultMobileComposerCollapsed: false) must NOT
    // expose collapse eligibility during transcript loading while there is no
    // collapsible content yet.
    view.rerender({
      defaultMobileComposerCollapsed: false,
      connection: {
        status: 'connecting',
        sessionId: 'sess-loading-default-host',
      },
      isChatEmptyState: false,
      hasCollapsibleChatContent: false,
      standaloneWriterBlocked: false,
    });
    expect(view.result.canCollapseMobileComposer).toBe(false);
    expect(view.result.effectiveComposerCollapsed).toBe(false);
  });

  it('counts queued shell commands as draft content while collapsed', () => {
    const view = renderCollapseHarness({
      defaultMobileComposerCollapsed: true,
      hasCollapsibleChatContent: true,
    });
    expect(view.result.hasComposerDraft).toBe(false);

    view.rerender({ queuedShellCommandsCount: 1 });
    expect(view.result.hasComposerDraft).toBe(true);
    expect(view.result.collapsedComposerExpandLabelKey).toBe(
      'composerMobile.expandComposerWithDraft',
    );
  });
});
