/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

const OPEN = '<ask_user_reply>';
const CLOSE = '</ask_user_reply>';

export function formatAsyncUserReply(
  toolUseId: string,
  selections: Record<string, string>,
): string {
  const answers = Object.entries(selections).map(([index, answer]) => ({
    questionIndex: Number(index),
    answer,
  }));
  const json = JSON.stringify({ toolUseId, answers }).replaceAll(
    '<',
    '\\u003c',
  );
  return OPEN + json + CLOSE;
}

export function parseAsyncUserReply(text: string) {
  if (!text.startsWith(OPEN) || !text.endsWith(CLOSE)) return undefined;
  try {
    const { toolUseId, answers } = JSON.parse(
      text.slice(OPEN.length, -CLOSE.length),
    );
    if (
      typeof toolUseId !== 'string' ||
      !toolUseId ||
      !Array.isArray(answers) ||
      !answers.length ||
      !answers.every(
        (item, index) =>
          item?.questionIndex === index && typeof item.answer === 'string',
      )
    ) {
      return undefined;
    }
    return {
      toolUseId,
      text: answers.map(({ answer }) => answer).join('\n'),
    };
  } catch {
    return undefined;
  }
}

export function displayUserText(text: string): string {
  return parseAsyncUserReply(text)?.text ?? text;
}
