/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Keeping what the person typed in a reduced compaction request (#9455).
 * These cases live beside chatCompressionService.test.ts with a copy of the
 * setup they use, so that file does not keep growing.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  ChatCompressionService,
  MIN_COMPACTION_OUTPUT_TOKENS,
  PAYLOAD_OVERFLOW_SIDE_QUERY_TEXT_CAP,
} from './chatCompressionService.js';
import type { CompressOptions } from './chatCompressionService.js';
import type { Content, Part } from '@google/genai';
import { AuthType } from '../core/contentGenerator.js';
import { CompressionStatus } from '../core/turn.js';
import type { LlmChat } from '../core/llm-chat.js';
import type { Config } from '../config/config.js';
import type {
  BaseLlmClient,
  GenerateTextOptions,
} from '../core/baseLlmClient.js';
import * as slimmingModule from './compactionInputSlimming.js';
import { estimateContentTokens } from './tokenEstimation.js';
import { markTypedPrompt } from '../utils/typed-prompt.js';
import {
  content,
  fnCall,
  fnResponse,
  modelText,
  userText,
} from '../test-utils/model-fixtures.js';

vi.mock('../telemetry/uiTelemetry.js');
vi.mock('../core/tokenLimits.js');
vi.mock('../telemetry/loggers.js');

type CompressResult = Awaited<ReturnType<ChatCompressionService['compress']>>;

const resolvedFn = () => vi.fn().mockResolvedValue(undefined);

