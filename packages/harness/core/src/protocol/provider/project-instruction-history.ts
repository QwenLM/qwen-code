/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { isRecord } from '../../utils/markdownUtils.js';
import { isAbsolute } from 'node:path';
import { getProjectRuleBaseDirectory, isRuleMemoryPath } from '../../utils/memoryDiscovery.js';
import {
  formatInstructionReadHint,
  getProjectInstructionBytes,
  getProjectRuleRoots,
  PROJECT_INSTRUCTION_LIMITS,
  truncateInstructionContent,
  type ProjectInstructionBytes,
  type ProjectInstructionKind,
} from '../../utils/projectInstructionBudget.js';
import type { AttachmentMessage, Message } from '../transcript/message.js';
import { findInstructionFocus, getInstructionPriority } from './instruction-focus.js';

const MAX_OMITTED_HINTS_PER_KIND = 8;

interface InstructionCandidate {
  message: AttachmentMessage;
  fileIndex: number;
  filePath: string;
  kind: ProjectInstructionKind;
  body: string;
  ruleGlobs?: string[];
  ruleGlobBaseDir?: string;
}

/**
 * Allocate the balances left by startup by applicability to the current file.
 * Preserve each selected body's original place in history for tool pairing.
 */
export function limitProjectInstructionHistory(
  messages: readonly Message[],
  available: Readonly<ProjectInstructionBytes>,
  workingDirectory?: string,
  explicitProjectRuleRoots?: readonly string[],
) {
  const remainingBytes = { ...available };
  const candidates: InstructionCandidate[] = [];
  let projectRuleRoots: ReadonlySet<string> | undefined =
    explicitProjectRuleRoots !== undefined
      ? new Set(explicitProjectRuleRoots)
      : undefined;
  for (const message of messages) {
    if (message.isVirtual) continue;
    const startup = getProjectInstructionBytes(message);
    if (startup) {
      remainingBytes.agentsMd = Math.max(0, remainingBytes.agentsMd - startup.agentsMd);
      remainingBytes.rules = Math.max(0, remainingBytes.rules - startup.rules);
    }
    const ruleRoots = getProjectRuleRoots(message);
    if (ruleRoots) projectRuleRoots = new Set(ruleRoots);
    if (message.type === 'attachment' && message.attachment) {
      collectCandidates(message, candidates, workingDirectory);
    }
  }

  const limitedPaths = new Set<string>();
  if (candidates.length === 0) {
    return { boundedMessages: messages, limitedPaths, remainingBytes };
  }
  const focus = findInstructionFocus(messages, workingDirectory);
  const ranked = candidates.map((candidate) => ({
    candidate,
    priority: getInstructionPriority(candidate, focus),
  }));
  ranked.sort(
    (left, right) =>
      right.priority.applicability - left.priority.applicability ||
      right.priority.literalPrefix - left.priority.literalPrefix ||
      right.priority.literalLength - left.priority.literalLength,
  );

  const omittedHints: ProjectInstructionBytes = { agentsMd: 0, rules: 0 };
  const replacements = new Map<AttachmentMessage, Map<number, string | null>>();
  for (const { candidate } of ranked) {
    const { kind, fileIndex, filePath, body, message } = candidate;
    const ruleRoot =
      kind === 'rules' &&
      !candidate.ruleGlobBaseDir &&
      getProjectRuleBaseDirectory(filePath);
    const excludedRule = ruleRoot && projectRuleRoots && !projectRuleRoots.has(ruleRoot);
    const clipped = excludedRule
      ? ''
      : truncateInstructionContent(
          body,
          Math.min(PROJECT_INSTRUCTION_LIMITS[kind].fileBytes, remainingBytes[kind]),
        );
    remainingBytes[kind] -= Buffer.byteLength(clipped);
    if (clipped === body) continue;

    let modelText = clipped;
    if (fileIndex >= 0) {
      limitedPaths.add(filePath);
      if (clipped) {
        modelText += `\n\n${formatInstructionReadHint(filePath, true)}`;
      } else if (!excludedRule && omittedHints[kind] < MAX_OMITTED_HINTS_PER_KIND) {
        modelText = formatInstructionReadHint(filePath, false);
        omittedHints[kind]++;
      }
    }
    let files = replacements.get(message);
    if (!files) {
      files = new Map();
      replacements.set(message, files);
    }
    files.set(fileIndex, excludedRule && fileIndex < 0 ? null : modelText);
  }

  const boundedMessages = messages.flatMap((message) => {
    const files = message.type === 'attachment' && replacements.get(message);
    return files ? replaceAttachmentContents(message, files) : [message];
  });
  return { boundedMessages, limitedPaths, remainingBytes };
}

