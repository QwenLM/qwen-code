/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { z } from 'zod';
import type { JudgmentRequest, JudgmentUsage, Questions } from './types.js';

const questionSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('choice'),
    instructions: z.string(),
    criteria: z
      .record(z.string(), z.string().nullable())
      .refine((value) => Object.keys(value).length > 0, 'must contain choices'),
  }),
  z.object({
    type: z.literal('noul'),
    instructions: z.string(),
    criteria: z
      .object({ true: z.string().optional(), false: z.string().optional() })
      .optional(),
  }),
  z.object({
    type: z.literal('score'),
    instructions: z.string(),
    criteria: z.array(z.string()).min(2),
  }),
]);
const questionsSchema = z.record(z.string(), questionSchema);

export function validateJudgmentRequest(request: JudgmentRequest): void {
  questionsSchema.parse(request.questions);
  for (const [id, question] of Object.entries(request.questions)) {
    if (!id.trim() || /[\r\n]/.test(id))
      throw new Error(
        'Judgment question IDs must be non-empty single-line strings',
      );
    if (
      question.type === 'choice' &&
      Object.keys(question.criteria).some(
        (label) => !label.trim() || /[\r\n]/.test(label),
      )
    ) {
      throw new Error('Judgment choices must be non-empty single-line strings');
    }
  }
  if (Object.keys(request.questions).length === 0)
    throw new Error('Judgment requires at least one question');
  if (
    typeof request.state !== 'string' &&
    (request.state === null || typeof request.state !== 'object')
  ) {
    throw new Error('Judgment state must be a string, object or array');
  }
  // Reject circular/non-JSON inputs before either backend issues a request.
  JSON.stringify(request.state);
}

const probability = z.number().finite().min(0).max(1);
const responseSchema = z.object({
  model: z.string().min(1),
  answers: z.record(
    z.string(),
    z.discriminatedUnion('type', [
      z.object({
        type: z.literal('choice'),
        choice: z.string(),
        probabilities: z.record(z.string(), probability).optional(),
        confidence: probability.optional(),
      }),
      z.object({ type: z.literal('noul'), noul: probability }),
      z.object({
        type: z.literal('score'),
        score: z.number().finite(),
        probabilities: z.record(z.string(), probability).optional(),
        confidence: probability.optional(),
      }),
    ]),
  ),
  usage: z
    .object({
      input_tokens: z.number().int().nonnegative().optional(),
      output_tokens: z.number().int().nonnegative().optional(),
    })
    .optional(),
});
/** Native SystemOne response contract. Optional metadata is never invented. */
export function parseNativeJudgmentResponse(
  value: unknown,
  questions: Questions,
  source: string,
  secret?: string,
) {
  const parseError = (message: string): Error => {
    const error = new Error(message);
    // Retain only validated billing metadata, never the response or Zod error.
    Object.defineProperty(error, 'judgmentParseError', { value: true });
    if (value === null || typeof value !== 'object' || Array.isArray(value))
      return error;
    const model = 'model' in value ? value.model : undefined;
    if (
      typeof model === 'string' &&
      /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(model) &&
      (!secret || !model.includes(secret))
    ) {
      Object.defineProperty(error, 'reportedModel', { value: model });
    }
    const nativeUsage = 'usage' in value ? value.usage : undefined;
    if (
      nativeUsage !== null &&
      typeof nativeUsage === 'object' &&
      !Array.isArray(nativeUsage)
    ) {
      const usage: JudgmentUsage = {};
      const input =
        'input_tokens' in nativeUsage ? nativeUsage.input_tokens : undefined;
      const output =
        'output_tokens' in nativeUsage ? nativeUsage.output_tokens : undefined;
      if (typeof input === 'number' && Number.isSafeInteger(input) && input >= 0)
        usage.inputTokens = input;
      if (
        typeof output === 'number' &&
        Number.isSafeInteger(output) &&
        output >= 0
      )
        usage.outputTokens = output;
      if (usage.inputTokens !== undefined || usage.outputTokens !== undefined)
        Object.defineProperty(error, 'usage', { value: usage });
    }
    return error;
  };
  const parsed = responseSchema.safeParse(value);
  if (!parsed.success)
    throw parseError(`${source} returned an invalid judgment response`);
  const result = parsed.data;
  for (const [id, question] of Object.entries(questions)) {
    const answer = result.answers[id];
    if (!answer || answer.type !== question.type)
      throw parseError(`${source} returned no matching answer for "${id}"`);
    if (
      answer.type === 'choice' &&
      question.type === 'choice' &&
      !Object.hasOwn(question.criteria, answer.choice)
    ) {
      throw parseError(`${source} returned an unknown choice for "${id}"`);
    }
    if (
      answer.type === 'score' &&
      question.type === 'score' &&
      (answer.score < 0 || answer.score > question.criteria.length - 1)
    ) {
      throw parseError(`${source} returned an invalid score for "${id}"`);
    }
  }
  return result;
}
