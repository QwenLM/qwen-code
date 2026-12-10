// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, useRef, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import type { DaemonConnectionState } from '../daemon/session/types';
import {
  useMobileComposerCollapseController,
  useMobileComposerCollapseState,
  type DefaultMobileComposerCollapsed,
  type MobileComposerCollapseControllerResult,
  type MobileComposerCollapseState,
} from './useMobileComposerCollapse';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

interface HarnessProps {
  defaultMobileComposerCollapsed?: DefaultMobileComposerCollapsed;
  isTouchComposer?: boolean;
  mainView?: string;
  composerVariant?: 'default' | 'simple';
  connection?: DaemonConnectionState;
  materializedSessionId?: string;
  isChatEmptyState?: boolean;
  hasCollapsibleChatContent?: boolean;
  approvalOverlayActive?: boolean;
  projectHooksApprovalActive?: boolean;
  streamingState?: string;
  sessionHasActivePrompt?: boolean;
  standaloneWriterBlocked?: boolean;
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
    const composerTextRef = useRef('');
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
    materializedSessionIdRef.current = props.materializedSessionId;
    const bottomPanelsRef = useRef<HTMLDivElement | null>(null);
    const footerRef = useRef<HTMLDivElement | null>(null);

    const result = useMobileComposerCollapseController({
      state,
      defaultMobileComposerCollapsed: defaultCollapsed,
      isTouchComposer: props.isTouchComposer ?? true,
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

    // Frame 1 (connecting): collapsed immediately, no Hide input button yet.
    expect(view.result.effectiveComposerCollapsed).toBe(true);
    expect(view.result.canCollapseMobileComposer).toBe(false);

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

  it('keeps newly materialized draft sessions expanded', () => {
    const view = renderCollapseHarness({
      defaultMobileComposerCollapsed: true,
      connection: { status: 'connected', sessionId: undefined },
      isChatEmptyState: true,
      hasCollapsibleChatContent: false,
    });
    expect(view.result.effectiveComposerCollapsed).toBe(false);

    view.rerender({
      connection: { status: 'connecting', sessionId: 'sess-new' },
      materializedSessionId: 'sess-new',
      isChatEmptyState: false,
      hasCollapsibleChatContent: false,
    });
    expect(view.result.effectiveComposerCollapsed).toBe(false);

    view.rerender({
      connection: { status: 'connected', sessionId: 'sess-new' },
      hasCollapsibleChatContent: true,
    });
    expect(view.result.effectiveComposerCollapsed).toBe(false);
  });
});
