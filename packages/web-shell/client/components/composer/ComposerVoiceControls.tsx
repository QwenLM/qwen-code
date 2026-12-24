/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type MutableRefObject,
  type RefObject,
} from 'react';
import type { LiveVoiceButtonHandle } from '../../live/LiveVoiceButton';
import type { VoiceButtonHandle } from '../../voice/VoiceButton';
import type {
  VoiceStatusRevision,
  VoiceWorkspaceTarget,
} from '../../voice/voice-workspace-target';
import type { CollapsedComposerVoiceBridge } from './CollapsedComposerBar';
import type { ComposerIntegrations } from './composer-integrations';
import { isCommandPrefix } from './shell-mode-input';
import { formatVoiceTranscript } from './voice-transcript-text';

export interface UseComposerVoiceBridgeOptions {
  VoiceButtonComponent: ComposerIntegrations['VoiceButton'];
  LiveVoiceButtonComponent: ComposerIntegrations['LiveVoiceButton'];
  voiceActive: boolean;
  setVoiceActive: (active: boolean) => void;
  voiceButtonRef: RefObject<VoiceButtonHandle | null>;
  prepareVoiceSubmitRef: MutableRefObject<() => Promise<void>>;
  getComposerText: () => string;
  insertComposerText: (text: string) => void;
  focusComposer: () => void;
  submitComposerText: () => void;
  isSimple: boolean;
  sessionId: string | undefined;
  atWorkspaceCwd: string | undefined;
  showVoiceToolbarAction: boolean;
  collapsedVoice?: CollapsedComposerVoiceBridge;
}

