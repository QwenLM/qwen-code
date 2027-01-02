/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useRef, type ReactNode, type RefObject } from 'react';
import styles from '../../App.module.css';
import { useI18n } from '../../i18n';
import type { WebShellLanguage } from '../../i18n-language.js';
import {
  isPluginShadowPanel,
  type ResolvedWebShellShadowDomOptions,
} from '../../shadowDom';
import { WebShellThemeId, type WebShellTheme } from '../../themeContext';
import { ErrorBoundary } from '../ErrorBoundary';
import { RootErrorFallback } from '../RootErrorFallback';
import { ShadowDomBoundary } from '../ShadowDomBoundary';
import {
  isCustomSidebarPageKey,
  type CustomSidebarPageKey,
  type WebShellSidebarCustomItem,
} from '../sidebar/WebShellSidebar';
import {
  getInlinePagePanel,
  getInlinePanelMountKey,
  type BuiltinActivePanel,
} from './page-panel-registry';
import { InlinePanelSuspendedContext } from './inline-panel-suspended-context';

export interface InlinePanelFocusRefs {
  readonly headingRef: RefObject<HTMLHeadingElement | null>;
  readonly pluginTabRef: RefObject<HTMLButtonElement | null>;
  readonly suspended: boolean;
}

export interface InlinePanelHostProps {
  activePanel: BuiltinActivePanel | CustomSidebarPageKey | null;
  activeCustomPanel?: WebShellSidebarCustomItem;
  projectFeaturesAvailable: boolean;
  settingsAvailable: boolean;
  shadowDomOptions: ResolvedWebShellShadowDomOptions;
  selectedLanguage: WebShellLanguage;
  selectedTheme: WebShellTheme;
  compactShell: boolean;
  approvalOverlayActive: boolean;
  suspended?: boolean;
  onReturnToChat: () => void;
  onBack: () => void;
  onFocusChatAfterNavigation: () => void;
  renderBuiltin: (
    panel: BuiltinActivePanel,
    focusRefs: InlinePanelFocusRefs,
  ) => ReactNode;
}

export function canRenderInlinePanel(
  activePanel: BuiltinActivePanel | CustomSidebarPageKey | null,
  options: {
    hasCustomPanel: boolean;
    projectFeaturesAvailable: boolean;
    settingsAvailable: boolean;
  },
): boolean {
  if (!activePanel) return false;
  return (
    options.hasCustomPanel ||
    options.projectFeaturesAvailable ||
    activePanel === 'status' ||
    (activePanel === 'settings' && options.settingsAvailable)
  );
}

function CustomSidebarPanelContent({
  renderContent,
  close,
  compact,
}: {
  renderContent: NonNullable<WebShellSidebarCustomItem['renderContent']>;
  close: () => void;
  compact: boolean;
}) {
  return <>{renderContent({ close, compact })}</>;
}

