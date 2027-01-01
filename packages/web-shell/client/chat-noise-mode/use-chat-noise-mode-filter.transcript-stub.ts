/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DisplayItem } from '../components/MessageList';
import type { ChatNoiseModeFilterHandle } from './use-chat-noise-mode-filter';

const PASSTHROUGH_FILTER: ChatNoiseModeFilterHandle = {
  mode: 'show-all',
  apply: (items: readonly DisplayItem[]) => items as DisplayItem[],
  isHiddenStreamingTail: () => false,
  isTargetVisible: () => true,
  revealTarget: () => false,
};

export function useChatNoiseModeFilter(): ChatNoiseModeFilterHandle {
  return PASSTHROUGH_FILTER;
}
