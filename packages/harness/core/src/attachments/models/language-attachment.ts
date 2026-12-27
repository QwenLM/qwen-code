/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { escapeXml } from '../../constants/xmlTags.js';
import type { ModelStreamUserMessage } from '../../provider/modelStreamRequest.js';
import { systemReminder } from '../message-helpers.js';
import type { AttachmentData } from '../types.js';
import { BaseAttachment } from './base-attachment.js';

export function renderReplyLanguageInstruction(language: string): string {
  return `Always respond in ${language}. Use ${language} for all explanations, comments, and communications with the user. Technical terms and code identifiers should remain in their original form.\nMaintain full orthographic correctness for ${language}, including all required diacritical marks, accents, and special characters. Never substitute accented characters with their ASCII equivalents (e.g., never write "nao" for "não", "fur" for "für", or "loeschen" for "löschen").`;
}

export class LanguageAttachment extends BaseAttachment {
  readonly type = 'language' as const;
  // 省略 language 表示解除此前的偏好，恢复默认回复语言。
  declare language?: string;
  // 切换语言时，明确让本条提醒覆盖历史中更早的语言约束。
  declare supersedesPrevious?: boolean;

  constructor(data: AttachmentData<LanguageAttachment>) {
    super(data);
  }

  override toUserMessages(): ModelStreamUserMessage[] {
    if (typeof this.language !== 'string') {
      return [
        // 语言从具体值转变为 undefined，需要发一个附件明确解除之前的语言约束
        systemReminder(
          'The previous reply-language preference has been cleared. Use the default reply language.',
        ),
      ];
    }
    // 渲染时转义语言值，避免配置中的特殊字符破坏 <system-reminder> 标签。
    const instruction = renderReplyLanguageInstruction(escapeXml(this.language));
    return [
      systemReminder(
        this.supersedesPrevious
          ? `This reply-language preference supersedes earlier reply-language reminders.\n${instruction}`
          : instruction,
      ),
    ];
  }
}
