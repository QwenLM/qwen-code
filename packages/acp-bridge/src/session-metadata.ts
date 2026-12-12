/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { InvalidSessionMetadataError } from './bridgeErrors.js';

const MAX_DISPLAY_NAME_LENGTH = 256;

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
    displayName.length > MAX_DISPLAY_NAME_LENGTH
  ) {
    throw new InvalidSessionMetadataError(
      'displayName',
      `must be a string of at most ${MAX_DISPLAY_NAME_LENGTH} characters`,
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
