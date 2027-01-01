/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import styles from '../components/artifacts/ArtifactPanel.module.css';
import {
  buildPluginRightPanelTabId,
  isPluginRightPanelTabId,
} from '../components/right-panel/right-panel-registry';
import type {
  RightPanelEmptyAction,
  RightPanelMenuEntry,
  RightPanelTabDescriptor,
} from '../components/right-panel/RightPanelShell';
import { DropdownMenuItem } from '../components/ui/dropdown-menu';
import { useI18n } from '../i18n';
import type {
  WebShellOpenPluginTabRequest,
  WebShellRightPanelEmptyActionSlotProps,
  WebShellRightPanelMenuItemDescriptor,
  WebShellRightPanelMenuItemSlotProps,
  WebShellRightPanelTabSlotProps,
} from './slot-types';
import {
  SlotEntryBoundary,
  useListSlotEntries,
  useWebShellSlotRegistry,
} from './WebShellSlotProvider';

export interface OpenPluginRightPanelTab {
  readonly id: string;
  readonly tabKey: string;
  readonly title: string;
  readonly icon?: ReactNode;
  readonly data?: unknown;
}

export interface UsePluginRightPanelTabsOptions {
  readonly builtinTabs: readonly { readonly id: string }[];
  readonly builtinActiveTabId: string | null;
  readonly workspaceCwd?: string;
  readonly currentSessionId?: string;
  /** Resets open plugin tabs when the owning session scope changes. */
  readonly resetKey?: string;
  readonly onSelectBuiltinTab: (tabId: string) => void;
  readonly onCloseBuiltinTab: (tabId: string) => void;
  readonly onClosePanel: () => void;
}

export interface UsePluginRightPanelTabsResult {
  readonly openPluginTab: (request: WebShellOpenPluginTabRequest) => void;
  readonly pluginTabDescriptors: readonly RightPanelTabDescriptor[];
  readonly activePluginTab: OpenPluginRightPanelTab | undefined;
  readonly isPluginTabActive: boolean;
  readonly effectiveActiveTabId: string | null;
  readonly handleSelectTab: (tabId: string) => void;
  readonly handleCloseTab: (tabId: string) => void;
  readonly renderActivePluginTab: () => ReactNode;
}

