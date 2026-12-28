/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  createAssistantMessage,
  createUserMessage,
  type QueryEvent,
} from '@qwen-code/core';
import { projectQueryEvent } from './queryProjection.js';
import { projectPostCompactMessages } from '../turn/compactWireFrames.js';

const PARENT = 'source-parent';
const SESSION = 'fork-session';

function inheritedMessages() {
  return [
    {
      ...createAssistantMessage({
        messageId: 'inherited-answer',
        model: 'test',
        blocks: [{ type: 'text', text: 'Previous answer' }],
        stopReason: 'end_turn',
      }),
      sessionId: PARENT,
      session_id: PARENT,
    },
    { ...createUserMessage('Follow-up'), sessionId: PARENT },
  ];
}

function project(event: QueryEvent) {
  return [
    ...projectQueryEvent(
      event,
      { sessionId: SESSION, includePartialMessages: true },
      () => {},
    ),
  ];
}

describe('fork history SDK routing', () => {
  it('routes manual compaction replay to the current session without mutating history', () => {
    for (const message of inheritedMessages()) {
      const before = structuredClone(message);
      const frames = projectPostCompactMessages(message, SESSION);
      expect(frames).toHaveLength(1);
      expect(frames[0]).toMatchObject({
        session_id: SESSION,
        uuid: message.uuid,
        parent_tool_use_id: null,
      });
      expect(message).toEqual(before);
    }
  });

  it.each([false, true])(
    'routes inherited root messages to the fork session (transcript-only=%s)',
    (transcriptOnly) => {
      for (const original of inheritedMessages()) {
        const message = {
          ...original,
          ...(transcriptOnly ? { isVisibleInTranscriptOnly: true } : {}),
        };
        const before = structuredClone(message);
        const frames = project(message);
        expect(frames).toHaveLength(1);
        expect(frames[0]).toMatchObject({
          session_id: SESSION,
          uuid: message.uuid,
        });
        if (transcriptOnly && message.type === 'assistant') {
          expect(frames[0]).toHaveProperty('isVisibleInTranscriptOnly', true);
        }
        expect(message).toEqual(before);
      }
    },
  );

  it('preserves explicitly scoped subagent messages', () => {
    for (const message of inheritedMessages()) {
      if (message.type === 'assistant') {
        message.message.content = [{ type: 'tool_use', id: 'nested-call', name: 'Read', input: {} }];
      }
      const frames = project({ ...message, parent_tool_use_id: 'agent-call' });
      expect(frames[0]).toMatchObject({
        session_id: PARENT,
        parent_tool_use_id: 'agent-call',
      });
    }
  });
});
