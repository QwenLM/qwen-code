/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { chatRecord } from './__tests__/session-test-fixture.js';
import { describe, it, expect } from 'vitest';

import {
  computeInitialTurnFromHistory,
  resolveExistingFile,
} from './Session.js';

describe('computeInitialTurnFromHistory', () => {
  it('uses the largest numeric prompt id suffix for the current session', () => {
    expect(
      computeInitialTurnFromHistory(
        [
          chatRecord({
            uuid: 'user-1',
            promptId: 'test-session-id########1',
            message: { parts: [{ text: '1' }] },
          }),
          chatRecord({
            uuid: 'system-1',
            timestamp: '2026-05-17T07:27:23.470Z',
            type: 'system',
            subtype: 'ui_telemetry',
            systemPayload: {
              uiEvent: {
                prompt_id: 'test-session-id########2',
              },
            },
          }),
          chatRecord({
            uuid: 'system-notification',
            timestamp: '2026-05-17T07:27:24.000Z',
            type: 'system',
            subtype: 'ui_telemetry',
            systemPayload: {
              uiEvent: {
                prompt_id: 'test-session-id########notification123',
              },
            },
          }),
          chatRecord({
            uuid: 'other-session',
            sessionId: 'other-session-id',
            timestamp: '2026-05-17T07:27:25.000Z',
            promptId: 'other-session-id########99',
            message: { parts: [{ text: 'other' }] },
          }),
        ],
        'test-session-id',
      ),
    ).toBe(2);
  });

  it('falls back to user message count when prompt ids are absent', () => {
    expect(
      computeInitialTurnFromHistory(
        [
          chatRecord({
            uuid: 'user-1',
            message: { parts: [{ text: '1' }] },
          }),
          chatRecord({
            uuid: 'assistant-1',
            timestamp: '2026-05-17T07:27:18.861Z',
            type: 'assistant',
            message: { parts: [{ text: 'answer 1' }] },
          }),
          chatRecord({
            uuid: 'realtime-user',
            timestamp: '2026-05-17T07:27:19.000Z',
            subtype: 'realtime_message',
            message: { parts: [{ text: 'voice question' }] },
          }),
          chatRecord({
            uuid: 'user-2',
            timestamp: '2026-05-17T07:27:20.446Z',
            message: { parts: [{ text: '2' }] },
          }),
          chatRecord({
            uuid: 'other-session',
            sessionId: 'other-session-id',
            timestamp: '2026-05-17T07:27:25.000Z',
            message: { parts: [{ text: 'other' }] },
          }),
        ],
        'test-session-id',
      ),
    ).toBe(2);
  });
});

describe('resolveExistingFile', () => {
  it('returns undefined when the path does not exist', () => {
    expect(
      resolveExistingFile('/tmp/missing.png', () => {
        throw new Error('ENOENT');
      }),
    ).toBeUndefined();
  });

  it('returns undefined when the path is not a file or directory', () => {
    expect(
      resolveExistingFile(
        '/tmp/dir',
        (resolved) => resolved,
        () => ({ isFile: () => false, isDirectory: () => false }),
      ),
    ).toBeUndefined();
  });

  it('returns undefined when stat fails after resolution succeeds', () => {
    expect(
      resolveExistingFile(
        '/tmp/image.png',
        (resolved) => resolved,
        () => {
          throw new Error('EACCES');
        },
      ),
    ).toBeUndefined();
  });

  it('returns the canonical path for an existing file', () => {
    expect(
      resolveExistingFile(
        '/tmp/alias.png',
        () => '/tmp/image.png',
        () => ({ isFile: () => true }),
      ),
    ).toBe('/tmp/image.png');
  });

  it('returns the canonical path for an existing directory', () => {
    expect(
      resolveExistingFile(
        '/tmp/alias',
        () => '/tmp/dir',
        () => ({ isFile: () => false, isDirectory: () => true }),
      ),
    ).toBe('/tmp/dir');
  });
});
