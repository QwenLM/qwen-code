/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { RequestError } from '@agentclientprotocol/sdk';
import { describe, expect, it, vi } from 'vitest';
import {
  HARNESS_TRANSCRIPT_ACTIVE_ERROR_KIND,
  assertSessionHasNoActiveHarnessTranscript,
  type RestoreSessionLookupService,
} from './session-load-helpers.js';

describe('assertSessionHasNoActiveHarnessTranscript', () => {
  it('throws a structured RequestError when an active Harness transcript exists', async () => {
    const service: RestoreSessionLookupService = {
      findSessionIdIgnoringCase: vi.fn(),
      hasActiveHarnessTranscript: vi.fn(async () => true),
    };

    await expect(
      assertSessionHasNoActiveHarnessTranscript(service, 'session-123'),
    ).rejects.toMatchObject({
      code: RequestError.internalError().code,
      data: {
        errorKind: HARNESS_TRANSCRIPT_ACTIVE_ERROR_KIND,
        sessionId: 'session-123',
      },
      message: expect.stringContaining('1.x (Harness)'),
    });
  });

  it('allows restore when no active Harness transcript exists or check is absent', async () => {
    const cleanService: RestoreSessionLookupService = {
      findSessionIdIgnoringCase: vi.fn(),
      hasActiveHarnessTranscript: vi.fn(async () => false),
    };
    await expect(
      assertSessionHasNoActiveHarnessTranscript(cleanService, 'session-456'),
    ).resolves.toBeUndefined();

    const minimalService: RestoreSessionLookupService = {
      findSessionIdIgnoringCase: vi.fn(),
    };
    await expect(
      assertSessionHasNoActiveHarnessTranscript(minimalService, 'session-789'),
    ).resolves.toBeUndefined();
  });
});
