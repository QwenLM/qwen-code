/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  type Dispatch,
  type ReactNode,
  type SetStateAction,
} from 'react';
import { WORKSPACE_GITHUB_PR_DECISION_CAPABILITY } from '@qwen-code/sdk/daemon';
import { useWorkspace } from '@qwen-code/web-shell/daemon-react-sdk';
import type { PrPanelMetadata } from './PrPanelView';
import {
  OPEN_PR_PANEL_EVENT,
  PrChatInsertContext,
  PrLinkOpenerContext,
  type OpenPrPanelRequest,
  type PrChatInserter,
  type PrLinkOpener,
} from './pr-link';
import {
  makePrTabId,
  parsePersistedPrTab,
  serializePersistedPrTab,
  upsertPrTab,
  type PrPanelTabData,
  type PrTabState,
} from './pr-tab-persistence';

export { parsePersistedPrTab, serializePersistedPrTab, type PrPanelTabData };

export function canRestorePrPanelTab(
  features: readonly string[] | undefined,
  managedMode: boolean,
): boolean {
  return (
    !managedMode &&
    (features === undefined ||
      features.includes(WORKSPACE_GITHUB_PR_DECISION_CAPABILITY))
  );
}

export function restorePrPanelTab(
  tab: PrPanelTabData,
  features: readonly string[] | undefined,
  managedMode: boolean,
): PrPanelTabData | undefined {
  return canRestorePrPanelTab(features, managedMode) ? tab : undefined;
}

export type PrPanelTabMetaUpdater = (
  tabId: string,
  meta: PrPanelMetadata,
) => void;

export const PrPanelTabMetaContext =
  createContext<PrPanelTabMetaUpdater | null>(null);

export function usePrPanelTabMetaUpdater(): PrPanelTabMetaUpdater | null {
  return useContext(PrPanelTabMetaContext);
}

export interface PrPanelIntegrationValue {
  openPrLink: PrLinkOpener | null;
  insertChatText: PrChatInserter | null;
  updateTabMeta: PrPanelTabMetaUpdater;
}

export function PrPanelIntegrationProvider({
  value,
  children,
}: {
  value: PrPanelIntegrationValue;
  children: ReactNode;
}) {
  return (
    <PrLinkOpenerContext.Provider value={value.openPrLink}>
      <PrChatInsertContext.Provider value={value.insertChatText}>
        <PrPanelTabMetaContext.Provider value={value.updateTabMeta}>
          {children}
        </PrPanelTabMetaContext.Provider>
      </PrChatInsertContext.Provider>
    </PrLinkOpenerContext.Provider>
  );
}

function isOpenPrPanelRequest(value: unknown): value is OpenPrPanelRequest {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate['prNumber'] === 'number' &&
    Number.isSafeInteger(candidate['prNumber']) &&
    candidate['prNumber'] >= 1 &&
    typeof candidate['prUrl'] === 'string' &&
    candidate['prUrl'].trim().length > 0
  );
}

function formatPrTabTitle(prNumber: number, rawTitle?: string): string {
  const trimmed = rawTitle?.trim();
  if (!trimmed) return `#${prNumber}`;
  const prefix = `#${prNumber}`;
  if (trimmed === prefix || trimmed.startsWith(`${prefix} `)) {
    return trimmed;
  }
  return `${prefix} ${trimmed}`;
}

export interface UsePrPanelIntegrationOptions<
  TTab extends { id: string; kind: string },
> {
  managedMode: boolean;
  activeWorkspaceCwd: string | undefined;
  activeSessionId: string | undefined;
  features?: readonly string[] | undefined;
  resolveWorkspaceId?: (workspaceCwd: string) => string | undefined;
  artifactPanelOpenRef: { current: boolean };
  useFloatingArtifactPanel: boolean;
  getDefaultPanelWidth: () => number;
  setArtifactPanelTabs: Dispatch<SetStateAction<TTab[]>>;
  setActiveArtifactPanelTabId: Dispatch<SetStateAction<string | null>>;
  setArtifactPanelWidth: Dispatch<SetStateAction<number>>;
  setArtifactPanelOpen: Dispatch<SetStateAction<boolean>>;
  setArtifactPanelFullscreen: Dispatch<SetStateAction<boolean>>;
  closeArtifactPanel: () => void;
  onReturnToEditor: (text?: string) => void;
  /** Text preceding the composer caret, so an inserted quote starts on its own line. */
  getComposerTextBeforeCaret?: () => string;
}

