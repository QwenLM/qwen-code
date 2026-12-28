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

// Declaration-safe mirror of AskUserQuestionParams['questions']:
// @qwen-code/qwen-code-core is private, so deriving this from
// `typeof parseAskUserQuestionParams` leaks a repo-only import into `.d.ts`.
export interface PendingAsyncUserQuestion {
  id: string;
  rawInput: {
    questions: {
      question: string;
      header: string;
      options: {
        label: string;
        description: string;
        recommended?: boolean;
      }[];
      multiSelect?: boolean;
    }[];
  };
}

export function collectPendingAsyncUserQuestions(
  blocks: readonly DaemonTranscriptBlock[],
  queuedPrompts: readonly QueuedPrompt[],
): PendingAsyncUserQuestion[] {
  const seen = new Set<string>();
  for (const prompt of queuedPrompts) {
    const reply = parseAsyncUserReply(prompt.text);
    if (reply) seen.add(reply.toolUseId);
  }
  const pending: PendingAsyncUserQuestion[] = [];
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
    pending.push({ id, rawInput: { questions: params.questions } });
  }
  return pending.reverse();
}

interface AsyncUserQuestionsOptions {
  blocks: readonly DaemonTranscriptBlock[];
  sessionId?: string;
  queuedPrompts: readonly QueuedPrompt[];
  enqueuePrompt: (text: string) => boolean;
  onError: (error: unknown, fallback: string) => void;
  onAskDetails?: (request: PendingAsyncUserQuestion) => void;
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
  onAskDetails,
  disabled,
  customInputLabel,
  tail,
}: AsyncUserQuestionsOptions): ReactNode {
  const { t } = useI18n();
  return useMemo(() => {
    if (!sessionId) return tail;
    const pending = collectPendingAsyncUserQuestions(blocks, queuedPrompts);
    if (!pending.length) return tail;
    return (
      <>
        <div data-web-shell-async-questions>
          {pending.map((question) => (
            <AskUserQuestion
              key={sessionId + ':' + question.id}
              request={{
                id: question.id,
                content: [],
                rawInput: question.rawInput,
                options: [
                  {
                    id: 'submit',
                    kind: 'allow_once',
                    label: t('askUser.submit'),
                  },
                ],
              }}
              keyboardActive={false}
              disabled={disabled}
              customInputLabel={customInputLabel}
              onError={onError}
              onAskDetails={
                onAskDetails ? () => onAskDetails(question) : undefined
              }
              onConfirm={async (_, _option, answers) =>
                !!answers &&
                enqueuePrompt(formatAsyncUserReply(question.id, answers))
              }
            />
          ))}
        </div>
        {tail}
      </>
    );
  }, [
    blocks,
    sessionId,
    queuedPrompts,
    enqueuePrompt,
    onError,
    onAskDetails,
    disabled,
    customInputLabel,
    tail,
    t,
  ]);
}
