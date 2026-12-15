/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  loadSplitLayoutMode,
  saveSplitLayoutMode,
  type SplitLayoutMode,
} from '../utils/splitUrl';

export const SPLIT_MIN_PANE_WIDTH_PX = 300;
export const SPLIT_DIVIDER_WIDTH_PX = 10;
export const SPLIT_MIN_WEIGHT_FLOOR = 0.2;
export const SPLIT_KEYBOARD_RESIZE_RATIO = 0.05;

export type EffectiveSplitLayoutMode = 'solo' | 'columns' | 'grid';

export function resolveEffectiveLayoutMode(
  preferred: SplitLayoutMode,
  paneCount: number,
  isMaximized: boolean,
): EffectiveSplitLayoutMode {
  if (isMaximized) return 'solo';
  if (preferred === 'grid' && paneCount >= 3) return 'grid';
  return 'columns';
}

export function resolveGridColumns(paneCount: number): 2 | 3 {
  return paneCount >= 5 ? 3 : 2;
}

export function reconcilePaneWeights(
  paneIds: readonly string[],
  currentWeights: Readonly<Record<string, number>>,
): Record<string, number> {
  if (paneIds.length === 0) return {};

  const raw: Record<string, number> = {};
  let sum = 0;
  for (const id of paneIds) {
    const candidate = currentWeights[id];
    const value =
      typeof candidate === 'number' &&
      Number.isFinite(candidate) &&
      candidate > 0
        ? candidate
        : 1;
    raw[id] = value;
    sum += value;
  }

  if (!Number.isFinite(sum) || sum <= 0) {
    const equal: Record<string, number> = {};
    for (const id of paneIds) equal[id] = 1;
    return equal;
  }

  const scale = paneIds.length / sum;
  const normalized: Record<string, number> = {};
  for (const id of paneIds) {
    normalized[id] = raw[id]! * scale;
  }
  return normalized;
}

export function resetPaneWeights(
  paneIds: readonly string[],
): Record<string, number> {
  const equal: Record<string, number> = {};
  for (const id of paneIds) equal[id] = 1;
  return equal;
}

export interface EnforcePaneWidthFloorParams {
  paneIds: readonly string[];
  weights: Readonly<Record<string, number>>;
  containerWidth: number;
}

/**
 * Re-apply the pane-width floor when adding a pane. Normalizing alone
 * would re-divide the user's tuned ratio, so a pane that had been dragged to
 * the 300px floor would land below it once another pane is added — the CSS
 * `min-width` clamp then renders a different split than `aria-valuenow`
 * reports, and the next drag starts from the stale model.
 *
 * Every pane is raised to the same `minBound` the drag path derives, and the
 * deficit is taken proportionally from the panes that still sit above the
 * floor. Falls back to equal widths when the row cannot satisfy the floor.
 */
export function enforcePaneWidthFloor({
  paneIds,
  weights,
  containerWidth,
}: EnforcePaneWidthFloorParams): Record<string, number> {
  const reconciled = reconcilePaneWeights(paneIds, weights);
  if (
    paneIds.length === 0 ||
    !Number.isFinite(containerWidth) ||
    containerWidth <= 0
  ) {
    return reconciled;
  }

  const totalWeight = paneIds.length;
  const dividerCount = Math.max(0, paneIds.length - 1);
  const effectiveWidth = Math.max(
    1,
    containerWidth - dividerCount * SPLIT_DIVIDER_WIDTH_PX,
  );
  // Resize operations already enforce SPLIT_MIN_WEIGHT_FLOOR, and adding panes
  // via reconcilePaneWeights never shrinks an existing weight below its prior
  // value, so only the pixel floor needs re-checking here.
  const minBound = (SPLIT_MIN_PANE_WIDTH_PX / effectiveWidth) * totalWeight;
  if (!(minBound * totalWeight < totalWeight)) {
    return resetPaneWeights(paneIds);
  }

  let deficit = 0;
  let available = 0;
  for (const id of paneIds) {
    const weight = reconciled[id]!;
    if (weight < minBound) deficit += minBound - weight;
    else available += weight - minBound;
  }
  if (deficit === 0) return reconciled;

  const next: Record<string, number> = {};
  for (const id of paneIds) {
    const weight = reconciled[id]!;
    next[id] =
      weight < minBound
        ? minBound
        : weight - (deficit * (weight - minBound)) / available;
  }
  return next;
}

export interface ResizeAdjacentPanesParams {
  paneIds: readonly string[];
  weights: Readonly<Record<string, number>>;
  leftIndex: number;
  deltaPx: number;
  containerWidth: number;
}

