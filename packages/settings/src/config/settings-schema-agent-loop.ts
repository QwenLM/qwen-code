/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export const AGENT_LOOP_EXPERIMENTAL_SETTINGS = {
  unifiedAgentLoop: {
    type: 'boolean' as const,
    label: 'Unified Agent Loop',
    category: 'Experimental',
    requiresRestart: true,
    default: undefined as boolean | undefined,
    unsetToggleValue: true,
    description:
      'Run sessions on the shared agent loop. When unset, every surface runs on the shared loop: headless sessions (`-p` and stream-json), ACP sessions (Zed, VS Code, Web Shell, channels), the Ink TUI, OpenTUI, subagents, speculation (the predicted next prompt in the Ink TUI) and the Hosted Harness, which runs its model rounds on it while keeping its journaled tool dispatch. `true` does the same, and `false` keeps speculation and the Hosted Harness on their own loop. Headless sessions, ACP sessions, the Ink TUI, OpenTUI and subagents always run on the shared loop, whatever this setting or the environment variable says, so a subagent of a session kept on its own loop still runs the shared loop. The QWEN_CODE_ENABLE_UNIFIED_AGENT_LOOP environment variable overrides this setting per surface: `1` enables every surface, `0` disables every surface, and a comma-separated list such as `speculation,hosted=0` forces individual surfaces (headless, acp, ink, opentui, agent-core, speculation, hosted). A bare `1`/`0` is only recognized as the whole value, not inside a list; surfaces the list does not name fall back to this setting. A project `.env` or `settings.env` cannot set it.',
    showInDialog: true,
  },
  eventBusAgentLoop: {
    type: 'boolean' as const,
    label: 'Event-Bus Agent Loop',
    category: 'Experimental',
    requiresRestart: true,
    default: undefined as boolean | undefined,
    unsetToggleValue: true,
    description:
      'Run the shared agent loop on the event-bus architecture. Applies to the surfaces that run on the shared agent loop: headless sessions (`-p` and stream-json), ACP sessions (Zed, VS Code, Web Shell, channels), the Ink TUI, OpenTUI and subagents by default; other surfaces keep their current loop internals. When unset, headless and ACP sessions, the Ink TUI, OpenTUI and subagents run on the kernel. `true` selects the kernel, and `false` selects the procedural path, including for those five. The QWEN_CODE_ENABLE_EVENT_BUS_AGENT_LOOP environment variable overrides this setting: `1` enables it, `0` disables it, and a comma-separated list such as `headless=0` forces individual surfaces (headless, acp, ink, opentui, agent-core; `speculation` is reserved). Only those wired surfaces take effect today; a bare `1`/`0` is only recognized as the whole value, not inside a list, and surfaces the list does not name fall back to this setting. A project `.env` or `settings.env` cannot set it.',
    showInDialog: true,
  },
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
