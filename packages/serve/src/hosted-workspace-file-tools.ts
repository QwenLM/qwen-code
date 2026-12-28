/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { FunctionDeclaration } from '@google/genai';
import { PDF_MAX_PAGES_PER_READ } from '@qwen-code/qwen-code-core/utils/pdf.js';

const pathProperty = {
  type: 'string',
  description:
    'Path relative to the saved Session working directory in its remote Workspace. Never use the Harness host path.',
};
const readFilePathProperty = {
  type: 'string',
  description:
    'Path relative to the saved Session working directory in its remote Workspace, or a tool-result:// reference advertised by a truncated tool result (use offset and limit to page by line). Never use the Harness host path.',
};
const HOSTED_READ_FILE_TOOL = {
  name: 'read_file',
  description:
    'Read a file in the remote Workspace, or page through a truncated tool result via its tool-result:// reference. Read before editing an existing file.',
  parametersJsonSchema: {
    type: 'object',
    properties: {
      file_path: readFilePathProperty,
      offset: { type: 'integer', minimum: 0 },
      limit: { type: 'integer', minimum: 1 },
    },
    required: ['file_path'],
    additionalProperties: false,
  },
};
export const HOSTED_PAGED_READ_FILE_TOOL: FunctionDeclaration = {
  ...HOSTED_READ_FILE_TOOL,
  parametersJsonSchema: {
    ...HOSTED_READ_FILE_TOOL.parametersJsonSchema,
    properties: {
      ...HOSTED_READ_FILE_TOOL.parametersJsonSchema.properties,
      pages: {
        type: ['string', 'null'],
        description: `Optional PDF page range to extract as text, such as '3' or '1-5'. Pages start at 1; at most ${PDF_MAX_PAGES_PER_READ} pages per request. Open-ended ranges are unsupported. Omit or set to null for other files.`,
      },
    },
  },
};
// Resident/CSI keeps this restricted schema; ordinary reads use the paged one.
export const HOSTED_WORKSPACE_FILE_TOOLS: FunctionDeclaration[] = [
  HOSTED_READ_FILE_TOOL,
  {
    name: 'write_file',
    description:
      'Write a file in the remote Workspace. Read before overwriting an existing file.',
    parametersJsonSchema: {
      type: 'object',
      properties: { file_path: pathProperty, content: { type: 'string' } },
      required: ['file_path', 'content'],
      additionalProperties: false,
    },
  },
  {
    name: 'edit',
    description:
      'Replace exact text in a remote Workspace file that you have read.',
    parametersJsonSchema: {
      type: 'object',
      properties: {
        file_path: pathProperty,
        old_string: { type: 'string' },
        new_string: { type: 'string' },
        replace_all: { type: 'boolean' },
      },
      required: ['file_path', 'old_string', 'new_string'],
      additionalProperties: false,
    },
  },
];
