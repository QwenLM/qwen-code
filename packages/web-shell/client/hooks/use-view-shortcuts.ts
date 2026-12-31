/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect } from 'react';
import type { ArtifactPanelTab } from '../components/artifacts/ArtifactPanel';
import {
  isActiveSplitPanePending,
  resolveTerminalShortcutOpen,
  type ActiveSplitPane,
} from '../components/artifacts/terminal-shortcut-state';
import type { TerminalTabTarget } from '../components/artifacts/terminal-tabs';
import { hasOpenModalSurface, isEditableTarget } from '../utils/dom';
import { isWebTerminalTarget } from './use-chat-shortcuts';

export function useViewShortcuts({
  webTerminalAvailable,
  managedModeRef,
  modalDialogOpen,
  activePanelRef,
  mainViewRef,
  pendingApproval,
  panelStateKey,
  artifactPanelRestoredSessionKeyRef,
  artifactPanelOpenRef,
  artifactPanelTabsRef,
  activeArtifactPanelTabIdRef,
  activeSplitPaneRef,
  splitPendingSessionIdsRef,
  artifactPanelFullscreen,
  closeArtifactPanel,
  openTerminalTab,
  handleSplitExit,
  openSessionsOverviewFromSidebar,
  openSplitViewFromSidebar,
  portalRoot,
  sessionsOverviewHotkeyAvailable,
  splitViewHotkeyAvailable,
}: {
  webTerminalAvailable: boolean;
  managedModeRef: { readonly current: boolean };
  modalDialogOpen: boolean;
  activePanelRef: { readonly current: unknown };
  mainViewRef: { readonly current: string };
  pendingApproval: unknown;
  panelStateKey: string | undefined;
  artifactPanelRestoredSessionKeyRef: { readonly current: string | undefined };
  artifactPanelOpenRef: { readonly current: boolean };
  artifactPanelTabsRef: { readonly current: ArtifactPanelTab[] };
  activeArtifactPanelTabIdRef: { readonly current: string | null };
  activeSplitPaneRef: { readonly current: ActiveSplitPane | undefined };
  splitPendingSessionIdsRef: { readonly current: readonly string[] };
  artifactPanelFullscreen: boolean;
  closeArtifactPanel: () => void;
  openTerminalTab: (target?: TerminalTabTarget) => void;
  handleSplitExit: () => void;
  openSessionsOverviewFromSidebar: () => void;
  openSplitViewFromSidebar: () => void;
  portalRoot: HTMLElement | null;
  sessionsOverviewHotkeyAvailable: boolean;
  splitViewHotkeyAvailable: boolean;
}) {
  useEffect(() => {
    // View navigation hotkeys (#13175): Cmd/Ctrl+Shift+O presses the Session
    // Overview button, Cmd/Ctrl+\ the Split View button. Match the physical
    // key (e.code) rather than the produced character so the chords work on
    // non-QWERTY layouts; ISO keyboards report the key that types "\" as
    // IntlBackslash. Capture phase, so the chords also work while the
    // composer has focus.
    const onViewShortcut = (e: KeyboardEvent) => {
      if (e.repeat || e.isComposing) return;
      if (!(e.metaKey || e.ctrlKey) || e.altKey) return;
      let open: (() => void) | undefined;
      if (e.code === 'Backquote' && !e.shiftKey && !e.metaKey) {
        if (
          e.defaultPrevented ||
          !webTerminalAvailable ||
          managedModeRef.current ||
          modalDialogOpen ||
          activePanelRef.current !== null ||
          !['chat', 'split'].includes(mainViewRef.current) ||
          pendingApproval ||
          isActiveSplitPanePending(
            mainViewRef.current,
            activeSplitPaneRef.current,
            splitPendingSessionIdsRef.current,
          ) ||
          !panelStateKey ||
          artifactPanelRestoredSessionKeyRef.current !== panelStateKey
        )
          return;
        const action = resolveTerminalShortcutOpen(
          artifactPanelOpenRef.current,
          artifactPanelTabsRef.current,
          activeArtifactPanelTabIdRef.current,
          activeSplitPaneRef.current,
          mainViewRef.current === 'split',
          closeArtifactPanel,
          openTerminalTab,
        );
        if (!action) return;
        open = action;
      } else if (e.shiftKey && e.code === 'KeyO') {
        if (sessionsOverviewHotkeyAvailable) {
          open = openSessionsOverviewFromSidebar;
        }
      } else if (
        !e.shiftKey &&
        (e.code === 'Backslash' || e.code === 'IntlBackslash')
      ) {
        if (splitViewHotkeyAvailable) {
          open =
            mainViewRef.current === 'split' && activePanelRef.current === null
              ? handleSplitExit
              : openSplitViewFromSidebar;
        }
      }
      if (!open) return;
      // Covering surfaces keep the keyboard; fullscreen allows Backquote.
      if (
        modalDialogOpen ||
        (artifactPanelFullscreen && e.code !== 'Backquote')
      )
        return;
      // Other editable targets — Session Overview search, session rename,
      // settings inputs, the Live shortcut recorder — must not have the view
      // yanked away while the user is typing, matching the codebase's
      // isEditableTarget convention. The composer and the web terminal
      // helper textarea stay exempt: the chords produce no text there
      // (issue #13175; xterm owns its own input). Shadow-DOM portal hosts
      // retarget the event to the host element, so resolve the real target.
      const target = (e.composedPath()[0] ?? e.target) as HTMLElement | null;
      if (
        !isWebTerminalTarget(e) &&
        isEditableTarget(target) &&
        !target?.closest('[data-web-shell-composer-editor]')
      ) {
        return;
      }
      if (hasOpenModalSurface(portalRoot, e.code === 'Backquote')) return;
      e.preventDefault();
      e.stopPropagation();
      open();
    };
    window.addEventListener('keydown', onViewShortcut, true);
    return () => window.removeEventListener('keydown', onViewShortcut, true);
  }, [
    activeArtifactPanelTabIdRef,
    activePanelRef,
    activeSplitPaneRef,
    splitPendingSessionIdsRef,
    artifactPanelFullscreen,
    artifactPanelOpenRef,
    artifactPanelRestoredSessionKeyRef,
    artifactPanelTabsRef,
    closeArtifactPanel,
    handleSplitExit,
    mainViewRef,
    managedModeRef,
    modalDialogOpen,
    openSessionsOverviewFromSidebar,
    openSplitViewFromSidebar,
    openTerminalTab,
    panelStateKey,
    pendingApproval,
    portalRoot,
    sessionsOverviewHotkeyAvailable,
    splitViewHotkeyAvailable,
    webTerminalAvailable,
  ]);
}
