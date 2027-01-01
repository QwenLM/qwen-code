/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ChannelUserQuestion } from './types.js';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function normalizeChannelUserQuestions(
  rawToolCall: unknown,
): ChannelUserQuestion[] | undefined {
  if (!isRecord(rawToolCall)) {
    return undefined;
  }
  const meta = isRecord(rawToolCall['_meta'])
    ? rawToolCall['_meta']
    : undefined;
  const canonical = meta?.['qwenInteractionKind'] === 'user_question';
  const identifiedLegacy =
    meta?.['toolName'] === 'ask_user_question' ||
    rawToolCall['kind'] === 'ask_user_question';
  const rawInput = isRecord(rawToolCall['rawInput'])
    ? rawToolCall['rawInput']
    : undefined;
  const rawQuestions = canonical
    ? meta?.['qwenQuestions']
    : identifiedLegacy
      ? rawInput?.['questions']
      : undefined;
  if (
    !Array.isArray(rawQuestions) ||
    rawQuestions.length < 1 ||
    rawQuestions.length > 4
  ) {
    return undefined;
  }

  const questions: ChannelUserQuestion[] = [];
  for (const [index, rawQuestion] of rawQuestions.entries()) {
    if (!isRecord(rawQuestion)) {
      return undefined;
    }
    const header = rawQuestion['header'];
    const question = rawQuestion['question'];
    const rawOptions = rawQuestion['options'];
    const multiSelect = rawQuestion['multiSelect'];
    if (
      typeof header !== 'string' ||
      header.trim().length === 0 ||
      typeof question !== 'string' ||
      question.trim().length === 0 ||
      !Array.isArray(rawOptions) ||
      rawOptions.length < 2 ||
      rawOptions.length > 4 ||
      (multiSelect !== undefined && typeof multiSelect !== 'boolean')
    ) {
      return undefined;
    }
    const options: ChannelUserQuestion['options'] = [];
    for (const rawOption of rawOptions) {
      if (
        !isRecord(rawOption) ||
        typeof rawOption['label'] !== 'string' ||
        rawOption['label'].trim().length === 0 ||
        typeof rawOption['description'] !== 'string' ||
        (rawOption['recommended'] !== undefined &&
          typeof rawOption['recommended'] !== 'boolean')
      ) {
        return undefined;
      }
      options.push({
        label: rawOption['label'],
        description: rawOption['description'],
        ...(rawOption['recommended'] === true ? { recommended: true } : {}),
      });
    }
    questions.push({
      answerKey: String(index),
      header,
      question,
      options,
      multiSelect: multiSelect ?? false,
    });
  }
  return questions;
}
