/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { WebShellKeyedSlotEntry } from './slot-registry';
import type { WebShellMarkdownFenceSlotProps } from './slot-types';
import { SlotEntryBoundary, useKeyedSlotEntry } from './WebShellSlotProvider';

export function useMarkdownFenceSlotEntry(
  language: string,
  resolvedLanguage: string,
): WebShellKeyedSlotEntry<WebShellMarkdownFenceSlotProps, string> | undefined {
  const rawKey = language.trim().toLowerCase();
  const resolvedKey = resolvedLanguage.trim().toLowerCase();
  const rawEntry = useKeyedSlotEntry('markdown.fence', rawKey);
  const resolvedEntry = useKeyedSlotEntry('markdown.fence', resolvedKey);
  if (!rawKey) return undefined;
  return rawEntry ?? (resolvedKey !== rawKey ? resolvedEntry : undefined);
}

export function MarkdownFenceSlotRenderer({
  entry,
  slotProps,
}: {
  entry: WebShellKeyedSlotEntry<WebShellMarkdownFenceSlotProps, string>;
  slotProps: WebShellMarkdownFenceSlotProps;
}) {
  return (
    <SlotEntryBoundary
      slotName="markdown.fence"
      entryId={entry.id}
      render={entry.render}
      slotProps={slotProps}
      fallback={() => slotProps.renderDefault()}
      resetKeys={[
        entry,
        slotProps.language,
        slotProps.theme,
        slotProps.isStreaming ? 'streaming' : 'settled',
        slotProps.isIncomplete ? 'incomplete' : 'complete',
        slotProps.code,
      ]}
    />
  );
}
