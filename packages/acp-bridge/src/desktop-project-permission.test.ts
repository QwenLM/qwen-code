/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  RequestError,
  type RequestPermissionRequest,
} from '@agentclientprotocol/sdk';
import { prepareDesktopProjectPermission } from './desktop-project-permission.js';
import type { DesktopProjectResult } from './bridgeTypes.js';

const CONFLICT_HINT =
  'Workspace is already registered as "Saved Name". Retry without a conflicting name to restore it.';

const params: RequestPermissionRequest = {
  sessionId: 'sess:test',
  options: [],
  toolCall: {
    toolCallId: 'call-1',
    title: 'create_project',
    rawInput: { kind: 'empty', path: '/tmp/demo' },
  },
};

function previewReturning(result: DesktopProjectResult) {
  return () => ({
    request: { kind: 'empty' as const, path: '/tmp/demo' },
    commit: async () => result,
  });
}

describe('prepareDesktopProjectPermission rejection detail', () => {
  it('carries the preview reason in data.hint past the log-safe channel', () => {
    let caught: unknown;
    try {
      prepareDesktopProjectPermission(
        () => {
          throw new Error('Use an absolute local folder path.');
        },
        params,
        () => true,
      );
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(RequestError);
    expect((caught as RequestError).data).toEqual({
      errorKind: 'desktop_project_request',
      hint: 'Use an absolute local folder path.',
    });
  });

  it('carries the commit reason in data.hint past the log-safe channel', async () => {
    const { approve } = prepareDesktopProjectPermission(
      previewReturning({ error: CONFLICT_HINT }),
      params,
      () => true,
    );
    const caught = await approve().catch((error: unknown) => error);
    expect(caught).toBeInstanceOf(RequestError);
    expect((caught as RequestError).data).toEqual({
      errorKind: 'desktop_project_request',
      hint: CONFLICT_HINT,
    });
  });
});
