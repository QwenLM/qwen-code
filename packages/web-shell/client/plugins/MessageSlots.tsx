/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useMemo } from 'react';
import type {
  AssistantTurnFooterRenderer,
  WebShellAssistantTurnFooterRenderInfo,
} from '../customization';
import { SlotEntryBoundary, useListSlotEntries } from './WebShellSlotProvider';

export function AssistantTurnFooterSlot({
  info,
  legacyRenderer,
  className,
}: {
  info?: WebShellAssistantTurnFooterRenderInfo;
  legacyRenderer?: AssistantTurnFooterRenderer;
  className: string;
}) {
  const entries = useListSlotEntries('assistant.turn.footer');
  const legacyFooter = useMemo(
    () => (info ? legacyRenderer?.(info) : undefined),
    [info, legacyRenderer],
  );
  if (!info || (!legacyFooter && entries.length === 0)) {
    return null;
  }
  return (
    <div className={className}>
      {legacyFooter}
      {entries.map((entry) => (
        <SlotEntryBoundary
          key={entry.id}
          slotName="assistant.turn.footer"
          entryId={entry.id}
          render={entry.render}
          slotProps={info}
          resetKeys={[entry, info.turnId, info.message]}
        />
      ))}
    </div>
  );
}