function useRightPanelTabSlotRevision(): number {
  const registry = useWebShellSlotRegistry();
  const revRef = useRef(0);
  const subscribe = useCallback(
    (listener: () => void) =>
      registry.subscribeSlot('right-panel.tab', () => {
        revRef.current += 1;
        listener();
      }),
    [registry],
  );
  const getSnapshot = useCallback(() => revRef.current, []);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

function PluginTabRenderFallback({
  error,
  onClose,
}: {
  error: Error;
  onClose: () => void;
}) {
  const { t } = useI18n();
  return (
    <div className={styles.empty} role="alert">
      <div>
        {t('artifact.previewFailed', {
          message: error.message || t('error.unknown'),
        })}
      </div>
      <button type="button" className={styles.downloadButton} onClick={onClose}>
        {t('common.close')}
      </button>
    </div>
  );
}

/**
 * Manages plugin-contributed `right-panel.tab` instances alongside host-owned
 * built-in tabs without mutating persisted session tab schemas.
 */
export function usePluginRightPanelTabs({
  builtinTabs,
  builtinActiveTabId,
  workspaceCwd,
  currentSessionId,
  resetKey,
  onSelectBuiltinTab,
  onCloseBuiltinTab,
  onClosePanel,
}: UsePluginRightPanelTabsOptions): UsePluginRightPanelTabsResult {
  const registry = useWebShellSlotRegistry();
  const slotRevision = useRightPanelTabSlotRevision();
  const [pluginTabs, setPluginTabs] = useState<OpenPluginRightPanelTab[]>([]);
  const [activePluginTabId, setActivePluginTabId] = useState<string | null>(
    null,
  );

  // Never carry plugin tabs across session switches.
  const prevResetKeyRef = useRef(resetKey);
  useEffect(() => {
    if (prevResetKeyRef.current === resetKey) return;
    prevResetKeyRef.current = resetKey;
    setPluginTabs([]);
    setActivePluginTabId(null);
  }, [resetKey]);

  // Yield active focus back to built-in tabs whenever the host opens or
  // activates a different built-in tab externally (e.g. clicking a file link).
  const prevBuiltinActiveRef = useRef(builtinActiveTabId);
  const prevBuiltinCountRef = useRef(builtinTabs.length);
  useEffect(() => {
    const activeChanged =
      builtinActiveTabId !== null &&
      builtinActiveTabId !== prevBuiltinActiveRef.current;
    const addedBuiltin = builtinTabs.length > prevBuiltinCountRef.current;
    prevBuiltinActiveRef.current = builtinActiveTabId;
    prevBuiltinCountRef.current = builtinTabs.length;
    if ((activeChanged || addedBuiltin) && activePluginTabId !== null) {
      setActivePluginTabId(null);
    }
  }, [activePluginTabId, builtinActiveTabId, builtinTabs.length]);

  // Drop open plugin tabs whose keyed renderer has been disposed at runtime.
  const visiblePluginTabs = useMemo(
    () =>
      pluginTabs.filter(
        (tab) => registry.getKeyed('right-panel.tab', tab.tabKey) !== undefined,
      ),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- slotRevision invalidates registry lookups
    [pluginTabs, registry, slotRevision],
  );

  // Permanently prune disposed tabs from state so re-registering the same key
  // later never resurrects a stale tab or steals focus.
  useEffect(() => {
    if (visiblePluginTabs.length !== pluginTabs.length) {
      setPluginTabs(visiblePluginTabs);
    }
    if (
      activePluginTabId !== null &&
      !visiblePluginTabs.some((tab) => tab.id === activePluginTabId)
    ) {
      setActivePluginTabId(null);
    }
  }, [activePluginTabId, pluginTabs.length, visiblePluginTabs]);

  const activePluginTab = useMemo(() => {
    if (activePluginTabId !== null) {
      const explicit = visiblePluginTabs.find(
        (tab) => tab.id === activePluginTabId,
      );
      if (explicit) return explicit;
    }
    if (builtinTabs.length === 0 && visiblePluginTabs.length > 0) {
      return visiblePluginTabs[0];
    }
    return undefined;
  }, [activePluginTabId, builtinTabs.length, visiblePluginTabs]);

  const openPluginTab = useCallback(
    (request: WebShellOpenPluginTabRequest) => {
      const tabKey = request.tabKey.trim();
      if (!tabKey) return;
      if (registry.getKeyed('right-panel.tab', tabKey) === undefined) {
        console.warn(
          `[web-shell] cannot open right-panel.tab "${tabKey}": no plugin renderer is registered for this key.`,
        );
        return;
      }
      const id = buildPluginRightPanelTabId(tabKey, request.instanceId);
      const nextTab: OpenPluginRightPanelTab = {
        id,
        tabKey,
        title: request.title,
        icon: request.icon,
        data: request.data,
      };
      setPluginTabs((current) => {
        const index = current.findIndex((entry) => entry.id === id);
        if (index === -1) return [...current, nextTab];
        const updated = [...current];
        updated[index] = nextTab;
        return updated;
      });
      setActivePluginTabId(id);
    },
    [registry],
  );

  const handleSelectTab = useCallback(
    (tabId: string) => {
      if (isPluginRightPanelTabId(tabId)) {
        setActivePluginTabId(tabId);
        return;
      }
      setActivePluginTabId(null);
      onSelectBuiltinTab(tabId);
    },
    [onSelectBuiltinTab],
  );

  const handleCloseTab = useCallback(
    (tabId: string) => {
      if (!isPluginRightPanelTabId(tabId)) {
        onCloseBuiltinTab(tabId);
        return;
      }
      const closedIndex = visiblePluginTabs.findIndex(
        (tab) => tab.id === tabId,
      );
      const remaining = visiblePluginTabs.filter((tab) => tab.id !== tabId);
      setPluginTabs((current) => current.filter((tab) => tab.id !== tabId));
      if (activePluginTab?.id === tabId) {
        if (remaining.length > 0) {
          const fallbackIndex = Math.min(
            Math.max(0, closedIndex),
            remaining.length - 1,
          );
          setActivePluginTabId(remaining[fallbackIndex]!.id);
        } else {
          setActivePluginTabId(null);
          if (builtinTabs.length === 0) {
            onClosePanel();
          }
        }
      }
    },
    [
      activePluginTab?.id,
      builtinTabs.length,
      onCloseBuiltinTab,
      onClosePanel,
      visiblePluginTabs,
    ],
  );

  const pluginTabDescriptors = useMemo<readonly RightPanelTabDescriptor[]>(
    () =>
      visiblePluginTabs.map((tab) => ({
        id: tab.id,
        title: tab.title,
        icon: tab.icon,
      })),
    [visiblePluginTabs],
  );

  const isPluginTabActive = activePluginTab !== undefined;
  const effectiveActiveTabId = activePluginTab
    ? activePluginTab.id
    : builtinActiveTabId;

  const renderActivePluginTab = useCallback((): ReactNode => {
    if (!activePluginTab) return null;
    const entry = registry.getKeyed('right-panel.tab', activePluginTab.tabKey);
    if (!entry) return null;
    const closeThisTab = () => handleCloseTab(activePluginTab.id);
    const slotProps: WebShellRightPanelTabSlotProps = {
      tabId: activePluginTab.id,
      tabKey: activePluginTab.tabKey,
      title: activePluginTab.title,
      data: activePluginTab.data,
      workspaceCwd,
      currentSessionId,
      closeTab: closeThisTab,
      closePanel: onClosePanel,
      openPluginTab,
    };
    return (
      <div
        key={activePluginTab.id}
        className="h-full"
        data-plugin-right-panel-tab={activePluginTab.tabKey}
      >
        <SlotEntryBoundary
          slotName="right-panel.tab"
          entryId={entry.id}
          render={entry.render}
          slotProps={slotProps}
          fallback={(error) => (
            <PluginTabRenderFallback error={error} onClose={closeThisTab} />
          )}
          resetKeys={[entry, activePluginTab.id, activePluginTab.data]}
        />
      </div>
    );
  }, [
    activePluginTab,
    currentSessionId,
    handleCloseTab,
    onClosePanel,
    openPluginTab,
    registry,
    workspaceCwd,
  ]);

  return {
    openPluginTab,
    pluginTabDescriptors,
    activePluginTab,
    isPluginTabActive,
    effectiveActiveTabId,
    handleSelectTab,
    handleCloseTab,
    renderActivePluginTab,
  };
}

export function useRightPanelEmptyActionSlots(
  props: WebShellRightPanelEmptyActionSlotProps,
): readonly RightPanelEmptyAction[] {
  const entries = useListSlotEntries('right-panel.empty.action');
  const { workspaceCwd, currentSessionId, close, openPluginTab } = props;
  return useMemo(() => {
    if (entries.length === 0) return [];
    const slotProps: WebShellRightPanelEmptyActionSlotProps = {
      workspaceCwd,
      currentSessionId,
      close,
      openPluginTab,
    };
    return entries.map((entry) => ({
      key: `slot:${entry.id}`,
      node: (
        <SlotEntryBoundary
          slotName="right-panel.empty.action"
          entryId={entry.id}
          render={entry.render}
          slotProps={slotProps}
          resetKeys={[entry, workspaceCwd, currentSessionId]}
        />
      ),
    }));
  }, [close, currentSessionId, entries, openPluginTab, workspaceCwd]);
}

function renderRightPanelMenuItem(
  item: WebShellRightPanelMenuItemDescriptor,
): ReactNode {
  return (
    <DropdownMenuItem disabled={item.disabled} onSelect={item.onSelect}>
      {item.icon}
      <span className={styles.sideTaskListTitle}>{item.label}</span>
    </DropdownMenuItem>
  );
}

export function useRightPanelMenuItemSlots(props: {
  readonly workspaceCwd?: string;
  readonly currentSessionId?: string;
  readonly openPluginTab: (request: WebShellOpenPluginTabRequest) => void;
  readonly closePanel: () => void;
}): readonly RightPanelMenuEntry[] {
  const entries = useListSlotEntries('right-panel.menu.item');
  const { workspaceCwd, currentSessionId, openPluginTab, closePanel } = props;
  return useMemo(() => {
    if (entries.length === 0) return [];
    const slotProps: WebShellRightPanelMenuItemSlotProps = {
      workspaceCwd,
      currentSessionId,
      openPluginTab,
      closePanel,
      renderItem: renderRightPanelMenuItem,
    };
    return entries.map((entry) => ({
      key: `slot:${entry.id}`,
      node: (
        <SlotEntryBoundary
          slotName="right-panel.menu.item"
          entryId={entry.id}
          render={entry.render}
          slotProps={slotProps}
          resetKeys={[entry, workspaceCwd, currentSessionId]}
        />
      ),
    }));
  }, [closePanel, currentSessionId, entries, openPluginTab, workspaceCwd]);
}

export interface UseRightPanelPluginExtensionsResult
  extends UsePluginRightPanelTabsResult {
  readonly pluginMenuEntries: readonly RightPanelMenuEntry[];
  readonly pluginEmptyActions: readonly RightPanelEmptyAction[];
}

/**
 * Combines `right-panel.tab`, `right-panel.menu.item`, and
 * `right-panel.empty.action` for right-panel hosts (`ArtifactPanel` and
 * `ManagedRightPanel`) with shared `openPluginTab` and session reset scoping.
 */
export function useRightPanelPluginExtensions(
  options: UsePluginRightPanelTabsOptions,
): UseRightPanelPluginExtensionsResult {
  const tabs = usePluginRightPanelTabs(options);
  const pluginMenuEntries = useRightPanelMenuItemSlots({
    workspaceCwd: options.workspaceCwd,
    currentSessionId: options.currentSessionId,
    openPluginTab: tabs.openPluginTab,
    closePanel: options.onClosePanel,
  });
  const pluginEmptyActions = useRightPanelEmptyActionSlots({
    workspaceCwd: options.workspaceCwd,
    currentSessionId: options.currentSessionId,
    close: options.onClosePanel,
    openPluginTab: tabs.openPluginTab,
  });
  return {
    ...tabs,
    pluginMenuEntries,
    pluginEmptyActions,
  };
}