function collectCandidates(
  message: AttachmentMessage,
  candidates: InstructionCandidate[],
  workingDirectory?: string,
): void {
  const attachment = message.attachment;
  const { files, filename, snippet, projectInstruction } = attachment;
  if (attachment.type === 'relevant_memories' && Array.isArray(files)) {
    for (const [fileIndex, file] of files.entries()) {
      if (!isRecord(file)) continue;
      const { filePath, content, unbudgeted, ruleGlobs } = file;
      if (
        typeof filePath !== 'string' ||
        typeof content !== 'string' ||
        !content
      ) {
        continue;
      }
      const kind =
        file['rule'] === true || isRuleMemoryPath(filePath)
          ? 'rules'
          : 'agentsMd';
      if (kind === 'agentsMd' && unbudgeted === true) continue;
      candidates.push({
        message,
        fileIndex,
        filePath,
        body: content,
        kind,
        ruleGlobBaseDir: getRuleGlobBaseDir(file, workingDirectory),
        ruleGlobs: Array.isArray(ruleGlobs)
          ? ruleGlobs.filter((glob): glob is string => typeof glob === 'string')
          : undefined,
      });
    }
  } else if (
    attachment.type === 'edited_text_file' &&
    projectInstruction === true &&
    typeof filename === 'string' &&
    typeof snippet === 'string' &&
    snippet
  ) {
    candidates.push({
      message,
      fileIndex: -1,
      filePath: filename,
      body: snippet,
      ruleGlobs: Array.isArray(attachment['ruleGlobs'])
        ? attachment['ruleGlobs'].filter(
            (glob): glob is string => typeof glob === 'string',
          )
        : undefined,
      ruleGlobBaseDir: getRuleGlobBaseDir(attachment, workingDirectory),
      kind:
        attachment['rule'] === true || isRuleMemoryPath(filename)
          ? 'rules'
          : 'agentsMd',
    });
  }
}

function getRuleGlobBaseDir(
  data: Record<string, unknown>,
  workingDirectory?: string,
): string | undefined {
  const base = data['ruleGlobBaseDir'];
  if (typeof base === 'string' && isAbsolute(base)) return base;
  return data['rule'] === true ? workingDirectory : undefined;
}

function replaceAttachmentContents(
  message: AttachmentMessage,
  replacements: ReadonlyMap<number, string | null>,
): AttachmentMessage[] {
  const attachment = message.attachment;
  if (attachment.type === 'edited_text_file') {
    const snippet = replacements.get(-1);
    if (snippet === null) return [];
    return [{
      ...message,
      attachment: {
        ...attachment,
        snippet,
        truncationReason: 'project_instructions',
      },
    }];
  }
  const files = attachment['files'];
  if (!Array.isArray(files)) return [message];
  const selectedFiles = files.flatMap((file: unknown, index) => {
    if (!isRecord(file)) return [];
    const replacement = replacements.get(index);
    if (replacement === undefined) return [file];
    return replacement ? [{ ...file, content: replacement }] : [];
  });
  return selectedFiles.length > 0
    ? [{ ...message, attachment: { ...attachment, files: selectedFiles } }]
    : [];
}
