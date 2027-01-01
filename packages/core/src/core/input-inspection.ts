/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { getErrorStatus } from '../utils/errors.js';

const INSPECTION_CODE =
  /^(?:data[_-]?inspection[_-]?failed|content[_-]?filter)$/i;
const INPUT_MESSAGE =
  /^(?:400 )?Input (?:text )?data may contain inappropriate content\.$/;

export function isInputInspectionFailure(error: unknown): boolean {
  if (getErrorStatus(error) !== 400) return false;
  const outer = error as Record<string, unknown>;
  let detail = outer['error'];
  // Some gateways return an SSE data frame as the entire HTTP 400 body.
  const message = outer['message'];
  if (
    !detail &&
    typeof message === 'string' &&
    message.startsWith('400 data:')
  ) {
    try {
      detail = JSON.parse(message.slice('400 data:'.length)).error;
    } catch {
      return false;
    }
  }
  const inner =
    detail && typeof detail === 'object'
      ? (detail as Record<string, unknown>)
      : outer;
  const codes = [inner['code'], inner['type'], outer['code'], outer['type']];
  if (
    codes.some(
      (code) =>
        typeof code === 'string' &&
        /^response[_-]?data[_-]?inspection[_-]?failed$/i.test(code),
    )
  ) {
    return false;
  }
  const stage = inner['stage'] ?? outer['stage'];
  if (stage !== undefined) {
    return (
      stage === 'input' &&
      codes.some(
        (code) => typeof code === 'string' && INSPECTION_CODE.test(code),
      )
    );
  }
  const text = inner['message'] ?? message;
  return typeof text === 'string' && INPUT_MESSAGE.test(text);
}
