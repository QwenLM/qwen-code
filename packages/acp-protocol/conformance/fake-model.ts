/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { ToolCall } from './child-under-test.js';

export type Step =
  | { kind: 'reply'; text: string }
  | { kind: 'tool'; call: ToolCall }
  // Starts an answer, with this tool call if there is one, and never ends it.
  | { kind: 'hang'; call?: ToolCall }
  | { kind: 'error'; status: number; retryAfter?: string };

export const reply = (text: string): Step => ({ kind: 'reply', text });
export const callTool = (call: ToolCall): Step => ({ kind: 'tool', call });
/** With a step from `act`, the answer has started that tool call. */
export const hang = (started?: Step): Step => ({
  kind: 'hang',
  ...(started?.kind === 'tool' && { call: started.call }),
});
/** An error that a child tries again after a wait, here a minute. */
export const busy = (): Step => ({
  kind: 'error',
  status: 429,
  retryAfter: '60',
});
/** An error that it does not try again. */
export const refuse = (): Step => ({ kind: 'error', status: 400 });

interface ChatMessage {
  role: string;
  content?: unknown;
  tool_call_id?: string;
}

export interface ChatRequest {
  model?: string;
  stream?: boolean;
  messages: ChatMessage[];
  tools?: unknown[];
}

interface Conversation {
  marker: string;
  selects: 'prompt' | 'quote' | 'plain request';
  nextStep: () => Step | undefined;
  toolCallIds: Set<string>;
  requests: ChatRequest[];
}

export interface FakeModel {
  readonly baseUrl: string;
  /**
   * Sets the model's answers in one conversation and returns the marker that
   * the case has to end its prompt with.
   */
  script(...steps: Step[]): string;
  /**
   * The same for a marker that the child puts into a text of its own, as it
   * does with the objective of a Goal.
   */
  scriptQuoted(...steps: Step[]): string;
  /**
   * Sets the answer to every request without tools that has the marker
   * anywhere, as when the child only wants a text.
   */
  scriptPlain(answer: () => Step): string;
  /** The requests that the marker selected, in order. */
  requests(marker: string): ChatRequest[];
  close(): Promise<void>;
}

/**
 * An OpenAI-compatible chat completions server. Children differ in how many
 * requests they make beside the conversation, for suggestions, memory or
 * titles, and in when they make them, so the scripted answers cannot go out in
 * request order. When a request offers tools, its newest marked prompt or
 * scripted tool result after the last answer selects the conversation. Side
 * requests quote the prompt inside their own text or add an instruction after
 * the conversation. They all get `ok`, unless a case scripts them.
 */
export async function startFakeModel(): Promise<FakeModel> {
  const conversations: Conversation[] = [];

  const conversationOf = (request: ChatRequest): Conversation | undefined => {
    if (!request.tools?.length) {
      const sent = request.messages.flatMap(({ content }) => texts(content));
      return conversations.find(
        ({ marker, selects }) =>
          selects === 'plain request' &&
          sent.some((text) => text.includes(marker)),
      );
    }
    for (const message of request.messages.toReversed()) {
      const { role, content, tool_call_id: toolCallId } = message;
      if (role === 'assistant') break;
      if (role === 'tool' && toolCallId) {
        const conversation = conversations.find(({ toolCallIds }) =>
          toolCallIds.has(toolCallId),
        );
        if (conversation) return conversation;
      }
      if (role !== 'user') continue;
      for (const text of texts(content).reverse()) {
        const input = text.trimEnd();
        const conversation =
          conversations.find(
            ({ marker, selects }) =>
              selects === 'prompt' && input.endsWith(marker),
          ) ??
          conversations.find(
            ({ marker, selects }) =>
              selects === 'quote' && input.includes(marker),
          );
        if (conversation) return conversation;
      }
    }
    return undefined;
  };

  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      if (req.method !== 'POST' || !req.url?.endsWith('/chat/completions')) {
        res.writeHead(404).end();
        return;
      }
      const request = JSON.parse(body) as ChatRequest;
      const conversation = conversationOf(request);
      conversation?.requests.push(request);
      const step = conversation?.nextStep() ?? reply('ok');
      const toolCallId = `call_${randomUUID()}`;
      if (step.kind === 'error') {
        res.writeHead(step.status, {
          'content-type': 'application/json',
          ...(step.retryAfter && { 'retry-after': step.retryAfter }),
        });
        res.end(JSON.stringify({ error: { message: 'No answer' } }));
        return;
      }
      if (step.kind === 'tool') conversation?.toolCallIds.add(toolCallId);
      respond(step, toolCallId, request, res);
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;

  const script = (
    selects: Conversation['selects'],
    nextStep: Conversation['nextStep'],
  ): string => {
    const marker = `[case ${randomUUID()}]`;
    conversations.push({
      marker,
      selects,
      nextStep,
      toolCallIds: new Set(),
      requests: [],
    });
    return marker;
  };

  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    script: (...steps) => script('prompt', () => steps.shift()),
    scriptQuoted: (...steps) => script('quote', () => steps.shift()),
    scriptPlain: (answer) => script('plain request', answer),
    requests: (marker) =>
      conversations.find((c) => c.marker === marker)?.requests ?? [],
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

const texts = (content: unknown): string[] =>
  Array.isArray(content)
    ? content.map((part: { text?: unknown }) => String(part.text ?? ''))
    : [String(content ?? '')];

function respond(
  step: Exclude<Step, { kind: 'error' }>,
  toolCallId: string,
  request: ChatRequest,
  res: http.ServerResponse,
): void {
  const base = {
    id: 'chatcmpl-fake',
    created: 1,
    model: request.model ?? 'fake-model',
  };
  const call = step.kind === 'reply' ? undefined : step.call;
  const message = call
    ? {
        role: 'assistant',
        tool_calls: [
          {
            index: 0,
            id: toolCallId,
            type: 'function',
            function: {
              name: call.name,
              arguments: JSON.stringify(call.input),
            },
          },
        ],
      }
    : {
        role: 'assistant',
        content: step.kind === 'reply' ? step.text : 'One moment',
      };
  const finish_reason = step.kind === 'tool' ? 'tool_calls' : 'stop';
  const usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 };

  if (!request.stream) {
    if (step.kind === 'hang') return;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        ...base,
        object: 'chat.completion',
        choices: [{ index: 0, message, finish_reason }],
        usage,
      }),
    );
    return;
  }

  const chunk = (payload: object) =>
    `data: ${JSON.stringify({ ...base, object: 'chat.completion.chunk', ...payload })}\n\n`;
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.write(
    chunk({ choices: [{ index: 0, delta: message, finish_reason: null }] }),
  );
  if (step.kind === 'hang') return;
  res.write(
    chunk({ choices: [{ index: 0, delta: {}, finish_reason }], usage }),
  );
  res.end('data: [DONE]\n\n');
}
