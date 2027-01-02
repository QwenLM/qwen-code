/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useRef, type ReactNode } from 'react';
import { TabsTrigger } from '../components/ui/tabs';
import type {
  WebShellExtensionDetailSectionSlotProps,
  WebShellPluginManagerTabPanelSlotProps,
  WebShellPluginManagerTabTriggerDescriptor,
  WebShellPluginManagerTabTriggerSlotProps,
} from './slot-types';
import {
  SlotEntryBoundary,
  useKeyedSlotEntry,
  useListSlotEntries,
  useWebShellSlotRegistry,
} from './WebShellSlotProvider';

function renderPluginManagerTabTrigger(
  descriptor: WebShellPluginManagerTabTriggerDescriptor,
): ReactNode {
  return (
    <TabsTrigger value={descriptor.id} className="gap-1.5">
      {descriptor.icon}
      <span>{descriptor.label}</span>
    </TabsTrigger>
  );
}

export function PluginManagerTabTriggersSlot({
  activeTab,
  selectedWorkspaceCwd,
  setActiveTab,
}: Omit<WebShellPluginManagerTabTriggerSlotProps, 'renderTrigger'>) {
  const entries = useListSlotEntries('plugins.tab.trigger');
  if (entries.length === 0) return null;
  const slotProps: WebShellPluginManagerTabTriggerSlotProps = {
    activeTab,
    selectedWorkspaceCwd,
    setActiveTab,
    renderTrigger: renderPluginManagerTabTrigger,
  };
  return (
    <>
      {entries.map((entry) => (
        <SlotEntryBoundary
          key={entry.id}
          slotName="plugins.tab.trigger"
          entryId={entry.id}
          render={entry.render}
          slotProps={slotProps}
          resetKeys={[entry, activeTab, selectedWorkspaceCwd]}
        />
      ))}
    </>
  );
}

export function usePluginManagerCustomTabGuard(
  activeTab: string,
  isBuiltinTab: boolean,
  onMissing: () => void,
): void {
  const registry = useWebShellSlotRegistry();
  const entry = useKeyedSlotEntry('plugins.tab.panel', activeTab);
  const onMissingRef = useRef(onMissing);
  onMissingRef.current = onMissing;

  useEffect(() => {
    if (isBuiltinTab) return;
    // Check live registry state inside passive useEffect so ancestor
    // WebShellSlotProvider's useLayoutEffect has already mounted declarative
    // plugins before deciding a custom initialTab is absent.
    if (!registry.getKeyed('plugins.tab.panel', activeTab)) {
      onMissingRef.current();
    }
  }, [activeTab, entry, isBuiltinTab, registry]);
}

export function PluginManagerCustomTabPanel(
  props: WebShellPluginManagerTabPanelSlotProps,
) {
  const entry = useKeyedSlotEntry('plugins.tab.panel', props.tabId);
  if (!entry) return null;
  return (
    <div className="pt-4" data-plugin-manager-tab={props.tabId}>
      <SlotEntryBoundary
        slotName="plugins.tab.panel"
        entryId={entry.id}
        render={entry.render}
        slotProps={props}
        resetKeys={[entry, props.tabId, props.selectedWorkspaceCwd]}
      />
    </div>
  );
}

export function ExtensionDetailSectionsSlot(
  props: WebShellExtensionDetailSectionSlotProps,
) {
  const entries = useListSlotEntries('plugins.extension.detail.section');
  if (entries.length === 0) return null;
  return (
    <div
      className="mt-4 space-y-4 empty:hidden"
      data-testid="extension-detail-plugin-sections"
    >
      {entries.map((entry) => (
        <SlotEntryBoundary
          key={entry.id}
          slotName="plugins.extension.detail.section"
          entryId={entry.id}
          render={entry.render}
          slotProps={props}
          resetKeys={[entry, props.extension.name, props.workspaceCwd]}
        />
      ))}
    </div>
  );
}
