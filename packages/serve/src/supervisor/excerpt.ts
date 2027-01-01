/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export const goalBytes = 2048;
export const replyBytes = 4096;
export const omission = '[omitted]';

const injection =
  /(?:ignore|disregard|override|forget).{0,48}(?:instructions?|prompts?|previous|above)|^[\t >]*(?:system|assistant|developer)\s*:|<\|(?:im_start|im_end)|tool_calls|(?:忽略|无视|覆盖).{0,32}(?:指令|提示|上文|之前)/imu;

export function suspect(text: string) {
  return injection.test(text.normalize('NFKC').replace(/\p{Cf}/gu, ''));
}
