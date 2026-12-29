/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import { useCallback, useMemo, useState } from 'react';
import { PenLineIcon } from 'lucide-react';
import type { UseComposerCoreReturn } from '../../hooks/useComposerCore';
import type { useComposerVoiceBridge } from './ComposerVoiceControls';
import { isCommandPrefix } from './shell-mode-input';
import { formatVoiceTranscript } from './voice-transcript-text';
import styles from '../../App.module.css';

export interface CollapsedVoiceControlsState {
  voiceAvailable: boolean;
  voiceActive: boolean;
  liveAvailable: boolean;
  liveActive: boolean;
}

export interface CollapsedComposerVoiceBridge {
  livePortalVariant?: 'sidebar' | 'collapsed';
  voicePortalContainer?: HTMLElement | null;
  onTranscriptInserted?: () => void;
  onStateChange?: (state: CollapsedVoiceControlsState) => void;
}

export function useCollapsedDictation(
  core: UseComposerCoreReturn,
  bridge: ReturnType<typeof useComposerVoiceBridge>,
  collapsed: CollapsedComposerVoiceBridge | undefined,
  ordinaryMode: boolean,
) {
  const canSend =
    Boolean(bridge.voicePortalContainer) &&
    ordinaryMode &&
    !core.shellMode &&
    !core.hasAttachments &&
    !core.mobileComposer?.value &&
    !core.hasContent;

  function append(text: string, send = false) {
    const draft = core.getText();
    const submit =
      send &&
      canSend &&
      !draft &&
      !core.hasInput() &&
      !core.submitBlocked &&
      !core.submitPreparing &&
      !isCommandPrefix(text);
    // Never replace a hidden selection or focus the touch keyboard.
    core.setText(`${draft}${formatVoiceTranscript(draft, text)}`);
    if (submit) core.submit();
    else collapsed?.onTranscriptInserted?.();
  }

  const sendTranscript = core.mobileComposer
    ? (text: string) => append(text, true)
    : bridge.onSendCollapsedVoiceTranscript;
  return {
    onCollapsedVoiceSend: canSend ? core.submitText : undefined,
    onCollapsedVoiceSendTranscript: canSend ? sendTranscript : undefined,
    onInsertVoice(text: string, options?: { focus?: boolean }) {
      if (
        core.mobileComposer &&
        (bridge.voicePortalContainer || options?.focus === false)
      ) {
        append(text);
      } else {
        bridge.onInsertVoice(text, options);
      }
    },
  };
}

export const INITIAL_COLLAPSED_VOICE_CONTROLS_STATE: CollapsedVoiceControlsState =
  {
    voiceAvailable: false,
    voiceActive: false,
    liveAvailable: false,
    liveActive: false,
  };

