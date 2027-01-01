/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  WebShellChangesLensSlotProps,
  WebShellDiffLineAnnotationSlotProps,
} from './slot-types';
import {
  SlotEntryBoundary,
  useHasSlotEntries,
  useListSlotEntries,
} from './WebShellSlotProvider';

export function ChangesLensSlot(props: WebShellChangesLensSlotProps) {
  const entries = useListSlotEntries('changes.lens');
  if (entries.length === 0) return null;
  return (
    <div
      className="flex flex-wrap items-center gap-1.5 border-b border-border px-3 py-1.5 empty:hidden"
      data-testid="changes-plugin-lenses"
    >
      {entries.map((entry) => (
        <SlotEntryBoundary
          key={entry.id}
          slotName="changes.lens"
          entryId={entry.id}
          render={entry.render}
          slotProps={props}
          resetKeys={[entry, props.unit.id]}
        />
      ))}
    </div>
  );
}

export function useHasDiffLineAnnotationSlots(): boolean {
  return useHasSlotEntries('changes.diff.line.annotation');
}

export function DiffLineAnnotationSlot(
  props: WebShellDiffLineAnnotationSlotProps,
) {
  const entries = useListSlotEntries('changes.diff.line.annotation');
  if (entries.length === 0) return null;
  return (
    <>
      {entries.map((entry) => (
        <SlotEntryBoundary
          key={entry.id}
          slotName="changes.diff.line.annotation"
          entryId={entry.id}
          render={entry.render}
          slotProps={props}
          resetKeys={[entry, props.path, props.oldLine, props.newLine]}
        />
      ))}
    </>
  );
}
