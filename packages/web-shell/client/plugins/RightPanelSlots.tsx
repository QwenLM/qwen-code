/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useMemo } from 'react';
import type { RightPanelEmptyAction } from '../components/right-panel/RightPanelShell';
import type { WebShellRightPanelEmptyActionSlotProps } from './slot-types';
import { SlotEntryBoundary, useListSlotEntries } from './WebShellSlotProvider';

export function useRightPanelEmptyActionSlots(
  props: WebShellRightPanelEmptyActionSlotProps,
): readonly RightPanelEmptyAction[] {
  const entries = useListSlotEntries('right-panel.empty.action');
  const { workspaceCwd, currentSessionId, close } = props;
  return useMemo(() => {
    if (entries.length === 0) return [];
    const slotProps: WebShellRightPanelEmptyActionSlotProps = {
      workspaceCwd,
      currentSessionId,
      close,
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
  }, [close, currentSessionId, entries, workspaceCwd]);
}
