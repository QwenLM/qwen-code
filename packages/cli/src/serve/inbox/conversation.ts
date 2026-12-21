/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { closeSync, fstatSync, readSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { openSyncNoFollow } from '@qwen-code/qwen-code-core/utils/no-follow-open.js';
import { atomicWriteFileSync } from '@qwen-code/qwen-code-core/utils/atomicFileWrite.js';
import { z } from 'zod';
import {
  complete,
  inboxRoutes,
  promptText,
  type InboxModelConfig,
  text,
} from './conversation-model.js';

export interface InboxConversationOptions {
  stateDir?: string;
  messages?: ReadonlyArray<{ role: 'user' | 'assistant'; text: string }>;
  getConfig: () => InboxModelConfig;
  getContextKey: () => string | undefined;
}

const maxTurns = 6;
const ttl = 30 * 60 * 1000;
const snapshot = z.object({
  binding: z.string(),
  started: z.number().int(),
  turns: z.array(z.tuple([promptText, text])).max(maxTurns),
});

function restore(file: string, binding: string, now: number) {
  let fd: number | undefined;
  try {
    fd = openSyncNoFollow(file, { nonBlocking: true });
    const stat = fstatSync(fd);
    if (
      stat.isFile() &&
      stat.size <= 3 * 1024 * 1024 &&
      (process.platform === 'win32' ||
        (!(stat.mode & 0o077) && stat.uid === process.getuid?.()))
    ) {
      const bytes = Buffer.alloc(stat.size);
      if (readSync(fd, bytes) === stat.size) {
        const saved = snapshot.parse(JSON.parse(bytes.toString()));
        if (
          saved.binding === binding &&
          saved.started <= now &&
          now - saved.started < ttl
        )
          return saved;
      }
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  rmSync(file, { force: true });
  return;
}

export function createInboxConversation({
  stateDir,
  messages: context,
  getConfig,
  getContextKey,
}: InboxConversationOptions) {
  const file = stateDir && join(stateDir, 'inbox-conversation.json');
  let active: AbortController | undefined;

  function clearContext() {
    active?.abort();
    if (file) rmSync(file, { force: true });
  }

  function select(id: string) {
    const key = getContextKey();
    if (!key?.trim()) {
      if (file) rmSync(file, { force: true });
      throw new Error('Inbox context unavailable');
    }
    const route = inboxRoutes(getConfig()).find((row) => row.id === id);
    if (!route) throw new Error('Inbox model unavailable');
    const binding = createHash('sha256')
      .update(
        JSON.stringify([key, id, route.model, route.endpoint, route.apiKey]),
      )
      .digest('hex');
    return { route, binding };
  }

  return {
    clearContext,
    listModels(): Array<{ id: string; label: string }> {
      return inboxRoutes(getConfig()).map(({ id, label }) => ({ id, label }));
    },
    async run({
      modelServiceId,
      prompt,
      signal,
    }: {
      modelServiceId: string;
      prompt: string;
      signal: AbortSignal;
    }): Promise<string> {
      if (active) throw new Error('Inbox conversation busy');
      signal.throwIfAborted();
      if (!modelServiceId || !promptText.safeParse(prompt).success)
        throw new Error('Invalid inbox request');
      active = new AbortController();
      const combined = AbortSignal.any([
        signal,
        active.signal,
        AbortSignal.timeout(60000),
      ]);
      try {
        const { route, binding } = select(modelServiceId);
        const now = Date.now();
        const state = (file ? restore(file, binding, now) : undefined) ?? {
          binding,
          started: now,
          turns: [],
        };
        const messages = state.turns.flatMap(([user, assistant]) => [
          { role: 'user', content: user },
          { role: 'assistant', content: assistant },
        ]);
        if (!file && context) {
          for (const { role, text } of context.slice(-2 * maxTurns))
            messages.push({ role, content: text });
        }
        messages.push({ role: 'user', content: prompt });
        combined.throwIfAborted();
        const answer = await complete(route, messages, combined);
        combined.throwIfAborted();
        const elapsed = Date.now() - state.started;
        if (
          elapsed < 0 ||
          elapsed >= ttl ||
          select(modelServiceId).binding !== binding
        ) {
          if (file) rmSync(file, { force: true });
          throw new Error('Inbox context changed');
        }
        if (!file) return answer;
        const turns = [...state.turns, [prompt, answer]].slice(-maxTurns);
        atomicWriteFileSync(
          file,
          JSON.stringify({ binding, started: state.started, turns }),
          { mode: 0o600, forceMode: true, noFollow: true },
        );
        return answer;
      } catch {
        combined.throwIfAborted();
        throw new Error('Inbox conversation failed');
      } finally {
        active = undefined;
      }
    },
  };
}
