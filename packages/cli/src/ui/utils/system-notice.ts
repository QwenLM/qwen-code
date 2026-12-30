/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as path from 'node:path';
import { tildeifyPath } from '@qwen-code/qwen-code-core/utils/paths.js';
import { CONTEXT_FILES_ANNOUNCEMENT_PREFIX } from './commandUtils.js';

export type ParsedSystemNotice =
  | {
      kind: 'context-files';
      files: string[];
      shortLabels: string[];
    }
  | {
      kind: 'extension-update';
      count: number;
      summary: string;
      command: string;
    }
  | {
      kind: 'command-notice';
      tag: string;
      body: string;
      command: string;
    }
  | {
      kind: 'plain';
      text: string;
    };

const EXTENSION_UPDATE_RE =
  /^You have (\d+) extensions? with an update available(?:,\s*run\s+"(\/[^"]+)")?.*$/i;

const INLINE_COMMAND_RE =
  /\b(?:run|use)\s+(?:"(\/[a-z][a-z0-9-]*(?:\s+[a-z0-9-]+)*)"|(\/[a-z][a-z0-9-]*))/i;

export function formatShortContextFileLabel(
  filePath: string,
  workingDirectory?: string,
): string {
  const trimmed = filePath.trim();
  if (!trimmed) return trimmed;
  if (workingDirectory) {
    const rel = path.relative(workingDirectory, trimmed);
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
      return rel;
    }
  }
  const tilde = tildeifyPath(trimmed);
  if (tilde.startsWith('~/')) {
    return tilde;
  }
  return path.basename(trimmed) || trimmed;
}

/**
 * Classifies well-known startup/system `info` notices so both Ink and OpenTUI
 * render them as quiet, structured, interactive rows instead of raw bulleted
 * white prose.
 */
export function parseSystemNotice(
  text: string,
  workingDirectory?: string,
): ParsedSystemNotice {
  const trimmed = text.trim();
  if (!trimmed) {
    return { kind: 'plain', text };
  }

  if (trimmed.startsWith(CONTEXT_FILES_ANNOUNCEMENT_PREFIX)) {
    const rest = trimmed.slice(CONTEXT_FILES_ANNOUNCEMENT_PREFIX.length).trim();
    const files = rest
      .split(',')
      .map((entry) => entry.trim())
      .filter(Boolean);
    if (files.length > 0) {
      return {
        kind: 'context-files',
        files,
        shortLabels: files.map((file) =>
          formatShortContextFileLabel(file, workingDirectory),
        ),
      };
    }
  }

  const extMatch = trimmed.match(EXTENSION_UPDATE_RE);
  if (extMatch) {
    const count = Number.parseInt(extMatch[1], 10);
    const command = extMatch[2] || '/extensions list';
    return {
      kind: 'extension-update',
      count,
      summary:
        count === 1 ? '1 extension available' : `${count} extensions available`,
      command,
    };
  }

  // Only promote concise single-line operational notices with a clear `/cmd`
  // hint (e.g. `/reload-plugins`, `/update`). Multi-line messages stay plain.
  if (!trimmed.includes('\n') && trimmed.length <= 200) {
    const cmdMatch = trimmed.match(INLINE_COMMAND_RE);
    if (cmdMatch) {
      const command = cmdMatch[1] ?? cmdMatch[2];
      if (!command) return { kind: 'plain', text };
      const cleanedBody = trimmed
        .replace(
          new RegExp(
            `[,;.\\s—-]+(?:run|use)\\s+"?${command.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"?(?:\\s+(?:for more information|to apply updates|to retry|to sign in again))?\\.?$`,
            'i',
          ),
          '',
        )
        .trim();
      if (cleanedBody) {
        return {
          kind: 'command-notice',
          tag: 'notice',
          body: cleanedBody,
          command,
        };
      }
    }
  }

  return { kind: 'plain', text };
}
