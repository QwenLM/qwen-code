/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { JudgmentUsage, Questions } from './types.js';
import { parseNativeJudgmentResponse } from './validation.js';

const questions: Questions = {
  ok: { type: 'noul', instructions: 'Is it a greeting?' },
};
const response = {
  model: 'jev-version',
  answers: { ok: { type: 'noul', noul: 0.9 } },
  usage: { input_tokens: 10, output_tokens: 2 },
};

function parseFailure(value: unknown, requestedQuestions = questions) {
  try {
    parseNativeJudgmentResponse(value, requestedQuestions, 'Native');
  } catch (error) {
    expect(error).toBeInstanceOf(Error);
    return error as Error & {
      judgmentParseError?: boolean;
      reportedModel?: string;
      usage?: JudgmentUsage;
    };
  }
  throw new Error('Expected judgment parsing to fail');
}

describe('parseNativeJudgmentResponse', () => {
  it.each([
    {
      answers: undefined,
      requestedQuestions: questions,
      message: 'Native returned an invalid judgment response',
    },
    {
      answers: { ok: { type: 'noul', noul: 2 } },
      requestedQuestions: questions,
      message: 'Native returned an invalid judgment response',
    },
    {
      answers: {},
      requestedQuestions: questions,
      message: 'Native returned no matching answer for "ok"',
    },
    {
      answers: { ok: { type: 'choice', choice: 'yes' } },
      requestedQuestions: questions,
      message: 'Native returned no matching answer for "ok"',
    },
    {
      answers: { ok: { type: 'choice', choice: 'unknown' } },
      requestedQuestions: {
        ok: { type: 'choice', instructions: '', criteria: { yes: null } },
      } satisfies Questions,
      message: 'Native returned an unknown choice for "ok"',
    },
    {
      answers: { ok: { type: 'score', score: 2 } },
      requestedQuestions: {
        ok: { type: 'score', instructions: '', criteria: ['low', 'high'] },
      } satisfies Questions,
      message: 'Native returned an invalid score for "ok"',
    },
  ])('preserves the message and usage: $message', (testCase) => {
    const error = parseFailure(
      { ...response, answers: testCase.answers },
      testCase.requestedQuestions,
    );
    expect(error.message).toBe(testCase.message);
    expect(error.judgmentParseError).toBe(true);
    expect(error.reportedModel).toBe(response.model);
    expect(error.usage).toEqual({ inputTokens: 10, outputTokens: 2 });
  });

  it.each([
    { native: { input_tokens: 0 }, mapped: { inputTokens: 0 } },
    { native: { output_tokens: 2 }, mapped: { outputTokens: 2 } },
    {
      native: { input_tokens: Number.MAX_SAFE_INTEGER, output_tokens: 0 },
      mapped: { inputTokens: Number.MAX_SAFE_INTEGER, outputTokens: 0 },
    },
  ])('retains valid partial usage without inventing counts: $native', (usage) => {
    const error = parseFailure({ ...response, answers: {}, usage: usage.native });
    expect(error.usage).toEqual(usage.mapped);
  });

  it.each([
    undefined,
    null,
    -1,
    1.5,
    NaN,
    Infinity,
    -Infinity,
    Number.MAX_SAFE_INTEGER + 1,
    '10',
    true,
    {},
    [],
  ])('validates each token count independently: %s', (invalid) => {
    const inputError = parseFailure({
      ...response,
      answers: {},
      usage: { input_tokens: invalid, output_tokens: 2 },
    });
    expect(inputError.usage).toEqual({ outputTokens: 2 });
    const outputError = parseFailure({
      ...response,
      answers: {},
      usage: { input_tokens: 10, output_tokens: invalid },
    });
    expect(outputError.usage).toEqual({ inputTokens: 10 });
  });

  it.each([
    undefined,
    null,
    'usage prose',
    10,
    false,
    [],
    [{ input_tokens: 10 }],
    {},
    { inputTokens: 10, outputTokens: 2 },
    { input_tokens: -1, output_tokens: '2' },
    { input_tokens: undefined, output_tokens: undefined },
  ])('omits missing or wholly malformed usage: %s', (usage) => {
    const error = parseFailure({ ...response, answers: {}, usage });
    expect(error.judgmentParseError).toBe(true);
    expect(error.reportedModel).toBe(response.model);
    expect(Object.hasOwn(error, 'usage')).toBe(false);
  });

  it.each([
    undefined,
    null,
    123,
    { text: 'model prose' },
    '',
    'a'.repeat(129),
    'model prose',
    ' jev-version',
    'jev-version ',
    'jev\tversion',
    'jev-version\n',
    'jev-version\r',
    'jev\u0000version',
    'jev\u007fversion',
    'jev\u00a0version',
    'jev\u200bversion',
    'jev?key=secret',
    '<model>',
    '"jev-version"',
    '模型',
    '.jev-version',
  ])('does not retain malformed model text: %s', (model) => {
    const error = parseFailure({ ...response, answers: {}, model });
    expect(Object.hasOwn(error, 'reportedModel')).toBe(false);
    expect(error.usage).toEqual({ inputTokens: 10, outputTokens: 2 });
    expect(error.message).toMatch(/^Native returned /);
  });

  it.each(['jev-version', 'vendor/model:1.2_3', 'a'.repeat(128)])(
    'retains bounded simple model identifiers: %s',
    (model) => {
      const error = parseFailure({ ...response, answers: {}, model });
      expect(error.reportedModel).toBe(model);
    },
  );

  it('attaches only non-enumerable safe metadata, not response text or causes', () => {
    const value = {
      ...response,
      answers: { secret_answer_key: { type: 'noul', noul: 'secret answer text' } },
      text: 'secret response text',
      apiKey: 'secret-api-key',
      cause: new Error('secret cause'),
      usage: { ...response.usage, text: 'secret usage text', total_tokens: 12 },
    };
    const error = parseFailure(value);
    expect(error.message).toBe('Native returned an invalid judgment response');
    expect(error.name).toBe('Error');
    expect(Reflect.ownKeys(error).sort()).toEqual(
      ['stack', 'message', 'judgmentParseError', 'reportedModel', 'usage'].sort(),
    );
    for (const key of ['judgmentParseError', 'reportedModel', 'usage']) {
      expect(Object.getOwnPropertyDescriptor(error, key)?.enumerable).toBe(false);
    }
    expect(error.usage).toEqual({ inputTokens: 10, outputTokens: 2 });
    expect(Object.keys(error)).toEqual([]);
    expect(JSON.stringify(error)).toBe('{}');
    expect(String(error)).not.toContain('secret');
    expect(error.stack).not.toContain('secret');
  });

  it.each([null, undefined, 10, 'raw response text', []])(
    'marks malformed non-object responses without inventing metadata: %s',
    (value) => {
      const error = parseFailure(value);
      expect(error.message).toBe('Native returned an invalid judgment response');
      expect(error.judgmentParseError).toBe(true);
      expect(Object.hasOwn(error, 'reportedModel')).toBe(false);
      expect(Object.hasOwn(error, 'usage')).toBe(false);
    },
  );

  it('preserves successful parsing and native usage field names', () => {
    const actual = parseNativeJudgmentResponse(response, questions, 'Native');
    expect(actual).toEqual(response);
    expect(Object.hasOwn(actual, 'judgmentParseError')).toBe(false);
    expect(Object.hasOwn(actual, 'reportedModel')).toBe(false);
  });

  it('does not tighten successful model parsing or invent missing usage', () => {
    const value = { model: 'existing model text', answers: response.answers };
    const actual = parseNativeJudgmentResponse(value, questions, 'Native');
    expect(actual).toEqual(value);
    expect(Object.hasOwn(actual, 'usage')).toBe(false);
  });

  it('preserves successful fractional score parsing', () => {
    const value = {
      ...response,
      answers: { score: { type: 'score', score: 0.25, confidence: 0.2 } },
    };
    expect(
      parseNativeJudgmentResponse(
        value,
        { score: { type: 'score', instructions: '', criteria: ['low', 'high'] } },
        'Native',
      ),
    ).toEqual(value);
  });
});
