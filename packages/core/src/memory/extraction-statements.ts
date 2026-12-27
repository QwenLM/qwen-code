/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Content } from '@google/genai';
import { stripSystemReminderBlocks } from '../core/environmentContext.js';
import { isAsyncHookContextPartText } from '../hooks/async-hook-context.js';
import { isUserPromptSubmitContextPartText } from '../hooks/user-prompt-submit-context.js';
import {
  isAutoMemoryRecallPart,
  withoutAutoMemorySnapshots,
} from './request-context.js';

export function extractionStatements(history: Content[]): string[] {
  return withoutAutoMemorySnapshots(history).flatMap(({ role, parts = [] }) => {
    if (role !== 'user' || parts.some((part) => part.functionResponse))
      return [];
    return parts.flatMap((part) => {
      // 召回内容与用户输入同属 user 消息，旧规则只应作为候选主题出现。
      if (
        part.thought ||
        !part.text ||
        isAutoMemoryRecallPart(part) ||
        isUserPromptSubmitContextPartText(part.text) ||
        isAsyncHookContextPartText(part.text)
      )
        return [];
      const text = stripSystemReminderBlocks(part.text).trim();
      if (
        !text ||
        /^(?:continue|retry|status|progress|try again|继续|再试一次|进度如何|怎么样了)[.!?。！？]*$/iu.test(
          text,
        )
      )
        return [];
      return [text];
    });
  });
}
