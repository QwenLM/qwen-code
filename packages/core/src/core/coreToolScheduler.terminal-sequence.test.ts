/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { ApprovalMode } from '../config/config.js';
import { MessageBus } from '../confirmation-bus/message-bus.js';
import { MessageBusType } from '../confirmation-bus/types.js';
import type { HookExecutionRequest } from '../confirmation-bus/types.js';
import {
  emitHookTerminalSequences,
  setHookTerminalSequenceSink,
} from '../hooks/hook-terminal-sequence.js';
import { HookEventName, HookType } from '../hooks/types.js';
import { makeFakeConfig } from '../test-utils/config.js';
import {
  MockTool,
  MOCK_TOOL_GET_CONFIRMATION_DETAILS,
  MOCK_TOOL_GET_DEFAULT_PERMISSION,
} from '../test-utils/mock-tool.js';
import { ToolNames } from '../tools/tool-names.js';
import { ToolRegistry } from '../tools/tool-registry.js';
import { ToolConfirmationOutcome } from '../tools/tools.js';
import { CoreToolScheduler } from './coreToolScheduler.js';
import type { ToolCall } from './coreToolScheduler.js';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe('CoreToolScheduler permission notification terminal sequences', () => {
  it.each([true, false])(
    'forwards a permission notification only while its batch is open (%s)',
    async (batchOpen) => {
      const notification = deferred();
      const notificationFinished = deferred();
      const config = makeFakeConfig({
        approvalMode: ApprovalMode.DEFAULT,
        disableAllHooks: false,
        interactive: true,
        usageStatisticsEnabled: false,
      });
      const registry = new ToolRegistry(config);
      registry.registerTool(
        new MockTool({
          name: ToolNames.SHELL,
          getDefaultPermission: MOCK_TOOL_GET_DEFAULT_PERMISSION,
          getConfirmationDetails: MOCK_TOOL_GET_CONFIRMATION_DETAILS,
        }),
      );
      config.getToolRegistry = () => registry;

      const messageBus = new MessageBus();
      messageBus.subscribe<HookExecutionRequest>(
        MessageBusType.HOOK_EXECUTION_REQUEST,
        async ({ eventName, correlationId }) => {
          if (eventName === HookEventName.Notification) {
            await notification.promise;
            emitHookTerminalSequences(config, [
              {
                hookConfig: { type: HookType.Command, command: 'true' },
                eventName: HookEventName.Notification,
                success: true,
                duration: 0,
                output: { terminalSequence: '\x07' },
              },
            ]);
            notificationFinished.resolve();
          }
          await messageBus.publish({
            type: MessageBusType.HOOK_EXECUTION_RESPONSE,
            correlationId,
            success: true,
            output: {},
          });
        },
      );
      config.setMessageBus(messageBus);

      let open = true;
      const onAllToolCallsComplete = vi.fn();
      const onToolCallsUpdate = vi.fn<(calls: ToolCall[]) => void>();
      const scheduler = new CoreToolScheduler({
        config,
        getPreferredEditor: () => 'vscode',
        onEditorClose: vi.fn(),
        onAllToolCallsComplete,
        onToolCallsUpdate,
        shouldEmitPermissionPromptTerminalSequence: () => open,
      });
      const sink = vi.fn();
      const remove = setHookTerminalSequenceSink(config, sink);
      try {
        await scheduler.schedule(
          {
            callId: 'permission-notice',
            name: ToolNames.SHELL,
            args: { command: 'true' },
            isClientInitiated: false,
            prompt_id: 'prompt-permission-notice',
          },
          new AbortController().signal,
        );
        const waiting = await vi.waitFor(() => {
          const call = onToolCallsUpdate.mock.calls
            .flatMap(([calls]) => calls)
            .find((call) => call.status === 'awaiting_approval');
          if (!call) throw new Error('Waiting for shell approval');
          return call;
        });
        if (!batchOpen) {
          await waiting.confirmationDetails.onConfirm(
            ToolConfirmationOutcome.Cancel,
          );
          await vi.waitFor(() =>
            expect(onAllToolCallsComplete).toHaveBeenCalledOnce(),
          );
          open = false;
        }
        notification.resolve();
        await notificationFinished.promise;
        expect(sink.mock.calls).toEqual(batchOpen ? [['\x07']] : []);
        if (batchOpen) {
          await waiting.confirmationDetails.onConfirm(
            ToolConfirmationOutcome.Cancel,
          );
        }
      } finally {
        notification.resolve();
        remove();
      }
    },
  );
});
