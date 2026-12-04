/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export const TOOL_MODE_SETTINGS = {
  mode: {
    type: 'enum',
    label: 'Tool Mode',
    category: 'Tools',
    requiresRestart: true,
    default: 'direct',
    description:
      'Call tools directly, run each exec in a fresh JavaScript sandbox, or keep JavaScript bindings across exec calls in the main session. Safe and bare modes use direct tools.',
    showInDialog: true,
    options: [
      { value: 'direct', label: 'Direct' },
      { value: 'code_mode', label: 'Code Mode' },
      { value: 'repl', label: 'Persistent REPL' },
    ],
  },
  freeform: {
    type: 'boolean',
    label: 'Freeform Tool Input (Experimental)',
    category: 'Tools',
    requiresRestart: true,
    default: false,
    description:
      'Use raw text input for exec in code_mode or repl mode on OpenAI Responses models. Enable only for endpoints that support Responses Custom Tools.',
    showInDialog: false,
  },
} as const;
