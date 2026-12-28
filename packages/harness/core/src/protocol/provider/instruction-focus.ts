/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'node:path';
import { READ_FILE_TOOL_NAME } from '../../tools/definitions/base-declarations.js';
import {
  getProjectRuleBaseDirectory,
  ruleGlobsMatchTarget,
} from '../../utils/memoryDiscovery.js';
import { expandPath, isSubpath, normalizePath } from '../../utils/paths.js';
import type { ProjectInstructionKind } from '../../utils/projectInstructionBudget.js';
import type { Message } from '../transcript/message.js';

const EXPLICIT_FILE_ATTACHMENTS = new Set([
  'file',
  'already_read_file',
  'image_file',
  'pdf_file',
  'pdf_reference',
]);

/** Latest successful Read or user @-mention, including when replaying a session. */
export function findInstructionFocus(
  messages: readonly Message[],
  workingDirectory?: string,
): string | undefined {
  const successfulReads = new Set<string>();
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (message.isVirtual) continue;
    if (message.type === 'attachment' && message.attachment) {
      const attachment = message.attachment;
      const filePath =
        attachment.type === 'directory'
          ? attachment['path']
          : EXPLICIT_FILE_ATTACHMENTS.has(attachment.type)
            ? attachment['filename']
            : undefined;
      if (typeof filePath === 'string' && filePath) return normalizePath(filePath);
    } else if (message.type === 'user' && Array.isArray(message.message.content)) {
      for (const block of message.message.content) {
        if (block.type === 'tool_result' && !block.is_error) {
          successfulReads.add(block.tool_use_id);
        }
      }
    } else if (message.type === 'assistant' && successfulReads.size) {
      const read = message.message.content.findLast(
        (block) =>
          block.type === 'tool_use' &&
          block.name === READ_FILE_TOOL_NAME &&
          successfulReads.has(block.id),
      );
      if (read?.type === 'tool_use') {
        const { file_path: filePath } = read.input;
        if (typeof filePath === 'string' && filePath && !filePath.includes('\0')) {
          return normalizePath(expandPath(filePath, message.cwd ?? workingDirectory));
        }
      }
    }
  }
  return workingDirectory && normalizePath(workingDirectory);
}

interface InstructionPriority {
  applicability: number;
  literalPrefix: number;
  literalLength: number;
}

export function getInstructionPriority(
  candidate: {
    filePath: string;
    kind: ProjectInstructionKind;
    ruleGlobs?: string[];
    ruleGlobBaseDir?: string;
  },
  focus: string | undefined,
): InstructionPriority {
  const { filePath, kind, ruleGlobs, ruleGlobBaseDir } = candidate;
  const directory =
    kind === 'agentsMd'
      ? path.dirname(filePath)
      : ruleGlobBaseDir ?? getProjectRuleBaseDirectory(filePath);
  if (kind === 'rules' && ruleGlobs?.length && focus && directory) {
    if (!ruleGlobsMatchTarget(ruleGlobs, directory, focus)) {
      return { applicability: 0, literalPrefix: 0, literalLength: 0 };
    }
    let literalPrefix = 0;
    let literalLength = 0;
    for (const glob of ruleGlobs) {
      if (glob.startsWith('!') || !ruleGlobsMatchTarget([glob], directory, focus)) {
        continue;
      }
      const prefix = glob.split(/[*?[\]{}]/, 1)[0].length;
      const length = glob.replace(/[*?[\]{}]/g, '').length;
      if (prefix > literalPrefix || (prefix === literalPrefix && length > literalLength)) {
        literalPrefix = prefix;
        literalLength = length;
      }
    }
    return { applicability: 2, literalPrefix, literalLength };
  }
  const applies = directory && (!focus || isSubpath(directory, focus));
  return {
    applicability: applies ? 1 : 0,
    literalPrefix: applies ? directory.length : 0,
    literalLength: 0,
  };
}
