/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it } from 'vitest';
import { isInboxHttpModelId } from './inbox-http-model-id.js';

it('recognizes the reserved Inbox HTTP prefix after trimming whitespace', () => {
  expect(isInboxHttpModelId('inbox-http:channel')).toBe(true);
  expect(isInboxHttpModelId(' inbox-http:channel ')).toBe(true);
  expect(isInboxHttpModelId('inbox-http')).toBe(false);
  expect(isInboxHttpModelId('other:inbox-http:channel')).toBe(false);
});
