/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Content } from '@google/genai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runAsSideRequest } from '../utils/side-request-context.js';
import {
  subagentIdentityContext,
  subagentNameContext,
} from '../utils/subagentNameContext.js';
import {
  beginPromptCacheBreakCheck,
  forgetPromptCacheBreakAgent,
  notePromptCacheRewrite,
  resetPromptCacheBreakTracking,
} from './prompt-cache-break-tracking.js';
import type { PromptCacheRequest } from './prompt-cache-break.js';

const debugLog = vi.hoisted(() => ({
  fileEnabled: true,
  lines: [] as string[],
}));

vi.mock('../utils/debugLogger.js', () => ({
  isDebugLogFileEnabled: () => debugLog.fileEnabled,
  createDebugLogger: () => ({
    isEnabled: () => true,
    debug: (line: string) => debugLog.lines.push(line),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }),
}));

const SESSION = 'session-1';
const HISTORY: Content[] = [
  { role: 'user', parts: [{ text: 'fix the bug' }] },
  { role: 'model', parts: [{ text: 'looking' }] },
];

function request(contents: Content[] = HISTORY): PromptCacheRequest {
  return {
    model: 'qwen-max',
    contents,
    config: { systemInstruction: 'You are a coding agent.' },
  };
}

function exchange(
  cachedTokens: number,
  {
    sessionId = SESSION,
    promptId = `${SESSION}########1`,
    contents = HISTORY,
  }: { sessionId?: string; promptId?: string; contents?: Content[] } = {},
): void {
  const complete = beginPromptCacheBreakCheck({
    sessionId,
    promptId,
    request: () => request(contents),
  });
  complete?.({ cachedContentTokenCount: cachedTokens });
}

/** The configuration that owns a chat of session `sessionId`. */
function owner(sessionId: string) {
  return { getSessionId: () => sessionId };
}

function asSubagent<T>(id: string, name: string, fn: () => T): T {
  return subagentNameContext.run(name, () =>
    subagentIdentityContext.run({ type: name, id }, fn),
  );
}

describe('prompt cache break tracking', () => {
  beforeEach(() => {
    debugLog.fileEnabled = true;
    debugLog.lines = [];
    resetPromptCacheBreakTracking();
  });

  afterEach(() => {
    resetPromptCacheBreakTracking();
  });

  it('logs a drop in the main chat with the main label', () => {
    exchange(48_000);
    exchange(6_000);

    expect(debugLog.lines).toEqual([
      '[prompt-cache] cached input fell 48,000 → 6,000 (main): ' +
        'prompt unchanged before provider conversion, 0 min since the last response (cache lifetime unknown)',
    ]);
  });

  it('does nothing while the debug log file is off', () => {
    debugLog.fileEnabled = false;

    const complete = beginPromptCacheBreakCheck({
      sessionId: SESSION,
      promptId: 'p',
      request: () => {
        throw new Error('request read while disabled');
      },
    });

    expect(complete).toBeUndefined();
  });

  it('reads the request only after a response with a cached count', () => {
    const read = vi.fn(() => request());
    const complete = beginPromptCacheBreakCheck({
      sessionId: SESSION,
      promptId: 'p',
      request: read,
    });
    const readAtBegin = read.mock.calls.length;

    complete?.({ cachedContentTokenCount: 48_000 });

    expect(readAtBegin).toBe(0);
    expect(read).toHaveBeenCalledOnce();
  });

  it('keeps each sub-agent apart from the main chat and labels it by name', () => {
    exchange(48_000);
    asSubagent('agent-1', 'explorer', () => exchange(1_000));
    asSubagent('agent-1', 'explorer', () => exchange(40_000));
    asSubagent('agent-1', 'explorer', () => exchange(2_000));
    exchange(47_000);

    expect(debugLog.lines).toHaveLength(1);
    expect(debugLog.lines[0]).toContain('40,000 → 2,000 (explorer)');
  });

  it('keeps sessions apart', () => {
    exchange(48_000, { sessionId: 'a' });

    exchange(6_000, { sessionId: 'b' });

    expect(debugLog.lines).toEqual([]);
  });

  it.each([
    [
      'an internal prompt id',
      () => exchange(0, { promptId: 'side-query:title' }),
    ],
    ['a side request', () => runAsSideRequest(() => exchange(0))],
  ])('neither compares nor keeps %s as the baseline', (_label, sideCall) => {
    exchange(48_000);

    sideCall();
    exchange(47_000);

    expect(debugLog.lines).toEqual([]);
  });

  it('labels the next history change in the chat that noted a rewrite', () => {
    exchange(48_000);
    asSubagent('agent-1', 'explorer', () => exchange(30_000));
    notePromptCacheRewrite('compaction', owner(SESSION));
    const compacted: Content[] = [
      { role: 'user', parts: [{ text: 'summary' }] },
    ];

    exchange(4_000, { contents: compacted });
    asSubagent('agent-1', 'explorer', () =>
      exchange(3_000, { contents: compacted }),
    );

    expect(debugLog.lines).toEqual([
      expect.stringMatching(
        /\(main\): history entry #0 changed \(user: text\), expected after compaction$/,
      ),
      expect.stringMatching(
        /\(explorer\): history entry #0 changed \(user: text\)$/,
      ),
    ]);
  });

  it('labels only the session that noted the rewrite', () => {
    exchange(48_000, { sessionId: 'a' });
    exchange(48_000, { sessionId: 'b' });
    const compacted: Content[] = [
      { role: 'user', parts: [{ text: 'summary' }] },
    ];

    notePromptCacheRewrite('microcompaction', owner('a'));
    exchange(4_000, { sessionId: 'a', contents: compacted });
    exchange(4_000, { sessionId: 'b', contents: compacted });

    expect(debugLog.lines).toEqual([
      expect.stringMatching(/expected after microcompaction$/),
      expect.stringMatching(/history entry #0 changed \(user: text\)$/),
    ]);
  });

  it('forgets the oldest chat beyond ten', () => {
    exchange(48_000, { sessionId: 'first' });
    for (let i = 0; i < 10; i++) exchange(1_000, { sessionId: `other-${i}` });

    exchange(6_000, { sessionId: 'first' });

    expect(debugLog.lines).toEqual([]);
  });

  it('keeps the main chat through many sub-agent runs that are forgotten when they end', () => {
    exchange(48_000);
    for (let i = 0; i < 12; i++) {
      asSubagent(`agent-${i}`, 'explorer', () => exchange(1_000));
      forgetPromptCacheBreakAgent(`agent-${i}`);
    }

    exchange(6_000);

    expect(debugLog.lines).toEqual([
      expect.stringMatching(/cached input fell 48,000 → 6,000 \(main\)/),
    ]);
  });

  it('starts a forgotten sub-agent without a baseline', () => {
    asSubagent('agent-1', 'explorer', () => exchange(48_000));

    forgetPromptCacheBreakAgent('agent-1');
    asSubagent('agent-1', 'explorer', () => exchange(6_000));

    expect(debugLog.lines).toEqual([]);
  });
});