export function InlinePanelHost({
  activePanel,
  activeCustomPanel,
  projectFeaturesAvailable,
  settingsAvailable,
  shadowDomOptions,
  selectedLanguage,
  selectedTheme,
  compactShell,
  approvalOverlayActive,
  suspended = false,
  onReturnToChat,
  onBack,
  onFocusChatAfterNavigation,
  renderBuiltin,
}: InlinePanelHostProps) {
  const { t } = useI18n();
  const activeInlinePanelMeta = getInlinePagePanel(activePanel);
  const panelBackRef = useRef<HTMLButtonElement | null>(null);
  const panelHeadingRef = useRef<HTMLHeadingElement | null>(null);
  const panelHostRef = useRef<HTMLElement | null>(null);
  const pluginTabRef = useRef<HTMLButtonElement | null>(null);
  const customPanelRef = useRef<HTMLDivElement | null>(null);

  const panelHasOwnHeader = Boolean(
    activeInlinePanelMeta?.ownHeader || isCustomSidebarPageKey(activePanel),
  );
  const panelInitialFocusRef =
    activeInlinePanelMeta?.initialFocus === 'plugin-tab'
      ? pluginTabRef
      : activeInlinePanelMeta?.initialFocus === 'heading'
        ? panelHeadingRef
        : undefined;

  const prevActivePanelRef = useRef(activePanel);
  const prevApprovalOverlayRef = useRef(approvalOverlayActive);
  const prevSuspendedRef = useRef(suspended);
  useEffect(() => {
    const prev = prevActivePanelRef.current;
    const wasApprovalActive = prevApprovalOverlayRef.current;
    const wasSuspended = prevSuspendedRef.current;
    prevActivePanelRef.current = activePanel;
    prevApprovalOverlayRef.current = approvalOverlayActive;
    prevSuspendedRef.current = suspended;
    if (suspended) return;
    if (activePanel) {
      if (isCustomSidebarPageKey(activePanel)) {
        customPanelRef.current?.focus();
        return;
      }
      if (wasSuspended) {
        (
          panelInitialFocusRef?.current ??
          panelBackRef.current ??
          panelHostRef.current
        )?.focus();
        return;
      }
      // Panels with their own header take focus when their content mounts.
      if (panelInitialFocusRef) return;
      // Covers null→panel and panel→panel: the Back button lives outside the
      // keyed panel body so it survives a switch, but refocus explicitly rather
      // than depending on that DOM coincidence.
      panelBackRef.current?.focus();
    } else if (prev) {
      // Panel just closed. Return focus to the chat — unless an approval
      // overlay is what forced it closed: that overlay drives its own keyboard
      // handling and ToolApproval ignores keys from editable targets, so
      // focusing the composer here would swallow its shortcuts and leave the
      // user unable to respond by keyboard.
      if (!approvalOverlayActive) {
        onFocusChatAfterNavigation();
      }
    } else if (wasApprovalActive && !approvalOverlayActive) {
      // The panel was auto-closed for an approval (prev was consumed to null on
      // that render, editor focus skipped). Now the approval has resolved with
      // no panel to return to, so restore chat focus here. (useComposerCore's
      // dialogOpen effect also refocuses on this transition; this keeps the
      // panel focus effect self-contained instead of relying on that.)
      onFocusChatAfterNavigation();
    }
  }, [
    activePanel,
    approvalOverlayActive,
    suspended,
    onFocusChatAfterNavigation,
    panelInitialFocusRef,
  ]);

  if (
    !canRenderInlinePanel(activePanel, {
      hasCustomPanel: Boolean(activeCustomPanel),
      projectFeaturesAvailable,
      settingsAvailable,
    })
  ) {
    return null;
  }

  const themeClassName = [
    selectedTheme === WebShellThemeId.Light
      ? styles.themeLight
      : styles.themeDark,
    selectedTheme === WebShellThemeId.Dark ? 'dark' : undefined,
  ]
    .filter(Boolean)
    .join(' ');

  const panelKey =
    activeCustomPanel?.panelKey ??
    (activeInlinePanelMeta
      ? getInlinePanelMountKey(activeInlinePanelMeta.id)
      : activePanel);

  const panelContent = activeCustomPanel?.renderContent ? (
    <ErrorBoundary
      label={`custom-sidebar-panel:${activeCustomPanel.panelKey ?? activeCustomPanel.id}`}
      resetKeys={
        activeCustomPanel.panelKey
          ? [activeCustomPanel.panelKey]
          : [activeCustomPanel.id, activeCustomPanel.renderContent]
      }
      fallback={(error, reset) => (
        <RootErrorFallback
          error={error}
          onRetry={reset}
          language={selectedLanguage}
        />
      )}
    >
      <CustomSidebarPanelContent
        renderContent={activeCustomPanel.renderContent}
        close={onReturnToChat}
        compact={compactShell}
      />
    </ErrorBoundary>
  ) : activeInlinePanelMeta ? (
    renderBuiltin(activeInlinePanelMeta.id, {
      headingRef: panelHeadingRef,
      pluginTabRef,
      suspended,
    })
  ) : null;
  const content = (
    <InlinePanelSuspendedContext.Provider value={suspended}>
      {panelContent}
    </InlinePanelSuspendedContext.Provider>
  );

  return (
    <section
      ref={panelHostRef}
      tabIndex={-1}
      className={[
        styles.panelHost,
        suspended ? styles.chatViewHidden : undefined,
      ]
        .filter(Boolean)
        .join(' ')}
      role="region"
      aria-hidden={suspended || undefined}
      data-testid="inline-panel"
      aria-label={
        activeCustomPanel
          ? activeCustomPanel.label
          : activeInlinePanelMeta
            ? t(activeInlinePanelMeta.titleKey)
            : undefined
      }
    >
      {!panelHasOwnHeader && (
        <div className={styles.panelHeader}>
          <button
            ref={panelBackRef}
            type="button"
            className={styles.panelBack}
            data-testid="panel-back"
            onClick={onBack}
            aria-label={t('common.back')}
            title={t('common.back')}
          >
            <svg
              viewBox="0 0 24 24"
              aria-hidden="true"
              className="rtl:-scale-x-100"
            >
              <path
                d="M15 5l-7 7 7 7"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          </button>
          <div className={styles.panelTitle}>
            {activeInlinePanelMeta ? t(activeInlinePanelMeta.titleKey) : null}
          </div>
        </div>
      )}
      <div
        ref={activeCustomPanel ? customPanelRef : undefined}
        tabIndex={activeCustomPanel ? -1 : undefined}
        data-web-shell-custom-panel={activeCustomPanel?.id}
        className={
          activeCustomPanel ? styles.customPanelBody : styles.panelBody
        }
        key={panelKey}
      >
        <ShadowDomBoundary
          enabled={shadowDomOptions.plugins && isPluginShadowPanel(activePanel)}
          language={selectedLanguage}
          themeClassName={themeClassName}
          styles={shadowDomOptions.styles}
          initialFocusRef={panelInitialFocusRef}
          onBack={panelHasOwnHeader ? onReturnToChat : undefined}
        >
          {content}
        </ShadowDomBoundary>
      </div>
    </section>
  );
}
