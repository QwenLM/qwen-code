/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Content } from '@google/genai';
import { describe, expect, it, vi } from 'vitest';
import { runWithAgentContext } from '../agents/runtime/agent-context.js';
import type { Config } from '../config/config.js';
import {
  callIdInSessionHistory,
  readClassifierHistory,
} from './classifier-session-history.js';
import { MAX_TRANSCRIPT_MESSAGES } from './classifier-transcript.js';
import type { TrustedUserAnswerSnapshot } from './trusted-user-answers.js';

describe('readClassifierHistory', () => {
  it('asks the session client for the transcript tail and its trusted answers', () => {
    const tail: Content[] = [{ role: 'user', parts: [{ text: 'deploy it' }] }];
    const answers: TrustedUserAnswerSnapshot = [
      {
        callId: 'ask-1',
        answers: [{ question: 'Deploy?', answer: 'Yes' }],
        omitted: false,
      },
    ];
    const getHistoryTail = vi.fn(() => tail);
    const config = {
      getLlmClient: () => ({
        getHistoryTail,
        getTrustedUserAnswers: () => answers,
      }),
    } as unknown as Pick<Config, 'getLlmClient'>;

    expect(readClassifierHistory(config)).toEqual({
      messages: tail,
      trustedUserAnswers: answers,
    });
    expect(getHistoryTail).toHaveBeenCalledWith(MAX_TRANSCRIPT_MESSAGES, false);
  });

  it('reads an empty history when the config has no client', () => {
    const config = {} as Pick<Config, 'getLlmClient'>;

    expect(readClassifierHistory(config)).toEqual({
      messages: [],
      trustedUserAnswers: [],
    });
  });
});

describe('callIdInSessionHistory', () => {
  it('keeps the ID of a call the session chat issued', () => {
    expect(callIdInSessionHistory('call-1')).toBe('call-1');
  });

  it('drops the ID of a call issued inside an agent frame', async () => {
    const inAgent = await runWithAgentContext('agent-1', async () =>
      callIdInSessionHistory('call-1'),
    );

    expect(inAgent).toBeUndefined();
  });
});
