/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { FunctionDeclaration } from '@google/genai';
import { HOSTED_WORKSPACE_FILE_TOOLS } from './hosted-workspace-file-tools.js';
import {
  HOSTED_TODO_CONTENT_MAX_CHARS,
  HOSTED_TODO_MAX_DEPENDENCIES,
  HOSTED_TODO_MAX_ITEMS,
} from './hosted-workspace-tool-input.js';

export const HOSTED_WEB_FETCH_TOOL: FunctionDeclaration = {
  name: 'web_fetch',
  description:
    'Fetch a public HTTPS web page from the Session Runtime. Returns bounded text and HTTP metadata; HTML is converted to Markdown. Use prompt to describe what to extract and answer using the returned content. Private networks, authenticated URLs and binary downloads are unavailable. Cross-host redirects require a new call. Outbound requests require approval in default and auto-edit modes.',
  parametersJsonSchema: {
    type: 'object',
    properties: {
      url: { type: 'string', description: 'The public HTTPS URL to fetch.' },
      prompt: {
        type: 'string',
        description: 'Information to extract from the page.',
      },
      format: { type: 'string', enum: ['auto', 'markdown', 'html', 'text'] },
    },
    required: ['url', 'prompt'],
    additionalProperties: false,
  },
};

export const HOSTED_WORKSPACE_SHELL_TOOLS: FunctionDeclaration[] = [
  ...HOSTED_WORKSPACE_FILE_TOOLS,
  HOSTED_WEB_FETCH_TOOL,
  {
    name: 'run_shell_command',
    description:
      'Run a command in the saved Workspace working directory. Complete stdout and stderr are retained; the model receives a bounded preview. With is_background the command runs detached: the call returns a durable handle at once, the process outlives the turn and holds its Runtime until it exits, and its output lands as a task Artifact. Shell file mutations are not backed up. Changing tracked file content or permissions can cause subsequent Write/Edit and undo conflicts.',
    parametersJsonSchema: {
      type: 'object',
      properties: {
        command: { type: 'string' },
        timeout: { type: 'integer', minimum: 1, maximum: 600000 },
        description: { type: 'string' },
        is_background: { type: 'boolean' },
      },
      required: ['command'],
      additionalProperties: false,
    },
  },
  {
    name: 'monitor',
    description:
      'Watch a shell command in the saved Workspace working directory and receive its stdout lines as observations while it runs. Observations aggregate by one-second-or-longer debounce windows, so `max_events` counts windows, not lines; `idle_timeout_ms` bounds the silent stretch between windows ending the watch. The watch is admitted only on Sessions whose Monitor path is enabled.',
    parametersJsonSchema: {
      type: 'object',
      properties: {
        command: { type: 'string' },
        idle_timeout_ms: { type: 'integer', minimum: 1, maximum: 600000 },
        max_events: { type: 'integer', minimum: 1, maximum: 10000 },
        description: { type: 'string' },
      },
      required: ['command'],
      additionalProperties: false,
    },
  },
];

const HOSTED_FOREGROUND_SHELL_DESCRIPTION =
  'Run one foreground shell command in the saved Session working directory. Timeout is 1..600000 ms. Shell file mutations are not backed up. Changing tracked file content or permissions can cause subsequent Write/Edit and undo conflicts.';

export function hostedForegroundShellTool(): FunctionDeclaration {
  const shell = HOSTED_WORKSPACE_SHELL_TOOLS.find(
    (tool) => tool.name === 'run_shell_command',
  )!;
  const schema = structuredClone(shell.parametersJsonSchema) as {
    properties?: Record<string, unknown>;
  };
  delete schema.properties?.['is_background'];
  return {
    ...shell,
    description: HOSTED_FOREGROUND_SHELL_DESCRIPTION,
    parametersJsonSchema: schema,
  };
}

export const HOSTED_WORKSPACE_EXTERNAL_SHELL_TOOLS: FunctionDeclaration[] = [
  ...HOSTED_WORKSPACE_FILE_TOOLS,
  hostedForegroundShellTool(),
];

export const HOSTED_GLOB_TOOL: FunctionDeclaration = {
  name: 'glob',
  description:
    'Find files and directories by name pattern in the remote Workspace, for example "**/*.ts". Returns paths relative to the saved Session working directory, sorted by modification time (newest first).',
  parametersJsonSchema: {
    type: 'object',
    properties: {
      pattern: { type: 'string' },
      path: {
        type: 'string',
        description:
          'Directory to search, relative to the saved Session working directory. Omit to search the whole working directory.',
      },
    },
    required: ['pattern'],
    additionalProperties: false,
  },
};

export const HOSTED_TODO_WRITE_TOOL: FunctionDeclaration = {
  name: 'todo_write',
  description:
    'Create or replace the task list of this Session for complex or multi-step work. Send the whole list each time: the call replaces the stored list, and while the plan has unfinished items an omitted `blockedBy` is preserved for an id that already exists.',
  parametersJsonSchema: {
    type: 'object',
    properties: {
      todos: {
        type: 'array',
        description:
          'The complete updated task list. Keep the whole list under about 16,000 bytes of JSON; prefer fewer, shorter items.',
        maxItems: HOSTED_TODO_MAX_ITEMS,
        items: {
          type: 'object',
          properties: {
            id: { type: 'string', minLength: 1, maxLength: 500 },
            content: {
              type: 'string',
              minLength: 1,
              maxLength: HOSTED_TODO_CONTENT_MAX_CHARS,
            },
            status: {
              type: 'string',
              enum: ['pending', 'in_progress', 'completed'],
            },
            blockedBy: {
              type: 'array',
              items: { type: 'string', maxLength: 500 },
              uniqueItems: true,
              maxItems: HOSTED_TODO_MAX_DEPENDENCIES,
              description:
                'Task IDs that must finish before this item. While the plan has unfinished items, omitted dependencies are preserved for existing ids; send [] to remove them.',
            },
          },
          required: ['id', 'content', 'status'],
          additionalProperties: false,
        },
      },
    },
    required: ['todos'],
    additionalProperties: false,
  },
};
