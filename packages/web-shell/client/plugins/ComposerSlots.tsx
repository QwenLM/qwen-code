/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  ComposerToolbarEndRenderer,
  ComposerToolbarRightRenderer,
  ComposerToolbarStartRenderer,
  WebShellComposerToolbarRenderInfo,
  WebShellComposerToolbarRightRenderInfo,
  WebShellComposerToolbarStartRenderInfo,
} from '../customization';
import { SlotEntryBoundary, useListSlotEntries } from './WebShellSlotProvider';

export interface ComposerToolbarSlotPresence {
  readonly hasStart: boolean;
  readonly hasEnd: boolean;
  readonly hasRight: boolean;
  /** Changes whenever any toolbar slot list mutates so layout observers re-measure. */
  readonly layoutSignature: string;
}

export function useComposerToolbarSlots(): ComposerToolbarSlotPresence {
  const start = useListSlotEntries('composer.toolbar.start');
  const end = useListSlotEntries('composer.toolbar.end');
  const right = useListSlotEntries('composer.toolbar.right');
  const layoutSignature =
    start.length === 0 && end.length === 0 && right.length === 0
      ? ''
      : `${start.map((e) => e.id).join(',')}|${end.map((e) => e.id).join(',')}|${right.map((e) => e.id).join(',')}`;
  return {
    hasStart: start.length > 0,
    hasEnd: end.length > 0,
    hasRight: right.length > 0,
    layoutSignature,
  };
}

export function ComposerToolbarStartSlot({
  legacy: Legacy,
  info,
}: {
  legacy?: ComposerToolbarStartRenderer;
  info: WebShellComposerToolbarStartRenderInfo;
}) {
  const entries = useListSlotEntries('composer.toolbar.start');
  return (
    <>
      {Legacy && <Legacy {...info} />}
      {entries.map((entry) => (
        <SlotEntryBoundary
          key={entry.id}
          slotName="composer.toolbar.start"
          entryId={entry.id}
          render={entry.render}
          slotProps={info}
          resetKeys={[entry]}
        />
      ))}
    </>
  );
}

export function ComposerToolbarEndSlot({
  legacy: Legacy,
  info,
}: {
  legacy?: ComposerToolbarEndRenderer;
  info: WebShellComposerToolbarRenderInfo;
}) {
  const entries = useListSlotEntries('composer.toolbar.end');
  return (
    <>
      {Legacy && <Legacy {...info} />}
      {entries.map((entry) => (
        <SlotEntryBoundary
          key={entry.id}
          slotName="composer.toolbar.end"
          entryId={entry.id}
          render={entry.render}
          slotProps={info}
          resetKeys={[entry]}
        />
      ))}
    </>
  );
}

export function ComposerToolbarRightSlot({
  legacy: Legacy,
  info,
}: {
  legacy?: ComposerToolbarRightRenderer;
  info: WebShellComposerToolbarRightRenderInfo;
}) {
  const entries = useListSlotEntries('composer.toolbar.right');
  return (
    <>
      {Legacy && <Legacy {...info} />}
      {entries.map((entry) => (
        <SlotEntryBoundary
          key={entry.id}
          slotName="composer.toolbar.right"
          entryId={entry.id}
          render={entry.render}
          slotProps={info}
          resetKeys={[entry]}
        />
      ))}
    </>
  );
}