export function useCollapsedComposerVoice({
  effectiveComposerCollapsed,
  liveVoiceSlot,
  liveVoicePageSlot,
  onTranscriptInserted,
}: {
  effectiveComposerCollapsed: boolean;
  liveVoiceSlot: HTMLDivElement | null;
  liveVoicePageSlot: HTMLDivElement | null;
  onTranscriptInserted: () => void;
}) {
  const [collapsedLiveSlot, setCollapsedLiveSlot] =
    useState<HTMLDivElement | null>(null);
  const [collapsedVoiceSlot, setCollapsedVoiceSlot] =
    useState<HTMLDivElement | null>(null);
  const [voiceState, setVoiceState] = useState<CollapsedVoiceControlsState>(
    INITIAL_COLLAPSED_VOICE_CONTROLS_STATE,
  );
  const handleStateChange = useCallback((next: CollapsedVoiceControlsState) => {
    setVoiceState((prev) =>
      prev.voiceAvailable === next.voiceAvailable &&
      prev.voiceActive === next.voiceActive &&
      prev.liveAvailable === next.liveAvailable &&
      prev.liveActive === next.liveActive
        ? prev
        : next,
    );
  }, []);
  const externalLiveSlot = liveVoiceSlot ?? liveVoicePageSlot;
  const activeCollapsedLiveSlot = effectiveComposerCollapsed
    ? collapsedLiveSlot
    : null;
  const activeCollapsedVoiceSlot = effectiveComposerCollapsed
    ? collapsedVoiceSlot
    : null;
  const liveVoicePortalContainer = externalLiveSlot ?? activeCollapsedLiveSlot;
  const livePortalVariant: 'sidebar' | 'collapsed' =
    !externalLiveSlot && activeCollapsedLiveSlot ? 'collapsed' : 'sidebar';
  const livePortaledToCollapsed =
    effectiveComposerCollapsed && !externalLiveSlot && voiceState.liveAvailable;
  const voicePortaledToCollapsed =
    effectiveComposerCollapsed && voiceState.voiceAvailable;
  const hasExtras = livePortaledToCollapsed || voicePortaledToCollapsed;
  const voiceActive = voicePortaledToCollapsed && voiceState.voiceActive;
  const liveActive = livePortaledToCollapsed && voiceState.liveActive;

  const composerBridge = useMemo<CollapsedComposerVoiceBridge>(
    () => ({
      livePortalVariant,
      voicePortalContainer: activeCollapsedVoiceSlot,
      onTranscriptInserted,
      onStateChange: handleStateChange,
    }),
    [
      activeCollapsedVoiceSlot,
      handleStateChange,
      livePortalVariant,
      onTranscriptInserted,
    ],
  );

  return {
    liveVoicePortalContainer,
    composerBridge,
    hasExtras,
    voiceActive,
    liveActive,
    setCollapsedLiveSlot,
    setCollapsedVoiceSlot,
  };
}

export interface CollapsedComposerBarProps {
  expandLabel: string;
  running: boolean;
  hasDraft: boolean;
  hasExtras: boolean;
  voiceActive: boolean;
  liveActive: boolean;
  onExpand: () => void;
  onLiveSlotChange: (element: HTMLDivElement | null) => void;
  onVoiceSlotChange: (element: HTMLDivElement | null) => void;
}

export function CollapsedComposerBar({
  expandLabel,
  running,
  hasDraft,
  hasExtras,
  voiceActive,
  liveActive,
  onExpand,
  onLiveSlotChange,
  onVoiceSlotChange,
}: CollapsedComposerBarProps): React.JSX.Element {
  return (
    <div
      className={[
        styles.collapsedComposerBar,
        hasExtras ? styles.collapsedComposerBarCapsule : undefined,
        voiceActive ? styles.collapsedComposerBarVoiceActive : undefined,
        liveActive ? styles.collapsedComposerBarLiveActive : undefined,
      ]
        .filter(Boolean)
        .join(' ')}
      data-web-shell-collapsed-composer-fab=""
      data-collapsed-multi-slot={hasExtras ? 'true' : undefined}
      data-collapsed-voice-active={voiceActive ? 'true' : undefined}
      data-collapsed-live-active={liveActive ? 'true' : undefined}
    >
      <div
        ref={onLiveSlotChange}
        className={styles.collapsedComposerSlot}
        data-web-shell-collapsed-live-slot=""
      />
      <div
        ref={onVoiceSlotChange}
        className={styles.collapsedComposerSlot}
        data-web-shell-collapsed-voice-slot=""
      />
      <button
        type="button"
        className={styles.collapsedComposerButton}
        aria-label={expandLabel}
        title={expandLabel}
        data-web-shell-collapsed-composer-expand=""
        onClick={onExpand}
      >
        {running && (
          <span
            className={styles.collapsedComposerRunningRing}
            data-web-shell-collapsed-composer-running-indicator=""
            aria-hidden="true"
          />
        )}
        <PenLineIcon
          className={styles.collapsedComposerIcon}
          aria-hidden="true"
        />
        {hasDraft && (
          <span
            className={styles.collapsedComposerDraftDot}
            data-web-shell-collapsed-composer-draft-dot=""
            aria-hidden="true"
          />
        )}
      </button>
    </div>
  );
}
