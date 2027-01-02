/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

const TOOL_FRAME_STATE_FIELDS = [
  'status',
  'content',
  'title',
  'kind',
  'rawInput',
  'rawOutput',
] as const;

export interface ToolFrameMetadataCarrier {
  _meta?: unknown;
  status?: unknown;
  content?: unknown;
  title?: unknown;
  kind?: unknown;
  rawInput?: unknown;
  rawOutput?: unknown;
}

function hasMetadataOnlyMarker(meta: unknown): boolean {
  return (
    typeof meta === 'object' &&
    meta !== null &&
    (Object.hasOwn(meta, 'toolLifecycle') ||
      Object.hasOwn(meta, 'autoApproval'))
  );
}

export function hasToolFrameState(update: ToolFrameMetadataCarrier): boolean {
  return TOOL_FRAME_STATE_FIELDS.some((field) => update[field] !== undefined);
}

export function isMetadataOnlyToolFrame(
  update: ToolFrameMetadataCarrier,
): boolean {
  return hasMetadataOnlyMarker(update._meta) && !hasToolFrameState(update);
}
