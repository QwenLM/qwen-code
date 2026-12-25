/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/* global AbortController, fetch */

import { randomUUID } from 'node:crypto';
import process from 'node:process';
import { Readable, Writable } from 'node:stream';
import {
  AgentSideConnection,
  ndJsonStream,
  PROTOCOL_VERSION,
  RequestError,
} from '@agentclientprotocol/sdk';

const {
  MODEL_BASE_URL,
  BAD_CHILD_ANSWER,
  BAD_CHILD_DECLINES,
  BAD_CHILD_LAST_PROMPT,
} = process.env;
const LAST_PROMPT = 'qwen/notify/session/last-user-prompt';
const running = new Map();
const tools = [{ type: 'function', function: { name: 'read' } }];

async function sendLastPrompt(connection, sessionId) {
  const params = { v: 1, sessionId, timestamp: new Date().toISOString() };
  if (BAD_CHILD_LAST_PROMPT === 'valid') {
    await connection.extNotification(LAST_PROMPT, params);
  }
  if (BAD_CHILD_LAST_PROMPT === 'other-session') {
    await connection.extNotification(LAST_PROMPT, {
      ...params,
      sessionId: randomUUID(),
    });
  }
  if (BAD_CHILD_LAST_PROMPT === 'request') {
    await connection.extMethod(LAST_PROMPT, params).catch(() => {});
  }
}

new AgentSideConnection(
  (connection) => ({
    initialize: async ({ _meta }) => ({
      protocolVersion: PROTOCOL_VERSION,
      agentCapabilities: {},
      _meta: {
        ...(BAD_CHILD_DECLINES ? {} : _meta),
        'qwen-code/external-tool-guard-ready': 'required-v1',
      },
    }),
    authenticate: async () => ({}),
    newSession: async ({ _meta }) => ({
      sessionId: _meta?.['qwen-code/sessionId'] ?? randomUUID(),
    }),
    async prompt({ sessionId, prompt: [{ text }] }) {
      const abort = new AbortController();
      running.set(sessionId, abort);
      const ask = async (messages, offered) => {
        const response = await fetch(`${MODEL_BASE_URL}/chat/completions`, {
          method: 'POST',
          signal: abort.signal,
          body: JSON.stringify({ messages, tools: offered }),
        });
        return (await response.json()).choices[0].message.content ?? '';
      };
      const user = (content) => ({ role: 'user', content });
      try {
        // Side requests as real children make them. The fake model must not
        // answer them from the script.
        await ask([user(text)]);
        await ask([user(JSON.stringify({ statements: [text] }))], tools);
        await ask(
          [
            user(text),
            { role: 'assistant', content: 'ok' },
            user('Suggest what the user could ask next.'),
          ],
          tools,
        );
        const answer = await ask([user(text)], tools);
        await connection.sessionUpdate({
          sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: answer },
          },
        });
        await sendLastPrompt(connection, sessionId);
        return { stopReason: 'end_turn' };
      } catch (error) {
        if (abort.signal.aborted) return { stopReason: 'cancelled' };
        throw error;
      }
    },
    cancel: async ({ sessionId }) => running.get(sessionId)?.abort(),
    async extMethod(method) {
      if (BAD_CHILD_ANSWER === 'empty') return {};
      throw RequestError.methodNotFound(method);
    },
  }),
  ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin)),
);
