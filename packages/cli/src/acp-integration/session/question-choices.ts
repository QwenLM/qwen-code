/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import type {
  AgentSideConnection,
  PermissionOption,
  RequestPermissionRequest,
  RequestPermissionResponse,
} from '@agentclientprotocol/sdk';
import {
  type ToolAskUserQuestionConfirmationDetails,
  ToolConfirmationOutcome,
} from '@qwen-code/qwen-code-core/tools/tools.js';
import { requestPermissionWithAbort } from './permissionUtils.js';

const cancelLabel = 'Cancel and reply in chat';
const doneLabel = 'Done';

export async function requestQuestionChoices(
  client: Pick<AgentSideConnection, 'requestPermission'>,
  params: RequestPermissionRequest,
  questions: ToolAskUserQuestionConfirmationDetails['questions'],
  signal: AbortSignal,
): Promise<RequestPermissionResponse & { answers?: Record<string, string> }> {
  if (!questions.length) throw new Error('No questions to answer.');
  const answers: Record<string, string> = {};
  // Older form clients recognize questions by rawInput alone.
  const toolCall = { ...params.toolCall, _meta: { ...params.toolCall._meta } };
  delete toolCall.rawInput;
  delete toolCall._meta['qwenQuestions'];

  for (const [index, question] of questions.entries()) {
    const selected = new Set<number>();
    const labels = () =>
      question.options
        .filter((_, i) => selected.has(i))
        .map(({ label }) => label)
        .join(', ');

    do {
      const choices = new Map<string, number>();
      const options: PermissionOption[] = [];
      for (const [i, option] of question.options.entries()) {
        if (selected.has(i)) continue;
        const optionId = randomUUID();
        choices.set(optionId, i);
        const name =
          option.label.trim() === cancelLabel ||
          option.label.trim() === doneLabel
            ? `Answer “${option.label}”`
            : option.label;
        options.push({ optionId, name, kind: 'allow_once' });
      }
      const done = selected.size ? randomUUID() : undefined;
      if (done)
        options.push({ optionId: done, name: doneLabel, kind: 'allow_once' });
      const cancel = randomUUID();
      options.push({
        optionId: cancel,
        name: cancelLabel,
        kind: 'reject_once',
      });

      const text = [
        question.question,
        ...question.options.map(
          ({ label, description }) => `- ${label} — ${description}`,
        ),
        ...(question.multiSelect ? ['Choose one or more options.'] : []),
        ...(selected.size ? [`Selected: ${labels()}`] : []),
        'For a custom answer, cancel and send a new chat message. This discards all selections.',
      ].join('\n');
      const { outcome, _meta } = await requestPermissionWithAbort(
        client,
        {
          ...params,
          toolCall: {
            ...toolCall,
            title: question.question,
            content: [{ type: 'content', content: { type: 'text', text } }],
          },
          options,
        },
        signal,
      );
      if (outcome.outcome === 'cancelled' || outcome.optionId === cancel) {
        return { outcome: { outcome: 'cancelled' }, _meta };
      }
      if (done && outcome.optionId === done) break;
      const choice = choices.get(outcome.optionId);
      if (choice === undefined)
        throw new Error('Unrecognized question option.');
      selected.add(choice);
    } while (question.multiSelect && selected.size < question.options.length);
    answers[index] = labels();
  }
  return {
    outcome: {
      outcome: 'selected',
      optionId: ToolConfirmationOutcome.ProceedOnce,
    },
    answers,
  };
}
