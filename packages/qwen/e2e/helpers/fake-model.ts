/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import http from 'node:http';
import type { AddressInfo } from 'node:net';

interface ToolCall {
  name: string;
  input: Record<string, unknown>;
}

export type Step =
  // promptTokens: the usage reported back; 1 unless a test needs it larger.
  | { kind: 'reply'; text: string; promptTokens?: number }
  | { kind: 'tool'; calls: ToolCall[] }
  // The gateway puts its error text in the stream and ends with
  // finish_reason `error_finish`, as DashScope-compatible gateways do.
  | { kind: 'stream-error'; message: string }
  | { kind: 'http-error'; status: number }
  | { kind: 'disconnect' }
  // Starts an answer and never ends it.
  | { kind: 'hang'; text: string };

export const reply = (text: string, promptTokens?: number): Step => ({
  kind: 'reply',
  text,
  promptTokens,
});
export const toolCall = (name: string, input: Record<string, unknown>): Step =>
  toolCalls({ name, input });
/** Several calls in one answer. */
export const toolCalls = (...calls: ToolCall[]): Step => ({
  kind: 'tool',
  calls,
});

export interface ChatMessage {
  role: string;
  content?: unknown;
}

export interface ChatRequest {
  model?: string;
  stream?: boolean;
  messages: ChatMessage[];
  tools?: Array<{ function?: { name?: string } }>;
}

export interface FakeModel {
  readonly baseUrl: string;
  readonly requests: ChatRequest[];
  /** Requests that arrived after the script ran out. */
  readonly unexpected: number;
  close(): Promise<void>;
}

/** An OpenAI-compatible chat completions server that replays `script` in request order. */
export async function startFakeModel(script: Step[]): Promise<FakeModel> {
  const requests: ChatRequest[] = [];
  let next = 0;
  let unexpected = 0;

  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      if (req.method !== 'POST' || !req.url?.endsWith('/chat/completions')) {
        res.writeHead(404).end();
        return;
      }
      const request = JSON.parse(body) as ChatRequest;
      requests.push(request);
      const step = script[next++];
      if (!step) {
        unexpected++;
        res.writeHead(500).end('fake model: script exhausted');
        return;
      }
      respond(step, request, res);
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;

  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    requests,
    get unexpected() {
      return unexpected;
    },
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

function respond(
  step: Step,
  request: ChatRequest,
  res: http.ServerResponse,
): void {
  if (step.kind === 'http-error') {
    res.writeHead(step.status, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'fake upstream error' } }));
    return;
  }
  if (step.kind === 'disconnect') {
    res.socket?.destroy();
    return;
  }

  const delta =
    step.kind === 'tool'
      ? {
          role: 'assistant',
          tool_calls: step.calls.map(({ name, input }, index) => ({
            index,
            id: `call_${index + 1}`,
            type: 'function',
            function: { name, arguments: JSON.stringify(input) },
          })),
        }
      : {
          role: 'assistant',
          content: step.kind === 'stream-error' ? step.message : step.text,
        };
  const finishReason =
    step.kind === 'tool'
      ? 'tool_calls'
      : step.kind === 'stream-error'
        ? 'error_finish'
        : 'stop';
  const promptTokens = (step.kind === 'reply' && step.promptTokens) || 1;
  const usage = {
    prompt_tokens: promptTokens,
    completion_tokens: 1,
    total_tokens: promptTokens + 1,
  };
  const base = {
    id: 'chatcmpl-fake',
    created: 1,
    model: request.model ?? 'fake-model',
  };

  if (!request.stream) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        ...base,
        object: 'chat.completion',
        choices: [{ index: 0, message: delta, finish_reason: finishReason }],
        usage,
      }),
    );
    return;
  }

  const chunk = (payload: object) =>
    `data: ${JSON.stringify({ ...base, object: 'chat.completion.chunk', ...payload })}\n\n`;
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.write(chunk({ choices: [{ index: 0, delta, finish_reason: null }] }));
  if (step.kind === 'hang') return;
  res.write(
    chunk({
      choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
      usage,
    }),
  );
  res.end('data: [DONE]\n\n');
}

/** Text of every user message in a request, flattened. */
export function userText(request: ChatRequest): string {
  return request.messages
    .filter((m) => m.role === 'user' || m.role === 'tool')
    .map((m) => contentText(m.content))
    .join('\n');
}

export function systemText(request: ChatRequest): string {
  return request.messages
    .filter((m) => m.role === 'system')
    .map((m) => contentText(m.content))
    .join('\n');
}

export function toolNames(request: ChatRequest): string[] {
  return (request.tools ?? []).map((t) => t.function?.name ?? '');
}

function contentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part: { text?: unknown }) =>
        typeof part.text === 'string' ? part.text : '',
      )
      .join('\n');
  }
  return '';
}
