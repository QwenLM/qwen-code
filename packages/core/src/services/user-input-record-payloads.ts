/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ContentBlock } from '@agentclientprotocol/sdk';

import { ToolNames } from '../tools/tool-names.js';
import { hasManualSkillActivation } from '../utils/transcript-records.js';

export interface SkillActivation {
  trigger: 'manual' | 'auto';
  source?: 'bundled' | 'project' | 'user' | 'extension';
}

export interface SkillInvocation {
  displayText: string;
  skillActivation: SkillActivation;
}

export function manualSkillActivation(source: unknown): SkillActivation {
  return source === 'bundled' ||
    source === 'project' ||
    source === 'user' ||
    source === 'extension'
    ? { trigger: 'manual', source }
    : { trigger: 'manual' };
}

export function recordedSkillActivation(payload: unknown) {
  return hasManualSkillActivation(payload)
    ? { skillActivation: manualSkillActivation(payload.skillActivation.source) }
    : {};
}

export function toolSkillActivation(toolName: string, args: unknown) {
  if (
    toolName.toLowerCase() === ToolNames.TOOL_CALL &&
    args &&
    typeof args === 'object' &&
    'name' in args &&
    typeof args.name === 'string' &&
    args.name.toLowerCase() === ToolNames.SKILL &&
    'arguments' in args
  ) {
    toolName = args.name;
    args = args.arguments;
  }
  return toolName.toLowerCase() === ToolNames.SKILL &&
    args &&
    typeof args === 'object' &&
    'skill' in args &&
    typeof args.skill === 'string' &&
    args.skill.trim() &&
    !('query' in args)
    ? { skillActivation: { trigger: 'auto' as const } }
    : {};
}

export interface UserPromptRecordPayload {
  skillActivation?: SkillActivation;
  /**
   * Core/headless: submitted projection, otherwise expanded pre-hook text.
   * ACP: display projection or raw request text before expansion. ACP omits
   * this payload when no projection, references, or input annotations exist.
   */
  displayText: string;
  /** Sanitized hook context duplicated from the tagged model-bound part. */
  hookContext: string;
  /** The Mod that submitted the prompt; the record's provenance says so too. */
  mod?: string;
  /** The Mod sent the prompt as the person's own words, so it is unframed. */
  asUser?: true;
  /** UI-only annotations; interpreted by transcript consumers, not the model. */
  inputAnnotations?: unknown[];
  /** Daemon-owned attachment references used to restore prompt previews. */
  attachmentReferences?: UserPromptAttachmentReference[];
  /** Original ACP resource references, independent of model-input expansion. */
  resourceLinks?: Array<Extract<ContentBlock, { type: 'resource_link' }>>;
}

export interface UserPromptAttachmentReference {
  type: 'image' | 'resource';
  attachmentId: string;
  mimeType: string;
  size: number;
}

export interface MidTurnUserMessageRecordPayload {
  displayText: string;
  attachmentReferences?: UserPromptAttachmentReference[];
  /** Absent when the recorder did not distinguish inline attachments. */
  hasInlineTextAttachment?: boolean;
  hasReferencedFileExpansion?: boolean;
}

export interface SlashCommandRecordPayload {
  /** Whether this record represents the invocation or the resulting output. */
  phase: 'invocation' | 'result';
  /** Raw user-entered slash command (e.g., "/about"). */
  rawCommand: string;
  /** Whether the visible slash-command invocation reached model history. */
  sentToModel?: boolean;
  /**
   * Whether the UI intentionally hid this invocation from visible history,
   * so resume/preview reconstruction skips the user row as well.
   */
  hiddenInvocation?: boolean;
  /**
   * History items the UI displayed for this command, in the same shape used by
   * the CLI (without IDs). Stored as plain objects for replay on resume.
   */
  outputHistoryItems?: Array<Record<string, unknown>>;
}

/**
 * Stored payload for @-command replay.
 */
export interface AtCommandRecordPayload {
  /** Files that were read for this @-command. */
  filesRead: string[];
  /** Status for UI reconstruction. */
  status: 'success' | 'error';
  /** Optional result message for UI reconstruction. */
  message?: string;
  /** Raw user-entered @-command query (optional for legacy records). */
  userText?: string;
  /** This read belongs to steering and does not create a standalone user row. */
  midTurn?: boolean;
}