export function resizeAdjacentPanes({
  paneIds,
  weights,
  leftIndex,
  deltaPx,
  containerWidth,
}: ResizeAdjacentPanesParams): Record<string, number> {
  const reconciled = reconcilePaneWeights(paneIds, weights);
  if (
    !Number.isInteger(leftIndex) ||
    leftIndex < 0 ||
    leftIndex + 1 >= paneIds.length ||
    !Number.isFinite(deltaPx) ||
    deltaPx === 0 ||
    !Number.isFinite(containerWidth) ||
    containerWidth <= 0
  ) {
    return reconciled;
  }

  const leftId = paneIds[leftIndex]!;
  const rightId = paneIds[leftIndex + 1]!;
  const leftWeight = reconciled[leftId]!;
  const rightWeight = reconciled[rightId]!;
  const pairSum = leftWeight + rightWeight;
  const totalWeight = paneIds.length;

  const dividerCount = Math.max(0, paneIds.length - 1);
  const effectiveWidth = Math.max(
    1,
    containerWidth - dividerCount * SPLIT_DIVIDER_WIDTH_PX,
  );
  const deltaWeight = (deltaPx / effectiveWidth) * totalWeight;
  const minWeightByPx =
    (SPLIT_MIN_PANE_WIDTH_PX / effectiveWidth) * totalWeight;
  const minBound = Math.max(SPLIT_MIN_WEIGHT_FLOOR, minWeightByPx);
  // When the viewport cannot fit two minimum-width panes within this pair's
  // weight budget, preserve the user's tuned ratio instead of snapping to 50/50.
  if (!(minBound < pairSum / 2)) {
    return reconciled;
  }
  const maxLeft = pairSum - minBound;
  const nextLeft = Math.min(
    maxLeft,
    Math.max(minBound, leftWeight + deltaWeight),
  );
  const nextRight = pairSum - nextLeft;

  if (!Number.isFinite(nextLeft) || !Number.isFinite(nextRight)) {
    return reconciled;
  }
  return {
    ...reconciled,
    [leftId]: nextLeft,
    [rightId]: nextRight,
  };
}

export interface ResizePairExtremeParams {
  paneIds: readonly string[];
  weights: Readonly<Record<string, number>>;
  leftIndex: number;
  extreme: 'min' | 'max';
  containerWidth: number;
}

/**
 * Jump the left (primary) pane of an adjacent pair to its minimum or maximum
 * legal width without altering any other pane's weight (WAI-ARIA Home / End).
 */
export function resizePairToExtreme({
  paneIds,
  weights,
  leftIndex,
  extreme,
  containerWidth,
}: ResizePairExtremeParams): Record<string, number> {
  const reconciled = reconcilePaneWeights(paneIds, weights);
  if (
    !Number.isInteger(leftIndex) ||
    leftIndex < 0 ||
    leftIndex + 1 >= paneIds.length ||
    !Number.isFinite(containerWidth) ||
    containerWidth <= 0
  ) {
    return reconciled;
  }

  const leftId = paneIds[leftIndex]!;
  const rightId = paneIds[leftIndex + 1]!;
  const pairSum = reconciled[leftId]! + reconciled[rightId]!;
  const totalWeight = paneIds.length;
  const dividerCount = Math.max(0, paneIds.length - 1);
  const effectiveWidth = Math.max(
    1,
    containerWidth - dividerCount * SPLIT_DIVIDER_WIDTH_PX,
  );
  const minWeightByPx =
    (SPLIT_MIN_PANE_WIDTH_PX / effectiveWidth) * totalWeight;
  const minBound = Math.max(SPLIT_MIN_WEIGHT_FLOOR, minWeightByPx);
  if (!(minBound < pairSum / 2)) {
    return reconciled;
  }
  const nextLeft = extreme === 'min' ? minBound : pairSum - minBound;
  return {
    ...reconciled,
    [leftId]: nextLeft,
    [rightId]: pairSum - nextLeft,
  };
}

export function reorderPaneIds(
  paneIds: readonly string[],
  fromIndex: number,
  toIndex: number,
): string[] {
  if (
    !Number.isInteger(fromIndex) ||
    !Number.isInteger(toIndex) ||
    fromIndex < 0 ||
    toIndex < 0 ||
    fromIndex >= paneIds.length ||
    toIndex >= paneIds.length ||
    fromIndex === toIndex
  ) {
    return paneIds as string[];
  }
  const next = [...paneIds];
  const [moved] = next.splice(fromIndex, 1);
  next.splice(toIndex, 0, moved!);
  return next;
}

