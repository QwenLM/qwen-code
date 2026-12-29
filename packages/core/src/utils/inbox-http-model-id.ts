/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export const INBOX_HTTP_MODEL_ID_PREFIX = 'inbox-http:';

export function isInboxHttpModelId(id: string): boolean {
  return id.trim().startsWith(INBOX_HTTP_MODEL_ID_PREFIX);
}
