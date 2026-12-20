/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useMemo, type ReactNode } from 'react';
import { parseAskUserQuestionParams } from '@qwen-code/qwen-code-core/core/ask-user-question-restore.js';
import {
  isDaemonRewindUserBlock,
  type DaemonTranscriptBlock,
} from '@qwen-code/sdk/daemon';
import { getMidTurnInjectedText } from '../../adapters/transcriptToMessages';
import { useI18n } from '../../i18n';
import {
  formatAsyncUserReply,
  parseAsyncUserReply,
} from '@qwen-code/qwen-code-core/utils/async-user-reply.js';
import type { QueuedPrompt } from '../QueuedPromptDisplay';
import { AskUserQuestion } from './AskUserQuestion';

interface AsyncUserQuestionsOptions {
  blocks: readonly DaemonTranscriptBlock[];
  sessionId?: string;
  queuedPrompts: readonly QueuedPrompt[];
  enqueuePrompt: (text: string) => boolean;
  onError: (error: unknown, fallback: string) => void;
  disabled?: boolean;
  customInputLabel?: string;
  tail: ReactNode;
}

export function useAsyncUserQuestionTail({
  blocks,
  sessionId,
  queuedPrompts,
  enqueuePrompt,
  onError,
  disabled,
  customInputLabel,
  tail,
}: AsyncUserQuestionsOptions): ReactNode {
  const { t } = useI18n();
  return useMemo(() => {
    if (!sessionId) return tail;
    const seen = new Set<string>();
    for (const prompt of queuedPrompts) {
      const reply = parseAsyncUserReply(prompt.text);
      if (reply) seen.add(reply.toolUseId);
    }
    const cards = [];
    // Walk this turn backwards so queued, live and replayed answers all
    // suppress their own card before we reach the original publication.
    for (let i = blocks.length - 1; i >= 0; i--) {
      const block = blocks[i];
      if (isDaemonRewindUserBlock(block) || block.kind === 'prompt_cancelled') {
        break;
      }
      if (
        (block.kind === 'user' &&
          block.meta?.['source'] === 'mid_turn_message_injected') ||
        ((block.kind === 'status' || block.kind === 'debug') &&
          block.source === 'mid_turn_message_injected')
      ) {
        const reply = parseAsyncUserReply(getMidTurnInjectedText(block));
        if (reply) seen.add(reply.toolUseId);
        continue;
      }
      if (
        block.kind !== 'tool' ||
        block.toolName !== 'ask_user_question_async' ||
        block.status !== 'completed' ||
        block.backgroundTurn ||
        block.parentToolCallId ||
        seen.has(block.toolCallId)
      )
        continue;

      const params = parseAskUserQuestionParams(block.rawInput);
      if (!params) continue;
      const id = block.toolCallId;
      seen.add(id);
      cards.push(
        <AskUserQuestion
          key={sessionId + ':' + id}
          request={{
            id,
            content: [],
            rawInput: { questions: params.questions },
            options: [
              { id: 'submit', kind: 'allow_once', label: t('askUser.submit') },
            ],
          }}
          keyboardActive={false}
          disabled={disabled}
          customInputLabel={customInputLabel}
          onError={onError}
          onConfirm={async (_, _option, answers) =>
            !!answers && enqueuePrompt(formatAsyncUserReply(id, answers))
          }
        />,
      );
    }
    if (!cards.length) return tail;
    return (
      <>
        <div data-web-shell-async-questions>{cards.reverse()}</div>
        {tail}
      </>
    );
  }, [
    blocks,
    sessionId,
    queuedPrompts,
    enqueuePrompt,
    onError,
    disabled,
    customInputLabel,
    tail,
    t,
  ]);
}
