/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Message } from '../protocol/transcript/message.js';
import {
  getPlainTextContent,
  isWellFormedAttachmentPayload,
} from '../protocol/transcript/message-utils.js';

/** A retained invocation body takes precedence over a historical reminder. */
export function findSkillBodyInHistory(
  messages: readonly Message[],
  content: string,
): 'body' | 'attachment' | undefined {
  let hasAttachment = false;
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message.isVirtual || message.isCompactSummary) continue;

    if (
      message.type === 'user' &&
      message.isMeta &&
      getPlainTextContent(message.message.content, '\n\n') === content
    ) {
      return 'body';
    }

    if (
      !hasAttachment &&
      message.type === 'attachment' &&
      message.attachment.type === 'invoked_skills' &&
      isWellFormedAttachmentPayload(message.attachment)
    ) {
      const skills = message.attachment['skills'] as Array<
        Record<string, unknown>
      >;
      hasAttachment = skills.some((skill) => skill['content'] === content);
    }
  }
  return hasAttachment ? 'attachment' : undefined;
}

export function formatSkillReinvocationReference(
  skillName: string,
  copy: 'body' | 'attachment',
  args?: string,
): string {
  const base =
    copy === 'body'
      ? `Skill /${skillName} is already loaded above; instructions unchanged.`
      : `Skill /${skillName} was loaded earlier (see the invoked-skills reminder above); this is a new invocation. Follow those instructions now, including any setup steps.`;
  return args ? `${base} Arguments: ${args}` : base;
}
