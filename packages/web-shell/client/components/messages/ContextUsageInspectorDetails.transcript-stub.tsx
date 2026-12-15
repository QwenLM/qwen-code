/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ReactNode } from 'react';
import type { ContextUsageLiveDetailArgs } from './ContextUsageInspectorDetails';

export const renderContextUsageLiveDetails:
  | ((args: ContextUsageLiveDetailArgs) => ReactNode)
  | null = null;
