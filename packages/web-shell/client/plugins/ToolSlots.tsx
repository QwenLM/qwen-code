/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ReactNode } from 'react';
import type { ACPToolCall } from '../adapters/types';
import type {
  ToolHeaderExtraRenderer,
  ToolHeaderExtraRenderInfo,
  ToolHeaderKind,
} from '../customization';
import type { WebShellKeyedSlotEntry } from './slot-registry';
import type { WebShellToolViewSlotProps } from './slot-types';
import {
  SlotEntryBoundary,
  useChainSlotEntries,
  useKeyedSlotEntry,
  useListSlotEntries,
  useWebShellSlotRegistry,
} from './WebShellSlotProvider';

export function useToolViewSlotEntry(
  toolName: string,
): WebShellKeyedSlotEntry<WebShellToolViewSlotProps, string> | undefined {
  return useKeyedSlotEntry('tool.view', toolName);
}

export function ToolViewSlotRenderer({
  entry,
  slotProps,
}: {
  entry: WebShellKeyedSlotEntry<WebShellToolViewSlotProps, string>;
  slotProps: WebShellToolViewSlotProps;
}) {
  return (
    <SlotEntryBoundary
      slotName="tool.view"
      entryId={entry.id}
      render={entry.render}
      slotProps={slotProps}
      fallback={() => slotProps.renderDefault()}
      resetKeys={[entry, slotProps.tool]}
    />
  );
}

export function useToolHeaderExtraSlotMatcher(): (
  info: ToolHeaderExtraRenderInfo,
) => boolean {
  const registry = useWebShellSlotRegistry();
  const chainEntries = useChainSlotEntries('tool.header.extra');
  return (info) =>
    chainEntries.length > 0 &&
    registry.resolveChain('tool.header.extra', info) !== undefined;
}

export function useAnyToolMatchesHeaderExtraSlot(
  tools: readonly ACPToolCall[],
  resolveInfo?: (tool: ACPToolCall) => ToolHeaderExtraRenderInfo,
): boolean {
  const matches = useToolHeaderExtraSlotMatcher();
  if (!resolveInfo) return false;
  return tools.some((tool) => matches(resolveInfo(tool)));
}

export function ToolHeaderExtraSlot({
  info,
  legacyRenderer,
  renderDefault,
}: {
  info: ToolHeaderExtraRenderInfo;
  legacyRenderer?: ToolHeaderExtraRenderer;
  renderDefault: () => ReactNode;
}) {
  const registry = useWebShellSlotRegistry();
  // Subscribe so dynamic chain updates re-evaluate this row.
  const chainEntries = useChainSlotEntries('tool.header.extra');
  const matched =
    chainEntries.length > 0
      ? registry.resolveChain('tool.header.extra', info)
      : undefined;

  const renderFallback = () => {
    const legacy = legacyRenderer?.(info);
    return legacy ? <>{legacy}</> : <>{renderDefault()}</>;
  };

  if (!matched) {
    return renderFallback();
  }

  return (
    <SlotEntryBoundary
      slotName="tool.header.extra"
      entryId={matched.id}
      render={matched.render}
      slotProps={info}
      fallback={renderFallback}
      resetKeys={[matched, info.tool]}
    />
  );
}

export function ToolAnnotationSlot({
  tool,
  kind,
  workspaceCwd,
}: {
  tool: ACPToolCall;
  kind: ToolHeaderKind;
  workspaceCwd?: string;
}) {
  const entries = useListSlotEntries('tool.annotation');
  if (entries.length === 0) return null;
  const slotProps = { tool, kind, workspaceCwd };
  return (
    <>
      {entries.map((entry) => (
        <SlotEntryBoundary
          key={entry.id}
          slotName="tool.annotation"
          entryId={entry.id}
          render={entry.render}
          slotProps={slotProps}
          resetKeys={[entry, tool]}
        />
      ))}
    </>
  );
}