export function usePrPanelIntegration<
  TTab extends { id: string; kind: string },
>({
  managedMode,
  activeWorkspaceCwd,
  activeSessionId,
  features: featuresOverride,
  resolveWorkspaceId: resolveWorkspaceIdOverride,
  artifactPanelOpenRef,
  useFloatingArtifactPanel,
  getDefaultPanelWidth,
  setArtifactPanelTabs,
  setActiveArtifactPanelTabId,
  setArtifactPanelWidth,
  setArtifactPanelOpen,
  setArtifactPanelFullscreen,
  closeArtifactPanel,
  onReturnToEditor,
  getComposerTextBeforeCaret,
}: UsePrPanelIntegrationOptions<TTab>): PrPanelIntegrationValue {
  const { capabilities } = useWorkspace();
  const effectiveFeatures = featuresOverride ?? capabilities?.features;
  const decisionSupported =
    !managedMode &&
    Boolean(
      effectiveFeatures?.includes(WORKSPACE_GITHUB_PR_DECISION_CAPABILITY),
    );

  const capabilitiesRef = useRef(capabilities);
  capabilitiesRef.current = capabilities;
  const activeWorkspaceCwdRef = useRef(activeWorkspaceCwd);
  activeWorkspaceCwdRef.current = activeWorkspaceCwd;
  const activeSessionIdRef = useRef(activeSessionId);
  activeSessionIdRef.current = activeSessionId;
  const resolveWorkspaceIdOverrideRef = useRef(resolveWorkspaceIdOverride);
  resolveWorkspaceIdOverrideRef.current = resolveWorkspaceIdOverride;
  const getDefaultPanelWidthRef = useRef(getDefaultPanelWidth);
  getDefaultPanelWidthRef.current = getDefaultPanelWidth;
  const useFloatingRef = useRef(useFloatingArtifactPanel);
  useFloatingRef.current = useFloatingArtifactPanel;
  const closePanelRef = useRef(closeArtifactPanel);
  closePanelRef.current = closeArtifactPanel;
  const onReturnToEditorRef = useRef(onReturnToEditor);
  onReturnToEditorRef.current = onReturnToEditor;
  const getComposerTextBeforeCaretRef = useRef(getComposerTextBeforeCaret);
  getComposerTextBeforeCaretRef.current = getComposerTextBeforeCaret;

  const openPrTab = useCallback<PrLinkOpener>(
    (request) => {
      if (!decisionSupported) return false;
      const workspaceCwd =
        request.workspaceCwd?.trim() || activeWorkspaceCwdRef.current;
      if (!workspaceCwd) return false;
      const workspaceId =
        resolveWorkspaceIdOverrideRef.current?.(workspaceCwd) ??
        capabilitiesRef.current?.workspaces?.find(
          (entry) => entry.cwd === workspaceCwd,
        )?.id;
      const id = makePrTabId(request.prNumber, request.repo);
      const gitSessionId =
        request.gitSessionId ??
        (workspaceCwd === activeWorkspaceCwdRef.current
          ? activeSessionIdRef.current
          : undefined);

      setArtifactPanelTabs((tabs) => {
        const existing = tabs.find(
          (item): item is TTab & PrPanelTabData =>
            item.id === id && item.kind === 'pr',
        );
        const nextTab: PrPanelTabData = {
          id,
          kind: 'pr',
          title: request.title
            ? formatPrTabTitle(request.prNumber, request.title)
            : (existing?.title ?? formatPrTabTitle(request.prNumber)),
          workspaceCwd,
          prNumber: request.prNumber,
          prUrl: request.prUrl,
          ...(workspaceId ? { workspaceId } : {}),
          ...(request.repo ? { repo: request.repo } : {}),
          ...(request.prState
            ? { prState: request.prState }
            : existing?.prState
              ? { prState: existing.prState }
              : {}),
          ...(request.section
            ? { initialSection: request.section }
            : existing?.initialSection
              ? { initialSection: existing.initialSection }
              : {}),
          ...(request.fragment ? { initialFragment: request.fragment } : {}),
          navigationSeq: (existing?.navigationSeq ?? 0) + 1,
          ...(request.gitCwd
            ? { gitCwd: request.gitCwd }
            : existing?.gitCwd
              ? { gitCwd: existing.gitCwd }
              : {}),
          ...(gitSessionId
            ? { gitSessionId }
            : existing?.gitSessionId
              ? { gitSessionId: existing.gitSessionId }
              : {}),
        };
        return upsertPrTab(tabs, nextTab as unknown as TTab);
      });
      setActiveArtifactPanelTabId(id);
      setArtifactPanelWidth((width) =>
        artifactPanelOpenRef.current
          ? width
          : getDefaultPanelWidthRef.current(),
      );
      setArtifactPanelOpen(true);
      return true;
    },
    [
      artifactPanelOpenRef,
      decisionSupported,
      setActiveArtifactPanelTabId,
      setArtifactPanelOpen,
      setArtifactPanelTabs,
      setArtifactPanelWidth,
    ],
  );

  useEffect(() => {
    if (!decisionSupported) return;
    const handler = (event: Event) => {
      const detail = (event as CustomEvent<unknown>).detail;
      if (!isOpenPrPanelRequest(detail)) return;
      openPrTab(detail);
    };
    window.addEventListener(OPEN_PR_PANEL_EVENT, handler);
    return () => window.removeEventListener(OPEN_PR_PANEL_EVENT, handler);
  }, [decisionSupported, openPrTab]);

  const updateTabMeta = useCallback<PrPanelTabMetaUpdater>(
    (tabId, meta) => {
      setArtifactPanelTabs((tabs) => {
        let changed = false;
        const next = tabs.map((tab) => {
          if (tab.id !== tabId || tab.kind !== 'pr') return tab;
          const prTab = tab as unknown as PrPanelTabData;
          const nextTitle = formatPrTabTitle(prTab.prNumber, meta.title);
          const nextState: PrTabState = meta.isDraft ? 'draft' : meta.state;
          if (prTab.title === nextTitle && prTab.prState === nextState) {
            return tab;
          }
          changed = true;
          return {
            ...prTab,
            title: nextTitle,
            prState: nextState,
          } as unknown as TTab;
        });
        return changed ? next : tabs;
      });
    },
    [setArtifactPanelTabs],
  );

  const insertChatText = useCallback<PrChatInserter>(
    (text) => {
      if (useFloatingRef.current) {
        closePanelRef.current();
      } else {
        setArtifactPanelFullscreen(false);
      }
      // A quote inserted mid-line would otherwise run into the preceding text
      // ("…post comments.PR #42 — …"), even when a later line ends with "\n".
      const beforeCaret = getComposerTextBeforeCaretRef.current?.() ?? '';
      const needsLeadingBreak =
        beforeCaret.length > 0 && !beforeCaret.endsWith('\n');
      onReturnToEditorRef.current(needsLeadingBreak ? `\n${text}` : text);
      requestAnimationFrame(() => onReturnToEditorRef.current());
    },
    [setArtifactPanelFullscreen],
  );

  return useMemo<PrPanelIntegrationValue>(
    () => ({
      openPrLink: decisionSupported ? openPrTab : null,
      insertChatText: decisionSupported ? insertChatText : null,
      updateTabMeta,
    }),
    [decisionSupported, insertChatText, openPrTab, updateTabMeta],
  );
}
