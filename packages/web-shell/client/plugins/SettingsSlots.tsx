/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { WebShellSettingsSectionSlotProps } from './slot-types';
import { SlotEntryBoundary, useListSlotEntries } from './WebShellSlotProvider';

export function SettingsSectionSlots(props: WebShellSettingsSectionSlotProps) {
  const entries = useListSlotEntries('settings.section');
  if (entries.length === 0) return null;
  return (
    <div
      className="mt-4 space-y-4 empty:hidden"
      data-testid="settings-plugin-sections"
    >
      {entries.map((entry) => (
        <SlotEntryBoundary
          key={entry.id}
          slotName="settings.section"
          entryId={entry.id}
          render={entry.render}
          slotProps={props}
          resetKeys={[entry, props.categoryId, props.scope]}
        />
      ))}
    </div>
  );
}