export function useComposerVoiceBridge({
  VoiceButtonComponent,
  LiveVoiceButtonComponent,
  voiceActive,
  setVoiceActive,
  voiceButtonRef,
  prepareVoiceSubmitRef,
  getComposerText,
  insertComposerText,
  focusComposer,
  submitComposerText,
  isSimple,
  sessionId,
  atWorkspaceCwd,
  showVoiceToolbarAction,
  collapsedVoice,
}: UseComposerVoiceBridgeOptions) {
  const [liveVoiceOpen, setLiveVoiceOpen] = useState(false);
  const [liveVoiceSupported, setLiveVoiceSupported] = useState(false);
  const [liveVoiceActive, setLiveVoiceActive] = useState(false);
  const [voiceAvailable, setVoiceAvailable] = useState(false);
  const liveVoiceRef = useRef<LiveVoiceButtonHandle>(null);
  const voicePortalContainer = collapsedVoice?.voicePortalContainer ?? null;
  const voicePortalContainerRef = useRef(voicePortalContainer);
  voicePortalContainerRef.current = voicePortalContainer;

  useEffect(() => {
    if (!VoiceButtonComponent) {
      setVoiceActive(false);
      setVoiceAvailable(false);
    }
  }, [VoiceButtonComponent, setVoiceActive]);

  useEffect(() => {
    if (!LiveVoiceButtonComponent) {
      setLiveVoiceOpen(false);
      setLiveVoiceSupported(false);
      setLiveVoiceActive(false);
    }
  }, [LiveVoiceButtonComponent]);

  const pendingVoiceInsertRef = useRef<{
    text: string;
    sessionId: string | undefined;
    workspaceCwd: string | undefined;
  } | null>(null);

  const insertVoiceText = useCallback(
    (text: string, focus = true) => {
      const existing = getComposerText();
      insertComposerText(formatVoiceTranscript(existing, text));
      if (focus) focusComposer();
    },
    [getComposerText, insertComposerText, focusComposer],
  );

  const submitComposerTextRef = useRef(submitComposerText);
  submitComposerTextRef.current = submitComposerText;
  const sessionIdRef = useRef(sessionId);
  sessionIdRef.current = sessionId;
  const atWorkspaceCwdRef = useRef(atWorkspaceCwd);
  atWorkspaceCwdRef.current = atWorkspaceCwd;

  const insertVoiceTextRef = useRef<
    (text: string, options?: { focus?: boolean }) => void
  >(() => {});
  // Capture snapshots onInsert; use current state and reveal the editor
  // before insertion triggers focus and textarea sizing.
  insertVoiceTextRef.current = (text, options) => {
    if (isSimple && voiceActive) {
      pendingVoiceInsertRef.current = {
        text,
        sessionId,
        workspaceCwd: atWorkspaceCwd,
      };
      setVoiceActive(false);
    } else if (voicePortalContainerRef.current) {
      insertVoiceText(text, false);
      collapsedVoice?.onTranscriptInserted?.();
    } else {
      insertVoiceText(text, options?.focus ?? true);
    }
  };

  // A send must include the active dictation: finalize the capture and
  // insert its transcript before the submit reads the draft. Insert
  // directly rather than through the deferred simple-mode path — the
  // submit follows in the same continuation, so there is no review step
  // that needs the editor revealed first.
  prepareVoiceSubmitRef.current = async () => {
    const startSessionId = sessionIdRef.current;
    const startWorkspaceCwd = atWorkspaceCwdRef.current;
    const wasCollapsed = Boolean(voicePortalContainerRef.current);
    const startDraft = getComposerText();
    const text = await voiceButtonRef.current?.flush();
    if (
      sessionIdRef.current !== startSessionId ||
      atWorkspaceCwdRef.current !== startWorkspaceCwd
    ) {
      return;
    }
    const trimmed = text?.trim();
    if (!trimmed) return;
    if (
      wasCollapsed &&
      (getComposerText() !== startDraft || isCommandPrefix(trimmed))
    ) {
      insertVoiceTextRef.current(trimmed, { focus: false });
      throw new Error('Dictation transcript requires review before sending.');
    }
    insertVoiceText(trimmed, !voicePortalContainerRef.current);
  };

  useLayoutEffect(() => {
    const pending = pendingVoiceInsertRef.current;
    if (voiceActive || !pending) return;
    pendingVoiceInsertRef.current = null;
    if (
      pending.sessionId === sessionId &&
      pending.workspaceCwd === atWorkspaceCwd
    ) {
      insertVoiceText(pending.text);
    }
  }, [voiceActive, sessionId, atWorkspaceCwd, insertVoiceText]);

  const onCollapsedVoiceStateChange = collapsedVoice?.onStateChange;
  useEffect(() => {
    onCollapsedVoiceStateChange?.({
      voiceAvailable:
        showVoiceToolbarAction &&
        Boolean(VoiceButtonComponent) &&
        voiceAvailable,
      voiceActive:
        showVoiceToolbarAction && Boolean(VoiceButtonComponent) && voiceActive,
      liveAvailable:
        showVoiceToolbarAction &&
        Boolean(LiveVoiceButtonComponent) &&
        liveVoiceSupported,
      liveActive:
        showVoiceToolbarAction &&
        Boolean(LiveVoiceButtonComponent) &&
        liveVoiceActive,
    });
  }, [
    LiveVoiceButtonComponent,
    VoiceButtonComponent,
    liveVoiceActive,
    liveVoiceSupported,
    onCollapsedVoiceStateChange,
    showVoiceToolbarAction,
    voiceActive,
    voiceAvailable,
  ]);

  const onInsertVoice = useCallback(
    (text: string, options?: { focus?: boolean }) =>
      insertVoiceTextRef.current(text, options),
    [],
  );

  const onSendCollapsedVoiceTranscript = useCallback(
    (text: string) => {
      const trimmed = text.trim();
      if (!trimmed) return;
      insertVoiceText(trimmed, false);
      submitComposerTextRef.current();
    },
    [insertVoiceText],
  );

  const canOpenMobileLiveVoice =
    liveVoiceSupported &&
    Boolean(LiveVoiceButtonComponent) &&
    showVoiceToolbarAction;

  return {
    liveVoiceOpen,
    setLiveVoiceOpen,
    liveVoiceSupported,
    setLiveVoiceSupported,
    liveVoiceActive,
    setLiveVoiceActive,
    voiceAvailable,
    setVoiceAvailable,
    liveVoiceRef,
    voicePortalContainer,
    onInsertVoice,
    onSendCollapsedVoiceTranscript,
    onMobileLiveVoice: canOpenMobileLiveVoice
      ? () => setLiveVoiceOpen(true)
      : undefined,
    onPrepareMobileLiveVoice: canOpenMobileLiveVoice
      ? () => liveVoiceRef.current?.prepareOpenFromGesture()
      : undefined,
  };
}

