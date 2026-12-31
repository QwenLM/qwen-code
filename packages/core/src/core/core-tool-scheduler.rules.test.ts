/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as path from 'node:path';
import { expect, it, vi } from 'vitest';
import { ApprovalMode } from '../config/approval-mode.js';
import { ConditionalRulesRegistry } from '../config/rulesDiscovery.js';
import { makeFakeConfig } from '../test-utils/config.js';
import { MockTool } from '../test-utils/mock-tool.js';
import { ToolNames } from '../tools/tool-names.js';
import { ToolRegistry } from '../tools/tool-registry.js';
import {
  CoreToolScheduler,
  type CompletedToolCall,
} from './coreToolScheduler.js';

it('delivers a conditional rule only on the first successful matching read', async () => {
  const root = process.cwd();
  const config = makeFakeConfig({ approvalMode: ApprovalMode.YOLO });
  config.setConditionalRulesRegistry(
    new ConditionalRulesRegistry(
      [{ filePath: 'rule.md', paths: ['src/**'], content: 'Use cents' }],
      root,
    ),
  );
  const tools = new ToolRegistry(config);
  tools.registerTool(
    new MockTool({
      name: ToolNames.READ_FILE,
      execute: async ({ file_path }) => ({
        llmContent: String(file_path),
        returnDisplay: '',
      }),
    }),
  );
  config.getToolRegistry = () => tools;
  const completed: CompletedToolCall[] = [];
  const scheduler = new CoreToolScheduler({
    config,
    getPreferredEditor: () => undefined,
    onEditorClose: vi.fn(),
    onAllToolCallsComplete: async (calls) => {
      completed.push(...calls);
    },
  });

  async function read(file: string) {
    await scheduler.schedule(
      {
        callId: file,
        name: ToolNames.READ_FILE,
        args: { file_path: path.join(root, 'src', file) },
        isClientInitiated: false,
        prompt_id: 'prompt',
      },
      new AbortController().signal,
    );
    const call = completed.at(-1)!;
    expect(call.status).toBe('success');
    const part = call.response.responseParts.find((p) => p.functionResponse);
    const output = part?.functionResponse?.response?.['output'];
    expect(output).toContain(file);
    return output;
  }

  expect(await read('a.ts')).toContain('Use cents');
  expect(await read('b.ts')).not.toContain('Use cents');
});
