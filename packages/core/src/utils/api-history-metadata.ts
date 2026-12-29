/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Content, Part } from '@google/genai';

export const SHELL_NOTIFICATION_ID_METADATA = 'qwenOneShotShellNotificationId';

export function getShellNotificationId(
  part: Part | null | undefined,
): string | undefined {
  const id = part?.partMetadata?.[SHELL_NOTIFICATION_ID_METADATA];
  return typeof id === 'string' && id.length > 0 ? id : undefined;
}

export function getRejectedShellNotificationIds(payload: unknown): string[] {
  const ids = (payload as { shellNotificationIds?: unknown } | undefined)
    ?.shellNotificationIds;
  return Array.isArray(ids)
    ? ids.filter((id): id is string => typeof id === 'string' && id.length > 0)
    : [];
}

export function withoutShellNotificationParts(
  content: Content,
  ids: ReadonlySet<string>,
): Content | null {
  if (ids.size === 0 || !content.parts) return content;
  const parts = content.parts.filter((part) => {
    const id = getShellNotificationId(part);
    return id === undefined || !ids.has(id);
  });
  if (parts.length === content.parts.length) return content;
  return parts.length ? { ...content, parts } : null;
}

const API_HISTORY_PROMPT_ID = Symbol('apiHistoryPromptId');
const INHERITED_SIDE_TASK_PROMPT = Symbol('inheritedSideTaskPrompt');
const DIRECTORY_CONTEXT = Symbol('directoryContext');
const DELIVERED_NOTIFICATION_TURN = Symbol('deliveredNotificationTurn');

type IdentifiedContent = Content & {
  [API_HISTORY_PROMPT_ID]?: string;
  [INHERITED_SIDE_TASK_PROMPT]?: boolean;
  [DIRECTORY_CONTEXT]?: boolean;
  [DELIVERED_NOTIFICATION_TURN]?: boolean;
};

export function markInheritedSideTaskPrompt(content: Content): void {
  (content as IdentifiedContent)[INHERITED_SIDE_TASK_PROMPT] = true;
}

export function clearInheritedSideTaskPrompt(content: Content): void {
  delete (content as IdentifiedContent)[INHERITED_SIDE_TASK_PROMPT];
}

export function isInheritedSideTaskPrompt(content: Content): boolean {
  return (content as IdentifiedContent)[INHERITED_SIDE_TASK_PROMPT] === true;
}

export function markApiHistoryDirectoryContext(content: Content): Content {
  (content as IdentifiedContent)[DIRECTORY_CONTEXT] = true;
  return content;
}

export function clearApiHistoryDirectoryContext(content: Content): void {
  delete (content as IdentifiedContent)[DIRECTORY_CONTEXT];
}

export function isApiHistoryDirectoryContext(content: Content): boolean {
  return (
    content.role === 'user' &&
    (content as IdentifiedContent)[DIRECTORY_CONTEXT] === true &&
    content.parts?.every((part) => typeof part.text === 'string') === true &&
    getApiHistoryPromptId(content) === undefined
  );
}

export function markApiHistoryDeliveredNotificationTurn(
  content: Content,
): Content {
  (content as IdentifiedContent)[DELIVERED_NOTIFICATION_TURN] = true;
  return content;
}

export function isApiHistoryDeliveredNotificationTurn(
  content: Content,
): boolean {
  return (
    content.role === 'user' &&
    (content as IdentifiedContent)[DELIVERED_NOTIFICATION_TURN] === true
  );
}

export function cloneApiHistory(history: Content[]): Content[] {
  // structuredClone drops the non-serialized prompt and context boundaries.
  return history.map((content) => ({
    ...content,
    ...structuredClone(content),
  }));
}

export function markApiHistoryPrompt(
  content: Content,
  promptId: unknown,
): void {
  if (typeof promptId === 'string' && promptId.length > 0) {
    (content as IdentifiedContent)[API_HISTORY_PROMPT_ID] = promptId;
  }
}

export function getApiHistoryPromptId(content: Content): string | undefined {
  return (content as IdentifiedContent)[API_HISTORY_PROMPT_ID];
}
