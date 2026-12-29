/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Marks scroll-position writes as programmatic so scroll listeners can
 * distinguish them from user scrolling. The pinned plan strip shifts the
 * transcript offset to compensate its own height changes; without the mark,
 * a shift near the top is indistinguishable from the user scrolling to the
 * older-history edge and triggers a page fetch.
 */
const programmaticPosition = new WeakMap<HTMLElement, number>();

/** Record the position after a programmatic scroll write. */
export function markProgrammaticScrollTarget(target: HTMLElement): void {
  programmaticPosition.set(target, target.scrollTop);
}

/** User input supersedes any pending programmatic scroll. */
export function clearProgrammaticScrollTarget(target: HTMLElement): void {
  programmaticPosition.delete(target);
}

/** Recognize the recorded position until a different scroll supersedes it. */
export function isProgrammaticScrollTarget(target: HTMLElement): boolean {
  const position = programmaticPosition.get(target);
  if (position === undefined) return false;
  if (target.scrollTop === position) return true;
  programmaticPosition.delete(target);
  return false;
}