export interface UseSplitLayoutResult {
  layoutMode: SplitLayoutMode;
  setLayoutMode: (mode: SplitLayoutMode) => void;
  weights: Readonly<Record<string, number>>;
  /**
   * Acquire the single-flight resize lock and capture the drag-start weight
   * snapshot. Returns a unique token on success, or `null` if another divider
   * is already being dragged.
   */
  beginResize: () => number | null;
  resizeFromStart: (
    leftIndex: number,
    totalDeltaPx: number,
    containerWidth: number,
    resizeToken?: number,
  ) => void;
  endResize: (resizeToken?: number) => void;
  nudgeDivider: (
    leftIndex: number,
    direction: -1 | 1,
    containerWidth: number,
  ) => void;
  jumpDividerExtreme: (
    leftIndex: number,
    extreme: 'min' | 'max',
    containerWidth: number,
  ) => void;
  resetWeights: () => void;
}

export function useSplitLayout(
  paneIds: readonly string[],
  getContainerWidth?: () => number | undefined,
  renderedPaneWidths?: readonly number[],
  isMaximized = false,
): UseSplitLayoutResult {
  const [layoutMode, setLayoutModeState] = useState<SplitLayoutMode>(() =>
    loadSplitLayoutMode(),
  );
  const effectiveLayout = resolveEffectiveLayoutMode(
    layoutMode,
    paneIds.length,
    isMaximized,
  );
  const [rawWeights, setRawWeights] = useState<Record<string, number>>({});
  const measuredMembersRef = useRef<readonly string[]>(paneIds);
  const lastContainerWidthRef = useRef<number | null>(null);
  const previousPaneIdsRef = useRef<readonly string[]>(paneIds);
  const previousLayoutModeRef = useRef(layoutMode);
  const previousEffectiveLayoutRef = useRef(effectiveLayout);
  const pendingColumnFloorIdsRef = useRef<Set<string>>(new Set());

  const weights = useMemo(
    () => reconcilePaneWeights(paneIds, rawWeights),
    [paneIds, rawWeights],
  );

  useEffect(() => {
    const previous = previousPaneIdsRef.current;
    previousPaneIdsRef.current = paneIds;
    const previousLayoutMode = previousLayoutModeRef.current;
    previousLayoutModeRef.current = layoutMode;
    const previousEffectiveLayout = previousEffectiveLayoutRef.current;
    previousEffectiveLayoutRef.current = effectiveLayout;
    const addedPane = paneIds.some((id) => !previous.includes(id));
    const pendingFloorIds = pendingColumnFloorIdsRef.current;
    // Every membership change persists the visible survivor proportions.
    // Only an addition, or returning to column layout from another layout
    // that still has a pane added while non-columnar, may re-apply the pixel
    // floor.
    setRawWeights((current) => reconcilePaneWeights(paneIds, current));
    if (effectiveLayout !== 'columns') {
      for (const id of paneIds) {
        if (!previous.includes(id)) pendingFloorIds.add(id);
      }
      for (const id of previous) {
        if (!paneIds.includes(id)) pendingFloorIds.delete(id);
      }
      return;
    }
    const hadPendingFloor = Array.from(pendingFloorIds).some((id) =>
      paneIds.includes(id),
    );
    pendingFloorIds.clear();
    const returnedFromSolo =
      previousEffectiveLayout === 'solo' && paneIds.length > 1;
    const returnedToColumns =
      layoutMode === 'columns' &&
      previousLayoutMode !== 'columns' &&
      previousEffectiveLayout !== 'columns' &&
      paneIds.length > 1;
    const autoDroppedFromGrid =
      previousEffectiveLayout === 'grid' &&
      layoutMode !== 'columns' &&
      effectiveLayout === 'columns';
    if (autoDroppedFromGrid) return;
    const shouldFloor =
      addedPane || returnedToColumns || (returnedFromSolo && hadPendingFloor);
    if (!shouldFloor) return;
    // Measure at the moment the pane set changes: ref updates only happen in
    // gestures, so a viewport/sidebar shrink must not divide with old geometry.
    const measuredWidth = getContainerWidth?.();
    if (Number.isFinite(measuredWidth) && (measuredWidth ?? 0) > 0) {
      lastContainerWidthRef.current = measuredWidth ?? null;
    }
    // A rejected measurement never overwrites the last good geometry.
    const width = lastContainerWidthRef.current;
    if (width === null) return;
    // Persist the correction: only flooring inside the render-time memo would
    // let the next keyboard resize (or a fresh same-set ids array) renormalize
    // the stale raw record and put the pane back under the CSS clamp.
    setRawWeights((current) =>
      enforcePaneWidthFloor({
        paneIds,
        weights: current,
        containerWidth: width,
      }),
    );
  }, [paneIds, getContainerWidth, effectiveLayout, layoutMode]);

  useEffect(() => {
    const widths = renderedPaneWidths;
    if (!widths || widths.length !== paneIds.length) return;
    if (!widths.every((width) => width > 0 && Number.isFinite(width))) return;
    const sameMembers =
      measuredMembersRef.current.length === paneIds.length &&
      paneIds.every((id) => measuredMembersRef.current.includes(id));
    measuredMembersRef.current = [...paneIds];
    // Membership changes first apply their own ratio/floor reconciliation;
    // CSS-clamped removal bounds must not overwrite those survivor ratios.
    if (!sameMembers) return;
    const measured = Object.fromEntries(
      paneIds.map((id, index) => [id, widths[index]]),
    );
    setRawWeights((current) => {
      const next = reconcilePaneWeights(paneIds, measured);
      const visible = reconcilePaneWeights(paneIds, current);
      return paneIds.every(
        (id) => Math.abs(next[id]! - visible[id]!) < 0.000001,
      )
        ? current
        : next;
    });
  }, [paneIds, renderedPaneWidths]);

  const paneIdsRef = useRef(paneIds);
  paneIdsRef.current = paneIds;
  const weightsRef = useRef(weights);
  weightsRef.current = weights;
  const dragBaseWeightsRef = useRef<Record<string, number> | null>(null);
  const activeResizeTokenRef = useRef<number | null>(null);
  const nextResizeTokenRef = useRef(0);

  const setLayoutMode = useCallback((mode: SplitLayoutMode) => {
    setLayoutModeState(mode);
    saveSplitLayoutMode(mode);
  }, []);

  const beginResize = useCallback((): number | null => {
    if (activeResizeTokenRef.current !== null) {
      return null;
    }
    const token = ++nextResizeTokenRef.current;
    activeResizeTokenRef.current = token;
    dragBaseWeightsRef.current = weightsRef.current;
    return token;
  }, []);

  const resizeFromStart = useCallback(
    (
      leftIndex: number,
      totalDeltaPx: number,
      containerWidth: number,
      resizeToken?: number,
    ) => {
      if (
        resizeToken !== undefined &&
        activeResizeTokenRef.current !== resizeToken
      ) {
        return;
      }
      const base = dragBaseWeightsRef.current ?? weightsRef.current;
      if (Number.isFinite(containerWidth) && containerWidth > 0) {
        lastContainerWidthRef.current = containerWidth;
      }
      const next = resizeAdjacentPanes({
        paneIds: paneIdsRef.current,
        weights: base,
        leftIndex,
        deltaPx: totalDeltaPx,
        containerWidth,
      });
      setRawWeights(next);
    },
    [],
  );

  const endResize = useCallback((resizeToken?: number) => {
    if (
      resizeToken !== undefined &&
      activeResizeTokenRef.current !== resizeToken
    ) {
      return;
    }
    activeResizeTokenRef.current = null;
    dragBaseWeightsRef.current = null;
  }, []);

  const nudgeDivider = useCallback(
    (leftIndex: number, direction: -1 | 1, containerWidth: number) => {
      if (Number.isFinite(containerWidth) && containerWidth > 0) {
        lastContainerWidthRef.current = containerWidth;
      }
      const effectiveWidth =
        Number.isFinite(containerWidth) && containerWidth > 0
          ? containerWidth
          : paneIdsRef.current.length * SPLIT_MIN_PANE_WIDTH_PX;
      const deltaPx =
        direction * Math.max(24, effectiveWidth * SPLIT_KEYBOARD_RESIZE_RATIO);
      const next = resizeAdjacentPanes({
        paneIds: paneIdsRef.current,
        weights: weightsRef.current,
        leftIndex,
        deltaPx,
        containerWidth: effectiveWidth,
      });
      setRawWeights(next);
    },
    [],
  );

  const jumpDividerExtreme = useCallback(
    (leftIndex: number, extreme: 'min' | 'max', containerWidth: number) => {
      if (Number.isFinite(containerWidth) && containerWidth > 0) {
        lastContainerWidthRef.current = containerWidth;
      }
      const effectiveWidth =
        Number.isFinite(containerWidth) && containerWidth > 0
          ? containerWidth
          : paneIdsRef.current.length * SPLIT_MIN_PANE_WIDTH_PX;
      const next = resizePairToExtreme({
        paneIds: paneIdsRef.current,
        weights: weightsRef.current,
        leftIndex,
        extreme,
        containerWidth: effectiveWidth,
      });
      setRawWeights(next);
    },
    [],
  );

  const resetWeights = useCallback(() => {
    activeResizeTokenRef.current = null;
    dragBaseWeightsRef.current = null;
    setRawWeights(resetPaneWeights(paneIdsRef.current));
  }, []);

  return {
    layoutMode,
    setLayoutMode,
    weights,
    beginResize,
    resizeFromStart,
    endResize,
    nudgeDivider,
    jumpDividerExtreme,
    resetWeights,
  };
}
