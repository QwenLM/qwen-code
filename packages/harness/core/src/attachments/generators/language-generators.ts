/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config } from '../../config/config.js';
import type {
  Message,
  TranscriptAttachment,
} from '../../protocol/transcript/message.js';
import { LanguageAttachment } from '../models/language-attachment.js';
import { restoreAttachment } from '../transcript-conversion.js';
import type { Attachment } from '../types.js';
import { isThinkingOnlyMessage } from './todo-generators.js';

const LANGUAGE_REMINDER_CONFIG = {
  TURNS_BETWEEN_REMINDERS: 10,
} as const;

export function getLanguageAttachments(
  config: Pick<Config, 'getLanguage'> | undefined,
  history: readonly Message[],
  deferredAttachments: readonly Attachment[] = [],
): LanguageAttachment[] {
  if (!config?.getLanguage) return [];
  const language = config.getLanguage();

  // 压缩补发的语言附件可能还在延迟队列里。优先使用它，如果没有再从历史消息列表中寻找最近的语言附件
  const deferredLanguage = deferredAttachments.findLast(
    (attachment) => attachment.type === 'language',
  );
  let previous: TranscriptAttachment | undefined =
    deferredLanguage?.toTranscript();
  // 从历史末尾回溯到最近一次提醒，纯思考消息不计入提醒间隔。
  let messagesSinceReminder = 0;
  for (let index = history.length - 1; index >= 0 && !previous; index--) {
    const message = history[index];
    if (
      message.type === 'attachment' &&
      message.attachment.type === 'language'
    ) {
      previous = message.attachment;
    } else if (
      message.type === 'assistant' &&
      !isThinkingOnlyMessage(message.message.content)
    ) {
      messagesSinceReminder++;
    }
  }

  // 只有最近一条仍指定了语言，才需要发送解除提醒。
  if (language === undefined) {
    if (typeof previous?.['language'] === 'string') {
      return [new LanguageAttachment({ type: 'language' })];
    }
    return [];
  }

  // 发送语言附件的时机：
  // 1. 首次指定语言
  // 2. 指定语言变化
  // 3. 达到间隔阈值
  // 4. 上下文压缩后，见 finalizePostCompact()
  const changed = previous !== undefined && previous['language'] !== language;
  if (
    !previous ||
    changed ||
    messagesSinceReminder >= LANGUAGE_REMINDER_CONFIG.TURNS_BETWEEN_REMINDERS
  ) {
    return [
      new LanguageAttachment({
        type: 'language',
        language,
        ...(changed ? { supersedesPrevious: true } : {}),
      }),
    ];
  }
  return [];
}

// 压缩可能丢掉之前的提醒。重放历史中的最后一条，包括解除提醒。
// 本轮待发送的语言附件随后拼回，仍然优先。
export function getPostCompactLanguageAttachments(
  history: readonly Message[],
): LanguageAttachment[] {
  const previous = history.findLast(
    (message) =>
      message.type === 'attachment' && message.attachment.type === 'language',
  );
  if (previous?.type !== 'attachment') return [];
  const attachment = restoreAttachment(previous.attachment);
  return attachment?.type === 'language' ? [attachment] : [];
}
