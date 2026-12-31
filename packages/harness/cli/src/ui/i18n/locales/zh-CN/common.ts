/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { enCommon } from '../en/common.js';

export const zhCNCommon = {
  'auth.hint.navigate': '↑/↓ 导航',
  'auth.hint.select': 'Enter 选择',
} as const satisfies Record<keyof typeof enCommon, string>;
