/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export interface TablePointerPoint {
  x: number;
  y: number;
}

// Browsers report sub-pixel rounding differences between the click that opened
// fullscreen and the synthetic mouseover the newly mounted cell receives, so an
// inclusive 1px window keeps genuinely stationary pointers suppressed; a hover
// two or more pixels away is deliberate and passes through.
export const TABLE_POINTER_SUPPRESSION_TOLERANCE_PX = 1;

/**
 * Records the pointer coordinate that triggered a fullscreen toggle.
 *
 * Keyboard activation reports `detail === 0` and must record nothing: there is
 * no stationary cursor to protect, so suppressing hover after a keyboard toggle
 * would swallow the user's first intentional hover.
 */
export function resolveFullscreenTriggerPointer(event: {
  detail: number;
  clientX: number;
  clientY: number;
}): TablePointerPoint | null {
  return event.detail > 0 ? { x: event.clientX, y: event.clientY } : null;
}

/**
 * Decides whether a pointer event still sits on the recorded fullscreen-toggle
 * coordinate. `null` (no recorded pointer) is never stationary.
 */
export function isWithinSuppressedPointer(
  suppressed: TablePointerPoint | null | undefined,
  point: TablePointerPoint,
): boolean {
  if (!suppressed) return false;
  return (
    Math.abs(point.x - suppressed.x) <=
      TABLE_POINTER_SUPPRESSION_TOLERANCE_PX &&
    Math.abs(point.y - suppressed.y) <= TABLE_POINTER_SUPPRESSION_TOLERANCE_PX
  );
}