function expectCompressed(result: CompressResult) {
  expect(result.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
  expect(result.newHistory).not.toBeNull();
}

/** Chat whose getHistory and getHistoryShallow share one mock. */
function fakeChat(history: Content[]): LlmChat {
  const getHistory = vi.fn().mockReturnValue(history);
  return { getHistory, getHistoryShallow: getHistory } as unknown as LlmChat;
}

/**
 * Config for the suites that build their own chat. Optional accessors the
 * service probes with `?.()` (getCompactionModel, getBackgroundTaskRegistry)
 * stay absent unless passed in `extra`; `sessionStart` adds the
 * fireSessionStartEvent stub some suites carried.
 */
function fakeConfig(
  o: {
    contextWindowSize?: number;
    hookSystem?: unknown;
    sessionStart?: boolean;
    threshold?: number;
    approvalMode?: string;
    warn?: ReturnType<typeof vi.fn>;
    extra?: Record<string, unknown>;
  } = {},
): Config {
  return {
    getChatCompression: vi.fn(),
    getAutoCompactThreshold: vi.fn().mockReturnValue(o.threshold),
    getBaseLlmClient: vi.fn(),
    getContentGeneratorConfig: vi
      .fn()
      .mockReturnValue({ contextWindowSize: o.contextWindowSize ?? 200_000 }),
    getHookSystem: vi.fn().mockReturnValue(
      o.hookSystem ?? {
        ...(o.sessionStart ? { fireSessionStartEvent: resolvedFn() } : {}),
        firePreCompactEvent: resolvedFn(),
        firePostCompactEvent: resolvedFn(),
      },
    ),
    getModel: () => 'test-model',
    getAllConfiguredModels: vi.fn().mockReturnValue([]),
    getApprovalMode: () => o.approvalMode ?? 'default',
    getDebugLogger: () => ({ warn: o.warn ?? vi.fn(), debug: vi.fn() }),
    getTargetDir: () => '/tmp/test-workspace',
    ...o.extra,
  } as unknown as Config;
}

// The issue's real deployment: vLLM with --max-model-len 65536.
const WINDOW = 65_536;

describe('issue #9455: compression requests fit the receiving window', () => {
  interface SentRequest {
    contents: Content[];
    promptTokens: number;
    maxOutputTokens: number;
  }
  let mockConfig: Config;
  let sent: SentRequest[];

  beforeEach(() => {
    sent = [];
    mockConfig = fakeConfig({
      contextWindowSize: WINDOW,
      extra: { getCompactionModel: vi.fn(), getFastModel: vi.fn() },
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** A summary stopped mid-snapshot, as a cut-off output ends. */
  const CUT_SNAPSHOT =
    '<state_snapshot><overall_goal>port the parser</overall_goal><current_task>fix the';

  /**
   * A request body's size as a transport sends it: the local mark on what
   * the person typed is not sent.
   */
  const bodyChars = (contents: Content[]) =>
    JSON.stringify(contents, (key, value: unknown) =>
      key === 'partMetadata' ? undefined : value,
    ).length;

  /**
   * Counts each request at `ratio` times the local char/4 estimate (a real
   * tokenizer bills dense CJK text well above it) and rejects
   * `prompt + max_tokens > window` with `rejection(prompt, max_tokens)`.
   * `userTextRatio`, when set, bills the text of user turns at its own rate,
   * as a tokenizer does for CJK prose next to ASCII tool output. `window` is
   * the server's real window, which a self-hosted deployment can set below
   * the configured one.
   */
  function mockBackend(
    o: {
      ratio?: number;
      userTextRatio?: number;
      window?: number;
      outputTokens?: number;
      /** A model output cap the transport applies to `max_tokens`. */
      outputCap?: number;
      rejection?: (promptTokens: number, maxOutputTokens: number) => Error;
      alwaysReject?: boolean;
      /** A cap on the prompt alone, below the window. */
      inputLimit?: number;
      /**
       * Serve a prompt that fits but leaves its output too little room by
       * stopping the output at the window, mid-snapshot, instead of
       * rejecting the request.
       */
      stopAtWindow?: boolean;
      /**
       * A gateway's limit on the request body, in the characters
       * {@link bodyChars} counts: a larger body is refused with `rejection`
       * before the model sees it.
       */
      payloadLimit?: { chars: number; rejection: () => Error };
      /**
       * Tokens the summary needs. A smaller `max_tokens` stops it there,
       * mid-snapshot, and the usage reports the whole budget spent.
       */
      summaryTokens?: number;
      /** The summary to answer with, or one chosen by the request. */
      summary?: string | ((request: SentRequest) => string);
      /** Answer with no usage, as a provider that omits it does. */
      withoutUsage?: boolean;
      /**
       * Report the output only as the total less the prompt, with no output
       * count of its own, as some providers do.
       */
      totalUsageOnly?: boolean;
    } = {},
  ) {
    const window = o.window ?? WINDOW;
    const isUserText = (entry: Content, part: Part) =>
      entry.role === 'user' && typeof part.text === 'string';
    const split = (contents: Content[], userText: boolean) =>
      contents.map((entry) => ({
        ...entry,
        parts: (entry.parts ?? []).filter(
          (part) => isUserText(entry, part) === userText,
        ),
      }));
    // The provider bills a thought signature whether or not the local
    // estimate counts one, so the bill sets signatures aside from the
    // estimate and adds them back at char/4 (#15936 R5-1).
    const billed = (contents: Content[]) => {
      let signatureChars = 0;
      const unsigned = contents.map((entry) => ({
        ...entry,
        parts: (entry.parts ?? []).map((part) => {
          if (typeof part.thoughtSignature !== 'string') return part;
          signatureChars += part.thoughtSignature.length;
          const { thoughtSignature: _signature, ...rest } = part;
          return rest;
        }),
      }));
      return estimateContentTokens(unsigned) + Math.ceil(signatureChars / 4);
    };
    const generateText = vi.fn(async (opts: GenerateTextOptions) => {
      const contents = opts.contents as Content[];
      const systemText =
        typeof opts.systemInstruction === 'string'
          ? opts.systemInstruction
          : '';
      const ratio = o.ratio ?? 1;
      const promptTokens =
        o.userTextRatio === undefined
          ? Math.ceil(
              (billed(contents) + Math.ceil(systemText.length / 4)) * ratio,
            )
          : Math.ceil(
              (billed(split(contents, false)) +
                Math.ceil(systemText.length / 4)) *
                ratio +
                billed(split(contents, true)) * o.userTextRatio,
            );
      const maxOutputTokens = Math.min(
        (opts.config as { maxOutputTokens?: number } | undefined)
          ?.maxOutputTokens ?? 0,
        o.outputCap ?? Infinity,
      );
      // A copy, so a later write into the caller's parts cannot show up here.
      const request: SentRequest = {
        contents: structuredClone(contents),
        promptTokens,
        maxOutputTokens,
      };
      sent.push(request);
      if (o.payloadLimit && bodyChars(contents) > o.payloadLimit.chars) {
        throw o.payloadLimit.rejection();
      }
      if (o.summaryTokens !== undefined) {
        const cut = o.summaryTokens > maxOutputTokens;
        return {
          text: cut ? CUT_SNAPSHOT : '<state_snapshot>summary</state_snapshot>',
          usage: {
            promptTokenCount: promptTokens,
            candidatesTokenCount: Math.min(o.summaryTokens, maxOutputTokens),
          },
        };
      }
      if (
        o.stopAtWindow &&
        promptTokens <= window &&
        promptTokens + maxOutputTokens > window
      ) {
        return {
          text: CUT_SNAPSHOT,
          usage: {
            promptTokenCount: promptTokens,
            candidatesTokenCount: window - promptTokens,
          },
        };
      }
      if (
        o.alwaysReject ||
        promptTokens + maxOutputTokens > window ||
        promptTokens > (o.inputLimit ?? Infinity)
      ) {
        throw (
          o.rejection?.(promptTokens, maxOutputTokens) ??
          new Error(
            `prompt is too long: ${promptTokens} tokens > ${window} maximum`,
          )
        );
      }
      return {
        text:
          (typeof o.summary === 'function' ? o.summary(request) : o.summary) ??
          '<state_snapshot>summary</state_snapshot>',
        usage: o.withoutUsage
          ? undefined
          : o.totalUsageOnly
            ? {
                promptTokenCount: promptTokens,
                totalTokenCount: promptTokens + (o.outputTokens ?? 2_000),
              }
            : {
                promptTokenCount: promptTokens,
                candidatesTokenCount: o.outputTokens ?? 2_000,
              },
      };
    });
    vi.mocked(mockConfig.getBaseLlmClient).mockReturnValue({
      generateText,
    } as unknown as BaseLlmClient);
    return generateText;
  }

  /** The user's request, then `rounds` read_file calls of `outputChars`. */
  function toolSession(
    rounds: number,
    outputChars: number,
    extra: Content[] = [],
  ): Content[] {
    const history: Content[] = [userText('original request: port the parser')];
    for (let i = 0; i < rounds; i++) {
      history.push(content('model', fnCall('read_file', { i }, `c${i}`)));
      history.push(
        content(
          'user',
          fnResponse('read_file', { output: 'r'.repeat(outputChars) }, `c${i}`),
        ),
      );
      if (i === 0) history.push(...extra);
    }
    history.push(modelText('done'));
    return history;
  }

  /** vLLM's wording when the prompt alone exceeds its window. */
  const vllmRejection = (window: number) => (promptTokens: number) =>
    new Error(
      `This model's maximum context length is ${window} tokens. However, ` +
        `your prompt contains ${promptTokens} input tokens, which exceeds ` +
        `this limit even without any output tokens.`,
    );

  function compressHistory(
    history: Content[],
    originalTokenCount: number,
    extra: Partial<CompressOptions> = {},
  ) {
    return new ChatCompressionService().compress(fakeChat(history), {
      promptId: 'p',
      force: true,
      config: mockConfig,
      consecutiveFailures: 0,
      originalTokenCount,
      ...extra,
    });
  }

  describe('keeping what the person typed in a reduced request', () => {
    const MARKER = slimmingModule.SLIM_TEXT_TRUNCATION_MARKER;
    const plainCut = (typed: string) =>
      typed.slice(0, PAYLOAD_OVERFLOW_SIDE_QUERY_TEXT_CAP) + MARKER;
    const ASCII = 'port the parser. ';
    /** 20 characters a tokenizer bills well above char/4. */
    const CJK = '请把解析器移植到新的接口上，保留错误码。';

    /** `toolSession` whose request is `typed`, marked as typed or not. */
    function typedSession(
      typed: string,
      rounds: number,
      outputChars: number,
      marked = true,
    ): Content[] {
      const history = toolSession(rounds, outputChars);
      history[0] = {
        role: 'user',
        parts: [marked ? markTypedPrompt({ text: typed }) : { text: typed }],
      };
      return history;
    }
    const requestText = (request: SentRequest) =>
      request.contents[0]!.parts![0]!.text;

    /** Compresses the session unmarked, then marked, on one backend. */
    async function compare(
      typed: string,
      rounds: number,
      outputChars: number,
      backend: Parameters<typeof mockBackend>[0] = {},
    ) {
      mockBackend(backend);
      const plain = await compressHistory(
        typedSession(typed, rounds, outputChars, false),
        64_000,
      );
      const plainSends = sent.splice(0);
      const kept = await compressHistory(
        typedSession(typed, rounds, outputChars),
        64_000,
      );
      const keptSends = sent.splice(0);
      return { plain, kept, plainSends, keptSends };
    }

    it('keeps the typed text, with the output budget smaller by what it keeps', async () => {
      const typed = ASCII.repeat(700);
      const { plain, kept, plainSends, keptSends } = await compare(
        typed,
        12,
        20_000,
      );
      expectCompressed(plain);
      expectCompressed(kept);
      expect(plainSends).toHaveLength(1);
      expect(keptSends).toHaveLength(1);
      expect(requestText(plainSends[0]!)).toBe(plainCut(typed));
      expect(requestText(keptSends[0]!)).toBe(typed);
      expect(keptSends[0]!.maxOutputTokens).toBe(
        plainSends[0]!.maxOutputTokens -
          (typed.length - plainCut(typed).length),
      );
    });

    it('strips unsigned thoughts from the kept request as from the plain cut', async () => {
      // The plain cut drops unsigned thought parts (#18209). The kept
      // request drops them too, so it differs from the plain cut only by
      // the typed text, and its output budget is smaller by that text alone.
      const typed = ASCII.repeat(700);
      const withThought = (history: Content[]): Content[] =>
        history.map((entry, i) =>
          i === 1
            ? {
                ...entry,
                parts: [
                  { text: 'thinking. '.repeat(600), thought: true },
                  ...(entry.parts ?? []),
                ],
              }
            : entry,
        );
      mockBackend();
      const plain = await compressHistory(
        withThought(typedSession(typed, 12, 20_000, false)),
        64_000,
      );
      const plainSends = sent.splice(0);
      const kept = await compressHistory(
        withThought(typedSession(typed, 12, 20_000)),
        64_000,
      );
      const keptSends = sent.splice(0);
      expectCompressed(plain);
      expectCompressed(kept);
      expect(keptSends).toHaveLength(1);
      expect(requestText(keptSends[0]!)).toBe(typed);
      expect(
        keptSends[0]!.contents.some((entry) =>
          (entry.parts ?? []).some((part) => part.thought === true),
        ),
      ).toBe(false);
      expect(keptSends[0]!.maxOutputTokens).toBe(
        plainSends[0]!.maxOutputTokens -
          (typed.length - plainCut(typed).length),
      );
    });

    it('sends the plain cut when keeping the text would leave the summary under its minimum', async () => {
      const typed = ASCII.repeat(1_500);
      const { kept, plainSends, keptSends } = await compare(typed, 48, 5_200);
      expectCompressed(kept);
      expect(keptSends).toHaveLength(1);
      expect(requestText(keptSends[0]!)).toBe(plainCut(typed));
      expect(keptSends[0]!.maxOutputTokens).toBe(
        plainSends[0]!.maxOutputTokens,
      );
    });

    it('keeps no more than leaves the summary half of the plain budget', async () => {
      // Plain cut here leaves the 20,000-token cap; the cut keeps 4,000
      // characters and the marker, so 14,030 characters keep 10,000 more.
      const extra = (typed: string) => typed.length - plainCut(typed).length;
      const atHalf = 'a'.repeat(14_030);
      const pastHalf = 'a'.repeat(14_031);
      expect(extra(atHalf)).toBe(10_000);

      const kept = await compare(atHalf, 12, 20_000);
      expect(kept.plainSends[0]!.maxOutputTokens).toBe(20_000);
      expect(requestText(kept.keptSends[0]!)).toBe(atHalf);
      expect(kept.keptSends[0]!.maxOutputTokens).toBe(10_000);

      const plain = await compare(pastHalf, 12, 20_000);
      expect(requestText(plain.keptSends[0]!)).toBe(plainCut(pastHalf));
      expect(plain.keptSends[0]!.maxOutputTokens).toBe(20_000);
    });

    it('keeps no more than leaves the summary its minimum when that is above half the plain budget', async () => {
      // Plain cut here leaves 6,459 tokens, so half of it (3,230) is below
      // the 4,096-token minimum and the minimum decides: 6,393 characters
      // keep 2,363 more and leave the summary exactly the minimum.
      const extra = (typed: string) => typed.length - plainCut(typed).length;
      const atMinimum = 'a'.repeat(6_393);
      const pastMinimum = 'a'.repeat(6_394);
      expect(extra(atMinimum)).toBe(6_459 - MIN_COMPACTION_OUTPUT_TOKENS);

      const kept = await compare(atMinimum, 54, 5_200);
      expect(kept.plainSends[0]!.maxOutputTokens).toBe(6_459);
      expect(requestText(kept.keptSends[0]!)).toBe(atMinimum);
      expect(kept.keptSends[0]!.maxOutputTokens).toBe(
        MIN_COMPACTION_OUTPUT_TOKENS,
      );

      const plain = await compare(pastMinimum, 54, 5_200);
      expect(requestText(plain.keptSends[0]!)).toBe(plainCut(pastMinimum));
      expect(plain.keptSends[0]!.maxOutputTokens).toBe(6_459);
    });

    it.each([1, 10, MARKER.length])(
      'keeps typed text %i characters over the cap, which the plain cut and its marker do not shorten',
      async (over) => {
        const typed = 'a'.repeat(PAYLOAD_OVERFLOW_SIDE_QUERY_TEXT_CAP + over);
        expect(plainCut(typed).length).toBeGreaterThanOrEqual(typed.length);
        const { kept, plainSends, keptSends } = await compare(
          typed,
          12,
          20_000,
        );
        expectCompressed(kept);
        expect(keptSends).toHaveLength(1);
        expect(requestText(plainSends[0]!)).toBe(plainCut(typed));
        expect(requestText(keptSends[0]!)).toBe(typed);
        // Nothing is added to the budget for the characters saved.
        expect(keptSends[0]!.maxOutputTokens).toBe(
          plainSends[0]!.maxOutputTokens,
        );
      },
    );

    it('keeps dense CJK text without the request being rejected', async () => {
      const typed = CJK.repeat(600);
      const { kept, keptSends } = await compare(typed, 12, 20_000, {
        userTextRatio: 2.4,
      });
      expectCompressed(kept);
      expect(keptSends).toHaveLength(1);
      expect(requestText(keptSends[0]!)).toBe(typed);
    });

    it('sends the plain cut on the retry after a rejection', async () => {
      const typed = ASCII.repeat(700);
      mockBackend({ window: 25_000, rejection: vllmRejection(25_000) });
      const result = await compressHistory(
        typedSession(typed, 12, 20_000),
        64_000,
      );
      expectCompressed(result);
      expect(sent).toHaveLength(2);
      expect(requestText(sent[0]!)).toBe(typed);
      expect(requestText(sent[1]!)).toBe(plainCut(typed));
    });

    it('sends the plain cut on the retry when it is one character shorter than the kept request', async () => {
      // Kept 4,031 characters against a plain cut of 4,030: char/4 rounds
      // both requests to the same estimate, and the retry must still be the
      // plain cut.
      const typed = 'a'.repeat(
        PAYLOAD_OVERFLOW_SIDE_QUERY_TEXT_CAP + MARKER.length + 1,
      );
      mockBackend({ window: 25_000, rejection: vllmRejection(25_000) });
      const result = await compressHistory(
        typedSession(typed, 12, 20_000),
        64_000,
      );
      expectCompressed(result);
      expect(sent).toHaveLength(2);
      expect(requestText(sent[0]!)).toBe(typed);
      expect(requestText(sent[1]!)).toBe(plainCut(typed));
    });

    it('sends the plain cut once when the kept reply has no usage and no snapshot', async () => {
      // A kept request is sized below the summary ceiling. With no output
      // count and no closed <state_snapshot>, the truncation check drops
      // its summary, which the plain cut, sized at the ceiling, keeps.
      const typed = ASCII.repeat(700);
      mockBackend({
        summary: 'A summary that skips the snapshot block.',
        withoutUsage: true,
      });
      const result = await compressHistory(
        typedSession(typed, 12, 20_000),
        64_000,
      );
      expectCompressed(result);
      expect(sent).toHaveLength(2);
      expect(requestText(sent[0]!)).toBe(typed);
      expect(requestText(sent[1]!)).toBe(plainCut(typed));
    });

    // The fallback fires only for a reply the checks after the send drop:
    // each case below is kept by them, and sends the kept request alone
    // (#9455 R2-2, R3-3).
    it('sends once when the kept reply counts its output only as total less prompt', async () => {
      const typed = ASCII.repeat(700);
      mockBackend({
        summary: 'A summary that skips the snapshot block.',
        totalUsageOnly: true,
      });
      const result = await compressHistory(
        typedSession(typed, 12, 20_000),
        64_000,
      );
      expectCompressed(result);
      expect(sent).toHaveLength(1);
      expect(requestText(sent[0]!)).toBe(typed);
    });

    it('sends once when the kept reply has no usage but a closed snapshot', async () => {
      const typed = ASCII.repeat(700);
      mockBackend({ withoutUsage: true });
      const result = await compressHistory(
        typedSession(typed, 12, 20_000),
        64_000,
      );
      expectCompressed(result);
      expect(sent).toHaveLength(1);
      expect(requestText(sent[0]!)).toBe(typed);
    });

    // The kept request is tried as the cache-sharing request is: whatever
    // fails it, a rejection or a reply the checks after the send drop, the
    // plain cut is sent once in its place as main sends it, so keeping the
    // text never fails a compaction the plain cut completes (#9455, review
    // of 3c72d7a77f).
    describe('a kept request that fails is replaced by the plain cut, sent once', () => {
      const typed = ASCII.repeat(700);
      const gateway413 = () =>
        Object.assign(new Error('413 Request Entity Too Large'), {
          status: 413,
        });
      const unreadable400 = () =>
        Object.assign(
          new Error(
            '400 Request too large: the request exceeds the model limit',
          ),
          { status: 400 },
        );
      const ANALYSIS_ONLY =
        '<analysis>Only the reasoning came back.</analysis>';
      /** `answer` for the kept request, a whole snapshot for the plain cut. */
      const keptAnswers =
        (answer: string) =>
        (request: SentRequest): string =>
          requestText(request) === typed
            ? answer
            : '<state_snapshot>summary</state_snapshot>';

      /** The plain cut's body and budget, from the same session unmarked. */
      async function plainRequest() {
        mockBackend();
        await compressHistory(typedSession(typed, 12, 20_000, false), 64_000);
        const [plain] = sent.splice(0);
        return {
          chars: bodyChars(plain!.contents),
          maxOutputTokens: plain!.maxOutputTokens,
        };
      }

      it.each([
        ['a gateway 413', gateway413],
        ['a 400 in wording no context-length pattern reads', unreadable400],
      ])(
        'after %s that only the larger kept body gets',
        async (_label, rejection) => {
          const plain = await plainRequest();
          mockBackend({ payloadLimit: { chars: plain.chars, rejection } });
          const result = await compressHistory(
            typedSession(typed, 12, 20_000),
            64_000,
          );
          expectCompressed(result);
          expect(sent).toHaveLength(2);
          expect(requestText(sent[0]!)).toBe(typed);
          expect(requestText(sent[1]!)).toBe(plainCut(typed));
          expect(sent[1]!.maxOutputTokens).toBe(plain.maxOutputTokens);
        },
      );

      it('reports the plain cut’s own failure when it is refused too', async () => {
        mockBackend({ alwaysReject: true, rejection: gateway413 });
        const result = await compressHistory(
          typedSession(typed, 12, 20_000),
          64_000,
        );
        expect(result.info.compressionStatus).toBe(
          CompressionStatus.COMPRESSION_FAILED_API_ERROR,
        );
        expect(sent).toHaveLength(2);
        expect(requestText(sent[0]!)).toBe(typed);
        expect(requestText(sent[1]!)).toBe(plainCut(typed));
      });

      it('gives the plain cut the overflow retry a first send gets', async () => {
        // The gateway refuses the kept body. The plain cut then overflows a
        // server window below the configured one and is retried smaller, as
        // main retries its first send.
        const plain = await plainRequest();
        mockBackend({
          window: 25_000,
          rejection: vllmRejection(25_000),
          payloadLimit: { chars: plain.chars, rejection: gateway413 },
        });
        const result = await compressHistory(
          typedSession(typed, 12, 20_000),
          64_000,
        );
        expectCompressed(result);
        expect(sent.map(requestText)).toEqual([
          typed,
          plainCut(typed),
          plainCut(typed),
        ]);
        expect(sent[2]!.maxOutputTokens).toBeLessThan(sent[1]!.maxOutputTokens);
      });

      it('after a context-length rejection that leaves no smaller request', async () => {
        // The server states a window the reduced input does not fit. The
        // plain cut is still sent once, as main sends it, and its own
        // rejection is reported.
        mockBackend({ window: 9_000, rejection: vllmRejection(9_000) });
        const result = await compressHistory(
          typedSession(typed, 12, 20_000),
          64_000,
        );
        expect(result.info.compressionStatus).toBe(
          CompressionStatus.COMPRESSION_FAILED_INPUT_TOO_LARGE,
        );
        expect(sent.map(requestText)).toEqual([typed, plainCut(typed)]);
      });

      it('when the kept reply spends its whole output budget', async () => {
        // The summary needs 15,000 tokens: more than the kept budget, within
        // the plain cut's.
        const plain = await plainRequest();
        mockBackend({ summaryTokens: 15_000 });
        const result = await compressHistory(
          typedSession(typed, 12, 20_000),
          64_000,
        );
        expectCompressed(result);
        expect(sent).toHaveLength(2);
        expect(requestText(sent[0]!)).toBe(typed);
        expect(sent[0]!.maxOutputTokens).toBeLessThan(15_000);
        expect(requestText(sent[1]!)).toBe(plainCut(typed));
        expect(sent[1]!.maxOutputTokens).toBe(plain.maxOutputTokens);
      });

      it('when the kept reply ends inside a tag', async () => {
        // Cut whatever the usage says; a snapshot left open with room in
        // the window is kept (#15936 R4-8), so this one stops mid-tag.
        mockBackend({
          summary: keptAnswers(
            '<state_snapshot><overall_goal>port the parser</overall_goal><current_ta',
          ),
        });
        const result = await compressHistory(
          typedSession(typed, 12, 20_000),
          64_000,
        );
        expectCompressed(result);
        expect(sent.map(requestText)).toEqual([typed, plainCut(typed)]);
      });

      it('when the kept reply is only analysis', async () => {
        mockBackend({ summary: keptAnswers(ANALYSIS_ONLY) });
        const result = await compressHistory(
          typedSession(typed, 12, 20_000),
          64_000,
        );
        expectCompressed(result);
        expect(sent.map(requestText)).toEqual([typed, plainCut(typed)]);
      });

      it('and reports the plain cut’s own result when its reply fails too', async () => {
        mockBackend({ summary: ANALYSIS_ONLY, withoutUsage: true });
        const result = await compressHistory(
          typedSession(typed, 12, 20_000),
          64_000,
        );
        expect(result.info.compressionStatus).toBe(
          CompressionStatus.COMPRESSION_FAILED_EMPTY_SUMMARY,
        );
        expect(sent.map(requestText)).toEqual([typed, plainCut(typed)]);
      });
    });

    it('sends the plain cut when the request overflowed the payload limit', async () => {
      const typed = ASCII.repeat(700);
      mockBackend();
      await compressHistory(typedSession(typed, 12, 20_000), 64_000, {
        requestPayloadTooLarge: true,
      });
      expect(sent.length).toBeGreaterThan(0);
      expect(requestText(sent[0]!)).toBe(plainCut(typed));
    });

    it.each([
      ['ASCII billed at the estimate', ASCII, undefined],
      ['CJK billed at 2.4 times the estimate', CJK, 2.4],
    ])(
      'is accepted in one send wherever the plain cut is: %s',
      async (_label, unit, userTextRatio) => {
        // The guarantee: at up to a token a character, a request the server
        // accepts in its plain form is accepted with the text kept. The
        // summaries here (2,000 tokens) fit any kept budget, which keeps at
        // least half of the plain one.
        let keptUsed = 0;
        for (const [rounds, outputChars] of [
          [12, 20_000],
          [44, 5_200],
          [48, 5_200],
          [52, 5_200],
          [60, 4_500],
        ] as const) {
          for (const length of [3_000, 6_000, 9_000, 12_000, 18_000, 40_000]) {
            const typed = unit.repeat(Math.ceil(length / unit.length));
            const { plain, kept, plainSends, keptSends } = await compare(
              typed,
              rounds,
              outputChars,
              { userTextRatio },
            );
            if (requestText(keptSends[0]!) !== requestText(plainSends[0]!)) {
              keptUsed++;
            }
            if (
              plainSends.length === 1 &&
              plain.info.compressionStatus === CompressionStatus.COMPRESSED
            ) {
              expect(keptSends).toHaveLength(1);
              expect(kept.info.compressionStatus).toBe(
                CompressionStatus.COMPRESSED,
              );
            }
          }
        }
        expect(keptUsed).toBeGreaterThan(0);
      },
    );

    it('retries a kept request refused for repeated tool calls as the folded plain cut', async () => {
      // A provider that refuses repeated tool calls refuses the plain cut
      // too, so the retry folds the calls into text (#20673) and drops the
      // kept text, as the plain cut does: the request main sends next.
      const typed = ASCII.repeat(700);
      const hasToolCall = (request: SentRequest) =>
        request.contents.some((entry) =>
          entry.parts?.some((part) => part.functionCall),
        );
      mockBackend({
        summary: (request) => {
          if (hasToolCall(request)) {
            throw Object.assign(
              new Error(
                '400 Repetitive tool calls detected in the conversation ' +
                  'history. The same tool call with identical name and ' +
                  'arguments has been repeated across multiple consecutive ' +
                  'rounds.',
              ),
              { status: 400 },
            );
          }
          return '<state_snapshot>summary</state_snapshot>';
        },
      });

      const result = await compressHistory(
        typedSession(typed, 12, 20_000),
        64_000,
      );

      expectCompressed(result);
      expect(sent).toHaveLength(2);
      expect(requestText(sent[0]!)).toBe(typed);
      expect(hasToolCall(sent[1]!)).toBe(false);
      const retried = JSON.stringify(sent[1]!.contents);
      expect(retried).not.toContain(typed);
      expect(retried).toContain(JSON.stringify(plainCut(typed)).slice(1, -1));
    });
  });
});

describe('issue #9455: the kept request on a route that discards signatures', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('keeps the typed text and drops the thought signatures (#22181)', async () => {
    const typed = 'keep the parser API stable. '.repeat(300);
    const history = [
      content('user', markTypedPrompt({ text: typed })),
      content('model', {
        ...fnCall('read_file', { path: 'x.ts' }, 'call-1'),
        thoughtSignature: 's'.repeat(400),
      }),
      content(
        'user',
        fnResponse('read_file', { output: 'x'.repeat(WINDOW * 4) }, 'call-1'),
      ),
      modelText('done'),
    ];
    const config = fakeConfig({
      extra: {
        getContentGeneratorConfig: vi.fn().mockReturnValue({
          contextWindowSize: WINDOW,
          model: 'DeepSeek/deepseek-v4.1-flash',
          authType: AuthType.USE_ANTHROPIC,
          baseUrl: 'https://proxy.example.org',
        }),
      },
    });
    const sent: Content[][] = [];
    const generateText = vi.fn(async (opts: GenerateTextOptions) => {
      sent.push(structuredClone(opts.contents as Content[]));
      return {
        text: '<state_snapshot><overall_goal>port</overall_goal></state_snapshot>',
        usage: { promptTokenCount: 4_000, candidatesTokenCount: 500 },
      };
    });
    vi.mocked(config.getBaseLlmClient).mockReturnValue({
      generateText,
    } as unknown as BaseLlmClient);

    const result = await new ChatCompressionService().compress(
      fakeChat(history),
      {
        promptId: 'p',
        force: true,
        config,
        consecutiveFailures: 0,
        originalTokenCount: estimateContentTokens(history),
        signal: new AbortController().signal,
      },
    );

    expectCompressed(result);
    expect(sent).toHaveLength(1);
    const parts = sent[0]!.flatMap((entry) => entry.parts ?? []);
    // The whole typed text is past the cap, so only the kept request has it.
    expect(typed.length).toBeGreaterThan(PAYLOAD_OVERFLOW_SIDE_QUERY_TEXT_CAP);
    expect(parts.some((part) => part.text === typed)).toBe(true);
    expect(parts.some((part) => part.functionCall)).toBe(true);
    expect(parts.filter((part) => part.thoughtSignature)).toEqual([]);
  });
});
