/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export const AGENT_LOOP_EXPERIMENTAL_SETTINGS = {
  streamingToolDispatch: {
    type: 'boolean' as const,
    label: 'Streaming Tool Dispatch',
    category: 'Experimental',
    requiresRestart: false,
    default: false,
    description:
      'Start eligible local read-only tools (read_file, grep_search, glob, list_directory) on the event-bus kernel as soon as OpenAI Responses marks each call complete (response.output_item.done), instead of waiting for the full model stream to end. Stays off when tool lifecycle hooks, Mod tool hooks, managed remote execution, or finite headless tool budgets are active. Can be overridden via QWEN_CODE_ENABLE_STREAMING_TOOL_DISPATCH=1 or =0. A project `.env` or `settings.env` cannot set it.',
    showInDialog: true,
  },
};
