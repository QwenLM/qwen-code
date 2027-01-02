/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { MockTool } from '../../test-utils/mock-tool.js';
import { ToolNames } from '../../tools/tool-names.js';
import { Kind } from '../../tools/tools.js';
import type { ScheduledToolCall } from '../coreToolScheduler.js';
import type { ToolCallRequestInfo } from '../turn.js';
import { partitionToolCalls } from './concurrency.js';

function call(
  callId: string,
  name: string,
  kind: Kind,
  args: ToolCallRequestInfo['args'] = {},
  source?: ToolCallRequestInfo['source'],
): ScheduledToolCall {
  const tool = new MockTool({ name, kind });
  return {
    status: 'scheduled',
    request: {
      callId,
      name,
      args,
      source,
      prompt_id: 'prompt',
      isClientInitiated: false,
    },
    tool,
    invocation: tool.build(args),
  };
}

describe('partitionToolCalls', () => {
  it('groups consecutive safe calls and keeps each unsafe call in order', () => {
    const first = call('first', ToolNames.READ_FILE, Kind.Read);
    const second = call('second', ToolNames.READ_FILE, Kind.Read);
    const edit = call('edit', ToolNames.EDIT, Kind.Edit);
    const write = call('write', ToolNames.WRITE_FILE, Kind.Edit);
    const last = call('last', ToolNames.READ_FILE, Kind.Read);
    expect(
      partitionToolCalls([first, second, edit, write, last], new Set()),
    ).toEqual([
      { concurrent: true, calls: [first, second] },
      { concurrent: false, calls: [edit] },
      { concurrent: false, calls: [write] },
      { concurrent: true, calls: [last] },
    ]);
  });

  it('runs a Code Mode shell call sequentially if a hook replaced its input with a write', () => {
    const shell = call(
      'shell',
      ToolNames.SHELL,
      Kind.Execute,
      { command: 'echo hello > file.txt' },
      'code_mode',
    );
    expect(partitionToolCalls([shell], new Set())).toEqual([
      { concurrent: true, calls: [shell] },
    ]);
    expect(partitionToolCalls([shell], new Set(['shell']))).toEqual([
      { concurrent: false, calls: [shell] },
    ]);
  });
});
