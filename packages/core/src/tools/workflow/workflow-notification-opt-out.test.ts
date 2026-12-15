/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type { Config } from '../../config/config.js';
import { WorkflowRunRegistry } from '../../agents/workflow-run-registry.js';
import { WorkflowTool } from './workflow.js';

describe('workflow completion notification opt-out', () => {
  it('sends no completion notification after it is explicitly disabled', async () => {
    const registry = new WorkflowRunRegistry();
    const completion = vi.fn();
    registry.setCompletionCallback(completion);
    const config = {
      isInteractive: () => true,
      getWorkflowRunRegistry: () => registry,
      getSkipWorkflowUsageWarning: () => true,
    } as unknown as Config;
    const invocation = new WorkflowTool(config, {
      dispatch: async () => 'unused',
    }).build({ script: 'return 42;' });
    (
      invocation as unknown as {
        setCompletionNotificationEnabled: (enabled: boolean) => void;
      }
    ).setCompletionNotificationEnabled(false);

    const result = await invocation.execute(new AbortController().signal);

    expect(JSON.stringify(result.llmContent)).toContain('42');
    expect(completion).not.toHaveBeenCalled();
  });
});
