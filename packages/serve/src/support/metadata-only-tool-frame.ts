/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export function isMetadataOnlyToolFrame(update: {
  status?: unknown;
  content?: unknown;
  title?: unknown;
  kind?: unknown;
  rawInput?: unknown;
  rawOutput?: unknown;
}): boolean {
  return (
    update.status === undefined &&
    update.content === undefined &&
    update.title === undefined &&
    update.kind === undefined &&
    update.rawInput === undefined &&
    update.rawOutput === undefined
  );
}
