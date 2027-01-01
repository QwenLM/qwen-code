/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Replay scripts: a stand-in model that answers each case with the reference
 * document, so the deterministic run measures the runtime and host, not a
 * model. Turns are derived from the conversation in each request, never from
 * a global counter, so side requests cannot advance a script.
 */

import {
  fakeToolCall,
  type FakeOpenAIResponse,
} from '../fake-openai-server.js';
import { parseSubmittedInputs, sentByView } from './cases.js';
import { SHOW_TOOL, showCalls, type RecordedRequest } from './harness.js';
import {
  COMPARATOR_RESET_PROMPT,
  COMPARATOR_SUPPORT_PROMPT,
} from './prompts.js';
import {
  activityFormDocument,
  billSplitterDocument,
  checklistDocument,
  comparatorDocument,
  type GeneratedUiDocument,
} from './reference-documents.js';

function lastIsToolResult(request: RecordedRequest): boolean {
  return request.messages[request.messages.length - 1]?.role === 'tool';
}

function show(
  request: RecordedRequest,
  document: GeneratedUiDocument,
): FakeOpenAIResponse {
  return {
    toolCalls: [
      fakeToolCall(
        SHOW_TOOL,
        { ...document },
        `call_show_${showCalls(request) + 1}`,
      ),
    ],
  };
}

/** One card for the first prompt, then a short reply. */
export function singleCard(document: GeneratedUiDocument) {
  return (request: RecordedRequest): FakeOpenAIResponse => {
    if (lastIsToolResult(request)) return { content: 'The view is ready.' };
    if (showCalls(request) === 0) return show(request, document);
    return { content: 'Noted.' };
  };
}

export const billSplitterReplay = singleCard(billSplitterDocument);
export const checklistReplay = singleCard(checklistDocument);

/**
 * How long the stand-in model takes to answer a submission. An instant answer
 * finished the turn before the host reported the message as admitted, so the
 * card showed the acceptance as unconfirmed; no real model run has been that
 * fast. Answering after a model-like pause keeps that race out of the
 * baseline.
 */
export const SUBMISSION_REPLY_DELAY_MS = 3_000;

export async function activityFormReplay(
  request: RecordedRequest,
): Promise<FakeOpenAIResponse> {
  if (lastIsToolResult(request)) return { content: 'The form is ready.' };
  if (showCalls(request) === 0) return show(request, activityFormDocument);
  const submitted = sentByView(request.lastUserText);
  if (submitted !== undefined) {
    const values = Object.fromEntries(
      Array.from(submitted.matchAll(/^(\w+): (.*)$/gm), (line) => [
        line[1],
        line[2],
      ]),
    );
    await new Promise((resolve) =>
      setTimeout(resolve, SUBMISSION_REPLY_DELAY_MS),
    );
    return {
      content: `Participants: ${values['participants']}\nPlan: ${values['activity']} on ${values['date']} at CNY ${values['budget']} per person. Notes: "${values['notes']}".`,
    };
  }
  return { content: 'Noted.' };
}

/** The newest card id a tool result in the conversation named. */
function latestCardId(request: RecordedRequest): string | undefined {
  for (const message of [...request.messages].reverse()) {
    if (message.role !== 'tool') continue;
    const match = /cardId\\?"\s*:\s*\\?"(gc_[A-Za-z0-9_-]{16,64})/.exec(
      JSON.stringify(message.content ?? ''),
    );
    if (match) return match[1];
  }
  return undefined;
}

const COMPARATOR_INITIAL = {
  seats: 10,
  billing: 'monthly',
  plan: 'basic',
} as const;

export function comparatorReplay(request: RecordedRequest): FakeOpenAIResponse {
  if (lastIsToolResult(request)) return { content: 'Updated.' };
  if (showCalls(request) === 0) {
    return show(
      request,
      comparatorDocument({ ...COMPARATOR_INITIAL, withSupport: false }),
    );
  }
  if (request.lastUserText.includes(COMPARATOR_SUPPORT_PROMPT.slice(0, 12))) {
    // A model sees the attached view values; rebuild from them.
    const inputs = parseSubmittedInputs(request.lastUserText);
    const checked = (prefix: string, values: string[], fallback: string) =>
      values.find((value) => inputs[`${prefix}-${value}`]?.checked) ?? fallback;
    return show(request, {
      ...comparatorDocument({
        seats: Number(inputs['seats']?.value ?? COMPARATOR_INITIAL.seats),
        billing: checked(
          'billing',
          ['monthly', 'annual'],
          COMPARATOR_INITIAL.billing,
        ) as 'monthly' | 'annual',
        plan: checked(
          'plan',
          ['basic', 'pro', 'team'],
          COMPARATOR_INITIAL.plan,
        ) as 'basic' | 'pro' | 'team',
        withSupport: true,
      }),
      revises: latestCardId(request),
    });
  }
  if (request.lastUserText.includes(COMPARATOR_RESET_PROMPT.slice(0, 12))) {
    return show(request, {
      ...comparatorDocument({ ...COMPARATOR_INITIAL, withSupport: false }),
      revises: latestCardId(request),
    });
  }
  return { content: 'Noted.' };
}
