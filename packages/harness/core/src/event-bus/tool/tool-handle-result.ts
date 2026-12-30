/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ToolCallResult } from '../../tool-executor/tool-executor.js';

export interface ToolHandleResult {
  toolCall?: Promise<ToolCallResult>;
}
