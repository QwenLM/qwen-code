/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  type CSSProperties,
  type Dispatch,
  type MutableRefObject,
  type RefObject,
  type SetStateAction,
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useCollapsedComposerVoice } from '../components/composer/CollapsedComposerBar';
import type { DaemonStreamingState } from '../daemon/session/selectors';
import type {
  DaemonConnectionState,
  DaemonStandaloneConnectionState,
} from '../daemon/session/types';

export type DefaultMobileComposerCollapsed = boolean | 'always';

export type WebShellMainView =
  | 'chat'
  | 'cockpit'
  | 'scheduledTasks'
  | 'prWatches'
  | 'workflows'
  | 'goals'
  | 'artifacts'
  | 'split';

export type CollapsedComposerExpandLabelKey =
  | 'composerMobile.expandComposer'
  | 'composerMobile.expandComposerWithDraft'
  | 'composerMobile.expandComposerRunning'
  | 'composerMobile.expandComposerRunningWithDraft';

const BOTTOM_PANEL_GAP_PX = 6;
const BOTTOM_PANEL_FALLBACK_INSET_PX = 40;
const COLLAPSED_COMPOSER_INSET_PX = 56;
const COLLAPSED_SCROLL_CLEARANCE_PX = 42;

export interface MobileComposerCollapseStateOptions {
  defaultMobileComposerCollapsed: DefaultMobileComposerCollapsed;
  composerTextRef: RefObject<string>;
  hasComposerText: boolean;
  setHasComposerText: Dispatch<SetStateAction<boolean>>;
  effectiveComposerCollapsedRef: MutableRefObject<boolean>;
}

export interface MobileComposerCollapseState {
  mobileComposerCollapsed: boolean;
  setMobileComposerCollapsed: Dispatch<SetStateAction<boolean>>;
  effectiveComposerCollapsedRef: MutableRefObject<boolean>;
  composerTextRef: RefObject<string>;
  hasComposerText: boolean;
  setHasComposerText: Dispatch<SetStateAction<boolean>>;
  collapseMobileComposer: () => void;
  expandMobileComposerIfCollapsed: () => void;
}

export function useMobileComposerCollapseState({
  defaultMobileComposerCollapsed,
  composerTextRef,
  hasComposerText,
  setHasComposerText,
  effectiveComposerCollapsedRef,
}: MobileComposerCollapseStateOptions): MobileComposerCollapseState {
  const [mobileComposerCollapsed, setMobileComposerCollapsed] = useState(
    Boolean(defaultMobileComposerCollapsed),
  );

  const collapseMobileComposer = useCallback(() => {
    setHasComposerText(composerTextRef.current.trim().length > 0);
    setMobileComposerCollapsed(true);
  }, [composerTextRef, setHasComposerText]);

  const expandMobileComposerIfCollapsed = useCallback(() => {
    effectiveComposerCollapsedRef.current = false;
    setMobileComposerCollapsed(false);
  }, [effectiveComposerCollapsedRef]);

  return {
    mobileComposerCollapsed,
    setMobileComposerCollapsed,
    effectiveComposerCollapsedRef,
    composerTextRef,
    hasComposerText,
    setHasComposerText,
    collapseMobileComposer,
    expandMobileComposerIfCollapsed,
  };
}

export interface MobileComposerCollapseControllerOptions {
  state: MobileComposerCollapseState;
  defaultMobileComposerCollapsed: DefaultMobileComposerCollapsed;
  isTouchComposer: boolean;
  compactShell: boolean;
  mainView: WebShellMainView;
  composerVariant: 'default' | 'simple';
  connection: DaemonConnectionState;
  materializedSessionIdRef: MutableRefObject<string | undefined>;
  isChatEmptyState: boolean;
  hasCollapsibleChatContent: boolean;
  approvalOverlayActive: boolean;
  projectHooksApprovalActive: boolean;
  streamingState: DaemonStreamingState;
  sessionHasActivePrompt: boolean;
  standaloneWriterBlocked: boolean;
  standaloneCreationRecovery: DaemonStandaloneConnectionState['creationRecovery'];
  standaloneDirectoryErrorCode: DaemonStandaloneConnectionState['errorCode'];
  sessionLimitReached: boolean;
  workspaceContextActive: boolean;
  hasComposerAttachments: boolean | null;
  queuedPromptsCount: number;
  queuedShellCommandsCount: number;
  liveVoiceSlot: HTMLDivElement | null;
  liveVoicePageSlot: HTMLDivElement | null;
  showBottomPanels: boolean;
  hasBtwMessage: boolean;
  canScrollMessageListToBottom: boolean;
  bottomPanelsRef: RefObject<HTMLDivElement | null>;
  footerRef: RefObject<HTMLDivElement | null>;
}

