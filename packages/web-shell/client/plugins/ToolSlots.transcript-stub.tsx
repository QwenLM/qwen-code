/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ReactNode } from 'react';
import type {
  ToolHeaderExtraRenderer,
  ToolHeaderExtraRenderInfo,
} from '../customization';

export function useToolViewSlotEntry() {
  return undefined;
}

export function ToolViewSlotRenderer() {
  return null;
}

const NEVER_MATCH = () => false;

export function useToolHeaderExtraSlotMatcher() {
  return NEVER_MATCH;
}

export function useAnyToolMatchesHeaderExtraSlot(): boolean {
  return false;
}

export function ToolHeaderExtraSlot({
  info,
  legacyRenderer,
  renderDefault,
}: {
  info: ToolHeaderExtraRenderInfo;
  legacyRenderer?: ToolHeaderExtraRenderer;
  renderDefault: () => ReactNode;
}) {
  const legacy = legacyRenderer?.(info);
  return legacy ? <>{legacy}</> : <>{renderDefault()}</>;
}

export function ToolAnnotationSlot() {
  return null;
}