export interface ComposerVoiceControlsProps {
  LiveVoiceButtonComponent: ComposerIntegrations['LiveVoiceButton'];
  VoiceButtonComponent: ComposerIntegrations['VoiceButton'];
  liveVoiceRef: RefObject<LiveVoiceButtonHandle | null>;
  voiceButtonRef: RefObject<VoiceButtonHandle | null>;
  liveVoicePortalContainer?: HTMLElement | null;
  liveVoicePortalVariant?: 'sidebar' | 'collapsed';
  hideInactiveLiveTrigger: boolean;
  liveVoiceOpen: boolean;
  onLiveVoiceOpenChange: (open: boolean) => void;
  onLiveVoiceSupportedChange: (supported: boolean) => void;
  onLiveVoiceActiveChange: (active: boolean) => void;
  onLiveRequestFocusFallback: () => void;
  isSimple: boolean;
  hideSimpleVoice: boolean;
  disabled?: boolean;
  onVoiceActiveChange: (active: boolean) => void;
  onVoiceAvailableChange: (available: boolean) => void;
  voiceTarget: VoiceWorkspaceTarget | undefined;
  voiceStatusRevision?: VoiceStatusRevision;
  voicePortalContainer: HTMLElement | null;
  composerScopeKey?: string;
  sessionKey?: string;
  onCollapsedVoiceSend?: () => void;
  onCollapsedVoiceSendTranscript?: (text: string) => void;
  submitBlocked: boolean;
  submitLoading: boolean;
  onInsertVoice: (text: string, options?: { focus?: boolean }) => void;
}

export function ComposerVoiceControls({
  LiveVoiceButtonComponent,
  VoiceButtonComponent,
  liveVoiceRef,
  voiceButtonRef,
  liveVoicePortalContainer,
  liveVoicePortalVariant,
  hideInactiveLiveTrigger,
  liveVoiceOpen,
  onLiveVoiceOpenChange,
  onLiveVoiceSupportedChange,
  onLiveVoiceActiveChange,
  onLiveRequestFocusFallback,
  isSimple,
  hideSimpleVoice,
  disabled,
  onVoiceActiveChange,
  onVoiceAvailableChange,
  voiceTarget,
  voiceStatusRevision,
  voicePortalContainer,
  composerScopeKey,
  sessionKey,
  onCollapsedVoiceSend,
  onCollapsedVoiceSendTranscript,
  submitBlocked,
  submitLoading,
  onInsertVoice,
}: ComposerVoiceControlsProps): React.JSX.Element {
  return (
    <>
      {LiveVoiceButtonComponent && (
        <LiveVoiceButtonComponent
          ref={liveVoiceRef}
          portalContainer={liveVoicePortalContainer}
          portalVariant={liveVoicePortalVariant}
          hideInactiveTrigger={hideInactiveLiveTrigger}
          open={liveVoiceOpen}
          onOpenChange={onLiveVoiceOpenChange}
          onSupportedChange={onLiveVoiceSupportedChange}
          onActiveChange={onLiveVoiceActiveChange}
          onRequestFocusFallback={onLiveRequestFocusFallback}
        />
      )}
      {VoiceButtonComponent && (
        <span
          data-web-shell-simple-voice={isSimple ? '' : undefined}
          hidden={hideSimpleVoice}
          style={{
            // Inline display must not override [hidden] in simple mode.
            display: !isSimple ? 'contents' : undefined,
          }}
        >
          <VoiceButtonComponent
            key={composerScopeKey}
            ref={voiceButtonRef}
            disabled={disabled}
            onActiveChange={onVoiceActiveChange}
            onAvailableChange={onVoiceAvailableChange}
            target={voiceTarget}
            statusRevision={voiceStatusRevision}
            portalContainer={voicePortalContainer}
            portalVariant={voicePortalContainer ? 'collapsed' : undefined}
            sessionKey={sessionKey}
            onSend={voicePortalContainer ? onCollapsedVoiceSend : undefined}
            onSendTranscript={
              voicePortalContainer ? onCollapsedVoiceSendTranscript : undefined
            }
            sendDisabled={submitBlocked}
            sendLoading={submitLoading}
            onInsert={onInsertVoice}
          />
        </span>
      )}
    </>
  );
}
