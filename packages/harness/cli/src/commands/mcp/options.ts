/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ProjectMcpConfigValidator } from '@qwen-code/core';

export interface McpCommandOptions {
  readonly getManagedResourcesProvider?: () => Promise<
    import('@qwen-code/core').ManagedResourcesProvider | undefined
  >;
  readonly projectConfigValidator?: ProjectMcpConfigValidator;
}
