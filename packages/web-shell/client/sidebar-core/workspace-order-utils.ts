/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export function normalizeOrderKeys(keys: readonly string[]): string[] {
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const key of keys) {
    if (typeof key !== 'string' || key.length === 0 || seen.has(key)) continue;
    seen.add(key);
    normalized.push(key);
  }
  return normalized;
}

export function replaceVisibleOrder(
  orderedVisible: readonly string[],
  savedOrder: readonly string[],
): string[] {
  const visible = new Set(orderedVisible);
  let index = 0;
  const result = normalizeOrderKeys(savedOrder).map((key) =>
    visible.has(key) ? orderedVisible[index++]! : key,
  );
  return result.concat(orderedVisible.slice(index));
}

export function reorderOrderKeys(
  visibleKeys: readonly string[],
  savedOrder: readonly string[],
  movedKey: string,
  targetKey: string,
  after: boolean,
): string[] | null {
  if (movedKey === targetKey) return null;
  const from = visibleKeys.indexOf(movedKey);
  const target = visibleKeys.indexOf(targetKey);
  if (from === -1 || target === -1) return null;
  const nextVisible = visibleKeys.filter((key) => key !== movedKey);
  const targetIndex = nextVisible.indexOf(targetKey);
  if (targetIndex === -1) return null;
  nextVisible.splice(targetIndex + (after ? 1 : 0), 0, movedKey);
  if (nextVisible.every((key, index) => key === visibleKeys[index])) {
    return null;
  }
  return replaceVisibleOrder(nextVisible, savedOrder);
}

export function moveOrderKey(
  visibleKeys: readonly string[],
  savedOrder: readonly string[],
  movedKey: string,
  delta: -1 | 1,
): string[] | null {
  const from = visibleKeys.indexOf(movedKey);
  const to = from + delta;
  if (from === -1 || to < 0 || to >= visibleKeys.length) return null;
  const nextVisible = [...visibleKeys];
  nextVisible.splice(from, 1);
  nextVisible.splice(to, 0, movedKey);
  return replaceVisibleOrder(nextVisible, savedOrder);
}
