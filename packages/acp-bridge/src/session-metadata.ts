/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { SESSION_TITLE_MAX_LENGTH } from '@qwen-code/qwen-code-core/services/sessionService.js';
import { InvalidSessionMetadataError } from './bridgeErrors.js';

export function hasControlCharacter(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

export function validateSessionDisplayName(displayName: string): void {
  if (
    typeof displayName !== 'string' ||
    displayName.length > SESSION_TITLE_MAX_LENGTH
  ) {
    throw new InvalidSessionMetadataError(
      'displayName',
      `must be a string of at most ${SESSION_TITLE_MAX_LENGTH} characters`,
    );
  }
  if (hasControlCharacter(displayName)) {
    throw new InvalidSessionMetadataError(
      'displayName',
      'must not contain control characters',
    );
  }
  if (displayName.trim() === '') {
    throw new InvalidSessionMetadataError('displayName', 'must not be empty');
  }
}
