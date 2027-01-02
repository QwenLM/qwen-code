/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { request } from 'node:http';

export type TeamTextModel = (
  messages: ReadonlyArray<{ role: 'user' | 'assistant'; content: string }>,
  signal: AbortSignal,
  onUsage?: (tokens: number | null) => void,
) => Promise<string>;

const MAX_BYTES = 128 * 1024;
const MAX_TEXT = 16_000;
const FAILURE = 'Team text model request failed';

export function isWellFormedText(text: string) {
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
      index++;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return false;
    }
  }
  return true;
}

export function hasVisibleText(text: string) {
  return /[\p{L}\p{N}\p{P}\p{S}]/u.test(text);
}

function parseReply(
  bytes: Buffer,
  onUsage?: (tokens: number | null) => void,
): string {
  const reply = JSON.parse(
    new TextDecoder('utf-8', { fatal: true }).decode(bytes),
  );
  const choices = reply?.choices;
  const choice = choices?.[0];
  const message = choice?.message;
  if (
    !Array.isArray(choices) ||
    choices.length !== 1 ||
    'error' in reply ||
    'tool_calls' in reply ||
    'function_call' in reply ||
    'tool_calls' in choice ||
    'function_call' in choice ||
    (choice.finish_reason !== undefined &&
      choice.finish_reason !== null &&
      choice.finish_reason !== 'stop') ||
    message?.role !== 'assistant' ||
    Object.keys(message).some((key) => key !== 'role' && key !== 'content') ||
    typeof message.content !== 'string' ||
    !isWellFormedText(message.content) ||
    !hasVisibleText(message.content) ||
    message.content.length > MAX_TEXT
  ) {
    throw new Error(FAILURE);
  }
  const total: unknown = reply.usage?.total_tokens;
  const prompt: unknown = reply.usage?.prompt_tokens;
  const completion: unknown = reply.usage?.completion_tokens;
  const valid = (n: unknown): n is number =>
    typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
  const sum = valid(prompt) && valid(completion) ? prompt + completion : null;
  onUsage?.(
    total === undefined && valid(sum) ? sum : valid(total) ? total : null,
  );
  return message.content;
}

export function createTeamTextModel(
  port: string | undefined,
  model: string | undefined,
): TeamTextModel | undefined {
  if (port === undefined && model === undefined) return undefined;
  if (
    typeof port !== 'string' ||
    !/^[1-9]\d{3,4}$/u.test(port) ||
    Number(port) < 1024 ||
    Number(port) > 65535 ||
    typeof model !== 'string' ||
    !/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/u.test(model)
  ) {
    throw new Error('Invalid team text model configuration');
  }

  return async (messages, signal, onUsage) => {
    try {
      signal.throwIfAborted();
      if (!messages.length) throw new Error(FAILURE);
      const clean = [];
      let length = 0;
      for (const { role, content } of messages) {
        if (
          (role !== 'user' && role !== 'assistant') ||
          typeof content !== 'string' ||
          content.length > MAX_TEXT ||
          !hasVisibleText(content)
        ) {
          throw new Error(FAILURE);
        }
        length += Buffer.byteLength(content) + role.length;
        if (length > MAX_BYTES) throw new Error(FAILURE);
        clean.push({ role, content });
      }
      const body = Buffer.from(
        JSON.stringify({ model, stream: false, messages: clean }),
      );
      if (body.length > MAX_BYTES) throw new Error(FAILURE);

      const bytes = await new Promise<Buffer>((resolve, reject) => {
        const req = request(
          {
            hostname: '127.0.0.1',
            port: Number(port),
            path: '/v1/chat/completions',
            method: 'POST',
            agent: false,
            signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
            headers: { 'Content-Type': 'application/json' },
          },
          (res) => {
            res.on('error', reject);
            const fail = () => {
              reject(new Error(FAILURE));
              res.destroy();
            };
            if (res.statusCode !== 200) return fail();
            const chunks: Buffer[] = [];
            let size = 0;
            res.on('data', (chunk: Buffer) => {
              size += chunk.length;
              if (size > MAX_BYTES) return fail();
              chunks.push(chunk);
            });
            res.on('end', () => resolve(Buffer.concat(chunks)));
          },
        );
        req.on('error', reject);
        req.end(body);
      });
      return parseReply(bytes, onUsage);
    } catch (error) {
      throw new Error(FAILURE, { cause: error });
    }
  };
}
