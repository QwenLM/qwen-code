/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Config } from '../config/config.js';
import { MessageBus } from '../confirmation-bus/message-bus.js';
import {
  MessageBusType,
  type HookExecutionRequest,
} from '../confirmation-bus/types.js';
import { HookSystem } from '../hooks/hookSystem.js';
import {
  HookEventName,
  HookType,
  PermissionMode,
  type CommandHookConfig,
} from '../hooks/types.js';
import { firePostToolUseHook } from './toolHookTriggers.js';

/** A node command hook replacing the output with `expr`, of its stdin `input`. */
const replaceWith = (expr: string, exitCode = 0): CommandHookConfig => ({
  type: HookType.Command,
  command: process.execPath,
  args: [
    '-e',
    `let s = '';
process.stdin.on('data', (d) => (s += d)).on('end', () => {
  const input = JSON.parse(s);
  const llmContent = ${expr};
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PostToolUse', updatedToolOutput: { llmContent } } }));
  process.exitCode = ${exitCode};
});`,
  ],
});

const IMAGE = { inlineData: { mimeType: 'image/png', data: 'iVBORw0KGgo=' } };

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'tool-output-hooks-'));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

async function run(hooks: CommandHookConfig[], sequential = false) {
  const bus = new MessageBus();
  const config = {
    getSessionId: () => 'session-1',
    getProjectRoot: () => root,
    getTargetDir: () => root,
    getWorkingDir: () => root,
    getTranscriptPath: () => join(root, 'transcript.jsonl'),
    getSessionSourceType: () => undefined,
    getSessionSourceId: () => undefined,
    getApprovalMode: () => 'default',
    isTrustedFolder: () => true,
    isExplicitlyTrustedFolder: () => true,
    getDisableAllHooks: () => false,
    isSafeMode: () => false,
    getBareMode: () => false,
    getAllowedHttpHookUrls: () => [],
    getAllowPrivateNetworkHooks: () => false,
    getSystemHooks: () => undefined,
    getUserHooks: () => ({
      [HookEventName.PostToolUse]: [{ matcher: '', hooks, sequential }],
    }),
    getProjectHooks: () => undefined,
    getExtensions: () => [],
    getUsageStatisticsEnabled: () => false,
    getMessageBus: () => bus,
  } as unknown as Config;
  const system = new HookSystem(config);
  await system.initialize({ skipFileWatching: true });
  bus.subscribe<HookExecutionRequest>(
    MessageBusType.HOOK_EXECUTION_REQUEST,
    async ({ correlationId, input }) => {
      const output = await system.firePostToolUseEvent(
        'read_file',
        {},
        input['tool_response'] as Record<string, unknown>,
        'tool-use-1',
        PermissionMode.Default,
      );
      await bus.publish({
        type: MessageBusType.HOOK_EXECUTION_RESPONSE,
        correlationId,
        success: true,
        output: output && { ...output },
      });
    },
  );
  return firePostToolUseHook(
    bus,
    'read_file',
    {},
    {
      llmContent: [{ text: 'API_KEY=secret' }, IMAGE],
      returnDisplay: 'Read 1 file',
    },
    'tool-use-1',
    PermissionMode.Default,
  );
}

describe.skipIf(process.platform === 'win32')(
  'PostToolUse updatedToolOutput from command hooks',
  () => {
    it('takes a redacted copy of the tool output and ignores a failed hook', async () => {
      const redact = replaceWith(
        `JSON.parse(JSON.stringify(input.tool_response.llmContent).replace('secret', '[redacted]'))`,
      );
      const failed = replaceWith(`'from a failed hook'`, 1);

      expect((await run([redact, failed])).updatedToolOutput).toEqual([
        { text: 'API_KEY=[redacted]' },
        IMAGE,
      ]);
    });

    it('gives a sequential hook the previous replacement', async () => {
      const first = replaceWith(`'first'`);
      const second = replaceWith(`input.tool_response.llmContent + ' second'`);

      expect((await run([first, second], true)).updatedToolOutput).toBe(
        'first second',
      );
    });
  },
);