export interface MobileComposerCollapseControllerResult {
  canCollapseMobileComposer: boolean;
  effectiveComposerCollapsed: boolean;
  collapsedComposerVoice: ReturnType<typeof useCollapsedComposerVoice>;
  hasComposerDraft: boolean;
  collapsedComposerRunning: boolean;
  collapsedComposerExpandLabelKey: CollapsedComposerExpandLabelKey;
  bottomPanelInset: number;
  contentStyle: CSSProperties;
  mobileWelcomeContentStyle: CSSProperties;
}

export function useMobileComposerCollapseController({
  state,
  defaultMobileComposerCollapsed,
  isTouchComposer,
  compactShell,
  mainView,
  composerVariant,
  connection,
  materializedSessionIdRef,
  isChatEmptyState,
  hasCollapsibleChatContent,
  approvalOverlayActive,
  projectHooksApprovalActive,
  streamingState,
  sessionHasActivePrompt,
  standaloneWriterBlocked,
  standaloneCreationRecovery,
  standaloneDirectoryErrorCode,
  sessionLimitReached,
  workspaceContextActive,
  hasComposerAttachments,
  queuedPromptsCount,
  queuedShellCommandsCount,
  liveVoiceSlot,
  liveVoicePageSlot,
  showBottomPanels,
  hasBtwMessage,
  canScrollMessageListToBottom,
  bottomPanelsRef,
  footerRef,
}: MobileComposerCollapseControllerOptions): MobileComposerCollapseControllerResult {
  const {
    mobileComposerCollapsed,
    setMobileComposerCollapsed,
    effectiveComposerCollapsedRef,
    composerTextRef,
    hasComposerText,
    setHasComposerText,
    expandMobileComposerIfCollapsed,
  } = state;

  const defaultCollapsedEnabled = Boolean(defaultMobileComposerCollapsed);
  const collapseOnEmpty = defaultMobileComposerCollapsed === 'always';
  const isLoadingSessionTranscript =
    Boolean(connection.sessionId) &&
    (connection.status === 'connecting' ||
      Boolean(connection.loadingTranscript) ||
      Boolean(connection.catchingUp));

  const baseEligible =
    isTouchComposer && mainView === 'chat' && composerVariant !== 'simple';
  // Keep an existing session collapsible & collapsed while its transcript is
  // loading so opt-in hosts render directly in reading mode from first paint
  // without flashing the expanded 3-row composer before replay lands, and
  // users who expand during load can still re-collapse.
  const hasCollapsibleSurface =
    collapseOnEmpty ||
    (!isChatEmptyState &&
      (hasCollapsibleChatContent ||
        (defaultCollapsedEnabled && isLoadingSessionTranscript)));
  const canCollapseMobileComposer = baseEligible && hasCollapsibleSurface;
  const effectiveComposerCollapsed =
    canCollapseMobileComposer &&
    mobileComposerCollapsed &&
    !approvalOverlayActive &&
    !projectHooksApprovalActive;
  effectiveComposerCollapsedRef.current = effectiveComposerCollapsed;

  useLayoutEffect(() => {
    if (effectiveComposerCollapsed) {
      setHasComposerText(composerTextRef.current.trim().length > 0);
    }
  }, [composerTextRef, effectiveComposerCollapsed, setHasComposerText]);

  const collapsedComposerVoice = useCollapsedComposerVoice({
    effectiveComposerCollapsed,
    liveVoiceSlot,
    liveVoicePageSlot,
    onTranscriptInserted: expandMobileComposerIfCollapsed,
  });

  const collapsedComposerInset = effectiveComposerCollapsed
    ? COLLAPSED_COMPOSER_INSET_PX
    : 0;
  const hasComposerDraft =
    hasComposerText ||
    Boolean(hasComposerAttachments) ||
    queuedPromptsCount > 0 ||
    queuedShellCommandsCount > 0;
  const collapsedComposerRunning =
    streamingState !== 'idle' || sessionHasActivePrompt;
  const collapsedComposerExpandLabelKey: CollapsedComposerExpandLabelKey =
    collapsedComposerRunning
      ? hasComposerDraft
        ? 'composerMobile.expandComposerRunningWithDraft'
        : 'composerMobile.expandComposerRunning'
      : hasComposerDraft
        ? 'composerMobile.expandComposerWithDraft'
        : 'composerMobile.expandComposer';

  const composerRecoveryActionable =
    connection.status === 'connected' &&
    !connection.loadingTranscript &&
    !connection.catchingUp &&
    Boolean(connection.sessionId) &&
    connection.context?.sessionId === connection.sessionId &&
    streamingState === 'idle' &&
    Boolean(
      connection.context?.recovery &&
        connection.context.recovery.kind !== 'clean' &&
        (connection.context.recovery.canContinue ||
          connection.context.recovery.kind === 'degraded_history'),
    );
  const composerBlockingAlertActive =
    Boolean(connection.runtimeStopped) ||
    standaloneWriterBlocked ||
    Boolean(standaloneCreationRecovery) ||
    standaloneDirectoryErrorCode === 'working_directory_missing' ||
    standaloneDirectoryErrorCode === 'working_directory_compromised' ||
    (sessionLimitReached && workspaceContextActive) ||
    composerRecoveryActionable;

  const prevSessionIdRef = useRef(connection.sessionId);
  const prevIsChatEmptyStateRef = useRef(isChatEmptyState);
  const prevDefaultCollapsedRef = useRef(defaultMobileComposerCollapsed);
  useLayoutEffect(() => {
    const prevSessionId = prevSessionIdRef.current;
    prevSessionIdRef.current = connection.sessionId;
    const prevIsChatEmptyState = prevIsChatEmptyStateRef.current;
    prevIsChatEmptyStateRef.current = isChatEmptyState;
    const prevDefaultCollapsed = prevDefaultCollapsedRef.current;
    prevDefaultCollapsedRef.current = defaultMobileComposerCollapsed;

    const sessionChanged = prevSessionId !== connection.sessionId;
    const materializedFromDraft =
      sessionChanged &&
      connection.sessionId !== undefined &&
      connection.sessionId === materializedSessionIdRef.current;
    if (sessionChanged) {
      materializedSessionIdRef.current = undefined;
    }
    const enteredEmptyState = !prevIsChatEmptyState && isChatEmptyState;
    const defaultChanged =
      prevDefaultCollapsed !== defaultMobileComposerCollapsed;

    if (isChatEmptyState) {
      if (!collapseOnEmpty) {
        expandMobileComposerIfCollapsed();
      } else if (sessionChanged || enteredEmptyState || defaultChanged) {
        if (!composerBlockingAlertActive) {
          setMobileComposerCollapsed(true);
        } else {
          expandMobileComposerIfCollapsed();
        }
      }
      return;
    }

    if (sessionChanged) {
      if (
        defaultCollapsedEnabled &&
        !materializedFromDraft &&
        !composerBlockingAlertActive &&
        (collapseOnEmpty ||
          hasCollapsibleChatContent ||
          isLoadingSessionTranscript)
      ) {
        setMobileComposerCollapsed(true);
      } else {
        expandMobileComposerIfCollapsed();
      }
      return;
    }

    if (defaultChanged) {
      if (
        defaultCollapsedEnabled &&
        !composerBlockingAlertActive &&
        (collapseOnEmpty ||
          hasCollapsibleChatContent ||
          isLoadingSessionTranscript)
      ) {
        setMobileComposerCollapsed(true);
      } else {
        expandMobileComposerIfCollapsed();
      }
      return;
    }

    // When empty sessions cannot stay collapsed, clear the collapsed flag once
    // a non-loading session has no collapsible content (for example after
    // /clear or when an existing session finishes loading empty). That also
    // guarantees any subsequent first prompt (/plan, normal send, or remote
    // turn) into that visibly expanded session keeps the composer expanded.
    if (
      !collapseOnEmpty &&
      !isLoadingSessionTranscript &&
      !hasCollapsibleChatContent
    ) {
      expandMobileComposerIfCollapsed();
    }
  }, [
    connection.sessionId,
    materializedSessionIdRef,
    isChatEmptyState,
    hasCollapsibleChatContent,
    isLoadingSessionTranscript,
    defaultMobileComposerCollapsed,
    defaultCollapsedEnabled,
    collapseOnEmpty,
    composerBlockingAlertActive,
    setMobileComposerCollapsed,
    expandMobileComposerIfCollapsed,
  ]);

  const prevComposerBlockingAlertRef = useRef(false);
  useLayoutEffect(() => {
    const wasActive = prevComposerBlockingAlertRef.current;
    prevComposerBlockingAlertRef.current = composerBlockingAlertActive;
    if (!wasActive && composerBlockingAlertActive) {
      expandMobileComposerIfCollapsed();
    }
  }, [composerBlockingAlertActive, expandMobileComposerIfCollapsed]);

  const [bottomPanelInset, setBottomPanelInset] = useState(0);
  const [bottomPanelHeight, setBottomPanelHeight] = useState(0);
  useLayoutEffect(() => {
    if (!showBottomPanels) {
      setBottomPanelInset(hasBtwMessage ? 0 : collapsedComposerInset);
      setBottomPanelHeight(0);
      return;
    }
    const node = bottomPanelsRef.current;
    const fallbackInset =
      BOTTOM_PANEL_FALLBACK_INSET_PX + collapsedComposerInset;
    if (!node) {
      setBottomPanelInset(fallbackInset);
      setBottomPanelHeight(0);
      return;
    }
    const updateInset = () => {
      const footer = footerRef.current;
      const panelRect = node.getBoundingClientRect();
      const footerRect = footer?.getBoundingClientRect();
      const panelHeight = Math.ceil(panelRect.height);
      const overlapAboveFooter = footerRect
        ? Math.max(0, footerRect.top - panelRect.top)
        : panelHeight + BOTTOM_PANEL_GAP_PX + collapsedComposerInset;
      setBottomPanelHeight(panelHeight);
      setBottomPanelInset(
        Math.max(fallbackInset, Math.ceil(overlapAboveFooter)),
      );
    };
    updateInset();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(updateInset);
    observer.observe(node);
    if (footerRef.current) observer.observe(footerRef.current);
    return () => observer.disconnect();
  }, [
    bottomPanelsRef,
    collapsedComposerInset,
    footerRef,
    hasBtwMessage,
    showBottomPanels,
  ]);

  const collapsedScrollClearance =
    effectiveComposerCollapsed &&
    canScrollMessageListToBottom &&
    !showBottomPanels
      ? COLLAPSED_SCROLL_CLEARANCE_PX
      : 0;

  const contentStyle = useMemo(
    () =>
      ({
        '--web-shell-bottom-panel-inset': `${bottomPanelInset}px`,
        '--web-shell-bottom-panel-height': `${bottomPanelHeight}px`,
        '--web-shell-bottom-panel-gap': `${BOTTOM_PANEL_GAP_PX}px`,
        '--web-shell-collapsed-composer-inset': `${collapsedComposerInset}px`,
        '--web-shell-collapsed-scroll-clearance': `${collapsedScrollClearance}px`,
      }) as CSSProperties,
    [
      bottomPanelHeight,
      bottomPanelInset,
      collapsedComposerInset,
      collapsedScrollClearance,
    ],
  );

  // When compactShell renders .mobileWelcomeGroup as a flex box with the
  // welcome footer below the header, the bottom clearance belongs on the outer
  // group rather than on MessageList between welcomeHeader and welcomeFooter.
  // On wider touch viewports (!compactShell), .mobileWelcomeGroup uses
  // display: contents, so MessageList keeps --web-shell-bottom-panel-inset.
  const mobileWelcomeContentStyle = useMemo(
    () =>
      effectiveComposerCollapsed && compactShell
        ? ({
            ...contentStyle,
            '--web-shell-bottom-panel-inset': '0px',
          } as CSSProperties)
        : contentStyle,
    [compactShell, contentStyle, effectiveComposerCollapsed],
  );

  return {
    canCollapseMobileComposer,
    effectiveComposerCollapsed,
    collapsedComposerVoice,
    hasComposerDraft,
    collapsedComposerRunning,
    collapsedComposerExpandLabelKey,
    bottomPanelInset,
    contentStyle,
    mobileWelcomeContentStyle,
  };
}
