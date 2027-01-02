/**
 * @license
 * Copyright 2025 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { Content } from '@google/genai';
import type { Config } from '../config/config.js';
import { LlmChat } from '../core/llm-chat.js';
import {
  appendAutoMemorySnapshot,
  autoMemoryRecallPart,
  getAutoMemorySnapshot,
} from '../memory/request-context.js';
import { markApiHistoryDirectoryContext } from '../utils/api-history-metadata.js';
import { composePostCompactHistory } from './postCompactAttachments.js';
import { wrapUserPromptSubmitContext } from '../utils/transcript-records.js';
import {
  wrapAsyncHookContext,
  ASYNC_HOOK_CONTEXT_OPEN,
} from '../hooks/async-hook-context.js';
import {
  SYSTEM_REMINDER_CLOSE,
  SYSTEM_REMINDER_OPEN,
} from '../core/environmentContext.js';
import {
  normalizeForEchoCompare,
  sanitizeTitle,
  modPromptTitleKey,
  tryGenerateSessionTitle,
  tryGenerateSessionTitleFromHistory,
} from './sessionTitle.js';
import { content, modelText, userText } from '../test-utils/model-fixtures.js';

const titleLogMocks = vi.hoisted(() => ({ warn: vi.fn() }));
vi.mock('../utils/debugLogger.js', () => ({
  createDebugLogger: () => ({
    debug: vi.fn(),
    warn: titleLogMocks.warn,
    error: vi.fn(),
  }),
}));

interface MockOptions {
  fastModel?: string | undefined;
  history?: Content[];
  chat?: LlmChat;
  outputLanguageFilePath?: string;
  generateJsonResult?:
    | Record<string, unknown>
    | ((...args: unknown[]) => Promise<Record<string, unknown>>);
}

function makeConfig(opts: MockOptions): {
  config: Config;
  generateJson: ReturnType<typeof vi.fn>;
} {
  const generateJson = vi.fn(async (...args: unknown[]) => {
    const r = opts.generateJsonResult;
    if (!r) throw new Error('no generateJsonResult configured');
    return typeof r === 'function' ? r(...args) : r;
  });

  const config = {
    getFastModel: vi.fn(() => opts.fastModel ?? undefined),
    getModel: vi.fn(() => 'qwen-plus'),
    getLlmClient: vi.fn(() => ({
      getHistoryShallow: (curated?: boolean) =>
        opts.chat?.getHistoryShallow(curated) ?? opts.history ?? [],
      getChat: () => ({
        getHistory: () => opts.history ?? [],
      }),
    })),
    getBaseLlmClient: vi.fn(() => ({ generateJson })),
    getOutputLanguageFilePath: vi.fn(() => opts.outputLanguageFilePath),
  } as unknown as Config;

  return { config, generateJson };
}

const DIALOG_HISTORY: Content[] = [
  { role: 'user', parts: [{ text: 'my login button is broken on mobile' }] },
  modelText("Let's look at the button handler and the viewport CSS."),
];

const reminder = (body: string) =>
  `${SYSTEM_REMINDER_OPEN}\n${body}\n${SYSTEM_REMINDER_CLOSE}`;

describe('tryGenerateSessionTitle', () => {
  it.each(['CATALOG_SENTINEL', ''])(
    'excludes durable catalog and ACP hook context from fallback title input, catalog=%j',
    async (catalog) => {
      const history: Content[] = [
        content(
          'user',
          { text: 'Diagnose parser failure' },
          { text: wrapUserPromptSubmitContext('HOOK_SENTINEL') },
        ),
      ];
      appendAutoMemorySnapshot(
        history,
        getAutoMemorySnapshot([], 'CATALOG_SENTINEL')!,
      );
      history.push(modelText('The parser needs a fix.'));
      const original = structuredClone(history);
      const chat = new LlmChat(
        { getAutoMemoryContext: () => catalog } as Config,
        {},
        history,
      );
      const { config, generateJson } = makeConfig({
        chat,
        fastModel: 'qwen-turbo',
        generateJsonResult: { title: 'Repair parser regression' },
      });
      // Plain ACP recording has no display payload; its hook is appended later.
      const outcome = await tryGenerateSessionTitle(
        config,
        new AbortController().signal,
        [undefined],
      );
      expect(outcome.ok).toBe(true);
      expect(generateJson).toHaveBeenCalledTimes(1);
      const prompt = JSON.stringify(generateJson.mock.calls[0][0]);
      expect(prompt).toContain('Diagnose parser failure');
      expect(prompt).toContain('The parser needs a fix.');
      expect(prompt).not.toContain('HOOK_SENTINEL');
      expect(prompt).not.toContain('CATALOG_SENTINEL');
      expect(prompt).not.toContain('Current memory catalog');
      expect(chat.getHistoryShallow()).toEqual(original);
    },
  );

  it.each([
    { name: 'async trailing', coOccur: false },
    { name: 'async ahead of a trailing sync receipt', coOccur: true },
  ])(
    'excludes the async hook block from fallback title input, $name',
    async ({ coOccur }) => {
      const parts: Array<{ text: string }> = [
        { text: 'Diagnose parser failure' },
        { text: wrapAsyncHookContext('ASYNC_TITLE_SENTINEL') },
      ];
      if (coOccur) {
        parts.push({
          text: wrapUserPromptSubmitContext('SYNC_TITLE_SENTINEL'),
        });
      }
      const history: Content[] = [
        content('user', ...parts),
        modelText('The parser needs a fix.'),
      ];
      const chat = new LlmChat(
        { getAutoMemoryContext: () => '' } as Config,
        {},
        history,
      );
      const { config, generateJson } = makeConfig({
        chat,
        fastModel: 'qwen-turbo',
        generateJsonResult: { title: 'Repair parser regression' },
      });
      // No recorded display text: the title falls back to filterToDialog.
      const outcome = await tryGenerateSessionTitle(
        config,
        new AbortController().signal,
        [undefined],
      );
      expect(outcome.ok).toBe(true);
      expect(generateJson).toHaveBeenCalledTimes(1);
      const prompt = JSON.stringify(generateJson.mock.calls[0][0]);
      expect(prompt).toContain('Diagnose parser failure');
      expect(prompt).toContain('The parser needs a fix.');
      expect(prompt).not.toContain('ASYNC_TITLE_SENTINEL');
      expect(prompt).not.toContain(ASYNC_HOOK_CONTEXT_OPEN);
      if (coOccur) {
        expect(prompt).not.toContain('SYNC_TITLE_SENTINEL');
      }
    },
  );

  it('keeps ACP hook boundaries across a failed historical response under suppression', async () => {
    const history: Content[] = [];
    for (const [prompt, answer] of [
      ['First parser request', ''],
      ['Second parser request', 'Fixed parser'],
    ]) {
      history.push(
        content(
          'user',
          { text: prompt },
          { text: wrapUserPromptSubmitContext('HISTORICAL_HOOK') },
        ),
      );
      const snapshot = getAutoMemorySnapshot(history, 'OLD_CATALOG');
      if (snapshot) appendAutoMemorySnapshot(history, snapshot);
      history.push(modelText(answer));
    }
    const chat = new LlmChat(
      { getAutoMemoryContext: () => '' } as Config,
      {},
      history,
    );
    const { config, generateJson } = makeConfig({
      chat,
      fastModel: 'qwen-turbo',
      generateJsonResult: { title: 'Repair parser regression' },
    });
    expect(
      (
        await tryGenerateSessionTitle(config, new AbortController().signal, [
          undefined,
          undefined,
        ])
      ).ok,
    ).toBe(true);
    const prompt = JSON.stringify(generateJson.mock.calls[0][0]);
    expect(prompt).toContain('First parser request');
    expect(prompt).toContain('Second parser request');
    expect(prompt).not.toContain('HISTORICAL_HOOK');
    expect(prompt).not.toContain('OLD_CATALOG');
  });

  it('keeps the recorded display projection authoritative with a durable snapshot', async () => {
    const history = [
      content(
        'user',
        { text: 'RAW_INPUT' },
        { text: wrapUserPromptSubmitContext('RAW_HOOK') },
        getAutoMemorySnapshot([], 'RAW_CATALOG')!,
      ),
      modelText('RAW_ANSWER'),
    ];
    const chat = new LlmChat(
      { getAutoMemoryContext: () => 'RAW_CATALOG' } as Config,
      {},
      history,
    );
    const { config, generateJson } = makeConfig({
      chat,
      fastModel: 'qwen-turbo',
      generateJsonResult: { title: 'Repair parser regression' },
    });
    expect(
      (
        await tryGenerateSessionTitle(config, new AbortController().signal, [
          'Visible parser request',
        ])
      ).ok,
    ).toBe(true);
    const prompt = JSON.stringify(generateJson.mock.calls[0][0]);
    expect(prompt).toContain('Visible parser request');
    expect(prompt).not.toContain('RAW_');
  });

  it.each([false, true])(
    'preserves user-authored tagged text before snapshot removal, multipart=%s',
    async (multipart) => {
      const parts = [
        { text: wrapUserPromptSubmitContext('USER_AUTHORED_TAG') },
      ];
      if (multipart) parts.push({ text: 'Explain that literal tag' });
      const history: Content[] = [
        content(
          'user',
          ...parts,
          getAutoMemorySnapshot([], 'CATALOG_SENTINEL')!,
        ),
        modelText('This is a literal tag.'),
      ];
      const chat = new LlmChat(
        { getAutoMemoryContext: () => 'CATALOG_SENTINEL' } as Config,
        {},
        history,
      );
      const { config, generateJson } = makeConfig({
        chat,
        fastModel: 'qwen-turbo',
        generateJsonResult: { title: 'Explain literal context tags' },
      });
      expect(
        (await tryGenerateSessionTitle(config, new AbortController().signal))
          .ok,
      ).toBe(true);
      const prompt = JSON.stringify(generateJson.mock.calls[0][0]);
      expect(prompt).toContain('USER_AUTHORED_TAG');
      if (multipart) expect(prompt).toContain('Explain that literal tag');
      expect(prompt).not.toContain('CATALOG_SENTINEL');
    },
  );

  it('returns {ok:false, reason:"no_fast_model"} when fast model is absent', async () => {
    const { config } = makeConfig({
      fastModel: undefined,
      history: DIALOG_HISTORY,
    });
    const outcome = await tryGenerateSessionTitle(
      config,
      new AbortController().signal,
    );
    expect(outcome).toEqual({ ok: false, reason: 'no_fast_model' });
  });

  it('returns {ok:false, reason:"empty_history"} for a fresh session', async () => {
    const { config } = makeConfig({
      fastModel: 'qwen-turbo',
      history: [],
    });
    const outcome = await tryGenerateSessionTitle(
      config,
      new AbortController().signal,
    );
    expect(outcome).toEqual({ ok: false, reason: 'empty_history' });
  });

  it('returns {ok:false, reason:"model_error"} when the LLM throws', async () => {
    const { config } = makeConfig({
      fastModel: 'qwen-turbo',
      history: DIALOG_HISTORY,
      generateJsonResult: () => Promise.reject(new Error('API down')),
    });
    const outcome = await tryGenerateSessionTitle(
      config,
      new AbortController().signal,
    );
    expect(outcome).toEqual({ ok: false, reason: 'model_error' });
  });

  it.each([
    [
      'rate_limited',
      () => Object.assign(new Error('too many requests'), { status: 429 }),
    ],
    [
      'rate_limited',
      () =>
        new Error('Failed to generate JSON content: 429', {
          cause: Object.assign(new Error('429'), { status: 429 }),
        }),
    ],
    [
      'auth_error',
      () => Object.assign(new Error('unauthorized'), { status: 401 }),
    ],
    [
      'network_error',
      () =>
        Object.assign(new TypeError('fetch failed'), {
          cause: Object.assign(new Error('socket reset'), {
            code: 'ECONNRESET',
          }),
        }),
    ],
    [
      'timeout',
      () =>
        Object.assign(new Error('request timed out'), {
          name: 'TimeoutError',
        }),
    ],
    ['timeout', () => new Error('The operation timed out')],
    [
      'timeout',
      () => Object.assign(new Error('socket'), { code: 'ETIMEDOUT' }),
    ],
    [
      'invalid_response',
      () => new Error('Invalid side query response: title is required'),
    ],
    [
      'invalid_response',
      () => new Error('API returned an empty response for generateJson.'),
    ],
  ])('classifies a model failure as %s', async (expectedReason, makeError) => {
    const { config } = makeConfig({
      fastModel: 'qwen-turbo',
      history: DIALOG_HISTORY,
      generateJsonResult: () => Promise.reject(makeError()),
    });
    const outcome = await tryGenerateSessionTitle(
      config,
      new AbortController().signal,
    );
    expect(outcome).toEqual({ ok: false, reason: expectedReason });
  });

  it('returns {ok:false, reason:"aborted"} when the user cancels', async () => {
    const controller = new AbortController();
    const { config } = makeConfig({
      fastModel: 'qwen-turbo',
      history: DIALOG_HISTORY,
      generateJsonResult: async () => {
        controller.abort();
        throw new Error('aborted');
      },
    });
    const outcome = await tryGenerateSessionTitle(config, controller.signal);
    expect(outcome).toEqual({ ok: false, reason: 'aborted' });
  });

  it('returns {ok:false, reason:"empty_result"} when the model returns junk', async () => {
    const { config } = makeConfig({
      fastModel: 'qwen-turbo',
      history: DIALOG_HISTORY,
      generateJsonResult: { title: '   ...  ' },
    });
    const outcome = await tryGenerateSessionTitle(
      config,
      new AbortController().signal,
    );
    expect(outcome).toEqual({ ok: false, reason: 'empty_result' });
  });

  it('returns {ok:true, title, modelUsed} on success', async () => {
    // Not one of the TITLE_SYSTEM_PROMPT "Good examples" — those are
    // rejected as prompt echoes (see the #9706 tests below).
    const { config, generateJson } = makeConfig({
      fastModel: 'qwen-turbo',
      history: DIALOG_HISTORY,
      generateJsonResult: { title: 'Debug mobile login breakage' },
    });
    const outcome = await tryGenerateSessionTitle(
      config,
      new AbortController().signal,
    );
    expect(outcome).toEqual({
      ok: true,
      title: 'Debug mobile login breakage',
      modelUsed: 'qwen-turbo',
    });
    // Schema call must use the fast model (not the main model) and the
    // canonical title schema with required:['title'] and maxAttempts:1.
    expect(generateJson).toHaveBeenCalledOnce();
    const callOpts = generateJson.mock.calls[0][0] as {
      model: string;
      schema: {
        type: string;
        required: string[];
        properties: { title: { type: string } };
      };
      maxAttempts: number;
    };
    expect(callOpts.model).toBe('qwen-turbo');
    expect(callOpts.schema.type).toBe('object');
    expect(callOpts.schema.required).toEqual(['title']);
    expect(callOpts.schema.properties.title.type).toBe('string');
    expect(callOpts.maxAttempts).toBe(1);
  });

  // #9706: when the recent conversation carries little topical signal
  // (boilerplate-heavy channel sessions), the title model takes the cheapest
  // schema-valid answer and parrots a TITLE_SYSTEM_PROMPT "Good example"
  // back verbatim. Such canned titles say nothing about the session, so
  // they must be treated like an empty result and let the caller fall back.
  it('rejects a verbatim echo of a TITLE_SYSTEM_PROMPT example (#9706)', async () => {
    const { config } = makeConfig({
      fastModel: 'qwen-turbo',
      history: DIALOG_HISTORY,
      generateJsonResult: { title: 'Fix login button on mobile' },
    });
    const outcome = await tryGenerateSessionTitle(
      config,
      new AbortController().signal,
    );
    expect(outcome).toEqual({ ok: false, reason: 'empty_result' });
  });

  it('rejects case/punctuation variants of every prompt example (#9706)', async () => {
    const echoes = [
      // Case variants (incl. the prompt's own "Bad (wrong case)" example).
      'Fix Login Button On Mobile',
      'fix LOGIN button on mobile',
      // Whitespace / residual punctuation that sanitizeTitle strips down to
      // the bare example.
      '  Add OAuth authentication flow  ',
      'Debug failing CI pipeline tests.',
      // The CJK example.
      '重构用户鉴权中间件',
    ];
    for (const title of echoes) {
      const { config } = makeConfig({
        fastModel: 'qwen-turbo',
        history: DIALOG_HISTORY,
        generateJsonResult: { title },
      });
      const outcome = await tryGenerateSessionTitle(
        config,
        new AbortController().signal,
      );
      expect(outcome, `echo not rejected: ${JSON.stringify(title)}`).toEqual({
        ok: false,
        reason: 'empty_result',
      });
    }
  });

  it('rejects bracket-wrapped echoes of prompt examples (#9706)', async () => {
    // sanitizeTitle keeps ASCII/full-width brackets (legitimate in titles
    // like "(WIP) Fix build"), so the guard itself must see through a
    // bracket wrapper around a canned example.
    const wrapped = [
      '(Fix login button on mobile)',
      '[Add OAuth authentication flow]',
      '{Debug failing CI pipeline tests}',
      '（重构用户鉴权中间件）',
      // Wrappers that survive sanitizeTitle with inner punctuation intact —
      // the guard must not depend on an enumerated bracket family.
      '["Fix login button on mobile"]',
      '<Add OAuth authentication flow>',
      '«Debug failing CI pipeline tests»',
    ];
    for (const title of wrapped) {
      const { config } = makeConfig({
        fastModel: 'qwen-turbo',
        history: DIALOG_HISTORY,
        generateJsonResult: { title },
      });
      const outcome = await tryGenerateSessionTitle(
        config,
        new AbortController().signal,
      );
      expect(
        outcome,
        `wrapped echo not rejected: ${JSON.stringify(title)}`,
      ).toEqual({ ok: false, reason: 'empty_result' });
    }
  });

  it('still accepts a genuine title wrapped in brackets (#9706)', async () => {
    // The wrapper strip is comparison-only: a real title that happens to
    // carry brackets must pass through unchanged, not be corrupted or
    // rejected.
    const { config } = makeConfig({
      fastModel: 'qwen-turbo',
      history: DIALOG_HISTORY,
      generateJsonResult: { title: '(WIP) Fix build' },
    });
    const outcome = await tryGenerateSessionTitle(
      config,
      new AbortController().signal,
    );
    expect(outcome).toEqual({
      ok: true,
      title: '(WIP) Fix build',
      modelUsed: 'qwen-turbo',
    });
  });

  it('still accepts a topical title that merely resembles an example (#9706)', async () => {
    // The guard must be an exact (normalized) match, not fuzzy: a session
    // genuinely about a login button still gets a real, non-canned title.
    const { config } = makeConfig({
      fastModel: 'qwen-turbo',
      history: DIALOG_HISTORY,
      generateJsonResult: { title: 'Fix login button styling' },
    });
    const outcome = await tryGenerateSessionTitle(
      config,
      new AbortController().signal,
    );
    expect(outcome).toEqual({
      ok: true,
      title: 'Fix login button styling',
      modelUsed: 'qwen-turbo',
    });
  });

  it('uses the user-facing projection instead of hidden prompt context', async () => {
    const { config, generateJson } = makeConfig({
      fastModel: 'qwen-turbo',
      history: [
        { role: 'user', parts: [{ text: 'hidden channel instructions' }] },
        { role: 'model', parts: [{ text: 'Hello!' }] },
      ],
      generateJsonResult: { title: 'Answer greeting' },
    });

    await tryGenerateSessionTitle(config, new AbortController().signal, [
      '你好',
    ]);

    const call = generateJson.mock.calls[0][0] as {
      contents: Content[];
    };
    const prompt = call.contents[0]?.parts?.[0]?.text;
    expect(prompt).toContain('你好');
    expect(prompt).not.toContain('hidden channel instructions');
  });

  it('projects every recorded user turn when retrying title generation', async () => {
    const { config, generateJson } = makeConfig({
      fastModel: 'qwen-turbo',
      history: [
        { role: 'user', parts: [{ text: 'hidden first instructions' }] },
        { role: 'model', parts: [{ text: 'First reply' }] },
        { role: 'user', parts: [{ text: 'hidden second instructions' }] },
        { role: 'model', parts: [{ text: 'Second reply' }] },
      ],
      generateJsonResult: { title: 'Answer greetings' },
    });

    await tryGenerateSessionTitle(config, new AbortController().signal, [
      '你好',
      '再见',
    ]);

    const call = generateJson.mock.calls[0][0] as { contents: Content[] };
    const prompt = call.contents[0]?.parts?.[0]?.text;
    expect(prompt).toContain('你好');
    expect(prompt).toContain('再见');
    expect(prompt).not.toContain('hidden first instructions');
    expect(prompt).not.toContain('hidden second instructions');
  });

  it('treats an all-empty display projection as intentionally empty', async () => {
    const { config, generateJson } = makeConfig({
      fastModel: 'qwen-turbo',
      history: [
        { role: 'user', parts: [{ text: 'hidden channel instructions' }] },
        { role: 'model', parts: [{ text: 'Hello!' }] },
      ],
      generateJsonResult: { title: 'Should never be used' },
    });

    const outcome = await tryGenerateSessionTitle(
      config,
      new AbortController().signal,
      ['', ''],
    );

    // `''` entries mean "projection recorded, user-authored text empty" —
    // stay in projection mode (`empty_history`) instead of falling back to
    // the raw history, which carries the hidden model context.
    expect(outcome).toEqual({ ok: false, reason: 'empty_history' });
    expect(generateJson).not.toHaveBeenCalled();
  });

  it("draws on the conversation when only a Mod's turn is in the projection", async () => {
    const framed =
      '<qwen:mod-prompt mod="lint">\nRun the linter\n</qwen:mod-prompt>';
    // As recorded, and as history holds it: a reminder part ahead, IDE context
    // prepended to the text, the hooks' context after.
    const modParts = [
      { text: framed },
      { text: wrapUserPromptSubmitContext('MOD_CONTEXT') },
    ];
    const { config, generateJson } = makeConfig({
      fastModel: 'qwen-turbo',
      history: [
        { role: 'user', parts: [{ text: 'Fix the flaky login test' }] },
        { role: 'model', parts: [{ text: 'Fixed it.' }] },
        {
          role: 'user',
          parts: [
            { text: 'REMINDER' },
            { text: `IDE_CONTEXT\n\n${framed}` },
            modParts[1]!,
          ],
        },
        { role: 'model', parts: [{ text: 'Lint is clean.' }] },
      ],
      generateJsonResult: { title: 'Fix flaky login test' },
    });

    // The person's prompt recorded no display text; the Mod's turn offers
    // nothing and must not switch the title to an empty projection, nor reach
    // it through the conversation.
    const outcome = await tryGenerateSessionTitle(
      config,
      new AbortController().signal,
      [undefined, null],
      new Set([modPromptTitleKey(modParts)!]),
    );

    expect(outcome).toMatchObject({ ok: true });
    const call = generateJson.mock.calls[0][0] as { contents: Content[] };
    const prompt = call.contents[0]?.parts?.[0]?.text;
    expect(prompt).toContain('Fix the flaky login test');
    expect(prompt).not.toContain('Run the linter');
    expect(prompt).not.toContain('REMINDER');
    expect(prompt).toContain('Lint is clean.');
  });

  it("leaves a Mod's turn out of a display projection", async () => {
    const { config, generateJson } = makeConfig({
      fastModel: 'qwen-turbo',
      history: [
        { role: 'user', parts: [{ text: 'hidden instructions' }] },
        { role: 'model', parts: [{ text: 'Hello!' }] },
      ],
      generateJsonResult: { title: 'Answer greeting' },
    });

    await tryGenerateSessionTitle(config, new AbortController().signal, [
      '你好',
      null,
    ]);

    const call = generateJson.mock.calls[0][0] as { contents: Content[] };
    const prompt = call.contents[0]?.parts?.[0]?.text;
    expect(prompt).toContain('你好');
    expect(prompt).not.toContain('hidden instructions');
  });

  it('does not align a display projection onto an intervening system turn', async () => {
    const { config, generateJson } = makeConfig({
      fastModel: 'qwen-turbo',
      history: [
        { role: 'user', parts: [{ text: 'hidden channel instructions' }] },
        { role: 'model', parts: [{ text: 'First reply' }] },
        { role: 'user', parts: [{ text: 'internal cron prompt' }] },
        { role: 'model', parts: [{ text: 'Cron reply' }] },
      ],
      generateJsonResult: { title: 'Answer greeting' },
    });

    await tryGenerateSessionTitle(config, new AbortController().signal, [
      'visible channel message',
    ]);

    const call = generateJson.mock.calls[0][0] as { contents: Content[] };
    const prompt = call.contents[0]?.parts?.[0]?.text;
    expect(prompt).toContain('visible channel message');
    expect(prompt).not.toContain('hidden channel instructions');
    expect(prompt).not.toContain('internal cron prompt');
  });

  it('omits unprojected older user turns from resumed channel history', async () => {
    const { config, generateJson } = makeConfig({
      fastModel: 'qwen-turbo',
      history: [
        { role: 'user', parts: [{ text: 'oldest hidden instructions' }] },
        { role: 'model', parts: [{ text: 'Oldest reply' }] },
        { role: 'user', parts: [{ text: 'older hidden instructions' }] },
        { role: 'model', parts: [{ text: 'Older reply' }] },
        { role: 'user', parts: [{ text: 'current hidden instructions' }] },
        { role: 'model', parts: [{ text: 'Current reply' }] },
      ],
      generateJsonResult: { title: 'Answer greeting' },
    });

    // Resumed sessions replay `undefined` for every user turn recorded before
    // display-projection tracking existed; only the newest turn projects.
    await tryGenerateSessionTitle(config, new AbortController().signal, [
      undefined,
      undefined,
      '当前消息',
    ]);

    const call = generateJson.mock.calls[0][0] as { contents: Content[] };
    const prompt = call.contents[0]?.parts?.[0]?.text;
    expect(prompt).toContain('当前消息');
    expect(prompt).not.toContain('undefined');
    expect(prompt).not.toContain('older hidden instructions');
    expect(prompt).not.toContain('current hidden instructions');
  });

  it('sanitizes residual markdown and trailing punctuation from the model result', async () => {
    const { config } = makeConfig({
      fastModel: 'qwen-turbo',
      history: DIALOG_HISTORY,
      generateJsonResult: { title: '**Fix login button.**' },
    });
    const outcome = await tryGenerateSessionTitle(
      config,
      new AbortController().signal,
    );
    expect(outcome).toMatchObject({ ok: true, title: 'Fix login button' });
  });

  it('filters tool-call and tool-result turns from the prompt', async () => {
    // Users' tool invocations can carry 10K-token payloads (file dumps, grep
    // output). Those must never reach the title LLM — both for cost and
    // because they dilute the "what is this session about" signal.
    const history: Content[] = [
      { role: 'user', parts: [{ text: 'scan the auth module' }] },
      {
        role: 'model',
        parts: [
          { text: 'Scanning…' },
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          { functionCall: { name: 'grep', args: { q: 'auth' } } } as any,
        ],
      },
      content('user', {
        functionResponse: {
          name: 'grep',
          response: { output: 'TEN_THOUSAND_TOKENS_OF_FILE_DUMP' },
        },
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
      } as any),
      modelText('The middleware stores tokens unsafely.'),
    ];

    let capturedContents: Content[] | null = null;
    const generateJson = vi.fn(async (opts: { contents: Content[] }) => {
      capturedContents = opts.contents;
      return { title: 'Audit auth middleware' };
    });
    const config = {
      getFastModel: vi.fn(() => 'qwen-turbo'),
      getModel: vi.fn(() => 'qwen-plus'),
      getLlmClient: vi.fn(() => ({
        getHistoryShallow: () => history,
        getChat: () => ({
          getHistory: () => history,
        }),
      })),
      getBaseLlmClient: vi.fn(() => ({ generateJson })),
    } as unknown as Config;

    const outcome = await tryGenerateSessionTitle(
      config,
      new AbortController().signal,
    );
    expect(outcome).toMatchObject({ ok: true, title: 'Audit auth middleware' });

    // The tool-response payload must NOT have leaked into the prompt.
    expect(capturedContents).not.toBeNull();
    const serialized = JSON.stringify(capturedContents);
    expect(serialized).not.toContain('TEN_THOUSAND_TOKENS_OF_FILE_DUMP');
    expect(serialized).toContain('scan the auth module');
    expect(serialized).toContain('middleware stores tokens unsafely');
  });

  it('skips startup context when building the title prompt', async () => {
    const history: Content[] = [
      { role: 'user', parts: [{ text: reminder('STARTUP_SKILL_LIST') }] },
      { role: 'user', parts: [{ text: 'fix auto title for short prompts' }] },
      { role: 'model', parts: [{ text: 'I will inspect title generation.' }] },
    ];

    let captured = '';
    const { config } = makeConfig({
      fastModel: 'qwen-turbo',
      history,
      generateJsonResult: async (opts: unknown) => {
        captured = JSON.stringify((opts as { contents: Content[] }).contents);
        return { title: 'Fix auto title prompts' };
      },
    });

    await tryGenerateSessionTitle(config, new AbortController().signal);

    expect(captured).not.toContain('STARTUP_SKILL_LIST');
    expect(captured).toContain('fix auto title for short prompts');
  });

  it('strips system-reminder parts while keeping the real user prompt', async () => {
    const history: Content[] = [
      { role: 'user', parts: [{ text: 'start with titles' }] },
      { role: 'model', parts: [{ text: 'Ready.' }] },
      content(
        'user',
        { text: reminder('MID_SESSION_TOOL_METADATA') },
        { text: 'please add a regression test' },
      ),
      { role: 'model', parts: [{ text: 'I will add the test.' }] },
    ];

    let captured = '';
    const { config } = makeConfig({
      fastModel: 'qwen-turbo',
      history,
      generateJsonResult: async (opts: unknown) => {
        captured = JSON.stringify((opts as { contents: Content[] }).contents);
        return { title: 'Add title regression test' };
      },
    });

    await tryGenerateSessionTitle(config, new AbortController().signal);

    expect(captured).not.toContain('MID_SESSION_TOOL_METADATA');
    expect(captured).toContain('please add a regression test');
  });

  it('excludes UserPromptSubmit hook context from the title prompt', async () => {
    const history: Content[] = [
      content(
        'user',
        { text: 'Diagnose the parser CI failure.' },
        {
          text: wrapUserPromptSubmitContext(
            'UNRELATED_MEMORY_TOPIC '.repeat(80),
          ),
        },
      ),
      modelText('I will inspect the parser workflow.'),
    ];

    let captured = '';
    const { config } = makeConfig({
      fastModel: 'qwen-turbo',
      history,
      generateJsonResult: async (opts: unknown) => {
        captured = JSON.stringify((opts as { contents: Content[] }).contents);
        return { title: 'Diagnose parser CI failure' };
      },
    });

    await tryGenerateSessionTitle(config, new AbortController().signal);

    expect(captured).toContain('Diagnose the parser CI failure.');
    expect(captured).not.toContain('UNRELATED_MEMORY_TOPIC');
  });

  it('drops pure system-reminder messages from the title prompt', async () => {
    const history: Content[] = [
      { role: 'user', parts: [{ text: 'fix session titles' }] },
      { role: 'model', parts: [{ text: 'I found the title service.' }] },
      { role: 'user', parts: [{ text: reminder('ADDED_MCP_TOOLS') }] },
    ];

    let captured = '';
    const { config } = makeConfig({
      fastModel: 'qwen-turbo',
      history,
      generateJsonResult: async (opts: unknown) => {
        captured = JSON.stringify((opts as { contents: Content[] }).contents);
        return { title: 'Fix session titles' };
      },
    });

    await tryGenerateSessionTitle(config, new AbortController().signal);

    expect(captured).not.toContain('ADDED_MCP_TOOLS');
    expect(captured).toContain('fix session titles');
  });

  it('strips IDE-merged system reminders from title prompt text', async () => {
    const history: Content[] = [
      { role: 'user', parts: [{ text: 'inspect the selected file' }] },
      { role: 'model', parts: [{ text: 'I will inspect it.' }] },
      userText(`what does this function do?\n${reminder('IDE_SKILL_CONTEXT')}`),
    ];

    let captured = '';
    const { config } = makeConfig({
      fastModel: 'qwen-turbo',
      history,
      generateJsonResult: async (opts: unknown) => {
        captured = JSON.stringify((opts as { contents: Content[] }).contents);
        return { title: 'Inspect selected function' };
      },
    });

    await tryGenerateSessionTitle(config, new AbortController().signal);

    expect(captured).not.toContain('IDE_SKILL_CONTEXT');
    expect(captured).toContain('what does this function do?');
  });

  it('tail-slices conversations longer than 1000 characters', async () => {
    // A session that pivots mid-conversation — the final topic is what the
    // title should reflect. Feeding the head risks titling the session by
    // what the user opened with rather than what they ended up doing.
    const longUserText = 'BEGIN_HEAD ' + 'x'.repeat(3000);
    const history: Content[] = [
      userText(longUserText),
      modelText('Old topic'),
      userText('RECENT_USER_MARKER'),
      modelText('END_MODEL_MARKER'),
    ];

    let captured: string | null = null;
    const generateJson = vi.fn(async (opts: { contents: Content[] }) => {
      captured = opts.contents[0]?.parts?.[0]?.text ?? '';
      return { title: 'Long session' };
    });
    const config = {
      getFastModel: vi.fn(() => 'qwen-turbo'),
      getModel: vi.fn(() => 'qwen-plus'),
      getLlmClient: vi.fn(() => ({
        getHistoryShallow: () => history,
        getChat: () => ({
          getHistory: () => history,
        }),
      })),
      getBaseLlmClient: vi.fn(() => ({ generateJson })),
    } as unknown as Config;

    await tryGenerateSessionTitle(config, new AbortController().signal);

    expect(captured).not.toBeNull();
    expect(captured).toContain('User: RECENT_USER_MARKER');
    expect(captured).toContain('END_MODEL_MARKER');
    expect(captured).not.toContain('BEGIN_HEAD');
  });

  it('excludes directory context entries added on worktree /cd from title input', async () => {
    const dirNotice = markApiHistoryDirectoryContext({
      role: 'user',
      parts: [
        {
          text: "The session's working directory has changed via /cd. WORKTREE_NOTICE_SENTINEL",
        },
      ],
    });
    const dirListing = markApiHistoryDirectoryContext({
      role: 'user',
      parts: [
        {
          text: "I'm currently working in the directory: /tmp/wt\nDIR_TREE_SENTINEL",
        },
      ],
    });
    const history: Content[] = [
      { role: 'user', parts: [{ text: reminder('STARTUP_CONTEXT') }] },
      dirNotice,
      dirListing,
    ];
    appendAutoMemorySnapshot(
      history,
      getAutoMemorySnapshot([], 'CATALOG_ON_DIR_SENTINEL')!,
    );
    history.push(
      userText('Ask User Question i18n check'),
      modelText('I will inspect AskUserQuestion translations.'),
    );

    let captured = '';
    const { config } = makeConfig({
      fastModel: 'qwen-turbo',
      history,
      generateJsonResult: async (opts: unknown) => {
        captured = JSON.stringify((opts as { contents: Content[] }).contents);
        return { title: 'Audit Ask User Question i18n' };
      },
    });

    const outcome = await tryGenerateSessionTitle(
      config,
      new AbortController().signal,
    );

    expect(outcome.ok).toBe(true);
    expect(captured).toContain('Ask User Question i18n check');
    expect(captured).not.toContain('WORKTREE_NOTICE_SENTINEL');
    expect(captured).not.toContain('DIR_TREE_SENTINEL');
    expect(captured).not.toContain('CATALOG_ON_DIR_SENTINEL');
  });

  it('excludes recalled auto-memory parts while keeping user text mentioning memory headers', async () => {
    const largeRecalledMemory =
      '## Relevant memory\n\n### CI smoke failure\n' +
      'UNRELATED_RECALLED_MEMORY '.repeat(80);
    const history: Content[] = [
      content(
        'user',
        autoMemoryRecallPart('## Relevant memory\n\nINITIAL_RECALL_SENTINEL'),
        { text: 'Web Shell cancel button misclick' },
      ),
      modelText('Inspecting the collapsed composer cancel button.'),
      content(
        'user',
        { functionResponse: { name: 'grep_search', response: {} } },
        autoMemoryRecallPart(largeRecalledMemory),
      ),
    ];

    let captured = '';
    const { config } = makeConfig({
      fastModel: 'qwen-turbo',
      history,
      generateJsonResult: async (opts: unknown) => {
        captured = JSON.stringify((opts as { contents: Content[] }).contents);
        return { title: 'Fix Web Shell cancel button misclick' };
      },
    });

    const outcome = await tryGenerateSessionTitle(
      config,
      new AbortController().signal,
    );

    expect(outcome.ok).toBe(true);
    expect(captured).toContain('Web Shell cancel button misclick');
    expect(captured).not.toContain('INITIAL_RECALL_SENTINEL');
    expect(captured).not.toContain('UNRELATED_RECALLED_MEMORY');

    // User-authored text without the recall metadata marker stays intact.
    const userAuthoredHistory: Content[] = [
      userText('## Relevant memory formatting looks wrong in docs'),
      modelText('Checking the markdown heading.'),
    ];
    let userCaptured = '';
    const { config: userConfig } = makeConfig({
      fastModel: 'qwen-turbo',
      history: userAuthoredHistory,
      generateJsonResult: async (opts: unknown) => {
        userCaptured = JSON.stringify(
          (opts as { contents: Content[] }).contents,
        );
        return { title: 'Fix Relevant memory docs heading' };
      },
    });
    await tryGenerateSessionTitle(userConfig, new AbortController().signal);
    expect(userCaptured).toContain(
      '## Relevant memory formatting looks wrong in docs',
    );
  });

  it('anchors preferOpening auto-titles to the opening user turn even after many later turns', async () => {
    const history: Content[] = [
      userText('OPENING_GOAL: audit Ask User Question i18n'),
      modelText('Inspecting AskUserQuestion dialogs across packages.'),
    ];
    for (let i = 0; i < 25; i++) {
      history.push(
        modelText(`Intermediate progress step ${i} ` + 'y'.repeat(80)),
      );
    }
    history.push(
      userText('LATE_FOLLOWUP: handle PR comments and CI failures'),
      modelText('Checking PR checks and review threads.'),
    );

    let captured = '';
    const { config } = makeConfig({
      fastModel: 'qwen-turbo',
      history,
      generateJsonResult: async (opts: unknown) => {
        captured =
          (opts as { contents: Content[] }).contents[0]?.parts?.[0]?.text ?? '';
        return { title: 'Audit Ask User Question i18n' };
      },
    });

    const outcome = await tryGenerateSessionTitle(
      config,
      new AbortController().signal,
      [],
      new Set(),
      { preferOpening: true },
    );

    expect(outcome.ok).toBe(true);
    expect(captured).toContain('OPENING_GOAL: audit Ask User Question i18n');
    // The late turn may only appear as the bounded language sample, never in
    // the opening excerpt that carries the title topic.
    const openingExcerpt = captured.split('Opening conversation excerpt:\n')[1];
    expect(openingExcerpt).toBeDefined();
    expect(openingExcerpt).toContain('OPENING_GOAL');
    expect(openingExcerpt).not.toContain('LATE_FOLLOWUP');
  });

  it('drops a trailing high surrogate when preferOpening truncates at 1000 characters', async () => {
    // A fixed output-language preference keeps the language sample out, so the
    // cut lands exactly at the budget. `User: ` is 6 chars; 993 'a's + '😀'
    // puts the high surrogate at index 999.
    const dir = await mkdtemp(path.join(tmpdir(), 'session-title-surrogate-'));
    try {
      const outputLanguageFilePath = path.join(dir, 'output-language.md');
      await writeFile(
        outputLanguageFilePath,
        '# Output language preference: English\n<!-- qwen-code:llm-output-language: English -->',
      );
      const history: Content[] = [
        userText('a'.repeat(993) + '😀' + 'TAIL_DROPPED'),
        modelText('Reply'),
      ];

      let transcript = '';
      const { config } = makeConfig({
        fastModel: 'qwen-turbo',
        history,
        outputLanguageFilePath,
        generateJsonResult: async (opts: unknown) => {
          const text =
            (opts as { contents: Content[] }).contents[0]?.parts?.[0]?.text ??
            '';
          transcript =
            text.match(
              /^Conversation so far:\n([\s\S]*)\n\nGenerate the session title now\./,
            )?.[1] ?? '';
          return { title: 'Handle surrogate cutoff' };
        },
      });

      await tryGenerateSessionTitle(
        config,
        new AbortController().signal,
        [],
        new Set(),
        { preferOpening: true },
      );

      expect(transcript).toHaveLength(999);
      expect(transcript).not.toMatch(/[\uD800-\uDBFF]$/);
      expect(transcript).not.toContain('TAIL_DROPPED');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('keeps tail slicing for channel display projections even with preferOpening', async () => {
    const boilerplate = 'GitHub publication policy.\n'.repeat(50);
    const projection = `${boilerplate}PR_TITLE_MARKER: fix lock contention`;
    let captured = '';
    const { config } = makeConfig({
      fastModel: 'qwen-turbo',
      history: DIALOG_HISTORY,
      generateJsonResult: async (opts: unknown) => {
        captured =
          (opts as { contents: Content[] }).contents[0]?.parts?.[0]?.text ?? '';
        return { title: 'Fix lock contention' };
      },
    });

    await tryGenerateSessionTitle(
      config,
      new AbortController().signal,
      [projection],
      new Set(),
      { preferOpening: true },
    );

    expect(captured).toContain('PR_TITLE_MARKER: fix lock contention');
  });

  it('still titles on the tail path right after compaction, before any new user turn', async () => {
    // A no-hook session records no display text, so the shared filter runs.
    // The summary is the only remaining topic here: dropping the compressed
    // prefix on the tail path would leave nothing and fail with empty_history.
    const compacted = await composePostCompactHistory(
      [],
      'PRIOR_TOPIC: rebalance the shard lock budget',
    );
    const history: Content[] = [
      { role: 'user', parts: [{ text: reminder('STARTUP_CONTEXT') }] },
      ...compacted,
    ];

    let captured = '';
    const { config } = makeConfig({
      fastModel: 'qwen-turbo',
      history,
      generateJsonResult: async (opts: unknown) => {
        captured =
          (opts as { contents: Content[] }).contents[0]?.parts?.[0]?.text ?? '';
        return { title: 'Rebalance the shard lock budget' };
      },
    });

    const outcome = await tryGenerateSessionTitle(
      config,
      new AbortController().signal,
      [undefined],
    );

    expect(outcome).toEqual({
      ok: true,
      title: 'Rebalance the shard lock budget',
      modelUsed: 'qwen-turbo',
    });
    expect(captured).toContain('PRIOR_TOPIC: rebalance the shard lock budget');
  });

  it('keeps the compaction summary on the tail path when a later turn exists', async () => {
    const compacted = await composePostCompactHistory(
      [],
      'PRIOR_TOPIC_MARKER: rebalance the shard lock budget',
    );
    const history: Content[] = [
      { role: 'user', parts: [{ text: reminder('STARTUP_CONTEXT') }] },
      ...compacted,
      userText('LATER_TURN_MARKER: now bump the retry cap'),
      modelText('Bumping the cap.'),
    ];

    let captured = '';
    const { config } = makeConfig({
      fastModel: 'qwen-turbo',
      history,
      generateJsonResult: async (opts: unknown) => {
        captured =
          (opts as { contents: Content[] }).contents[0]?.parts?.[0]?.text ?? '';
        return { title: 'Bump the retry cap' };
      },
    });

    const outcome = await tryGenerateSessionTitle(
      config,
      new AbortController().signal,
      [undefined, undefined],
    );

    expect(outcome.ok).toBe(true);
    expect(captured).toContain('LATER_TURN_MARKER');
    expect(captured).toContain('PRIOR_TOPIC_MARKER');
  });

  it('does not title from orphan assistant fragments after a compressed prefix', async () => {
    const compacted = await composePostCompactHistory(
      [],
      'PRIOR_TOPIC: rebalance the shard lock budget',
    );
    const history: Content[] = [
      { role: 'user', parts: [{ text: reminder('STARTUP_CONTEXT') }] },
      ...compacted,
      modelText('按建议执行后的附带回复。'),
    ];

    let called = false;
    const { config } = makeConfig({
      fastModel: 'qwen-turbo',
      history,
      generateJsonResult: async () => {
        called = true;
        return { title: 'Should not be generated' };
      },
    });

    const outcome = await tryGenerateSessionTitle(
      config,
      new AbortController().signal,
      [],
      new Set(),
      { preferOpening: true },
    );

    expect(called).toBe(false);
    expect(outcome.ok).toBe(false);
  });

  it('skips the post-compaction summary prefix when anchoring on the opening', async () => {
    const compacted = await composePostCompactHistory(
      [],
      'COMPACTION_SUMMARY_SCAFFOLD '.repeat(60),
    );
    const history: Content[] = [
      { role: 'user', parts: [{ text: reminder('STARTUP_CONTEXT') }] },
      ...compacted,
      userText('REAL_FIRST_PROMPT_AFTER_COMPACT: audit the retry budget'),
      modelText('Inspecting the retry budget.'),
    ];

    let captured = '';
    const { config } = makeConfig({
      fastModel: 'qwen-turbo',
      history,
      generateJsonResult: async (opts: unknown) => {
        captured =
          (opts as { contents: Content[] }).contents[0]?.parts?.[0]?.text ?? '';
        return { title: 'Audit the retry budget' };
      },
    });

    const outcome = await tryGenerateSessionTitle(
      config,
      new AbortController().signal,
      [],
      new Set(),
      { preferOpening: true },
    );

    expect(outcome.ok).toBe(true);
    expect(captured).toContain('REAL_FIRST_PROMPT_AFTER_COMPACT');
    expect(captured).not.toContain('COMPACTION_SUMMARY_SCAFFOLD');
    expect(captured).not.toContain('Resume the prior task');
  });

  it('reserves the latest user language sample inside the head budget', async () => {
    const history: Content[] = [
      userText(`Fix this trace: ${'Error: boom. '.repeat(120)}`),
      modelText('Checking the stack.'),
      userText('请修复这个错误并补充回归测试。CHINESE_WORKING_LANGUAGE'),
      modelText('好的，我来修复。'),
    ];

    let captured = '';
    const { config } = makeConfig({
      fastModel: 'qwen-turbo',
      history,
      generateJsonResult: async (opts: unknown) => {
        captured =
          (opts as { contents: Content[] }).contents[0]?.parts?.[0]?.text ?? '';
        return { title: '修复报错并补充回归测试' };
      },
    });

    await tryGenerateSessionTitle(
      config,
      new AbortController().signal,
      [],
      new Set(),
      { preferOpening: true },
    );

    const transcript =
      captured.match(
        /^Conversation so far:\n([\s\S]*)\n\nGenerate the session title now\./,
      )?.[1] ?? '';
    expect(transcript).toContain('User (language sample):');
    expect(transcript).toContain('CHINESE_WORKING_LANGUAGE');
    expect(transcript.length).toBeLessThanOrEqual(1000);
  });

  it('reserves the sample when the budget cut lands inside the latest user message', async () => {
    // Straddle case: the latest user turn starts before the 1000-unit cut and
    // ends after it. Dropping the `+ latestUser.text.length` term from
    // latestSurvivesHead would treat it as fully retained and omit the sample,
    // which is the wrong-language defect class this path exists to prevent.
    const history: Content[] = [
      userText(`Fix this trace: ${'Error: boom. '.repeat(45)}`),
      modelText('Checking the stack.'),
      userText(`请修复这个错误并补充回归测试。${'中文工作语言。'.repeat(60)}`),
      modelText('好的，我来修复。'),
    ];

    let captured = '';
    const { config } = makeConfig({
      fastModel: 'qwen-turbo',
      history,
      generateJsonResult: async (opts: unknown) => {
        captured =
          (opts as { contents: Content[] }).contents[0]?.parts?.[0]?.text ?? '';
        return { title: '修复报错并补充回归测试' };
      },
    });

    await tryGenerateSessionTitle(
      config,
      new AbortController().signal,
      [],
      new Set(),
      { preferOpening: true },
    );

    const transcript =
      captured.match(
        /^Conversation so far:\n([\s\S]*)\n\nGenerate the session title now\./,
      )?.[1] ?? '';
    expect(transcript).toContain('User (language sample): 请修复这个错误');
    // Pin the straddle itself, not just the sample: the retained excerpt must
    // reach the latest turn's own `User: ` role prefix, and the budget must be
    // fully consumed so that turn is cut off mid-message. Asserting only the
    // sample would let a longer opening push the turn entirely past the cut,
    // where the bare-offset mutant also emits a sample and the case silently
    // stops discriminating. These two fail loudly on that fixture drift.
    expect(transcript).toContain('User: 请修复这个错误');
    expect(transcript.length).toBe(1000);
  });

  it('omits the language sample when the opening already carries the latest user message', async () => {
    let captured = '';
    const { config } = makeConfig({
      fastModel: 'qwen-turbo',
      history: DIALOG_HISTORY,
      generateJsonResult: async (opts: unknown) => {
        captured =
          (opts as { contents: Content[] }).contents[0]?.parts?.[0]?.text ?? '';
        return { title: 'Fix the mobile login button' };
      },
    });

    await tryGenerateSessionTitle(
      config,
      new AbortController().signal,
      [],
      new Set(),
      { preferOpening: true },
    );

    expect(captured).toContain('my login button is broken on mobile');
    expect(captured).not.toContain('User (language sample):');
  });
});

describe('tryGenerateSessionTitle output language (#16793)', () => {
  const CONVERSATION_LANGUAGE_RULE =
    "Write the title in the main language of the user's messages";
  const PLAIN_RULES =
    '- 3-7 words.\n- Sentence case: capitalize only the first word and proper nouns. NOT Title Case.\n- No trailing punctuation.';

  async function titleRequestFor(
    outputLanguage: string | undefined | null,
    history = [
      userText('请解释工作流依赖检查的原理'),
      modelText('依赖检查会先解析工作流的依赖图。'),
    ],
    userDisplayTexts: readonly string[] = [],
  ) {
    const dir = await mkdtemp(path.join(tmpdir(), 'session-title-lang-'));
    try {
      let outputLanguageFilePath: string | undefined;
      if (outputLanguage !== undefined) {
        outputLanguageFilePath = path.join(dir, 'output-language.md');
        if (outputLanguage !== null) {
          await writeFile(outputLanguageFilePath, outputLanguage);
        }
      }
      const { config, generateJson } = makeConfig({
        history,
        fastModel: 'qwen-turbo',
        outputLanguageFilePath,
        generateJsonResult: { title: '解释工作流依赖检查原理' },
      });
      const outcome = await tryGenerateSessionTitle(
        config,
        new AbortController().signal,
        userDisplayTexts,
      );
      expect(outcome.ok).toBe(true);
      const request = generateJson.mock.calls[0][0] as {
        systemInstruction: string;
        schema: { properties: { title: { description: string } } };
        contents: Content[];
      };
      const transcript = request.contents[0]?.parts?.[0]?.text?.match(
        /^Conversation so far:\n([\s\S]*)\n\nGenerate the session title now\./,
      )?.[1];
      return {
        ...request,
        transcript,
        preferencePathReads: vi.mocked(config.getOutputLanguageFilePath).mock
          .calls.length,
      };
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  const AUTO_FILE = `# Output language preference: auto
<!-- qwen-code:llm-output-language: auto -->

## Rule
Respond in the same language as the user's input.

## Exception
If the user explicitly requests a response in a specific language, switch to that language.`;
  const FIXED_FILE = `# Output language preference: English
<!-- qwen-code:llm-output-language: English -->

## Rule
You MUST always respond in **English** regardless of the user's input language.`;

  it('asks for the conversation language under the auto preference', async () => {
    const { systemInstruction: instruction, schema } =
      await titleRequestFor(AUTO_FILE);
    expect(instruction).toContain(CONVERSATION_LANGUAGE_RULE);
    expect(instruction).toContain(
      '- 3-7 words, or about 8-20 characters for Chinese, Japanese or Korean.',
    );
    expect(instruction).toContain('Do not translate or transliterate them');
    expect(instruction).not.toContain(PLAIN_RULES);
    expect(instruction).toMatch(/^Generate a concise title that captures/);
    expect(schema.properties.title.description).toContain('8-20 characters');
    expect(instruction).toContain(
      "This preference overrides any earlier language-selection rule in this system instruction.\n\nFor this title, the user's input means the human user's messages in the conversation transcript. Apply any language exception to those same messages.",
    );
    expect(instruction).toContain(AUTO_FILE);
  });

  it('uses one preference snapshot to choose the prompt and append the rule', async () => {
    const request = await titleRequestFor(AUTO_FILE);
    expect(request.preferencePathReads).toBe(1);
  });

  it('keeps the question and latest log details in a long projected user turn', async () => {
    const question = '请排查工作流失败的原因。';
    const logs = 'Dependency check did not complete.\n'.repeat(50);
    const { transcript } = await titleRequestFor(AUTO_FILE, DIALOG_HISTORY, [
      `${question}\n${logs}LATEST_LOG_ENTRY`,
    ]);

    expect(transcript).toContain(question);
    expect(transcript).toContain('LATEST_LOG_ENTRY');
    expect(transcript).toHaveLength(1000);
  });

  it('keeps the human prompt when an assistant reply fills the transcript budget', async () => {
    const question = '¿Por qué falló el flujo de trabajo?';
    const answer = 'The dependency checker stopped. '.repeat(50);
    const { transcript } = await titleRequestFor(undefined, [
      userText(question),
      modelText(answer + 'LATEST_REPLY_DETAIL'),
    ]);

    expect(transcript).toContain(question);
    expect(transcript).toContain('LATEST_REPLY_DETAIL');
    expect(transcript).toHaveLength(1000);
  });

  it('finds a complete marker after an unterminated marker', async () => {
    const malformed = '<!-- qwen-code:llm-output-language:' + ' '.repeat(4000);
    const { systemInstruction } = await titleRequestFor(
      `${malformed}x <!-- qwen-code:llm-output-language: auto -->`,
    );
    expect(systemInstruction).toContain(CONVERSATION_LANGUAGE_RULE);
  });

  it('keeps the selected fast model when the setting changes during setup', async () => {
    const { config, generateJson } = makeConfig({
      history: DIALOG_HISTORY,
      fastModel: 'qwen-turbo',
      generateJsonResult: { title: 'Fix mobile login' },
    });
    const outcome = tryGenerateSessionTitle(
      config,
      new AbortController().signal,
    );
    vi.mocked(config.getFastModel).mockReturnValue(undefined);

    await expect(outcome).resolves.toMatchObject({
      ok: true,
      modelUsed: 'qwen-turbo',
    });
    expect(generateJson).toHaveBeenCalledWith(
      expect.objectContaining({ model: 'qwen-turbo' }),
    );
  });

  it.each([
    ['no preference file is configured', undefined],
    ['the configured file is missing', null],
    ['the file is blank', '  \n'],
  ])(
    'asks for the conversation language when %s',
    async (_label, outputLanguage) => {
      const { systemInstruction: instruction, schema } =
        await titleRequestFor(outputLanguage);
      expect(instruction).toContain(CONVERSATION_LANGUAGE_RULE);
      expect(instruction).not.toContain(PLAIN_RULES);
      expect(schema.properties.title.description).toContain('8-20 characters');
    },
  );

  it.each([
    ['a fixed language', FIXED_FILE],
    ['a hand-written rule without the marker', '请始终用中文回答。'],
  ])('keeps the plain title rules for %s', async (_label, outputLanguage) => {
    const answer =
      'The dependency checker stopped. '.repeat(50) + 'Latest detail';
    const {
      systemInstruction: instruction,
      schema,
      transcript,
    } = await titleRequestFor(outputLanguage, [
      userText('请排查工作流失败的原因。'),
      modelText(answer),
    ]);
    expect(instruction).toContain(PLAIN_RULES);
    expect(instruction).not.toContain(CONVERSATION_LANGUAGE_RULE);
    expect(instruction).not.toContain('Chinese, Japanese or Korean');
    expect(instruction).toContain(outputLanguage.trim());
    expect(schema.properties.title.description).toBe(
      'A concise sentence-case session title, 3-7 words, no trailing punctuation.',
    );
    expect(transcript).toBe(answer.slice(-1000));
  });
});

describe('sanitizeTitle', () => {
  it('strips leading and trailing markdown markers', () => {
    expect(sanitizeTitle('> **Fix login button**')).toBe('Fix login button');
    expect(sanitizeTitle('- Fix login button')).toBe('Fix login button');
    expect(sanitizeTitle('`Fix login button`')).toBe('Fix login button');
  });

  it('strips trailing punctuation in ASCII and CJK', () => {
    expect(sanitizeTitle('Fix login button.')).toBe('Fix login button');
    expect(sanitizeTitle('修复登录按钮。')).toBe('修复登录按钮');
    expect(sanitizeTitle('修复登录按钮，')).toBe('修复登录按钮');
  });

  it('normalizes internal whitespace', () => {
    expect(sanitizeTitle('Fix   login   button')).toBe('Fix login button');
  });

  it('returns empty for noise-only input', () => {
    expect(sanitizeTitle('')).toBe('');
    expect(sanitizeTitle('   \n  ')).toBe('');
    expect(sanitizeTitle('...')).toBe('');
    expect(sanitizeTitle('**')).toBe('');
  });

  it('strips terminal escape sequences (ANSI, OSC-8, BEL)', () => {
    // SECURITY: title renders directly to terminal; escapes must not survive.
    expect(sanitizeTitle('\x1b[2J\x1b[HHello world')).toBe('Hello world');
    expect(sanitizeTitle('before\x07after')).toBe('before after');
    // OSC-8 hyperlink injection — opens a clickable link in supporting terminals.
    expect(sanitizeTitle('\x1b]8;;http://evil\x1b\\click\x1b]8;;\x1b\\')).toBe(
      'click',
    );
    // Null byte in value would otherwise corrupt the JSONL writer on some runtimes.
    expect(sanitizeTitle('a\x00b')).toBe('a b');
  });

  it('drops orphaned surrogates after max-length truncation', () => {
    // Build a title that lands a surrogate pair exactly at the truncation boundary.
    const base = 'x'.repeat(199);
    // `"😀"` is a single emoji (two UTF-16 code units). After
    // slice(0, 200) we'd keep only the high surrogate.
    const title = base + '😀!';
    const sanitized = sanitizeTitle(title);
    // High surrogate must not linger on its own.
    expect(sanitized).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
    expect(sanitized.length).toBeLessThanOrEqual(200);
  });
});

describe('normalizeForEchoCompare', () => {
  it('normalizes both sides of the echo comparison identically (#9772)', () => {
    // An example with edge punctuation must compare equal to the echo that
    // sanitizeTitle strips that punctuation off — otherwise the guard
    // silently misses it.
    expect(normalizeForEchoCompare('Fix CI!')).toBe(
      normalizeForEchoCompare('Fix CI'),
    );
    expect(normalizeForEchoCompare('"Fix CI!"')).toBe(
      normalizeForEchoCompare('fix ci'),
    );
    expect(normalizeForEchoCompare('重构鉴权！')).toBe(
      normalizeForEchoCompare('重构鉴权'),
    );
  });

  it('keeps interior punctuation so distinct titles stay distinct', () => {
    expect(normalizeForEchoCompare('(WIP) Fix build')).not.toBe(
      normalizeForEchoCompare('WIP Fix build'.toLowerCase()),
    );
    expect(normalizeForEchoCompare('Fix login button styling')).not.toBe(
      normalizeForEchoCompare('Fix login button on mobile'),
    );
  });
});

describe('tryGenerateSessionTitleFromHistory', () => {
  it('returns a structured no_client outcome when the base LLM client throws uninitialized', async () => {
    const { config } = makeConfig({
      fastModel: 'qwen-turbo',
      generateJsonResult: { title: 'Should not generate' },
    });
    (config.getBaseLlmClient as ReturnType<typeof vi.fn>).mockImplementation(
      () => {
        throw new Error(
          'BaseLlmClient not initialized. Ensure authentication has occurred and ContentGenerator is ready.',
        );
      },
    );

    titleLogMocks.warn.mockClear();
    const outcome = await tryGenerateSessionTitleFromHistory(
      config,
      DIALOG_HISTORY,
      new AbortController().signal,
      { allowMainModelFallback: true },
    );

    expect(outcome).toEqual({ ok: false, reason: 'no_client' });
    // The swallowed throw must leave a trace for oncall, not vanish silently.
    expect(titleLogMocks.warn).toHaveBeenCalledWith(
      expect.stringContaining('BaseLlmClient not initialized'),
    );
  });

  it('keeps empty_history precedence over no_client for thin history', async () => {
    const { config } = makeConfig({
      fastModel: 'qwen-turbo',
      generateJsonResult: { title: 'Should not generate' },
    });
    (config.getBaseLlmClient as ReturnType<typeof vi.fn>).mockImplementation(
      () => {
        throw new Error('BaseLlmClient not initialized.');
      },
    );

    const outcome = await tryGenerateSessionTitleFromHistory(
      config,
      [{ role: 'user', parts: [{ text: 'only one entry' }] }],
      new AbortController().signal,
      { allowMainModelFallback: true },
    );

    expect(outcome).toEqual({ ok: false, reason: 'empty_history' });
  });

  it('prefers the fast model when configured even with allowMainModelFallback', async () => {
    const { config, generateJson } = makeConfig({
      fastModel: 'qwen-turbo',
      generateJsonResult: { title: 'Debug sidebar rename flow' },
    });

    const outcome = await tryGenerateSessionTitleFromHistory(
      config,
      DIALOG_HISTORY,
      new AbortController().signal,
      { allowMainModelFallback: true },
    );

    expect(outcome).toEqual({
      ok: true,
      title: 'Debug sidebar rename flow',
      modelUsed: 'qwen-turbo',
    });
    expect(generateJson).toHaveBeenCalledWith(
      expect.objectContaining({ model: 'qwen-turbo' }),
    );
  });

  it('falls back to the main model when fast model is unset and allowMainModelFallback is true', async () => {
    const { config, generateJson } = makeConfig({
      fastModel: undefined,
      generateJsonResult: { title: 'Fix mobile login button' },
    });

    const outcome = await tryGenerateSessionTitleFromHistory(
      config,
      DIALOG_HISTORY,
      new AbortController().signal,
      { allowMainModelFallback: true },
    );

    expect(outcome).toEqual({
      ok: true,
      title: 'Fix mobile login button',
      modelUsed: 'qwen-plus',
    });
    expect(generateJson).toHaveBeenCalledWith(
      expect.objectContaining({ model: 'qwen-plus' }),
    );
  });

  it('does not require LlmClient when reading caller-supplied history', async () => {
    const { config } = makeConfig({
      fastModel: undefined,
      generateJsonResult: { title: 'Inspect cold session transcript' },
    });
    (config.getLlmClient as ReturnType<typeof vi.fn>).mockReturnValue(
      undefined,
    );

    const outcome = await tryGenerateSessionTitleFromHistory(
      config,
      DIALOG_HISTORY,
      new AbortController().signal,
      { allowMainModelFallback: true },
    );

    expect(outcome).toEqual({
      ok: true,
      title: 'Inspect cold session transcript',
      modelUsed: 'qwen-plus',
    });
  });

  it('returns no_fast_model when allowMainModelFallback is false and fast model is unset', async () => {
    const { config, generateJson } = makeConfig({
      fastModel: undefined,
      generateJsonResult: { title: 'Should not run' },
    });

    const outcome = await tryGenerateSessionTitleFromHistory(
      config,
      DIALOG_HISTORY,
      new AbortController().signal,
    );

    expect(outcome).toEqual({ ok: false, reason: 'no_fast_model' });
    expect(generateJson).not.toHaveBeenCalled();
  });

  it('returns no_model when allowMainModelFallback is true and neither fast nor main model is configured', async () => {
    const { config, generateJson } = makeConfig({
      fastModel: undefined,
      generateJsonResult: { title: 'Should not run' },
    });
    (config.getModel as ReturnType<typeof vi.fn>).mockReturnValue('');

    const outcome = await tryGenerateSessionTitleFromHistory(
      config,
      DIALOG_HISTORY,
      new AbortController().signal,
      { allowMainModelFallback: true },
    );

    expect(outcome).toEqual({ ok: false, reason: 'no_model' });
    expect(generateJson).not.toHaveBeenCalled();
  });

  it('returns no_client when BaseLlmClient is unavailable', async () => {
    const { config } = makeConfig({
      fastModel: 'qwen-turbo',
      generateJsonResult: { title: 'Should not run' },
    });
    (config.getBaseLlmClient as ReturnType<typeof vi.fn>).mockReturnValue(
      undefined,
    );

    const outcome = await tryGenerateSessionTitleFromHistory(
      config,
      DIALOG_HISTORY,
      new AbortController().signal,
      { allowMainModelFallback: true },
    );

    expect(outcome).toEqual({ ok: false, reason: 'no_client' });
  });
});
